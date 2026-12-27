import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { EngineError } from '../core-types/error.js';

/** Default browser-like User-Agent used for generic HTTP and scraping requests. */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIpv6(raw: string): number[] | null {
  let ip = raw.trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (ip.length === 0) return null;

  // Embedded IPv4 tail (e.g. ::ffff:127.0.0.1).
  let tailV4: number[] | null = null;
  const lastColon = ip.lastIndexOf(':');
  const maybeV4 = ip.slice(lastColon + 1);
  if (maybeV4.includes('.')) {
    const v4 = parseIpv4(maybeV4);
    if (!v4) return null;
    tailV4 = v4;
    ip = ip.slice(0, lastColon + 1) + '0:0';
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parseGroups(halves[0]!);
  const right = halves.length === 2 ? parseGroups(halves[1]!) : [];
  if (!left || !right) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  if (tailV4) {
    groups[6] = ((tailV4[0]! << 8) | tailV4[1]!) & 0xffff;
    groups[7] = ((tailV4[2]! << 8) | tailV4[3]!) & 0xffff;
  }
  return groups;
}

/** Returns true when the IP is loopback, private, link-local, multicast, docs, CGNAT, etc. */
export function isDisallowedMediaIp(ip: string): boolean {
  const stripped = ip.trim().replace(/^\[|\]$/g, '');
  const v4 = parseIpv4(stripped);
  if (v4) {
    const [a, b, c] = v4 as [number, number, number, number];
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      a === 255 ||
      a === 0 ||
      (a >= 224 && a <= 239) ||
      (a === 192 && b === 0 && c === 2) || // TEST-NET-1
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2
      (a === 203 && b === 0 && c === 113) || // TEST-NET-3
      a === 0 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = parseIpv6(stripped);
  if (v6) {
    // IPv4-mapped ::ffff:a.b.c.d
    if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
      const mapped = `${v6[6]! >> 8}.${v6[6]! & 0xff}.${v6[7]! >> 8}.${v6[7]! & 0xff}`;
      return isDisallowedMediaIp(mapped);
    }
    const s = v6;
    const loopback = s.every((v, i) => (i < 7 ? v === 0 : v === 1));
    const unspecified = s.every((v) => v === 0);
    const multicast = (s[0]! & 0xff00) === 0xff00;
    const uniqueLocal = (s[0]! & 0xfe00) === 0xfc00;
    const linkLocal = (s[0]! & 0xffc0) === 0xfe80;
    const siteLocal = (s[0]! & 0xffc0) === 0xfec0;
    const documentation = s[0] === 0x2001 && s[1] === 0x0db8;
    const v4Translated = s[0] === 0x0064 && s[1] === 0xff9b;
    return loopback || unspecified || multicast || uniqueLocal || linkLocal || siteLocal || documentation || v4Translated;
  }
  return false;
}

function isDisallowedMediaHostname(lower: string): boolean {
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.home.arpa')
  );
}

function urlHostForCheck(url: URL): string | null {
  if (!url.hostname) return null;
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

/** Synchronous syntax/IP/hostname check shared with the redirect policy. */
export function isDisallowedMediaUrlSync(url: URL | string): boolean {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  const host = urlHostForCheck(parsed);
  if (!host) return true;
  if (isIP(host) !== 0) return isDisallowedMediaIp(host);
  return isDisallowedMediaHostname(host);
}

/**
 * Validates that `raw` is an http(s) URL whose host resolves exclusively to public addresses.
 * Blocks loopback, RFC1918, link-local/cloud-metadata, multicast, documentation, and local-only hostnames.
 */
export async function validateMediaHttpUrl(raw: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw EngineError.source('invalid media URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw EngineError.source('unsupported media URL scheme');
  }
  const host = urlHostForCheck(parsed);
  if (!host) throw EngineError.source('invalid media URL host');
  if (isIP(host) !== 0) {
    if (isDisallowedMediaIp(host)) {
      throw EngineError.source('media URL targets a private or reserved address');
    }
    return;
  }
  if (isDisallowedMediaHostname(host)) {
    throw EngineError.source('media URL targets a local hostname');
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  let addrs: { address: string; family: number }[];
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw EngineError.source('media URL host could not be resolved');
  }
  if (addrs.length === 0) throw EngineError.source('media URL host could not be resolved');
  for (const addr of addrs) {
    if (isDisallowedMediaIp(addr.address)) {
      throw EngineError.source('media URL resolves to a private or reserved address');
    }
  }
}

/** Minimal parsed representation of an HTTP/HTTPS URL. */
export interface ParsedUrl {
  scheme: string;
  authority: string;
  host: string;
  path: string;
  query: string | null;
  fragment: string | null;
}

/** Parses an `http://` or `https://` URL into its structural components. */
export function parseHttpUrl(input: string): ParsedUrl | null {
  const trimmed = input.trim();
  let scheme: 'http' | 'https';
  let rest: string;
  if (trimmed.startsWith('https://')) {
    scheme = 'https';
    rest = trimmed.slice(8);
  } else if (trimmed.startsWith('http://')) {
    scheme = 'http';
    rest = trimmed.slice(7);
  } else {
    const idx = trimmed.indexOf('://');
    if (idx < 0) return null;
    const s = trimmed.slice(0, idx).toLowerCase();
    if (s === 'https') {
      scheme = 'https';
      rest = trimmed.slice(idx + 3);
    } else if (s === 'http') {
      scheme = 'http';
      rest = trimmed.slice(idx + 3);
    } else {
      return null;
    }
  }

  let withoutFragment = rest;
  let fragment: string | null = null;
  const hashIdx = withoutFragment.indexOf('#');
  if (hashIdx >= 0) {
    fragment = withoutFragment.slice(hashIdx + 1);
    withoutFragment = withoutFragment.slice(0, hashIdx);
  }
  let authorityAndPath = withoutFragment;
  let query: string | null = null;
  const qIdx = withoutFragment.indexOf('?');
  if (qIdx >= 0) {
    query = withoutFragment.slice(qIdx + 1);
    authorityAndPath = withoutFragment.slice(0, qIdx);
  }
  let authority: string;
  let path: string;
  const slashIdx = authorityAndPath.indexOf('/');
  if (slashIdx >= 0) {
    authority = authorityAndPath.slice(0, slashIdx);
    path = authorityAndPath.slice(slashIdx);
  } else {
    authority = authorityAndPath;
    path = '/';
  }
  if (!authority) return null;
  const atIdx = authority.lastIndexOf('@');
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  let host: string;
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    host = end >= 0 ? hostPort.slice(0, end + 1) : hostPort;
  } else {
    const colon = hostPort.indexOf(':');
    host = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
  }
  if (!host) return null;
  return { scheme, authority, host, path, query, fragment };
}

function hexVal(code: number): number | null {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 97 + 10;
  if (code >= 65 && code <= 70) return code - 65 + 10;
  return null;
}

function bytesToUtf8Lossy(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/** Extracts and percent-decodes a query parameter from a raw query string (without leading `?`). */
export function queryParam(query: string, key: string): string | null {
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const k = eq >= 0 ? pair.slice(0, eq) : pair;
    const v = eq >= 0 ? pair.slice(eq + 1) : '';
    if (k === key) return percentDecode(v);
  }
  return null;
}

/** Percent-encodes a string for URL query components (RFC 3986 unreserved characters preserved). */
export function percentEncode(input: string): string {
  const bytes = Buffer.from(input, 'utf8');
  let out = '';
  for (const b of bytes) {
    if (
      (b >= 48 && b <= 57) ||
      (b >= 65 && b <= 90) ||
      (b >= 97 && b <= 122) ||
      b === 45 ||
      b === 95 ||
      b === 46 ||
      b === 126
    ) {
      out += String.fromCharCode(b);
    } else {
      out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

/** Percent-decodes a URL or form-encoded string (`+` treated as space in query strings). */
export function percentDecode(input: string): string {
  const bytes = Buffer.from(input, 'utf8');
  const out: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    if (b === 43) {
      out.push(32);
      i++;
    } else if (b === 37 && i + 2 < bytes.length) {
      const hi = hexVal(bytes[i + 1]!);
      const lo = hexVal(bytes[i + 2]!);
      if (hi !== null && lo !== null) {
        out.push((hi << 4) | lo);
        i += 3;
      } else {
        out.push(37);
        i++;
      }
    } else {
      out.push(b);
      i++;
    }
  }
  return bytesToUtf8Lossy(Uint8Array.from(out));
}

/** Percent-decodes a URL path without translating `+` into space. */
export function percentDecodePath(input: string): string {
  const bytes = Buffer.from(input, 'utf8');
  const out: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    if (b === 37 && i + 2 < bytes.length) {
      const hi = hexVal(bytes[i + 1]!);
      const lo = hexVal(bytes[i + 2]!);
      if (hi !== null && lo !== null) {
        out.push((hi << 4) | lo);
        i += 3;
        continue;
      }
    }
    out.push(b);
    i++;
  }
  return bytesToUtf8Lossy(Uint8Array.from(out));
}

function normalizeDotSegments(path: string): string {
  const trailingSlash = path.endsWith('/') || path.endsWith('/.') || path.endsWith('/..');
  const stack: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  if (stack.length === 0) return '/';
  let out = '';
  for (const s of stack) out += '/' + s;
  if (trailingSlash) out += '/';
  return out;
}

/** Resolves a potentially relative URL reference against an HTTP/HTTPS base URL (RFC 3986). */
export function resolveRelativeUrl(baseUrl: string, reference: string): string {
  const ref = reference.trim();
  if (ref === '') return baseUrl;
  if (/^https?:\/\//i.test(ref)) return ref;
  const base = parseHttpUrl(baseUrl);
  if (!base) throw EngineError.source(`invalid base URL: ${baseUrl}`);
  if (ref.startsWith('//')) return `${base.scheme}://${ref.slice(2)}`;

  let refPathQuery = ref;
  let refFrag: string | null = null;
  const hash = refPathQuery.indexOf('#');
  if (hash >= 0) {
    refFrag = refPathQuery.slice(hash + 1);
    refPathQuery = refPathQuery.slice(0, hash);
  }
  let refPath = refPathQuery;
  let refQuery: string | null = null;
  const q = refPathQuery.indexOf('?');
  if (q >= 0) {
    refQuery = refPathQuery.slice(q + 1);
    refPath = refPathQuery.slice(0, q);
  }
  let resolvedPath: string;
  if (refPath === '') {
    resolvedPath = base.path;
  } else if (refPath.startsWith('/')) {
    resolvedPath = normalizeDotSegments(refPath);
  } else {
    const lastSlash = base.path.lastIndexOf('/');
    const baseDir = lastSlash >= 0 ? base.path.slice(0, lastSlash + 1) : '/';
    resolvedPath = normalizeDotSegments(baseDir + refPath);
  }
  let out = `${base.scheme}://${base.authority}${resolvedPath}`;
  if (refQuery !== null) out += '?' + refQuery;
  else if (refPath === '' && base.query !== null) out += '?' + base.query;
  if (refFrag !== null) out += '#' + refFrag;
  return out;
}

/** Strips `?query` and `#fragment` from a URL string. */
export function stripUrlQueryFragment(url: string): string {
  const hash = url.indexOf('#');
  const noFrag = hash >= 0 ? url.slice(0, hash) : url;
  const q = noFrag.indexOf('?');
  return q >= 0 ? noFrag.slice(0, q) : noFrag;
}

/** Extracts a human-readable filename from a URL path if present. */
export function urlFilename(url: string): string | null {
  const path = stripUrlQueryFragment(url);
  const slash = path.lastIndexOf('/');
  const last = slash >= 0 ? path.slice(slash + 1) : path;
  const decoded = percentDecodePath(last).trim();
  return decoded.length > 0 ? decoded : null;
}

export type InferredFormat = [containerHint: string | null, isOpusPassthrough: boolean];

/**
 * Infers `[containerHint, isOpusPassthrough]` from an optional HTTP `Content-Type` header
 * and the URL or file path.
 */
export function inferAudioFormat(contentType: string | null | undefined, urlOrPath: string): InferredFormat {
  const clean = stripUrlQueryFragment(urlOrPath);
  const filename = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : null;

  if (contentType !== null && contentType !== undefined) {
    const ctLower = contentType.toLowerCase();
    const parts = ctLower.split(';');
    const mime = (parts.shift() ?? '').trim();
    const params = parts;
    const codecsParam = params.find((p) => p.trimStart().startsWith('codecs=')) ?? '';
    const hasOpus = codecsParam.includes('opus');
    const hasNonOpus =
      codecsParam.includes('vorbis') ||
      codecsParam.includes('aac') ||
      codecsParam.includes('mp4a') ||
      codecsParam.includes('flac');

    switch (mime) {
      case 'application/vnd.apple.mpegurl':
      case 'application/x-mpegurl':
      case 'audio/mpegurl':
      case 'audio/x-mpegurl':
        return ['hls', false];
      case 'audio/opus':
        return ['ogg', true];
      case 'audio/ogg':
      case 'application/ogg':
        return ['ogg', hasOpus || !hasNonOpus];
      case 'audio/webm':
      case 'video/webm':
        return ['webm', hasOpus || !hasNonOpus];
      case 'audio/mpeg':
      case 'audio/mp3':
        return ['mp3', false];
      case 'audio/mp4':
      case 'audio/m4a':
      case 'audio/x-m4a':
        return ['mp4', false];
      case 'audio/aac':
      case 'audio/aacp':
        return ['aac', false];
      case 'audio/flac':
      case 'audio/x-flac':
        return ['flac', false];
      case 'audio/wav':
      case 'audio/x-wav':
      case 'audio/wave':
      case 'audio/vnd.wave':
        return ['wav', false];
      case 'audio/x-matroska':
      case 'video/x-matroska':
        return ['matroska', hasOpus];
      default:
        break;
    }
  }

  switch (ext) {
    case 'm3u8':
      return ['hls', false];
    case 'opus':
      return ['ogg', true];
    case 'ogg':
    case 'oga':
      return ['ogg', true];
    case 'webm':
      return ['webm', true];
    case 'mp3':
      return ['mp3', false];
    case 'm4a':
    case 'mp4':
      return ['mp4', false];
    case 'aac':
      return ['aac', false];
    case 'flac':
      return ['flac', false];
    case 'wav':
      return ['wav', false];
    case 'mka':
    case 'mkv':
      return ['matroska', false];
    default:
      return [null, false];
  }
}

const U64_MAX = 0xffffffffffffffffn;

/** Parses an `HH:MM:SS` or `MM:SS` duration string into milliseconds. */
export function parseDurationStr(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const parts = trimmed.split(':');
  if (parts.length === 0 || parts.length > 3) return null;
  let total = 0n;
  for (const part of parts) {
    const p = part.trim();
    if (!/^\d+$/.test(p)) return null;
    total = total * 60n + BigInt(p);
    if (total > U64_MAX) return null;
  }
  const ms = total * 1000n;
  if (ms > U64_MAX) return null;
  return Number(ms);
}

/** Selects the highest-resolution thumbnail URL from a JSON array of `{ url, width, height }`. */
export function selectBestThumbnail(thumbnails: unknown[]): string | null {
  let bestUrl: string | null = null;
  let bestWidth = -1;
  for (const t of thumbnails) {
    if (!t || typeof t !== 'object') continue;
    const obj = t as Record<string, unknown>;
    if (typeof obj.url !== 'string') continue;
    const width = typeof obj.width === 'number' ? obj.width : 0;
    if (width > bestWidth) {
      bestWidth = width;
      bestUrl = obj.url;
    }
  }
  return bestUrl;
}
