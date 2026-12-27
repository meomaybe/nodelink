/**
 * NodeLink TTFA benchmark (local, deterministic, no external network).
 *
 * Serves real WAV (PCM -> Opus encode) and Ogg/Opus (zero-copy passthrough) fixtures over
 * loopback HTTP with Range support, then measures `engine.play()` end-to-end to the first
 * Opus frame for both pipeline backends:
 *   - inline: demux/decode/DSP/Opus on the main event loop
 *   - worker: worker_threads pipeline (default for `startNodeLinkServer` / CLI)
 *
 * Every iteration also walks the full voice lifecycle (Connecting -> Ready ~20ms) so the
 * `voice_ready_ms` histogram is populated alongside `resolve_ms`, `url_extract_ms`,
 * `demux_first_frame_ms`, and `ttfa_ms`.
 *
 * Run: npm run bench:ttfa      (set BENCH_ITERATIONS to change the sample count)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
// Value imports come from the built ESM distribution so the worker backend runs the same
// compiled `dist/esm/workers/pipeline-worker.js` users get in production (no tsx startup cost).
import {
  CHANNELS,
  CompositeSourceEngine,
  NodeLinkEngine,
  OpusScriptEncoder,
  PcmFrame,
  SAMPLE_RATE_HZ,
  SAMPLES_PER_CHANNEL,
  buildOggOpusStream,
} from '../dist/esm/index.js';
import type { ManagedPlayer, OpusFrame, ResolvedTrack, RustlinkEvent } from '../src/index.js';
import type { VoiceLinkClient } from '../src/voice-link/connection.js';

const ITERATIONS = Math.max(5, Number(process.env['BENCH_ITERATIONS'] ?? 25));
const VOICE_WAIT_MS = 20;
const TARGET_P95_MS = 1000;

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function le32(v: number): Uint8Array {
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

function ascii(s: string): Uint8Array {
  return Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
}

function buildWavStereo16(sampleRate: number, numFrames: number, freqHz: number): Uint8Array {
  const dataBytes = numFrames * 4;
  const header = concatBytes(
    ascii('RIFF'),
    le32(36 + dataBytes),
    ascii('WAVE'),
    ascii('fmt '),
    le32(16),
    Uint8Array.of(1, 0),
    Uint8Array.of(2, 0),
    le32(sampleRate),
    le32(sampleRate * 4),
    Uint8Array.of(4, 0),
    Uint8Array.of(16, 0),
    ascii('data'),
    le32(dataBytes),
  );
  const pcm = new Uint8Array(dataBytes);
  const dv = new DataView(pcm.buffer);
  for (let i = 0; i < numFrames; i++) {
    const v = Math.trunc(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12000);
    dv.setInt16(i * 4, v, true);
    dv.setInt16(i * 4 + 2, v, true);
  }
  return concatBytes(header, pcm);
}

function sineStereoPcmFrame(frameIdx: number): PcmFrame {
  const samples = new Float32Array(SAMPLES_PER_CHANNEL * CHANNELS);
  const offset = frameIdx * SAMPLES_PER_CHANNEL;
  for (let i = 0; i < SAMPLES_PER_CHANNEL; i++) {
    const t = (offset + i) / SAMPLE_RATE_HZ;
    const v = 0.4 * Math.sin(2 * Math.PI * 440 * t);
    samples[i * 2] = v;
    samples[i * 2 + 1] = v;
  }
  return new PcmFrame(samples, SAMPLE_RATE_HZ, CHANNELS);
}

// 0.4s of audio: 20 x 20ms frames for both fixtures.
const WAV_FIXTURE = buildWavStereo16(48_000, 19_200, 440);
const OGG_FIXTURE = (() => {
  const enc = new OpusScriptEncoder(SAMPLE_RATE_HZ, CHANNELS);
  const packets: Uint8Array[] = [];
  for (let i = 0; i < 20; i++) packets.push(enc.encode(sineStereoPcmFrame(i)).data);
  enc.dispose();
  return buildOggOpusStream(packets, 312, 2);
})();

// ---------------------------------------------------------------------------
// Range-capable loopback HTTP server
// ---------------------------------------------------------------------------

function serveBuffer(
  req: IncomingMessage,
  res: ServerResponse,
  buf: Uint8Array,
  contentType: string,
): void {
  const data = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', String(data.length));
    res.writeHead(200);
    res.end();
    return;
  }
  const range = req.headers.range;
  if (typeof range === 'string' && range.startsWith('bytes=')) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      const len = data.length;
      let start: number;
      let end: number;
      if (m[1] === '' && m[2] !== '') {
        const suffix = Number(m[2]);
        start = Math.max(0, len - suffix);
        end = len - 1;
      } else {
        start = m[1] === '' ? 0 : Number(m[1]);
        end = m[2] === '' ? len - 1 : Math.min(len - 1, Number(m[2]));
      }
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < len) {
        const chunk = data.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${len}`,
          'Content-Length': String(chunk.length),
        });
        res.end(chunk);
        return;
      }
      res.writeHead(416, { 'Content-Range': `bytes */${len}` });
      res.end();
      return;
    }
  }
  res.setHeader('Content-Length', String(data.length));
  res.writeHead(200);
  res.end(data);
}

async function startFixtureServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end();
      return;
    }
    if (path === '/track.wav') {
      serveBuffer(req, res, WAV_FIXTURE, 'audio/wav');
      return;
    }
    if (path === '/track.opus' || path === '/track.ogg') {
      serveBuffer(req, res, OGG_FIXTURE, 'audio/ogg');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

// ---------------------------------------------------------------------------
// Fake voice sink (no UDP / gateway) with an instrumented first-frame promise
// ---------------------------------------------------------------------------

class BenchProducer {
  private count = 0;
  private waiter: (() => void) | null = null;

  slots(): number {
    return 1_000_000;
  }

  push(frame: OpusFrame): void {
    if (!frame.isSilence && frame.data.length > 0) this.count += 1;
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w();
    }
  }

  framesReceived(): number {
    return this.count;
  }

  nextFirstFrame(): Promise<void> {
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
}

class BenchVoice {
  stateValue: 'Connecting' | 'Ready' = 'Connecting';
  readonly producer = new BenchProducer();

  state(): string {
    return this.stateValue;
  }

  async waitReady(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, VOICE_WAIT_MS));
    this.stateValue = 'Ready';
  }

  takeAudioProducer(): BenchProducer {
    return this.producer;
  }

  replaceAudioProducer(_producer: unknown): void {
    // The fake producer stays active forever; nothing to return.
  }

  setPaused(_paused: boolean): void {
    // no-op
  }

  flush(): void {
    // no-op
  }

  telemetry(): {
    playerStats: { bufferHealthPct: number; pacerJitterUs: number; packetsSent: number; packetsLost: number };
  } {
    return {
      playerStats: {
        bufferHealthPct: 100,
        pacerJitterUs: 0,
        packetsSent: this.producer.framesReceived(),
        packetsLost: 0,
      },
    };
  }

  disconnect(): void {
    this.stateValue = 'Connecting';
  }
}

function attachBenchVoice(engine: NodeLinkEngine, guildId: string, voice: BenchVoice): ManagedPlayer {
  const player = engine.getOrCreatePlayer(guildId);
  const inject = (): void => {
    (player as unknown as { voice: BenchVoice | null }).voice = voice;
  };
  inject();
  player.ensureVoiceClient = () => {
    inject();
    return voice as unknown as VoiceLinkClient;
  };
  return player;
}

// ---------------------------------------------------------------------------
// Stats helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(1);
  }
}

function percentile(samples: number[], q: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx]!;
}

function fmt(n: number): string {
  return n.toFixed(2).padStart(7, ' ');
}

interface ScenarioResult {
  name: string;
  e2e: { count: number; p50: number; p95: number; p99: number; max: number };
  histograms: Record<string, { count: number; p50: number; p95: number; p99: number; max: number }>;
  metricLines: string[];
  framesPerPlay: number;
}

async function runScenario(opts: {
  name: string;
  baseUrl: string;
  fixture: 'wav' | 'ogg';
  pipelineWorker: boolean;
}): Promise<ScenarioResult> {
  const engine = new NodeLinkEngine({
    sourceEngine: CompositeSourceEngine.newUnrestricted(),
    pipelineWorker: opts.pipelineWorker,
    config: { playerUpdateIntervalMs: 60_000, statsIntervalMs: 60_000 },
  });
  const guildId = opts.pipelineWorker ? '2' : '1';
  const voice = new BenchVoice();
  attachBenchVoice(engine, guildId, voice);
  const url = `${opts.baseUrl}/track.${opts.fixture}`;

  let finishedCount = 0;
  let lastError: string | null = null;
  engine.on((event: RustlinkEvent) => {
    // A finished track keeps `current`; starting the next track then emits a `replaced`
    // TrackEnd for it (Rustlink parity), so only count genuine `finished` endings here.
    if (event.kind === 'TrackEnd' && event.guildId === guildId && event.reason === 'finished') {
      finishedCount += 1;
    }
    if (event.kind === 'TrackException' && event.guildId === guildId) {
      lastError = event.exception.message;
    }
  });

  // Warm up module/JIT/keep-alive pools and validate the source resolves.
  const warm = await engine.loadTracks(url, '1');
  if (warm.kind !== 'Track') throw new Error(`${opts.name}: fixture did not resolve as a track`);
  const sampleTrack: ResolvedTrack = warm.track;
  const warmPlayer = engine.getOrCreatePlayer('999999');
  const warmVoice = new BenchVoice();
  warmVoice.stateValue = 'Ready';
  attachBenchVoice(engine, '999999', warmVoice);
  await warmPlayer.playResolved(sampleTrack);
  await waitFor(() => warmPlayer.isPlaying() === false, `${opts.name} warmup playback`);
  await engine.destroyPlayer('999999');
  // Reset metrics so only measured iterations are reported.
  engine.metrics.histogram('resolve_ms').reset();
  engine.metrics.histogram('url_extract_ms').reset();
  engine.metrics.histogram('demux_first_frame_ms').reset();
  engine.metrics.histogram('voice_ready_ms').reset();
  engine.metrics.histogram('ttfa_ms').reset();
  finishedCount = 0;

  const e2eSamples: number[] = [];
  try {
    for (let i = 0; i < ITERATIONS; i++) {
      const targetFinish = finishedCount + 1;
      lastError = null;
      voice.stateValue = 'Connecting';
      const firstFrame = voice.producer.nextFirstFrame();
      const start = performance.now();
      const playPromise = engine.play(guildId, url, { requester: '1' });
      await firstFrame;
      const elapsed = performance.now() - start;
      await playPromise;
      await waitFor(
        () => finishedCount >= targetFinish || lastError !== null,
        `${opts.name} track end #${i + 1}`,
      );
      if (lastError !== null) throw new Error(`${opts.name} playback error: ${lastError}`);
      e2eSamples.push(elapsed);
    }

    const snapshot = engine.metrics.snapshot();
    const histograms: ScenarioResult['histograms'] = {};
    const metricLines: string[] = [];
    for (const metric of [
      'resolve_ms',
      'url_extract_ms',
      'demux_first_frame_ms',
      'voice_ready_ms',
      'ttfa_ms',
    ]) {
      const h = snapshot.histograms[metric]!;
      histograms[metric] = {
        count: h.count,
        p50: h.p50,
        p95: h.p95,
        p99: h.p99,
        max: h.max,
      };
      metricLines.push(engine.metrics.formatHistogramLine(metric));
    }
    const sorted = [...e2eSamples].sort((a, b) => a - b);
    const e2e = {
      count: e2eSamples.length,
      p50: percentile(e2eSamples, 0.5),
      p95: percentile(e2eSamples, 0.95),
      p99: percentile(e2eSamples, 0.99),
      max: sorted[sorted.length - 1] ?? 0,
    };
    return { name: opts.name, e2e, histograms, metricLines, framesPerPlay: 20 };
  } finally {
    await engine.close();
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { server, baseUrl } = await startFixtureServer();
  const scenarios: Array<{ name: string; fixture: 'wav' | 'ogg'; pipelineWorker: boolean }> = [
    { name: 'inline/wav', fixture: 'wav', pipelineWorker: false },
    { name: 'inline/ogg', fixture: 'ogg', pipelineWorker: false },
    { name: 'worker/wav', fixture: 'wav', pipelineWorker: true },
    { name: 'worker/ogg', fixture: 'ogg', pipelineWorker: true },
  ];

  const results: ScenarioResult[] = [];
  try {
    console.log(
      `NodeLink TTFA benchmark — ${ITERATIONS} iterations/scenario, simulated voice handshake ${VOICE_WAIT_MS}ms, local HTTP fixtures`,
    );
    for (const s of scenarios) {
      const result = await runScenario({
        name: s.name,
        baseUrl,
        fixture: s.fixture,
        pipelineWorker: s.pipelineWorker,
      });
      results.push(result);
      console.log(`\n[${result.name}]`);
      for (const line of result.metricLines) console.log(`  ${line}`);
      console.log(
        `  ${'play_to_first_frame_ms'.padEnd(23)}: count=${result.e2e.count} p50=${result.e2e.p50.toFixed(2)}ms p95=${result.e2e.p95.toFixed(2)}ms p99=${result.e2e.p99.toFixed(2)}ms max=${result.e2e.max.toFixed(2)}ms`,
      );
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('\n=== Summary (p50 / p95 / p99 ms) ===');
  console.log(
    'scenario      resolve   url_extract  demux_1st   voice_ready   ttfa(engine)        play->1st_frame',
  );
  for (const r of results) {
    const h = r.histograms;
    console.log(
      `${r.name.padEnd(13)} ${fmt(h['resolve_ms']!.p50)}  ${fmt(h['url_extract_ms']!.p50)}      ${fmt(h['demux_first_frame_ms']!.p50)}     ${fmt(h['voice_ready_ms']!.p50)}        ${fmt(h['ttfa_ms']!.p50)} / ${fmt(h['ttfa_ms']!.p95)} / ${fmt(h['ttfa_ms']!.p99)}   ${fmt(r.e2e.p50)} / ${fmt(r.e2e.p95)} / ${fmt(r.e2e.p99)}`,
    );
    for (const metric of ['resolve_ms', 'url_extract_ms', 'demux_first_frame_ms', 'voice_ready_ms', 'ttfa_ms']) {
      if (h[metric]!.count !== ITERATIONS) {
        throw new Error(`${r.name}: expected ${ITERATIONS} samples for ${metric}, got ${h[metric]!.count}`);
      }
    }
    if (h['ttfa_ms']!.p95 >= TARGET_P95_MS) {
      throw new Error(
        `${r.name}: ttfa_ms p95 ${h['ttfa_ms']!.p95.toFixed(2)}ms exceeds ${TARGET_P95_MS}ms target`,
      );
    }
    if (r.e2e.p95 >= TARGET_P95_MS) {
      throw new Error(
        `${r.name}: play_to_first_frame_ms p95 ${r.e2e.p95.toFixed(2)}ms exceeds ${TARGET_P95_MS}ms target`,
      );
    }
  }
  console.log(
    `\nPASS: all scenarios p95 < ${TARGET_P95_MS}ms (engine ttfa_ms and end-to-end play->first frame, including ${VOICE_WAIT_MS}ms simulated voice handshake).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
