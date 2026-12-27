import { realpath, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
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
import {
  inferAudioFormat,
  parseHttpUrl,
  percentDecodePath,
  urlFilename,
  validateMediaHttpUrl,
} from './util.js';

/** Minimal SourceManager contract implemented by every source. */
export interface SourceManager {
  name(): string;
  canHandle(query: string): boolean;
  load(query: string, requester: Snowflake | null): Promise<LoadResult>;
  resolveTrack(info: TrackInfo): Promise<ResolvedTrack>;
}

function stripFileScheme(input: string): string | null {
  if (input.length < 7) return null;
  if (input.slice(0, 7).toLowerCase() === 'file://') return input.slice(7);
  return null;
}

function isExplicitLocalPath(trimmed: string): boolean {
  const isWindowsDrive =
    trimmed.length >= 3 &&
    /[A-Za-z]/.test(trimmed[0]!) &&
    trimmed[1] === ':' &&
    (trimmed[2] === '\\' || trimmed[2] === '/');
  return (
    isWindowsDrive ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\')
  );
}

function stripWindowsVerbatimPrefix(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

function filePathToUri(p: string): string {
  const slashPath = p.replace(/\\/g, '/');
  if (slashPath.startsWith('/')) return `file://${slashPath}`;
  return `file:///${slashPath}`;
}

function isRegularFileSync(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Source manager for direct HTTP/HTTPS audio URLs and local filesystem paths / `file://` URIs. */
export class DirectSource implements SourceManager {
  readonly client: HttpClient;
  readonly allowLocalFiles: boolean;
  readonly allowPrivateNetworks: boolean;

  constructor(client: HttpClient, allowLocalFiles: boolean, allowPrivateNetworks: boolean) {
    this.client = client;
    this.allowLocalFiles = allowLocalFiles;
    this.allowPrivateNetworks = allowPrivateNetworks;
  }

  /** Restricted source rejecting local files and loopback/private/link-local HTTP targets. */
  static new(): DirectSource {
    return new DirectSource(buildHttpClientGuarded(), false, false);
  }

  /** Unrestricted source allowing local files and private/loopback HTTP targets (trusted callers/tests). */
  static newUnrestricted(): DirectSource {
    return new DirectSource(buildHttpClient(), true, true);
  }

  static withClient(client: HttpClient): DirectSource {
    return new DirectSource(client, false, false);
  }

  static withClientUnrestricted(client: HttpClient): DirectSource {
    return new DirectSource(client, true, true);
  }

  /** Parses a `file://` URI or filesystem path into a filesystem path, or null. */
  static parseLocalPath(input: string): string | null {
    const trimmed = input.trim();
    if (trimmed === '') return null;

    const rest = stripFileScheme(trimmed);
    if (rest !== null) {
      const q = rest.search(/[?#]/);
      const withoutQuery = q >= 0 ? rest.slice(0, q) : rest;
      let strippedHost: string;
      if (withoutQuery.startsWith('localhost/')) {
        strippedHost = `/${withoutQuery.slice('localhost/'.length)}`;
      } else if (withoutQuery.startsWith('/')) {
        strippedHost = `/${withoutQuery.slice(1)}`;
      } else {
        strippedHost = withoutQuery;
      }
      const decoded = percentDecodePath(strippedHost);
      const normalized =
        decoded.length >= 4 &&
        decoded[0] === '/' &&
        /[A-Za-z]/.test(decoded[1]!) &&
        decoded[2] === ':' &&
        (decoded[3] === '/' || decoded[3] === '\\')
          ? decoded.slice(1)
          : decoded;
      if (normalized === '') return null;
      return normalized;
    }

    if (isExplicitLocalPath(trimmed) || (!trimmed.includes('://') && isRegularFileSync(trimmed))) {
      return trimmed;
    }
    return null;
  }

  name(): string {
    return 'direct';
  }

  canHandle(query: string): boolean {
    const trimmed = query.trim();
    if (trimmed === '') return false;
    return (
      parseHttpUrl(trimmed) !== null ||
      stripFileScheme(trimmed) !== null ||
      isExplicitLocalPath(trimmed) ||
      (!trimmed.includes('://') && isRegularFileSync(trimmed))
    );
  }

  private async loadLocal(raw: string, requester: Snowflake | null): Promise<ResolvedTrack> {
    if (!this.allowLocalFiles) {
      throw EngineError.source('local file playback is disabled');
    }
    const parsed = DirectSource.parseLocalPath(raw);
    if (parsed === null) {
      throw EngineError.source(`invalid local file path: ${raw}`);
    }

    let meta;
    try {
      meta = await stat(parsed);
    } catch (err) {
      throw EngineError.source(`failed to access local file '${parsed}': ${errorMessage(err)}`);
    }
    if (!meta.isFile()) {
      throw EngineError.source(`local path '${parsed}' is not a regular file`);
    }

    let canonical = parsed;
    try {
      canonical = await realpath(parsed);
    } catch {
      // keep original path
    }
    const cleanPath = stripWindowsVerbatimPrefix(canonical);
    const [containerHint, isOpusPassthrough] = inferAudioFormat(null, cleanPath);

    const baseName = path.basename(cleanPath);
    const ext = path.extname(baseName);
    const stem = ext !== '' ? baseName.slice(0, baseName.length - ext.length) : baseName;
    const title = (stem || baseName || 'Local Track').trim() || 'Local Track';
    const uri = filePathToUri(cleanPath);

    const info = makeTrackInfo({
      identifier: cleanPath,
      title,
      author: 'Local File',
      durationMs: null,
      isStream: false,
      isSeekable: true,
      uri,
      artworkUrl: null,
      source: TrackSource.Local,
      requester,
    });

    return {
      info,
      streamUrl: cleanPath,
      headers: {},
      isOpusPassthrough,
      containerHint,
      client: null,
      sabr: null,
    };
  }

  private async loadHttp(url: string, requester: Snowflake | null): Promise<ResolvedTrack> {
    if (!this.allowPrivateNetworks) {
      await validateMediaHttpUrl(url);
    }

    let resp;
    try {
      resp = await this.client.request(url, { method: 'HEAD' });
    } catch (err) {
      throw EngineError.http(`HEAD probe failed for '${url}': ${errorMessage(err)}`);
    }

    const needsRangeFallback =
      resp.status === 405 ||
      resp.status === 501 ||
      (resp.status >= 400 && resp.status < 500 && resp.status !== 404) ||
      !resp.headers.has('content-type');

    if (needsRangeFallback) {
      try {
        const rangeResp = await this.client.request(url, {
          method: 'GET',
          headers: { range: 'bytes=0-0' },
        });
        const rangeSuccess = rangeResp.status >= 200 && rangeResp.status < 300;
        const headSuccess = resp.status >= 200 && resp.status < 300;
        if (rangeSuccess || !headSuccess) {
          resp = rangeResp;
        }
      } catch {
        // keep HEAD response when range probe fails
      }
    }

    const status = resp.status;
    if (status < 200 || status >= 300) {
      throw EngineError.http(`HTTP direct probe returned status ${status} for '${url}'`);
    }

    const finalUrl = resp.finalUrl;
    if (!this.allowPrivateNetworks) {
      await validateMediaHttpUrl(finalUrl);
    }
    const headers = resp.headers;

    const contentType = headers.get('content-type') ?? undefined;
    const contentLengthRaw = headers.get('content-length');
    const contentLength =
      contentLengthRaw !== null && /^\d+$/.test(contentLengthRaw.trim())
        ? Number(contentLengthRaw.trim())
        : null;
    const acceptRangesBytes =
      (headers.get('accept-ranges') ?? '').toLowerCase() === 'bytes' || status === 206;

    const icyNameRaw = headers.get('icy-name');
    const icyName = icyNameRaw !== null && icyNameRaw.trim() !== '' ? icyNameRaw.trim() : null;
    const icyGenreRaw = headers.get('icy-genre');
    const icyGenre = icyGenreRaw !== null && icyGenreRaw.trim() !== '' ? icyGenreRaw.trim() : null;
    const hasIcy = icyName !== null || headers.has('icy-metaint');

    const [containerHint, isOpusPassthrough] = inferAudioFormat(contentType, finalUrl);

    const isStream = hasIcy || (contentLength === null && !acceptRangesBytes);
    const isSeekable = !isStream && (acceptRangesBytes || contentLength !== null);

    const title = icyName ?? urlFilename(finalUrl) ?? 'HTTP Audio Stream';
    const author = icyGenre ?? parseHttpUrl(finalUrl)?.host ?? 'HTTP';

    const info = makeTrackInfo({
      identifier: finalUrl,
      title,
      author,
      durationMs: null,
      isStream,
      isSeekable,
      uri: finalUrl,
      artworkUrl: null,
      source: TrackSource.Http,
      requester,
    });

    return {
      info,
      streamUrl: finalUrl,
      headers: {},
      isOpusPassthrough,
      containerHint,
      client: null,
      sabr: null,
    };
  }

  async load(query: string, requester: Snowflake | null): Promise<LoadResult> {
    const trimmed = query.trim();
    if (parseHttpUrl(trimmed) !== null) {
      return LoadResult.track(await this.loadHttp(trimmed, requester));
    }
    if (DirectSource.parseLocalPath(trimmed) !== null) {
      return LoadResult.track(await this.loadLocal(trimmed, requester));
    }
    throw EngineError.source(`direct source cannot handle query: ${trimmed}`);
  }

  async resolveTrack(info: TrackInfo): Promise<ResolvedTrack> {
    let resolved: ResolvedTrack;
    if (info.source === TrackSource.Local) {
      const target = info.uri !== '' ? info.uri : info.identifier;
      resolved = await this.loadLocal(target, info.requester);
    } else if (parseHttpUrl(info.uri) !== null) {
      resolved = await this.loadHttp(info.uri, info.requester);
    } else if (DirectSource.parseLocalPath(info.uri) !== null) {
      resolved = await this.loadLocal(info.uri, info.requester);
    } else {
      throw EngineError.source(`direct source cannot resolve track URI: ${info.uri}`);
    }

    if (info.title !== '') resolved.info.title = info.title;
    if (info.author !== '') resolved.info.author = info.author;
    if (info.durationMs !== null) resolved.info.durationMs = info.durationMs;
    if (info.artworkUrl !== null) resolved.info.artworkUrl = info.artworkUrl;
    return resolved;
  }
}
