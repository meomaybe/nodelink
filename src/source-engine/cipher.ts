import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { errorMessage } from '../core-types/error.js';
import { buildHttpClient, type HttpClient } from '../http/client.js';
import { percentDecode, percentEncode, queryParam } from './util.js';

const PLAYER_CACHE_TTL_MS = 6 * 3600 * 1000;
const CIPHER_LOAD_TIMEOUT_MS = 20_000;
const CIPHER_SOLVE_TIMEOUT_MS = 10_000;
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PLAYER_STUB_JS = `
var window = globalThis;
var self = globalThis;
var document = {
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, getContext() { return null; } }),
  getElementById: () => null,
  getElementsByTagName: () => [],
  addEventListener() {},
  removeEventListener() {},
  documentElement: { style: {} },
  head: { appendChild() {} },
  body: { appendChild() {} },
  cookie: "",
  location: { href: "https://www.youtube.com/", hostname: "www.youtube.com", protocol: "https:" }
};
var location = document.location;
var navigator = { userAgent: "Mozilla/5.0", language: "en-US", languages: ["en-US"], platform: "Win32", cookieEnabled: true };
var screen = { width: 1920, height: 1080 };
var history = { replaceState() {}, pushState() {} };
var performance = { now: () => Date.now(), timing: { navigationStart: Date.now() } };
var XMLHttpRequest = function() { this.open = () => {}; this.send = () => {}; this.setRequestHeader = () => {}; };
var matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
var addEventListener = () => {};
var removeEventListener = () => {};
var setTimeout = () => 1;
var clearTimeout = () => {};
var setInterval = () => 1;
var clearInterval = () => {};
`;

export interface LoadedCapabilities {
  hasSig: boolean;
  hasN: boolean;
}

export interface CipherLoadStats {
  playerUrl: string;
  sts: number;
  minimalUsed: boolean;
  minimalErr: string | null;
  hasSig: boolean;
  hasN: boolean;
  jsBytes: number;
  qjsLoadMs: number;
}

export type NHookKind =
  | { kind: 'TableXor'; fnName: string; tableName: string; splitXorK1: number }
  | { kind: 'DirectFn'; fnName: string };

function isJsIdentCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isJsWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

/** Extracts YouTube's current `/s/player/<id>/` hash from `https://www.youtube.com/iframe_api`. */
export function extractPlayerIdFromIframe(body: string): string | null {
  const normalized = body.replaceAll('\\/', '/');
  const marker = '/s/player/';
  const idx = normalized.indexOf(marker);
  if (idx < 0) return null;
  const rest = normalized.slice(idx + marker.length);
  const id = (rest.split('/')[0] ?? '').trim();
  if (id !== '' && /^[A-Za-z0-9_-]+$/.test(id)) return id;
  return null;
}

/** Extracts `signatureTimestamp:<digits>` directly from YouTube player `base.js`. */
export function extractStsFromPlayerJs(js: string): number | null {
  const marker = 'signatureTimestamp:';
  const idx = js.indexOf(marker);
  if (idx < 0) return null;
  const rest = js.slice(idx + marker.length).trimStart();
  let end = 0;
  while (end < rest.length && isAsciiDigit(rest.charCodeAt(end))) end++;
  if (end === 0) return null;
  try {
    const value = BigInt(rest.slice(0, end));
    if (value > 0xffffffffffffffffn) return null;
    return Number(value);
  } catch {
    return null;
  }
}

function extractEnclosingFnName(js: string, markerPos: number, maxLookback: number): string | null {
  const start = Math.max(0, markerPos - maxLookback);
  const window = js.slice(start, markerPos);
  const relIdx = window.lastIndexOf('=function(');
  if (relIdx < 0) return null;
  let i = relIdx;
  while (i > 0 && isJsIdentCode(window.charCodeAt(i - 1))) i--;
  const name = window.slice(i, relIdx);
  return name === '' ? null : name;
}

/** Locates the signature decipherer function name by locating its `.set("alr","yes")` call. */
export function extractSigFnName(js: string): string | null {
  let best: string | null = null;
  for (const needle of ['.set("alr","yes")', '.set("alr", "yes")']) {
    let from = 0;
    for (;;) {
      const rel = js.indexOf(needle, from);
      if (rel < 0) break;
      const pos = rel;
      from = pos + needle.length;
      const name = extractEnclosingFnName(js, pos, 300);
      if (name === null) continue;
      const tail = js.slice(pos, Math.min(pos + 220, js.length));
      const head = js.slice(Math.max(0, pos - 140), pos);
      const looksLikeSigWrapper =
        (head.includes('void 0') || head.includes('new g.')) &&
        (tail.includes(';c&&(') || tail.includes('&&(')) &&
        tail.includes('return a');
      if (looksLikeSigWrapper) return name;
      if (best === null) best = name;
    }
  }
  return best;
}

function parseIdentBefore(s: string, end: number): string | null {
  let i = end;
  while (i > 0 && isJsIdentCode(s.charCodeAt(i - 1))) i--;
  const ident = s.slice(i, end);
  return ident === '' ? null : ident;
}

function parseXorPair(expr: string): { lhs: string; k: number } | null {
  const caret = expr.indexOf('^');
  if (caret < 0) return null;
  const lhs = expr.slice(0, caret).trim();
  const rhs = expr.slice(caret + 1).trim();
  const tryUsize = (text: string): number | null => {
    if (!/^\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffffffffffff ? n : null;
  };
  const rhsNum = tryUsize(rhs);
  if (rhsNum !== null) return { lhs, k: rhsNum };
  const lhsNum = tryUsize(lhs);
  if (lhsNum !== null) return { lhs: rhs, k: lhsNum };
  return null;
}

/** Finds `c[<TABLE>[var^K1]](<TABLE>[var^K2 | idx]);` at the top of the obfuscated N block. */
function findSplitEmptyPair(snippet: string, tableName: string): number | null {
  const needle1 = `[${tableName}[`;
  const needle2 = `]](${tableName}[`;
  let i = 0;
  for (;;) {
    const rel = snippet.indexOf(needle1, i);
    if (rel < 0) break;
    const p = rel + needle1.length;
    const endK1Rel = snippet.indexOf(needle2, p);
    if (endK1Rel >= 0) {
      const expr1 = snippet.slice(p, endK1Rel);
      const q = endK1Rel + needle2.length;
      const endK2Rel = snippet.indexOf('])', q);
      if (endK2Rel >= 0) {
        const expr2 = snippet.slice(q, endK2Rel);
        const after = q + endK2Rel + 2;
        const nextCh = snippet[after];
        const nextOk = nextCh === ';' || nextCh === ',' || nextCh === ')';
        if (nextOk) {
          const pair = parseXorPair(expr1);
          if (pair !== null) {
            const expr2Trim = expr2.trim();
            const expr2Valid =
              parseXorPair(expr2) !== null ||
              (/^\d+$/.test(expr2Trim) && Number.isSafeInteger(Number(expr2Trim)));
            if (expr2Valid) return pair.k;
          }
        }
      }
    }
    i = p;
  }
  return null;
}

/** Detects either the modern table-XOR dispatcher N hook or the legacy `enhanced_except_` function. */
export function extractNHook(js: string): NHookKind | null {
  let searchFrom = 0;
  for (;;) {
    const rel = js.indexOf('catch(', searchFrom);
    if (rel < 0) break;
    const pos = rel;
    searchFrom = pos + 6;
    const tail = js.slice(pos, Math.min(pos + 110, js.length));
    const breakRel = tail.indexOf(';break ');
    if (breakRel < 0) continue;
    const catchBody = tail.slice(0, breakRel);
    const plusRel = catchBody.lastIndexOf('+');
    if (plusRel < 0) continue;
    const lhsPart = catchBody.slice(0, plusRel);
    const openBr = lhsPart.lastIndexOf('[');
    if (openBr < 0) continue;
    const tableName = parseIdentBefore(lhsPart, openBr);
    if (tableName === null) continue;
    const afterBreak = tail.slice(breakRel + 7);
    let label = '';
    for (let i = 0; i < afterBreak.length; i++) {
      const c = afterBreak[i]!;
      if (/[A-Za-z0-9_$]/.test(c)) label += c;
      else break;
    }
    if (label === '') continue;

    const lookbackStart = Math.max(0, pos - 5500);
    const region = js.slice(lookbackStart, pos);
    const blockMarker = `${label}:{`;
    const bRel = region.lastIndexOf(blockMarker);
    const blockSlice = bRel >= 0 ? region.slice(bRel + blockMarker.length) : region;

    const k1 = findSplitEmptyPair(blockSlice, tableName);
    if (k1 !== null) {
      const fnName = extractEnclosingFnName(js, pos, 5500);
      if (fnName !== null) {
        return { kind: 'TableXor', fnName, tableName, splitXorK1: k1 };
      }
    }
  }

  const pos = js.indexOf('enhanced_except_');
  if (pos >= 0) {
    const fnName = extractEnclosingFnName(js, pos, 3000);
    if (fnName !== null) return { kind: 'DirectFn', fnName };
  }
  return null;
}

/** Builds the instrumentation suffix that exposes `__rustlink_solve_sig` and `__rustlink_solve_n` on `g`. */
export function buildInstrumentedSuffix(
  sigName: string | null,
  nHook: NHookKind | null,
): string {
  let suffix = '';
  if (sigName !== null) {
    suffix += `if (typeof ${sigName} === 'function') {\n` +
      `g.__rustlink_solve_sig = function(u, sp, s) {\n` +
      `  var res = ${sigName}(u, sp || 'signature', s);\n` +
      `  var raw = res && typeof res.get === 'function' ? res.get(sp || 'signature') : '';\n` +
      `  if (!raw) return '';\n` +
      `  try { return decodeURIComponent(raw); } catch (_e) { return raw; }\n` +
      `};\n` +
      `}\n`;
  }
  if (nHook !== null && nHook.kind === 'TableXor') {
    const { fnName, tableName, splitXorK1 } = nHook;
    suffix += `if (typeof ${fnName} === 'function' && typeof ${tableName} !== 'undefined') {\n` +
      `  var _rl_split = ${tableName}.indexOf('split');\n` +
      `  var _rl_d = (${splitXorK1}) ^ _rl_split;\n` +
      `  var _rl_valid_a = null;\n` +
      `  var _rl_try_a = function(_a) {\n` +
      `    try {\n` +
      `      var _probe = ${fnName}(_a, _a ^ _rl_d, 'abcdef123456');\n` +
      `      if (typeof _probe === 'string' && _probe !== 'abcdef123456' && _probe.indexOf('enhanced_except_') !== 0) {\n` +
      `        _rl_valid_a = _a;\n` +
      `        return true;\n` +
      `      }\n` +
      `    } catch (_e) {}\n` +
      `    return false;\n` +
      `  };\n` +
      `  if (!_rl_try_a(-1)) {\n` +
      `    for (var _k = 0; _k < 128; _k++) {\n` +
      `      if (_rl_try_a(_k) || (_k > 1 && _rl_try_a(-_k))) break;\n` +
      `    }\n` +
      `  }\n` +
      `  if (_rl_valid_a !== null) {\n` +
      `    g.__rustlink_solve_n = function(n) {\n` +
      `      return ${fnName}(_rl_valid_a, _rl_valid_a ^ _rl_d, n);\n` +
      `    };\n` +
      `  }\n` +
      `}\n`;
  } else if (nHook !== null && nHook.kind === 'DirectFn') {
    suffix += `if (typeof ${nHook.fnName} === 'function') {\n` +
      `  g.__rustlink_solve_n = function(n) { return ${nHook.fnName}(n); };\n` +
      `}\n`;
  }
  return suffix;
}

function isRegexPrecedingKeyword(word: string): boolean {
  switch (word) {
    case 'return':
    case 'case':
    case 'throw':
    case 'in':
    case 'of':
    case 'typeof':
    case 'void':
    case 'delete':
    case 'new':
    case 'else':
    case 'do':
    case 'yield':
    case 'await':
      return true;
    default:
      return false;
  }
}

/** Splits a JS function body into top-level semicolon-terminated chunks (string/comment/regex aware). */
export function splitTopLevelChunks(body: string): Array<[number, number]> {
  const n = body.length;
  const out: Array<[number, number]> = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  let prevSig = 59; // ';'
  let lastWordStart = 0;
  let lastWordEnd = 0;

  while (i < n) {
    const c = body.charCodeAt(i);
    if (isJsIdentCode(c) && !isAsciiDigit(c)) {
      lastWordStart = i;
      i += 1;
      while (i < n && isJsIdentCode(body.charCodeAt(i))) i++;
      lastWordEnd = i;
      prevSig = 65; // 'A'
      continue;
    }
    if (isAsciiDigit(c)) {
      i += 1;
      while (i < n) {
        const nc = body.charCodeAt(i);
        if (isJsIdentCode(nc) || nc === 46) i++;
        else break;
      }
      lastWordEnd = 0;
      prevSig = 48; // '0'
      continue;
    }
    if (c === 34 || c === 39 || c === 96) {
      const q = c;
      i += 1;
      while (i < n) {
        const nc = body.charCodeAt(i);
        if (nc === 92) {
          i += 2;
          continue;
        }
        if (nc === q) break;
        i += 1;
      }
      lastWordEnd = 0;
      prevSig = q;
      i += 1;
      continue;
    }
    if (c === 47 && i + 1 < n) {
      const nxt = body.charCodeAt(i + 1);
      if (nxt === 47) {
        i += 2;
        while (i < n && body.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (nxt === 42) {
        i += 2;
        while (i + 1 < n && !(body.charCodeAt(i) === 42 && body.charCodeAt(i + 1) === 47)) i++;
        i += 2;
        continue;
      }
      const word = lastWordEnd > lastWordStart ? body.slice(lastWordStart, lastWordEnd) : '';
      const isRegex =
        prevSig !== 48 &&
        !(prevSig === 41 || prevSig === 93 || prevSig === 34 || prevSig === 39 || prevSig === 96) &&
        (prevSig !== 65 || isRegexPrecedingKeyword(word));
      if (isRegex) {
        i += 1;
        let inClass = false;
        while (i < n) {
          const ch = body.charCodeAt(i);
          if (ch === 92) {
            i += 2;
            continue;
          }
          if (ch === 91) inClass = true;
          else if (ch === 93) inClass = false;
          else if (ch === 47 && !inClass) break;
          i += 1;
        }
        lastWordEnd = 0;
        prevSig = 47; // '/'
        i += 1;
        continue;
      }
    }
    if (c === 40 || c === 91 || c === 123) {
      depth += 1;
    } else if (c === 41 || c === 93 || c === 125) {
      depth -= 1;
    } else if (c === 59 && depth === 0) {
      out.push([start, i]);
      start = i + 1;
      lastWordEnd = 0;
      prevSig = 59;
      i += 1;
      continue;
    }
    if (!isJsWhitespace(c)) {
      if (!(c === 41 || c === 93)) lastWordEnd = 0;
      prevSig = c;
    }
    i += 1;
  }
  if (start < n) out.push([start, n]);
  return out;
}

/** Extracts the top-level definition symbol from a chunk, if the chunk declares one. */
export function extractChunkDef(slice: string): [symbol: string, isLocal: boolean] | null {
  const s = slice.trimStart();
  let rest: string;
  let hadVar = false;
  if (s.startsWith('var ')) {
    rest = s.slice(4).trimStart();
    hadVar = true;
  } else {
    rest = s;
  }
  if (rest.startsWith('function ')) {
    const afterFn = rest.slice(9);
    const t = afterFn.trimStart();
    let end = 0;
    while (end < t.length && isJsIdentCode(t.charCodeAt(end))) end++;
    if (end > 0 && t.slice(end).trimStart().startsWith('(')) {
      return [t.slice(0, end), false];
    }
    return null;
  }

  const isGlobalG = rest.startsWith('g.');
  const target = isGlobalG ? rest.slice(2) : rest;
  if (target.length === 0) return null;
  const first = target.charCodeAt(0);
  if (!isJsIdentCode(first) || isAsciiDigit(first)) return null;
  let idEnd = 0;
  while (idEnd < target.length && isJsIdentCode(target.charCodeAt(idEnd))) idEnd++;
  const ident = target.slice(0, idEnd);
  const after = target.slice(idEnd).trimStart();
  if (after.startsWith('=')) {
    if (!after.startsWith('==')) return [ident, !isGlobalG && !hadVar];
    return null;
  }
  if (
    (isGlobalG || hadVar || after.startsWith('.prototype') || after.startsWith('[')) &&
    (after.startsWith('[') || after.startsWith('.'))
  ) {
    let d = 0;
    for (let j = 0; j < after.length; j++) {
      const ch = after[j]!;
      if (ch === '[') d += 1;
      else if (ch === ']') d -= 1;
      else if ((ch === '{' || ch === '(' || ch === ';') && d === 0) return null;
      else if (ch === '=' && d === 0) {
        if (after[j + 1] !== '=') return [ident, false];
        return null;
      }
    }
  }
  return null;
}

function scanIdents(slice: string, cb: (ident: string) => void): void {
  const n = slice.length;
  let i = 0;
  while (i < n) {
    const c = slice.charCodeAt(i);
    if (isJsIdentCode(c) && !isAsciiDigit(c)) {
      const start = i;
      i += 1;
      while (i < n && isJsIdentCode(slice.charCodeAt(i))) i++;
      const ident = slice.slice(start, i);
      if (ident.length >= 2) cb(ident);
    } else {
      i += 1;
    }
  }
}

/**
 * Tree-shakes `(function(g){ ... })(_yt_player);` down to the transitive closure of statements
 * needed by the cipher functions (roughly 140 KB instead of 3+ MB).
 */
export function extractMinimalCipherJs(
  rawJs: string,
  seeds: string[],
  suffix: string,
): string | null {
  const iife = rawJs.indexOf('(function(g){');
  if (iife < 0) return null;
  const relBrace = rawJs.slice(iife).indexOf('{');
  if (relBrace < 0) return null;
  const brace = relBrace + iife + 1;
  const endIife = rawJs.lastIndexOf('})(_yt_player);');
  if (endIife <= brace) return null;
  const body = rawJs.slice(brace, endIife);
  const chunks = splitTopLevelChunks(body);
  if (chunks.length === 0) return null;

  const defs = new Map<string, number[]>();
  const localVars = new Map<number, string>();
  for (let idx = 0; idx < chunks.length; idx++) {
    const [s, e] = chunks[idx]!;
    const slice = body.slice(s, e).trim();
    const def = extractChunkDef(slice);
    if (def !== null) {
      const [sym, isLocal] = def;
      const arr = defs.get(sym);
      if (arr) arr.push(idx);
      else defs.set(sym, [idx]);
      if (isLocal) localVars.set(idx, sym);
    }
  }

  const need = new Set<string>();
  const queue: string[] = [];
  for (const seed of seeds) {
    if (!need.has(seed)) {
      need.add(seed);
      queue.push(seed);
    }
  }

  const visited = new Set<number>();
  for (let i = 0; i < Math.min(chunks.length, 6); i++) visited.add(i);
  let qHead = 0;
  while (qHead < queue.length) {
    const sym = queue[qHead++]!;
    const indices = defs.get(sym);
    if (!indices) continue;
    for (const idx of indices) {
      if (visited.has(idx)) continue;
      visited.add(idx);
      const [s, e] = chunks[idx]!;
      scanIdents(body.slice(s, e), (ident) => {
        if (defs.has(ident) && !need.has(ident)) {
          need.add(ident);
          queue.push(ident);
        }
      });
    }
  }
  if (visited.size === 0) return null;

  const ordered = [...visited].sort((a, b) => a - b);
  const decls: string[] = [];
  const seenDecls = new Set<string>();
  for (const idx of ordered) {
    const sym = localVars.get(idx);
    if (sym !== undefined && !seenDecls.has(sym)) {
      seenDecls.add(sym);
      decls.push(sym);
    }
  }

  let out = 'var _yt_player={};(function(g){var window=globalThis;';
  if (decls.length > 0) {
    out += `var ${decls.join(',')};`;
  }
  for (const idx of ordered) {
    const [s, e] = chunks[idx]!;
    const trimmed = body.slice(s, e).trim();
    if (trimmed === '') continue;
    out += trimmed;
    if (!trimmed.endsWith(';')) out += ';';
    out += '\n';
  }
  out += suffix;
  out += '\n})(_yt_player);';
  return out;
}

/** Injects instrumentation into the full player JS without tree-shaking. */
export function injectFullSuffix(rawJs: string, suffix: string): string {
  let js = rawJs.replace('var window=this;', 'var window=globalThis;');
  if (suffix !== '') {
    const pos = js.lastIndexOf('})(_yt_player);');
    if (pos >= 0) {
      js = js.slice(0, pos) + '\n' + suffix + js.slice(pos);
    }
  }
  return js;
}

/** Builds the tree-shaken minimal bundle and the full-bundle fallback for a raw player JS. */
export function buildInstrumentedPair(rawJs: string): [minJs: string | null, fullJs: string | null] {
  const sigName = extractSigFnName(rawJs);
  const nHook = extractNHook(rawJs);
  const suffix = buildInstrumentedSuffix(sigName, nHook);
  if (suffix === '') return [null, null];

  const seeds: string[] = [];
  if (sigName !== null) seeds.push(sigName);
  if (nHook !== null) {
    if (nHook.kind === 'TableXor') {
      seeds.push(nHook.fnName);
      seeds.push(nHook.tableName);
    } else {
      seeds.push(nHook.fnName);
    }
  }
  const minJs = extractMinimalCipherJs(rawJs, seeds, suffix);
  const fullJs = minJs === null ? injectFullSuffix(rawJs, suffix) : null;
  return [minJs, fullJs];
}

export function instrumentPlayerJs(rawJs: string): string {
  const sigName = extractSigFnName(rawJs);
  const nHook = extractNHook(rawJs);
  const suffix = buildInstrumentedSuffix(sigName, nHook);
  return injectFullSuffix(rawJs, suffix);
}

export function extractQueryParam(url: string, key: string): string | null {
  const q = url.indexOf('?');
  if (q < 0) return null;
  const query = url.slice(q + 1);
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    if (pair.slice(0, eq) === key) return percentDecode(pair.slice(eq + 1));
  }
  return null;
}

/** Replaces the first `key` query parameter (dropping duplicates), or appends it when absent. */
export function upsertQueryParam(url: string, key: string, value: string): string {
  const encodedVal = percentEncode(value);
  const q = url.indexOf('?');
  if (q < 0) return `${url}?${key}=${encodedVal}`;
  const base = url.slice(0, q);
  const query = url.slice(q + 1);
  const params: string[] = [];
  let replaced = false;
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    if (eq >= 0 && pair.slice(0, eq) === key) {
      if (!replaced) {
        params.push(`${key}=${encodedVal}`);
        replaced = true;
      }
      continue;
    }
    params.push(pair);
  }
  if (!replaced) params.push(`${key}=${encodedVal}`);
  return `${base}?${params.join('&')}`;
}

interface DiskPlayerMeta {
  player_id: string;
  player_url: string;
  sts?: number;
  cached_at_secs: number;
}

interface DiskMinCacheHit {
  playerId: string;
  playerUrl: string;
  sts: number;
  minJs: string;
}

interface DiskPlayerHit {
  playerId: string;
  playerUrl: string;
  rawJs: string;
}

function unixSecsNow(): number {
  return Math.floor(Date.now() / 1000);
}

function primaryCacheDir(): string {
  return join(tmpdir(), 'nodelink-yt-cipher');
}

function cacheDirsForRead(): string[] {
  const dirs = [primaryCacheDir(), join(tmpdir(), 'rustlink-yt-cipher')];
  return [...new Set(dirs)];
}

function readDiskMeta(): DiskPlayerMeta | null {
  for (const dir of cacheDirsForRead()) {
    const p = join(dir, 'latest.json');
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
      if (
        typeof raw['player_id'] !== 'string' ||
        typeof raw['player_url'] !== 'string' ||
        typeof raw['cached_at_secs'] !== 'number'
      ) {
        continue;
      }
      return {
        player_id: raw['player_id'],
        player_url: raw['player_url'],
        sts: typeof raw['sts'] === 'number' ? raw['sts'] : 0,
        cached_at_secs: raw['cached_at_secs'],
      };
    } catch {
      // try next directory
    }
  }
  return null;
}

function readCachedJsFile(name: string): string | null {
  for (const dir of cacheDirsForRead()) {
    const p = join(dir, name);
    if (!existsSync(p)) continue;
    try {
      const s = readFileSync(p, 'utf8');
      if (s !== '') return s;
    } catch {
      // try next
    }
  }
  return null;
}

function readDiskPlayerJs(playerId: string): string | null {
  return readCachedJsFile(`${playerId}.js`);
}

function loadDiskCachedMin(): DiskMinCacheHit | null {
  const meta = readDiskMeta();
  if (!meta) return null;
  const sts = meta.sts ?? 0;
  if (sts === 0 || unixSecsNow() - meta.cached_at_secs >= PLAYER_CACHE_TTL_MS / 1000) {
    return null;
  }
  const minJs = readCachedJsFile(`${meta.player_id}.min.js`);
  if (minJs === null) return null;
  return {
    playerId: meta.player_id,
    playerUrl: meta.player_url,
    sts,
    minJs,
  };
}

function loadDiskCachedPlayer(): DiskPlayerHit | null {
  const meta = readDiskMeta();
  if (!meta) return null;
  if (unixSecsNow() - meta.cached_at_secs >= PLAYER_CACHE_TTL_MS / 1000) return null;
  const rawJs = readDiskPlayerJs(meta.player_id);
  if (rawJs === null) return null;
  return { playerId: meta.player_id, playerUrl: meta.player_url, rawJs };
}

function saveDiskMinCache(playerId: string, minJs: string): void {
  try {
    const dir = primaryCacheDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${playerId}.min.js`), minJs, 'utf8');
  } catch {
    // best effort
  }
}

function removeDiskMinCache(playerId: string): void {
  for (const dir of cacheDirsForRead()) {
    try {
      rmSync(join(dir, `${playerId}.min.js`), { force: true });
    } catch {
      // best effort
    }
  }
}

function saveDiskRawPlayerJs(playerId: string, js: string): void {
  try {
    const dir = primaryCacheDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${playerId}.js`), js, 'utf8');
  } catch {
    // best effort
  }
}

function saveDiskLatestMeta(playerId: string, playerUrl: string, sts: number): void {
  try {
    const dir = primaryCacheDir();
    mkdirSync(dir, { recursive: true });
    const meta: DiskPlayerMeta = {
      player_id: playerId,
      player_url: playerUrl,
      sts,
      cached_at_secs: unixSecsNow(),
    };
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(meta), 'utf8');
  } catch {
    // best effort
  }
}

function isVmTimeout(e: unknown): boolean {
  const msg = errorMessage(e);
  return /timed out|Script execution/i.test(msg);
}

class CipherVm {
  ctx: vm.Context | null = null;
  caps: LoadedCapabilities = { hasSig: false, hasN: false };

  loadPlayer(playerUrl: string, instrumentedJs: string): LoadedCapabilities {
    let ctx: vm.Context;
    try {
      ctx = vm.createContext({});
    } catch (e) {
      throw new Error(`cipher QuickJS runtime error: ${errorMessage(e)}`);
    }
    try {
      vm.runInContext(PLAYER_STUB_JS, ctx, { timeout: CIPHER_LOAD_TIMEOUT_MS });
    } catch (e) {
      throw new Error(`cipher stub eval failed: ${errorMessage(e)}`);
    }
    try {
      vm.runInContext(instrumentedJs, ctx, { timeout: CIPHER_LOAD_TIMEOUT_MS });
    } catch (e) {
      if (isVmTimeout(e)) throw new Error('base.js QuickJS load timed out');
      throw new Error(`base.js eval failed for ${playerUrl}: ${errorMessage(e)}`);
    }
    let hasSig = false;
    let hasN = false;
    try {
      hasSig = vm.runInContext(
        "typeof _yt_player.__rustlink_solve_sig === 'function'",
        ctx,
        { timeout: 1000 },
      ) === true;
      hasN = vm.runInContext(
        "typeof _yt_player.__rustlink_solve_n === 'function'",
        ctx,
        { timeout: 1000 },
      ) === true;
    } catch {
      // treat probe failures as missing capability
    }
    this.ctx = ctx;
    this.caps = { hasSig, hasN };
    return this.caps;
  }

  solveSig(url: string, sp: string, sig: string): string {
    const ctx = this.ctx;
    if (!ctx) throw new Error('cipher player JS not loaded');
    let result: unknown;
    try {
      result = vm.runInContext(
        `_yt_player.__rustlink_solve_sig(${JSON.stringify(url)}, ${JSON.stringify(sp)}, ${JSON.stringify(sig)})`,
        ctx,
        { timeout: CIPHER_SOLVE_TIMEOUT_MS },
      );
    } catch (e) {
      if (isVmTimeout(e)) throw new Error('cipher solve_sig timed out');
      throw new Error(`__rustlink_solve_sig error: ${errorMessage(e)}`);
    }
    if (typeof result !== 'string' || result === '') {
      throw new Error('__rustlink_solve_sig returned empty');
    }
    return result;
  }

  solveN(nVal: string): string {
    const ctx = this.ctx;
    if (!ctx) throw new Error('cipher player JS not loaded');
    let result: unknown;
    try {
      result = vm.runInContext(
        `_yt_player.__rustlink_solve_n(${JSON.stringify(nVal)})`,
        ctx,
        { timeout: CIPHER_SOLVE_TIMEOUT_MS },
      );
    } catch (e) {
      if (isVmTimeout(e)) throw new Error('cipher solve_n timed out');
      throw new Error(`__rustlink_solve_n error: ${errorMessage(e)}`);
    }
    if (typeof result !== 'string' || result === '') {
      throw new Error('__rustlink_solve_n returned empty');
    }
    return result;
  }
}

interface CachedPlayer {
  playerUrl: string;
  sts: number;
  caps: LoadedCapabilities;
  fetchedAt: number;
}

/**
 * Local YouTube player script (`base.js`) solver powered by a Node `vm` sandbox.
 * Extracts `signatureTimestamp` (`sts`) and solves encrypted `sig`/`n` parameters locally.
 */
export class LocalCipherSolver {
  readonly client: HttpClient;
  private worker: CipherVm | null = null;
  private cached: CachedPlayer | null = null;
  private lastStats: CipherLoadStats | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(client: HttpClient = buildHttpClient()) {
    this.client = client;
  }

  static withClient(client: HttpClient): LocalCipherSolver {
    return new LocalCipherSolver(client);
  }

  get lastLoadStats(): CipherLoadStats | null {
    return this.lastStats;
  }

  /** Pre-warms the player script download, VM compilation, and solver verification. */
  async warmup(): Promise<[playerUrl: string, sts: number]> {
    const loaded = await this.ensureLoaded();
    return [loaded.playerUrl, loaded.sts];
  }

  /** Returns cached `(playerUrl, sts)` (refreshing every 6h). */
  async getPlayerSts(): Promise<[playerUrl: string, sts: number] | null> {
    try {
      const loaded = await this.ensureLoaded();
      return [loaded.playerUrl, loaded.sts];
    } catch {
      return null;
    }
  }

  /** Resolves the `n` throttling parameter and optional encrypted signature locally. */
  async resolveUrl(
    streamUrl: string,
    encryptedSignature: string | null,
    signatureKey: string | null,
  ): Promise<string> {
    const loaded = await this.ensureLoaded();
    let workingUrl = streamUrl;

    if (encryptedSignature !== null && encryptedSignature !== '') {
      if (!loaded.caps.hasSig) {
        throw new Error('local base.js solver did not locate signature decipherer');
      }
      const sp =
        signatureKey !== null && signatureKey !== '' ? signatureKey : 'signature';
      const decSig = this.solveSig(workingUrl, sp, encryptedSignature);
      workingUrl = upsertQueryParam(workingUrl, sp, decSig);
      workingUrl = upsertQueryParam(workingUrl, 'alr', 'yes');
    }

    const oldN = extractQueryParam(workingUrl, 'n');
    if (oldN !== null && oldN !== '') {
      if (!loaded.caps.hasN) {
        throw new Error('local base.js solver did not locate n-challenge decipherer');
      }
      const newN = this.solveN(oldN);
      workingUrl = upsertQueryParam(workingUrl, 'n', newN);
    }
    return workingUrl;
  }

  /** Visible for tests: builds the query-string solver helpers. */
  static queryParam(url: string, key: string): string | null {
    return queryParam(extractQueryParam(url, key) !== null ? `?${key}=x` : '', key);
  }

  private solveSig(url: string, sp: string, sig: string): string {
    const worker = this.worker;
    if (!worker) throw new Error('cipher QuickJS worker not initialized');
    return worker.solveSig(url, sp, sig);
  }

  private solveN(nVal: string): string {
    const worker = this.worker;
    if (!worker) throw new Error('cipher QuickJS worker not initialized');
    return worker.solveN(nVal);
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockChain.then(fn, fn);
    this.lockChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isFresh(c: CachedPlayer | null): c is CachedPlayer {
    return (
      c !== null &&
      Date.now() - c.fetchedAt < PLAYER_CACHE_TTL_MS &&
      this.worker !== null
    );
  }

  private async ensureLoaded(): Promise<CachedPlayer> {
    if (this.isFresh(this.cached)) return this.cached;
    return this.runExclusive(async () => {
      if (this.isFresh(this.cached)) return this.cached;
      if (this.worker === null) this.worker = new CipherVm();
      const worker = this.worker;

      const tTotal = Date.now();

      // Fast path: disk-cached tree-shaken cipher bundle (~140 KB).
      const minHit = loadDiskCachedMin();
      if (minHit !== null) {
        const tQjs = Date.now();
        try {
          const caps = worker.loadPlayer(minHit.playerUrl, minHit.minJs);
          if (caps.hasN && caps.hasSig) {
            this.lastStats = {
              playerUrl: minHit.playerUrl,
              sts: minHit.sts,
              minimalUsed: true,
              minimalErr: null,
              hasSig: caps.hasSig,
              hasN: caps.hasN,
              jsBytes: Buffer.byteLength(minHit.minJs, 'utf8'),
              qjsLoadMs: Date.now() - tQjs,
            };
            const cached: CachedPlayer = {
              playerUrl: minHit.playerUrl,
              sts: minHit.sts,
              caps,
              fetchedAt: Date.now(),
            };
            this.cached = cached;
            return cached;
          }
          removeDiskMinCache(minHit.playerId);
        } catch {
          removeDiskMinCache(minHit.playerId);
        }
      }

      let playerId: string;
      let playerUrl: string;
      let rawJs: string;
      const diskPlayer = loadDiskCachedPlayer();
      if (diskPlayer !== null) {
        playerId = diskPlayer.playerId;
        playerUrl = diskPlayer.playerUrl;
        rawJs = diskPlayer.rawJs;
      } else {
        let iframeResp;
        try {
          iframeResp = await this.client.request('https://www.youtube.com/iframe_api', {
            method: 'GET',
            headers: { 'user-agent': BROWSER_USER_AGENT },
          });
        } catch (e) {
          throw new Error(`iframe_api fetch failed: ${errorMessage(e)}`);
        }
        if (iframeResp.status < 200 || iframeResp.status >= 300) {
          throw new Error(`iframe_api status failed: HTTP status ${iframeResp.status}`);
        }
        let iframeBody: string;
        try {
          iframeBody = iframeResp.text();
        } catch (e) {
          throw new Error(`iframe_api read failed: ${errorMessage(e)}`);
        }
        const extractedId = extractPlayerIdFromIframe(iframeBody);
        if (extractedId === null) {
          throw new Error('failed to extract player_id from iframe_api');
        }
        playerId = extractedId;
        playerUrl = `https://www.youtube.com/s/player/${playerId}/player_ias.vflset/en_US/base.js`;

        const diskJs = readDiskPlayerJs(playerId);
        if (diskJs !== null) {
          rawJs = diskJs;
        } else {
          let jsResp;
          try {
            jsResp = await this.client.request(playerUrl, {
              method: 'GET',
              headers: { 'user-agent': BROWSER_USER_AGENT },
            });
          } catch (e) {
            throw new Error(`base.js fetch failed: ${errorMessage(e)}`);
          }
          if (jsResp.status < 200 || jsResp.status >= 300) {
            throw new Error(`base.js status failed: HTTP status ${jsResp.status}`);
          }
          try {
            rawJs = jsResp.text();
          } catch (e) {
            throw new Error(`base.js read failed: ${errorMessage(e)}`);
          }
          saveDiskRawPlayerJs(playerId, rawJs);
        }
      }
      void tTotal;

      const sts = extractStsFromPlayerJs(rawJs);
      if (sts === null) throw new Error('signatureTimestamp missing in base.js');

      const [minJsOpt, fullJsOpt] = buildInstrumentedPair(rawJs);
      saveDiskLatestMeta(playerId, playerUrl, sts);

      const tQjs = Date.now();
      let loadedCaps: { caps: LoadedCapabilities; jsBytes: number } | null = null;
      let minimalErr: string | null = null;
      if (minJsOpt !== null) {
        const minJs = minJsOpt;
        try {
          const caps = worker.loadPlayer(playerUrl, minJs);
          if (caps.hasN && caps.hasSig) {
            saveDiskMinCache(playerId, minJs);
            loadedCaps = { caps, jsBytes: Buffer.byteLength(minJs, 'utf8') };
          } else {
            minimalErr =
              `incomplete caps: has_n=${caps.hasN}, has_sig=${caps.hasSig}` +
              ` (len=${Buffer.byteLength(minJs, 'utf8')})`;
          }
        } catch (e) {
          minimalErr = errorMessage(e);
        }
      } else {
        minimalErr = 'extract_minimal_cipher_js returned None';
      }

      let caps: LoadedCapabilities;
      let minimalUsed: boolean;
      let jsBytes: number;
      if (loadedCaps !== null) {
        caps = loadedCaps.caps;
        minimalUsed = true;
        jsBytes = loadedCaps.jsBytes;
      } else {
        const fullJs = fullJsOpt ?? instrumentPlayerJs(rawJs);
        caps = worker.loadPlayer(playerUrl, fullJs);
        minimalUsed = false;
        jsBytes = Buffer.byteLength(fullJs, 'utf8');
      }

      this.lastStats = {
        playerUrl,
        sts,
        minimalUsed,
        minimalErr,
        hasSig: caps.hasSig,
        hasN: caps.hasN,
        jsBytes,
        qjsLoadMs: Date.now() - tQjs,
      };

      const cached: CachedPlayer = {
        playerUrl,
        sts,
        caps,
        fetchedAt: Date.now(),
      };
      this.cached = cached;
      return cached;
    });
  }
}

// Keep existsSync referenced for bundlers/tree-shakers; also useful for diagnostics.
void existsSync;
