import { EngineError, errorMessage } from '../core-types/error.js';
import type { Snowflake } from '../core-types/id.js';
import {
  LoadResult,
  TrackSource,
  makeTrackInfo,
  type PlaylistData,
  type ResolvedTrack,
  type TrackInfo,
} from '../core-types/track.js';
import { buildHttpClient, type HttpClient } from '../http/client.js';
import type { SourceManager } from './direct.js';
import { inferAudioFormat, parseHttpUrl, percentEncode } from './util.js';

const DEFAULT_SC_WEB_URL = 'https://soundcloud.com';
const DEFAULT_SC_API_V2_URL = 'https://api-v2.soundcloud.com';

export interface ScUser {
  username: string | null;
  avatarUrl: string | null;
}

export interface ScTranscodingFormat {
  protocol: string;
  mimeType: string;
}

export interface ScTranscoding {
  url: string;
  preset: string | null;
  format: ScTranscodingFormat;
}

export interface ScMedia {
  transcodings: ScTranscoding[];
}

export interface ScTrack {
  id: number;
  title: string | null;
  permalinkUrl: string | null;
  duration: number | null;
  artworkUrl: string | null;
  trackAuthorization: string | null;
  user: ScUser | null;
  media: ScMedia;
}

function asciiLower(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out += c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : s[i]!;
  }
  return out;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function optString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function jsonError(detail: string): EngineError {
  return EngineError.json(detail);
}

function normalizeScTranscoding(raw: unknown): ScTranscoding {
  const rec = asRecord(raw);
  if (!rec) throw jsonError('invalid SoundCloud transcoding object');
  const url = rec['url'];
  if (typeof url !== 'string') throw jsonError('missing field `url`');
  const fmt = asRecord(rec['format']);
  if (!fmt) throw jsonError('missing field `format`');
  const protocol = fmt['protocol'];
  const mimeType = fmt['mime_type'] ?? fmt['mimeType'];
  if (typeof protocol !== 'string') throw jsonError('missing field `protocol`');
  if (typeof mimeType !== 'string') throw jsonError('missing field `mime_type`');
  return {
    url,
    preset: optString(rec['preset']),
    format: { protocol, mimeType },
  };
}

function normalizeScTrack(raw: unknown): ScTrack {
  const rec = asRecord(raw);
  if (!rec) throw jsonError('invalid SoundCloud track object');
  const idRaw = rec['id'];
  const id =
    typeof idRaw === 'number' && Number.isFinite(idRaw)
      ? idRaw
      : typeof idRaw === 'string' && /^\d+$/.test(idRaw)
        ? Number(idRaw)
        : null;
  if (id === null) throw jsonError('missing field `id`');
  const durationRaw = rec['duration'];
  const duration =
    typeof durationRaw === 'number' && Number.isFinite(durationRaw) ? durationRaw : null;
  const userRaw = asRecord(rec['user']);
  const user: ScUser | null = userRaw
    ? { username: optString(userRaw['username']), avatarUrl: optString(userRaw['avatar_url']) }
    : null;
  const mediaRaw = asRecord(rec['media']);
  let transcodings: ScTranscoding[] = [];
  if (mediaRaw && mediaRaw['transcodings'] !== undefined && mediaRaw['transcodings'] !== null) {
    if (!Array.isArray(mediaRaw['transcodings'])) throw jsonError('invalid media.transcodings');
    transcodings = mediaRaw['transcodings'].map(normalizeScTranscoding);
  }
  return {
    id,
    title: optString(rec['title']),
    permalinkUrl: optString(rec['permalink_url'] ?? rec['permalinkUrl']),
    duration,
    artworkUrl: optString(rec['artwork_url'] ?? rec['artworkUrl']),
    trackAuthorization: optString(rec['track_authorization'] ?? rec['trackAuthorization']),
    user,
    media: { transcodings },
  };
}

/** Converts a normalized SoundCloud track into TrackInfo. */
export function scTrackIntoInfo(track: ScTrack, requester: Snowflake | null): TrackInfo {
  const username = track.user?.username;
  const author = username !== null && username !== undefined && username !== '' ? username : 'SoundCloud';

  const rawArtwork = track.artworkUrl ?? track.user?.avatarUrl ?? null;
  const artworkUrl = rawArtwork !== null ? rawArtwork.replaceAll('-large.', '-t500x500.') : null;

  const uri =
    track.permalinkUrl !== null
      ? track.permalinkUrl
      : `https://api.soundcloud.com/tracks/${track.id}`;

  return makeTrackInfo({
    identifier: String(track.id),
    title: track.title !== null ? track.title : `Track ${track.id}`,
    author,
    durationMs: track.duration,
    isStream: false,
    isSeekable: true,
    uri,
    artworkUrl,
    source: TrackSource.SoundCloud,
    requester,
  });
}

/** Returns the inner search query if `input` starts with `scsearch:` (case-insensitive). */
export function stripScsearchPrefix(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length < 9) return null;
  if (trimmed.slice(0, 9).toLowerCase() === 'scsearch:') {
    return trimmed.slice(9).trim();
  }
  return null;
}

/** Returns true if `url` is a SoundCloud track, set, or short-link URL. */
export function isSoundcloudUrl(url: string): boolean {
  const parsed = parseHttpUrl(url);
  if (!parsed) return false;
  const host = parsed.host.toLowerCase();
  return (
    host === 'soundcloud.com' ||
    host === 'www.soundcloud.com' ||
    host === 'm.soundcloud.com' ||
    host === 'on.soundcloud.com'
  );
}

/** Extracts `<script ... src="...">` URLs from SoundCloud HTML. */
export function extractScriptUrls(html: string): string[] {
  const urls: string[] = [];
  const lower = asciiLower(html);
  let cursor = 0;

  for (;;) {
    const relIdx = lower.indexOf('<script', cursor);
    if (relIdx < 0) break;
    const tagStart = relIdx;
    const relEnd = html.indexOf('>', tagStart);
    if (relEnd < 0) break;
    const tagLower = lower.slice(tagStart, relEnd + 1);

    const srcPos = tagLower.indexOf('src=');
    if (srcPos >= 0) {
      const afterEq = tagLower.slice(srcPos + 4);
      const trimmed = afterEq.trimStart();
      const quote = trimmed[0];
      if (quote === '"' || quote === "'") {
        const endQ = trimmed.indexOf(quote, 1);
        if (endQ > 0) {
          const src = trimmed.slice(1, endQ);
          if (src.includes('.js')) urls.push(src);
        }
      }
    }
    cursor = relEnd + 1;
  }
  return urls;
}

/** Extracts a public SoundCloud `client_id` token from a SoundCloud JS asset bundle. */
export function extractClientIdFromJs(js: string): string | null {
  const patterns = ['client_id:"', "client_id:'", 'client_id=', 'client_id":"'];
  for (const pattern of patterns) {
    let searchFrom = 0;
    for (;;) {
      const pos = js.indexOf(pattern, searchFrom);
      if (pos < 0) break;
      const valStart = pos + pattern.length;
      let end = valStart;
      while (end < js.length && /[A-Za-z0-9_-]/.test(js[end]!)) end++;
      const token = js.slice(valStart, end);
      if (token.length >= 16 && token.length <= 64) return token;
      searchFrom = valStart;
    }
  }
  return null;
}

/** Parses SoundCloud `/search/tracks` JSON into a list of TrackInfo. */
export function parseSearchTracksJson(
  value: unknown,
  requester: Snowflake | null = null,
): TrackInfo[] {
  const rec = asRecord(value);
  if (!rec) throw jsonError('invalid SoundCloud search response');
  const rawCollection = rec['collection'];
  if (rawCollection === undefined || rawCollection === null) return [];
  if (!Array.isArray(rawCollection)) throw jsonError('invalid type: expected a sequence');
  return rawCollection
    .map(normalizeScTrack)
    .filter((t) => t.title !== null)
    .map((t) => scTrackIntoInfo(t, requester));
}

function transcodingScore(t: ScTranscoding): number {
  const mime = asciiLower(t.format.mimeType);
  const preset = asciiLower(t.preset ?? '');
  const protocol = asciiLower(t.format.protocol);

  const isOpus = mime.includes('opus') || preset.includes('opus');
  const isMp3 = mime.includes('mpeg') || mime.includes('mp3') || preset.includes('mp3');
  const isProgressive = protocol === 'progressive';
  const isHls = protocol === 'hls';

  if (isOpus && isProgressive) return 60;
  if (isOpus && isHls) return 50;
  if (isMp3 && isProgressive) return 40;
  if (isMp3 && isHls) return 30;
  if (isProgressive) return 20;
  if (isHls) return 10;
  return 1;
}

/**
 * Selects the highest-priority SoundCloud transcoding:
 * Opus progressive > Opus HLS > MP3 progressive > MP3 HLS > other progressive > other HLS.
 */
export function selectBestTranscoding(transcodings: ScTranscoding[]): ScTranscoding | null {
  let best: ScTranscoding | null = null;
  let bestScore = -1;
  for (const t of transcodings) {
    const score = transcodingScore(t);
    if (score >= bestScore) {
      best = t;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Orders transcodings by descending priority while keeping the API order for equal scores.
 * Unlike `selectBestTranscoding`, used as a fallback chain when a transcoding endpoint is
 * unavailable for a specific track (e.g. SoundCloud returns 404 for `audio/mpegurl` `abr_sq`).
 */
export function rankTranscodings(transcodings: ScTranscoding[]): ScTranscoding[] {
  return transcodings
    .map((transcoding, index) => ({ transcoding, index, score: transcodingScore(transcoding) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.transcoding);
}

function classifyTranscoding(t: ScTranscoding, streamUrl: string): [string | null, boolean] {
  const protocol = asciiLower(t.format.protocol);
  if (protocol === 'hls') return ['hls', false];
  const mime = asciiLower(t.format.mimeType);
  const preset = asciiLower(t.preset ?? '');
  if (mime.includes('opus') || preset.includes('opus')) {
    return [mime.includes('webm') ? 'webm' : 'ogg', true];
  }
  if (mime.includes('mpeg') || mime.includes('mp3') || preset.includes('mp3')) {
    return ['mp3', false];
  }
  return inferAudioFormat(t.format.mimeType, streamUrl);
}

function formatLoadResultForError(result: LoadResult): string {
  switch (result.kind) {
    case 'Empty':
      return 'Empty';
    case 'Search':
      return `Search(${result.tracks.length} tracks)`;
    case 'Playlist':
      return `Playlist(${JSON.stringify(result.playlist.name)})`;
    case 'Track':
      return `Track(${JSON.stringify(result.track.info.title)})`;
    case 'Error':
      return `Error(${JSON.stringify(result.message)})`;
  }
}

/** Source manager for SoundCloud tracks, playlists/sets, and `scsearch:` queries. */
export class SoundCloudSource implements SourceManager {
  readonly client: HttpClient;
  private clientId: string | null;
  private webBaseUrl = DEFAULT_SC_WEB_URL;
  private apiBaseUrl = DEFAULT_SC_API_V2_URL;

  constructor(client: HttpClient) {
    this.client = client;
    const envId = process.env['SOUNDCLOUD_CLIENT_ID']?.trim();
    this.clientId = envId && envId !== '' ? envId : null;
  }

  static new(): SoundCloudSource {
    return new SoundCloudSource(buildHttpClient());
  }

  static withClient(client: HttpClient): SoundCloudSource {
    return new SoundCloudSource(client);
  }

  /** Overrides the SoundCloud web and API v2 base URLs (useful for tests against mock servers). */
  withBaseUrls(webBaseUrl: string, apiBaseUrl: string): SoundCloudSource {
    this.webBaseUrl = webBaseUrl.replace(/\/+$/, '');
    this.apiBaseUrl = apiBaseUrl.replace(/\/+$/, '');
    return this;
  }

  /** Pre-populates the cached SoundCloud `client_id`. */
  setClientId(clientId: string): void {
    this.clientId = clientId;
  }

  /** Returns the cached/env client ID or discovers one from SoundCloud's public web assets. */
  async getOrDiscoverClientId(): Promise<string> {
    if (this.clientId !== null) return this.clientId;
    const envId = process.env['SOUNDCLOUD_CLIENT_ID']?.trim();
    if (envId && envId !== '') {
      this.clientId = envId;
      return envId;
    }
    return this.discoverAndCacheClientId();
  }

  private invalidateClientId(): void {
    this.clientId = null;
  }

  private async discoverAndCacheClientId(): Promise<string> {
    let html: string;
    try {
      const resp = await this.client.request(this.webBaseUrl, { method: 'GET' });
      if (resp.status < 200 || resp.status >= 300) {
        throw EngineError.http(`SoundCloud homepage returned error: HTTP status ${resp.status}`);
      }
      html = resp.text();
    } catch (err) {
      if (err instanceof EngineError && err.message.includes('SoundCloud homepage returned error')) {
        throw err;
      }
      throw EngineError.http(`failed fetching SoundCloud homepage: ${errorMessage(err)}`);
    }

    const scriptUrls = extractScriptUrls(html);
    for (let i = scriptUrls.length - 1; i >= 0; i--) {
      const scriptUrl = scriptUrls[i]!;
      let fullUrl: string;
      if (scriptUrl.startsWith('http://') || scriptUrl.startsWith('https://')) fullUrl = scriptUrl;
      else if (scriptUrl.startsWith('/')) fullUrl = `${this.webBaseUrl}${scriptUrl}`;
      else continue;

      let js: string;
      try {
        const resp = await this.client.request(fullUrl, { method: 'GET' });
        if (resp.status < 200 || resp.status >= 300) continue;
        js = resp.text();
      } catch {
        continue;
      }
      const found = extractClientIdFromJs(js);
      if (found !== null) {
        this.clientId = found;
        return found;
      }
    }

    throw EngineError.source(
      'failed to discover SoundCloud client_id from web assets; set SOUNDCLOUD_CLIENT_ID',
    );
  }

  private async apiGetJson(pathAndQuery: string): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const clientId =
        attempt === 0
          ? await this.getOrDiscoverClientId()
          : await (async () => {
              this.invalidateClientId();
              return this.discoverAndCacheClientId();
            })();

      const sep = pathAndQuery.includes('?') ? '&' : '?';
      const url = `${this.apiBaseUrl}${pathAndQuery}${sep}client_id=${percentEncode(clientId)}`;

      let resp;
      try {
        resp = await this.client.request(url, { method: 'GET' });
      } catch (err) {
        throw EngineError.http(`SoundCloud API request failed: ${errorMessage(err)}`);
      }

      const status = resp.status;
      if ((status === 401 || status === 403) && attempt === 0) continue;
      if (status < 200 || status >= 300) {
        throw EngineError.http(`SoundCloud API returned status ${status} for '${pathAndQuery}'`);
      }
      try {
        return resp.json<unknown>();
      } catch (err) {
        throw EngineError.http(`invalid SoundCloud JSON: ${errorMessage(err)}`);
      }
    }
    throw EngineError.source('SoundCloud API request failed after client_id refresh');
  }

  private async resolveShortUrlIfNeeded(url: string): Promise<string> {
    const parsed = parseHttpUrl(url);
    if (!parsed) return url;
    if (parsed.host.toLowerCase() === 'on.soundcloud.com') {
      try {
        const resp = await this.client.request(url, { method: 'GET' });
        return resp.finalUrl;
      } catch (err) {
        throw EngineError.http(
          `failed resolving SoundCloud short link '${url}': ${errorMessage(err)}`,
        );
      }
    }
    return url;
  }

  private async resolveUrl(url: string, requester: Snowflake | null): Promise<LoadResult> {
    const canonicalUrl = await this.resolveShortUrlIfNeeded(url);
    const apiPath = `/resolve?url=${percentEncode(canonicalUrl)}`;
    const json = await this.apiGetJson(apiPath);
    const rec = asRecord(json);
    const kind = rec && typeof rec['kind'] === 'string' ? rec['kind'] : '';

    if (kind === 'track') {
      const track = normalizeScTrack(json);
      return LoadResult.track(await this.resolveScTrack(track, requester));
    }

    if (kind === 'playlist') {
      const rawTracks = rec?.['tracks'];
      const entries: ScTrack[] = Array.isArray(rawTracks) ? rawTracks.map(normalizeScTrack) : [];
      const tracks: TrackInfo[] = [];
      const missingIds: number[] = [];
      for (const entry of entries) {
        if (entry.title !== null) tracks.push(scTrackIntoInfo(entry, requester));
        else missingIds.push(entry.id);
      }

      for (let i = 0; i < missingIds.length; i += 50) {
        const chunk = missingIds.slice(i, i + 50);
        const idsParam = chunk.join(',');
        const batchPath = `/tracks?ids=${percentEncode(idsParam)}`;
        try {
          const items = await this.apiGetJson(batchPath);
          if (Array.isArray(items)) {
            for (const item of items) {
              try {
                const track = normalizeScTrack(item);
                tracks.push(scTrackIntoInfo(track, requester));
              } catch {
                // skip malformed entries
              }
            }
          }
        } catch {
          // batch failures are non-fatal (matches Rust `if let Ok(...)`)
        }
      }

      if (tracks.length === 0) return LoadResult.empty();

      const rawTitle = rec?.['title'];
      const name =
        typeof rawTitle === 'string' && rawTitle !== '' ? rawTitle : 'SoundCloud Playlist';
      const playlist: PlaylistData = { name, selectedTrack: null, tracks };
      return LoadResult.playlist(playlist);
    }

    throw EngineError.source(`unsupported SoundCloud resource kind '${kind}' for '${url}'`);
  }

  private async resolveScTrack(
    track: ScTrack,
    requester: Snowflake | null,
  ): Promise<ResolvedTrack> {
    const candidates = rankTranscodings(track.media.transcodings);
    if (candidates.length === 0) {
      throw EngineError.source(`SoundCloud track '${track.id}' has no playable transcodings`);
    }
    // Try candidates in priority order; some tracks advertise transcodings whose endpoint
    // responds 404 (e.g. `audio/mpegurl` / `abr_sq`), so fall back to the next best one.
    let lastError: unknown = null;
    for (const transcoding of candidates) {
      try {
        const streamUrl = await this.fetchTranscodingStreamUrl(
          transcoding.url,
          track.trackAuthorization,
        );
        const [containerHint, isOpusPassthrough] = classifyTranscoding(transcoding, streamUrl);
        const info = scTrackIntoInfo(track, requester);
        return {
          info,
          streamUrl,
          headers: {},
          isOpusPassthrough,
          containerHint,
          client: null,
          sabr: null,
        };
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError instanceof EngineError) throw lastError;
    throw EngineError.source(`SoundCloud track '${track.id}' has no playable transcodings`);
  }

  private async fetchTranscodingStreamUrl(
    transcodingUrl: string,
    trackAuthorization: string | null,
  ): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const clientId =
        attempt === 0
          ? await this.getOrDiscoverClientId()
          : await (async () => {
              this.invalidateClientId();
              return this.discoverAndCacheClientId();
            })();

      const sep = transcodingUrl.includes('?') ? '&' : '?';
      let fullUrl = `${transcodingUrl}${sep}client_id=${percentEncode(clientId)}`;
      if (trackAuthorization !== null && trackAuthorization !== '') {
        fullUrl += `&track_authorization=${percentEncode(trackAuthorization)}`;
      }

      let resp;
      try {
        resp = await this.client.request(fullUrl, { method: 'GET' });
      } catch (err) {
        throw EngineError.http(`SoundCloud transcoding request failed: ${errorMessage(err)}`);
      }
      const status = resp.status;
      if ((status === 401 || status === 403) && attempt === 0) continue;
      if (status < 200 || status >= 300) {
        throw EngineError.http(`SoundCloud transcoding endpoint returned status ${status}`);
      }

      let payload: unknown;
      try {
        payload = resp.json<unknown>();
      } catch (err) {
        throw EngineError.http(`invalid SoundCloud transcoding JSON: ${errorMessage(err)}`);
      }
      const rec = asRecord(payload);
      const streamUrl = rec?.['url'];
      if (typeof streamUrl !== 'string') {
        throw EngineError.http(`invalid SoundCloud transcoding JSON: missing field \`url\``);
      }
      return streamUrl;
    }
    throw EngineError.source('failed to resolve SoundCloud transcoding stream URL');
  }

  private async search(query: string, requester: Snowflake | null): Promise<LoadResult> {
    const trimmed = query.trim();
    if (trimmed === '') return LoadResult.empty();
    const path = `/search/tracks?q=${percentEncode(trimmed)}&limit=10`;
    const json = await this.apiGetJson(path);
    const tracks = parseSearchTracksJson(json, requester);
    if (tracks.length === 0) return LoadResult.empty();
    return LoadResult.search(tracks);
  }

  name(): string {
    return 'soundcloud';
  }

  canHandle(query: string): boolean {
    const trimmed = query.trim();
    if (stripScsearchPrefix(trimmed) !== null) return true;
    return isSoundcloudUrl(trimmed);
  }

  async load(query: string, requester: Snowflake | null): Promise<LoadResult> {
    const trimmed = query.trim();
    const searchQuery = stripScsearchPrefix(trimmed);
    if (searchQuery !== null) return this.search(searchQuery, requester);
    if (isSoundcloudUrl(trimmed)) return this.resolveUrl(trimmed, requester);
    throw EngineError.source(`SoundCloud source cannot handle query: ${trimmed}`);
  }

  async resolveTrack(info: TrackInfo): Promise<ResolvedTrack> {
    if (isSoundcloudUrl(info.uri)) {
      const result = await this.resolveUrl(info.uri, info.requester);
      if (result.kind === 'Track') {
        const resolved = result.track;
        if (info.title !== '') resolved.info.title = info.title;
        if (info.author !== '') resolved.info.author = info.author;
        return resolved;
      }
      throw EngineError.source(
        `expected SoundCloud track for '${info.uri}', got ${formatLoadResultForError(result)}`,
      );
    }

    if (info.identifier !== '' && /^[0-9]+$/.test(info.identifier)) {
      const json = await this.apiGetJson(`/tracks/${info.identifier}`);
      const track = normalizeScTrack(json);
      return this.resolveScTrack(track, info.requester);
    }

    throw EngineError.source(
      `cannot resolve SoundCloud track without URL or numeric ID: ${info.uri}`,
    );
  }
}
