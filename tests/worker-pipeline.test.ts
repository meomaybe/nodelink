import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHANNELS,
  CompositeSourceEngine,
  EngineError,
  NodeLinkEngine,
  OpusScriptEncoder,
  PcmFrame,
  SAMPLE_RATE_HZ,
  SAMPLES_PER_CHANNEL,
  TrackSource,
  buildOggOpusStream,
  clearPagePrefetchCache,
  defaultFilterState,
  makeTrackInfo,
  registerHttpPagePrefetch,
  spawnTrackPipelineWorker,
  startNodeLinkServer,
  type ManagedPlayer,
  type OpusFrame,
  type ResolvedTrack,
  type RustlinkEvent,
} from '../src/index.js';
import type { VoiceLinkClient } from '../src/voice-link/connection.js';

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

class FakeProducer {
  frames: OpusFrame[] = [];
  capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  slots(): number {
    return Math.max(0, this.capacity - this.frames.length);
  }

  push(frame: OpusFrame): void {
    if (this.slots() <= 0) throw new Error('fake producer is full');
    this.frames.push(frame);
  }

  drain(count = this.frames.length): void {
    this.frames.splice(0, Math.min(count, this.frames.length));
  }
}

class FakeVoice {
  stateValue: 'Disconnected' | 'Connecting' | 'Ready' = 'Ready';
  activeProducer: FakeProducer | null;
  paused = false;
  flushCount = 0;
  replaceCount = 0;
  disconnectCount = 0;

  constructor(producer: FakeProducer | null) {
    this.activeProducer = producer;
  }

  state(): string {
    return this.stateValue;
  }

  async waitReady(): Promise<void> {
    this.stateValue = 'Ready';
  }

  takeAudioProducer(): FakeProducer | null {
    const p = this.activeProducer;
    this.activeProducer = null;
    return p;
  }

  replaceAudioProducer(p: FakeProducer): void {
    this.replaceCount += 1;
    this.activeProducer = p;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  flush(): void {
    this.flushCount += 1;
  }

  telemetry(): {
    playerStats: { bufferHealthPct: number; pacerJitterUs: number; packetsSent: number; packetsLost: number };
  } {
    return {
      playerStats: { bufferHealthPct: 50, pacerJitterUs: 10, packetsSent: 3, packetsLost: 0 },
    };
  }

  disconnect(): void {
    this.disconnectCount += 1;
    this.stateValue = 'Disconnected';
  }
}

/** Fake voice exposing pacer-shaped telemetry; tests drain the ring manually. */
class PacerFakeVoice extends FakeVoice {
  constructor(private readonly ring: FakeProducer | null) {
    super(ring);
  }

  override flush(): void {
    super.flush();
    this.ring?.frames.splice(0, this.ring.frames.length);
  }

  override telemetry(): {
    playerStats: { bufferHealthPct: number; pacerJitterUs: number; packetsSent: number; packetsLost: number };
    bufferedFrames: number;
    ringCapacity: number;
  } {
    return {
      playerStats: { bufferHealthPct: 50, pacerJitterUs: 10, packetsSent: 3, packetsLost: 0 },
      bufferedFrames: this.ring?.frames.length ?? 0,
      ringCapacity: this.ring?.capacity ?? 256,
    };
  }
}

function attachFakeVoice(engine: NodeLinkEngine, guildId: string, fake: FakeVoice): ManagedPlayer {
  const player = engine.getOrCreatePlayer(guildId);
  const inject = (): void => {
    (player as unknown as { voice: FakeVoice | null }).voice = fake;
  };
  inject();
  player.ensureVoiceClient = () => {
    inject();
    return fake as unknown as VoiceLinkClient;
  };
  return player;
}

let fixtureDir = '';
let wavShortPath = '';
let wavLongPath = '';
let wavCorruptPath = '';
let oggTonePath = '';

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'nodelink-worker-test-'));
  wavShortPath = join(fixtureDir, 'short.wav');
  writeFileSync(wavShortPath, buildWavStereo16(48_000, 4_800, 440)); // 0.1s -> 5 frames
  wavLongPath = join(fixtureDir, 'long.wav');
  writeFileSync(wavLongPath, buildWavStereo16(48_000, 28_800, 440)); // 0.6s -> 30 frames
  wavCorruptPath = join(fixtureDir, 'corrupt.wav');
  writeFileSync(wavCorruptPath, 'not a wav');
  oggTonePath = join(fixtureDir, 'tone.opus');
  const enc = new OpusScriptEncoder(SAMPLE_RATE_HZ, CHANNELS);
  const packets: Uint8Array[] = [];
  for (let i = 0; i < 30; i++) packets.push(enc.encode(sineStereoPcmFrame(i)).data);
  enc.dispose();
  writeFileSync(oggTonePath, buildOggOpusStream(packets, 312, 2));
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe('worker-thread media pipeline', () => {
  it('runs the full pipeline in a worker and streams Opus frames with final telemetry', async () => {
    const trackInfo = makeTrackInfo({
      identifier: wavShortPath,
      title: 'short',
      author: 'Local File',
      source: TrackSource.Local,
      uri: `file:///${wavShortPath.replace(/\\/g, '/')}`,
    });
    const track: ResolvedTrack = {
      info: trackInfo,
      streamUrl: wavShortPath,
      headers: {},
      isOpusPassthrough: false,
      containerHint: 'wav',
      client: null,
      sabr: null,
    };
    const frames: OpusFrame[] = [];
    const handle = spawnTrackPipelineWorker(
      track,
      {
        tryPush(frame: OpusFrame): boolean {
          frames.push(frame);
          return true;
        },
      },
      () => defaultFilterState(),
    );
    await handle.wait();
    expect(frames).toHaveLength(5);
    expect(frames.every((f) => f.durationMs === 20 && !f.isSilence && f.data.length > 0)).toBe(true);
    expect(handle.telemetry.mode()).toBe('Dsp');
    expect(handle.telemetry.positionMs()).toBe(100);
    expect(handle.telemetry.isFinished()).toBe(true);
    expect(handle.telemetry.isStopped()).toBe(false);
  });

  it('surfaces worker pipeline errors with the original message', async () => {
    const corrupt: ResolvedTrack = {
      info: makeTrackInfo({
        identifier: wavCorruptPath,
        title: 'corrupt',
        author: 'Local File',
        source: TrackSource.Local,
        uri: `file:///${wavCorruptPath.replace(/\\/g, '/')}`,
      }),
      streamUrl: wavCorruptPath,
      headers: {},
      isOpusPassthrough: false,
      containerHint: 'wav',
      client: null,
      sabr: null,
    };
    const handle = spawnTrackPipelineWorker(
      corrupt,
      { tryPush: () => true },
      () => defaultFilterState(),
    );
    let caught: unknown;
    try {
      await handle.wait();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect((caught as EngineError).kind).toBe('Demux');
    expect((caught as Error).message.length).toBeGreaterThan(0);
    expect(handle.telemetry.isFinished()).toBe(true);
  });

  it('records url_extract_ms/resolve_ms/demux_first_frame_ms/ttfa_ms and plays through the engine', async () => {
    const engine = new NodeLinkEngine({
      sourceEngine: CompositeSourceEngine.newUnrestricted(),
      pipelineWorker: true,
    });
    try {
      expect(engine.pipelineWorker).toBe(true);
      const events: RustlinkEvent[] = [];
      engine.on((e) => events.push(e));
      const fake = new FakeVoice(new FakeProducer(64));
      attachFakeVoice(engine, '9001', fake);

      await engine.play('9001', wavShortPath, { requester: '99' });
      await waitFor(
        () => events.some((e) => e.kind === 'TrackEnd' && e.guildId === '9001' && e.reason === 'finished'),
        'worker-backed track finish',
      );
      const start = events.find((e) => e.kind === 'TrackStart');
      expect(start?.kind).toBe('TrackStart');
      if (start?.kind === 'TrackStart') {
        expect(start.track.title).toBe('short');
        expect(start.track.requester).toBe('99');
      }
      expect(fake.replaceCount).toBe(1);
      expect(fake.activeProducer?.frames).toHaveLength(5);

      const hist = engine.metricsSnapshot().histograms;
      expect(hist['resolve_ms']!.count).toBe(1);
      expect(hist['url_extract_ms']!.count).toBe(1);
      expect(hist['demux_first_frame_ms']!.count).toBe(1);
      expect(hist['ttfa_ms']!.count).toBe(1);
      expect(hist['ttfa_ms']!.p95).toBeLessThan(1000);
      expect(hist['ttfa_ms']!.p99).toBeLessThan(1000);
      expect(hist['voice_ready_ms']!.count).toBe(0);
    } finally {
      await engine.close();
    }
  }, 30_000);

  it('supports hot-swap filters, pause/resume, seek and stop on a worker pipeline', async () => {
    const engine = new NodeLinkEngine({
      sourceEngine: CompositeSourceEngine.newUnrestricted(),
      pipelineWorker: true,
    });
    try {
      const events: RustlinkEvent[] = [];
      engine.on((e) => events.push(e));
      const producer = new FakeProducer(1);
      const fake = new FakeVoice(producer);
      attachFakeVoice(engine, '9002', fake);
      const loaded = await engine.loadTracks(oggTonePath, null);
      if (loaded.kind !== 'Track') throw new Error('expected local Ogg track');

      const player = engine.getOrCreatePlayer('9002');
      await player.playResolved(loaded.track);
      await waitFor(() => producer.frames.length >= 1, 'first Ogg frame');
      expect(player.pipelineMode()).toBe('Passthrough');

      // Hot-swap Passthrough -> DSP through the worker. Keep draining the 1-slot producer so
      // the worker exits backpressure and reaches the frame boundary where the swap happens.
      engine.setFilters('9002', { volume: 0.5 });
      const swapDeadline = Date.now() + 10_000;
      while (player.pipelineMode() !== 'Dsp') {
        producer.drain();
        if (Date.now() > swapDeadline) throw new Error('timed out waiting for worker hot-swap to Dsp');
        await sleep(5);
      }

      // Pause holds position and blocks frame delivery; resume continues.
      player.setPaused(true);
      expect(fake.paused).toBe(true);
      await sleep(30);
      producer.drain();
      const pausedPos = player.positionMs();
      await sleep(40);
      expect(player.positionMs()).toBe(pausedPos);
      expect(producer.frames).toHaveLength(0);
      player.setPaused(false);
      await waitFor(() => producer.frames.length >= 1, 'frame after resume');
      expect(fake.paused).toBe(false);

      // Seek forward, flush and drain to the target.
      producer.drain();
      player.seekMs(400);
      expect(fake.flushCount).toBeGreaterThan(0);
      for (let i = 0; i < 40 && player.positionMs() < 400; i++) {
        producer.drain();
        await sleep(5);
      }
      expect(player.positionMs()).toBeGreaterThanOrEqual(400);

      // Stop drops pending frames and emits TrackEnd stopped; worker is terminated.
      await player.stop();
      expect(player.isPlaying()).toBe(false);
      expect(events.some((e) => e.kind === 'TrackEnd' && e.reason === 'stopped')).toBe(true);
    } finally {
      await engine.close();
    }
  }, 30_000);

  it('is enabled by default for engines owned by startNodeLinkServer', async () => {
    const server = await startNodeLinkServer({
      host: '127.0.0.1',
      port: 0,
      password: '',
      engineOptions: {
        sourceEngine: CompositeSourceEngine.newUnrestricted(),
      },
    });
    try {
      expect(server.ownsEngine).toBe(true);
      expect(server.engine.pipelineWorker).toBe(true);
    } finally {
      await server.close();
    }

    const inline = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    const server2 = await startNodeLinkServer({
      engine: inline,
      host: '127.0.0.1',
      port: 0,
      password: '',
    });
    try {
      expect(server2.ownsEngine).toBe(false);
      expect(server2.engine.pipelineWorker).toBe(false);
    } finally {
      await server2.close();
      await inline.close();
    }
  });

  it('runs a second job on an overflow worker when maxWorkers is 1 (no starvation)', async () => {
    const trackInfo = makeTrackInfo({
      identifier: wavLongPath,
      title: 'long',
      author: 'Local File',
      source: TrackSource.Local,
      uri: `file:///${wavLongPath.replace(/\\/g, '/')}`,
    });
    const track: ResolvedTrack = {
      info: trackInfo,
      streamUrl: wavLongPath,
      headers: {},
      isOpusPassthrough: false,
      containerHint: 'wav',
      client: null,
      sabr: null,
    };

    let releaseFirst = false;
    const firstFrames: OpusFrame[] = [];
    const first = spawnTrackPipelineWorker(
      track,
      {
        tryPush(frame: OpusFrame): boolean {
          if (firstFrames.length === 0 || releaseFirst) {
            firstFrames.push(frame);
            return true;
          }
          return false;
        },
      },
      () => defaultFilterState(),
      { maxWorkers: 1, maxInFlight: 2 },
    );
    await waitFor(() => firstFrames.length === 1, 'first job started and blocked on sink');

    const secondFrames: OpusFrame[] = [];
    const second = spawnTrackPipelineWorker(
      track,
      {
        tryPush(frame: OpusFrame): boolean {
          secondFrames.push(frame);
          return true;
        },
      },
      () => defaultFilterState(),
      { maxWorkers: 1, maxInFlight: 4 },
    );
    await Promise.race([
      second.wait(),
      sleep(8000).then(() => {
        throw new Error('second job starved behind the busy worker');
      }),
    ]);
    expect(secondFrames).toHaveLength(30);

    let firstSettled = false;
    void first.wait().then(() => {
      firstSettled = true;
    });
    await sleep(30);
    expect(firstSettled).toBe(false);

    releaseFirst = true;
    await first.wait();
    expect(firstFrames).toHaveLength(30);
  }, 20_000);

  it('delivers pending worker frames on done and waits for the pacer ring to drain', async () => {
    const engine = new NodeLinkEngine({
      sourceEngine: CompositeSourceEngine.newUnrestricted(),
      pipelineWorker: true,
    });
    try {
      const events: RustlinkEvent[] = [];
      engine.on((e) => events.push(e));
      const producer = new FakeProducer(1);
      const fake = new PacerFakeVoice(producer);
      const player = attachFakeVoice(engine, '9010', fake);

      await engine.play('9010', wavLongPath); // 30 frames = 600ms
      let played = 0;
      const deadline = Date.now() + 15_000;
      while (
        !events.some((e) => e.kind === 'TrackEnd' && e.guildId === '9010') &&
        Date.now() < deadline
      ) {
        if (producer.frames.length > 0) {
          played += 1;
          producer.drain(1);
        }
        await sleep(15);
      }
      expect(played).toBe(30);
      const ends = events.filter((e) => e.kind === 'TrackEnd' && e.guildId === '9010');
      expect(ends).toHaveLength(1);
      expect(ends[0]!.kind === 'TrackEnd' ? ends[0]!.reason : null).toBe('finished');
      expect(player.isPlaying()).toBe(false);
      expect(player.positionMs()).toBe(600);
      expect(player.pipelineTelemetry()?.isFinished()).toBe(true);
    } finally {
      await engine.close();
    }
  }, 30_000);

  it('passes a main-thread speculative byte-0 prefetch to the worker without re-fetching', async () => {
    const payload = buildWavStereo16(48_000, 4_800, 440); // 0.1s -> 5 frames
    const seenRanges: string[] = [];
    const server = createServer((req, res) => {
      const range = typeof req.headers.range === 'string' ? req.headers.range : '';
      seenRanges.push(range);
      const m = /bytes=(\d+)-(\d+)?/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = Math.min(m && m[2] !== undefined ? Number(m[2]) : payload.length - 1, payload.length - 1);
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Accept-Ranges': 'bytes',
        'Content-Type': 'audio/wav',
        Connection: 'close',
      });
      res.end(slice);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/prefetched.wav`;
    try {
      clearPagePrefetchCache();
      const prefetch = registerHttpPagePrefetch(url, {});
      expect(prefetch).not.toBeNull();
      const page = await prefetch!.promise;
      expect(page?.kind).toBe('range');
      expect(seenRanges).toHaveLength(1);

      const track: ResolvedTrack = {
        info: makeTrackInfo({
          identifier: url,
          title: 'prefetched',
          author: 'HTTP',
          source: TrackSource.Http,
          uri: url,
        }),
        streamUrl: url,
        headers: {},
        isOpusPassthrough: false,
        containerHint: 'wav',
        client: null,
        sabr: null,
      };
      const frames: OpusFrame[] = [];
      const handle = spawnTrackPipelineWorker(track, {
        tryPush: (frame) => {
          frames.push(frame);
          return true;
        },
      }, defaultFilterState());
      await handle.wait();
      expect(frames).toHaveLength(5);
      // The worker received the prefetched page in its job message: no second range GET.
      expect(seenRanges).toHaveLength(1);
      expect(seenRanges[0]).toMatch(/^bytes=0-/);
    } finally {
      clearPagePrefetchCache();
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
  });
});
