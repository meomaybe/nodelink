/**
 * NodeLink live network check (real YouTube / Spotify / SoundCloud / HLS / direct HTTP).
 *
 * Exercises the built ESM distribution against public services:
 *   1. source resolution via CompositeSourceEngine (search / track / playlist / HLS / direct)
 *   2. live playback through NodeLinkEngine with a fake voice producer (inline + worker pipelines)
 *   3. the standalone Lavalink v4 server (REST auth + loadtracks, WebSocket session)
 *
 * Discord voice / DAVE / gateway are NOT exercised here (requires real bot credentials; the
 * fake voice sink removes UDP/voice transport from the measurement).
 *
 * Run: npm run live:check          (builds first, then runs this script)
 *      set LIVE_CHECK_JSON=path    to also write machine-readable results.
 *      set LIVE_SKIP_PLAYBACK=1    to run only resolution + server checks.
 *
 * Note: live services can rate-limit or change behavior; a failed check is reported honestly
 * and the script exits with code 1 when any required check fails.
 */
import { writeFileSync } from 'node:fs';
import WebSocket from 'ws';
// Value imports come from the built ESM distribution (same compiled worker users run).
import {
  CompositeSourceEngine,
  NodeLinkEngine,
  startNodeLinkServer,
  trackSourceLabel,
  warmPipelineWorkerPool,
} from '../dist/esm/index.js';
import type {
  ManagedPlayer,
  OpusFrame,
  ResolvedTrack,
  RustlinkEvent,
  VoiceLinkClient,
} from '../src/index.js';

const YT_VIDEO = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const SPOTIFY_TRACK = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';
const SPOTIFY_PLAYLIST = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M';
const SOUNDCLOUD_TRACK = 'https://soundcloud.com/forss/flickermood';
const MP3_SMALL = 'https://download.samplelib.com/mp3/sample-6s.mp3';
const MP3_LARGE = 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3';
const HLS_APPLE_FMP4 =
  'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8';
const HLS_MUX_TS = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';

// ---------------------------------------------------------------------------
// Fake voice sink (pattern shared with bench/ttfa.bench.ts)
// ---------------------------------------------------------------------------

class LiveProducer {
  count = 0;
  nonSilence = 0;
  bytes = 0;
  firstNonSilenceAt: number | null = null;
  private waiter: (() => void) | null = null;

  constructor(private readonly cap: number) {}

  slots(): number {
    return this.count >= this.cap ? 0 : 1_000_000;
  }

  push(frame: OpusFrame): void {
    this.count += 1;
    if (!frame.isSilence && frame.data.length > 0) {
      if (this.firstNonSilenceAt === null) this.firstNonSilenceAt = performance.now();
      this.nonSilence += 1;
      this.bytes += frame.data.length;
    }
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w();
    }
  }

  waitCount(n: number, timeoutMs: number): Promise<boolean> {
    if (this.count >= n) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve(this.count >= n);
      }, timeoutMs);
      const check = (): void => {
        if (this.count >= n) {
          clearTimeout(timer);
          resolve(true);
        } else {
          this.waiter = check;
        }
      };
      this.waiter = check;
    });
  }
}

class LiveVoice {
  stateValue: 'Connecting' | 'Ready' | 'Disconnected' = 'Ready';
  readonly producer: LiveProducer;

  constructor(cap: number) {
    this.producer = new LiveProducer(cap);
  }

  state(): string {
    return this.stateValue;
  }

  async waitReady(_timeoutMs: number): Promise<void> {
    await sleep(5);
    this.stateValue = 'Ready';
  }

  takeAudioProducer(): LiveProducer {
    return this.producer;
  }

  replaceAudioProducer(_producer: unknown): void {
    // The fake producer stays attached forever.
  }

  setPaused(_paused: boolean): void {}

  flush(): void {}

  telemetry(): {
    playerStats: { bufferHealthPct: number; pacerJitterUs: number; packetsSent: number; packetsLost: number };
  } {
    return {
      playerStats: {
        bufferHealthPct: 100,
        pacerJitterUs: 0,
        packetsSent: this.producer.count,
        packetsLost: 0,
      },
    };
  }

  disconnect(): void {
    this.stateValue = 'Disconnected';
  }
}

function attachVoice(engine: NodeLinkEngine, guildId: string, voice: LiveVoice): ManagedPlayer {
  const player = engine.getOrCreatePlayer(guildId);
  const inject = (): void => {
    (player as unknown as { voice: LiveVoice | null }).voice = voice;
  };
  inject();
  player.ensureVoiceClient = () => {
    inject();
    return voice as unknown as VoiceLinkClient;
  };
  return player;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Result reporting
// ---------------------------------------------------------------------------

interface CheckResult {
  section: string;
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
  ttfaMs?: number | null;
}

const results: CheckResult[] = [];

function record(section: string, name: string, ok: boolean, ms: number, detail: string, ttfaMs?: number | null): void {
  results.push({ section, name, ok, ms, detail, ttfaMs });
  const mark = ok ? 'PASS' : 'FAIL';
  const ttfa = ttfaMs !== undefined && ttfaMs !== null ? ` ttfa=${ttfaMs.toFixed(0)}ms` : '';
  console.log(`  [${mark}] ${name.padEnd(24)} ${String(Math.round(ms)).padStart(6)}ms${ttfa}  ${detail}`);
}

function section(title: string): void {
  console.log(`\n== ${title} ==`);
}

// ---------------------------------------------------------------------------
// 1. Source resolution
// ---------------------------------------------------------------------------

interface ResolveCheck {
  key: string;
  label: string;
  query: string;
  expect: 'Search' | 'Track' | 'Playlist' | 'Empty' | 'Error';
  validate?: (result: Record<string, unknown>) => string | null;
}

interface ResolvedEntry {
  resultKind: string;
  ms: number;
  track: ResolvedTrack | null;
  detail: string;
}

const resolvedTrackByKey = new Map<string, ResolvedTrack>();

function describeLoadResult(res: unknown): string {
  const r = res as {
    kind?: string;
    tracks?: unknown[];
    playlist?: { name?: string; tracks?: unknown[] };
    track?: ResolvedTrack;
  };
  switch (r.kind) {
    case 'Track': {
      const t = r.track!;
      const host = (() => {
        try {
          return new URL(t.streamUrl).host;
        } catch {
          return 'n/a';
        }
      })();
      return `Track "${t.info.title}" src=${trackSourceLabel(t.info.source)} hint=${t.containerHint} opusPassthrough=${t.isOpusPassthrough} dur=${t.info.durationMs} host=${host}`;
    }
    case 'Search':
      return `Search(${r.tracks?.length ?? 0})`;
    case 'Playlist':
      return `Playlist "${r.playlist?.name ?? ''}" (${r.playlist?.tracks?.length ?? 0})`;
    case 'Empty':
      return 'Empty';
    case 'Error':
      return `Error(${String((res as { message?: string }).message ?? '')})`;
    default:
      return String(r.kind);
  }
}

async function runResolveChecks(sources: CompositeSourceEngine): Promise<void> {
  section('Source resolution (real network, built dist/esm)');
  const checks: ResolveCheck[] = [
    { key: 'ytsearch', label: 'ytsearch', query: 'ytsearch:Me at the zoo', expect: 'Search' },
    {
      key: 'youtube',
      label: 'youtube-video',
      query: YT_VIDEO,
      expect: 'Track',
      validate: (t) => (String(t.source) === 'YouTube' ? null : `expected YouTube, got ${String(t.source)}`),
    },
    {
      key: 'spotify-track',
      label: 'spotify-track',
      query: SPOTIFY_TRACK,
      expect: 'Track',
      validate: (t) => (Number(t.durationMs) > 0 ? null : 'missing duration'),
    },
    { key: 'spotify-playlist', label: 'spotify-playlist', query: SPOTIFY_PLAYLIST, expect: 'Playlist' },
    {
      key: 'soundcloud',
      label: 'soundcloud-track',
      query: SOUNDCLOUD_TRACK,
      expect: 'Track',
      validate: (t) => (t.containerHint === 'hls' ? null : `expected hls hint, got ${String(t.containerHint)}`),
    },
    { key: 'scsearch', label: 'scsearch', query: 'scsearch:lofi hip hop', expect: 'Search' },
    {
      key: 'mp3-small',
      label: 'direct-mp3-small',
      query: MP3_SMALL,
      expect: 'Track',
      validate: (t) => (t.containerHint === 'mp3' ? null : `expected mp3 hint, got ${String(t.containerHint)}`),
    },
    { key: 'mp3-large', label: 'direct-mp3-large', query: MP3_LARGE, expect: 'Track' },
    {
      key: 'hls-apple',
      label: 'hls-apple-fmp4',
      query: HLS_APPLE_FMP4,
      expect: 'Track',
      validate: (t) => (t.containerHint === 'hls' ? null : `expected hls hint, got ${String(t.containerHint)}`),
    },
    { key: 'hls-mux', label: 'hls-mux-ts', query: HLS_MUX_TS, expect: 'Track' },
  ];

  for (const check of checks) {
    const t0 = performance.now();
    try {
      const res = await sources.load(check.query, '1');
      const ms = performance.now() - t0;
      const kind = (res as { kind: string }).kind;
      let detail = describeLoadResult(res);
      let ok = kind === check.expect;
      if (ok && check.expect === 'Track') {
        const track = (res as { track: ResolvedTrack }).track;
        resolvedTrackByKey.set(check.key, track);
        if (check.validate) {
          const problem = check.validate({
            source: track.info.source,
            containerHint: track.containerHint,
            durationMs: track.info.durationMs,
          });
          if (problem !== null) {
            ok = false;
            detail = `${detail} (${problem})`;
          }
        }
      }
      if (ok && check.expect === 'Search') {
        const count = ((res as { tracks?: unknown[] }).tracks ?? []).length;
        if (count === 0) {
          ok = false;
          detail = `${detail} (empty search result)`;
        }
      }
      if (ok && check.expect === 'Playlist') {
        const count = ((res as { playlist?: { tracks?: unknown[] } }).playlist?.tracks ?? []).length;
        if (count === 0) {
          ok = false;
          detail = `${detail} (empty playlist)`;
        }
      }
      if (!ok && kind !== check.expect) detail = `expected ${check.expect}, got ${detail}`;
      record('resolve', check.label, ok, ms, detail);
    } catch (err) {
      const ms = performance.now() - t0;
      record('resolve', check.label, false, ms, `${(err as Error).name}: ${(err as Error).message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Live playback (fake voice)
// ---------------------------------------------------------------------------

interface PlayOptions {
  worker: boolean;
  cap?: number;
  timeoutMs?: number;
  expectError?: string;
}

async function playLive(
  sources: CompositeSourceEngine,
  name: string,
  track: ResolvedTrack,
  opts: PlayOptions,
): Promise<CheckResult | null> {
  const cap = opts.cap ?? 25;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const guildId = opts.worker ? '2' : '1';
  const engine = new NodeLinkEngine({
    sourceEngine: sources,
    pipelineWorker: opts.worker,
    config: { playerUpdateIntervalMs: 600_000, statsIntervalMs: 600_000 },
  });
  const voice = new LiveVoice(cap);
  attachVoice(engine, guildId, voice);
  let exception: string | null = null;
  let endReason: string | null = null;
  engine.on((event: RustlinkEvent) => {
    if (event.guildId !== undefined && String(event.guildId) !== guildId) return;
    if (event.kind === 'TrackException') exception = event.exception.message;
    if (event.kind === 'TrackEnd') endReason = event.reason;
  });

  const t0 = performance.now();
  try {
    await engine.play(guildId, track, { requester: '1' });
    if (opts.expectError !== undefined) {
      const deadline = Date.now() + Math.min(timeoutMs, 10_000);
      while (exception === null && endReason === null && Date.now() < deadline) {
        await sleep(10);
      }
      const ms = performance.now() - t0;
      const message = exception ?? '';
      const ok =
        exception !== null &&
        message.includes(opts.expectError) &&
        voice.producer.count === 0 &&
        ms < 10_000;
      const detail = `expected error containing "${opts.expectError}" -> exception=${JSON.stringify(message)} end=${endReason ?? 'n/a'} frames=${voice.producer.count}`;
      const result: CheckResult = { section: 'playback', name, ok, ms, detail, ttfaMs: null };
      results.push(result);
      console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name.padEnd(24)} ${String(Math.round(ms)).padStart(6)}ms  ${detail}`);
      return result;
    }

    const got = await voice.producer.waitCount(cap, timeoutMs);
    const p = voice.producer;
    const ttfa = p.firstNonSilenceAt !== null ? p.firstNonSilenceAt - t0 : null;
    const ok =
      got &&
      p.nonSilence >= cap &&
      p.bytes > 0 &&
      exception === null &&
      (endReason === null || endReason === 'finished');
    const ms = performance.now() - t0;
    const detail = `worker=${opts.worker} frames=${p.count}/${cap} nonSilence=${p.nonSilence} bytes=${p.bytes} end=${endReason ?? 'n/a'} exception=${exception ? JSON.stringify(exception.slice(0, 160)) : 'none'}`;
    const result: CheckResult = { section: 'playback', name, ok, ms, detail, ttfaMs: ttfa };
    results.push(result);
    const mark = ok ? 'PASS' : 'FAIL';
    console.log(
      `  [${mark}] ${name.padEnd(24)} ${String(Math.round(ms)).padStart(6)}ms ttfa=${ttfa !== null ? ttfa.toFixed(0) + 'ms' : 'n/a'}  ${detail}`,
    );
    return result;
  } catch (err) {
    const ms = performance.now() - t0;
    const detail = `${(err as Error).name}: ${(err as Error).message}`;
    const result: CheckResult = { section: 'playback', name, ok: false, ms, detail, ttfaMs: null };
    results.push(result);
    console.log(`  [FAIL] ${name.padEnd(24)} ${String(Math.round(ms)).padStart(6)}ms  ${detail}`);
    return result;
  } finally {
    try {
      await engine.destroyPlayer(guildId);
    } catch {
      // ignore
    }
    await engine.close();
  }
}

async function runPlaybackChecks(sources: CompositeSourceEngine): Promise<void> {
  section('Live playback (NodeLinkEngine + fake voice; real network)');
  if (process.env['LIVE_SKIP_PLAYBACK'] === '1') {
    console.log('  skipped (LIVE_SKIP_PLAYBACK=1)');
    return;
  }

  // Pre-warm the shared pipeline worker pool so worker checks measure steady-state TTFA
  // (equivalent to a server that has been up before receiving its first track).
  warmPipelineWorkerPool();
  await sleep(1200);

  const targets: Array<{ name: string; trackKey: string; worker: boolean; timeoutMs?: number }> = [
    { name: 'youtube-inline', trackKey: 'youtube', worker: false, timeoutMs: 20_000 },
    { name: 'youtube-worker', trackKey: 'youtube', worker: true, timeoutMs: 20_000 },
    { name: 'spotify-inline', trackKey: 'spotify-track', worker: false, timeoutMs: 20_000 },
    { name: 'soundcloud-inline', trackKey: 'soundcloud', worker: false, timeoutMs: 20_000 },
    { name: 'soundcloud-worker', trackKey: 'soundcloud', worker: true, timeoutMs: 20_000 },
    { name: 'mp3-small-inline', trackKey: 'mp3-small', worker: false, timeoutMs: 15_000 },
    { name: 'mp3-small-worker', trackKey: 'mp3-small', worker: true, timeoutMs: 15_000 },
    { name: 'mp3-large-inline', trackKey: 'mp3-large', worker: false, timeoutMs: 20_000 },
    { name: 'hls-apple-inline', trackKey: 'hls-apple', worker: false, timeoutMs: 20_000 },
    { name: 'hls-apple-worker', trackKey: 'hls-apple', worker: true, timeoutMs: 20_000 },
  ];

  for (const target of targets) {
    const track = resolvedTrackByKey.get(target.trackKey);
    if (track === undefined) {
      record('playback', target.name, false, 0, `skipped: no resolved track for '${target.trackKey}'`);
      continue;
    }
    await playLive(sources, target.name, track, {
      worker: target.worker,
      timeoutMs: target.timeoutMs,
    });
  }

  const muxTrack = resolvedTrackByKey.get('hls-mux');
  if (muxTrack !== undefined) {
    await playLive(sources, 'hls-mux-reject', muxTrack, {
      worker: false,
      expectError: 'MPEG-TS',
    });
  }
}

// ---------------------------------------------------------------------------
// 3. Lavalink v4 server (REST + WebSocket)
// ---------------------------------------------------------------------------

interface WsClient {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  waitFor(predicate: (msg: Record<string, unknown>) => boolean, label: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function openWs(url: string, headers: Record<string, string>, timeoutMs = 15_000): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];
    let opened = false;

    const timer = setTimeout(() => {
      if (!opened) {
        ws.terminate();
        reject(new Error(`WebSocket connect timeout (${url})`));
      }
    }, timeoutMs);

    ws.on('open', () => {
      opened = true;
      clearTimeout(timer);
      resolve(client);
    });
    ws.on('error', (err) => {
      if (!opened) {
        clearTimeout(timer);
        reject(err);
      }
    });
    ws.on('message', (data) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.predicate(msg)) {
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });

    const client: WsClient = {
      ws,
      messages,
      waitFor(predicate, label, waitTimeoutMs = 15_000): Promise<Record<string, unknown>> {
        const existing = messages.find(predicate);
        if (existing !== undefined) return Promise.resolve(existing);
        return new Promise((resolveWait, rejectWait) => {
          const t = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            rejectWait(new Error(`timed out waiting for WS ${label}`));
          }, waitTimeoutMs);
          const entry = {
            predicate,
            resolve: (msg: Record<string, unknown>) => {
              clearTimeout(t);
              resolveWait(msg);
            },
          };
          waiters.push(entry);
        });
      },
      close(): Promise<void> {
        return new Promise((resolveClose) => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolveClose();
            return;
          }
          const t = setTimeout(() => {
            ws.terminate();
            resolveClose();
          }, 2000);
          ws.once('close', () => {
            clearTimeout(t);
            resolveClose();
          });
          ws.close();
        });
      },
    };
  });
}

async function runServerChecks(sources: CompositeSourceEngine): Promise<void> {
  section('Lavalink v4 server (startNodeLinkServer, real loadtracks)');
  const password = 'live-check-secret';
  const server = await startNodeLinkServer({
    host: '127.0.0.1',
    port: 0,
    password,
    sourceEngine: sources,
    engineOptions: { pipelineWorker: true },
    engineConfig: { playerUpdateIntervalMs: 600_000, statsIntervalMs: 600_000 },
  });

  const auth = { Authorization: password };
  const httpGet = async (
    name: string,
    path: string,
    headers: Record<string, string>,
    validate: (status: number, body: string) => { ok: boolean; detail: string },
  ): Promise<void> => {
    const t0 = performance.now();
    try {
      const res = await fetch(`${server.url}${path}`, {
        headers,
        signal: AbortSignal.timeout(45_000),
      });
      const body = await res.text();
      const { ok, detail } = validate(res.status, body);
      record('server', name, ok, performance.now() - t0, detail);
    } catch (err) {
      record('server', name, false, performance.now() - t0, `${(err as Error).name}: ${(err as Error).message}`);
    }
  };

  try {
    await httpGet('GET /version (no auth)', '/version', {}, (status) => ({
      ok: status === 401,
      detail: `status=${status} (expected 401)`,
    }));
    await httpGet('GET /version (auth)', '/version', auth, (status, body) => ({
      ok: status === 200 && body.includes('4.0.0-rustlink'),
      detail: `status=${status} body=${JSON.stringify(body.slice(0, 60))}`,
    }));
    await httpGet('GET /v4/info', '/v4/info', auth, (status, body) => {
      try {
        const json = JSON.parse(body) as { sourceManagers?: string[]; filters?: string[] };
        const managers = json.sourceManagers ?? [];
        const expected = ['youtube', 'spotify', 'soundcloud', 'hls', 'http'];
        const missing = expected.filter((m) => !managers.includes(m));
        return {
          ok: status === 200 && missing.length === 0 && (json.filters?.length ?? 0) > 0,
          detail: `status=${status} sourceManagers=[${managers.join(',')}] filters=${json.filters?.length ?? 0}`,
        };
      } catch (err) {
        return { ok: false, detail: `invalid JSON: ${(err as Error).message}` };
      }
    });
    await httpGet(
      'loadtracks ytsearch',
      `/v4/loadtracks?identifier=${encodeURIComponent('ytsearch:Me at the zoo')}`,
      auth,
      (status, body) => {
        try {
          const json = JSON.parse(body) as { loadType?: string; data?: unknown[] };
          const count = json.data?.length ?? 0;
          return {
            ok: status === 200 && json.loadType === 'search' && count > 0,
            detail: `status=${status} loadType=${json.loadType} results=${count}`,
          };
        } catch (err) {
          return { ok: false, detail: `invalid JSON: ${(err as Error).message}` };
        }
      },
    );
    await httpGet(
      'loadtracks soundcloud',
      `/v4/loadtracks?identifier=${encodeURIComponent(SOUNDCLOUD_TRACK)}`,
      auth,
      (status, body) => {
        try {
          const json = JSON.parse(body) as {
            loadType?: string;
            data?: { encoded?: string; info?: { title?: string; sourceName?: string } };
          };
          const info = json.data?.info;
          return {
            ok:
              status === 200 &&
              json.loadType === 'track' &&
              info?.title === 'Flickermood' &&
              info?.sourceName === 'soundcloud' &&
              (json.data?.encoded?.length ?? 0) > 0,
            detail: `status=${status} loadType=${json.loadType} title=${JSON.stringify(info?.title)} source=${info?.sourceName} encodedLen=${json.data?.encoded?.length ?? 0}`,
          };
        } catch (err) {
          return { ok: false, detail: `invalid JSON: ${(err as Error).message}` };
        }
      },
    );
    await httpGet(
      'loadtracks spotify',
      `/v4/loadtracks?identifier=${encodeURIComponent(SPOTIFY_TRACK)}`,
      auth,
      (status, body) => {
        try {
          const json = JSON.parse(body) as {
            loadType?: string;
            data?: { info?: { title?: string; sourceName?: string } };
          };
          const info = json.data?.info;
          return {
            ok: status === 200 && json.loadType === 'track' && (info?.title?.length ?? 0) > 0,
            detail: `status=${status} loadType=${json.loadType} title=${JSON.stringify(info?.title)} source=${info?.sourceName}`,
          };
        } catch (err) {
          return { ok: false, detail: `invalid JSON: ${(err as Error).message}` };
        }
      },
    );
    await httpGet(
      'loadtracks direct mp3',
      `/v4/loadtracks?identifier=${encodeURIComponent(MP3_SMALL)}`,
      auth,
      (status, body) => {
        try {
          const json = JSON.parse(body) as {
            loadType?: string;
            data?: { info?: { sourceName?: string; uri?: string } };
          };
          const info = json.data?.info;
          return {
            ok: status === 200 && json.loadType === 'track' && info?.sourceName === 'http',
            detail: `status=${status} loadType=${json.loadType} source=${info?.sourceName} uri=${info?.uri}`,
          };
        } catch (err) {
          return { ok: false, detail: `invalid JSON: ${(err as Error).message}` };
        }
      },
    );

    // WebSocket session: ready payload, ping/pong, session players endpoint.
    const wsT0 = performance.now();
    try {
      const client = await openWs(server.wsUrl, {
        ...auth,
        'User-Id': '123456789012345678',
        'Client-Name': 'nodelink-live-check',
      });
      try {
        const ready = await client.waitFor((m) => m['op'] === 'ready', 'ready');
        const sessionId = String(ready['sessionId'] ?? '');
        const userId = server.engine.resolveUserId(sessionId);
        const pongPromise = new Promise<Buffer>((resolvePong, rejectPong) => {
          const t = setTimeout(() => rejectPong(new Error('pong timeout')), 3000);
          client.ws.once('pong', (data) => {
            clearTimeout(t);
            resolvePong(Buffer.from(data as Buffer));
          });
        });
        client.ws.ping(Buffer.from('nodelink-live-ping'));
        const pong = await pongPromise;
        const playersRes = await fetch(`${server.url}/v4/sessions/${encodeURIComponent(sessionId)}/players`, {
          headers: auth,
          signal: AbortSignal.timeout(10_000),
        });
        const playersBody = await playersRes.text();
        const ok =
          sessionId.length > 0 &&
          ready['resumed'] === false &&
          userId === '123456789012345678' &&
          pong.toString() === 'nodelink-live-ping' &&
          playersRes.status === 200;
        record(
          'server',
          'WS ready + ping/pong',
          ok,
          performance.now() - wsT0,
          `sessionId=${sessionId} userId=${userId ?? 'n/a'} resumed=${String(ready['resumed'])} playersStatus=${playersRes.status} body=${playersBody.slice(0, 40)}`,
        );
      } finally {
        await client.close();
      }
    } catch (err) {
      record('server', 'WS ready + ping/pong', false, performance.now() - wsT0, `${(err as Error).name}: ${(err as Error).message}`);
    }
  } finally {
    await server.close();
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`NodeLink live check — Node ${process.version}, built dist/esm`);
  const sources = CompositeSourceEngine.new();

  await runResolveChecks(sources);
  await runPlaybackChecks(sources);
  await runServerChecks(sources);

  const failed = results.filter((r) => !r.ok);
  const playbackTtfa = results
    .filter((r) => r.section === 'playback' && r.ok && typeof r.ttfaMs === 'number')
    .map((r) => r.ttfaMs as number)
    .sort((a, b) => a - b);
  if (playbackTtfa.length > 0) {
    const p50 = playbackTtfa[Math.min(playbackTtfa.length - 1, Math.ceil(0.5 * playbackTtfa.length) - 1)]!;
    const p95 = playbackTtfa[Math.min(playbackTtfa.length - 1, Math.ceil(0.95 * playbackTtfa.length) - 1)]!;
    console.log(
      `\nLive playback TTFA (fake voice, ${playbackTtfa.length} passing targets): p50=${p50.toFixed(0)}ms p95=${p95.toFixed(0)}ms max=${playbackTtfa[playbackTtfa.length - 1]!.toFixed(0)}ms`,
    );
  }
  console.log(
    `\nSummary: ${results.length - failed.length}/${results.length} checks passed, ${failed.length} failed`,
  );
  if (failed.length > 0) {
    for (const f of failed) console.log(`  FAILED: ${f.section}/${f.name}: ${f.detail}`);
  }

  const jsonPath = process.env['LIVE_CHECK_JSON'];
  if (jsonPath !== undefined && jsonPath !== '') {
    writeFileSync(
      jsonPath,
      JSON.stringify({ node: process.version, checkedAt: new Date().toISOString(), results }, null, 2),
      'utf8',
    );
    console.log(`Wrote JSON results to ${jsonPath}`);
  }
  if (failed.length > 0) process.exitCode = 1;
}

await main();
