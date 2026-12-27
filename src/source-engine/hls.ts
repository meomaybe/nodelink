import { EngineError, errorMessage } from '../core-types/error.js';
import type { Snowflake } from '../core-types/id.js';
import {
  LoadResult,
  TrackSource,
  makeTrackInfo,
  type ResolvedTrack,
  type TrackInfo,
} from '../core-types/track.js';
import {
  buildHttpClient,
  buildHttpClientGuarded,
  type HttpClient,
} from '../http/client.js';
import type { SourceManager } from './direct.js';
import {
  parseHttpUrl,
  resolveRelativeUrl,
  stripUrlQueryFragment,
  urlFilename,
  validateMediaHttpUrl,
} from './util.js';

const MAX_MASTER_REDIRECT_HOPS = 4;

export interface HlsStreamVariant {
  bandwidth: number;
  averageBandwidth: number | null;
  codecs: string | null;
  resolution: string | null;
  audioGroup: string | null;
  uri: string;
}

export interface HlsAudioRendition {
  groupId: string;
  name: string | null;
  language: string | null;
  isDefault: boolean;
  autoselect: boolean;
  uri: string;
}

export interface HlsInitSegment {
  uri: string;
  byteRange: string | null;
}

export interface HlsSegment {
  durationSecs: number;
  title: string | null;
  uri: string;
  byteRange: string | null;
  sequence: number;
}

export class HlsMasterPlaylist {
  readonly variants: HlsStreamVariant[];
  readonly audioRenditions: HlsAudioRendition[];

  constructor(variants: HlsStreamVariant[], audioRenditions: HlsAudioRendition[]) {
    this.variants = variants;
    this.audioRenditions = audioRenditions;
  }

  /** Selects the `#EXT-X-STREAM-INF` variant with the highest declared bandwidth (last on ties). */
  bestVariant(): HlsStreamVariant | null {
    let best: HlsStreamVariant | null = null;
    let bestKey: [number, number] = [-1, -1];
    for (const v of this.variants) {
      const key: [number, number] = [v.bandwidth, v.averageBandwidth ?? 0];
      if (
        best === null ||
        key[0] > bestKey[0] ||
        (key[0] === bestKey[0] && key[1] >= bestKey[1])
      ) {
        best = v;
        bestKey = key;
      }
    }
    return best;
  }

  /** Finds the best matching `#EXT-X-MEDIA:TYPE=AUDIO` rendition for a `GROUP-ID`. */
  bestAudioRendition(groupId: string): HlsAudioRendition | null {
    const matching = this.audioRenditions.filter((r) => r.groupId === groupId);
    return (
      matching.find((r) => r.isDefault) ??
      matching.find((r) => r.autoselect) ??
      matching[0] ??
      null
    );
  }

  /** Selects the highest-bitrate playable target URL, preferring a dedicated audio rendition. */
  bestPlayableUrl(): string | null {
    const variant = this.bestVariant();
    if (!variant) return null;
    if (variant.audioGroup !== null) {
      const audio = this.bestAudioRendition(variant.audioGroup);
      if (audio) return audio.uri;
    }
    return variant.uri;
  }
}

export class HlsMediaPlaylist {
  readonly targetDurationSecs: number | null;
  readonly mediaSequence: number;
  readonly isEndlist: boolean;
  readonly initSegment: HlsInitSegment | null;
  readonly segments: HlsSegment[];

  constructor(init: {
    targetDurationSecs: number | null;
    mediaSequence: number;
    isEndlist: boolean;
    initSegment: HlsInitSegment | null;
    segments: HlsSegment[];
  }) {
    this.targetDurationSecs = init.targetDurationSecs;
    this.mediaSequence = init.mediaSequence;
    this.isEndlist = init.isEndlist;
    this.initSegment = init.initSegment;
    this.segments = init.segments;
  }

  /** Returns total duration in milliseconds for VOD playlists (`#EXT-X-ENDLIST` present). */
  totalDurationMs(): number | null {
    if (!this.isEndlist || this.segments.length === 0) return null;
    let totalSecs = 0;
    for (const s of this.segments) totalSecs += s.durationSecs;
    if (Number.isFinite(totalSecs) && totalSecs >= 0) {
      return Math.round(totalSecs * 1000);
    }
    return null;
  }
}

export type HlsPlaylist =
  | { kind: 'Master'; master: HlsMasterPlaylist }
  | { kind: 'Media'; media: HlsMediaPlaylist };

export interface ResolvedHlsStream {
  playlistUrl: string;
  playlist: HlsMediaPlaylist;
}

function parseFloatStrict(text: string): number | null {
  const t = text.trim();
  if (t === '') return null;
  // Reject hex/infinity spellings JS Number would otherwise accept.
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function parseU64Strict(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  try {
    const v = BigInt(t);
    if (v > 0xffffffffffffffffn) return null;
    return Number(v);
  } catch {
    return null;
  }
}

/** Parses comma-separated HLS attribute lists such as `BANDWIDTH=128000,CODECS="mp4a.40.2, avc1.4d"`. */
export function parseHlsAttributes(input: string): Record<string, string> {
  const map: Record<string, string> = {};
  const len = input.length;
  let i = 0;
  const isWs = (ch: string): boolean => /\s/.test(ch);

  while (i < len) {
    while (i < len && (input[i] === ',' || isWs(input[i]!))) i++;
    if (i >= len) break;

    const keyStart = i;
    while (i < len && input[i] !== '=' && input[i] !== ',') i++;
    const key = input.slice(keyStart, i).trim().toUpperCase();
    if (i >= len || input[i] !== '=') {
      while (i < len && input[i] !== ',') i++;
      continue;
    }
    i++; // skip '='

    let value: string;
    if (i < len && input[i] === '"') {
      i++;
      const valStart = i;
      while (i < len && input[i] !== '"') i++;
      value = input.slice(valStart, i);
      if (i < len && input[i] === '"') i++;
    } else {
      const valStart = i;
      while (i < len && input[i] !== ',') i++;
      value = input.slice(valStart, i).trim();
    }
    if (key !== '') map[key] = value;
  }
  return map;
}

function parseMaster(lines: string[], baseUrl: string): HlsMasterPlaylist {
  const variants: HlsStreamVariant[] = [];
  const audioRenditions: HlsAudioRendition[] = [];
  let pendingStreamInf: Record<string, string> | null = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs['TYPE'] === 'AUDIO' && attrs['GROUP-ID'] !== undefined && attrs['URI'] !== undefined) {
        const uri = resolveRelativeUrl(baseUrl, attrs['URI']);
        audioRenditions.push({
          groupId: attrs['GROUP-ID'],
          name: attrs['NAME'] ?? null,
          language: attrs['LANGUAGE'] ?? null,
          isDefault: attrs['DEFAULT'] === 'YES',
          autoselect: attrs['AUTOSELECT'] === 'YES',
          uri,
        });
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingStreamInf = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
    } else if (line.startsWith('#')) {
      continue;
    } else if (pendingStreamInf !== null) {
      const attrs = pendingStreamInf;
      pendingStreamInf = null;
      const bwRaw = attrs['BANDWIDTH'];
      const bandwidth = bwRaw !== undefined ? (parseU64Strict(bwRaw) ?? 0) : 0;
      const avgRaw = attrs['AVERAGE-BANDWIDTH'];
      const averageBandwidth = avgRaw !== undefined ? parseU64Strict(avgRaw) : null;
      const uri = resolveRelativeUrl(baseUrl, line);
      variants.push({
        bandwidth,
        averageBandwidth,
        codecs: attrs['CODECS'] ?? null,
        resolution: attrs['RESOLUTION'] ?? null,
        audioGroup: attrs['AUDIO'] ?? null,
        uri,
      });
    }
  }

  if (variants.length === 0 && audioRenditions.length === 0) {
    throw EngineError.source('HLS master playlist contained no variants');
  }
  return new HlsMasterPlaylist(variants, audioRenditions);
}

function parseMedia(lines: string[], baseUrl: string): HlsMediaPlaylist {
  let targetDurationSecs: number | null = null;
  let mediaSequence = 0;
  let isEndlist = false;
  let initSegment: HlsInitSegment | null = null;
  const segments: HlsSegment[] = [];

  let pendingExtinf: { durationSecs: number; title: string | null } | null = null;
  let pendingByterange: string | null = null;
  let nextSequence = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDurationSecs = parseFloatStrict(line.slice('#EXT-X-TARGETDURATION:'.length));
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = parseU64Strict(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length));
      if (seq !== null) {
        mediaSequence = seq;
        nextSequence = seq + segments.length;
      }
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      isEndlist = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length));
      const rawUri = attrs['URI'];
      if (rawUri !== undefined) {
        initSegment = {
          uri: resolveRelativeUrl(baseUrl, rawUri),
          byteRange: attrs['BYTERANGE'] ?? null,
        };
      }
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByterange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
    } else if (line.startsWith('#EXTINF:')) {
      const val = line.slice('#EXTINF:'.length);
      const comma = val.indexOf(',');
      const durStr = (comma >= 0 ? val.slice(0, comma) : val).trim();
      const titleRaw = comma >= 0 ? val.slice(comma + 1).trim() : '';
      const title = titleRaw !== '' ? titleRaw : null;
      const durationSecs = parseFloatStrict(durStr);
      if (durationSecs === null) {
        const detail = durStr === '' ? 'cannot parse float from empty string' : 'invalid float literal';
        throw EngineError.source(`invalid #EXTINF duration '${durStr}': ${detail}`);
      }
      pendingExtinf = { durationSecs, title };
    } else if (line.startsWith('#')) {
      continue;
    } else if (pendingExtinf !== null) {
      const { durationSecs, title } = pendingExtinf;
      pendingExtinf = null;
      const uri = resolveRelativeUrl(baseUrl, line);
      const sequence = nextSequence;
      nextSequence += 1;
      segments.push({
        durationSecs,
        title,
        uri,
        byteRange: pendingByterange,
        sequence,
      });
      pendingByterange = null;
    }
  }

  return new HlsMediaPlaylist({
    targetDurationSecs,
    mediaSequence,
    isEndlist,
    initSegment,
    segments,
  });
}

export const HlsPlaylist = {
  /** Parses an HLS `.m3u8` manifest string, resolving relative URIs against `baseUrl`. */
  parse(manifest: string, baseUrl: string): HlsPlaylist {
    const trimmed = manifest.replace(/^\uFEFF+/, '').trim();
    if (trimmed === '') throw EngineError.source('empty HLS playlist');

    const lines = trimmed
      .split(/\r?\n|\r/)
      .map((l) => l.trim())
      .filter((l) => l !== '');

    if (lines.length === 0 || !lines[0]!.startsWith('#EXTM3U')) {
      throw EngineError.source('invalid HLS playlist: missing #EXTM3U header');
    }

    const isMaster =
      lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:') || l.startsWith('#EXT-X-MEDIA:')) &&
      !lines.some((l) => l.startsWith('#EXTINF:'));

    if (isMaster) {
      return { kind: 'Master', master: parseMaster(lines, baseUrl) };
    }
    return { kind: 'Media', media: parseMedia(lines, baseUrl) };
  },
};

/** Fetches an HLS `.m3u8` URL, rejecting private/local targets. */
export function resolveHlsStream(client: HttpClient, url: string): Promise<ResolvedHlsStream> {
  return resolveHlsStreamWithPolicy(client, url, false);
}

/** Fetches an HLS `.m3u8` URL allowing localhost/private targets (trusted callers/tests). */
export function resolveHlsStreamUnrestricted(
  client: HttpClient,
  url: string,
): Promise<ResolvedHlsStream> {
  return resolveHlsStreamWithPolicy(client, url, true);
}

async function resolveHlsStreamWithPolicy(
  client: HttpClient,
  url: string,
  allowPrivateNetworks: boolean,
): Promise<ResolvedHlsStream> {
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_MASTER_REDIRECT_HOPS; hop++) {
    if (!allowPrivateNetworks) {
      await validateMediaHttpUrl(currentUrl);
    }
    let resp;
    try {
      resp = await client.request(currentUrl, { method: 'GET' });
    } catch (err) {
      throw EngineError.http(`HLS fetch failed for '${currentUrl}': ${errorMessage(err)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw EngineError.http(`HLS request returned status ${resp.status} for '${currentUrl}'`);
    }
    const finalUrl = resp.finalUrl;
    if (!allowPrivateNetworks) {
      await validateMediaHttpUrl(finalUrl);
    }
    let body: string;
    try {
      body = resp.text();
    } catch (err) {
      throw EngineError.http(`failed reading HLS body: ${errorMessage(err)}`);
    }

    const parsed = HlsPlaylist.parse(body, finalUrl);
    if (parsed.kind === 'Media') {
      return { playlistUrl: finalUrl, playlist: parsed.media };
    }
    const nextUrl = parsed.master.bestPlayableUrl();
    if (nextUrl === null) {
      throw EngineError.source(`HLS master playlist at '${finalUrl}' has no playable variant`);
    }
    currentUrl = nextUrl;
  }

  throw EngineError.source(
    `exceeded max HLS master playlist hops (${MAX_MASTER_REDIRECT_HOPS}) starting from '${url}'`,
  );
}

/** Source manager handling direct `.m3u8` HLS stream URLs. */
export class HlsSource implements SourceManager {
  readonly client: HttpClient;
  readonly allowPrivateNetworks: boolean;

  constructor(client: HttpClient, allowPrivateNetworks: boolean) {
    this.client = client;
    this.allowPrivateNetworks = allowPrivateNetworks;
  }

  static new(): HlsSource {
    return new HlsSource(buildHttpClientGuarded(), false);
  }

  static newUnrestricted(): HlsSource {
    return new HlsSource(buildHttpClient(), true);
  }

  static withClient(client: HttpClient): HlsSource {
    return new HlsSource(client, false);
  }

  static withClientUnrestricted(client: HttpClient): HlsSource {
    return new HlsSource(client, true);
  }

  private async resolveUrl(url: string, requester: Snowflake | null): Promise<ResolvedTrack> {
    const resolvedHls = await resolveHlsStreamWithPolicy(this.client, url, this.allowPrivateNetworks);
    const isVod = resolvedHls.playlist.isEndlist;
    const durationMs = resolvedHls.playlist.totalDurationMs();
    const title = urlFilename(url) ?? 'HLS Stream';
    const author = parseHttpUrl(url)?.host ?? 'HLS';

    const info = makeTrackInfo({
      identifier: url,
      title,
      author,
      durationMs,
      isStream: !isVod,
      isSeekable: isVod,
      uri: url,
      artworkUrl: null,
      source: TrackSource.Hls,
      requester,
    });

    return {
      info,
      streamUrl: resolvedHls.playlistUrl,
      headers: {},
      isOpusPassthrough: false,
      containerHint: 'hls',
      client: null,
      sabr: null,
    };
  }

  name(): string {
    return 'hls';
  }

  canHandle(query: string): boolean {
    const trimmed = query.trim();
    const parsed = parseHttpUrl(trimmed);
    if (!parsed) return false;
    const pathNoQuery = stripUrlQueryFragment(parsed.path);
    const last = pathNoQuery.slice(pathNoQuery.lastIndexOf('/') + 1);
    return last.toLowerCase().endsWith('.m3u8');
  }

  async load(query: string, requester: Snowflake | null): Promise<LoadResult> {
    const url = query.trim();
    const resolved = await this.resolveUrl(url, requester);
    return LoadResult.track(resolved);
  }

  async resolveTrack(info: TrackInfo): Promise<ResolvedTrack> {
    const resolved = await this.resolveUrl(info.uri, info.requester);
    if (info.title !== '') resolved.info.title = info.title;
    if (info.author !== '') resolved.info.author = info.author;
    if (info.durationMs !== null) resolved.info.durationMs = info.durationMs;
    if (info.artworkUrl !== null) resolved.info.artworkUrl = info.artworkUrl;
    return resolved;
  }
}
