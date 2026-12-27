import { EngineError, errorMessage } from '../core-types/error.js';
import type { Snowflake } from '../core-types/id.js';
import {
  LoadResult,
  TrackSource,
  makeTrackInfo,
  type PlaylistData,
  type ResolvedTrack,
  type SabrStreamConfig,
  type TrackInfo,
} from '../core-types/track.js';
import { buildHttpClient, type HttpClient } from '../http/client.js';
import {
  LocalCipherSolver,
  extractPlayerIdFromIframe,
  extractStsFromPlayerJs,
} from './cipher.js';
import type { SourceManager } from './direct.js';
import {
  DEFAULT_USER_AGENT,
  inferAudioFormat,
  parseDurationStr,
  parseHttpUrl,
  percentEncode,
  queryParam,
  selectBestThumbnail,
} from './util.js';

export const DEFAULT_INNERTUBE_BASE_URL = 'https://www.youtube.com';
export const DEFAULT_REMOTE_CIPHER_URL = 'https://cipher.kikkia.dev';
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const BOT_CHECK_COOLDOWN_MS = 300_000;
export const DEFAULT_TV_OAUTH_CLIENT_ID =
  '861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com';
export const DEFAULT_TV_OAUTH_CLIENT_SECRET = 'SboVhoG9s0rNafixCSGGKXAT';
export const YOUTUBE_FALLBACK_TITLE = 'YouTube Video';
export const YOUTUBE_FALLBACK_AUTHOR = 'YouTube';
const OEMBED_METADATA_TIMEOUT_MS = 3_000;
const PLAYER_STS_TTL_MS = 6 * 3600 * 1000;
const U64_MAX = 0xffffffffffffffffn;

export type YouTubeTarget =
  | { kind: 'Video'; videoId: string }
  | { kind: 'Playlist'; playlistId: string }
  | { kind: 'Search'; query: string };

export interface InnerTubeClientProfileInit {
  name: string;
  clientName: string;
  clientVersion: string;
  headerClientId: string;
  userAgent: string;
  osName?: string | null;
  osVersion?: string | null;
  deviceMake?: string | null;
  deviceModel?: string | null;
  androidSdkVersion?: number | null;
  embedThirdParty?: boolean;
  sendWebOrigin?: boolean;
  useWebVisitorData?: boolean;
  baseUrlOverride?: string | null;
}

/** InnerTube client profile used in the multi-client `/youtubei/v1/player` fallback chain. */
export class InnerTubeClientProfile {
  readonly name: string;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly headerClientId: string;
  readonly userAgent: string;
  readonly osName: string | null;
  readonly osVersion: string | null;
  readonly deviceMake: string | null;
  readonly deviceModel: string | null;
  readonly androidSdkVersion: number | null;
  readonly embedThirdParty: boolean;
  readonly sendWebOrigin: boolean;
  readonly useWebVisitorData: boolean;
  readonly baseUrlOverride: string | null;

  constructor(init: InnerTubeClientProfileInit) {
    this.name = init.name;
    this.clientName = init.clientName;
    this.clientVersion = init.clientVersion;
    this.headerClientId = init.headerClientId;
    this.userAgent = init.userAgent;
    this.osName = init.osName ?? null;
    this.osVersion = init.osVersion ?? null;
    this.deviceMake = init.deviceMake ?? null;
    this.deviceModel = init.deviceModel ?? null;
    this.androidSdkVersion = init.androidSdkVersion ?? null;
    this.embedThirdParty = init.embedThirdParty ?? false;
    this.sendWebOrigin = init.sendWebOrigin ?? false;
    this.useWebVisitorData = init.useWebVisitorData ?? false;
    this.baseUrlOverride = init.baseUrlOverride ?? null;
  }

  /** Builds the `context` JSON object sent to YouTube InnerTube endpoints. */
  buildContext(visitorData: string | null): Record<string, unknown> {
    const client: Record<string, unknown> = {
      clientName: this.clientName,
      clientVersion: this.clientVersion,
      hl: 'vi',
      gl: 'VN',
    };
    if (this.osName !== null) client['osName'] = this.osName;
    if (this.osVersion !== null) client['osVersion'] = this.osVersion;
    if (this.deviceMake !== null) client['deviceMake'] = this.deviceMake;
    if (this.deviceModel !== null) client['deviceModel'] = this.deviceModel;
    if (this.androidSdkVersion !== null) client['androidSdkVersion'] = this.androidSdkVersion;
    if (visitorData !== null && visitorData !== '') client['visitorData'] = visitorData;

    const context: Record<string, unknown> = { client };
    if (this.embedThirdParty) {
      context['thirdParty'] = { embedUrl: 'https://www.youtube.com/' };
    }
    return context;
  }

  /**
   * Returns the browser-facing `Origin`/`Referer` origin for web-style clients.
   * InnerTube API host overrides (e.g. `youtubei.googleapis.com`) never leak into `Origin`.
   */
  webOrigin(): string {
    const override = this.baseUrlOverride;
    if (override !== null && override.includes('music.youtube.com')) {
      return 'https://music.youtube.com';
    }
    if (override !== null && !override.includes('youtubei.googleapis.com')) {
      return override;
    }
    return 'https://www.youtube.com';
  }
}

/**
 * VisionOS client (yt-dlp's current logged-out default). It returns plain googlevideo audio
 * URLs that serve every byte range without a PO token, while the older clients' URLs are cut
 * off with HTTP 403 after the first 1 MiB on YouTube's anti-bot gate. Needs visitorData.
 */
export const CLIENT_VISIONOS = new InnerTubeClientProfile({
  name: 'VISIONOS',
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  headerClientId: '101',
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  osName: 'visionOS',
  osVersion: '26.5.23O471',
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  useWebVisitorData: true,
});

export const CLIENT_IOS = new InnerTubeClientProfile({
  name: 'IOS',
  clientName: 'IOS',
  clientVersion: '20.10.4',
  headerClientId: '5',
  userAgent:
    'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  osName: 'iPhone',
  osVersion: '18.3.2.22D82',
  deviceMake: 'Apple',
  deviceModel: 'iPhone16,2',
});

export const CLIENT_ANDROID_VR = new InnerTubeClientProfile({
  name: 'ANDROID_VR',
  clientName: 'ANDROID_VR',
  clientVersion: '1.65.10',
  headerClientId: '28',
  userAgent:
    'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  osName: 'Android',
  osVersion: '12L',
  deviceMake: 'Oculus',
  deviceModel: 'Quest 3',
  androidSdkVersion: 32,
});

export const CLIENT_WEB_REMIX = new InnerTubeClientProfile({
  name: 'WEB_REMIX',
  clientName: 'WEB_REMIX',
  clientVersion: '1.20250401.01.00',
  headerClientId: '67',
  userAgent: DEFAULT_USER_AGENT,
  sendWebOrigin: true,
  useWebVisitorData: true,
  baseUrlOverride: 'https://music.youtube.com',
});

export const CLIENT_TV_EMBEDDED = new InnerTubeClientProfile({
  name: 'TVHTML5',
  clientName: 'TVHTML5',
  clientVersion: '7.20250319.10.00',
  headerClientId: '7',
  userAgent:
    'Mozilla/5.0 (PlayStation; PlayStation 4/12.00) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15',
  sendWebOrigin: true,
  baseUrlOverride: 'https://youtubei.googleapis.com',
});

export const CLIENT_WEB_EMBEDDED = new InnerTubeClientProfile({
  name: 'WEB_EMBEDDED_PLAYER',
  clientName: 'WEB_EMBEDDED_PLAYER',
  clientVersion: '1.20250310.01.00',
  headerClientId: '56',
  userAgent: DEFAULT_USER_AGENT,
  embedThirdParty: true,
  sendWebOrigin: true,
  useWebVisitorData: true,
});

export const CLIENT_WEB = new InnerTubeClientProfile({
  name: 'WEB',
  clientName: 'WEB',
  clientVersion: '2.20250401.01.00',
  headerClientId: '1',
  userAgent: DEFAULT_USER_AGENT,
  sendWebOrigin: true,
  useWebVisitorData: true,
});

export const DEFAULT_PLAYER_CLIENTS: readonly InnerTubeClientProfile[] = [
  CLIENT_VISIONOS,
  CLIENT_IOS,
  CLIENT_ANDROID_VR,
  CLIENT_WEB_REMIX,
  CLIENT_WEB_EMBEDDED,
  CLIENT_WEB,
  CLIENT_TV_EMBEDDED,
];

export interface YouTubeDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresInSecs: number;
  intervalSecs: number;
}

interface CachedOAuthToken {
  accessToken: string;
  expiresAtMs: number;
}

interface CachedPlayerSts {
  playerUrl: string;
  sts: number;
  fetchedAtMs: number;
}

function encodeForm(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `${percentEncode(k)}=${percentEncode(v)}`).join('&');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Follows a JSON pointer made of object keys, returning undefined when any segment is absent. */
function pointer(value: unknown, ...segments: string[]): unknown {
  let current: unknown = value;
  for (const seg of segments) {
    const rec = asRecord(current);
    if (!rec || !hasOwn(rec, seg)) return undefined;
    current = rec[seg];
  }
  return current;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asJsonU64(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function parseU64StringOrNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    try {
      const b = BigInt(value);
      if (b <= U64_MAX) return Number(b);
    } catch {
      return null;
    }
  }
  return null;
}

function parseDurationMs(videoDetails: Record<string, unknown>, isLive: boolean): number | null {
  if (isLive) return null;
  const raw = videoDetails['lengthSeconds'];
  let secs: bigint | null = null;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    try {
      const b = BigInt(raw);
      if (b <= U64_MAX) secs = b;
    } catch {
      secs = null;
    }
  } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    secs = BigInt(raw);
  }
  if (secs === null || secs <= 0n) return null;
  const ms = secs * 1000n;
  const saturated = ms > U64_MAX ? U64_MAX : ms;
  return Number(saturated);
}

function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

// ---------------------------------------------------------------------------
// YouTube URL / input parsing
// ---------------------------------------------------------------------------

/** Strips a leading `ytsearch:` prefix (ASCII case-insensitive) if present. */
export function stripYtsearchPrefix(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length < 9) return null;
  const prefix = trimmed.slice(0, 9);
  if (prefix.toLowerCase() === 'ytsearch:') return trimmed.slice(9).trim();
  return null;
}

/** Parses a YouTube URL (`youtube.com`, `music.youtube.com`, `m.youtube.com`, `youtu.be`). */
export function parseYoutubeUrl(url: string): YouTubeTarget | null {
  const parsed = parseHttpUrl(url);
  if (!parsed) return null;
  const host = parsed.host.toLowerCase();

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const first = parsed.path.replace(/^\/+/, '').split('/')[0] ?? '';
    const videoId = first.trim();
    if (videoId !== '') return { kind: 'Video', videoId };
    return null;
  }

  const isYoutubeHost =
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com' ||
    host === 'www.youtube-nocookie.com';
  if (!isYoutubeHost) return null;

  const path = parsed.path.replace(/\/+$/, '');
  const query = parsed.query ?? '';

  if (path === '/playlist') {
    const listId = queryParam(query, 'list');
    if (listId !== null && listId !== '') {
      return { kind: 'Playlist', playlistId: listId };
    }
    return null;
  }

  if (path === '/watch' || path === '') {
    const videoId = queryParam(query, 'v');
    if (videoId !== null && videoId !== '') return { kind: 'Video', videoId };
    const listId = queryParam(query, 'list');
    if (listId !== null && listId !== '') {
      return { kind: 'Playlist', playlistId: listId };
    }
    return null;
  }

  for (const prefix of ['/shorts/', '/live/', '/embed/', '/v/']) {
    if (path.startsWith(prefix)) {
      const rest = path.slice(prefix.length);
      const videoId = (rest.split('/')[0] ?? '').trim();
      if (videoId !== '') return { kind: 'Video', videoId };
    }
  }
  return null;
}

/** Parses a YouTube URL, `ytsearch:` query, or plain-text query into a YouTubeTarget. */
export function parseYoutubeInput(input: string): YouTubeTarget | null {
  const trimmed = input.trim();
  if (trimmed === '') return null;
  const searchQuery = stripYtsearchPrefix(trimmed);
  if (searchQuery !== null) return { kind: 'Search', query: searchQuery };
  const target = parseYoutubeUrl(trimmed);
  if (target !== null) return target;
  if (trimmed.includes('://')) return null;
  return { kind: 'Search', query: trimmed };
}

// ---------------------------------------------------------------------------
// Player response parsing
// ---------------------------------------------------------------------------

function videoMetadata(videoDetails: Record<string, unknown>): {
  videoId: string;
  title: string;
  author: string;
  isLive: boolean;
  durationMs: number | null;
  artworkUrl: string | null;
} {
  const videoId = asString(videoDetails['videoId']) ?? '';
  const title = asString(videoDetails['title']) ?? YOUTUBE_FALLBACK_TITLE;
  const author = asString(videoDetails['author']) ?? YOUTUBE_FALLBACK_AUTHOR;
  const isLive = asBool(videoDetails['isLive']) ?? false;
  const durationMs = parseDurationMs(videoDetails, isLive);
  const thumbs = pointer(videoDetails, 'thumbnail', 'thumbnails');
  const artworkUrl = Array.isArray(thumbs) ? selectBestThumbnail(thumbs) : null;
  return { videoId, title, author, isLive, durationMs, artworkUrl };
}

interface SelectedFormat {
  url: string;
  isOpusPassthrough: boolean;
  containerHint: string | null;
}

function formatRanking(
  itag: number,
  mime: string,
  rawUrl: string,
): {
  tier: number;
  subRank: number;
  isOpus: boolean;
  containerHint: string | null;
} | null {
  const isWebmOpus =
    (mime.includes('audio/webm') && mime.includes('opus')) || (itag >= 249 && itag <= 251);
  const isMp4Aac =
    (mime.includes('audio/mp4') && (mime.includes('mp4a') || mime.includes('aac'))) ||
    mime.startsWith('audio/mp4') ||
    (itag >= 139 && itag <= 141);

  if (isWebmOpus) {
    const subRank = itag === 251 ? 3 : itag === 250 ? 2 : itag === 249 ? 1 : 0;
    return { tier: 4, subRank, isOpus: true, containerHint: 'webm' };
  }
  if (isMp4Aac) {
    const subRank = itag === 141 ? 3 : itag === 140 ? 2 : itag === 139 ? 1 : 0;
    return { tier: 3, subRank, isOpus: false, containerHint: 'mp4' };
  }
  if (mime.startsWith('audio/')) {
    const [containerHint, isOpus] = inferAudioFormat(mime, rawUrl);
    return { tier: 2, subRank: 0, isOpus, containerHint };
  }
  if (mime !== '') {
    const [containerHint, isOpus] = inferAudioFormat(mime, rawUrl);
    return { tier: 1, subRank: 0, isOpus, containerHint };
  }
  return null;
}

function selectBestAdaptiveAudio(formats: unknown[]): SelectedFormat | null {
  let best: {
    tier: number;
    subRank: number;
    bitrate: number;
    url: string;
    isOpus: boolean;
    containerHint: string | null;
  } | null = null;

  for (const rawFmt of formats) {
    const fmt = asRecord(rawFmt);
    if (!fmt) continue;
    const rawUrl = fmt['url'];
    if (typeof rawUrl !== 'string' || rawUrl === '') continue;

    const itag = asJsonU64(fmt['itag']) ?? 0;
    const mime = (asString(fmt['mimeType']) ?? '').toLowerCase();
    const bitrate = asJsonU64(fmt['bitrate']) ?? 0;
    const rank = formatRanking(itag, mime, rawUrl);
    if (!rank) continue;

    const candidate = {
      tier: rank.tier,
      subRank: rank.subRank,
      bitrate,
      url: rawUrl,
      isOpus: rank.isOpus,
      containerHint: rank.containerHint,
    };
    if (
      best === null ||
      candidate.tier > best.tier ||
      (candidate.tier === best.tier &&
        (candidate.subRank > best.subRank ||
          (candidate.subRank === best.subRank && candidate.bitrate > best.bitrate)))
    ) {
      best = candidate;
    }
  }

  if (best === null) return null;
  return {
    url: best.url,
    isOpusPassthrough: best.isOpus,
    containerHint: best.containerHint,
  };
}

/** Parses an InnerTube `/youtubei/v1/player` JSON response into a ResolvedTrack. */
export function parsePlayerResponse(
  json: unknown,
  clientUserAgent: string,
  requester: Snowflake | null = null,
): ResolvedTrack {
  const root = asRecord(json) ?? {};
  const playability = asRecord(root['playabilityStatus']) ?? {};
  const status = asString(playability['status']) ?? 'UNKNOWN';
  if (status !== 'OK') {
    const reason =
      asString(playability['reason']) ??
      (asString(
        pointer(
          playability,
          'errorScreen',
          'playerErrorMessageRenderer',
          'reason',
          'simpleText',
        ),
      ) ??
        'unplayable video');
    throw EngineError.source(`YouTube playability status '${status}': ${reason}`);
  }

  const videoDetails = asRecord(root['videoDetails']) ?? {};
  const meta = videoMetadata(videoDetails);

  if (!hasOwn(root, 'streamingData') || root['streamingData'] === undefined) {
    throw EngineError.source('YouTube player response missing streamingData');
  }
  const streamingData = asRecord(root['streamingData']) ?? {};
  const hlsRaw = streamingData['hlsManifestUrl'];
  const hlsManifestUrl = typeof hlsRaw === 'string' && hlsRaw !== '' ? hlsRaw : null;
  const adaptiveRaw = streamingData['adaptiveFormats'];
  const adaptiveFormats = Array.isArray(adaptiveRaw) ? adaptiveRaw : [];

  let streamUrl: string;
  let isOpusPassthrough: boolean;
  let containerHint: string | null;
  let streamIsLive: boolean;

  if (meta.isLive) {
    if (hlsManifestUrl !== null) {
      streamUrl = hlsManifestUrl;
      isOpusPassthrough = false;
      containerHint = 'hls';
      streamIsLive = true;
    } else {
      const selected = selectBestAdaptiveAudio(adaptiveFormats);
      if (!selected) {
        throw EngineError.source(
          'YouTube live stream has neither hlsManifestUrl nor direct audio URL',
        );
      }
      streamUrl = selected.url;
      isOpusPassthrough = selected.isOpusPassthrough;
      containerHint = selected.containerHint;
      streamIsLive = true;
    }
  } else {
    const adaptiveSelected = selectBestAdaptiveAudio(adaptiveFormats);
    if (adaptiveSelected) {
      streamUrl = adaptiveSelected.url;
      isOpusPassthrough = adaptiveSelected.isOpusPassthrough;
      containerHint = adaptiveSelected.containerHint;
      streamIsLive = false;
    } else if (hlsManifestUrl !== null) {
      streamUrl = hlsManifestUrl;
      isOpusPassthrough = false;
      containerHint = 'hls';
      streamIsLive = true;
    } else {
      const muxedRaw = streamingData['formats'];
      const muxed = Array.isArray(muxedRaw) ? muxedRaw : [];
      const muxedSelected = selectBestAdaptiveAudio(muxed);
      if (!muxedSelected) {
        throw EngineError.source('no direct playable audio format found in streamingData');
      }
      streamUrl = muxedSelected.url;
      isOpusPassthrough = muxedSelected.isOpusPassthrough;
      containerHint = muxedSelected.containerHint;
      streamIsLive = false;
    }
  }

  const headers: Record<string, string> = {};
  if (clientUserAgent !== '') headers['User-Agent'] = clientUserAgent;

  const info = makeTrackInfo({
    identifier: meta.videoId,
    title: meta.title,
    author: meta.author,
    durationMs: meta.durationMs,
    isStream: streamIsLive,
    isSeekable: !streamIsLive,
    uri: meta.videoId === '' ? '' : watchUrl(meta.videoId),
    artworkUrl: meta.artworkUrl,
    source: TrackSource.YouTube,
    requester,
  });

  return {
    info,
    streamUrl,
    headers,
    isOpusPassthrough,
    containerHint,
    client: null,
    sabr: null,
  };
}

// ---------------------------------------------------------------------------
// Search / playlist response parsing
// ---------------------------------------------------------------------------

function collectNamedObjects(
  value: unknown,
  keys: readonly string[],
  out: Record<string, unknown>[],
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectNamedObjects(item, keys, out);
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;
  for (const key of Object.keys(rec)) {
    const v = rec[key];
    if (keys.includes(key) && v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out.push(v as Record<string, unknown>);
    } else {
      collectNamedObjects(v, keys, out);
    }
  }
}

function extractYtText(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val;
  const rec = asRecord(val);
  if (!rec) return null;
  const simple = rec['simpleText'];
  if (typeof simple === 'string') return simple;
  const runs = rec['runs'];
  if (Array.isArray(runs)) {
    let combined = '';
    for (const run of runs) {
      const text = pointer(run, 'text');
      if (typeof text === 'string') combined += text;
    }
    if (combined !== '') return combined;
  }
  return null;
}

function hasLiveBadge(renderer: Record<string, unknown>): boolean {
  const badges = renderer['badges'];
  if (Array.isArray(badges)) {
    for (const badge of badges) {
      const style = asString(pointer(badge, 'metadataBadgeRenderer', 'style')) ?? '';
      const label = asString(pointer(badge, 'metadataBadgeRenderer', 'label')) ?? '';
      if (style.includes('LIVE') || label.toLowerCase() === 'live') return true;
    }
  }
  const overlays = renderer['thumbnailOverlays'];
  if (Array.isArray(overlays)) {
    for (const overlay of overlays) {
      const style =
        asString(pointer(overlay, 'thumbnailOverlayTimeStatusRenderer', 'style')) ?? '';
      if (style.toLowerCase() === 'live') return true;
    }
  }
  return false;
}

function parseVideoRenderer(
  renderer: Record<string, unknown>,
  requester: Snowflake | null,
): TrackInfo | null {
  const rawId = renderer['videoId'];
  if (typeof rawId !== 'string') return null;
  const videoId = rawId.trim();
  if (videoId === '') return null;

  const extractedTitle = extractYtText(renderer['title']);
  const title =
    extractedTitle !== null && extractedTitle !== '' ? extractedTitle : videoId;

  let authorText: string | null = null;
  for (const key of ['ownerText', 'longBylineText', 'shortBylineText']) {
    const t = extractYtText(renderer[key]);
    if (t !== null) {
      authorText = t;
      break;
    }
  }
  const author = authorText !== null && authorText !== '' ? authorText : 'YouTube';

  const lengthText = extractYtText(renderer['lengthText']);
  let durationMs: number | null = lengthText !== null ? parseDurationStr(lengthText) : null;
  if (durationMs === null) {
    const rawSecs = renderer['lengthSeconds'];
    let secs: bigint | null = null;
    if (typeof rawSecs === 'string' && /^\d+$/.test(rawSecs)) {
      try {
        const b = BigInt(rawSecs);
        if (b <= U64_MAX) secs = b;
      } catch {
        secs = null;
      }
    } else if (typeof rawSecs === 'number' && Number.isInteger(rawSecs) && rawSecs >= 0) {
      secs = BigInt(rawSecs);
    }
    if (secs !== null && secs > 0n) {
      const ms = secs * 1000n;
      durationMs = Number(ms > U64_MAX ? U64_MAX : ms);
    }
  }

  const isLiveBadge = hasLiveBadge(renderer);
  const isStream =
    isLiveBadge || (lengthText !== null && lengthText.toLowerCase() === 'live');

  const thumbs = pointer(renderer, 'thumbnail', 'thumbnails');
  const artworkUrl = Array.isArray(thumbs) ? selectBestThumbnail(thumbs) : null;

  return makeTrackInfo({
    identifier: videoId,
    title,
    author,
    durationMs: isStream ? null : durationMs,
    isStream,
    isSeekable: !isStream,
    uri: watchUrl(videoId),
    artworkUrl,
    source: TrackSource.YouTube,
    requester,
  });
}

/** Parses an InnerTube `/youtubei/v1/search` JSON response into TrackInfo items. */
export function parseSearchResponse(
  json: unknown,
  requester: Snowflake | null = null,
): TrackInfo[] {
  const renderers: Record<string, unknown>[] = [];
  collectNamedObjects(json, ['videoRenderer'], renderers);

  const tracks: TrackInfo[] = [];
  const seenIds = new Set<string>();
  for (const renderer of renderers) {
    const track = parseVideoRenderer(renderer, requester);
    if (track !== null && !seenIds.has(track.identifier)) {
      seenIds.add(track.identifier);
      tracks.push(track);
    }
  }
  return tracks;
}

/** Parses an InnerTube `/youtubei/v1/browse` or `/next` JSON response into PlaylistData. */
export function parsePlaylistResponse(
  json: unknown,
  requester: Snowflake | null = null,
): PlaylistData {
  const panelObjects: Record<string, unknown>[] = [];
  collectNamedObjects(json, ['playlistPanelRenderer'], panelObjects);
  let panelTitle: string | null = null;
  for (const panel of panelObjects) {
    const t = extractYtText(panel['title']);
    if (t !== null) {
      panelTitle = t;
      break;
    }
  }

  const nameCandidates: Array<string | null> = [
    extractYtText(pointer(json, 'header', 'playlistHeaderRenderer', 'title')),
    extractYtText(pointer(json, 'metadata', 'playlistMetadataRenderer', 'title')),
    extractYtText(pointer(json, 'microformat', 'microformatDataRenderer', 'title')),
    panelTitle,
  ];
  let rawName: string | null = null;
  for (const c of nameCandidates) {
    if (c !== null) {
      rawName = c;
      break;
    }
  }
  const name = rawName !== null && rawName !== '' ? rawName : 'YouTube Playlist';

  const renderers: Record<string, unknown>[] = [];
  collectNamedObjects(
    json,
    ['playlistVideoRenderer', 'playlistPanelVideoRenderer'],
    renderers,
  );

  const tracks: TrackInfo[] = [];
  const seenIds = new Set<string>();
  let selectedTrack: number | null = null;

  for (const renderer of renderers) {
    const isSelected = asBool(renderer['selected']) ?? false;
    const track = parseVideoRenderer(renderer, requester);
    if (track === null) continue;
    if (seenIds.has(track.identifier)) continue;
    seenIds.add(track.identifier);
    if (isSelected && selectedTrack === null) selectedTrack = tracks.length;
    tracks.push(track);
  }

  return { name, selectedTrack, tracks };
}

// ---------------------------------------------------------------------------
// SABR / ciphered audio extraction
// ---------------------------------------------------------------------------

/** Extracts the best SABR (server-adaptive streaming) candidate from a player response. */
export function extractSabrCandidate(
  json: unknown,
  profile: InnerTubeClientProfile,
  poToken: string | null,
  requester: Snowflake | null = null,
): ResolvedTrack | null {
  const root = asRecord(json) ?? {};
  const status = asString(pointer(root, 'playabilityStatus', 'status')) ?? 'UNKNOWN';
  if (status !== 'OK') return null;

  const sabrRaw = pointer(root, 'streamingData', 'serverAbrStreamingUrl');
  if (typeof sabrRaw !== 'string' || sabrRaw === '') return null;
  const ustreamerRaw = pointer(
    root,
    'playerConfig',
    'mediaCommonConfig',
    'mediaUstreamerRequestConfig',
    'videoPlaybackUstreamerConfig',
  );
  if (typeof ustreamerRaw !== 'string' || ustreamerRaw === '') return null;

  const videoDetails = asRecord(root['videoDetails']) ?? {};
  const meta = videoMetadata(videoDetails);

  const adaptiveRaw = pointer(root, 'streamingData', 'adaptiveFormats');
  if (!Array.isArray(adaptiveRaw)) return null;

  interface SabrFmt {
    rank: number;
    itag: number;
    lmt: number | null;
    xtags: string | null;
    isOpus: boolean;
    container: string;
  }
  let chosen: SabrFmt | null = null;
  for (const rawFmt of adaptiveRaw) {
    const fmt = asRecord(rawFmt);
    if (!fmt) continue;
    const itag = asJsonU64(fmt['itag']) ?? 0;
    const mime = (asString(fmt['mimeType']) ?? '').toLowerCase();
    let rank: number | null;
    if (itag === 251) rank = 6;
    else if (itag === 250) rank = 5;
    else if (itag === 249) rank = 4;
    else if (itag === 141) rank = 3;
    else if (itag === 140) rank = 2;
    else if (itag === 139) rank = 1;
    else if (mime.includes('audio/webm') && mime.includes('opus')) rank = 4;
    else if (mime.includes('audio/mp4')) rank = 2;
    else continue;

    const isOpus =
      (itag >= 249 && itag <= 251) ||
      (mime.includes('webm') && mime.includes('opus'));
    const container = isOpus ? 'webm' : 'mp4';
    const lmt = parseU64StringOrNumber(fmt['lastModified']);
    const xtagsRaw = asString(fmt['xtags']);
    const xtags = xtagsRaw !== null && xtagsRaw !== '' ? xtagsRaw : null;

    if (chosen === null || rank > chosen.rank) {
      chosen = { rank, itag, lmt, xtags, isOpus, container };
    }
  }
  if (chosen === null) return null;

  const headers: Record<string, string> = {};
  if (profile.userAgent !== '') headers['User-Agent'] = profile.userAgent;
  if (profile.sendWebOrigin) {
    const origin = profile.webOrigin();
    headers['Origin'] = origin;
    headers['Referer'] = `${origin}/`;
  }

  const info = makeTrackInfo({
    identifier: meta.videoId,
    title: meta.title,
    author: meta.author,
    durationMs: meta.durationMs,
    isStream: meta.isLive,
    isSeekable: !meta.isLive,
    uri: meta.videoId === '' ? '' : watchUrl(meta.videoId),
    artworkUrl: meta.artworkUrl,
    source: TrackSource.YouTube,
    requester,
  });

  const parsedClientId = Number.parseInt(profile.headerClientId, 10);
  const sabr: SabrStreamConfig = {
    sabrUrl: sabrRaw,
    ustreamerConfig: ustreamerRaw,
    clientNameId: Number.isInteger(parsedClientId) && parsedClientId > 0 ? parsedClientId : 1,
    clientVersion: profile.clientVersion,
    poToken: poToken ?? null,
    itag: chosen.itag,
    lastModifiedMs: chosen.lmt,
    xtags: chosen.xtags,
  };

  return {
    info,
    streamUrl: sabrRaw,
    headers,
    isOpusPassthrough: chosen.isOpus,
    containerHint: chosen.container,
    client: profile.name,
    sabr,
  };
}

interface SelectedCiphered {
  rawUrl: string;
  encryptedSig: string | null;
  sigKey: string | null;
  isOpus: boolean;
  containerHint: string | null;
}

function selectBestCipheredFormat(formats: unknown[]): SelectedCiphered | null {
  let best: {
    tier: number;
    subRank: number;
    bitrate: number;
    selected: SelectedCiphered;
  } | null = null;

  for (const rawFmt of formats) {
    const fmt = asRecord(rawFmt);
    if (!fmt) continue;

    let rawUrl: string;
    let encryptedSig: string | null = null;
    let sigKey: string | null = null;

    const cipherVal = hasOwn(fmt, 'signatureCipher')
      ? fmt['signatureCipher']
      : fmt['cipher'];
    if (typeof cipherVal === 'string') {
      const u = queryParam(cipherVal, 'url');
      if (u === null || u === '') continue;
      rawUrl = u;
      const s = queryParam(cipherVal, 's');
      encryptedSig = s !== null && s !== '' ? s : null;
      const sp = queryParam(cipherVal, 'sp');
      sigKey = sp !== null && sp !== '' ? sp : null;
    } else {
      const u = asString(fmt['url']);
      if (u === null || u === '') continue;
      rawUrl = u;
    }

    const itag = asJsonU64(fmt['itag']) ?? 0;
    const mime = (asString(fmt['mimeType']) ?? '').toLowerCase();
    const bitrate = asJsonU64(fmt['bitrate']) ?? 0;
    const rank = formatRanking(itag, mime, rawUrl);
    if (!rank) continue;

    const candidate = {
      tier: rank.tier,
      subRank: rank.subRank,
      bitrate,
      selected: {
        rawUrl,
        encryptedSig,
        sigKey,
        isOpus: rank.isOpus,
        containerHint: rank.containerHint,
      },
    };
    if (
      best === null ||
      candidate.tier > best.tier ||
      (candidate.tier === best.tier &&
        (candidate.subRank > best.subRank ||
          (candidate.subRank === best.subRank && candidate.bitrate > best.bitrate)))
    ) {
      best = candidate;
    }
  }
  return best?.selected ?? null;
}

export interface CipheredAudioCandidate {
  rawUrl: string;
  encryptedSig: string | null;
  sigKey: string | null;
  resolved: ResolvedTrack;
}

/** Extracts the highest-ranked audio format that requires signature/n deciphering. */
export function extractBestCipheredAudio(
  json: unknown,
  clientUserAgent: string,
  requester: Snowflake | null = null,
): CipheredAudioCandidate | null {
  const root = asRecord(json) ?? {};
  const status = asString(pointer(root, 'playabilityStatus', 'status')) ?? 'UNKNOWN';
  if (status !== 'OK') return null;
  if (!hasOwn(root, 'streamingData') || root['streamingData'] === undefined) return null;

  const videoDetails = asRecord(root['videoDetails']) ?? {};
  const meta = videoMetadata(videoDetails);

  const streamingData = asRecord(root['streamingData']) ?? {};
  const adaptiveRaw = streamingData['adaptiveFormats'];
  const adaptive = Array.isArray(adaptiveRaw) ? adaptiveRaw : [];
  const muxedRaw = streamingData['formats'];
  const muxed = Array.isArray(muxedRaw) ? muxedRaw : [];

  const chosen =
    selectBestCipheredFormat(adaptive) ?? selectBestCipheredFormat(muxed);
  if (chosen === null) return null;

  const headers: Record<string, string> = {};
  if (clientUserAgent !== '') headers['User-Agent'] = clientUserAgent;

  const info = makeTrackInfo({
    identifier: meta.videoId,
    title: meta.title,
    author: meta.author,
    durationMs: meta.durationMs,
    isStream: meta.isLive,
    isSeekable: !meta.isLive,
    uri: meta.videoId === '' ? '' : watchUrl(meta.videoId),
    artworkUrl: meta.artworkUrl,
    source: TrackSource.YouTube,
    requester,
  });

  return {
    rawUrl: chosen.rawUrl,
    encryptedSig: chosen.encryptedSig,
    sigKey: chosen.sigKey,
    resolved: {
      info,
      streamUrl: chosen.rawUrl,
      headers,
      isOpusPassthrough: chosen.isOpus,
      containerHint: chosen.containerHint,
      client: null,
      sabr: null,
    },
  };
}

function isBotCheckResponse(json: unknown): boolean {
  const playability = pointer(json, 'playabilityStatus');
  const status = asString(pointer(playability, 'status')) ?? '';
  if (status !== 'LOGIN_REQUIRED') return false;
  const reason = (asString(pointer(playability, 'reason')) ?? '').toLowerCase();
  return (
    reason.includes('bot') ||
    reason.includes('automated') ||
    reason.includes('unusual traffic')
  );
}

function titleNeedsEnrichment(title: string): boolean {
  const trimmed = title.trim();
  return trimmed === '' || trimmed === YOUTUBE_FALLBACK_TITLE;
}

function authorNeedsEnrichment(author: string): boolean {
  const trimmed = author.trim();
  return trimmed === '' || trimmed === YOUTUBE_FALLBACK_AUTHOR;
}

function metadataNeedsEnrichment(info: TrackInfo): boolean {
  return titleNeedsEnrichment(info.title) || authorNeedsEnrichment(info.author);
}

/** Applies public oEmbed fields to a track whose metadata came back empty/generic. */
export function applyOembedMetadata(info: TrackInfo, payload: unknown): boolean {
  const rec = asRecord(payload);
  if (!rec) return false;
  let changed = false;
  if (titleNeedsEnrichment(info.title)) {
    const title = asString(rec['title'])?.trim();
    if (title !== undefined && title !== '') {
      info.title = title;
      changed = true;
    }
  }
  if (authorNeedsEnrichment(info.author)) {
    const author = asString(rec['author_name'])?.trim();
    if (author !== undefined && author !== '') {
      info.author = author;
      changed = true;
    }
  }
  if (info.artworkUrl === null) {
    const thumb = asString(rec['thumbnail_url'])?.trim();
    if (thumb !== undefined && thumb !== '') {
      info.artworkUrl = thumb;
      changed = true;
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// YouTubeSource
// ---------------------------------------------------------------------------

/** Source manager for YouTube videos, shorts, music, playlists, and searches via InnerTube. */
export class YouTubeSource implements SourceManager {
  readonly client: HttpClient;
  baseUrl: string = DEFAULT_INNERTUBE_BASE_URL;
  visitorData: string | null = null;
  playerClients: InnerTubeClientProfile[];
  oauthRefreshToken: string | null;
  oauthAccessToken: CachedOAuthToken | null = null;
  readonly oauthClientId: string;
  readonly oauthClientSecret: string;
  cipherUrl: string | null;
  cachedSts: CachedPlayerSts | null = null;
  localCipher: LocalCipherSolver;
  potProvider: import('./pot.js').PoTokenProvider;
  private readonly clientCooldowns = new Map<string, number>();

  static new(): YouTubeSource {
    return new YouTubeSource(buildHttpClient());
  }

  static withClient(client: HttpClient): YouTubeSource {
    return new YouTubeSource(client);
  }

  constructor(client: HttpClient) {
    this.client = client;
    const refreshRaw = process.env['YOUTUBE_OAUTH_REFRESH_TOKEN']?.trim();
    this.oauthRefreshToken = refreshRaw && refreshRaw !== '' ? refreshRaw : null;
    const cid = process.env['YOUTUBE_OAUTH_CLIENT_ID']?.trim();
    this.oauthClientId = cid && cid !== '' ? cid : DEFAULT_TV_OAUTH_CLIENT_ID;
    const secret = process.env['YOUTUBE_OAUTH_CLIENT_SECRET']?.trim();
    this.oauthClientSecret =
      secret && secret !== '' ? secret : DEFAULT_TV_OAUTH_CLIENT_SECRET;

    const cipherEnv = process.env['YOUTUBE_CIPHER_URL'];
    if (cipherEnv === undefined) {
      this.cipherUrl = DEFAULT_REMOTE_CIPHER_URL;
    } else {
      const t = cipherEnv.trim().replace(/\/+$/, '');
      const lower = t.toLowerCase();
      this.cipherUrl = t === '' || lower === 'off' || lower === 'none' ? null : t;
    }

    // Lazily-constructed provider/solver to avoid import cycles; PoTokenProvider is
    // initialized immediately through the helper below.
    this.localCipher = new LocalCipherSolver(client);
    this.potProvider = createPotProvider(client);
    this.playerClients = [...DEFAULT_PLAYER_CLIENTS];
  }

  /** Overrides the InnerTube API base URL (useful for tests against a mock HTTP server). */
  withBaseUrl(baseUrl: string): YouTubeSource {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    return this;
  }

  /** Overrides the InnerTube client fallback chain (empty list is ignored). */
  withPlayerClients(clients: InnerTubeClientProfile[]): YouTubeSource {
    if (clients.length > 0) this.playerClients = [...clients];
    return this;
  }

  /** Overrides or clears the remote cipher endpoint. */
  withCipherUrl(url: string | null): YouTubeSource {
    this.cipherUrl = url === null ? null : url.trim().replace(/\/+$/, '');
    return this;
  }

  withPotProvider(provider: import('./pot.js').PoTokenProvider): YouTubeSource {
    this.potProvider = provider;
    return this;
  }

  /** Seeds cached `(playerUrl, sts)` (used by tests and external warmers). */
  setCachedPlayerSts(playerUrl: string, sts: number): void {
    this.cachedSts = { playerUrl, sts, fetchedAtMs: Date.now() };
  }

  /** Seeds an OAuth access token directly (used by tests and external token brokers). */
  setOauthAccessToken(accessToken: string, expiresInSecs = 3600): void {
    this.oauthAccessToken = {
      accessToken,
      expiresAtMs: Date.now() + Math.max(0, expiresInSecs - 60) * 1000,
    };
  }

  /** Pre-populates cached `visitorData`. */
  setVisitorData(visitorData: string): void {
    this.visitorData = visitorData;
  }

  /** Sets or updates the OAuth2 refresh token at runtime. */
  setOauthRefreshToken(token: string | null): void {
    this.oauthRefreshToken = token !== null && token.trim() !== '' ? token : null;
    this.oauthAccessToken = null;
  }

  /**
   * Pre-warms OAuth access token, visitorData, local BotGuard `poToken` minter, and the
   * local `base.js` cipher + `sts` solver concurrently.
   */
  async warmup(): Promise<void> {
    if (this.baseUrl !== DEFAULT_INNERTUBE_BASE_URL) return;
    const [oauth, visitor, cipherRes, potRes] = await Promise.all([
      this.getOauthAccessToken(),
      this.getOrFetchVisitorData(),
      this.localCipher.warmup().then(
        () => null,
        (e: unknown) => errorMessage(e),
      ),
      this.potProvider.warmup().then(
        () => null,
        (e: unknown) => errorMessage(e),
      ),
    ]);
    void oauth;
    void cipherRes;
    void potRes;
    if (visitor !== null) {
      await this.potProvider.getPoTokenWithWorker(visitor, true);
    }
  }

  /** Starts Google's TV Limited-Input Device OAuth2 login flow (`?ytlogin`). */
  async startDeviceLogin(): Promise<YouTubeDeviceCode> {
    const formBody = encodeForm([
      ['client_id', this.oauthClientId],
      [
        'scope',
        'http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content',
      ],
    ]);
    let resp;
    try {
      resp = await this.client.request('https://oauth2.googleapis.com/device/code', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formBody,
      });
    } catch (e) {
      throw EngineError.http(`OAuth device code request failed: ${errorMessage(e)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw EngineError.source(
        `YouTube OAuth device code failed (${resp.status}): ${resp.text()}`,
      );
    }
    let json: unknown;
    try {
      json = resp.json<unknown>();
    } catch (e) {
      throw EngineError.http(`invalid OAuth device JSON: ${errorMessage(e)}`);
    }
    const rec = asRecord(json) ?? {};
    return {
      deviceCode: asString(rec['device_code']) ?? '',
      userCode: asString(rec['user_code']) ?? '',
      verificationUrl: asString(rec['verification_url']) ?? 'https://www.google.com/device',
      expiresInSecs: asJsonU64(rec['expires_in']) ?? 1800,
      intervalSecs: asJsonU64(rec['interval']) ?? 5,
    };
  }

  /** Polls Google's OAuth2 token endpoint for completion of `startDeviceLogin()`. */
  async pollDeviceToken(deviceCode: string): Promise<string | null> {
    const formBody = encodeForm([
      ['client_id', this.oauthClientId],
      ['client_secret', this.oauthClientSecret],
      ['code', deviceCode],
      ['grant_type', 'http://oauth.net/grant_type/device/1.0'],
    ]);
    let resp;
    try {
      resp = await this.client.request('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formBody,
      });
    } catch (e) {
      throw EngineError.http(`OAuth device poll failed: ${errorMessage(e)}`);
    }
    let json: unknown;
    try {
      json = resp.json<unknown>();
    } catch (e) {
      throw EngineError.http(`invalid OAuth token JSON: ${errorMessage(e)}`);
    }
    const rec = asRecord(json) ?? {};
    const refresh = asString(rec['refresh_token']);
    if (refresh !== null) {
      const access = asString(rec['access_token']) ?? '';
      const expiresIn = asJsonU64(rec['expires_in']) ?? 3600;
      this.oauthRefreshToken = refresh;
      if (access !== '') {
        this.oauthAccessToken = {
          accessToken: access,
          expiresAtMs: Date.now() + Math.max(0, expiresIn - 60) * 1000,
        };
      }
      return refresh;
    }
    const err = asString(rec['error']) ?? '';
    if (err === 'authorization_pending' || err === 'slow_down') return null;
    const description = asString(rec['error_description']) ?? err;
    throw EngineError.source(`YouTube OAuth device login error: ${description}`);
  }

  private async getOauthAccessToken(): Promise<string | null> {
    const refresh = this.oauthRefreshToken;
    if (refresh === null) return null;
    if (this.oauthAccessToken !== null && Date.now() < this.oauthAccessToken.expiresAtMs) {
      return this.oauthAccessToken.accessToken;
    }
    const formBody = encodeForm([
      ['client_id', this.oauthClientId],
      ['client_secret', this.oauthClientSecret],
      ['refresh_token', refresh],
      ['grant_type', 'refresh_token'],
    ]);
    let resp;
    try {
      resp = await this.client.request('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formBody,
      });
    } catch {
      return null;
    }
    if (resp.status < 200 || resp.status >= 300) return null;
    let json: unknown;
    try {
      json = resp.json<unknown>();
    } catch {
      return null;
    }
    const rec = asRecord(json) ?? {};
    const access = asString(rec['access_token']);
    if (access === null) return null;
    const expiresIn = asJsonU64(rec['expires_in']) ?? 3600;
    this.oauthAccessToken = {
      accessToken: access,
      expiresAtMs: Date.now() + Math.max(0, expiresIn - 60) * 1000,
    };
    return access;
  }

  async getPlayerSts(): Promise<[playerUrl: string, sts: number] | null> {
    if (
      this.cachedSts !== null &&
      Date.now() - this.cachedSts.fetchedAtMs < PLAYER_STS_TTL_MS
    ) {
      return [this.cachedSts.playerUrl, this.cachedSts.sts];
    }

    const local = await this.localCipher.getPlayerSts();
    if (local !== null) {
      this.cachedSts = {
        playerUrl: local[0],
        sts: local[1],
        fetchedAtMs: Date.now(),
      };
      return local;
    }

    let iframeBody: string;
    try {
      const resp = await this.client.request('https://www.youtube.com/iframe_api', {
        method: 'GET',
        headers: { 'user-agent': DEFAULT_USER_AGENT },
      });
      iframeBody = resp.text();
    } catch {
      return null;
    }
    const playerId = extractPlayerIdFromIframe(iframeBody);
    if (playerId === null) return null;
    const playerUrl = `https://www.youtube.com/s/player/${playerId}/player_ias.vflset/en_US/base.js`;

    let sts: number | null = null;
    if (this.cipherUrl !== null) {
      try {
        const stsResp = await this.client.request(`${this.cipherUrl}/get_sts`, {
          method: 'POST',
          headers: {
            'user-agent': 'rust-music-engine',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ player_url: playerUrl }),
        });
        if (stsResp.status >= 200 && stsResp.status < 300) {
          const stsJson = asRecord(stsResp.json<unknown>());
          if (stsJson) sts = parseU64StringOrNumber(stsJson['sts']);
        }
      } catch {
        sts = null;
      }
    }

    if (sts === null) {
      try {
        const jsResp = await this.client.request(playerUrl, {
          method: 'GET',
          headers: { 'user-agent': DEFAULT_USER_AGENT },
        });
        if (jsResp.status >= 200 && jsResp.status < 300) {
          sts = extractStsFromPlayerJs(jsResp.text());
        }
      } catch {
        sts = null;
      }
    }

    if (sts === null) return null;
    this.cachedSts = { playerUrl, sts, fetchedAtMs: Date.now() };
    return [playerUrl, sts];
  }

  async resolveCipherUrl(
    streamUrl: string,
    encryptedSignature: string | null,
    signatureKey: string | null,
  ): Promise<string> {
    if (this.baseUrl === DEFAULT_INNERTUBE_BASE_URL) {
      try {
        return await this.localCipher.resolveUrl(
          streamUrl,
          encryptedSignature,
          signatureKey,
        );
      } catch {
        // fall through to remote cipher
      }
    }
    return this.resolveWithRemoteCipher(streamUrl, encryptedSignature, signatureKey);
  }

  private async resolveWithRemoteCipher(
    streamUrl: string,
    encryptedSignature: string | null,
    signatureKey: string | null,
  ): Promise<string> {
    const cipherBase = this.cipherUrl;
    if (cipherBase === null) {
      throw EngineError.source('remote cipher is disabled');
    }
    const stsInfo = await this.getPlayerSts();
    if (stsInfo === null) {
      throw EngineError.source('failed to obtain YouTube player URL for remote cipher');
    }
    const [playerUrl] = stsInfo;

    const payload: Record<string, unknown> = {
      stream_url: streamUrl,
      player_url: playerUrl,
    };
    if (encryptedSignature !== null) payload['encrypted_signature'] = encryptedSignature;
    if (signatureKey !== null) payload['signature_key'] = signatureKey;

    let resp;
    try {
      resp = await this.client.request(`${cipherBase}/resolve_url`, {
        method: 'POST',
        headers: {
          'user-agent': 'rust-music-engine',
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      throw EngineError.http(`remote cipher request failed: ${errorMessage(e)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw EngineError.http(`remote cipher returned status ${resp.status}`);
    }
    let json: unknown;
    try {
      json = resp.json<unknown>();
    } catch (e) {
      throw EngineError.http(`invalid remote cipher JSON: ${errorMessage(e)}`);
    }
    const resolved = asString(pointer(json, 'resolved_url'));
    if (resolved === null) {
      throw EngineError.source('remote cipher response missing resolved_url');
    }
    return resolved;
  }

  private async getOrFetchVisitorData(): Promise<string | null> {
    if (this.visitorData !== null) return this.visitorData;
    const visitorUrl = `${this.baseUrl}/youtubei/v1/visitor_id?prettyPrint=false`;
    const body = { context: CLIENT_WEB.buildContext(null) };
    let resp;
    try {
      resp = await this.client.request(visitorUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': CLIENT_WEB.userAgent,
          'x-youtube-client-name': CLIENT_WEB.headerClientId,
          'x-youtube-client-version': CLIENT_WEB.clientVersion,
        },
        body: JSON.stringify(body),
      });
    } catch {
      return null;
    }
    if (resp.status < 200 || resp.status >= 300) return null;
    let json: unknown;
    try {
      json = resp.json<unknown>();
    } catch {
      return null;
    }
    const extracted =
      asString(pointer(json, 'responseContext', 'visitorData')) ??
      asString(pointer(json, 'visitorData'));
    if (extracted === null) return null;
    if (this.visitorData !== null) return this.visitorData;
    this.visitorData = extracted;
    return extracted;
  }

  private async postInnertube(
    endpoint: string,
    profile: InnerTubeClientProfile,
    body: unknown,
    visitorData: string | null,
  ): Promise<unknown> {
    return this.postInnertubeAuth(endpoint, profile, body, visitorData, null);
  }

  private async postInnertubeAuth(
    endpoint: string,
    profile: InnerTubeClientProfile,
    body: unknown,
    visitorData: string | null,
    bearerToken: string | null,
  ): Promise<unknown> {
    const effectiveBase =
      this.baseUrl === DEFAULT_INNERTUBE_BASE_URL
        ? (profile.baseUrlOverride ?? this.baseUrl)
        : this.baseUrl;
    const url = `${effectiveBase}/youtubei/v1/${endpoint}?prettyPrint=false`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': profile.userAgent,
      'x-youtube-client-name': profile.headerClientId,
      'x-youtube-client-version': profile.clientVersion,
    };
    if (profile.sendWebOrigin) headers['origin'] = profile.webOrigin();
    if (visitorData !== null && visitorData !== '') {
      headers['x-goog-visitor-id'] = visitorData;
    }
    if (bearerToken !== null && bearerToken !== '') {
      headers['authorization'] = `Bearer ${bearerToken}`;
    }

    let resp;
    try {
      resp = await this.client.request(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw EngineError.http(`InnerTube ${endpoint} request failed: ${errorMessage(e)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw EngineError.http(
        `InnerTube ${endpoint} returned status ${resp.status} for client ${profile.name}`,
      );
    }
    let json: unknown;
    try {
      json = resp.json<unknown>();
    } catch (e) {
      throw EngineError.http(`invalid InnerTube ${endpoint} JSON: ${errorMessage(e)}`);
    }

    if (profile.useWebVisitorData) {
      const vd = asString(pointer(json, 'responseContext', 'visitorData'));
      if (vd !== null && vd !== '' && this.visitorData === null) {
        this.visitorData = vd;
      }
    }
    return json;
  }

  private async fetchOembedMetadata(videoId: string): Promise<unknown | null> {
    const watch = watchUrl(videoId);
    const endpoint = `${this.baseUrl.replace(/\/+$/, '')}/oembed?url=${percentEncode(watch)}&format=json`;
    let resp;
    try {
      resp = await this.client.request(endpoint, {
        method: 'GET',
        timeoutMs: OEMBED_METADATA_TIMEOUT_MS,
      });
    } catch {
      return null;
    }
    if (resp.status < 200 || resp.status >= 300) return null;
    try {
      return resp.json<unknown>();
    } catch {
      return null;
    }
  }

  private async enrichMissingMetadata(resolved: ResolvedTrack, videoId: string): Promise<void> {
    if (!metadataNeedsEnrichment(resolved.info)) return;
    const lookupId =
      resolved.info.identifier.trim() === '' ? videoId : resolved.info.identifier;
    const metadata = await this.fetchOembedMetadata(lookupId);
    if (metadata === null) return;
    applyOembedMetadata(resolved.info, metadata);
  }

  /** Resolves a YouTube video ID using the multi-client `/youtubei/v1/player` fallback chain. */
  async resolveVideoId(videoId: string, requester: Snowflake | null): Promise<ResolvedTrack> {
    const liveFeatures = this.baseUrl === DEFAULT_INNERTUBE_BASE_URL;
    return this.resolveVideoIdInner(videoId, requester, liveFeatures);
  }

  /** Core multi-client resolver; `isLiveYoutube` enables live-only OAuth/POT/STS features. */
  async resolveVideoIdInner(
    videoId: string,
    requester: Snowflake | null,
    isLiveYoutube: boolean,
  ): Promise<ResolvedTrack> {
    let webVisitorData: string | null = null;
    const failures: string[] = [];

    let oauthToken: string | null;
    let poToken: string | null;
    let cachedSts: number | null = null;
    if (isLiveYoutube) {
      const [oauth, pot, stsPair] = await Promise.all([
        this.getOauthAccessToken(),
        this.potProvider.getPoTokenWithWorker(videoId, true),
        this.getPlayerSts(),
      ]);
      oauthToken = oauth;
      poToken = pot;
      cachedSts = stsPair !== null ? stsPair[1] : null;
    } else {
      oauthToken = await this.getOauthAccessToken();
      poToken = await this.potProvider.getPoTokenWithWorker(videoId, false);
    }

    const usingDefaultClients =
      this.playerClients.length === DEFAULT_PLAYER_CLIENTS.length &&
      this.playerClients.every((c, i) => c.name === DEFAULT_PLAYER_CLIENTS[i]!.name);
    const hasConfiguredTv = this.playerClients.some(
      (c) => c.clientName === CLIENT_TV_EMBEDDED.clientName,
    );

    const orderedClients: InnerTubeClientProfile[] = [];
    for (const c of this.playerClients) {
      if (isLiveYoutube && c.clientName === CLIENT_TV_EMBEDDED.clientName) continue;
      orderedClients.push(c);
    }
    if (
      isLiveYoutube &&
      usingDefaultClients &&
      !orderedClients.some((c) => c.name === CLIENT_WEB_REMIX.name)
    ) {
      orderedClients.push(CLIENT_WEB_REMIX);
    }
    if (
      isLiveYoutube &&
      (oauthToken !== null || hasConfiguredTv) &&
      !orderedClients.some((c) => c.clientName === CLIENT_TV_EMBEDDED.clientName)
    ) {
      orderedClients.push(CLIENT_TV_EMBEDDED);
    }

    const now = Date.now();
    const cooledSnapshot = new Map(this.clientCooldowns);

    for (const profile of orderedClients) {
      const until = cooledSnapshot.get(profile.name);
      if (until !== undefined && now < until) {
        failures.push(`${profile.name}: skipped (cooldown)`);
        continue;
      }

      let clientVisitorData: string | null = null;
      if (profile.useWebVisitorData) {
        if (webVisitorData === null) {
          webVisitorData = await this.getOrFetchVisitorData();
        }
        clientVisitorData = webVisitorData;
      }

      const bearer =
        profile.clientName === 'TVHTML5' ? oauthToken : null;

      const bodyMap: Record<string, unknown> = {
        context: profile.buildContext(clientVisitorData),
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      };

      let profilePot: string | null = null;
      if (profile.sendWebOrigin && isLiveYoutube) {
        if (cachedSts === null) {
          const pair = await this.getPlayerSts();
          if (pair !== null) cachedSts = pair[1];
        }
        if (cachedSts !== null) {
          bodyMap['playbackContext'] = {
            contentPlaybackContext: {
              html5Preference: 'HTML5_PREF_WANTS',
              signatureTimestamp: cachedSts,
            },
          };
        }
        const sessionPot =
          clientVisitorData !== null
            ? await this.potProvider.getPoTokenWithWorker(clientVisitorData, true)
            : poToken;
        if (sessionPot !== null) {
          bodyMap['serviceIntegrityDimensions'] = { poToken: sessionPot };
        }
        profilePot = sessionPot;
      }
      const effectivePot = profile.sendWebOrigin
        ? (profilePot ?? poToken)
        : poToken;
      const body = bodyMap;

      let json: unknown;
      try {
        json = await this.postInnertubeAuth(
          'player',
          profile,
          body,
          clientVisitorData,
          bearer,
        );
      } catch (err) {
        const errStr = errorMessage(err);
        if (errStr.includes('status 429')) {
          this.clientCooldowns.set(profile.name, Date.now() + RATE_LIMIT_COOLDOWN_MS);
        }
        failures.push(`${profile.name}: ${errStr}`);
        continue;
      }

      let parsed: ResolvedTrack;
      try {
        let resolved: ResolvedTrack;
        try {
          resolved = parsePlayerResponse(json, profile.userAgent, requester);
          if (profile.sendWebOrigin && resolved.streamUrl.includes('&n=')) {
            try {
              resolved.streamUrl = await this.resolveCipherUrl(
                resolved.streamUrl,
                null,
                null,
              );
            } catch {
              // keep original stream URL when n-deciphering fails
            }
          }
        } catch (directErr) {
          const ciphered = extractBestCipheredAudio(json, profile.userAgent, requester);
          if (ciphered !== null) {
            try {
              const decipheredUrl = await this.resolveCipherUrl(
                ciphered.rawUrl,
                ciphered.encryptedSig,
                ciphered.sigKey,
              );
              resolved = ciphered.resolved;
              resolved.streamUrl = decipheredUrl;
            } catch (cipherErr) {
              const sabr = extractSabrCandidate(json, profile, effectivePot, requester);
              if (sabr !== null) resolved = sabr;
              else throw cipherErr;
            }
          } else {
            const sabr = extractSabrCandidate(json, profile, effectivePot, requester);
            if (sabr !== null) resolved = sabr;
            else throw directErr;
          }
        }
        parsed = resolved;
      } catch (err) {
        if (isBotCheckResponse(json)) {
          this.clientCooldowns.set(profile.name, Date.now() + BOT_CHECK_COOLDOWN_MS);
        }
        failures.push(`${profile.name}: ${errorMessage(err)}`);
        continue;
      }

      // Success post-processing.
      if (profile.sendWebOrigin && (parsed.sabr === null || parsed.sabr === undefined)) {
        const origin = profile.webOrigin();
        if (!hasOwn(parsed.headers, 'Origin')) parsed.headers['Origin'] = origin;
        if (!hasOwn(parsed.headers, 'Referer')) parsed.headers['Referer'] = `${origin}/`;
      }
      if (
        (parsed.sabr === null || parsed.sabr === undefined) &&
        profile.sendWebOrigin &&
        effectivePot !== null &&
        parsed.containerHint !== 'hls'
      ) {
        parsed.streamUrl = appendPotQueryParam(parsed.streamUrl, effectivePot);
      }
      if (parsed.info.identifier === '') parsed.info.identifier = videoId;
      if (parsed.info.uri === '') parsed.info.uri = watchUrl(videoId);
      parsed.client = profile.name;
      await this.enrichMissingMetadata(parsed, videoId);
      return parsed;
    }

    throw EngineError.source(
      `all YouTube InnerTube clients failed for '${videoId}': [${failures.join('; ')}]`,
    );
  }

  /** Searches YouTube via `/youtubei/v1/search`. */
  async search(query: string, requester: Snowflake | null): Promise<LoadResult> {
    const trimmed = query.trim();
    if (trimmed === '') return LoadResult.empty();
    const visitor = await this.getOrFetchVisitorData();
    const body = {
      context: CLIENT_WEB.buildContext(visitor),
      query: trimmed,
      params: 'EgIQAQ%3D%3D',
    };
    const json = await this.postInnertube('search', CLIENT_WEB, body, visitor);
    const tracks = parseSearchResponse(json, requester);
    return tracks.length === 0 ? LoadResult.empty() : LoadResult.search(tracks);
  }

  /** Loads a YouTube playlist via `/youtubei/v1/browse` (`VL<id>`) with `/next` fallback. */
  async loadPlaylist(playlistId: string, requester: Snowflake | null): Promise<LoadResult> {
    const visitor = await this.getOrFetchVisitorData();
    const browseId = playlistId.startsWith('VL') ? playlistId : `VL${playlistId}`;
    const browseBody = {
      context: CLIENT_WEB.buildContext(visitor),
      browseId,
    };
    try {
      const browseJson = await this.postInnertube(
        'browse',
        CLIENT_WEB,
        browseBody,
        visitor,
      );
      const playlist = parsePlaylistResponse(browseJson, requester);
      if (playlist.tracks.length > 0) return LoadResult.playlist(playlist);
    } catch {
      // fall through to /next
    }

    const nextBody = {
      context: CLIENT_WEB.buildContext(visitor),
      playlistId,
    };
    const nextJson = await this.postInnertube('next', CLIENT_WEB, nextBody, visitor);
    const playlist = parsePlaylistResponse(nextJson, requester);
    return playlist.tracks.length === 0
      ? LoadResult.empty()
      : LoadResult.playlist(playlist);
  }

  name(): string {
    return 'youtube';
  }

  canHandle(query: string): boolean {
    const trimmed = query.trim();
    return stripYtsearchPrefix(trimmed) !== null || parseYoutubeUrl(trimmed) !== null;
  }

  async load(query: string, requester: Snowflake | null): Promise<LoadResult> {
    const trimmed = query.trim();
    const target = parseYoutubeInput(trimmed);
    if (target === null) {
      throw EngineError.source(`YouTube source cannot handle URL: ${trimmed}`);
    }
    if (target.kind === 'Video') {
      return LoadResult.track(await this.resolveVideoId(target.videoId, requester));
    }
    if (target.kind === 'Playlist') {
      return this.loadPlaylist(target.playlistId, requester);
    }
    return this.search(target.query, requester);
  }

  async resolveTrack(info: TrackInfo): Promise<ResolvedTrack> {
    let videoId: string | null = null;
    const parsed = parseYoutubeUrl(info.uri);
    if (parsed !== null && parsed.kind === 'Video') {
      videoId = parsed.videoId;
    } else if (info.identifier !== '' && !info.identifier.includes('/')) {
      videoId = info.identifier;
    }
    if (videoId === null) {
      throw EngineError.source(`cannot extract YouTube video ID from track '${info.uri}'`);
    }

    const resolved = await this.resolveVideoId(videoId, info.requester);
    if (titleNeedsEnrichment(resolved.info.title) && !titleNeedsEnrichment(info.title)) {
      resolved.info.title = info.title;
    }
    if (authorNeedsEnrichment(resolved.info.author) && !authorNeedsEnrichment(info.author)) {
      resolved.info.author = info.author;
    }
    if (resolved.info.artworkUrl === null) {
      resolved.info.artworkUrl = info.artworkUrl;
    }
    return resolved;
  }
}

// Imported lazily to keep module initialization order simple.
import { PoTokenProvider, appendPotQueryParam } from './pot.js';

function createPotProvider(client: HttpClient): import('./pot.js').PoTokenProvider {
  return new PoTokenProvider(client);
}

export { extractPlayerIdFromIframe, extractStsFromPlayerJs };
