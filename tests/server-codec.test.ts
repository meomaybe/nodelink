import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  CompositeSourceEngine,
  DEFAULT_LAVALINK_SERVER_CONFIG,
  EngineError,
  LoadResult,
  NodeLinkEngine,
  TrackSource,
  createNodeLink,
  decodeTrack,
  encodeTrack,
  makeTrackInfo,
  runLavalinkV4Server,
  startLavalinkV4Server,
  startNodeLinkServer,
  type ManagedPlayer,
  type OpusFrame,
  type ResolvedTrack,
  type Snowflake,
  type TrackInfo,
} from '../src/index.js';
import type { VoiceLinkClient } from '../src/voice-link/connection.js';

// ---------------------------------------------------------------------------
// Helpers / fixtures
// ---------------------------------------------------------------------------

const TEST_PASSWORD = 'testpass';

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

let fixtureDir = '';
let wavPath = '';

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'nodelink-server-test-'));
  wavPath = join(fixtureDir, 'stub-playable.wav');
  writeFileSync(wavPath, buildWavStereo16(48_000, 4_800, 440)); // 0.1s -> 5 Opus frames
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

// ---------------------------------------------------------------------------
// Deterministic source-engine stub (no network)
// ---------------------------------------------------------------------------

class StubSourceEngine {
  readonly loads: Array<{ query: string; requester: Snowflake | null }> = [];

  constructor(private readonly playableWav: string) {}

  name(): string {
    return 'stub';
  }

  canHandle(): boolean {
    return true;
  }

  async warmup(): Promise<void> {
    // no-op
  }

  private makeInfo(identifier: string): TrackInfo {
    return makeTrackInfo({
      identifier,
      title: `Title ${identifier}`,
      author: `Author ${identifier}`,
      durationMs: 200_000,
      isStream: false,
      isSeekable: true,
      uri: `https://example.com/${identifier}`,
      artworkUrl: `https://example.com/${identifier}.jpg`,
      source: TrackSource.YouTube,
      requester: null,
    });
  }

  playableResolved(): ResolvedTrack {
    return {
      info: makeTrackInfo({
        identifier: 'stub:playable',
        title: 'Stub Playable',
        author: 'Stub Artist',
        durationMs: 100,
        isStream: false,
        isSeekable: true,
        uri: 'file:///stub/playable.wav',
        artworkUrl: null,
        source: TrackSource.Local,
        requester: null,
      }),
      streamUrl: this.playableWav,
      headers: {},
      isOpusPassthrough: false,
      containerHint: 'wav',
      client: null,
      sabr: null,
    };
  }

  async load(query: string, requester: Snowflake | null): Promise<LoadResult> {
    this.loads.push({ query, requester });
    if (query === 'stub:playable') return LoadResult.track(this.playableResolved());
    if (query === 'stub:track') {
      const info: TrackInfo = { ...this.makeInfo('stub-track'), requester };
      return LoadResult.track({
        info,
        streamUrl: 'https://example.com/stub-track',
        headers: {},
        isOpusPassthrough: false,
        containerHint: null,
        client: null,
        sabr: null,
      });
    }
    if (query === 'stub:playlist') {
      return LoadResult.playlist({
        name: 'Stub List',
        selectedTrack: 1,
        tracks: [this.makeInfo('p1'), this.makeInfo('p2')],
      });
    }
    if (query === 'stub:playlist-null') {
      return LoadResult.playlist({
        name: 'No Selection',
        selectedTrack: null,
        tracks: [this.makeInfo('n1')],
      });
    }
    if (query === 'stub:search') return LoadResult.search([this.makeInfo('s1'), this.makeInfo('s2')]);
    if (query === 'stub:empty') return LoadResult.empty();
    if (query === 'stub:error') return LoadResult.error('stub load failure');
    throw EngineError.source(`unknown stub query: ${query}`);
  }

  async resolveTrack(info: TrackInfo): Promise<ResolvedTrack> {
    return {
      info,
      streamUrl: this.playableWav,
      headers: {},
      isOpusPassthrough: false,
      containerHint: 'wav',
      client: null,
      sabr: null,
    };
  }
}

function asSourceEngine(stub: StubSourceEngine): CompositeSourceEngine {
  return stub as unknown as CompositeSourceEngine;
}

// ---------------------------------------------------------------------------
// Fake voice pieces
// ---------------------------------------------------------------------------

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
  waitReadyCalls: number[] = [];

  constructor(producer: FakeProducer | null) {
    this.activeProducer = producer;
  }

  state(): string {
    return this.stateValue;
  }

  async waitReady(timeoutMs: number): Promise<void> {
    this.waitReadyCalls.push(timeoutMs);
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

  telemetry(): { playerStats: { bufferHealthPct: number; pacerJitterUs: number; packetsSent: number; packetsLost: number } } {
    return {
      playerStats: { bufferHealthPct: 0, pacerJitterUs: 0, packetsSent: 0, packetsLost: 0 },
    };
  }

  disconnect(): void {
    this.disconnectCount += 1;
    this.stateValue = 'Disconnected';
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

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: () => unknown;
}

async function httpReq(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    auth?: string | null;
    body?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.auth !== null) headers['Authorization'] = opts.auth ?? TEST_PASSWORD;
  const init: RequestInit = { method: opts.method ?? 'GET', headers };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = opts.body;
  }
  init.signal = AbortSignal.timeout(10_000);
  const res = await fetch(`${baseUrl}${path}`, init);
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: () => JSON.parse(text) as unknown,
  };
}

// ===========================================================================
// HTTP REST API
// ===========================================================================

describe('Lavalink v4 HTTP server: auth, version, info, stats', () => {
  it('serves /version, /v4/info, /v4/stats, enforces auth, and 404s unknown routes', async () => {
    const stub = new StubSourceEngine(wavPath);
    const engine = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
    const handle = await startLavalinkV4Server(engine, {
      host: '127.0.0.1',
      port: 0,
      password: TEST_PASSWORD,
    });
    try {
      expect(runLavalinkV4Server).toBe(startLavalinkV4Server);
      expect(handle.host).toBe('127.0.0.1');
      expect(handle.port).toBeGreaterThan(0);
      expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);
      expect(handle.wsUrl).toBe(`ws://127.0.0.1:${handle.port}/v4/websocket`);

      // Auth required for every route.
      const noAuth = await httpReq(handle.url, '/version', { auth: null });
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get('content-type')).toContain('application/json');
      expect(noAuth.headers.get('lavalink-api-version')).toBe('4');
      expect(noAuth.json()).toEqual({
        status: 401,
        error: 'Unauthorized',
        message: 'Invalid authorization password',
      });

      const wrongAuth = await httpReq(handle.url, '/v4/info', { auth: 'wrong-pass' });
      expect(wrongAuth.status).toBe(401);
      expect(wrongAuth.json()).toEqual({
        status: 401,
        error: 'Unauthorized',
        message: 'Invalid authorization password',
      });

      // GET /version (plain text, no API header).
      const version = await httpReq(handle.url, '/version');
      expect(version.status).toBe(200);
      expect(version.text).toBe('4.0.0-rustlink');
      expect(version.headers.get('content-type')).toContain('text/plain');
      expect(version.headers.get('lavalink-api-version')).toBeNull();

      // GET /v4/info (exact payload).
      const infoRes = await httpReq(handle.url, '/v4/info');
      expect(infoRes.status).toBe(200);
      expect(infoRes.headers.get('lavalink-api-version')).toBe('4');
      expect(infoRes.json()).toEqual({
        version: { semver: '4.0.0-rustlink', major: 4, minor: 0, patch: 0, preRelease: 'rustlink' },
        buildTime: 0,
        git: { branch: 'main', commit: 'rustlink', commitTime: 0 },
        jvm: 'rustc-native',
        lavaplayer: 'rustlink-media-core',
        sourceManagers: ['youtube', 'spotify', 'soundcloud', 'hls', 'http', 'local'],
        filters: [
          'volume',
          'equalizer',
          'timescale',
          'karaoke',
          'tremolo',
          'vibrato',
          'rotation',
          'lowPass',
          'distortion',
          'channelMix',
        ],
        plugins: [
          { name: 'rustlink-youtube-quickjs', version: '1.0.0' },
          { name: 'rustlink-sabr-ump', version: '1.0.0' },
        ],
      });

      // GET /v4/stats.
      const statsRes = await httpReq(handle.url, '/v4/stats');
      expect(statsRes.status).toBe(200);
      const stats = statsRes.json() as Record<string, unknown>;
      expect(stats['op']).toBe('stats');
      expect(stats['players']).toBe(0);
      expect(stats['playingPlayers']).toBe(0);
      expect(typeof stats['uptime']).toBe('number');
      expect(stats['uptime'] as number).toBeGreaterThanOrEqual(0);
      expect(stats['memory']).toEqual({ free: 0, used: 0, allocated: 0, reservable: 0 });
      expect(stats['cpu']).toEqual({
        cores: availableParallelism(),
        systemLoad: 0,
        lavalinkLoad: 0,
      });
      expect(stats['frameStats']).toBeNull();

      // Fallback 404 and method mismatch.
      const notFound = await httpReq(handle.url, '/v4/does-not-exist?x=1');
      expect(notFound.status).toBe(404);
      expect(notFound.headers.get('lavalink-api-version')).toBe('4');
      expect(notFound.json()).toEqual({
        status: 404,
        error: 'Not Found',
        path: '/v4/does-not-exist',
      });
      const postVersion = await httpReq(handle.url, '/version', { method: 'POST' });
      expect(postVersion.status).toBe(404);
      expect(postVersion.json()).toEqual({ status: 404, error: 'Not Found', path: '/version' });
    } finally {
      await handle.close();
      await engine.close();
    }
  });
});

describe('Lavalink v4 HTTP server: loadtracks, decodetrack(s), sessions', () => {
  it('handles loadtracks variants, decode endpoints and session routes', async () => {
    const stub = new StubSourceEngine(wavPath);
    const engine = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
    const handle = await startLavalinkV4Server(engine, {
      host: '127.0.0.1',
      port: 0,
      password: TEST_PASSWORD,
    });
    try {
      // ---- /v4/loadtracks: Track ----
      const rt = await httpReq(handle.url, '/v4/loadtracks?identifier=stub%3Atrack');
      expect(rt.status).toBe(200);
      expect(rt.headers.get('content-type')).toContain('application/json');
      expect(rt.headers.get('lavalink-api-version')).toBe('4');
      const jt = rt.json() as {
        loadType: string;
        data: {
          encoded: string;
          info: Record<string, unknown>;
          pluginInfo: Record<string, unknown>;
          userData: Record<string, unknown>;
        };
      };
      expect(jt.loadType).toBe('track');
      expect(jt.data.info).toEqual({
        identifier: 'stub-track',
        isSeekable: true,
        author: 'Author stub-track',
        length: 200_000,
        isStream: false,
        position: 0,
        title: 'Title stub-track',
        uri: 'https://example.com/stub-track',
        artworkUrl: 'https://example.com/stub-track.jpg',
        isrc: null,
        sourceName: 'youtube',
      });
      expect(jt.data.pluginInfo).toEqual({});
      expect(jt.data.userData).toEqual({});
      expect(typeof jt.data.encoded).toBe('string');
      expect(decodeTrack(jt.data.encoded).info.identifier).toBe('stub-track');
      expect(stub.loads.at(-1)).toEqual({ query: 'stub:track', requester: null });

      // ---- Playlist (selected + unselected) ----
      const rp = await httpReq(handle.url, '/v4/loadtracks?identifier=stub%3Aplaylist');
      const jp = rp.json() as {
        loadType: string;
        data: {
          info: { name: string; selectedTrack: number };
          pluginInfo: Record<string, unknown>;
          tracks: Array<{ encoded: string; info: { identifier: string; sourceName: string } }>;
        };
      };
      expect(jp.loadType).toBe('playlist');
      expect(jp.data.info).toEqual({ name: 'Stub List', selectedTrack: 1 });
      expect(jp.data.pluginInfo).toEqual({});
      expect(jp.data.tracks).toHaveLength(2);
      expect(jp.data.tracks.map((t) => t.info.identifier)).toEqual(['p1', 'p2']);
      expect(jp.data.tracks.every((t) => t.info.sourceName === 'youtube' && t.encoded.length > 0)).toBe(
        true,
      );

      const rpn = await httpReq(handle.url, '/v4/loadtracks?identifier=stub%3Aplaylist-null');
      const jpn = rpn.json() as { loadType: string; data: { info: { name: string; selectedTrack: number } } };
      expect(jpn.loadType).toBe('playlist');
      expect(jpn.data.info).toEqual({ name: 'No Selection', selectedTrack: -1 });

      // ---- Search ----
      const rs = await httpReq(handle.url, '/v4/loadtracks?identifier=stub%3Asearch');
      const js = rs.json() as { loadType: string; data: Array<{ info: { identifier: string } }> };
      expect(js.loadType).toBe('search');
      expect(js.data.map((t) => t.info.identifier)).toEqual(['s1', 's2']);

      // ---- Empty ----
      const re = await httpReq(handle.url, '/v4/loadtracks?identifier=stub%3Aempty');
      expect(re.status).toBe(200);
      expect(re.json()).toEqual({ loadType: 'empty', data: {} });

      // ---- Error result returned by source ----
      const rerr = await httpReq(handle.url, '/v4/loadtracks?identifier=stub%3Aerror');
      expect(rerr.status).toBe(200);
      expect(rerr.json()).toEqual({
        loadType: 'error',
        data: { message: 'stub load failure', severity: 'common', cause: 'rustlink::source_engine' },
      });

      // ---- Thrown source error -> 200 with severity "fault"; '+' decoded as space ----
      const rthrow = await httpReq(handle.url, '/v4/loadtracks?identifier=stub%3Aunknown+query');
      expect(rthrow.status).toBe(200);
      expect(rthrow.json()).toEqual({
        loadType: 'error',
        data: {
          message: 'source resolution error: unknown stub query: stub:unknown query',
          severity: 'fault',
          cause: 'rustlink::source_engine',
        },
      });
      expect(stub.loads.at(-1)).toEqual({ query: 'stub:unknown query', requester: null });

      // ---- /v4/decodetrack ----
      const validInfo = makeTrackInfo({
        identifier: 'dec-1',
        title: 'Decode Me',
        author: 'Decode Author',
        durationMs: 12_345,
        isStream: false,
        isSeekable: true,
        uri: 'https://example.com/dec',
        artworkUrl: 'https://example.com/art.jpg',
        source: TrackSource.SoundCloud,
        requester: '1',
      });
      const validEncoded = encodeTrack(validInfo);
      const rd = await httpReq(
        handle.url,
        `/v4/decodetrack?encodedTrack=${encodeURIComponent(validEncoded)}`,
      );
      expect(rd.status).toBe(200);
      expect(rd.json()).toEqual({
        encoded: validEncoded,
        info: {
          identifier: 'dec-1',
          isSeekable: true,
          author: 'Decode Author',
          length: 12_345,
          isStream: false,
          position: 0,
          title: 'Decode Me',
          uri: 'https://example.com/dec',
          artworkUrl: 'https://example.com/art.jpg',
          isrc: null,
          sourceName: 'soundcloud',
        },
        pluginInfo: {},
        userData: {},
      });

      const rdBad = await httpReq(handle.url, '/v4/decodetrack?encodedTrack=!!!not-base64!!!');
      expect(rdBad.status).toBe(400);
      expect(rdBad.json()).toEqual({
        status: 400,
        error: 'Bad Request',
        message: 'source resolution error: invalid base64 in encoded track',
      });

      const rdMissing = await httpReq(handle.url, '/v4/decodetrack');
      expect(rdMissing.status).toBe(400);
      expect(rdMissing.json()).toEqual({
        status: 400,
        error: 'Bad Request',
        message: 'source resolution error: encoded track payload too short',
      });

      // ---- POST /v4/decodetracks ----
      const rds = await httpReq(handle.url, '/v4/decodetracks', {
        method: 'POST',
        body: JSON.stringify([validEncoded, '!!!bad!!!', 123, null, validEncoded]),
      });
      expect(rds.status).toBe(200);
      const dsArr = rds.json() as Array<{ encoded: string; info: { identifier: string } }>;
      expect(dsArr).toHaveLength(2);
      expect(dsArr[0]!.encoded).toBe(validEncoded);
      expect(dsArr[0]!.info.identifier).toBe('dec-1');
      expect(dsArr[1]!.encoded).toBe(validEncoded);

      const rdsBroken = await httpReq(handle.url, '/v4/decodetracks', {
        method: 'POST',
        body: '{broken',
      });
      expect(rdsBroken.status).toBe(200);
      expect(rdsBroken.json()).toEqual([]);

      const rdsObj = await httpReq(handle.url, '/v4/decodetracks', {
        method: 'POST',
        body: JSON.stringify({ encoded: validEncoded }),
      });
      expect(rdsObj.json()).toEqual([]);

      const rdsEmpty = await httpReq(handle.url, '/v4/decodetracks', { method: 'POST' });
      expect(rdsEmpty.status).toBe(200);
      expect(rdsEmpty.json()).toEqual([]);

      // ---- Session routes ----
      const sess = await httpReq(handle.url, '/v4/sessions/rustlink-1-1', { method: 'PATCH' });
      expect(sess.status).toBe(200);
      expect(sess.json()).toEqual({ resuming: false, timeout: 60 });

      const sess2 = await httpReq(handle.url, '/v4/sessions/rustlink-1-1', {
        method: 'PATCH',
        body: JSON.stringify({ resuming: true, timeout: 120 }),
      });
      expect(sess2.json()).toEqual({ resuming: true, timeout: 120 });

      const sess3 = await httpReq(handle.url, '/v4/sessions/rustlink-1-1', {
        method: 'PATCH',
        body: JSON.stringify({ resuming: 'yes', timeout: -5 }),
      });
      expect(sess3.json()).toEqual({ resuming: false, timeout: 60 });

      const emptyPlayers = await httpReq(handle.url, '/v4/sessions/rustlink-1-1/players');
      expect(emptyPlayers.status).toBe(200);
      expect(emptyPlayers.json()).toEqual([]);

      // GET on a session id is not a route -> 404.
      const sessGet = await httpReq(handle.url, '/v4/sessions/rustlink-1-1');
      expect(sessGet.status).toBe(404);
    } finally {
      await handle.close();
      await engine.close();
    }
  });
});

describe('Lavalink v4 HTTP server: player REST lifecycle', () => {
  it('creates, updates, voices, plays, stops and deletes players', async () => {
    const stub = new StubSourceEngine(wavPath);
    const engine = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
    const handle = await startLavalinkV4Server(engine, {
      host: '127.0.0.1',
      port: 0,
      password: TEST_PASSWORD,
      botUserId: '999',
    });
    try {
      // ---- Empty PATCH creates a player with default snapshot ----
      const r1 = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001', {
        method: 'PATCH',
        body: '{}',
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get('lavalink-api-version')).toBe('4');
      const snap1 = r1.json() as {
        guildId: string;
        track: unknown;
        volume: number;
        paused: boolean;
        state: { time: number; position: number; connected: boolean; ping: number };
        voice: Record<string, unknown>;
        filters: Record<string, unknown>;
      };
      expect(snap1.guildId).toBe('5001');
      expect(snap1.track).toBeNull();
      expect(snap1.volume).toBe(100);
      expect(snap1.paused).toBe(false);
      expect(typeof snap1.state.time).toBe('number');
      expect(snap1.state.position).toBe(0);
      expect(snap1.state.connected).toBe(false);
      expect(snap1.state.ping).toBe(-1);
      expect(snap1.voice).toEqual({ token: '', endpoint: '', sessionId: '' });
      expect(snap1.filters).toEqual({
        volume: 1,
        rotation: { rotationHz: 0 },
        timescale: { speed: 1, pitch: 1, rate: 1 },
      });

      // GET player + list.
      const g1 = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001');
      expect(g1.status).toBe(200);
      expect((g1.json() as { guildId: string }).guildId).toBe('5001');
      const list = await httpReq(handle.url, '/v4/sessions/sess-a/players');
      expect(list.status).toBe(200);
      const listArr = list.json() as Array<{ guildId: string }>;
      expect(listArr.map((p) => p.guildId)).toEqual(['5001']);

      // ---- Volume + filters ----
      const rVol = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001', {
        method: 'PATCH',
        body: JSON.stringify({ volume: 250 }),
      });
      expect((rVol.json() as { volume: number }).volume).toBe(250);

      const rVolClamp = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001', {
        method: 'PATCH',
        body: JSON.stringify({ volume: 99_999 }),
      });
      expect((rVolClamp.json() as { volume: number }).volume).toBe(1000);

      const rFilter = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001', {
        method: 'PATCH',
        body: JSON.stringify({
          volume: 250,
          filters: {
            volume: 0.4,
            timescale: { speed: 1.25, pitch: 0.8 },
            rotation: { rotationHz: 0.5 },
            equalizer: [
              { band: 3, gain: 0.5 },
              { band: 20, gain: 1 },
            ],
          },
        }),
      });
      const snapFilter = rFilter.json() as {
        volume: number;
        filters: { volume: number; rotation: { rotationHz: number }; timescale: Record<string, number> };
      };
      // Top-level `volume` overrides filters.volume (matches Rustlink).
      expect(snapFilter.volume).toBe(250);
      expect(snapFilter.filters.volume).toBe(2.5);
      expect(snapFilter.filters.timescale).toEqual({ speed: 1.25, pitch: 0.8, rate: 1 });
      expect(snapFilter.filters.rotation).toEqual({ rotationHz: 0.5 });
      const p5001 = engine.getPlayer('5001')!;
      const fstate = p5001.filtersState();
      expect(fstate.volume).toBe(2.5);
      expect(fstate.equalizer[3]).toBe(0.5);
      expect(fstate.equalizer.length).toBe(15);
      expect(fstate.equalizer[14]).toBe(0);

      const rFilter2 = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001', {
        method: 'PATCH',
        body: JSON.stringify({ filters: { volume: 0.75, timescale: { speed: 1.0 } } }),
      });
      const snapFilter2 = rFilter2.json() as {
        volume: number;
        filters: { volume: number; timescale: Record<string, number> };
      };
      expect(snapFilter2.volume).toBe(75);
      expect(snapFilter2.filters.volume).toBe(0.75);
      expect(snapFilter2.filters.timescale).toEqual({ speed: 1, pitch: 1, rate: 1 });

      // Position on a player with no active track is ignored gracefully.
      const rPos = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001', {
        method: 'PATCH',
        body: JSON.stringify({ position: 5000 }),
      });
      expect(rPos.status).toBe(200);
      expect((rPos.json() as { state: { position: number } }).state.position).toBe(0);

      // Malformed JSON body is treated as `{}`.
      const rBadJson = await httpReq(handle.url, '/v4/sessions/sess-a/players/5001', {
        method: 'PATCH',
        body: '{not-json',
      });
      expect(rBadJson.status).toBe(200);
      expect((rBadJson.json() as { volume: number }).volume).toBe(75);

      // ---- Voice + play + pause + stop on guild 5002 with a fake voice ----
      const producer = new FakeProducer(1);
      const fake = new FakeVoice(producer);
      attachFakeVoice(engine, '5002', fake);
      const encodedPlayable = encodeTrack(makeTrackInfo({
        identifier: 'stub:playable',
        title: 'Stub Playable',
        author: 'Stub Artist',
        durationMs: 100,
        isStream: false,
        isSeekable: true,
        uri: '',
        artworkUrl: null,
        source: TrackSource.Local,
        requester: null,
      }));

      const rPlay = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002?noReplace=true', {
        method: 'PATCH',
        body: JSON.stringify({
          voice: {
            token: 'voice-token',
            endpoint: 'wss://voice.example',
            sessionId: 'voice-sess',
            channelId: '777',
          },
          track: { encoded: encodedPlayable },
          position: 0,
          paused: false,
        }),
      });
      expect(rPlay.status).toBe(200);
      const snapPlay = rPlay.json() as {
        track: { encoded: string; info: Record<string, unknown> } | null;
        state: { connected: boolean; ping: number; position: number };
        voice: Record<string, unknown>;
        paused: boolean;
      };
      expect(snapPlay.voice).toEqual({
        token: 'voice-token',
        endpoint: 'wss://voice.example',
        sessionId: 'voice-sess',
      });
      expect(snapPlay.track).not.toBeNull();
      expect(snapPlay.track!.encoded).toBe(encodedPlayable);
      expect(snapPlay.track!.info).toMatchObject({
        identifier: 'stub:playable',
        title: 'Stub Playable',
        author: 'Stub Artist',
        length: 100,
        isStream: false,
        isSeekable: true,
        sourceName: 'local',
        artworkUrl: null,
        isrc: null,
      });
      expect(snapPlay.state.connected).toBe(true);
      expect(snapPlay.state.ping).toBe(15);
      expect(fake.waitReadyCalls).toEqual([]); // fake voice is already Ready
      await waitFor(() => producer.frames.length >= 1, 'first frame from PATCH-started track');
      expect(fake.replaceCount).toBe(0);

      // Pause / resume while playing.
      const rPause = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002', {
        method: 'PATCH',
        body: JSON.stringify({ paused: true }),
      });
      expect((rPause.json() as { paused: boolean }).paused).toBe(true);
      expect(fake.paused).toBe(true);
      expect(engine.getPlayer('5002')!.isPaused()).toBe(true);
      const rResume = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002', {
        method: 'PATCH',
        body: JSON.stringify({ paused: false }),
      });
      expect((rResume.json() as { paused: boolean }).paused).toBe(false);
      expect(fake.paused).toBe(false);

      // Stop via `track.encoded: null`.
      const rStop = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002', {
        method: 'PATCH',
        body: JSON.stringify({ track: { encoded: null } }),
      });
      expect(rStop.status).toBe(200);
      expect((rStop.json() as { track: unknown }).track).toBeNull();
      expect(fake.replaceCount).toBe(1); // supervisor returned producer to pacer

      // Start by identifier and stop via top-level `encodedTrack: null`.
      producer.drain();
      const rPlayIdent = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002', {
        method: 'PATCH',
        body: JSON.stringify({ track: { identifier: 'stub:playable' } }),
      });
      expect(rPlayIdent.status).toBe(200);
      const snapIdent = rPlayIdent.json() as { track: { info: { title: string } } | null };
      expect(snapIdent.track!.info.title).toBe('Stub Playable');
      const rStop2 = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002', {
        method: 'PATCH',
        body: JSON.stringify({ encodedTrack: null }),
      });
      expect((rStop2.json() as { track: unknown }).track).toBeNull();

      // ---- DELETE + invalid guildId + missing player ----
      const del = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002', { method: 'DELETE' });
      expect(del.status).toBe(204);
      expect(del.text).toBe('');
      expect(engine.getPlayer('5002')).toBeNull();
      expect(fake.disconnectCount).toBe(1);

      const afterDelete = await httpReq(handle.url, '/v4/sessions/sess-a/players/5002');
      expect(afterDelete.status).toBe(404);
      expect(afterDelete.json()).toEqual({ status: 404, message: 'Player not found' });

      const delMissing = await httpReq(handle.url, '/v4/sessions/sess-a/players/999999', {
        method: 'DELETE',
      });
      expect(delMissing.status).toBe(204);

      const badGuild = await httpReq(handle.url, '/v4/sessions/sess-a/players/not-a-number');
      expect(badGuild.status).toBe(400);
      expect(badGuild.json()).toEqual({ status: 400, message: 'Invalid guildId' });

      const badGuildPatch = await httpReq(handle.url, '/v4/sessions/sess-a/players/1.5', {
        method: 'PATCH',
        body: '{}',
      });
      expect(badGuildPatch.status).toBe(400);
      expect(badGuildPatch.json()).toEqual({ status: 400, message: 'Invalid guildId' });
    } finally {
      await handle.close();
      await engine.close();
    }
  });

  it('treats PATCH position as new-track start offset, not a seek on the outgoing track', async () => {
    const stub = new StubSourceEngine(wavPath);
    const engine = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
    const handle = await startLavalinkV4Server(engine, {
      host: '127.0.0.1',
      port: 0,
      password: TEST_PASSWORD,
      botUserId: '999',
    });
    try {
      const producer = new FakeProducer(1);
      const fake = new FakeVoice(producer);
      const player = attachFakeVoice(engine, '5003', fake);
      const seekCalls: number[] = [];
      const playCalls: Array<number | null> = [];
      const origSeek = player.seekMs.bind(player);
      player.seekMs = (targetMs: number): void => {
        seekCalls.push(targetMs);
        origSeek(targetMs);
      };
      const origPlay = player.playResolved.bind(player);
      player.playResolved = async (
        track: ResolvedTrack,
        initialPositionMs: number | null = null,
        noReplace = false,
      ): Promise<void> => {
        playCalls.push(initialPositionMs);
        return origPlay(track, initialPositionMs, noReplace);
      };

      const encodedPlayable = encodeTrack(makeTrackInfo({
        identifier: 'stub:playable',
        title: 'Stub Playable',
        author: 'Stub Artist',
        durationMs: 100,
        isStream: false,
        isSeekable: true,
        uri: '',
        artworkUrl: null,
        source: TrackSource.Local,
        requester: null,
      }));
      const url = '/v4/sessions/sess-a/players/5003';

      // Start track A with position 0: no seek, start offset 0.
      const first = await httpReq(handle.url, url, {
        method: 'PATCH',
        body: JSON.stringify({ track: { encoded: encodedPlayable }, position: 0 }),
      });
      expect(first.status).toBe(200);
      await waitFor(() => producer.frames.length >= 1, 'first track frame');
      expect(seekCalls).toEqual([]);
      expect(playCalls).toEqual([0]);

      // Replace with track B carrying position: must not seek track A; offset goes to track B.
      const second = await httpReq(handle.url, url, {
        method: 'PATCH',
        body: JSON.stringify({ track: { encoded: encodedPlayable }, position: 1234 }),
      });
      expect(second.status).toBe(200);
      expect(seekCalls).toEqual([]);
      expect(playCalls).toEqual([0, 1234]);
      expect(player.isPlaying()).toBe(true);

      // A PATCH without a new track applies position as a seek to the active track.
      const seekPatch = await httpReq(handle.url, url, {
        method: 'PATCH',
        body: JSON.stringify({ position: 500 }),
      });
      expect(seekPatch.status).toBe(200);
      expect(seekCalls).toEqual([500]);

      // A stop PATCH ignores a stray position (no seek on the outgoing track).
      const stopPatch = await httpReq(handle.url, url, {
        method: 'PATCH',
        body: JSON.stringify({ track: { encoded: null }, position: 777 }),
      });
      expect(stopPatch.status).toBe(200);
      expect((stopPatch.json() as { track: unknown }).track).toBeNull();
      expect(seekCalls).toEqual([500]);
    } finally {
      await handle.close();
      await engine.close();
    }
  });
});

// ===========================================================================
// Server config variants & dual-mode entrypoints
// ===========================================================================

describe('Lavalink v4 HTTP server: configuration and default password', () => {
  it('exports default config and applies default / empty password + bindAddr + botUserId', async () => {
    expect(DEFAULT_LAVALINK_SERVER_CONFIG).toEqual({
      host: '0.0.0.0',
      port: 2333,
      password: 'youshallnotpass',
      botUserId: null,
    });

    const stub = new StubSourceEngine(wavPath);

    // Default password is "youshallnotpass".
    {
      const engine = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
      const handle = await startLavalinkV4Server(engine, { host: '127.0.0.1', port: 0 });
      try {
        expect((await httpReq(handle.url, '/version', { auth: null })).status).toBe(401);
        expect((await httpReq(handle.url, '/version', { auth: 'testpass' })).status).toBe(401);
        expect((await httpReq(handle.url, '/version', { auth: 'youshallnotpass' })).status).toBe(200);
      } finally {
        await handle.close();
        await handle.close(); // idempotent
        await engine.close();
      }
    }

    // Empty password disables auth; bindAddr overrides host/port; botUserId registered.
    {
      const engine = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
      const handle = await startLavalinkV4Server(engine, {
        bindAddr: '127.0.0.1:0',
        password: '',
        botUserId: '12345',
      });
      try {
        expect(handle.host).toBe('127.0.0.1');
        expect(handle.port).toBeGreaterThan(0);
        const v = await httpReq(handle.url, '/version', { auth: null });
        expect(v.status).toBe(200);
        expect(v.text).toBe('4.0.0-rustlink');
        expect(engine.resolveUserId('unknown-session')).toBe('12345');
      } finally {
        await handle.close();
        await engine.close();
      }
    }
  });
});

describe('dual-mode entrypoints: startNodeLinkServer and createNodeLink', () => {
  it('startNodeLinkServer owns or reuses an engine and closes gracefully', async () => {
    const stub = new StubSourceEngine(wavPath);

    // Owned engine.
    const server = await startNodeLinkServer({
      host: '127.0.0.1',
      port: 0,
      password: '',
      sourceEngine: asSourceEngine(stub),
      engineConfig: { playerUpdateIntervalMs: 1234 },
    });
    try {
      expect(server.ownsEngine).toBe(true);
      expect(server.engine).toBeInstanceOf(NodeLinkEngine);
      expect(server.engine.config.playerUpdateIntervalMs).toBe(1234);
      expect(server.host).toBe('127.0.0.1');
      expect(server.port).toBeGreaterThan(0);
      expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
      expect(server.wsUrl).toBe(`ws://127.0.0.1:${server.port}/v4/websocket`);

      const version = await httpReq(server.url, '/version', { auth: null });
      expect(version.status).toBe(200);
      expect(version.text).toBe('4.0.0-rustlink');

      const loaded = await server.engine.loadTracks('stub:track', null);
      expect(loaded.kind).toBe('Track');

      // The same engine backs both library calls and the REST API.
      const p = await server.engine.play('4242', 'stub:playable').catch((err: unknown) => err);
      expect(p).toBeInstanceOf(Error); // no voice session configured in library call
    } finally {
      await server.close();
      await server.close(); // idempotent
    }
    expect(server.server.listening).toBe(false);

    // Reused engine: closing the server must not close the engine.
    const shared = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
    const server2 = await startNodeLinkServer({
      engine: shared,
      host: '127.0.0.1',
      port: 0,
      password: '',
    });
    try {
      expect(server2.ownsEngine).toBe(false);
      expect(server2.engine).toBe(shared);
      const stats = await httpReq(server2.url, '/v4/stats', { auth: null });
      expect(stats.status).toBe(200);
    } finally {
      await server2.close();
    }
    const player = shared.getOrCreatePlayer('8888');
    expect(player.guildId).toBe('8888');
    await shared.close();
    await shared.close(); // idempotent
  });

  it('createNodeLink returns an in-process engine without binding any port', async () => {
    const stub = new StubSourceEngine(wavPath);
    const engine = createNodeLink({
      sourceEngine: asSourceEngine(stub),
      monitor: true,
      config: { trackStuckThresholdMs: 4321 },
    });
    try {
      expect(engine).toBeInstanceOf(NodeLinkEngine);
      expect(engine.config.trackStuckThresholdMs).toBe(4321);
      expect(engine.getPlayer('1')).toBeNull();
      const loaded = await engine.loadTrack('stub:track', '77');
      expect(loaded.kind).toBe('Track');
      expect((loaded as { track: ResolvedTrack }).track.info.requester).toBe('77');
      const player = engine.getOrCreatePlayer('5150');
      engine.setVolume('5150', 50);
      expect(player.filtersState().volume).toBe(0.5);
      engine.stopMonitor();
    } finally {
      await engine.close();
    }

    const plain = createNodeLink();
    try {
      expect(plain).toBeInstanceOf(NodeLinkEngine);
    } finally {
      await plain.close();
    }
  });
});

// ===========================================================================
// WebSocket endpoint
// ===========================================================================

function connectWs(
  url: string,
  headers: Record<string, string>,
): Promise<{ ws: WebSocket; messages: Record<string, unknown>[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages: Record<string, unknown>[] = [];
    ws.on('message', (data) => {
      try {
        messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
      } catch {
        // ignore non-JSON frames
      }
    });
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      reject(new Error(`timed out connecting to ${url}`));
    }, 5000);
    const onError = (err: Error): void => {
      clearTimeout(timer);
      reject(err);
    };
    ws.once('error', onError);
    ws.once('open', () => {
      clearTimeout(timer);
      ws.off('error', onError);
      ws.on('error', () => {
        // ignore errors after open
      });
      resolve({ ws, messages });
    });
  });
}

function expectWsRejected(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, unknown> }> {
  const ws = new WebSocket(url, { headers });
  ws.on('error', () => {
    // swallow expected upgrade errors
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      reject(new Error(`timed out waiting for WS rejection from ${url}`));
    }, 5000);
    ws.once('unexpected-response', (_req, res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        clearTimeout(timer);
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          // leave body empty on parse failure
        }
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        resolve({
          status: res.statusCode ?? 0,
          body,
          headers: res.headers as Record<string, unknown>,
        });
      });
    });
    ws.once('open', () => {
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      reject(new Error('expected WS rejection but connection opened'));
    });
  });
}

async function waitForWsMessage(
  messages: Record<string, unknown>[],
  predicate: (m: Record<string, unknown>) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = messages.find(predicate);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for WS message: ${label} (got ${JSON.stringify(messages)})`);
    }
    await sleep(10);
  }
}

describe('Lavalink v4 WebSocket endpoint', () => {
  it('rejects bad auth/path, sends ready, answers Ping with Pong, forwards events, and closes clients', async () => {
    const stub = new StubSourceEngine(wavPath);
    const engine = new NodeLinkEngine({ sourceEngine: asSourceEngine(stub) });
    const handle = await startLavalinkV4Server(engine, {
      host: '127.0.0.1',
      port: 0,
      password: 'ws-pass',
    });
    try {
      const baseWs = `ws://${handle.host}:${handle.port}`;

      // Missing / wrong authorization -> raw HTTP 401 JSON before upgrade.
      const noAuth = await expectWsRejected(handle.wsUrl, {});
      expect(noAuth.status).toBe(401);
      expect(String(noAuth.headers['content-type'])).toContain('application/json');
      expect(noAuth.headers['connection']).toBe('close');
      expect(noAuth.body).toEqual({
        status: 401,
        error: 'Unauthorized',
        message: 'Invalid authorization password',
      });

      const wrongPass = await expectWsRejected(handle.wsUrl, { Authorization: 'nope' });
      expect(wrongPass.status).toBe(401);
      expect(wrongPass.body).toEqual({
        status: 401,
        error: 'Unauthorized',
        message: 'Invalid authorization password',
      });

      // Wrong path -> raw HTTP 404 JSON.
      const wrongPath = await expectWsRejected(`${baseWs}/v4/nope`, { Authorization: 'ws-pass' });
      expect(wrongPath.status).toBe(404);
      expect(wrongPath.body).toEqual({ status: 404, error: 'Not Found', path: '/v4/nope' });

      // Root path "/" is also a valid WebSocket endpoint.
      const cRoot = await connectWs(`${baseWs}/`, { Authorization: 'ws-pass' });
      const rootReady = await waitForWsMessage(cRoot.messages, (m) => m['op'] === 'ready', 'ready on /');
      expect(rootReady['resumed']).toBe(false);
      expect(typeof rootReady['sessionId']).toBe('string');
      const rootClosed = new Promise<void>((resolve) => {
        if (cRoot.ws.readyState === WebSocket.CLOSED) resolve();
        else cRoot.ws.once('close', () => resolve());
      });
      cRoot.ws.close();
      await rootClosed;

      // /v4/websocket with User-Id header.
      const c = await connectWs(handle.wsUrl, {
        Authorization: 'ws-pass',
        'User-Id': '123456789012345678',
      });
      const ready = await waitForWsMessage(c.messages, (m) => m['op'] === 'ready', 'ready');
      expect(ready['resumed']).toBe(false);
      const sessionId = String(ready['sessionId']);
      expect(sessionId).toMatch(new RegExp(`^rustlink-${process.pid}-\\d+$`));
      expect(engine.resolveUserId(sessionId)).toBe('123456789012345678');

      // Ping -> Pong (handled by ws autoPong on the server).
      const pongPromise = new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('pong timeout')), 3000);
        c.ws.once('pong', (data) => {
          clearTimeout(timer);
          resolve(Buffer.from(data as Buffer));
        });
      });
      c.ws.ping(Buffer.from('nodelink-ping'));
      expect(await pongPromise).toEqual(Buffer.from('nodelink-ping'));

      // Engine events are forwarded as Lavalink v4 JSON frames.
      const player = attachFakeVoice(engine, '7001', new FakeVoice(new FakeProducer(64)));
      const loaded = await engine.loadTracks('stub:playable', '4321');
      if (loaded.kind !== 'Track') throw new Error('stub:playable did not resolve');
      await player.playResolved(loaded.track);

      const startEvt = await waitForWsMessage(
        c.messages,
        (m) => m['op'] === 'event' && m['type'] === 'TrackStartEvent',
        'TrackStartEvent',
      );
      expect(startEvt['guildId']).toBe('7001');
      const trackJson = startEvt['track'] as {
        encoded: string;
        info: Record<string, unknown>;
        pluginInfo: Record<string, unknown>;
        userData: Record<string, unknown>;
      };
      expect(trackJson.encoded).toBe(encodeTrack(loaded.track.info));
      expect(trackJson.info).toMatchObject({
        identifier: 'stub:playable',
        title: 'Stub Playable',
        author: 'Stub Artist',
        length: 100,
        isStream: false,
        isSeekable: true,
        position: 0,
        uri: 'file:///stub/playable.wav',
        artworkUrl: null,
        isrc: null,
        sourceName: 'local',
      });
      expect(trackJson.pluginInfo).toEqual({});
      expect(trackJson.userData).toEqual({});

      const endEvt = await waitForWsMessage(
        c.messages,
        (m) => m['op'] === 'event' && m['type'] === 'TrackEndEvent',
        'TrackEndEvent',
      );
      expect(endEvt['guildId']).toBe('7001');
      expect(endEvt['reason']).toBe('finished');
      expect((endEvt['track'] as { encoded: string }).encoded).toBe(trackJson.encoded);

      // Second client: terminated when the server shuts down.
      const c2 = await connectWs(handle.wsUrl, { Authorization: 'ws-pass' });
      await waitForWsMessage(c2.messages, (m) => m['op'] === 'ready', 'ready for c2');
      const c2Closed = new Promise<void>((resolve) => {
        if (c2.ws.readyState === WebSocket.CLOSED) resolve();
        else c2.ws.once('close', () => resolve());
      });
      const cClosed = new Promise<void>((resolve) => {
        if (c.ws.readyState === WebSocket.CLOSED) resolve();
        else c.ws.once('close', () => resolve());
      });

      await handle.close();
      await Promise.race([c2Closed, sleep(2000)]);
      await Promise.race([cClosed, sleep(2000)]);
      expect(c2.ws.readyState).toBe(WebSocket.CLOSED);
      expect(c.ws.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await handle.close();
      await engine.close();
    }
  });
});
