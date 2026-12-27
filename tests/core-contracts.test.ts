import { describe, expect, it } from 'vitest';
import {
  CHANNELS,
  EQ_BAND_COUNT,
  FRAME_DURATION_MS,
  LoadResult,
  OPUS_SILENCE_BYTES,
  PcmFrame,
  SAMPLE_RATE_HZ,
  SAMPLES_PER_CHANNEL,
  TrackSource,
  applyBassboost,
  applyNightcore,
  asEngineError,
  defaultFilterState,
  defaultPlayerStats,
  errorMessage,
  isPassthroughEligible,
  makeTrackInfo,
  makeVoiceServerUpdate,
  makeVoiceStateUpdate,
  opusFrameNew,
  opusFrameSilence,
  resetFilterState,
  snowflakeFromJson,
  snowflakeToBigInt,
  snowflakeToJson,
  toSnowflake,
  trackEndReasonMayStartNext,
  trackSourceEquals,
  trackSourceLabel,
  voiceServerUpdateFromJson,
  voiceStateUpdateFromJson,
  voiceStateUpdateToJson,
  type FilterState,
  type VoiceServerUpdate,
  type VoiceStateUpdate,
} from '../src/index.js';
import { EngineError } from '../src/core-types/error.js';
import { LruTtlCache } from '../src/cache.js';
import { Histogram, METRIC_NAMES, MetricsRegistry } from '../src/metrics.js';

// ---------------------------------------------------------------------------
// Rust: crates/core-types/tests/contracts.rs (4 tests)
// ---------------------------------------------------------------------------

describe('core-types contracts (contracts.rs)', () => {
  it('snowflake_roundtrip_string_and_u64', () => {
    // GuildId from JSON string "123456789012345678" (above Number.MAX_SAFE_INTEGER).
    const g = snowflakeFromJson('123456789012345678');
    expect(g).toBe('123456789012345678');
    expect(snowflakeToBigInt(g)).toBe(123456789012345678n);

    // GuildId from JSON number (safe integer).
    const gNum = snowflakeFromJson(123456789012345);
    expect(gNum).toBe(toSnowflake(123456789012345));
    expect(snowflakeToJson(gNum)).toBe('123456789012345');

    // Serialized form is always a JSON string.
    expect(JSON.stringify({ id: snowflakeToJson(g) })).toBe('{"id":"123456789012345678"}');

    const c = toSnowflake(42);
    const u = toSnowflake(99);
    const m = toSnowflake(7);
    expect(c).toBe('42');
    expect(u).toBe('99');
    expect(BigInt(m)).toBe(7n);
    expect(() => snowflakeFromJson('')).toThrow(TypeError);
    expect(() => snowflakeFromJson(-1)).toThrow(TypeError);
    expect(() => snowflakeFromJson(1.5)).toThrow(TypeError);
  });

  it('voice_handshake_deserialize', () => {
    const vsu: VoiceStateUpdate = voiceStateUpdateFromJson({
      guild_id: '111',
      channel_id: null,
      user_id: '222',
      session_id: 'abc',
    });
    expect(vsu.guildId).toBe('111');
    expect(vsu.channelId).toBeNull();
    expect(vsu.userId).toBe('222');
    expect(vsu.sessionId).toBe('abc');

    const srv: VoiceServerUpdate = voiceServerUpdateFromJson({
      guild_id: '111',
      token: 'tok',
      endpoint: 'us-east1.discord.media:443',
    });
    expect(srv.guildId).toBe('111');
    expect(srv.endpoint).toBe('us-east1.discord.media:443');

    // Helpers round-trip back to snake_case wire JSON.
    const madeState = makeVoiceStateUpdate({
      guildId: 111,
      channelId: null,
      userId: 222,
      sessionId: 'abc',
    });
    expect(madeState).toEqual(vsu);
    expect(voiceStateUpdateToJson(madeState)).toEqual({
      guild_id: '111',
      channel_id: null,
      user_id: '222',
      session_id: 'abc',
    });

    const madeServer = makeVoiceServerUpdate({
      guildId: '111',
      token: 'tok',
      endpoint: 'us-east1.discord.media:443',
    });
    expect(madeServer).toEqual(srv);
  });

  it('filter_passthrough_eligibility', () => {
    const filters: FilterState = defaultFilterState();
    expect(isPassthroughEligible(filters)).toBe(true);
    expect(filters.equalizer).toHaveLength(EQ_BAND_COUNT);

    filters.volume = 1.2;
    expect(isPassthroughEligible(filters)).toBe(false);
    resetFilterState(filters);
    expect(isPassthroughEligible(filters)).toBe(true);

    applyBassboost(filters, 0.5);
    expect(isPassthroughEligible(filters)).toBe(false);
    expect(filters.equalizer[0]).toBeCloseTo(0.125, 6);
    resetFilterState(filters);

    applyNightcore(filters, true);
    expect(filters.timescale).toEqual({ speed: 1.25, pitch: 1.25, rate: 1 });
    expect(isPassthroughEligible(filters)).toBe(false);
    applyNightcore(filters, false);
    expect(isPassthroughEligible(filters)).toBe(true);

    filters.rotationHz = 0.2;
    expect(isPassthroughEligible(filters)).toBe(false);
  });

  it('opus_and_pcm_frame_defaults', () => {
    const silence = opusFrameSilence(20);
    expect(silence.isSilence).toBe(true);
    expect(silence.durationMs).toBe(20);
    expect(Array.from(silence.data)).toEqual(Array.from(OPUS_SILENCE_BYTES));
    expect(Array.from(OPUS_SILENCE_BYTES)).toEqual([0xf8, 0xff, 0xfe]);

    const normal = opusFrameNew(new Uint8Array([1, 2, 3]));
    expect(normal.isSilence).toBe(false);
    expect(normal.durationMs).toBe(FRAME_DURATION_MS);

    const pcm = PcmFrame.silence(SAMPLE_RATE_HZ, CHANNELS, FRAME_DURATION_MS);
    expect(pcm.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
    expect(pcm.samples.length).toBe(SAMPLES_PER_CHANNEL * 2);
    expect(pcm.sampleRate).toBe(SAMPLE_RATE_HZ);
    expect(pcm.channels).toBe(CHANNELS);
  });
});

// ---------------------------------------------------------------------------
// Supporting contracts: errors, track sources, events, cache, metrics
// ---------------------------------------------------------------------------

describe('engine errors, track, and event contracts', () => {
  it('formats EngineError messages identically to Rustlink Display impls', () => {
    const e = EngineError.voiceConnection('boom');
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(EngineError);
    expect(e.kind).toBe('VoiceConnection');
    expect(e.message).toBe('voice connection error: boom');

    expect(EngineError.crypto('x').message).toBe('voice crypto error: x');
    expect(EngineError.pacer('x').message).toBe('audio pacer error: x');
    expect(EngineError.http('x').message).toBe('http transport error: x');
    expect(EngineError.timeout('x').message).toBe('operation timed out: x');
    expect(EngineError.channelClosed().kind).toBe('ChannelClosed');
    const rest = EngineError.discordRest(403, 'Forbidden');
    expect(rest.status).toBe(403);
    expect(rest.message).toBe('discord REST error (status 403): Forbidden');

    expect(asEngineError('plain')).toBeInstanceOf(EngineError);
    expect(errorMessage(new Error('hello'))).toBe('hello');
    expect(errorMessage('world')).toBe('world');
  });

  it('maps TrackSource labels and wire JSON representation', () => {
    expect(trackSourceLabel(TrackSource.YouTube)).toBe('YouTube');
    expect(trackSourceLabel(TrackSource.SoundCloud)).toBe('SoundCloud');
    expect(trackSourceLabel(TrackSource.Hls)).toBe('HLS');
    expect(trackSourceLabel(TrackSource.Http)).toBe('HTTP');
    expect(trackSourceLabel(TrackSource.Local)).toBe('Local');
    const spotify = TrackSource.Unknown('Spotify');
    expect(spotify).toEqual({ Unknown: 'Spotify' });
    expect(trackSourceLabel(spotify)).toBe('Spotify');
    expect(trackSourceEquals(spotify, TrackSource.Unknown('Spotify'))).toBe(true);
    expect(trackSourceEquals(spotify, TrackSource.YouTube)).toBe(false);
  });

  it('TrackInfo defaults and LoadResult tagged factories', () => {
    const info = makeTrackInfo({
      identifier: 'dQw4w9WgXcQ',
      title: 'Never Gonna Give You Up',
      author: 'Rick Astley',
      source: TrackSource.YouTube,
    });
    expect(info.durationMs).toBeNull();
    expect(info.isStream).toBe(false);
    expect(info.isSeekable).toBe(true);
    expect(info.uri).toBe('');
    expect(info.artworkUrl).toBeNull();
    expect(info.requester).toBeNull();

    const track = {
      info,
      streamUrl: 'https://example.invalid/audio.webm',
      headers: {},
      isOpusPassthrough: true,
      containerHint: 'webm',
    };
    expect(LoadResult.track(track)).toEqual({ kind: 'Track', track });
    expect(LoadResult.playlist({ name: 'p', selectedTrack: 0, tracks: [info] })).toEqual({
      kind: 'Playlist',
      playlist: { name: 'p', selectedTrack: 0, tracks: [info] },
    });
    expect(LoadResult.search([info])).toEqual({ kind: 'Search', tracks: [info] });
    expect(LoadResult.empty()).toEqual({ kind: 'Empty' });
    expect(LoadResult.error('bad')).toEqual({ kind: 'Error', message: 'bad' });
  });

  it('trackEndReasonMayStartNext allows only finished and loadFailed', () => {
    expect(trackEndReasonMayStartNext('finished')).toBe(true);
    expect(trackEndReasonMayStartNext('loadFailed')).toBe(true);
    expect(trackEndReasonMayStartNext('stopped')).toBe(false);
    expect(trackEndReasonMayStartNext('replaced')).toBe(false);
    expect(trackEndReasonMayStartNext('cleanup')).toBe(false);
  });

  it('defaultPlayerStats has neutral defaults', () => {
    const stats = defaultPlayerStats();
    expect(stats).toEqual({
      mode: 'Passthrough',
      positionMs: 0,
      bufferHealthPct: 0,
      pacerJitterUs: 0,
      packetsSent: 0,
      packetsLost: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Cache & metrics (performance infrastructure)
// ---------------------------------------------------------------------------

describe('LruTtlCache', () => {
  it('caches fresh values, coalesces concurrent loads (singleflight), and refreshes SWR', async () => {
    let now = 1_000;
    const cache = new LruTtlCache<number>({
      maxEntries: 3,
      ttlMs: 100,
      staleWhileRevalidateMs: 200,
      now: () => now,
    });
    let loads = 0;
    const loader = async (): Promise<number> => {
      loads += 1;
      await new Promise((r) => setTimeout(r, 5));
      return loads;
    };

    // Concurrent first loads coalesce.
    const [a, b] = await Promise.all([
      cache.getOrLoad('k', loader),
      cache.getOrLoad('k', loader),
    ]);
    expect(a).toBe(1);
    expect(b).toBe(1);
    expect(loads).toBe(1);

    // Fresh hit does not reload.
    expect(await cache.getOrLoad('k', loader)).toBe(1);
    expect(loads).toBe(1);
    expect(cache.get('k')).toBe(1);

    // Stale window: serves stale immediately and refreshes in background.
    now += 150;
    expect(cache.peek('k')).toEqual({ value: 1, stale: true });
    expect(cache.get('k')).toBeUndefined();
    expect(await cache.getOrLoad('k', loader)).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(loads).toBe(2);
    expect(cache.get('k')).toBe(2);

    // Past stale window: entry is evicted.
    now += 400;
    expect(cache.peek('k')).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(await cache.getOrLoad('k', loader)).toBe(3);
    expect(loads).toBe(3);
  });

  it('evicts least-recently-used entries', () => {
    const cache = new LruTtlCache<string>({ maxEntries: 2, ttlMs: 1000 });
    cache.set('a', '1');
    cache.set('b', '2');
    expect(cache.get('a')).toBe('1'); // refresh recency of a
    cache.set('c', '3'); // evicts b
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1');
    expect(cache.get('c')).toBe('3');
    expect(cache.size).toBe(2);
    cache.delete('a');
    expect(cache.get('a')).toBeUndefined();
  });
});

describe('MetricsRegistry & Histogram', () => {
  it('computes exact percentiles and cumulative buckets', () => {
    const h = new Histogram('latency_ms', [10, 50, 100]);
    for (let i = 1; i <= 100; i++) h.observe(i);
    const snap = h.snapshot();
    expect(snap.count).toBe(100);
    expect(snap.sum).toBe(5050);
    expect(snap.min).toBe(1);
    expect(snap.max).toBe(100);
    expect(snap.mean).toBeCloseTo(50.5, 6);
    expect(snap.p50).toBe(50);
    expect(snap.p95).toBe(95);
    expect(snap.p99).toBe(99);
    expect(snap.buckets).toEqual([
      { le: 10, count: 10 },
      { le: 50, count: 50 },
      { le: 100, count: 100 },
    ]);
    expect(h.percentile(0)).toBe(1);
    expect(h.percentile(1)).toBe(100);
  });

  it('registers all mandatory NodeLink metric histograms and formats summary lines', () => {
    const reg = new MetricsRegistry();
    for (const name of Object.values(METRIC_NAMES)) reg.histogram(name);
    const stop = reg.startTimer(METRIC_NAMES.resolveMs);
    const elapsed = stop();
    expect(elapsed).toBeGreaterThanOrEqual(0);
    reg.increment('tracks_played', 2);
    reg.gauge('players_active', 1);

    const snap = reg.snapshot();
    expect(Object.keys(snap.histograms).sort()).toEqual(
      ['demux_first_frame_ms', 'resolve_ms', 'ttfa_ms', 'url_extract_ms', 'voice_ready_ms'].sort(),
    );
    expect(snap.histograms['resolve_ms']?.count).toBe(1);
    expect(snap.counters['tracks_played']).toBe(2);
    expect(snap.gauges['players_active']).toBe(1);
    expect(reg.formatHistogramLine('resolve_ms')).toMatch(/^resolve_ms: count=1 p50=.*ms p95=.*ms p99=.*ms max=.*ms$/);
  });
});
