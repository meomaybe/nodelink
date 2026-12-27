import { performance } from 'node:perf_hooks';
import type { RingProducer } from '../audio-pacer/index.js';
import { FRAME_DURATION_MS, type OpusFrame } from '../core-types/audio.js';
import { EngineError, errorMessage } from '../core-types/error.js';
import {
  cloneFilterState,
  defaultFilterState,
  type FilterState,
} from '../core-types/filters.js';
import {
  toSnowflake,
  type Snowflake,
  type SnowflakeInput,
} from '../core-types/id.js';
import type { PipelineMode, PlayerStats } from '../core-types/stats.js';
import {
  LoadResult,
  type ResolvedTrack,
  type TrackInfo,
} from '../core-types/track.js';
import {
  voiceServerUpdateFromJson,
  voiceStateUpdateFromJson,
  type VoiceServerUpdate,
  type VoiceServerUpdateInput,
  type VoiceStateUpdate,
  type VoiceStateUpdateInput,
} from '../core-types/voice.js';
import { isHlsResolvedTrack } from '../media-core/hls-stream.js';
import {
  spawnTrackPipelineReusable,
  type OpusFrameSink,
  type PipelineTelemetry,
} from '../media-core/pipeline.js';
import {
  isHttpMediaUrl,
  registerHttpPagePrefetch,
} from '../media-core/prefetch.js';
import {
  spawnTrackPipelineWorker,
  warmPipelineWorkerPool,
} from '../media-core/worker-pipeline.js';
import { METRIC_NAMES, MetricsRegistry } from '../metrics.js';
import { CompositeSourceEngine } from '../source-engine/manager.js';
import { VoiceLinkClient } from '../voice-link/connection.js';
import { VoiceConfig, type VoiceTelemetry } from '../voice-link/types.js';
import {
  encodeTrack,
  decodeTrack,
  type DecodedTrack,
} from './codec.js';
import {
  filterStateFromLavalinkJson,
  rustlinkEventToLavalinkV4Json,
  trackToLavalinkJson,
  type RustlinkEvent,
  type TrackEndReason,
} from './events.js';

/** Runtime configuration for `NodeLinkEngine` / `ManagedPlayer`. */
export interface NodeLinkConfig {
  trackStuckThresholdMs: number;
  playerUpdateIntervalMs: number;
  statsIntervalMs: number;
}

export function defaultNodeLinkConfig(): NodeLinkConfig {
  return {
    trackStuckThresholdMs: 10_000,
    playerUpdateIntervalMs: 5_000,
    statsIntervalMs: 60_000,
  };
}

/** Alias retained for Rustlink API parity. */
export type RustlinkConfig = NodeLinkConfig;

export type VoiceDefaults = Partial<
  Pick<
    VoiceConfig,
    | 'ringCapacity'
    | 'discoveryTimeoutMs'
    | 'connectTimeoutMs'
    | 'reconnectDelayMs'
    | 'daveSessionFactory'
  >
>;

export interface NodeLinkEngineOptions {
  config?: Partial<NodeLinkConfig>;
  sourceEngine?: CompositeSourceEngine;
  botUserId?: SnowflakeInput | null;
  voice?: VoiceDefaults;
  /**
   * Run media I/O, demuxing, Symphonia decoding, DSP and Opus encoding inside a dedicated
   * `worker_threads` worker instead of the main event loop. Defaults to `false` for the
   * in-process library engine and is enabled by default for servers created through
   * `startNodeLinkServer` / the CLI (override with `engineOptions.pipelineWorker: false`).
   */
  pipelineWorker?: boolean;
}

// ---------------------------------------------------------------------------
// In-process broadcast event bus (capacity 512, lagging subscribers drop oldest)
// ---------------------------------------------------------------------------

const EVENT_BUS_CAPACITY = 512;

/**
 * Envelope carrying an engine event plus the Discord bot user that should receive it.
 * `targetUserId === null` is a node-wide broadcast (e.g. `Stats`).
 */
export interface EngineEventEnvelope {
  targetUserId: Snowflake | null;
  event: RustlinkEvent;
}

/** Async event subscription matching Rustlink's `broadcast::Receiver<RustlinkEvent>`. */
export class EngineEventSubscription implements AsyncIterable<RustlinkEvent> {
  private readonly queue: RustlinkEvent[] = [];
  private readonly waiters: Array<(value: RustlinkEvent | null) => void> = [];
  private closed = false;

  constructor(
    private readonly capacity = EVENT_BUS_CAPACITY,
    private readonly onClose?: () => void,
  ) {}

  /** @internal */
  _push(event: RustlinkEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(event);
      return;
    }
    if (this.queue.length >= this.capacity) this.queue.shift();
    this.queue.push(event);
  }

  /** Stops receiving events and releases any pending `next()` waiter. */
  unsubscribe(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.onClose?.();
    while (this.waiters.length > 0) this.waiters.shift()!(null);
  }

  /** Returns the next event, or `null` once unsubscribed. */
  next(): Promise<RustlinkEvent | null> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /** Non-blocking drain of currently buffered events. */
  drain(): RustlinkEvent[] {
    return this.queue.splice(0, this.queue.length);
  }

  [Symbol.asyncIterator](): AsyncIterator<RustlinkEvent> {
    return {
      next: async (): Promise<IteratorResult<RustlinkEvent>> => {
        const value = await this.next();
        if (value === null) return { value: undefined as unknown as RustlinkEvent, done: true };
        return { value, done: false };
      },
      return: async (): Promise<IteratorResult<RustlinkEvent>> => {
        this.unsubscribe();
        return { value: undefined as unknown as RustlinkEvent, done: true };
      },
    };
  }
}

/** Broadcast event hub backed by bounded per-subscriber queues. */
export class EngineEventBus {
  private readonly listeners = new Set<(envelope: EngineEventEnvelope) => void>();
  private readonly subscriptions = new Set<EngineEventSubscription>();

  /** Subscribes via callback to all events (unwrapped); returns an unsubscribe function. */
  on(listener: (event: RustlinkEvent) => void): () => void {
    return this.onEnvelope((envelope) => listener(envelope.event));
  }

  /** Subscribes via callback to raw event envelopes tagged with their target bot user. */
  onEnvelope(listener: (envelope: EngineEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Subscribes via async queue (capacity 512 events). */
  subscribe(capacity = EVENT_BUS_CAPACITY): EngineEventSubscription {
    const sub = new EngineEventSubscription(capacity, () => {
      this.subscriptions.delete(sub);
    });
    this.subscriptions.add(sub);
    return sub;
  }

  emit(event: RustlinkEvent, targetUserId: Snowflake | null = null): void {
    const envelope: EngineEventEnvelope = { targetUserId, event };
    for (const listener of [...this.listeners]) {
      try {
        listener(envelope);
      } catch {
        // listener failures must not break the engine
      }
    }
    for (const sub of this.subscriptions) sub._push(event);
  }

  clear(): void {
    this.listeners.clear();
    for (const sub of this.subscriptions) sub.unsubscribe();
    this.subscriptions.clear();
  }
}

// ---------------------------------------------------------------------------
// NodeLinkEngine
// ---------------------------------------------------------------------------

/** Top-level standalone Lavalink-equivalent audio engine. */
export class NodeLinkEngine {
  readonly sources: CompositeSourceEngine;
  readonly config: NodeLinkConfig;
  readonly metrics = new MetricsRegistry();
  readonly voiceDefaults: VoiceDefaults;
  /** Whether players spawned by this engine run their media pipeline in a worker thread. */
  readonly pipelineWorker: boolean;
  /**
   * Players are scoped per Discord bot user AND guild (`"<ownerUserId>:<guildId>"`).
   * Multiple bot clients (separate WebSocket sessions, each with its own `User-Id`)
   * can share a guild without overwriting each other's player or voice connection.
   */
  private readonly players = new Map<string, ManagedPlayer>();
  private readonly eventBus = new EngineEventBus();
  private botUserId: Snowflake | null = null;
  private readonly sessionUsers = new Map<string, Snowflake>();
  private readonly startTime = performance.now();
  private monitorHandle: { stop(): void } | null = null;
  private closed = false;

  constructor(options: NodeLinkEngineOptions = {}) {
    this.config = { ...defaultNodeLinkConfig(), ...options.config };
    this.sources = options.sourceEngine ?? CompositeSourceEngine.new();
    this.voiceDefaults = options.voice ? { ...options.voice } : {};
    this.pipelineWorker = options.pipelineWorker === true;
    if (this.pipelineWorker) warmPipelineWorkerPool();
    if (options.botUserId !== undefined && options.botUserId !== null) {
      this.botUserId = toSnowflake(options.botUserId);
    }
    // Register mandatory histograms so metrics snapshots always include the TTFA contract.
    for (const name of Object.values(METRIC_NAMES)) this.metrics.histogram(name);
  }

  /** Creates a new engine with default configuration. */
  static new(): NodeLinkEngine {
    return new NodeLinkEngine();
  }

  /** Creates a new engine with the specified configuration. */
  static withConfig(config: Partial<NodeLinkConfig>, options: Omit<NodeLinkEngineOptions, 'config'> = {}): NodeLinkEngine {
    return new NodeLinkEngine({ ...options, config });
  }

  /** Pre-warms YouTube BotGuard PO-Token minter, local cipher/STS, visitorData, and OAuth. */
  async warmup(): Promise<void> {
    try {
      await this.sources.warmup();
    } catch {
      // warmup failures are non-fatal; requests will retry lazily
    }
  }

  /** Sets the Discord bot user ID used for Voice Gateway IDENTIFY. */
  setBotUserId(userId: SnowflakeInput | null): void {
    this.botUserId = userId === null ? null : toSnowflake(userId);
  }

  /** Registers a WebSocket session id → Discord bot user id association. */
  registerSession(sessionId: string, userId: SnowflakeInput): void {
    this.sessionUsers.set(sessionId, toSnowflake(userId));
  }

  /** Removes a WebSocket session id association when its connection closes. */
  unregisterSession(sessionId: string): void {
    this.sessionUsers.delete(sessionId);
  }

  /** Resolves the Discord bot user id for a REST call made under `sessionId`. */
  resolveUserId(sessionId: string): Snowflake | null {
    return this.sessionUsers.get(sessionId) ?? this.botUserId;
  }

  /** Returns the `User-Id` registered for `sessionId`, or `null` if the session is unknown/headerless. */
  sessionUserId(sessionId: string): Snowflake | null {
    return this.sessionUsers.get(sessionId) ?? null;
  }

  /** Returns the underlying `CompositeSourceEngine`. */
  sourceEngine(): CompositeSourceEngine {
    return this.sources;
  }

  /** Subscribes callback-style to real-time engine events. */
  on(listener: (event: RustlinkEvent) => void): () => void {
    return this.eventBus.on(listener);
  }

  /** Subscribes callback-style to raw events tagged with their target bot user. */
  onEnvelope(listener: (envelope: EngineEventEnvelope) => void): () => void {
    return this.eventBus.onEnvelope(listener);
  }

  /** Subscribes queue-style (async iterable) to real-time engine events. */
  subscribe(capacity = EVENT_BUS_CAPACITY): EngineEventSubscription {
    return this.eventBus.subscribe(capacity);
  }

  /** Loads a URL, playlist, local path, or search query via `CompositeSourceEngine`. */
  async loadTracks(identifier: string, requester: SnowflakeInput | null = null): Promise<LoadResult> {
    const stopTimer = this.metrics.startTimer(METRIC_NAMES.resolveMs);
    try {
      const uid = requester === null ? null : toSnowflake(requester);
      return await this.sources.load(identifier, uid);
    } finally {
      stopTimer();
    }
  }

  /** Library-friendly alias for `loadTracks`. */
  async loadTrack(identifier: string, requester: SnowflakeInput | null = null): Promise<LoadResult> {
    return this.loadTracks(identifier, requester);
  }

  /** Encodes a `TrackInfo` into a Lavalink v3 compatible Base64 track string. */
  encodeTrack(info: TrackInfo): string {
    return encodeTrack(info);
  }

  /** Decodes a Base64 Lavalink v2/v3 track string. */
  decodeTrack(encoded: string): DecodedTrack {
    return decodeTrack(encoded);
  }

  /** Serializes a `LoadResult` into an exact Lavalink v4 `/v4/loadtracks` JSON response. */
  loadResultToV4Json(result: LoadResult): Record<string, unknown> {
    switch (result.kind) {
      case 'Track': {
        let enc = '';
        try {
          enc = encodeTrack(result.track.info);
        } catch {
          // fallback empty encoded string mirrors Rust's unwrap_or_default
        }
        return {
          loadType: 'track',
          data: trackToLavalinkJson(enc, result.track.info),
        };
      }
      case 'Playlist': {
        const tracks = result.playlist.tracks.map((t) => {
          let enc = '';
          try {
            enc = encodeTrack(t);
          } catch {
            // ignore
          }
          return trackToLavalinkJson(enc, t);
        });
        return {
          loadType: 'playlist',
          data: {
            info: {
              name: result.playlist.name,
              selectedTrack: result.playlist.selectedTrack ?? -1,
            },
            pluginInfo: {},
            tracks,
          },
        };
      }
      case 'Search': {
        const tracks = result.tracks.map((t) => {
          let enc = '';
          try {
            enc = encodeTrack(t);
          } catch {
            // ignore
          }
          return trackToLavalinkJson(enc, t);
        });
        return { loadType: 'search', data: tracks };
      }
      case 'Empty':
        return { loadType: 'empty', data: {} };
      case 'Error':
        return {
          loadType: 'error',
          data: {
            message: result.message,
            severity: 'common',
            cause: 'rustlink::source_engine',
          },
        };
    }
  }

  /** Normalizes a player owner; omitted/null falls back to the shared `'0'` bucket. */
  private resolveOwner(owner?: SnowflakeInput | null): Snowflake {
    return owner === undefined || owner === null ? '0' : toSnowflake(owner);
  }

  private static playerKey(owner: Snowflake, guildId: Snowflake): string {
    return `${owner}:${guildId}`;
  }

  /**
   * Returns or creates a `ManagedPlayer` for `guildId` owned by the Discord bot user `owner`.
   * `'0'` is the fallback owner for clients that did not send a `User-Id` header.
   */
  getOrCreatePlayer(guildId: SnowflakeInput, owner?: SnowflakeInput | null): ManagedPlayer {
    const gid = toSnowflake(guildId);
    const ownerId = this.resolveOwner(owner);
    const key = NodeLinkEngine.playerKey(ownerId, gid);
    let player = this.players.get(key);
    if (!player) {
      const botUserId = ownerId === '0' ? this.botUserId : ownerId;
      player = new ManagedPlayer(
        gid,
        botUserId,
        this.eventBus,
        this.metrics,
        this.voiceDefaults,
        this.pipelineWorker,
      );
      this.players.set(key, player);
    }
    return player;
  }

  /** Returns an existing `ManagedPlayer` for `guildId` owned by `owner`, if present. */
  getPlayer(guildId: SnowflakeInput, owner?: SnowflakeInput | null): ManagedPlayer | null {
    const key = NodeLinkEngine.playerKey(this.resolveOwner(owner), toSnowflake(guildId));
    return this.players.get(key) ?? null;
  }

  /** Stops and removes a player owned by `owner` (`DELETE /v4/sessions/{id}/players/{guildId}`). */
  async destroyPlayer(guildId: SnowflakeInput, owner?: SnowflakeInput | null): Promise<void> {
    const key = NodeLinkEngine.playerKey(this.resolveOwner(owner), toSnowflake(guildId));
    const player = this.players.get(key);
    if (player) {
      this.players.delete(key);
      await player.destroy();
    }
  }

  /**
   * Lists snapshot JSON objects for active players. `owner === undefined | null` lists every
   * player on the node; otherwise the list is scoped to that bot user.
   */
  allPlayersV4Json(owner?: SnowflakeInput | null): Array<Record<string, unknown>> {
    if (owner === undefined || owner === null) {
      return [...this.players.values()].map((p) => p.toLavalinkV4Json());
    }
    const prefix = `${toSnowflake(owner)}:`;
    const out: Array<Record<string, unknown>> = [];
    for (const [key, player] of this.players) {
      if (key.startsWith(prefix)) out.push(player.toLavalinkV4Json());
    }
    return out;
  }

  /** Returns live stats `{ players, playingPlayers, uptimeMs }`. */
  statsSnapshot(): { players: number; playingPlayers: number; uptimeMs: number } {
    let playingPlayers = 0;
    for (const p of this.players.values()) {
      if (p.isPlaying() && !p.isPaused()) playingPlayers += 1;
    }
    return {
      players: this.players.size,
      playingPlayers,
      uptimeMs: Math.max(0, Math.floor(performance.now() - this.startTime)),
    };
  }

  /**
   * Spawns the background monitor emitting `PlayerUpdate`, `Stats`, and `TrackStuck` events.
   * Mirrors Rustlink's 1 second tick loop.
   */
  spawnMonitor(): { stop(): void } {
    let elapsedUpdateMs = 0;
    let elapsedStatsMs = 0;
    const tick = (): void => {
      if (this.closed) return;
      elapsedUpdateMs += 1000;
      elapsedStatsMs += 1000;

      const doUpdates = elapsedUpdateMs >= this.config.playerUpdateIntervalMs;
      if (doUpdates) elapsedUpdateMs = 0;

      const doStats = elapsedStatsMs >= this.config.statsIntervalMs;
      if (doStats) {
        elapsedStatsMs = 0;
        const s = this.statsSnapshot();
        this.eventBus.emit(
          {
            kind: 'Stats',
            players: s.players,
            playingPlayers: s.playingPlayers,
            uptimeMs: s.uptimeMs,
          },
          null,
        );
      }

      const thresholdMs = this.config.trackStuckThresholdMs;
      const nowUnix = Date.now();
      for (const p of this.players.values()) {
        p.checkStuckAndEmit(thresholdMs);
        if (doUpdates) {
          this.eventBus.emit(
            {
              kind: 'PlayerUpdate',
              guildId: p.guildId,
              timeMs: nowUnix,
              positionMs: p.positionMs(),
              connected: p.isVoiceReady(),
              pingMs: p.isVoiceReady() ? 15 : -1,
            },
            p.targetUserId,
          );
        }
      }
    };
    const timer = setInterval(tick, 1000);
    return {
      stop: () => {
        clearInterval(timer);
      },
    };
  }

  /** Starts the monitor if not already running (idempotent) and returns its stop handle. */
  startMonitor(): { stop(): void } {
    if (this.monitorHandle === null) {
      const handle = this.spawnMonitor();
      const wrapper = {
        stop: () => {
          handle.stop();
          if (this.monitorHandle === wrapper) this.monitorHandle = null;
        },
      };
      this.monitorHandle = wrapper;
    }
    return this.monitorHandle;
  }

  /** Stops the background monitor if running. */
  stopMonitor(): void {
    this.monitorHandle?.stop();
    this.monitorHandle = null;
  }

  /**
   * High-level library helper: plays a resolved track, `TrackInfo`, encoded string, or query in
   * a guild. Returns the `ManagedPlayer` after playback has been started.
   */
  async play(
    guildId: SnowflakeInput,
    track: ResolvedTrack | TrackInfo | string,
    options: {
      positionMs?: number;
      noReplace?: boolean;
      requester?: SnowflakeInput | null;
      voice?: {
        token?: string;
        endpoint?: string | null;
        sessionId?: string;
        channelId?: SnowflakeInput | null;
        userId?: SnowflakeInput;
      };
    } = {},
  ): Promise<ManagedPlayer> {
    const gid = toSnowflake(guildId);
    const player = this.getOrCreatePlayer(gid);
    if (options.voice) {
      const v = options.voice;
      if (v.sessionId !== undefined) {
        const userId = v.userId ?? this.resolveUserId('') ?? '1';
        player.handleVoiceStateUpdate({
          guildId: gid,
          channelId: v.channelId !== null && v.channelId !== undefined ? toSnowflake(v.channelId) : '1',
          userId: toSnowflake(userId),
          sessionId: v.sessionId,
        });
      }
      if (v.token !== undefined) {
        player.handleVoiceServerUpdate({
          guildId: gid,
          token: v.token,
          endpoint: v.endpoint ?? null,
        });
      }
    }
    let resolved: ResolvedTrack;
    if (typeof track === 'string') {
      const stopExtract = this.metrics.startTimer(METRIC_NAMES.urlExtractMs);
      try {
        try {
          const dec = decodeTrack(track);
          resolved = await this.sources.resolveTrack(dec.info);
        } catch {
          const loaded = await this.loadTracks(track, options.requester ?? null);
          if (loaded.kind === 'Track') resolved = loaded.track;
          else if (loaded.kind === 'Search' && loaded.tracks.length > 0) {
            resolved = await this.sources.resolveTrack(loaded.tracks[0]!);
          } else if (loaded.kind === 'Playlist' && loaded.playlist.tracks.length > 0) {
            resolved = await this.sources.resolveTrack(loaded.playlist.tracks[0]!);
          } else {
            throw EngineError.source('track query resolved to no playable track');
          }
        }
      } finally {
        stopExtract();
      }
    } else if ('streamUrl' in track) {
      resolved = track;
    } else {
      const stopExtract = this.metrics.startTimer(METRIC_NAMES.urlExtractMs);
      try {
        resolved = await this.sources.resolveTrack(track);
      } finally {
        stopExtract();
      }
    }
    await player.playResolved(resolved, options.positionMs ?? null, options.noReplace ?? false);
    return player;
  }

  /** High-level library helper: joins/updates voice credentials for a guild player. */
  joinVoice(
    guildId: SnowflakeInput,
    update: VoiceStateUpdateInput | VoiceStateUpdate,
    serverUpdate?: VoiceServerUpdateInput | VoiceServerUpdate,
  ): ManagedPlayer {
    const gid = toSnowflake(guildId);
    const player = this.getOrCreatePlayer(gid);
    const state = 'sessionId' in update && typeof update.sessionId === 'string' && 'channelId' in update
      ? (update as VoiceStateUpdate)
      : voiceStateUpdateFromJson(update);
    if (state.userId !== undefined) this.setBotUserId(state.userId);
    player.handleVoiceStateUpdate({ ...state, guildId: gid });
    if (serverUpdate) {
      const srv = 'guildId' in serverUpdate && 'token' in serverUpdate
        ? (serverUpdate as VoiceServerUpdate)
        : voiceServerUpdateFromJson(serverUpdate);
      player.handleVoiceServerUpdate({ ...srv, guildId: gid });
    }
    return player;
  }

  /** High-level library helper: leaves the voice channel for a guild. */
  leaveVoice(guildId: SnowflakeInput): ManagedPlayer | null {
    const player = this.getPlayer(guildId);
    if (player) player.leaveVoice();
    return player;
  }

  /** High-level library helper: applies DSP filters to a guild player (accepts `FilterState` or Lavalink filter JSON). */
  setFilters(
    guildId: SnowflakeInput,
    filters: FilterState | Record<string, unknown>,
  ): ManagedPlayer {
    const player = this.getOrCreatePlayer(guildId);
    const candidate = filters as Partial<FilterState>;
    if (
      Array.isArray(candidate.equalizer) &&
      candidate.equalizer.every((v) => typeof v === 'number') &&
      candidate.timescale !== undefined &&
      typeof candidate.timescale === 'object' &&
      candidate.timescale !== null &&
      typeof candidate.timescale.speed === 'number'
    ) {
      // Full FilterState: merge onto defaults so partial full-state objects remain valid.
      const base = defaultFilterState();
      player.setFilters({
        ...base,
        ...filters,
        equalizer: [...(candidate.equalizer as number[])].slice(0, 15),
        timescale: { ...base.timescale, ...candidate.timescale },
        karaoke: candidate.karaoke ? { ...candidate.karaoke } : null,
        tremolo: candidate.tremolo ? { ...candidate.tremolo } : null,
        vibrato: candidate.vibrato ? { ...candidate.vibrato } : null,
        lowPass: candidate.lowPass ? { ...candidate.lowPass } : null,
        distortion: candidate.distortion ? { ...candidate.distortion } : null,
        channelMix: candidate.channelMix ? { ...candidate.channelMix } : null,
      } as FilterState);
    } else {
      player.setFilters(filterStateFromLavalinkJson(filters, null));
    }
    return player;
  }

  /** High-level library helper: sets player volume as a percentage (0..1000). */
  setVolume(guildId: SnowflakeInput, volumePct: number): ManagedPlayer {
    const player = this.getOrCreatePlayer(guildId);
    player.setVolume(volumePct);
    return player;
  }

  /** High-level library helper: pauses or resumes playback. */
  setPaused(guildId: SnowflakeInput, paused: boolean): ManagedPlayer {
    const player = this.getOrCreatePlayer(guildId);
    player.setPaused(paused);
    return player;
  }

  /** High-level library helper: seeks the active track to `positionMs`. */
  seek(guildId: SnowflakeInput, positionMs: number): ManagedPlayer {
    const player = this.getOrCreatePlayer(guildId);
    player.seekMs(positionMs);
    return player;
  }

  /** High-level library helper: returns the current player for a guild, if any. */
  getPlayerSnapshot(guildId: SnowflakeInput): Record<string, unknown> | null {
    return this.getPlayer(guildId)?.toLavalinkV4Json() ?? null;
  }

  /** Returns current metric histograms/counters/gauges. */
  metricsSnapshot(): ReturnType<MetricsRegistry['snapshot']> {
    return this.metrics.snapshot();
  }

  /** Stops all players, disconnects voice sessions, and stops background monitoring. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopMonitor();
    const players = [...this.players.values()];
    this.players.clear();
    await Promise.all(players.map((p) => p.destroy().catch(() => undefined)));
    this.eventBus.clear();
  }

  /** Alias for `close` (graceful shutdown). */
  shutdown(): Promise<void> {
    return this.close();
  }
}

/** Alias matching Rustlink's `RustlinkEngine`. */
export { NodeLinkEngine as RustlinkEngine };

// ---------------------------------------------------------------------------
// ManagedPlayer
// ---------------------------------------------------------------------------

/** Per-guild Lavalink-compatible player owning VoiceLink + adaptive media pipeline. */
export class ManagedPlayer {
  readonly guildId: Snowflake;
  /** Discord bot user that owns this player; events are routed only to its session. */
  readonly targetUserId: Snowflake | null;
  private botUserId: Snowflake | null;
  private voice: VoiceLinkClient | null = null;
  private voiceEventSender: { send(event: { kind: 'StateUpdate'; update: VoiceStateUpdate } | { kind: 'ServerUpdate'; update: VoiceServerUpdate }): void } | null = null;
  private lastVoiceState: VoiceStateUpdate | null = null;
  private lastVoiceServer: VoiceServerUpdate | null = null;
  private filterState: FilterState = defaultFilterState();
  private readonly filterListeners = new Set<() => void>();
  private current: { encoded: string; resolved: ResolvedTrack } | null = null;
  private telemetry: PipelineTelemetry | null = null;
  private supervisor: Promise<void> | null = null;
  private pendingFramesGetter: (() => number) | null = null;
  private generationCounter = 0;
  private readonly eventBus: EngineEventBus;
  private readonly metrics: MetricsRegistry;
  private readonly voiceDefaults: VoiceDefaults;
  private readonly pipelineWorker: boolean;
  private stuckLastPosMs = 0;
  private stuckLastProgressAt = performance.now();
  private stuckEmitted = false;

  constructor(
    guildId: Snowflake,
    botUserId: Snowflake | null,
    eventBus: EngineEventBus,
    metrics: MetricsRegistry = new MetricsRegistry(),
    voiceDefaults: VoiceDefaults = {},
    pipelineWorker = false,
  ) {
    this.guildId = guildId;
    this.targetUserId = botUserId;
    this.botUserId = botUserId;
    this.eventBus = eventBus;
    this.metrics = metrics;
    this.voiceDefaults = voiceDefaults;
    this.pipelineWorker = pipelineWorker;
  }

  private emit(event: RustlinkEvent): void {
    this.eventBus.emit(event, this.targetUserId);
  }

  private buildVoiceConfig(guildId: Snowflake, botId: Snowflake): VoiceConfig {
    const cfg = VoiceConfig.create(guildId, botId);
    const d = this.voiceDefaults;
    if (d.ringCapacity !== undefined) cfg.ringCapacity = d.ringCapacity;
    if (d.discoveryTimeoutMs !== undefined) cfg.discoveryTimeoutMs = d.discoveryTimeoutMs;
    if (d.connectTimeoutMs !== undefined) cfg.connectTimeoutMs = d.connectTimeoutMs;
    if (d.reconnectDelayMs !== undefined) cfg.reconnectDelayMs = d.reconnectDelayMs;
    if (d.daveSessionFactory !== undefined) cfg.daveSessionFactory = d.daveSessionFactory;
    return cfg;
  }

  setBotUserId(botId: SnowflakeInput): void {
    this.botUserId = toSnowflake(botId);
  }

  ensureVoiceClient(botId: SnowflakeInput): VoiceLinkClient {
    const uid = toSnowflake(botId);
    this.botUserId = uid;
    if (this.voice === null) {
      const client = VoiceLinkClient.withConfig(this.buildVoiceConfig(this.guildId, uid));
      this.voiceEventSender = client.eventSender();
      this.voice = client;
    }
    return this.voice;
  }

  handleVoiceStateUpdate(state: VoiceStateUpdate): void {
    if (this.botUserId === null) {
      this.botUserId = state.userId;
    }
    if (state.channelId === null) {
      this.lastVoiceState = null;
      if (this.voiceEventSender) {
        try {
          this.voiceEventSender.send({ kind: 'StateUpdate', update: state });
        } catch {
          // channel closed
        }
      }
      return;
    }
    this.lastVoiceState = { ...state };
    this.ensureVoiceClient(state.userId);
    if (this.voiceEventSender) {
      try {
        this.voiceEventSender.send({ kind: 'StateUpdate', update: state });
      } catch {
        // ignore
      }
    }
  }

  handleVoiceServerUpdate(server: VoiceServerUpdate): void {
    this.lastVoiceServer = { ...server };
    if (this.botUserId !== null) {
      this.ensureVoiceClient(this.botUserId);
    }
    if (this.voiceEventSender) {
      try {
        this.voiceEventSender.send({ kind: 'ServerUpdate', update: server });
      } catch {
        // ignore
      }
    }
  }

  /** Leaves the voice channel, forwarding a `channel_id: null` voice state update. */
  leaveVoice(): void {
    const uid = this.lastVoiceState?.userId ?? this.botUserId;
    if (uid === null) return;
    const state: VoiceStateUpdate = {
      guildId: this.guildId,
      channelId: null,
      userId: uid,
      sessionId: this.lastVoiceState?.sessionId ?? '',
    };
    this.handleVoiceStateUpdate(state);
  }

  isVoiceReady(): boolean {
    return this.voice !== null && this.voice.state() === 'Ready';
  }

  /** Returns voice gateway/pacer telemetry for this guild's player, when a voice client exists. */
  voiceTelemetry(): VoiceTelemetry | null {
    return this.voice?.telemetry() ?? null;
  }

  isPlaying(): boolean {
    // `telemetry.isFinished()` turns true as soon as the pipeline reaches EOF, while the pacer
    // may still be playing several seconds of buffered audio. `current` is cleared only when
    // the terminal event is emitted, so keep reporting playing throughout that tail drain.
    return this.current !== null && this.telemetry !== null && !this.telemetry.isStopped();
  }

  isPaused(): boolean {
    return this.telemetry?.isPaused() ?? false;
  }

  /**
   * Audible playback position: produced position minus frames still queued in the pacer ring
   * (and worker-bridge pending buffer), clamped at zero. Falls back to the produced position
   * when the voice client does not expose real pacer telemetry.
   */
  positionMs(): number {
    const produced = this.telemetry?.positionMs() ?? 0;
    if (produced <= 0) return 0;
    const vt = this.voice?.telemetry() as
      | (Partial<VoiceTelemetry> & { playerStats?: unknown })
      | null
      | undefined;
    if (
      vt === null ||
      vt === undefined ||
      typeof vt.bufferedFrames !== 'number' ||
      typeof vt.ringCapacity !== 'number' ||
      vt.ringCapacity <= 0
    ) {
      return produced;
    }
    const buffered = Math.max(0, vt.bufferedFrames);
    const pending = Math.max(0, this.pendingFramesGetter?.() ?? 0);
    return Math.max(0, produced - (buffered + pending) * FRAME_DURATION_MS);
  }

  setPaused(paused: boolean): boolean {
    if (this.telemetry) this.telemetry.setPaused(paused);
    if (this.voice) this.voice.setPaused(paused);
    if (!paused) {
      this.stuckLastProgressAt = performance.now();
    }
    return paused;
  }

  setVolume(volumePct: number): void {
    const next = cloneFilterState(this.filterState);
    const clamped = Math.min(1000, Math.max(0, Math.trunc(volumePct)));
    next.volume = clamped / 100;
    this.setFilters(next);
  }

  setFilters(filters: FilterState): void {
    this.filterState = cloneFilterState(filters);
    for (const listener of this.filterListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }

  filtersState(): FilterState {
    return cloneFilterState(this.filterState);
  }

  /** Alias matching Rustlink's `filters()` accessor. */
  filters(): FilterState {
    return this.filterState;
  }

  seekMs(targetMs: number): void {
    if (
      this.current === null ||
      this.telemetry === null ||
      this.telemetry.isFinished() ||
      this.telemetry.isStopped()
    ) {
      throw EngineError.invalidState('no active track to seek');
    }
    const target = Math.max(0, Math.trunc(targetMs));
    this.telemetry.seekToMs(target);
    this.voice?.flush();
    this.stuckLastPosMs = target;
    this.stuckLastProgressAt = performance.now();
    this.stuckEmitted = false;
  }

  stats(): PlayerStats {
    const pacer = this.voice?.telemetry().playerStats;
    return {
      mode: this.telemetry?.mode() ?? 'Passthrough',
      positionMs: this.positionMs(),
      bufferHealthPct: pacer?.bufferHealthPct ?? 0,
      pacerJitterUs: pacer?.pacerJitterUs ?? 0,
      packetsSent: pacer?.packetsSent ?? 0,
      packetsLost: pacer?.packetsLost ?? 0,
    };
  }

  /** Starts playing a resolved track, stopping any previous track cleanly and emitting events. */
  async playResolved(
    resolved: ResolvedTrack,
    initialPositionMs: number | null = null,
    noReplace = false,
  ): Promise<void> {
    if (noReplace && this.isPlaying()) return;

    await this.stopWithReason('replaced');

    const voice = this.voice;
    if (voice === null) {
      throw EngineError.invalidState('voice session not initialized for guild');
    }
    // Speculative prebuffer of the first HTTP page while we wait for voice readiness (and, for
    // the worker backend, while a worker is acquired). Consumed by the pipeline on open; any
    // failure falls back to the normal live request path.
    if (
      resolved.sabr == null &&
      resolved.info.source !== 'Local' &&
      !isHlsResolvedTrack(resolved) &&
      isHttpMediaUrl(resolved.streamUrl)
    ) {
      registerHttpPagePrefetch(resolved.streamUrl, resolved.headers);
    }
    if (voice.state() !== 'Ready') {
      const voiceWaitStart = performance.now();
      try {
        await voice.waitReady(10_000);
      } finally {
        this.metrics.histogram(METRIC_NAMES.voiceReadyMs).observe(performance.now() - voiceWaitStart);
      }
    }

    const producer = voice.takeAudioProducer();
    if (producer === null) {
      throw EngineError.invalidState('audio pacer producer unavailable');
    }

    voice.setPaused(false);
    voice.flush();

    this.generationCounter = (this.generationCounter + 1) >>> 0;
    const generation = this.generationCounter;
    let encoded = '';
    try {
      encoded = encodeTrack(resolved.info);
    } catch {
      // ignore encode failure
    }

    const pipelineStart = performance.now();
    let firstFrameRecorded = false;
    const rawSink: OpusFrameSink = {
      tryPush(frame: OpusFrame): boolean {
        if (producer.slots() <= 0) return false;
        producer.push(frame);
        return true;
      },
    };
    const sink: OpusFrameSink = {
      tryPush: (frame: OpusFrame): boolean => {
        const ok = rawSink.tryPush(frame);
        if (ok && !firstFrameRecorded) {
          firstFrameRecorded = true;
          this.metrics
            .histogram(METRIC_NAMES.demuxFirstFrameMs)
            .observe(performance.now() - pipelineStart);
          this.metrics.histogram(METRIC_NAMES.ttfaMs).observe(performance.now() - pipelineStart);
        }
        return ok;
      },
    };
    const filterWatch = (): FilterState => cloneFilterState(this.filterState);
    const reusable = this.pipelineWorker
      ? spawnTrackPipelineWorker(resolved, sink, filterWatch)
      : spawnTrackPipelineReusable(resolved, sink, filterWatch);
    const telemetry = reusable.telemetry;
    if (initialPositionMs !== null && initialPositionMs > 0) {
      telemetry.seekToMs(initialPositionMs);
    }
    const pendingFramesGetter = reusable.pendingFrames
      ? () => reusable.pendingFrames!()
      : null;

    const eventBus = this.eventBus;
    const targetUserId = this.targetUserId;
    const guildId = this.guildId;
    const infoForEvt = { ...resolved.info };
    const encForEvt = encoded;
    const telForSup = telemetry;

    const supervisor = (async (): Promise<void> => {
      let err: unknown = null;
      try {
        await reusable.wait();
      } catch (e) {
        err = e;
      }
      if (telForSup.isStopped()) {
        // Replaced/stopped: return the producer handle to the active pacer (no-op when replaced).
        voice.replaceAudioProducer(producer);
        return;
      }
      if (err === null) {
        // Natural EOF: the pipeline has produced the last frame, but the pacer ring can still
        // hold up to ~5s of audio. Wait for the tail to become audible before emitting
        // TrackEnd, otherwise the next PATCH/flush cuts the end of the track.
        // Gated on real pacer telemetry so voice fakes without pacer counters keep legacy timing.
        const vt = voice.telemetry() as Partial<VoiceTelemetry> | null | undefined;
        const hasPacerTelemetry =
          vt !== null &&
          vt !== undefined &&
          typeof vt.bufferedFrames === 'number' &&
          typeof vt.ringCapacity === 'number' &&
          vt.ringCapacity > 0;
        if (hasPacerTelemetry) {
          const ringCapacity = vt.ringCapacity as number;
          while (!telForSup.isStopped() && producer.slots() < ringCapacity) {
            const nowVt = voice.telemetry() as Partial<VoiceTelemetry> | null | undefined;
            const buffered =
              typeof nowVt?.bufferedFrames === 'number' ? nowVt.bufferedFrames : 0;
            // Also bail out if the pacer was replaced/flushed underneath the old ring.
            if (buffered <= 0) break;
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 20);
              t.unref?.();
            });
          }
        }
        if (telForSup.isStopped()) {
          voice.replaceAudioProducer(producer);
          return;
        }
      }
      // Return the producer handle to the active pacer (a no-op when the pacer was replaced).
      voice.replaceAudioProducer(producer);
      if (this.telemetry === telForSup) {
        // Clear active state BEFORE emitting terminal events so a re-entrant handler (e.g.
        // autoplay calling playResolved from TrackEnd) cannot trigger a duplicate `replaced`.
        this.current = null;
        this.supervisor = null;
        this.pendingFramesGetter = null;
      }
      if (err === null) {
        eventBus.emit(
          {
            kind: 'TrackEnd',
            guildId,
            encoded: encForEvt,
            track: infoForEvt,
            reason: 'finished',
          },
          targetUserId,
        );
      } else {
        eventBus.emit(
          {
            kind: 'TrackException',
            guildId,
            encoded: encForEvt,
            track: infoForEvt,
            exception: {
              message: errorMessage(err),
              severity: 'suspicious',
              cause: 'rustlink::media_core',
            },
          },
          targetUserId,
        );
        eventBus.emit(
          {
            kind: 'TrackEnd',
            guildId,
            encoded: encForEvt,
            track: infoForEvt,
            reason: 'loadFailed',
          },
          targetUserId,
        );
      }
      void generation;
    })();
    // Prevent unhandled rejection warnings; supervisor captures all errors internally.
    void supervisor.catch(() => undefined);

    this.emit({
      kind: 'TrackStart',
      guildId: this.guildId,
      encoded: encoded,
      track: { ...resolved.info },
    });

    this.current = { encoded, resolved };
    this.telemetry = telemetry;
    this.supervisor = supervisor;
    this.pendingFramesGetter = pendingFramesGetter;
    this.stuckLastPosMs = initialPositionMs ?? 0;
    this.stuckLastProgressAt = performance.now();
    this.stuckEmitted = false;
  }

  async stop(): Promise<void> {
    await this.stopWithReason('stopped');
  }

  private async stopWithReason(reason: TrackEndReason): Promise<void> {
    if (this.telemetry !== null) {
      this.telemetry.stop();
      this.telemetry = null;
    }
    this.pendingFramesGetter = null;
    if (this.supervisor !== null) {
      const sup = this.supervisor;
      this.supervisor = null;
      await Promise.race([
        sup.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2000);
          t.unref?.();
        }),
      ]);
    }
    if (this.voice !== null) {
      this.voice.setPaused(false);
      this.voice.flush();
    }
    if (this.current !== null) {
      const prev = this.current;
      this.current = null;
      this.emit({
        kind: 'TrackEnd',
        guildId: this.guildId,
        encoded: prev.encoded,
        track: prev.resolved.info,
        reason,
      });
    }
  }

  async destroy(): Promise<void> {
    await this.stopWithReason('cleanup');
    if (this.voice !== null) {
      this.voice.disconnect();
      this.voice = null;
    }
    this.voiceEventSender = null;
  }

  checkStuckAndEmit(thresholdMs: number): void {
    if (!this.isPlaying() || this.isPaused()) {
      this.stuckLastProgressAt = performance.now();
      return;
    }
    const pos = this.positionMs();
    if (pos !== this.stuckLastPosMs) {
      this.stuckLastPosMs = pos;
      this.stuckLastProgressAt = performance.now();
      this.stuckEmitted = false;
      return;
    }
    if (!this.stuckEmitted && performance.now() - this.stuckLastProgressAt >= thresholdMs) {
      this.stuckEmitted = true;
      if (this.current !== null) {
        this.emit({
          kind: 'TrackStuck',
          guildId: this.guildId,
          encoded: this.current.encoded,
          track: this.current.resolved.info,
          thresholdMs,
        });
      }
    }
  }

  /** Exposes the current telemetry object (for diagnostics and tests). */
  pipelineTelemetry(): PipelineTelemetry | null {
    return this.telemetry;
  }

  /** Returns the current pipeline mode if a track is active. */
  pipelineMode(): PipelineMode {
    return this.telemetry?.mode() ?? 'Passthrough';
  }

  toLavalinkV4Json(): Record<string, unknown> {
    const track =
      this.current !== null
        ? trackToLavalinkJson(this.current.encoded, this.current.resolved.info)
        : null;
    const timeMs = Date.now();
    const voiceJson =
      this.lastVoiceServer !== null && this.lastVoiceState !== null
        ? {
            token: this.lastVoiceServer.token,
            endpoint: this.lastVoiceServer.endpoint,
            sessionId: this.lastVoiceState.sessionId,
          }
        : { token: '', endpoint: '', sessionId: '' };
    const ready = this.isVoiceReady();
    const filters = this.filterState;
    return {
      guildId: this.guildId,
      track,
      volume: Math.max(0, Math.min(65535, Math.round(filters.volume * 100))),
      paused: this.isPaused(),
      state: {
        time: timeMs,
        position: this.positionMs(),
        connected: ready,
        ping: ready ? 15 : -1,
      },
      voice: voiceJson,
      filters: {
        volume: filters.volume,
        rotation: { rotationHz: filters.rotationHz },
        timescale: {
          speed: filters.timescale.speed,
          pitch: filters.timescale.pitch,
          rate: filters.timescale.rate,
        },
      },
    };
  }
}

export { rustlinkEventToLavalinkV4Json };
