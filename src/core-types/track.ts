import type { Snowflake } from './id.js';

/**
 * Origin source platform or transport for a track.
 * Wire-compatible with Rustlink's serde representation: unit variants are strings and
 * `Unknown` is `{ "Unknown": "<label>" }`.
 */
export type TrackSource =
  | 'YouTube'
  | 'SoundCloud'
  | 'Hls'
  | 'Http'
  | 'Local'
  | { readonly Unknown: string };

export const TrackSource = {
  YouTube: 'YouTube' as const,
  SoundCloud: 'SoundCloud' as const,
  Hls: 'Hls' as const,
  Http: 'Http' as const,
  Local: 'Local' as const,
  Unknown(label: string): TrackSource {
    return { Unknown: label };
  },
};

/** Human-readable label matching Rustlink's `TrackSource::label`. */
export function trackSourceLabel(source: TrackSource): string {
  if (typeof source === 'string') {
    switch (source) {
      case 'YouTube':
        return 'YouTube';
      case 'SoundCloud':
        return 'SoundCloud';
      case 'Hls':
        return 'HLS';
      case 'Http':
        return 'HTTP';
      case 'Local':
        return 'Local';
    }
  }
  return source.Unknown;
}

export function trackSourceEquals(a: TrackSource, b: TrackSource): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (typeof a !== 'string' && typeof b !== 'string') return a.Unknown === b.Unknown;
  return false;
}

/** Descriptive metadata for a playable or queued track. */
export interface TrackInfo {
  identifier: string;
  title: string;
  author: string;
  durationMs: number | null;
  isStream: boolean;
  isSeekable: boolean;
  uri: string;
  artworkUrl: string | null;
  source: TrackSource;
  requester: Snowflake | null;
}

/** YouTube SABR (Server Adaptive Bitrate) UMP streaming configuration. */
export interface SabrStreamConfig {
  sabrUrl: string;
  ustreamerConfig: string;
  clientNameId: number;
  clientVersion: string;
  poToken: string | null;
  itag: number;
  lastModifiedMs: number | null;
  xtags: string | null;
}

/** Fully resolved track ready to be opened by media-core. */
export interface ResolvedTrack {
  info: TrackInfo;
  streamUrl: string;
  headers: Record<string, string>;
  isOpusPassthrough: boolean;
  containerHint: string | null;
  /** Source-specific client profile that produced this stream (playback diagnostics). */
  client?: string | null;
  sabr?: SabrStreamConfig | null;
}

/** Playlist metadata and its constituent tracks. */
export interface PlaylistData {
  name: string;
  selectedTrack: number | null;
  tracks: TrackInfo[];
}

/** Result returned by a SourceManager when loading a URL or search query. */
export type LoadResult =
  | { kind: 'Track'; track: ResolvedTrack }
  | { kind: 'Playlist'; playlist: PlaylistData }
  | { kind: 'Search'; tracks: TrackInfo[] }
  | { kind: 'Empty' }
  | { kind: 'Error'; message: string };

export const LoadResult = {
  track(track: ResolvedTrack): LoadResult {
    return { kind: 'Track', track };
  },
  playlist(playlist: PlaylistData): LoadResult {
    return { kind: 'Playlist', playlist };
  },
  search(tracks: TrackInfo[]): LoadResult {
    return { kind: 'Search', tracks };
  },
  empty(): LoadResult {
    return { kind: 'Empty' };
  },
  error(message: string): LoadResult {
    return { kind: 'Error', message };
  },
};

export function makeTrackInfo(partial: Partial<TrackInfo> & Pick<TrackInfo, 'identifier' | 'title' | 'author' | 'source'>): TrackInfo {
  return {
    durationMs: null,
    isStream: false,
    isSeekable: true,
    uri: '',
    artworkUrl: null,
    requester: null,
    ...partial,
  };
}
