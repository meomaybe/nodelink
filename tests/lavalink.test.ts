import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CHANNELS,
  CompositeSourceEngine,
  EngineError,
  EngineEventBus,
  LoadResult,
  METRIC_NAMES,
  ManagedPlayer,
  NodeLinkEngine,
  OpusScriptEncoder,
  PcmFrame,
  RustlinkEngine,
  SAMPLE_RATE_HZ,
  SAMPLES_PER_CHANNEL,
  TrackSource,
  buildOggOpusStream,
  decodeTrack,
  decode_track,
  defaultFilterState,
  defaultDistortionConfig,
  defaultChannelMixConfig,
  defaultKaraokeConfig,
  defaultLowPassConfig,
  defaultTimescaleConfig,
  defaultTremoloConfig,
  defaultVibratoConfig,
  encodeTrack,
  encodeTrackWithPosition,
  encode_track,
  encode_track_with_position,
  filterStateFromLavalinkJson,
  lavalinkNameToSource,
  makeTrackInfo,
  rustlinkEventToLavalinkV4Json,
  sourceToLavalinkName,
  trackEndReasonMayStartNext,
  trackToLavalinkJson,
  type OpusFrame,
  type ResolvedTrack,
  type RustlinkEvent,
  type TrackEndReason,
  type TrackInfo,
} from '../src/index.js';
import type { VoiceLinkClient } from '../src/voice-link/connection.js';

// ---------------------------------------------------------------------------
// Shared fixtures / helpers
// ---------------------------------------------------------------------------

const UNICODE_INFO: TrackInfo = {
  identifier: 'XqLsUne19Gs',
  title: 'LAVIEM — Test Title',
  author: 'Quang Hùng MasterD',
  durationMs: 245_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://www.youtube.com/watch?v=XqLsUne19Gs',
  artworkUrl: 'https://i.ytimg.com/vi/XqLsUne19Gs/hqdefault.jpg',
  source: TrackSource.YouTube,
  requester: '1',
};

const SIMPLE_INFO: TrackInfo = makeTrackInfo({
  identifier: 'track-1',
  title: 'Simple Title',
  author: 'Simple Author',
  durationMs: 123_456,
  isStream: false,
  isSeekable: true,
  uri: 'https://example.com/track-1',
  artworkUrl: 'https://example.com/art.jpg',
  source: TrackSource.SoundCloud,
  requester: null,
});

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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function captureEvents(engine: NodeLinkEngine): RustlinkEvent[] {
  const events: RustlinkEvent[] = [];
  engine.on((event) => events.push(event));
  return events;
}

function eventsOfKind<K extends RustlinkEvent['kind']>(
  events: RustlinkEvent[],
  kind: K,
): Extract<RustlinkEvent, { kind: K }>[] {
  return events.filter((e): e is Extract<RustlinkEvent, { kind: K }> => e.kind === kind);
}

async function loadLocalTrack(engine: NodeLinkEngine, path: string): Promise<ResolvedTrack> {
  const result = await engine.loadTracks(path, '77');
  if (result.kind !== 'Track') {
    throw new Error(`expected local track, got ${result.kind}`);
  }
  return result.track;
}

// ---------------------------------------------------------------------------
// Fake voice-link pieces (avoid real gateway / UDP in engine tests)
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

type FakeVoiceState = 'Disconnected' | 'Connecting' | 'Ready';

class FakeVoice {
  stateValue: FakeVoiceState = 'Ready';
  activeProducer: FakeProducer | null;
  paused = false;
  flushCount = 0;
  replaceCount = 0;
  disconnectCount = 0;
  waitReadyCalls: number[] = [];
  waitReadyDelayMs = 0;
  readonly stats = {
    bufferHealthPct: 82.5,
    pacerJitterUs: 123,
    packetsSent: 77,
    packetsLost: 2,
  };

  constructor(producer: FakeProducer | null) {
    this.activeProducer = producer;
  }

  state(): FakeVoiceState {
    return this.stateValue;
  }

  async waitReady(timeoutMs: number): Promise<void> {
    this.waitReadyCalls.push(timeoutMs);
    if (this.waitReadyDelayMs > 0) await sleep(this.waitReadyDelayMs);
    this.stateValue = 'Ready';
  }

  takeAudioProducer(): FakeProducer | null {
    const producer = this.activeProducer;
    this.activeProducer = null;
    return producer;
  }

  replaceAudioProducer(producer: FakeProducer): void {
    this.replaceCount += 1;
    this.activeProducer = producer;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  flush(): void {
    this.flushCount += 1;
  }

  telemetry(): { playerStats: typeof this.stats } {
    return { playerStats: { ...this.stats } };
  }

  disconnect(): void {
    this.disconnectCount += 1;
    this.stateValue = 'Disconnected';
  }
}

/**
 * Fake voice that exposes real-pacer-shaped telemetry. The test drains the producer manually
 * to simulate the 20ms UDP pacer consuming buffered frames.
 */
class PacerFakeVoice extends FakeVoice {
  constructor(private readonly ring: FakeProducer | null) {
    super(ring);
  }

  override flush(): void {
    super.flush();
    this.ring?.frames.splice(0, this.ring.frames.length);
  }

  override telemetry(): {
    playerStats: typeof this.stats;
    bufferedFrames: number;
    ringCapacity: number;
  } {
    return {
      playerStats: { ...this.stats },
      bufferedFrames: this.ring?.frames.length ?? 0,
      ringCapacity: this.ring?.capacity ?? 256,
    };
  }
}

function attachFakeVoice(
  engine: NodeLinkEngine,
  guildId: string,
  fake: FakeVoice,
): ManagedPlayer {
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

// Temporary audio fixtures (created once per test file)
let fixtureDir = '';
let wavShortPath = ''; // 0.1s stereo 48k -> 5 Opus frames
let wavLongPath = ''; // 0.6s stereo 48k -> 30 Opus frames
let wavCorruptPath = '';
let opusTonePath = ''; // 0.2s Ogg Opus -> 10 passthrough frames

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'nodelink-lavalink-test-'));
  wavShortPath = join(fixtureDir, 'short.wav');
  writeFileSync(wavShortPath, buildWavStereo16(48_000, 4_800, 440));
  wavLongPath = join(fixtureDir, 'long.wav');
  writeFileSync(wavLongPath, buildWavStereo16(48_000, 28_800, 440));
  wavCorruptPath = join(fixtureDir, 'corrupt.wav');
  writeFileSync(wavCorruptPath, 'this is definitely not a wav file');
  opusTonePath = join(fixtureDir, 'tone.opus');
  const enc = new OpusScriptEncoder(SAMPLE_RATE_HZ, CHANNELS);
  const packets: Uint8Array[] = [];
  for (let i = 0; i < 10; i++) packets.push(enc.encode(sineStereoPcmFrame(i)).data);
  enc.dispose();
  writeFileSync(opusTonePath, buildOggOpusStream(packets, 312, 2));
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Codec (port of rustlink src/codec.rs tests + error paths)
// ---------------------------------------------------------------------------

function utf(s: string): number[] {
  const bytes = [...Buffer.from(s, 'utf8')];
  return [(bytes.length >> 8) & 0xff, bytes.length & 0xff, ...bytes];
}

function i64(n: bigint): number[] {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(n, 0);
  return [...b];
}

function framePayload(payload: number[], flags: number): string {
  const buf = Buffer.alloc(4 + payload.length);
  buf.writeUInt32BE(((flags << 30) | payload.length) >>> 0, 0);
  Buffer.from(payload).copy(buf, 4);
  return buf.toString('base64');
}

function expectEngineError(fn: () => unknown, kind: string, messagePart: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected throw containing '${messagePart}'`).toBeDefined();
  expect(caught).toBeInstanceOf(EngineError);
  const err = caught as EngineError;
  expect(err.kind).toBe(kind);
  expect(err.message).toContain(messagePart);
}

describe('lavalink codec', () => {
  it('encodes and decodes Lavalink v3 track roundtrip (codec.rs)', () => {
    const encoded = encodeTrack(UNICODE_INFO);
    const decoded = decodeTrack(encoded);
    expect(decoded.version).toBe(3);
    expect(decoded.info.identifier).toBe(UNICODE_INFO.identifier);
    expect(decoded.info.title).toBe(UNICODE_INFO.title);
    expect(decoded.info.author).toBe(UNICODE_INFO.author);
    expect(decoded.info.durationMs).toBe(UNICODE_INFO.durationMs);
    expect(decoded.info.uri).toBe(UNICODE_INFO.uri);
    expect(decoded.info.artworkUrl).toBe(UNICODE_INFO.artworkUrl);
    expect(decoded.info.source).toEqual(TrackSource.YouTube);
    expect(decoded.info.isStream).toBe(false);
    expect(decoded.info.isSeekable).toBe(true);
    expect(decoded.info.requester).toBeNull();
    expect(decoded.isrc).toBeNull();
    expect(decoded.positionMs).toBe(0);
  });

  it('roundtrips position, stream flags, empty fields and all sources', () => {
    const streamInfo = makeTrackInfo({
      identifier: 'stream-1',
      title: 'Live Stream',
      author: 'Radio',
      durationMs: null,
      isStream: true,
      isSeekable: false,
      uri: '',
      artworkUrl: null,
      source: TrackSource.Unknown('Spotify'),
      requester: '9',
    });
    const encoded = encodeTrackWithPosition(streamInfo, 42_000);
    const decoded = decodeTrack(encoded);
    expect(decoded.version).toBe(3);
    expect(decoded.info.durationMs).toBeNull();
    expect(decoded.info.isStream).toBe(true);
    expect(decoded.info.isSeekable).toBe(false);
    expect(decoded.info.uri).toBe('');
    expect(decoded.info.artworkUrl).toBeNull();
    expect(decoded.info.source).toEqual(TrackSource.Unknown('spotify'));
    expect(decoded.positionMs).toBe(42_000);

    // Negative / NaN positions clamp to zero on encode.
    expect(decodeTrack(encodeTrackWithPosition(SIMPLE_INFO, -5)).positionMs).toBe(0);
    expect(decodeTrack(encodeTrackWithPosition(SIMPLE_INFO, Number.NaN)).positionMs).toBe(0);

    for (const source of [
      TrackSource.YouTube,
      TrackSource.SoundCloud,
      TrackSource.Hls,
      TrackSource.Http,
      TrackSource.Local,
      TrackSource.Unknown('CustomLabel'),
    ] as const) {
      const info = makeTrackInfo({
        identifier: 'id',
        title: 't',
        author: 'a',
        source,
      });
      const dec = decodeTrack(encodeTrack(info));
      if (typeof source === 'string') {
        expect(dec.info.source).toEqual(source);
      } else {
        expect(dec.info.source).toEqual(TrackSource.Unknown('customlabel'));
      }
    }
  });

  it('decodes legacy v1 (unversioned) and v2 payloads', () => {
    // v1: no version byte, no uri/artwork/isrc/source.
    const v1Payload = [
      ...utf('Legacy Title'),
      ...utf('Legacy Author'),
      ...i64(123_000n),
      ...utf('legacy-id'),
      0, // isStream = false
    ];
    const v1 = decodeTrack(framePayload(v1Payload, 0));
    expect(v1.version).toBe(1);
    expect(v1.info.title).toBe('Legacy Title');
    expect(v1.info.author).toBe('Legacy Author');
    expect(v1.info.durationMs).toBe(123_000);
    expect(v1.info.identifier).toBe('legacy-id');
    expect(v1.info.isStream).toBe(false);
    expect(v1.info.isSeekable).toBe(true);
    expect(v1.info.uri).toBe('');
    expect(v1.info.artworkUrl).toBeNull();
    expect(v1.info.source).toEqual(TrackSource.Unknown('Unknown'));
    expect(v1.isrc).toBeNull();
    expect(v1.positionMs).toBe(0);

    // v2: version byte + uri, no artwork/isrc, trailing position.
    const v2Payload = [
      2,
      ...utf('V2 Title'),
      ...utf('V2 Author'),
      ...i64(5_000n),
      ...utf('v2-id'),
      1, // isStream = true
      1,
      ...utf('https://example.com/stream'),
      ...utf('http'),
      ...i64(4_200n),
    ];
    const v2 = decodeTrack(framePayload(v2Payload, 1));
    expect(v2.version).toBe(2);
    expect(v2.info.title).toBe('V2 Title');
    expect(v2.info.isStream).toBe(true);
    expect(v2.info.isSeekable).toBe(false);
    expect(v2.info.durationMs).toBe(5_000);
    expect(v2.info.uri).toBe('https://example.com/stream');
    expect(v2.info.artworkUrl).toBeNull();
    expect(v2.info.source).toEqual(TrackSource.Http);
    expect(v2.positionMs).toBe(4_200);
  });

  it('accepts URL-safe / unpadded base64 and whitespace', () => {
    const encoded = encodeTrack(UNICODE_INFO);
    const urlSafe = encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodeTrack(urlSafe).info.identifier).toBe(UNICODE_INFO.identifier);
    expect(decodeTrack(`  ${encoded.slice(0, 10)}\n\r ${encoded.slice(10)}  `).info.identifier).toBe(
      UNICODE_INFO.identifier,
    );
  });

  it('reports exact decode errors for malformed payloads', () => {
    expectEngineError(
      () => decodeTrack('!!!not-base64!!!'),
      'Source',
      'invalid base64 in encoded track',
    );
    expectEngineError(
      () => decodeTrack(''),
      'Source',
      'encoded track payload too short',
    );
    expectEngineError(
      () => decodeTrack(Buffer.from([0, 0, 0, 0]).toString('base64')),
      'Source',
      'encoded track payload too short',
    );

    // Header claims 100 bytes, raw has only 5.
    const truncated = Buffer.alloc(5);
    truncated.writeUInt32BE(100, 0);
    truncated[4] = 3;
    expectEngineError(
      () => decodeTrack(truncated.toString('base64')),
      'Source',
      'encoded track truncated relative to header length',
    );

    // Version flag set, msgSize = 0.
    const missingVersion = Buffer.alloc(5);
    missingVersion.writeUInt32BE((1 << 30) >>> 0, 0);
    expectEngineError(
      () => decodeTrack(missingVersion.toString('base64')),
      'Source',
      'missing track version byte',
    );

    expectEngineError(
      () => decodeTrack(framePayload([3], 1)),
      'Source',
      'truncated UTF length in track',
    );
    expectEngineError(
      () => decodeTrack(framePayload([3, 0, 5, 65], 1)),
      'Source',
      'truncated UTF payload in track',
    );
    expectEngineError(
      () => decodeTrack(framePayload([3, 0, 0, 0, 0, 1, 2, 3], 1)),
      'Source',
      'truncated i64 in track',
    );
    expectEngineError(
      () =>
        decodeTrack(
          framePayload([3, ...utf(''), ...utf(''), ...i64(1_000n), ...utf('id')], 1),
        ),
      'Source',
      'truncated bool in track',
    );
  });

  it('replaces invalid UTF-8 with U+FFFD and rejects oversized UTF fields on encode', () => {
    const invalidUtfPayload = [
      ...utf('ok'),
      ...utf('ok'),
      ...i64(1_000n),
      ...utf('id'),
      0,
    ];
    // Replace title with invalid bytes: length 2 + [0xC3, 0x28]
    const badPayload = [0, 2, 0xc3, 0x28, ...invalidUtfPayload.slice(utf('ok').length)];
    const decoded = decodeTrack(framePayload(badPayload, 0));
    expect(decoded.info.title).toBe('\uFFFD(');
    expect(decoded.info.author).toBe('ok');

    const huge = makeTrackInfo({
      identifier: 'x',
      title: 'a'.repeat(65_536),
      author: 'a',
      source: TrackSource.YouTube,
    });
    expectEngineError(() => encodeTrack(huge), 'Other', 'UTF field exceeds 65535 bytes');
  });

  it('maps TrackSource <-> Lavalink wire names and exposes snake_case aliases', () => {
    expect(sourceToLavalinkName(TrackSource.YouTube)).toBe('youtube');
    expect(sourceToLavalinkName(TrackSource.SoundCloud)).toBe('soundcloud');
    expect(sourceToLavalinkName(TrackSource.Hls)).toBe('hls');
    expect(sourceToLavalinkName(TrackSource.Http)).toBe('http');
    expect(sourceToLavalinkName(TrackSource.Local)).toBe('local');
    expect(sourceToLavalinkName(TrackSource.Unknown('Spotify'))).toBe('spotify');

    expect(lavalinkNameToSource('  YouTube ')).toEqual(TrackSource.YouTube);
    expect(lavalinkNameToSource('soundcloud')).toEqual(TrackSource.SoundCloud);
    expect(lavalinkNameToSource('HLS')).toEqual(TrackSource.Hls);
    expect(lavalinkNameToSource('http')).toEqual(TrackSource.Http);
    expect(lavalinkNameToSource('LOCAL')).toEqual(TrackSource.Local);
    expect(lavalinkNameToSource('Spotify')).toEqual(TrackSource.Unknown('spotify'));
    expect(lavalinkNameToSource('')).toEqual(TrackSource.Unknown('Unknown'));
    expect(lavalinkNameToSource('unknown')).toEqual(TrackSource.Unknown('Unknown'));

    expect(encode_track).toBe(encodeTrack);
    expect(encode_track_with_position).toBe(encodeTrackWithPosition);
    expect(decode_track).toBe(decodeTrack);
  });
});

// ---------------------------------------------------------------------------
// Events + filters JSON (parity with rustlink src/events.rs)
// ---------------------------------------------------------------------------

describe('lavalink events and filter JSON', () => {
  const trackInfo = SIMPLE_INFO;
  const tjson = trackToLavalinkJson('ENC', trackInfo);

  it('serializes Track object and all Lavalink v4 event frames exactly', () => {
    expect(tjson).toEqual({
      encoded: 'ENC',
      info: {
        identifier: 'track-1',
        isSeekable: true,
        author: 'Simple Author',
        length: 123_456,
        isStream: false,
        position: 0,
        title: 'Simple Title',
        uri: 'https://example.com/track-1',
        artworkUrl: 'https://example.com/art.jpg',
        isrc: null,
        sourceName: 'soundcloud',
      },
      pluginInfo: {},
      userData: {},
    });
    // Lock wire key ordering (matches Rust serde_json / json! output).
    expect(JSON.stringify(tjson)).toBe(
      '{"encoded":"ENC","info":{"identifier":"track-1","isSeekable":true,"author":"Simple Author","length":123456,"isStream":false,"position":0,"title":"Simple Title","uri":"https://example.com/track-1","artworkUrl":"https://example.com/art.jpg","isrc":null,"sourceName":"soundcloud"},"pluginInfo":{},"userData":{}}',
    );

    // Stream tracks report length 0.
    const streamJson = trackToLavalinkJson('E', {
      ...trackInfo,
      durationMs: null,
      isStream: true,
      isSeekable: false,
      artworkUrl: null,
      source: TrackSource.Unknown('Spotify'),
    });
    expect(streamJson['info']).toMatchObject({
      length: 0,
      isStream: true,
      isSeekable: false,
      artworkUrl: null,
      sourceName: 'spotify',
      isrc: null,
    });

    const playerUpdate = rustlinkEventToLavalinkV4Json({
      kind: 'PlayerUpdate',
      guildId: '100',
      timeMs: 1_700_000_000_000,
      positionMs: 42_000,
      connected: true,
      pingMs: 15,
    });
    expect(playerUpdate).toEqual({
      op: 'playerUpdate',
      guildId: '100',
      state: { time: 1_700_000_000_000, position: 42_000, connected: true, ping: 15 },
    });
    expect(JSON.stringify(playerUpdate)).toBe(
      '{"op":"playerUpdate","guildId":"100","state":{"time":1700000000000,"position":42000,"connected":true,"ping":15}}',
    );

    const stats = rustlinkEventToLavalinkV4Json({
      kind: 'Stats',
      players: 3,
      playingPlayers: 1,
      uptimeMs: 987_654,
    });
    expect(stats).toEqual({
      op: 'stats',
      players: 3,
      playingPlayers: 1,
      uptime: 987_654,
      memory: { free: 0, used: 0, allocated: 0, reservable: 0 },
      cpu: { cores: availableParallelism(), systemLoad: 0, lavalinkLoad: 0 },
      frameStats: null,
    });

    const trackStart = rustlinkEventToLavalinkV4Json({
      kind: 'TrackStart',
      guildId: '100',
      encoded: 'ENC',
      track: trackInfo,
    });
    expect(trackStart).toEqual({
      op: 'event',
      type: 'TrackStartEvent',
      guildId: '100',
      track: tjson,
    });

    const reasons: TrackEndReason[] = ['finished', 'loadFailed', 'stopped', 'replaced', 'cleanup'];
    for (const reason of reasons) {
      const trackEnd = rustlinkEventToLavalinkV4Json({
        kind: 'TrackEnd',
        guildId: '100',
        encoded: 'ENC',
        track: trackInfo,
        reason,
      });
      expect(trackEnd).toEqual({
        op: 'event',
        type: 'TrackEndEvent',
        guildId: '100',
        track: tjson,
        reason,
      });
      expect(trackEndReasonMayStartNext(reason)).toBe(reason === 'finished' || reason === 'loadFailed');
    }

    const exception = rustlinkEventToLavalinkV4Json({
      kind: 'TrackException',
      guildId: '100',
      encoded: 'ENC',
      track: trackInfo,
      exception: { message: 'boom', severity: 'suspicious', cause: 'rustlink::media_core' },
    });
    expect(exception).toEqual({
      op: 'event',
      type: 'TrackExceptionEvent',
      guildId: '100',
      track: tjson,
      exception: { message: 'boom', severity: 'suspicious', cause: 'rustlink::media_core' },
    });

    const stuck = rustlinkEventToLavalinkV4Json({
      kind: 'TrackStuck',
      guildId: '100',
      encoded: 'ENC',
      track: trackInfo,
      thresholdMs: 10_000,
    });
    expect(stuck).toEqual({
      op: 'event',
      type: 'TrackStuckEvent',
      guildId: '100',
      track: tjson,
      thresholdMs: 10_000,
    });

    const closed = rustlinkEventToLavalinkV4Json({
      kind: 'WebSocketClosed',
      guildId: '100',
      code: 4006,
      reason: 'Session no longer valid',
      byRemote: true,
    });
    expect(closed).toEqual({
      op: 'event',
      type: 'WebSocketClosedEvent',
      guildId: '100',
      code: 4006,
      reason: 'Session no longer valid',
      byRemote: true,
    });
  });

  it('parses Lavalink filter JSON with defaults and clamping', () => {
    const def = defaultFilterState();
    expect(filterStateFromLavalinkJson(null)).toEqual(def);
    expect(filterStateFromLavalinkJson([])).toEqual(def);
    expect(filterStateFromLavalinkJson('filters')).toEqual(def);
    expect(filterStateFromLavalinkJson(42)).toEqual(def);
    expect(filterStateFromLavalinkJson({})).toEqual(def);

    // Volume handling + override precedence.
    expect(filterStateFromLavalinkJson({ volume: 2.5 }).volume).toBe(2.5);
    expect(filterStateFromLavalinkJson({ volume: 99 }).volume).toBe(5);
    expect(filterStateFromLavalinkJson({ volume: -3 }).volume).toBe(0);
    expect(filterStateFromLavalinkJson({ volume: 'loud' }).volume).toBe(1);
    expect(filterStateFromLavalinkJson({ volume: 0.5 }, 3.2).volume).toBe(3.2);
    expect(filterStateFromLavalinkJson({ volume: 0.5 }, -1).volume).toBe(0);
    expect(filterStateFromLavalinkJson({ volume: 0.5 }, 99).volume).toBe(5);
    expect(filterStateFromLavalinkJson({ volume: 0.5 }, null).volume).toBe(0.5);

    // Equalizer bands + gain clamps + ignored invalid bands.
    const eq = filterStateFromLavalinkJson({
      equalizer: [
        { band: 0, gain: 0.5 },
        { band: 14, gain: 2 },
        { band: 15, gain: 0.5 },
        { band: -1, gain: 0.5 },
        { band: 1.5, gain: 0.2 },
        { band: 3, gain: -5 },
        { band: 4, gain: 'x' },
        'junk',
      ],
    });
    expect(eq.equalizer[0]).toBe(0.5);
    expect(eq.equalizer[14]).toBe(1);
    expect(eq.equalizer[3]).toBe(-0.25);
    expect(eq.equalizer[4]).toBe(0);
    expect(eq.equalizer.filter((v) => v !== 0)).toEqual([0.5, -0.25, 1]);

    // Timescale.
    expect(filterStateFromLavalinkJson({ timescale: { speed: 1.25 } }).timescale).toEqual({
      speed: 1.25,
      pitch: 1,
      rate: 1,
    });
    expect(
      filterStateFromLavalinkJson({ timescale: { speed: 'fast', pitch: 0.8, rate: 1.2 } }).timescale,
    ).toEqual({ speed: 1, pitch: 0.8, rate: 1.2 });
    expect(filterStateFromLavalinkJson({ timescale: null }).timescale).toEqual(defaultTimescaleConfig());

    // Karaoke / tremolo / vibrato.
    expect(filterStateFromLavalinkJson({ karaoke: { level: 0.5 } }).karaoke).toEqual({
      level: 0.5,
      monoLevel: 1,
      filterBand: 220,
      filterWidth: 100,
    });
    expect(filterStateFromLavalinkJson({ karaoke: {} }).karaoke).toEqual(defaultKaraokeConfig());
    expect(filterStateFromLavalinkJson({}).karaoke).toBeNull();
    expect(filterStateFromLavalinkJson({ tremolo: { frequency: 5 } }).tremolo).toEqual({
      frequency: 5,
      depth: 0.5,
    });
    expect(filterStateFromLavalinkJson({ tremolo: {} }).tremolo).toEqual(defaultTremoloConfig());
    expect(filterStateFromLavalinkJson({ tremolo: null }).tremolo).toBeNull();
    expect(filterStateFromLavalinkJson({ vibrato: { depth: 0.2 } }).vibrato).toEqual({
      frequency: 2,
      depth: 0.2,
    });
    expect(filterStateFromLavalinkJson({ vibrato: {} }).vibrato).toEqual(defaultVibratoConfig());

    // Rotation.
    expect(filterStateFromLavalinkJson({ rotation: { rotationHz: 0.3 } }).rotationHz).toBe(0.3);
    expect(filterStateFromLavalinkJson({ rotation: {} }).rotationHz).toBe(0);
    expect(filterStateFromLavalinkJson({ rotation: { rotationHz: 'x' } }).rotationHz).toBe(0);

    // Low pass.
    expect(filterStateFromLavalinkJson({ lowPass: {} }).lowPass).toEqual(defaultLowPassConfig());
    expect(filterStateFromLavalinkJson({ lowPass: { smoothing: 10 } }).lowPass).toEqual({
      smoothing: 10,
    });
    expect(filterStateFromLavalinkJson({ lowPass: null }).lowPass).toBeNull();

    // Distortion.
    expect(
      filterStateFromLavalinkJson({ distortion: { sinScale: 2, offset: 0.1 } }).distortion,
    ).toEqual({ ...defaultDistortionConfig(), sinScale: 2, offset: 0.1 });
    expect(filterStateFromLavalinkJson({ distortion: {} }).distortion).toEqual(
      defaultDistortionConfig(),
    );
    expect(filterStateFromLavalinkJson({ distortion: null }).distortion).toBeNull();

    // Channel mix.
    expect(filterStateFromLavalinkJson({ channelMix: { leftToRight: 0.5 } }).channelMix).toEqual({
      ...defaultChannelMixConfig(),
      leftToRight: 0.5,
    });
    expect(filterStateFromLavalinkJson({ channelMix: {} }).channelMix).toEqual(
      defaultChannelMixConfig(),
    );
    expect(filterStateFromLavalinkJson({ channelMix: null }).channelMix).toBeNull();

    // Full payload with unknown keys ignored.
    const full = filterStateFromLavalinkJson({
      volume: 1.5,
      equalizer: [{ band: 2, gain: 0.25 }],
      timescale: { speed: 1.1, pitch: 0.9, rate: 1.0 },
      karaoke: { level: 0.8, monoLevel: 0.7, filterBand: 200, filterWidth: 90 },
      tremolo: { frequency: 3, depth: 0.4 },
      vibrato: { frequency: 4, depth: 0.3 },
      rotation: { rotationHz: 0.2 },
      lowPass: { smoothing: 15 },
      distortion: { sinOffset: 0.1, sinScale: 1.2, cosOffset: 0.2, cosScale: 1.3, tanOffset: 0.3, tanScale: 1.4, offset: 0.4, scale: 1.5 },
      channelMix: { leftToLeft: 0.9, leftToRight: 0.1, rightToLeft: 0.2, rightToRight: 0.8 },
      unknownKey: { nested: true },
    });
    expect(full).toEqual({
      volume: 1.5,
      equalizer: [0, 0, 0.25, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      timescale: { speed: 1.1, pitch: 0.9, rate: 1 },
      karaoke: { level: 0.8, monoLevel: 0.7, filterBand: 200, filterWidth: 90 },
      tremolo: { frequency: 3, depth: 0.4 },
      vibrato: { frequency: 4, depth: 0.3 },
      rotationHz: 0.2,
      lowPass: { smoothing: 15 },
      distortion: { sinOffset: 0.1, sinScale: 1.2, cosOffset: 0.2, cosScale: 1.3, tanOffset: 0.3, tanScale: 1.4, offset: 0.4, scale: 1.5 },
      channelMix: { leftToLeft: 0.9, leftToRight: 0.1, rightToLeft: 0.2, rightToRight: 0.8 },
    });
  });
});

// ---------------------------------------------------------------------------
// Event bus
// ---------------------------------------------------------------------------

function makePlayerUpdate(guildId: string): Extract<RustlinkEvent, { kind: 'PlayerUpdate' }> {
  return {
    kind: 'PlayerUpdate',
    guildId,
    timeMs: 1,
    positionMs: 0,
    connected: false,
    pingMs: -1,
  };
}

describe('lavalink event bus', () => {
  it('supports callback listeners and isolates listener failures', () => {
    const bus = new EngineEventBus();
    const seen: RustlinkEvent[] = [];
    const off = bus.on((e) => seen.push(e));
    const offBad = bus.on(() => {
      throw new Error('listener failure');
    });
    const e1 = makePlayerUpdate('1');
    bus.emit(e1);
    expect(seen).toEqual([e1]);
    off();
    bus.emit(makePlayerUpdate('2'));
    expect(seen).toHaveLength(1);
    offBad();
  });

  it('buffers async subscriptions with bounded capacity and unsubscribes cleanly', async () => {
    const bus = new EngineEventBus();
    const sub = bus.subscribe(2);
    const e1 = makePlayerUpdate('1');
    const e2 = makePlayerUpdate('2');
    const e3 = makePlayerUpdate('3');
    bus.emit(e1);
    bus.emit(e2);
    bus.emit(e3);
    // Oldest event dropped when capacity is exceeded.
    expect(sub.drain()).toEqual([e2, e3]);

    const pending = sub.next();
    const e4 = makePlayerUpdate('4');
    bus.emit(e4);
    expect(await pending).toEqual(e4);

    // Async iterator semantics.
    const sub2 = bus.subscribe();
    const iter = sub2[Symbol.asyncIterator]();
    const nextP = iter.next();
    const e5 = makePlayerUpdate('5');
    bus.emit(e5);
    expect(await nextP).toEqual({ value: e5, done: false });
    const doneP = iter.next();
    await iter.return!();
    expect(await doneP).toEqual({ value: undefined, done: true });
    expect(await iter.next()).toEqual({ value: undefined, done: true });

    // Unsubscribe releases pending waiters with null and ignores further emits.
    const sub3 = bus.subscribe();
    const waiter = sub3.next();
    sub3.unsubscribe();
    expect(await waiter).toBeNull();
    expect(await sub3.next()).toBeNull();
    bus.emit(makePlayerUpdate('6'));
    expect(sub3.drain()).toEqual([]);

    bus.clear();
  });
});

// ---------------------------------------------------------------------------
// Engine: loading, V4 result serialization, metrics
// ---------------------------------------------------------------------------

describe('NodeLinkEngine loading & serialization', () => {
  it('exposes defaults, registers TTFA histograms, and loads local tracks with resolve_ms', async () => {
    expect(RustlinkEngine).toBe(NodeLinkEngine);
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      expect(engine.config).toEqual({
        trackStuckThresholdMs: 10_000,
        playerUpdateIntervalMs: 5_000,
        statsIntervalMs: 60_000,
      });
      expect(NodeLinkEngine.withConfig({ playerUpdateIntervalMs: 1234 }).config.playerUpdateIntervalMs).toBe(
        1234,
      );
      expect(engine.sources).toBeInstanceOf(CompositeSourceEngine);

      const hist = engine.metricsSnapshot().histograms;
      for (const name of Object.values(METRIC_NAMES)) {
        expect(hist[name], `histogram ${name} registered`).toBeDefined();
        expect(hist[name]!.count).toBe(0);
      }
      expect(Object.values(METRIC_NAMES)).toEqual([
        'resolve_ms',
        'url_extract_ms',
        'demux_first_frame_ms',
        'voice_ready_ms',
        'ttfa_ms',
      ]);

      const result = await engine.loadTrack(wavShortPath, '77');
      expect(result.kind).toBe('Track');
      const track = (result as Extract<LoadResult, { kind: 'Track' }>).track;
      expect(track.info.source).toEqual(TrackSource.Local);
      expect(track.info.title).toBe('short');
      expect(track.info.requester).toBe('77');
      expect(track.containerHint).toBe('wav');
      expect(track.isOpusPassthrough).toBe(false);

      const after = engine.metricsSnapshot().histograms;
      expect(after['resolve_ms']!.count).toBe(1);
      expect(after['resolve_ms']!.p95).toBeLessThan(1000);

      // Unsupported schemes throw (server maps these to severity "fault").
      await expect(engine.loadTracks('ftp://example.com/a.mp3', null)).rejects.toThrow(
        'source resolution error: unsupported URL scheme in query: ftp://example.com/a.mp3',
      );
      expect(engine.metricsSnapshot().histograms['resolve_ms']!.count).toBe(2);
    } finally {
      await engine.close();
    }
  });

  it('serializes all LoadResult variants into Lavalink v4 /loadtracks JSON', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const resolved = await loadLocalTrack(engine, wavShortPath);
      const encoded = encodeTrack(resolved.info);
      const trackJson = trackToLavalinkJson(encoded, resolved.info);

      expect(engine.loadResultToV4Json(LoadResult.track(resolved))).toEqual({
        loadType: 'track',
        data: trackJson,
      });

      const info1 = makeTrackInfo({
        identifier: 'p1',
        title: 'P1',
        author: 'A1',
        durationMs: 1000,
        source: TrackSource.YouTube,
      });
      const info2 = makeTrackInfo({
        identifier: 'p2',
        title: 'P2',
        author: 'A2',
        durationMs: null,
        isStream: true,
        isSeekable: false,
        source: TrackSource.SoundCloud,
      });
      const playlist = engine.loadResultToV4Json(
        LoadResult.playlist({ name: 'My List', selectedTrack: 1, tracks: [info1, info2] }),
      );
      expect(playlist).toEqual({
        loadType: 'playlist',
        data: {
          info: { name: 'My List', selectedTrack: 1 },
          pluginInfo: {},
          tracks: [
            trackToLavalinkJson(encodeTrack(info1), info1),
            trackToLavalinkJson(encodeTrack(info2), info2),
          ],
        },
      });
      const unselected = engine.loadResultToV4Json(
        LoadResult.playlist({ name: 'No Sel', selectedTrack: null, tracks: [info1] }),
      ) as { loadType: string; data: { info: { selectedTrack: number } } };
      expect(unselected.data.info.selectedTrack).toBe(-1);

      const search = engine.loadResultToV4Json(LoadResult.search([info1, info2]));
      expect(search).toEqual({
        loadType: 'search',
        data: [
          trackToLavalinkJson(encodeTrack(info1), info1),
          trackToLavalinkJson(encodeTrack(info2), info2),
        ],
      });

      expect(engine.loadResultToV4Json(LoadResult.empty())).toEqual({
        loadType: 'empty',
        data: {},
      });
      expect(engine.loadResultToV4Json(LoadResult.error('load failed'))).toEqual({
        loadType: 'error',
        data: { message: 'load failed', severity: 'common', cause: 'rustlink::source_engine' },
      });

      // Unencodable track info falls back to an empty encoded string.
      const hugeInfo = makeTrackInfo({
        identifier: 'huge',
        title: 'a'.repeat(70_000),
        author: 'x',
        durationMs: 1000,
        source: TrackSource.YouTube,
      });
      const hugeResolved: ResolvedTrack = {
        info: hugeInfo,
        streamUrl: 'https://example.com/huge',
        headers: {},
        isOpusPassthrough: false,
        containerHint: null,
        client: null,
        sabr: null,
      };
      expect(engine.loadResultToV4Json(LoadResult.track(hugeResolved))).toEqual({
        loadType: 'track',
        data: trackToLavalinkJson('', hugeInfo),
      });
    } finally {
      await engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Engine: playback / filters / voice / stuck / monitor with fake voice
// ---------------------------------------------------------------------------

describe('NodeLinkEngine playback with fake voice', () => {
  it('plays a local WAV to completion, emits TrackStart/TrackEnd finished, records TTFA', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('1001');
      const producer = new FakeProducer(256);
      const fake = new FakeVoice(producer);
      attachFakeVoice(engine, '1001', fake);
      const events = captureEvents(engine);
      const track = await loadLocalTrack(engine, wavShortPath);

      await player.playResolved(track);
      expect(eventsOfKind(events, 'TrackStart')).toHaveLength(1);
      await waitFor(() => eventsOfKind(events, 'TrackEnd').length > 0, 'TrackEnd finished');
      const end = eventsOfKind(events, 'TrackEnd')[0]!;
      expect(end.guildId).toBe('1001');
      expect(end.reason).toBe('finished');
      expect(end.encoded.length).toBeGreaterThan(0);
      expect(end.track.identifier).toBe(track.info.identifier);
      expect(end.track.title).toBe('short');

      expect(producer.frames).toHaveLength(5);
      expect(producer.frames.every((f) => f.durationMs === 20 && !f.isSilence)).toBe(true);
      expect(fake.paused).toBe(false);
      expect(fake.replaceCount).toBe(1);
      expect(fake.activeProducer).toBe(producer);
      expect(fake.flushCount).toBeGreaterThanOrEqual(1);
      expect(fake.waitReadyCalls).toEqual([]);
      expect(player.isPlaying()).toBe(false);
      expect(player.isVoiceReady()).toBe(true);

      const hist = engine.metricsSnapshot().histograms;
      expect(hist['demux_first_frame_ms']!.count).toBe(1);
      expect(hist['ttfa_ms']!.count).toBe(1);
      expect(hist['voice_ready_ms']!.count).toBe(0);
      expect(hist['ttfa_ms']!.p50).toBeGreaterThanOrEqual(0);
      expect(hist['ttfa_ms']!.p95).toBeLessThan(1000);
      expect(hist['ttfa_ms']!.p99).toBeLessThan(1000);

      const stats = player.stats();
      expect(stats).toEqual({
        mode: 'Dsp',
        positionMs: 100,
        bufferHealthPct: 82.5,
        pacerJitterUs: 123,
        packetsSent: 77,
        packetsLost: 2,
      });
    } finally {
      await engine.close();
    }
  });

  it('waits for voice ready (voice_ready_ms) before starting playback', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('1002');
      const producer = new FakeProducer(64);
      const fake = new FakeVoice(producer);
      fake.stateValue = 'Connecting';
      fake.waitReadyDelayMs = 20;
      attachFakeVoice(engine, '1002', fake);
      const events = captureEvents(engine);
      const track = await loadLocalTrack(engine, wavShortPath);

      await player.playResolved(track);
      // TrackStart is emitted only after voice readiness resolved.
      expect(fake.state()).toBe('Ready');
      expect(fake.waitReadyCalls).toEqual([10_000]);
      expect(eventsOfKind(events, 'TrackStart')).toHaveLength(1);
      await waitFor(() => eventsOfKind(events, 'TrackEnd').length > 0, 'TrackEnd finished');
      expect(eventsOfKind(events, 'TrackEnd')[0]!.reason).toBe('finished');

      const h = engine.metricsSnapshot().histograms['voice_ready_ms']!;
      expect(h.count).toBe(1);
      expect(h.max).toBeGreaterThanOrEqual(15);
      expect(h.p95).toBeLessThan(1000);
    } finally {
      await engine.close();
    }
  });

  it('rejects playback without a voice session or audio producer', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const track = await loadLocalTrack(engine, wavShortPath);
      const noVoice = engine.getOrCreatePlayer('1003');
      const events = captureEvents(engine);
      await expect(noVoice.playResolved(track)).rejects.toThrow(
        'invalid state: voice session not initialized for guild',
      );
      expect(eventsOfKind(events, 'TrackStart')).toHaveLength(0);

      const noProducer = engine.getOrCreatePlayer('1004');
      attachFakeVoice(engine, '1004', new FakeVoice(null));
      await expect(noProducer.playResolved(track)).rejects.toThrow(
        'invalid state: audio pacer producer unavailable',
      );
      expect(eventsOfKind(events, 'TrackStart')).toHaveLength(0);
    } finally {
      await engine.close();
    }
  });

  it('emits TrackException + TrackEnd loadFailed when the pipeline fails to open', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('1005');
      const fake = new FakeVoice(new FakeProducer(64));
      attachFakeVoice(engine, '1005', fake);
      const events = captureEvents(engine);
      const info = makeTrackInfo({
        identifier: wavCorruptPath,
        title: 'corrupt',
        author: 'Local File',
        durationMs: null,
        isStream: false,
        isSeekable: true,
        uri: `file:///${wavCorruptPath.replace(/\\/g, '/')}`,
        artworkUrl: null,
        source: TrackSource.Local,
        requester: null,
      });
      const corruptTrack: ResolvedTrack = {
        info,
        streamUrl: wavCorruptPath,
        headers: {},
        isOpusPassthrough: false,
        containerHint: 'wav',
        client: null,
        sabr: null,
      };

      await player.playResolved(corruptTrack);
      await waitFor(() => eventsOfKind(events, 'TrackEnd').length > 0, 'TrackEnd loadFailed');
      const kinds = events.map((e) => e.kind);
      expect(kinds).toEqual(['TrackStart', 'TrackException', 'TrackEnd']);
      const ex = eventsOfKind(events, 'TrackException')[0]!;
      expect(ex.guildId).toBe('1005');
      expect(ex.exception.severity).toBe('suspicious');
      expect(ex.exception.cause).toBe('rustlink::media_core');
      expect(ex.exception.message.length).toBeGreaterThan(0);
      const end = eventsOfKind(events, 'TrackEnd')[0]!;
      expect(end.reason).toBe('loadFailed');
      expect(player.isPlaying()).toBe(false);
      expect(engine.metricsSnapshot().histograms['ttfa_ms']!.count).toBe(0);
    } finally {
      await engine.close();
    }
  });

  it('supports noReplace, replaced tracks, stop, pause/resume, seek and destroy', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      // --- noReplace / replaced / stop ---
      const p1 = engine.getOrCreatePlayer('2001');
      const producer1 = new FakeProducer(1);
      const fake1 = new FakeVoice(producer1);
      attachFakeVoice(engine, '2001', fake1);
      const events1 = captureEvents(engine);
      const longTrack = await loadLocalTrack(engine, wavLongPath);
      const shortTrack = await loadLocalTrack(engine, wavShortPath);

      await p1.playResolved(longTrack, null, false);
      await waitFor(() => producer1.frames.length >= 1, 'first long-track frame');
      expect(p1.isPlaying()).toBe(true);
      expect(events1.map((e) => e.kind)).toEqual(['TrackStart']);

      // noReplace ignores the second play entirely.
      await p1.playResolved(shortTrack, null, true);
      expect(events1.map((e) => e.kind)).toEqual(['TrackStart']);
      expect(p1.isPlaying()).toBe(true);

      // Replacing emits TrackEnd(replaced) then TrackStart for the new track.
      await p1.playResolved(shortTrack, null, false);
      expect(events1.map((e) => e.kind)).toEqual(['TrackStart', 'TrackEnd', 'TrackStart']);
      expect(eventsOfKind(events1, 'TrackEnd')[0]!.reason).toBe('replaced');
      expect(eventsOfKind(events1, 'TrackStart')[1]!.track.identifier).toBe(shortTrack.info.identifier);
      expect(p1.isPlaying()).toBe(true);

      // Explicit stop emits TrackEnd(stopped).
      await p1.stop();
      expect(p1.isPlaying()).toBe(false);
      expect(eventsOfKind(events1, 'TrackEnd')[1]!.reason).toBe('stopped');
      await p1.stop(); // idempotent, no extra TrackEnd
      expect(eventsOfKind(events1, 'TrackEnd')).toHaveLength(2);
      expect(() => p1.seekMs(100)).toThrow('invalid state: no active track to seek');

      // --- pause / resume / seek on a fresh player ---
      const p2 = engine.getOrCreatePlayer('2002');
      const producer2 = new FakeProducer(1);
      const fake2 = new FakeVoice(producer2);
      attachFakeVoice(engine, '2002', fake2);
      const events2 = captureEvents(engine);

      await p2.playResolved(longTrack);
      await waitFor(() => producer2.frames.length >= 1, 'long track first frame');
      expect(p2.positionMs()).toBe(40); // next frame position recorded before push

      p2.setPaused(true);
      expect(p2.isPaused()).toBe(true);
      expect(fake2.paused).toBe(true);
      expect(p2.setPaused(true)).toBe(true);
      producer2.drain(); // frees a slot, but paused pipeline must not push
      await sleep(40);
      expect(producer2.frames).toHaveLength(0);
      expect(p2.positionMs()).toBe(40);
      const pausedSnap = p2.toLavalinkV4Json() as {
        paused: boolean;
        state: { position: number; connected: boolean; ping: number };
      };
      expect(pausedSnap.paused).toBe(true);
      expect(pausedSnap.state.position).toBe(40);
      expect(pausedSnap.state.connected).toBe(true);
      expect(pausedSnap.state.ping).toBe(15);

      p2.setPaused(false);
      expect(p2.isPaused()).toBe(false);
      expect(fake2.paused).toBe(false);
      await waitFor(() => producer2.frames.length >= 1, 'resumed frame');
      expect(p2.positionMs()).toBe(60);

      // Seek while the pipeline is blocked on a full producer.
      const flushesBefore = fake2.flushCount;
      p2.seekMs(-5); // clamps to 0, then seek to 300
      p2.seekMs(300);
      expect(fake2.flushCount).toBe(flushesBefore + 2);
      producer2.drain();
      await waitFor(() => p2.positionMs() >= 300, 'seek position >= 300');
      expect(p2.positionMs()).toBe(320);
      expect(producer2.frames).toHaveLength(1); // blocked at capacity 1 on the next frame

      await p2.stop();
      expect(eventsOfKind(events2, 'TrackEnd')[0]!.reason).toBe('stopped');
      expect(p2.pipelineTelemetry()).toBeNull();

      // --- destroy emits cleanup + destroys voice ---
      const p3 = engine.getOrCreatePlayer('2003');
      const fake3 = new FakeVoice(new FakeProducer(16));
      attachFakeVoice(engine, '2003', fake3);
      const events3 = captureEvents(engine);
      await p3.playResolved(shortTrack);
      await waitFor(() => eventsOfKind(events3, 'TrackEnd').length > 0, 'short track finish');
      // Natural finish clears the active track, so destroy must not emit a duplicate TrackEnd.
      const endsBeforeDestroy = eventsOfKind(events3, 'TrackEnd').length;
      await p3.destroy();
      expect(eventsOfKind(events3, 'TrackEnd')).toHaveLength(endsBeforeDestroy);
      expect(eventsOfKind(events3, 'TrackEnd').at(-1)!.reason).toBe('finished');
      expect(fake3.disconnectCount).toBe(1);
      expect(p3.isVoiceReady()).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it('tracks stuck playback once per stall and re-arms after progress', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('2100');
      const producer = new FakeProducer(1);
      const fake = new FakeVoice(producer);
      attachFakeVoice(engine, '2100', fake);
      const events = captureEvents(engine);
      const track = await loadLocalTrack(engine, wavLongPath);

      // Not playing -> no stuck event.
      player.checkStuckAndEmit(1);
      expect(eventsOfKind(events, 'TrackStuck')).toHaveLength(0);

      await player.playResolved(track);
      await waitFor(() => producer.frames.length >= 1, 'stuck test first frame');
      const firstPos = player.positionMs();
      // The first check observes position progress (next frame's position was recorded
      // before the pipeline blocked on the full producer) and resets the stall timer.
      player.checkStuckAndEmit(10);
      expect(eventsOfKind(events, 'TrackStuck')).toHaveLength(0);
      await sleep(25);
      player.checkStuckAndEmit(10);
      expect(eventsOfKind(events, 'TrackStuck')).toHaveLength(1);
      const stuck = eventsOfKind(events, 'TrackStuck')[0]!;
      expect(stuck.guildId).toBe('2100');
      expect(stuck.thresholdMs).toBe(10);
      expect(stuck.track.identifier).toBe(track.info.identifier);
      expect(stuck.encoded.length).toBeGreaterThan(0);

      // Repeated check while still stuck emits nothing more.
      player.checkStuckAndEmit(10);
      expect(eventsOfKind(events, 'TrackStuck')).toHaveLength(1);

      // Paused players never report stuck.
      player.setPaused(true);
      player.checkStuckAndEmit(1);
      player.setPaused(false);
      expect(eventsOfKind(events, 'TrackStuck')).toHaveLength(1);

      // Let one more frame through -> position changes -> re-arms detection.
      producer.drain();
      await waitFor(() => player.positionMs() > firstPos, 'position progress after drain');
      await sleep(25);
      // First check after progress only resets the timer.
      player.checkStuckAndEmit(10);
      expect(eventsOfKind(events, 'TrackStuck')).toHaveLength(1);
      await sleep(25);
      player.checkStuckAndEmit(10);
      expect(eventsOfKind(events, 'TrackStuck')).toHaveLength(2);

      await player.stop();
      expect(eventsOfKind(events, 'TrackEnd').at(-1)!.reason).toBe('stopped');
    } finally {
      await engine.close();
    }
  });

  it('hot-swaps Passthrough <-> DSP filters on an Ogg Opus track via engine helpers', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('2200');
      const producer = new FakeProducer(1);
      const fake = new FakeVoice(producer);
      attachFakeVoice(engine, '2200', fake);
      const track = await loadLocalTrack(engine, opusTonePath);

      await player.playResolved(track);
      await waitFor(() => producer.frames.length >= 1, 'opus first passthrough frame');
      expect(player.pipelineMode()).toBe('Passthrough');
      expect(producer.frames[0]!.data).toEqual(expect.any(Uint8Array));

      // Setting a DSP filter (volume 0.5) triggers hot-swap to DSP at the next boundary.
      engine.setFilters('2200', { volume: 0.5 });
      producer.drain();
      await waitFor(() => player.pipelineMode() === 'Dsp', 'hot-swap to Dsp');
      expect(player.stats().mode).toBe('Dsp');
      expect(player.filtersState().volume).toBe(0.5);

      // Resetting filters hot-swaps back to Passthrough.
      player.setFilters(defaultFilterState());
      producer.drain();
      await waitFor(() => player.pipelineMode() === 'Passthrough', 'hot-swap to Passthrough');
      expect(player.stats().mode).toBe('Passthrough');

      await player.stop();
    } finally {
      await engine.close();
    }
  });

  it('updates volume, filters, voice snapshots and library helpers', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('2300');
      const fake = new FakeVoice(new FakeProducer(8));
      attachFakeVoice(engine, '2300', fake);
      engine.setBotUserId('42');

      const base = player.toLavalinkV4Json() as Record<string, unknown>;
      expect(base).toMatchObject({
        guildId: '2300',
        track: null,
        volume: 100,
        paused: false,
        voice: { token: '', endpoint: '', sessionId: '' },
        filters: {
          volume: 1,
          rotation: { rotationHz: 0 },
          timescale: { speed: 1, pitch: 1, rate: 1 },
        },
      });
      expect(base['state']).toMatchObject({
        position: 0,
        connected: true,
        ping: 15,
      });

      // Join voice via high-level helper -> snapshot voice block populated.
      engine.joinVoice(
        '2300',
        { channelId: '555', userId: '42', sessionId: 'sess-1' },
        { guildId: '2300', token: 'voice-token', endpoint: 'wss://voice.example' },
      );
      const joined = player.toLavalinkV4Json() as { voice: unknown };
      expect(joined.voice).toEqual({
        token: 'voice-token',
        endpoint: 'wss://voice.example',
        sessionId: 'sess-1',
      });

      // Leave voice clears last voice state -> empty voice block.
      engine.leaveVoice('2300');
      expect((player.toLavalinkV4Json() as { voice: unknown }).voice).toEqual({
        token: '',
        endpoint: '',
        sessionId: '',
      });

      // Volume percentage helpers clamp 0..1000.
      engine.setVolume('2300', 250);
      expect(player.filtersState().volume).toBe(2.5);
      expect((player.toLavalinkV4Json() as { volume: number }).volume).toBe(250);
      engine.setVolume('2300', 99_999);
      expect((player.toLavalinkV4Json() as { volume: number }).volume).toBe(1000);
      engine.setVolume('2300', -10);
      expect((player.toLavalinkV4Json() as { volume: number }).volume).toBe(0);

      // Lavalink-style filter JSON (not a full FilterState).
      engine.setFilters('2300', {
        volume: 0.75,
        timescale: { speed: 1.2, pitch: 0.9 },
        equalizer: [{ band: 0, gain: 0.5 }],
        rotation: { rotationHz: 0.25 },
      });
      const f1 = player.filtersState();
      expect(f1.volume).toBe(0.75);
      expect(f1.timescale).toEqual({ speed: 1.2, pitch: 0.9, rate: 1 });
      expect(f1.equalizer[0]).toBe(0.5);
      expect(f1.rotationHz).toBe(0.25);
      const snapF1 = player.toLavalinkV4Json() as {
        volume: number;
        filters: { volume: number; rotation: { rotationHz: number }; timescale: Record<string, number> };
      };
      expect(snapF1.volume).toBe(75);
      expect(snapF1.filters.volume).toBe(0.75);
      expect(snapF1.filters.rotation).toEqual({ rotationHz: 0.25 });
      expect(snapF1.filters.timescale).toEqual({ speed: 1.2, pitch: 0.9, rate: 1 });

      // Full FilterState path merges onto defaults.
      const full = { ...defaultFilterState(), volume: 0.4, timescale: { speed: 1.5, pitch: 1, rate: 1 } };
      engine.setFilters('2300', full);
      expect(player.filtersState().volume).toBe(0.4);
      expect(player.filtersState().timescale.speed).toBe(1.5);
      expect((player.toLavalinkV4Json() as { volume: number }).volume).toBe(40);

      expect(player.stats()).toEqual({
        mode: 'Passthrough',
        positionMs: 0,
        bufferHealthPct: 82.5,
        pacerJitterUs: 123,
        packetsSent: 77,
        packetsLost: 2,
      });
      expect(engine.getPlayerSnapshot('999999')).toBeNull();

      // setPaused with no track only propagates to the voice session.
      engine.setPaused('2300', true);
      expect(fake.paused).toBe(true);
      engine.setPaused('2300', false);
      expect(fake.paused).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it('plays via engine.play() with string paths, encoded tracks, TrackInfo and voice options', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      // (1) Local file path + voice options (sessionId/userId/token).
      const playerA = engine.getOrCreatePlayer('3001');
      const producerA = new FakeProducer(64);
      const fakeA = new FakeVoice(producerA);
      attachFakeVoice(engine, '3001', fakeA);
      const events = captureEvents(engine);

      const returned = await engine.play('3001', wavShortPath, {
        voice: {
          sessionId: 'sess-9',
          token: 'tok-9',
          endpoint: 'wss://voice.example',
          channelId: '777',
          userId: '99',
        },
        requester: '55',
      });
      expect(returned).toBe(playerA);
      await waitFor(
        () => eventsOfKind(events, 'TrackEnd').some((e) => e.guildId === '3001' && e.reason === 'finished'),
        'engine.play finished',
      );
      const startA = eventsOfKind(events, 'TrackStart').filter((e) => e.guildId === '3001');
      expect(startA).toHaveLength(1);
      expect(startA[0]!.track.requester).toBe('55');
      const snapA = engine.getPlayerSnapshot('3001') as {
        voice: unknown;
        track: { info: { title: string } };
      };
      expect(snapA.voice).toEqual({
        token: 'tok-9',
        endpoint: 'wss://voice.example',
        sessionId: 'sess-9',
      });
      // Natural finish clears the active track from the player snapshot.
      expect(snapA.track).toBeNull();
      expect(fakeA.waitReadyCalls).toEqual([]); // fake already Ready

      // (2) Encoded track string -> decodeTrack -> resolveTrack.
      const encodedSource = (await loadLocalTrack(engine, wavShortPath)).info;
      const encoded = encodeTrack(encodedSource);
      const attachedB = attachFakeVoice(engine, '3002', new FakeVoice(new FakeProducer(64)));
      expect(attachedB.guildId).toBe('3002');
      await engine.play('3002', encoded);
      await waitFor(
        () => eventsOfKind(events, 'TrackEnd').some((e) => e.guildId === '3002' && e.reason === 'finished'),
        'encoded play finished',
      );
      expect(engine.getPlayerSnapshot('3002')!['track']).toBeNull();

      // (3) TrackInfo object -> resolveTrack.
      attachFakeVoice(engine, '3003', new FakeVoice(new FakeProducer(64)));
      await engine.play('3003', encodedSource);
      await waitFor(
        () => eventsOfKind(events, 'TrackEnd').some((e) => e.guildId === '3003' && e.reason === 'finished'),
        'TrackInfo play finished',
      );

      // (4) Voice present in options but no producer -> playResolved rejects after TrackStart? No:
      // playResolved throws before TrackStart because takeAudioProducer returns null.
      const playerD = attachFakeVoice(engine, '3004', new FakeVoice(null));
      await expect(playerD.playResolved((await loadLocalTrack(engine, wavShortPath)))).rejects.toThrow(
        'audio pacer producer unavailable',
      );

      // (5) Query resolving to empty -> error.
      await expect(engine.play('3005', '   ')).rejects.toThrow(
        'track query resolved to no playable track',
      );
    } finally {
      await engine.close();
    }
  });

  it('waits for the pacer ring to drain before TrackEnd finished and reports audible position', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('3101');
      const producer = new FakeProducer(8);
      const fake = new PacerFakeVoice(producer);
      attachFakeVoice(engine, '3101', fake);
      const events = captureEvents(engine);
      const track = await loadLocalTrack(engine, wavShortPath); // 5 frames = 100ms

      await player.playResolved(track);
      await waitFor(
        () => player.pipelineTelemetry()?.isFinished() === true,
        'pipeline produced all frames',
      );
      expect(producer.frames).toHaveLength(5);
      // Pipeline EOF, but all 5 frames are still buffered in the pacer ring.
      await sleep(40);
      expect(eventsOfKind(events, 'TrackEnd')).toHaveLength(0);
      expect(player.isPlaying()).toBe(true);
      expect(player.positionMs()).toBe(0);

      // Simulate the pacer transmitting 2 frames (40ms of audible audio).
      producer.drain(2);
      expect(player.positionMs()).toBe(40);
      await sleep(40);
      expect(eventsOfKind(events, 'TrackEnd')).toHaveLength(0);
      expect(player.isPlaying()).toBe(true);

      // Drain the remaining 3 frames -> audible position reaches 100ms -> TrackEnd finished.
      producer.drain(3);
      await waitFor(() => eventsOfKind(events, 'TrackEnd').length === 1, 'TrackEnd after drain');
      expect(eventsOfKind(events, 'TrackEnd')[0]!.reason).toBe('finished');
      expect(player.isPlaying()).toBe(false);
      expect(player.positionMs()).toBe(100);
      expect(fake.replaceCount).toBe(1);

      // Finished state was cleared: replaying/stopping must not emit a stale `replaced`.
      await player.playResolved(track);
      await waitFor(
        () => player.pipelineTelemetry()?.isFinished() === true,
        'second pipeline finish',
      );
      producer.drain();
      await waitFor(() => eventsOfKind(events, 'TrackEnd').length === 2, 'second TrackEnd');
      await player.stop();
      await player.destroy();
      expect(eventsOfKind(events, 'TrackEnd').map((e) => e.reason)).toEqual([
        'finished',
        'finished',
      ]);
    } finally {
      await engine.close();
    }
  });

  it('replaces a finished-but-still-draining track promptly instead of waiting for the tail', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    try {
      const player = engine.getOrCreatePlayer('3102');
      const producer = new FakeProducer(8);
      const fake = new PacerFakeVoice(producer);
      attachFakeVoice(engine, '3102', fake);
      const events = captureEvents(engine);
      const track = await loadLocalTrack(engine, wavShortPath);

      await player.playResolved(track);
      await waitFor(
        () => player.pipelineTelemetry()?.isFinished() === true,
        'first pipeline produced all frames',
      );
      expect(player.isPlaying()).toBe(true);
      expect(producer.frames).toHaveLength(5);

      const startedAt = Date.now();
      await player.playResolved(track);
      expect(Date.now() - startedAt).toBeLessThan(1000);
      // Old tail was flushed, old track ended as replaced, and the new track started.
      expect(eventsOfKind(events, 'TrackEnd')[0]!.reason).toBe('replaced');
      expect(eventsOfKind(events, 'TrackStart')).toHaveLength(2);
      expect(player.isPlaying()).toBe(true);
      expect(player.pipelineTelemetry()?.isFinished()).toBe(false);

      await player.stop();
      expect(eventsOfKind(events, 'TrackEnd').at(-1)!.reason).toBe('stopped');
    } finally {
      await engine.close();
    }
  });

  it('runs the 1s monitor emitting PlayerUpdate + Stats and stops cleanly (fake timers)', async () => {
    vi.useFakeTimers();
    const engine = new NodeLinkEngine({
      config: { playerUpdateIntervalMs: 1000, statsIntervalMs: 2000, trackStuckThresholdMs: 5000 },
    });
    try {
      const events = captureEvents(engine);
      engine.getOrCreatePlayer('4004');
      const h1 = engine.startMonitor();
      const h2 = engine.startMonitor();
      expect(h1).toBe(h2);

      vi.advanceTimersByTime(1000);
      const updates1 = eventsOfKind(events, 'PlayerUpdate');
      expect(updates1).toHaveLength(1);
      expect(eventsOfKind(events, 'Stats')).toHaveLength(0);
      expect(updates1[0]).toMatchObject({
        guildId: '4004',
        positionMs: 0,
        connected: false,
        pingMs: -1,
      });
      expect(typeof updates1[0]!.timeMs).toBe('number');

      vi.advanceTimersByTime(1000);
      expect(eventsOfKind(events, 'PlayerUpdate')).toHaveLength(2);
      const stats = eventsOfKind(events, 'Stats');
      expect(stats).toHaveLength(1);
      expect(stats[0]).toMatchObject({ players: 1, playingPlayers: 0 });
      expect(stats[0]!.uptimeMs).toBeGreaterThanOrEqual(0);

      engine.stopMonitor();
      engine.stopMonitor();
      vi.advanceTimersByTime(10_000);
      expect(eventsOfKind(events, 'PlayerUpdate')).toHaveLength(2);
      expect(eventsOfKind(events, 'Stats')).toHaveLength(1);
    } finally {
      engine.stopMonitor();
      vi.useRealTimers();
      await engine.close();
    }
  });

  it('stops monitor, destroys players, and clears listeners on close()', async () => {
    const engine = new NodeLinkEngine({ sourceEngine: CompositeSourceEngine.newUnrestricted() });
    const events = captureEvents(engine);
    const player = attachFakeVoice(engine, '4100', new FakeVoice(new FakeProducer(8)));
    const track = await loadLocalTrack(engine, wavLongPath);
    await player.playResolved(track);
    await waitFor(() => player.pipelineTelemetry() !== null, 'pipeline started');

    const sub = engine.subscribe();
    await engine.close();
    await engine.close(); // idempotent
    expect(engine.getPlayer('4100')).toBeNull();
    expect(await sub.next()).toBeNull();
    const beforeCount = events.length;
    // No further events after close (monitor stopped, event bus cleared).
    expect(events.length).toBe(beforeCount);
  });
});
