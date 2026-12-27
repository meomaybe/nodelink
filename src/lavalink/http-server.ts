import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { EngineError, errorMessage } from '../core-types/error.js';
import { toSnowflake, type Snowflake, type SnowflakeInput } from '../core-types/id.js';
import type { LoadResult, ResolvedTrack } from '../core-types/track.js';
import { decodeTrack, encodeTrack } from './codec.js';
import { NodeLinkEngine } from './engine.js';
import {
  filterStateFromLavalinkJson,
  rustlinkEventToLavalinkV4Json,
  trackToLavalinkJson,
} from './events.js';

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 2333;
const DEFAULT_PASSWORD = 'youshallnotpass';
const VERSION_STRING = '4.0.0-rustlink';

/** Configuration for the Lavalink v4 compatible HTTP + WebSocket server. */
export interface LavalinkServerConfig {
  /** Bind host (default `0.0.0.0`). */
  host?: string;
  /** Bind port (default `2333`; use `0` for an ephemeral port). */
  port?: number;
  /** Optional `host:port` form matching Rustlink's `LavalinkServerConfig.bind_addr`. */
  bindAddr?: string;
  /** Authorization password; empty string disables auth. */
  password?: string;
  /** Default Discord bot user ID used for Voice Gateway IDENTIFY. */
  botUserId?: SnowflakeInput | null;
}

interface ResolvedServerConfig {
  host: string;
  port: number;
  password: string;
  botUserId: Snowflake | null;
}

function parseBindAddr(bindAddr: string): { host: string; port: number } {
  const trimmed = bindAddr.trim();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end > 0 && trimmed[end + 1] === ':') {
      const host = trimmed.slice(1, end);
      const port = Number(trimmed.slice(end + 2));
      if (Number.isInteger(port) && port >= 0 && port <= 65535) return { host, port };
    }
  }
  const idx = trimmed.lastIndexOf(':');
  if (idx > 0) {
    const host = trimmed.slice(0, idx);
    const portStr = trimmed.slice(idx + 1);
    if (/^\d+$/.test(portStr)) {
      const port = Number(portStr);
      if (port >= 0 && port <= 65535) return { host: host || DEFAULT_HOST, port };
    }
  }
  return { host: trimmed || DEFAULT_HOST, port: DEFAULT_PORT };
}

function resolveServerConfig(config: LavalinkServerConfig = {}): ResolvedServerConfig {
  let host = config.host ?? DEFAULT_HOST;
  let port = config.port ?? DEFAULT_PORT;
  if (config.bindAddr !== undefined) {
    const parsed = parseBindAddr(config.bindAddr);
    host = parsed.host;
    port = parsed.port;
  }
  const password = config.password ?? DEFAULT_PASSWORD;
  const botUserId =
    config.botUserId === undefined || config.botUserId === null
      ? null
      : toSnowflake(config.botUserId);
  return { host, port, password, botUserId };
}

/** Handle to a running Lavalink v4 HTTP + WebSocket server. */
export interface LavalinkServerHandle {
  /** Underlying Node HTTP server. */
  readonly server: http.Server;
  /** Actual bound host. */
  readonly host: string;
  /** Actual bound port (resolved when `port: 0` was requested). */
  readonly port: number;
  /** Base HTTP URL, e.g. `http://127.0.0.1:2333`. */
  readonly url: string;
  /** WebSocket URL for Lavalink clients, e.g. `ws://127.0.0.1:2333/v4/websocket`. */
  readonly wsUrl: string;
  /** Gracefully closes all WebSocket clients and the HTTP listener. */
  close(): Promise<void>;
}

let sessionCounter = 1;

function nextSessionId(): string {
  return `rustlink-${process.pid}-${sessionCounter++}`;
}

function writeJson(
  res: ServerResponse,
  status: number,
  reason: string,
  payload: unknown,
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, reason, {
    'Content-Type': 'application/json',
    'Content-Length': String(body.length),
    'Lavalink-Api-Version': '4',
  });
  res.end(body);
}

function writeText(res: ServerResponse, status: number, reason: string, body: string): void {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, reason, {
    'Content-Type': 'text/plain',
    'Content-Length': String(buf.length),
  });
  res.end(buf);
}

function writeEmpty(res: ServerResponse, status: number, reason: string): void {
  res.writeHead(status, reason, { 'Content-Length': '0' });
  res.end();
}

function writeRawJson(
  socket: Duplex,
  status: number,
  reason: string,
  payload: unknown,
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const text =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    'Content-Type: application/json\r\n' +
    `Content-Length: ${body.length}\r\n` +
    'Connection: close\r\n\r\n';
  try {
    socket.end(Buffer.concat([Buffer.from(text, 'utf8'), body]));
  } catch {
    socket.destroy();
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const limit = 16 * 1024 * 1024;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    total += buf.length;
    if (total > limit) break;
  }
  return Buffer.concat(chunks);
}

function parseJsonBody(body: Buffer, fallback: unknown): unknown {
  if (body.length === 0) return fallback;
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    return fallback;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asU64(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

function asF64(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function hexVal(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
}

/** Matches Rustlink's `percent_decode`: `+` becomes space, invalid escapes pass through. */
function percentDecode(input: string): string {
  const b = Buffer.from(input, 'utf8');
  const out: number[] = [];
  let i = 0;
  while (i < b.length) {
    if (b[i] === 0x25 && i + 2 < b.length) {
      const hi = hexVal(b[i + 1]!);
      const lo = hexVal(b[i + 2]!);
      if (hi >= 0 && lo >= 0) {
        out.push((hi << 4) | lo);
        i += 3;
        continue;
      }
    }
    out.push(b[i] === 0x2b ? 0x20 : b[i]!);
    i += 1;
  }
  return Buffer.from(out).toString('utf8');
}

function queryParam(query: string, key: string): string | null {
  for (const pair of query.split('&')) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    if (pair.slice(0, idx) === key) {
      return percentDecode(pair.slice(idx + 1));
    }
  }
  return null;
}

/** Parses a non-negative decimal u64 string into canonical decimal string, or null. */
function parseU64String(s: string): string | null {
  if (!/^\d+$/.test(s)) return null;
  try {
    const value = BigInt(s);
    if (value > 0xffffffffffffffffn) return null;
    return value.toString();
  } catch {
    return null;
  }
}

function buildInfoPayload(): Record<string, unknown> {
  return {
    version: {
      semver: '4.0.0-rustlink',
      major: 4,
      minor: 0,
      patch: 0,
      preRelease: 'rustlink',
    },
    buildTime: 0,
    git: { branch: 'main', commit: 'rustlink', commitTime: 0 },
    jvm: 'rustc-native',
    lavaplayer: 'rustlink-media-core',
    sourceManagers: ['youtube', 'spotify', 'soundcloud', 'hls', 'http', 'local'],
    filters: [
      'volume',
      'equalizer',
      'timescale',
      'karaoke',
      'tremolo',
      'vibrato',
      'rotation',
      'lowPass',
      'distortion',
      'channelMix',
    ],
    plugins: [
      { name: 'rustlink-youtube-quickjs', version: '1.0.0' },
      { name: 'rustlink-sabr-ump', version: '1.0.0' },
    ],
  };
}

async function resolvePatchTrack(
  engine: NodeLinkEngine,
  encoded: string | null,
  identifier: string | null,
): Promise<ResolvedTrack | null> {
  if (encoded !== null) {
    try {
      const dec = decodeTrack(encoded);
      return await engine.sourceEngine().resolveTrack(dec.info);
    } catch {
      return null;
    }
  }
  if (identifier !== null) {
    try {
      const loaded: LoadResult = await engine.loadTracks(identifier, null);
      if (loaded.kind === 'Track') return loaded.track;
      if (loaded.kind === 'Search' && loaded.tracks.length > 0) {
        return await engine.sourceEngine().resolveTrack(loaded.tracks[0]!);
      }
      if (loaded.kind === 'Playlist' && loaded.playlist.tracks.length > 0) {
        return await engine.sourceEngine().resolveTrack(loaded.playlist.tracks[0]!);
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function handlePlayerPatch(
  engine: NodeLinkEngine,
  sessionId: string,
  guildId: Snowflake,
  query: string,
  body: Buffer,
): Promise<Record<string, unknown>> {
  const parsed = parseJsonBody(body, {});
  const patch: Record<string, unknown> = isRecord(parsed) ? parsed : {};
  const noReplaceRaw = queryParam(query, 'noReplace');
  const noReplace = noReplaceRaw === 'true' || noReplaceRaw === '1';

  // Players are scoped per Discord bot user (the `User-Id` this WebSocket session
  // connected with). `'0'` is the fallback owner for headerless/unknown sessions.
  const patchUserId = engine.resolveUserId(sessionId);
  const owner = engine.sessionUserId(sessionId) ?? '0';
  const player = engine.getOrCreatePlayer(guildId, owner);
  if (patchUserId !== null) player.setBotUserId(patchUserId);

  // Voice update if provided.
  const voice = isRecord(patch['voice']) ? patch['voice'] : null;
  if (voice !== null) {
    const token = typeof voice['token'] === 'string' ? voice['token'] : '';
    const endpoint =
      typeof voice['endpoint'] === 'string' ? voice['endpoint'] : null;
    const voiceSessionId =
      typeof voice['sessionId'] === 'string' ? voice['sessionId'] : '';
    const channelRaw = voice['channelId'];
    const channelId =
      typeof channelRaw === 'string' ? parseU64String(channelRaw) : null;
    if (voiceSessionId !== '') {
      player.handleVoiceStateUpdate({
        guildId,
        channelId,
        userId: patchUserId ?? '1',
        sessionId: voiceSessionId,
      });
    }
    if (token !== '') {
      player.handleVoiceServerUpdate({
        guildId,
        token,
        endpoint,
      });
    }
  }

  // Filters / volume / paused / position.
  const volumeRaw = asU64(patch['volume']);
  const volOverride =
    volumeRaw !== null ? Math.min(1000, volumeRaw) / 100 : null;
  const filtersObj = isRecord(patch['filters']) ? patch['filters'] : null;
  if (filtersObj !== null) {
    player.setFilters(filterStateFromLavalinkJson(filtersObj, volOverride));
  } else if (volumeRaw !== null) {
    player.setVolume(Math.min(1000, volumeRaw));
  }
  if (typeof patch['paused'] === 'boolean') {
    player.setPaused(patch['paused']);
  }

  // Track stop / start shape. `position` is a start offset for a newly supplied track, and only
  // a seek against the current track when the PATCH does not carry a replacement/stop.
  const trackObj = isRecord(patch['track']) ? patch['track'] : null;
  const trackEncoded = trackObj !== null ? trackObj['encoded'] : undefined;
  const stopRequested =
    (trackObj !== null &&
      Object.prototype.hasOwnProperty.call(trackObj, 'encoded') &&
      trackEncoded === null) ||
    (Object.prototype.hasOwnProperty.call(patch, 'encodedTrack') &&
      patch['encodedTrack'] === null);
  const encodedCandidate =
    typeof trackEncoded === 'string'
      ? trackEncoded
      : typeof patch['encodedTrack'] === 'string'
        ? (patch['encodedTrack'] as string)
        : null;
  const identifierCandidate =
    trackObj !== null && typeof trackObj['identifier'] === 'string'
      ? (trackObj['identifier'] as string)
      : typeof patch['identifier'] === 'string'
        ? (patch['identifier'] as string)
        : null;
  const hasNewTrack =
    !stopRequested && (encodedCandidate !== null || identifierCandidate !== null);

  const positionRaw = asU64(patch['position']);
  if (positionRaw !== null && !hasNewTrack && !stopRequested) {
    try {
      player.seekMs(positionRaw);
    } catch {
      // no active track to seek
    }
  }

  if (stopRequested) {
    await player.stop();
  } else {
    const startPos = positionRaw;

    const resolved = await resolvePatchTrack(
      engine,
      encodedCandidate,
      identifierCandidate,
    );
    if (resolved !== null) {
      try {
        encodeTrack(resolved.info);
      } catch {
        // ignore
      }
      try {
        await player.playResolved(resolved, startPos ?? null, noReplace);
      } catch {
        // PATCH failures to start are logged and ignored by Rustlink; snapshot is still returned.
      }
    }
  }

  return player.toLavalinkV4Json();
}

type SessionRouteResult =
  | { kind: 'json'; status: number; reason: string; payload: unknown }
  | { kind: 'empty'; status: number; reason: string };

async function handleSessionRoute(
  engine: NodeLinkEngine,
  method: string,
  path: string,
  query: string,
  body: Buffer,
): Promise<SessionRouteResult | null> {
  if (!path.startsWith('/v4/sessions/')) return null;
  const rest = path.slice('/v4/sessions/'.length);
  const segs = rest.split('/').filter((s) => s !== '');
  const sessionId = segs[0];
  if (sessionId === undefined) return null;
  const maybePlayers = segs[1];
  // Players are scoped per Discord bot user (the `User-Id` this session connected with).
  // `'0'` is the fallback owner for sessions that never sent a `User-Id` header.
  const sessionUser = engine.sessionUserId(sessionId);
  const owner = sessionUser ?? '0';

  if (maybePlayers === undefined && method === 'PATCH') {
    const parsed = parseJsonBody(body, {});
    const rec = isRecord(parsed) ? parsed : {};
    const resuming = typeof rec['resuming'] === 'boolean' ? rec['resuming'] : false;
    const timeout = asU64(rec['timeout']) ?? 60;
    return {
      kind: 'json',
      status: 200,
      reason: 'OK',
      payload: { resuming, timeout },
    };
  }

  if (maybePlayers !== 'players') return null;

  const guildStr = segs[2];
  if (guildStr === undefined) {
    if (method === 'GET') {
      return {
        kind: 'json',
        status: 200,
        reason: 'OK',
        payload: engine.allPlayersV4Json(sessionUser),
      };
    }
    return null;
  }

  const guildId = parseU64String(guildStr);
  if (guildId === null) {
    return {
      kind: 'json',
      status: 400,
      reason: 'Bad Request',
      payload: { status: 400, message: 'Invalid guildId' },
    };
  }

  switch (method) {
    case 'GET': {
      const player = engine.getPlayer(guildId, owner);
      if (player === null) {
        return {
          kind: 'json',
          status: 404,
          reason: 'Not Found',
          payload: { status: 404, message: 'Player not found' },
        };
      }
      return {
        kind: 'json',
        status: 200,
        reason: 'OK',
        payload: player.toLavalinkV4Json(),
      };
    }
    case 'DELETE': {
      await engine.destroyPlayer(guildId, owner);
      return { kind: 'empty', status: 204, reason: 'No Content' };
    }
    case 'PATCH': {
      const snapshot = await handlePlayerPatch(engine, sessionId, guildId, query, body);
      return { kind: 'json', status: 200, reason: 'OK', payload: snapshot };
    }
    default:
      return null;
  }
}

async function handleRequest(
  engine: NodeLinkEngine,
  password: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method ?? '').toUpperCase();
  const target = req.url ?? '/';
  const qIdx = target.indexOf('?');
  const path = qIdx >= 0 ? target.slice(0, qIdx) : target;
  const query = qIdx >= 0 ? target.slice(qIdx + 1) : '';

  const authHeader = req.headers['authorization'];
  const auth = typeof authHeader === 'string' ? authHeader : '';
  if (password !== '' && auth !== password) {
    writeJson(res, 401, 'Unauthorized', {
      status: 401,
      error: 'Unauthorized',
      message: 'Invalid authorization password',
    });
    return;
  }

  if (method === 'GET' && path === '/version') {
    writeText(res, 200, 'OK', VERSION_STRING);
    return;
  }
  if (method === 'GET' && path === '/v4/info') {
    writeJson(res, 200, 'OK', buildInfoPayload());
    return;
  }
  if (method === 'GET' && path === '/v4/stats') {
    const s = engine.statsSnapshot();
    writeJson(
      res,
      200,
      'OK',
      rustlinkEventToLavalinkV4Json({
        kind: 'Stats',
        players: s.players,
        playingPlayers: s.playingPlayers,
        uptimeMs: s.uptimeMs,
      }),
    );
    return;
  }
  if (method === 'GET' && path === '/v4/loadtracks') {
    const identifier = queryParam(query, 'identifier') ?? '';
    try {
      const result = await engine.loadTracks(identifier, null);
      writeJson(res, 200, 'OK', engine.loadResultToV4Json(result));
    } catch (err) {
      writeJson(res, 200, 'OK', {
        loadType: 'error',
        data: {
          message: errorMessage(err),
          severity: 'fault',
          cause: 'rustlink::source_engine',
        },
      });
    }
    return;
  }
  if (method === 'GET' && path === '/v4/decodetrack') {
    const encoded = queryParam(query, 'encodedTrack') ?? '';
    try {
      const dec = decodeTrack(encoded);
      writeJson(res, 200, 'OK', trackToLavalinkJson(encoded, dec.info));
    } catch (err) {
      writeJson(res, 400, 'Bad Request', {
        status: 400,
        error: 'Bad Request',
        message: errorMessage(err),
      });
    }
    return;
  }
  if (method === 'POST' && path === '/v4/decodetracks') {
    const body = await readBody(req);
    const parsed = parseJsonBody(body, []);
    const list = Array.isArray(parsed) ? parsed : [];
    const decoded: unknown[] = [];
    for (const item of list) {
      if (typeof item !== 'string') continue;
      try {
        const dec = decodeTrack(item);
        decoded.push(trackToLavalinkJson(item, dec.info));
      } catch {
        // invalid entries are skipped like Rustlink
      }
    }
    writeJson(res, 200, 'OK', decoded);
    return;
  }

  const body = method === 'PATCH' || method === 'POST' ? await readBody(req) : Buffer.alloc(0);
  const sessionResult = await handleSessionRoute(engine, method, path, query, body);
  if (sessionResult !== null) {
    if (sessionResult.kind === 'empty') {
      writeEmpty(res, sessionResult.status, sessionResult.reason);
    } else {
      writeJson(res, sessionResult.status, sessionResult.reason, sessionResult.payload);
    }
    return;
  }

  writeJson(res, 404, 'Not Found', { status: 404, error: 'Not Found', path });
}

function serveWebSocket(
  ws: WebSocket,
  engine: NodeLinkEngine,
  sessionId: string,
  sessionUser: Snowflake | null,
): void {
  const send = (payload: string): boolean => {
    if (ws.readyState !== ws.OPEN) return false;
    try {
      ws.send(payload, (err) => {
        if (err) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      });
      return true;
    } catch {
      return false;
    }
  };

  send(JSON.stringify({ op: 'ready', resumed: false, sessionId }));

  let unsubscribe: (() => void) | null = null;
  unsubscribe = engine.onEnvelope(({ targetUserId, event }) => {
    // Deliver player events only to the bot user that owns the player;
    // node-wide events (targetUserId === null, e.g. stats) go to everyone.
    // Sessions without a User-Id header keep the legacy receive-all behavior.
    if (targetUserId !== null && sessionUser !== null && targetUserId !== sessionUser) {
      return;
    }
    const text = JSON.stringify(rustlinkEventToLavalinkV4Json(event));
    if (!send(text)) {
      unsubscribe?.();
      unsubscribe = null;
    }
  });

  const cleanup = (): void => {
    if (unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
    engine.unregisterSession(sessionId);
  };

  ws.on('close', cleanup);
  ws.on('error', () => {
    cleanup();
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  });
  // Incoming Ping frames are answered automatically by the `ws` library (autoPong).
  ws.on('message', () => {
    // Lavalink clients do not send meaningful messages after identification.
  });
}

/**
 * Starts a Lavalink v4 compatible REST + WebSocket server on the configured bind address,
 * backed by `engine`. Mirrors Rustlink's `run_lavalink_v4_server`.
 */
export async function startLavalinkV4Server(
  engine: NodeLinkEngine,
  config: LavalinkServerConfig = {},
): Promise<LavalinkServerHandle> {
  const resolved = resolveServerConfig(config);
  if (resolved.botUserId !== null) {
    engine.setBotUserId(resolved.botUserId);
  }
  engine.startMonitor();

  const wss = new WebSocketServer({ noServer: true });
  const sessions = new Map<WebSocket, string>();

  const server = http.createServer({ maxHeaderSize: 256 * 1024 }, (req, res) => {
    void handleRequest(engine, resolved.password, req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        try {
          writeJson(res, 500, 'Internal Server Error', {
            status: 500,
            error: 'Internal Server Error',
            message: errorMessage(err),
          });
        } catch {
          // connection already gone
        }
      } else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const target = req.url ?? '/';
    const qIdx = target.indexOf('?');
    const path = qIdx >= 0 ? target.slice(0, qIdx) : target;
    const authHeader = req.headers['authorization'];
    const auth = typeof authHeader === 'string' ? authHeader : '';
    const upgradeHeader = req.headers['upgrade'];
    const isWsUpgrade =
      typeof upgradeHeader === 'string' && upgradeHeader.toLowerCase() === 'websocket';

    if (resolved.password !== '' && auth !== resolved.password) {
      writeRawJson(socket, 401, 'Unauthorized', {
        status: 401,
        error: 'Unauthorized',
        message: 'Invalid authorization password',
      });
      return;
    }
    if (!isWsUpgrade || (path !== '/v4/websocket' && path !== '/')) {
      writeRawJson(socket, 404, 'Not Found', {
        status: 404,
        error: 'Not Found',
        path,
      });
      return;
    }

    const rawUserId = req.headers['user-id'];
    let wsUserId: Snowflake | null = null;
    if (typeof rawUserId === 'string') {
      wsUserId = parseU64String(rawUserId.trim());
    }
    if (wsUserId !== null) {
      engine.setBotUserId(wsUserId);
    }
    const sessionId = nextSessionId();
    if (wsUserId !== null) {
      engine.registerSession(sessionId, wsUserId);
    }

    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        sessions.set(ws, sessionId);
        ws.on('close', () => {
          sessions.delete(ws);
        });
        serveWebSocket(ws, engine, sessionId, wsUserId);
      });
    } catch {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  server.on('clientError', (_err, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    } catch {
      // ignore
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(EngineError.io(`failed to bind ${resolved.host}:${resolved.port}: ${err.message}`));
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(resolved.port, resolved.host);
  });

  const addr = server.address();
  let boundHost = resolved.host;
  let boundPort = resolved.port;
  if (addr && typeof addr === 'object') {
    boundHost = addr.address;
    boundPort = addr.port;
  }
  const urlHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
  const url = `http://${urlHost}:${boundPort}`;
  const wsUrl = `ws://${urlHost}:${boundPort}/v4/websocket`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const ws of sessions.keys()) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    sessions.clear();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
      // wss.close waits for clients; they have been terminated above.
    });
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Close idle keep-alive sockets so shutdown does not hang.
      server.closeAllConnections?.();
    });
    engine.stopMonitor();
  };

  return {
    server,
    host: boundHost,
    port: boundPort,
    url,
    wsUrl,
    close,
  };
}

/** Alias matching Rustlink's `run_lavalink_v4_server`. */
export const runLavalinkV4Server = startLavalinkV4Server;

export const DEFAULT_LAVALINK_SERVER_CONFIG: Required<Omit<LavalinkServerConfig, 'bindAddr'>> = {
  host: DEFAULT_HOST,
  port: DEFAULT_PORT,
  password: DEFAULT_PASSWORD,
  botUserId: null,
};
