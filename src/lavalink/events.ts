import { availableParallelism } from 'node:os';
import {
  ChannelMixConfig,
  DistortionConfig,
  EQ_BAND_COUNT,
  FilterState,
  KaraokeConfig,
  LowPassConfig,
  TimescaleConfig,
  TremoloConfig,
  VibratoConfig,
  defaultChannelMixConfig,
  defaultDistortionConfig,
  defaultFilterState,
  defaultKaraokeConfig,
  defaultLowPassConfig,
  defaultTimescaleConfig,
  defaultTremoloConfig,
  defaultVibratoConfig,
} from '../core-types/filters.js';
import type { Snowflake } from '../core-types/id.js';
import type { TrackInfo } from '../core-types/track.js';
import { sourceToLavalinkName } from './codec.js';

/** Lavalink v4 `TrackEndReason`. */
export type TrackEndReason = 'finished' | 'loadFailed' | 'stopped' | 'replaced' | 'cleanup';

/** Returns true when a track end reason permits auto-advancing to the next track. */
export function trackEndReasonMayStartNext(reason: TrackEndReason): boolean {
  return reason === 'finished' || reason === 'loadFailed';
}

/** Lavalink v4 exception payload for `TrackExceptionEvent`. */
export interface EngineException {
  message: string;
  severity: string;
  cause: string;
}

/** Real-time engine events matching Lavalink v4 WebSocket dispatch schema. */
export type RustlinkEvent =
  | {
      kind: 'PlayerUpdate';
      guildId: Snowflake;
      timeMs: number;
      positionMs: number;
      connected: boolean;
      pingMs: number;
    }
  | {
      kind: 'Stats';
      players: number;
      playingPlayers: number;
      uptimeMs: number;
    }
  | {
      kind: 'TrackStart';
      guildId: Snowflake;
      encoded: string;
      track: TrackInfo;
    }
  | {
      kind: 'TrackEnd';
      guildId: Snowflake;
      encoded: string;
      track: TrackInfo;
      reason: TrackEndReason;
    }
  | {
      kind: 'TrackException';
      guildId: Snowflake;
      encoded: string;
      track: TrackInfo;
      exception: EngineException;
    }
  | {
      kind: 'TrackStuck';
      guildId: Snowflake;
      encoded: string;
      track: TrackInfo;
      thresholdMs: number;
    }
  | {
      kind: 'WebSocketClosed';
      guildId: Snowflake;
      code: number;
      reason: string;
      byRemote: boolean;
    };

/** Serializes an engine event into its exact Lavalink v4 WebSocket JSON frame. */
export function rustlinkEventToLavalinkV4Json(event: RustlinkEvent): Record<string, unknown> {
  switch (event.kind) {
    case 'PlayerUpdate':
      return {
        op: 'playerUpdate',
        guildId: event.guildId,
        state: {
          time: event.timeMs,
          position: event.positionMs,
          connected: event.connected,
          ping: event.pingMs,
        },
      };
    case 'Stats':
      return {
        op: 'stats',
        players: event.players,
        playingPlayers: event.playingPlayers,
        uptime: event.uptimeMs,
        memory: {
          free: 0,
          used: 0,
          allocated: 0,
          reservable: 0,
        },
        cpu: {
          cores: availableParallelism(),
          systemLoad: 0.0,
          lavalinkLoad: 0.0,
        },
        frameStats: null,
      };
    case 'TrackStart':
      return {
        op: 'event',
        type: 'TrackStartEvent',
        guildId: event.guildId,
        track: trackToLavalinkJson(event.encoded, event.track),
      };
    case 'TrackEnd':
      return {
        op: 'event',
        type: 'TrackEndEvent',
        guildId: event.guildId,
        track: trackToLavalinkJson(event.encoded, event.track),
        reason: event.reason,
      };
    case 'TrackException':
      return {
        op: 'event',
        type: 'TrackExceptionEvent',
        guildId: event.guildId,
        track: trackToLavalinkJson(event.encoded, event.track),
        exception: event.exception,
      };
    case 'TrackStuck':
      return {
        op: 'event',
        type: 'TrackStuckEvent',
        guildId: event.guildId,
        track: trackToLavalinkJson(event.encoded, event.track),
        thresholdMs: event.thresholdMs,
      };
    case 'WebSocketClosed':
      return {
        op: 'event',
        type: 'WebSocketClosedEvent',
        guildId: event.guildId,
        code: event.code,
        reason: event.reason,
        byRemote: event.byRemote,
      };
  }
}

/** Converts a `TrackInfo` + encoded Base64 string into a Lavalink v4 `Track` JSON object. */
export function trackToLavalinkJson(encoded: string, info: TrackInfo): Record<string, unknown> {
  return {
    encoded,
    info: {
      identifier: info.identifier,
      isSeekable: info.isSeekable,
      author: info.author,
      length: info.durationMs ?? 0,
      isStream: info.isStream,
      position: 0,
      title: info.title,
      uri: info.uri,
      artworkUrl: info.artworkUrl,
      isrc: null,
      sourceName: sourceToLavalinkName(info.source),
    },
    pluginInfo: {},
    userData: {},
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** serde_json `Value::as_f64` semantics (numbers, including integers). */
function asF64(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** serde_json `Value::as_u64` semantics (non-negative integers only). */
function asU64(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

/** Parses a Lavalink v4 `filters` JSON payload into `FilterState`. */
export function filterStateFromLavalinkJson(
  val: unknown,
  volumeOverride?: number | null,
): FilterState {
  const state = defaultFilterState();
  if (!isRecord(val)) return state;

  const volume = asF64(val['volume']);
  if (volume !== null) {
    state.volume = Math.min(5, Math.max(0, volume));
  }
  if (volumeOverride !== undefined && volumeOverride !== null) {
    state.volume = Math.min(5, Math.max(0, volumeOverride));
  }

  const eqArr = val['equalizer'];
  if (Array.isArray(eqArr)) {
    for (const item of eqArr) {
      if (!isRecord(item)) continue;
      const band = asU64(item['band']);
      const gain = asF64(item['gain']);
      if (band !== null && gain !== null && band < EQ_BAND_COUNT) {
        state.equalizer[band] = Math.min(1, Math.max(-0.25, gain));
      }
    }
  }

  const ts = val['timescale'];
  if (isRecord(ts)) {
    const timescale: TimescaleConfig = {
      speed: asF64(ts['speed']) ?? 1.0,
      pitch: asF64(ts['pitch']) ?? 1.0,
      rate: asF64(ts['rate']) ?? 1.0,
    };
    state.timescale = timescale;
  }

  const k = val['karaoke'];
  if (isRecord(k)) {
    const cfg: KaraokeConfig = {
      level: asF64(k['level']) ?? 1.0,
      monoLevel: asF64(k['monoLevel']) ?? 1.0,
      filterBand: asF64(k['filterBand']) ?? 220.0,
      filterWidth: asF64(k['filterWidth']) ?? 100.0,
    };
    state.karaoke = cfg;
  }

  const tr = val['tremolo'];
  if (isRecord(tr)) {
    const cfg: TremoloConfig = {
      frequency: asF64(tr['frequency']) ?? 2.0,
      depth: asF64(tr['depth']) ?? 0.5,
    };
    state.tremolo = cfg;
  }

  const vb = val['vibrato'];
  if (isRecord(vb)) {
    const cfg: VibratoConfig = {
      frequency: asF64(vb['frequency']) ?? 2.0,
      depth: asF64(vb['depth']) ?? 0.5,
    };
    state.vibrato = cfg;
  }

  const rot = val['rotation'];
  if (isRecord(rot)) {
    state.rotationHz = asF64(rot['rotationHz']) ?? 0.0;
  }

  const lp = val['lowPass'];
  if (isRecord(lp)) {
    const cfg: LowPassConfig = {
      smoothing: asF64(lp['smoothing']) ?? 20.0,
    };
    state.lowPass = cfg;
  }

  const dist = val['distortion'];
  if (isRecord(dist)) {
    const cfg: DistortionConfig = {
      sinOffset: asF64(dist['sinOffset']) ?? 0.0,
      sinScale: asF64(dist['sinScale']) ?? 1.0,
      cosOffset: asF64(dist['cosOffset']) ?? 0.0,
      cosScale: asF64(dist['cosScale']) ?? 1.0,
      tanOffset: asF64(dist['tanOffset']) ?? 0.0,
      tanScale: asF64(dist['tanScale']) ?? 1.0,
      offset: asF64(dist['offset']) ?? 0.0,
      scale: asF64(dist['scale']) ?? 1.0,
    };
    state.distortion = cfg;
  }

  const cm = val['channelMix'];
  if (isRecord(cm)) {
    const cfg: ChannelMixConfig = {
      leftToLeft: asF64(cm['leftToLeft']) ?? 1.0,
      leftToRight: asF64(cm['leftToRight']) ?? 0.0,
      rightToLeft: asF64(cm['rightToLeft']) ?? 0.0,
      rightToRight: asF64(cm['rightToRight']) ?? 1.0,
    };
    state.channelMix = cfg;
  }

  return state;
}

// Keep imported defaults referenced for tree-shaking clarity / API symmetry.
export const DEFAULT_FILTER_HELPERS = {
  defaultTimescaleConfig,
  defaultKaraokeConfig,
  defaultTremoloConfig,
  defaultVibratoConfig,
  defaultLowPassConfig,
  defaultDistortionConfig,
  defaultChannelMixConfig,
};
