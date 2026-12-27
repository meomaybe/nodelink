/**
 * Bot Discord đơn giản dùng NodeLink (không cần discord.js).
 *
 * - Gateway v10 + REST v10 viết trực tiếp bằng `ws` và `fetch`.
 * - Voice gateway / UDP / DAVE / Opus / nhạc do NodeLink (`createNodeLink`) lo.
 * - Lệnh theo tiền tố `?` (xem `?help`).
 *
 * Chạy:
 *   npm run bot
 *   # hoặc
 *   node --import tsx examples/discord-bot.ts
 *
 * Token lấy từ biến môi trường `DISCORD_TOKEN` (hoặc file `.env` cạnh package).
 * Không hardcode token trong source.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import WebSocket, { type RawData } from 'ws';
import {
  createNodeLink,
  errorMessage,
  type LoadResult,
  type NodeLinkEngine,
  type ResolvedTrack,
  type RustlinkEvent,
  type TrackInfo,
  type VoiceStateUpdate,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Cấu hình & tiện ích
// ---------------------------------------------------------------------------

for (const file of ['.env', '.env.local']) {
  try {
    process.loadEnvFile?.(file);
  } catch {
    // thiếu file .env là bình thường
  }
}

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1] ?? null;
  return null;
}

const TOKEN = (process.env.DISCORD_TOKEN ?? process.env.DISCORD_BOT_TOKEN ?? argValue('--token') ?? '').trim();
if (TOKEN === '') {
  console.error('Thiếu DISCORD_TOKEN. Đặt biến môi trường hoặc tạo file .env (xem .env.example).');
  process.exit(1);
}

const API_BASE = 'https://discord.com/api/v10';
const PREFIX = '?';
const MAX_QUEUE = 100;
const INTENTS =
  (1 << 0) | // GUILDS
  (1 << 7) | // GUILD_VOICE_STATES
  (1 << 9) | // GUILD_MESSAGES
  (1 << 12) | // DIRECT_MESSAGES
  (1 << 15); // MESSAGE_CONTENT

/** Chỉ dùng khi tự test bằng tin nhắn do chính bot gửi (bot không ở trong voice channel). */
let testVoiceChannelId: string | null = (process.env.BOT_TEST_VOICE_CHANNEL ?? argValue('--test-voice') ?? '').trim() || null;

function log(message: string): void {
  const time = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  console.log(`[${time}] ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max = 1900): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return 'N/A';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function trackLabel(info: TrackInfo): string {
  const live = info.isStream ? ' 🔴 LIVE' : '';
  return `**${info.title}** — ${info.author} \`[${info.isStream ? 'live' : formatDuration(info.durationMs)}]\`${live}`;
}

// ---------------------------------------------------------------------------
// Discord REST
// ---------------------------------------------------------------------------

async function discordRest(method: string, path: string, body?: unknown): Promise<unknown> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(API_BASE + path, {
      method,
      headers: {
        Authorization: `Bot ${TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'DiscordBot (https://github.com/rustlink/nodelink, 0.1.0)',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 429) {
      const retry = (await response.json().catch(() => ({}))) as { retry_after?: number };
      const waitMs = Math.min(10_000, Math.max(250, Math.ceil((retry.retry_after ?? 1) * 1000)));
      await sleep(waitMs);
      continue;
    }
    const text = await response.text();
    let parsed: unknown = null;
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      const detail = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
      throw new Error(`Discord REST ${method} ${path} -> ${response.status}: ${String(detail).slice(0, 300)}`);
    }
    return parsed;
  }
  throw new Error(`Discord REST ${method} ${path}: bị rate limit quá nhiều lần`);
}

async function sendMessage(channelId: string, content: string): Promise<string | null> {
  try {
    const result = (await discordRest('POST', `/channels/${channelId}/messages`, {
      content: truncate(content),
      allowed_mentions: { parse: [] },
    })) as { id?: string } | null;
    return result?.id ?? null;
  } catch (err) {
    log(`Không gửi được tin nhắn tới kênh ${channelId}: ${errorMessage(err)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Kiểu dữ liệu Gateway
// ---------------------------------------------------------------------------

interface DiscordUser {
  id: string;
  username: string;
  bot?: boolean;
}

interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DiscordUser;
  member?: { nick?: string | null; user?: DiscordUser };
  content: string;
}

interface DiscordVoiceState {
  guild_id?: string;
  channel_id: string | null;
  user_id: string;
  session_id?: string;
}

interface DiscordVoiceServer {
  guild_id: string;
  token: string;
  endpoint: string | null;
}

interface DiscordChannel {
  id: string;
  name?: string;
  type: number;
}

interface DiscordGuildCreate {
  id: string;
  name?: string;
  channels?: DiscordChannel[];
  voice_states?: DiscordVoiceState[];
}

interface GatewayEnvelope {
  op: number;
  t?: string | null;
  s?: number | null;
  d?: unknown;
}

function rawToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return Buffer.from(data as ArrayBufferLike).toString('utf8');
}

// ---------------------------------------------------------------------------
// Discord Gateway v10 (identify / heartbeat / resume / reconnect)
// ---------------------------------------------------------------------------

interface GatewayHandlers {
  onReady(user: DiscordUser): void;
  onDispatch(type: string, data: unknown): void;
  onFatal(message: string): void;
}

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

class DiscordGateway {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatAckTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private acked = true;
  private stopped = false;
  private connecting = false;
  private reconnectAttempts = 0;
  private heartbeatSentAt = 0;
  private lastPingMs: number | null = null;
  private ready = false;

  constructor(
    private readonly token: string,
    private readonly intents: number,
    private readonly handlers: GatewayHandlers,
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000, 'shutdown');
    } catch {
      // ignore
    }
  }

  isReady(): boolean {
    return this.ready && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  pingMs(): number | null {
    return this.lastPingMs;
  }

  /** Gửi Op 4 Voice State Update; trả về false nếu gateway chưa sẵn sàng. */
  updateVoiceState(guildId: string, channelId: string | null): boolean {
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN || !this.ready) return false;
    ws.send(
      JSON.stringify({
        op: 4,
        d: { guild_id: guildId, channel_id: channelId, self_mute: false, self_deaf: false },
      }),
    );
    return true;
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatAckTimer !== null) {
      clearTimeout(this.heartbeatAckTimer);
      this.heartbeatAckTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private connect(): void {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    const base = this.sessionId !== null && this.resumeUrl !== null ? this.resumeUrl : 'wss://gateway.discord.gg';
    const url = `${base.replace(/\/+$/, '')}/?v=10&encoding=json`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.connecting = false;
      log(`Không tạo được WebSocket gateway: ${errorMessage(err)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let opened = false;

    ws.on('open', () => {
      if (this.ws !== ws) return;
      opened = true;
      this.connecting = false;
    });

    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      let envelope: GatewayEnvelope;
      try {
        envelope = JSON.parse(rawToString(data)) as GatewayEnvelope;
      } catch {
        return;
      }
      void this.handleEnvelope(ws, envelope).catch((err: unknown) => {
        log(`Lỗi xử lý gateway: ${errorMessage(err)}`);
      });
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      log(`Gateway WebSocket lỗi${opened ? '' : ' khi kết nối'}: ${err.message}`);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connecting = false;
      this.ready = false;
      this.clearTimers();
      const reason = reasonBuf.toString('utf8');
      if (this.stopped) return;
      if (FATAL_CLOSE_CODES.has(code)) {
        this.stopped = true;
        const message = `Gateway đóng vĩnh viễn (code ${code}${reason ? `: ${reason}` : ''}). Kiểm tra token, intents và cấu hình bot.`;
        log(message);
        this.handlers.onFatal(message);
        return;
      }
      log(`Gateway đóng (code ${code}${reason ? `: ${reason}` : ''}); sẽ kết nối lại...`);
      if (code === 4009) {
        // Session hết hạn -> identify lại từ đầu.
        this.sessionId = null;
        this.resumeUrl = null;
        this.seq = null;
      }
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const base = Math.min(15_000, 1_000 * 2 ** Math.min(this.reconnectAttempts, 4));
    const delay = base + Math.floor(Math.random() * 500);
    this.reconnectAttempts += 1;
    log(`Kết nối lại gateway sau ${delay}ms (lần thử ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private sendJson(op: number, d: unknown): void {
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ op, d }));
  }

  private sendHeartbeat(): void {
    if (this.ws === null || this.ws.readyState !== WebSocket.OPEN) return;
    this.heartbeatSentAt = Date.now();
    this.sendJson(1, this.seq);
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    if (this.heartbeatAckTimer !== null) {
      clearTimeout(this.heartbeatAckTimer);
      this.heartbeatAckTimer = null;
    }
    const interval = Math.max(1_000, Math.floor(intervalMs));
    this.acked = true;
    // Heartbeat đầu tiên sau jitter để tránh nhiều bot cùng nhịp.
    const firstDelay = Math.max(100, Math.floor(interval * (0.2 + Math.random() * 0.6)));
    this.heartbeatAckTimer = setTimeout(() => {
      this.heartbeatAckTimer = null;
      if (this.stopped) return;
      this.acked = true;
      this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (this.stopped) return;
        if (!this.acked) {
          log('Gateway không trả lời heartbeat; đóng để kết nối lại.');
          try {
            this.ws?.close(4000, 'heartbeat timeout');
          } catch {
            // ignore
          }
          return;
        }
        this.acked = false;
        this.sendHeartbeat();
      }, interval);
    }, firstDelay);
  }

  private async handleEnvelope(ws: WebSocket, envelope: GatewayEnvelope): Promise<void> {
    if (this.ws !== ws) return;
    if (typeof envelope.s === 'number') this.seq = envelope.s;
    switch (envelope.op) {
      case 0: {
        await this.handleDispatch(envelope.t ?? '', envelope.d);
        return;
      }
      case 1: {
        // Server yêu cầu heartbeat ngay.
        this.sendHeartbeat();
        return;
      }
      case 7: {
        log('Gateway yêu cầu reconnect (op 7).');
        ws.close(4000, 'reconnect requested');
        return;
      }
      case 9: {
        const canResume = envelope.d === true;
        log(`Gateway invalid session (op 9); resume=${canResume ? 'có' : 'không'}.`);
        if (!canResume) {
          this.sessionId = null;
          this.resumeUrl = null;
          this.seq = null;
        }
        ws.close(4000, 'invalid session');
        return;
      }
      case 10: {
        const d = (envelope.d ?? {}) as { heartbeat_interval?: number };
        const interval = typeof d.heartbeat_interval === 'number' ? d.heartbeat_interval : 41_250;
        this.startHeartbeat(interval);
        if (this.sessionId !== null) {
          log('Resume gateway session...');
          this.sendJson(6, { token: this.token, session_id: this.sessionId, seq: this.seq ?? 0 });
        } else {
          this.sendJson(2, {
            token: this.token,
            intents: this.intents,
            properties: { os: process.platform, browser: 'nodelink', device: 'nodelink' },
          });
        }
        return;
      }
      case 11: {
        this.acked = true;
        this.lastPingMs = Date.now() - this.heartbeatSentAt;
        return;
      }
      default:
        return;
    }
  }

  private async handleDispatch(type: string, data: unknown): Promise<void> {
    if (type === 'READY') {
      const d = (data ?? {}) as {
        session_id?: string;
        resume_gateway_url?: string;
        user?: DiscordUser;
      };
      this.sessionId = typeof d.session_id === 'string' ? d.session_id : null;
      this.resumeUrl = typeof d.resume_gateway_url === 'string' ? d.resume_gateway_url : null;
      this.reconnectAttempts = 0;
      this.ready = true;
      log(`Gateway READY: ${d.user?.username ?? '?'} (${d.user?.id ?? '?'})`);
      if (d.user) this.handlers.onReady(d.user);
      return;
    }
    if (type === 'RESUMED') {
      this.reconnectAttempts = 0;
      this.ready = true;
      log('Gateway đã resume session.');
      return;
    }
    this.handlers.onDispatch(type, data);
  }
}

// ---------------------------------------------------------------------------
// NodeLink engine & trạng thái bot
// ---------------------------------------------------------------------------

const node: NodeLinkEngine = createNodeLink({
  pipelineWorker: true,
  monitor: true,
  warmup: false,
});

let botUserId = '';

// ---------------------------------------------------------------------------
// YouTube TV (TVHTML5) OAuth2 device login (`?ytlogin`) — token lưu vào .env
// ---------------------------------------------------------------------------

const ENV_FILE = resolve(process.cwd(), '.env');
const YT_REFRESH_ENV = 'YOUTUBE_OAUTH_REFRESH_TOKEN';

/** Ghi/ghi đè YOUTUBE_OAUTH_REFRESH_TOKEN trong .env mà không đụng các dòng khác. */
function persistEnvValue(key: string, value: string | null): boolean {
  let content = '';
  try {
    content = readFileSync(ENV_FILE, 'utf8');
  } catch {
    content = '';
  }
  const clean = value === null ? null : value.replace(/[\r\n]+/g, '').trim();
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content === '' ? [] : content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const keyPattern = new RegExp(`^\\s*${key}\\s*=`);
  let replaced = false;
  const out: string[] = [];
  for (const line of lines) {
    if (keyPattern.test(line)) {
      if (clean !== null && !replaced) {
        out.push(`${key}=${clean}`);
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }
  if (clean !== null && !replaced) out.push(`${key}=${clean}`);
  const next = out.length === 0 ? '' : `${out.join(eol)}${eol}`;
  if (next === content) return true;
  try {
    writeFileSync(ENV_FILE, next, 'utf8');
    return true;
  } catch (err) {
    log(`Không ghi được ${key} vào .env: ${errorMessage(err)}`);
    return false;
  }
}

interface YouTubeLoginSession {
  generation: number;
  channelId: string;
  userCode: string;
  verificationUrl: string;
  expiresAtMs: number;
}

let ytLogin: YouTubeLoginSession | null = null;
let ytLoginGeneration = 0;

async function pollYouTubeDeviceLogin(
  session: YouTubeLoginSession,
  deviceCode: string,
  intervalSecs: number,
): Promise<void> {
  let intervalMs = Math.max(5, intervalSecs) * 1000;
  while (Date.now() < session.expiresAtMs) {
    await sleep(intervalMs);
    if (ytLogin?.generation !== session.generation) return;
    let refresh: string | null;
    try {
      refresh = await node.sources.youtube.pollDeviceToken(deviceCode);
    } catch (err) {
      if (ytLogin?.generation !== session.generation) return;
      ytLogin = null;
      const message = `❌ Đăng nhập YouTube TV thất bại: ${errorMessage(err)}. Thử lại bằng \`?ytlogin\`.`;
      log(message);
      await sendMessage(session.channelId, message);
      return;
    }
    if (refresh === null) {
      // authorization_pending / slow_down: tiếp tục chờ
      intervalMs = Math.max(5000, intervalMs);
      continue;
    }
    if (ytLogin?.generation !== session.generation) return;
    ytLogin = null;
    process.env[YT_REFRESH_ENV] = refresh;
    const saved = persistEnvValue(YT_REFRESH_ENV, refresh);
    node.sources.clearCaches();
    log('YouTube TV OAuth (TVHTML5) đăng nhập thành công; token đã lưu vào .env.');
    await sendMessage(
      session.channelId,
      `✅ Đã đăng nhập **YouTube TV (TVHTML5 OAuth)**. Token refresh ${saved ? 'đã lưu vào `.env`' : 'chỉ dùng tạm trong bộ nhớ (không ghi được `.env`)'}; client TVHTML5 sẽ gửi kèm Bearer token khi resolve YouTube.`,
    );
    return;
  }
  if (ytLogin?.generation !== session.generation) return;
  ytLogin = null;
  await sendMessage(
    session.channelId,
    '⌛ Mã đăng nhập YouTube TV đã hết hạn. Dùng `?ytlogin` để lấy mã mới.',
  );
}

async function handleYouTubeLogin(guildId: string, message: DiscordMessage): Promise<void> {
  if (ytLogin !== null && Date.now() < ytLogin.expiresAtMs) {
    const mins = Math.max(1, Math.ceil((ytLogin.expiresAtMs - Date.now()) / 60_000));
    await sendMessage(
      message.channel_id,
      `🔐 Đang chờ xác nhận đăng nhập YouTube TV:\n1. Mở ${ytLogin.verificationUrl}\n2. Nhập mã \`${ytLogin.userCode}\`\nCòn khoảng ${mins} phút. Hoặc dùng \`?ytlogout\` để huỷ.`,
    );
    return;
  }
  let device;
  try {
    device = await node.sources.youtube.startDeviceLogin();
  } catch (err) {
    await sendMessage(message.channel_id, `❌ Không bắt đầu được đăng nhập YouTube TV: ${errorMessage(err)}`);
    return;
  }
  if (!device.deviceCode || !device.userCode) {
    await sendMessage(message.channel_id, '❌ Google không trả về mã thiết bị hợp lệ. Thử lại sau.');
    return;
  }
  const generation = ++ytLoginGeneration;
  const session: YouTubeLoginSession = {
    generation,
    channelId: message.channel_id,
    userCode: device.userCode,
    verificationUrl: device.verificationUrl,
    expiresAtMs: Date.now() + device.expiresInSecs * 1000,
  };
  ytLogin = session;
  log(`Bắt đầu đăng nhập YouTube TV OAuth (guild ${guildId}); chờ xác nhận mã thiết bị.`);
  const mins = Math.max(1, Math.round(device.expiresInSecs / 60));
  await sendMessage(
    message.channel_id,
    `🔐 **Đăng nhập YouTube TV (TVHTML5 OAuth)**\n1. Mở ${device.verificationUrl}\n2. Nhập mã: \`${device.userCode}\`\nMã hết hạn sau ~${mins} phút. Bot đang chờ bạn xác nhận; token refresh sẽ được lưu vào \`.env\` (đã gitignore).`,
  );
  void pollYouTubeDeviceLogin(session, device.deviceCode, device.intervalSecs).catch((err: unknown) => {
    log(`Lỗi poll YouTube OAuth: ${errorMessage(err)}`);
  });
}

async function handleYouTubeLogout(guildId: string, message: DiscordMessage): Promise<void> {
  ytLoginGeneration += 1;
  const wasPending = ytLogin !== null;
  ytLogin = null;
  const hadToken = node.sources.youtube.oauthRefreshToken !== null;
  node.sources.youtube.setOauthRefreshToken(null);
  delete process.env[YT_REFRESH_ENV];
  let envNote = '';
  if (hadToken) {
    const ok = persistEnvValue(YT_REFRESH_ENV, null);
    envNote = ok ? ' Đã xoá khỏi `.env`.' : ' Không ghi được `.env`; hãy xoá thủ công.';
  }
  node.sources.clearCaches();
  log(`Đăng xuất YouTube TV OAuth (guild ${guildId}); token đã xoá.`);
  const detail = hadToken
    ? 'Đã xoá YouTube TV OAuth token khỏi bộ nhớ.'
    : 'Chưa có token YouTube TV OAuth.';
  await sendMessage(
    message.channel_id,
    `🚪 ${wasPending ? 'Đã huỷ phiên đăng nhập đang chờ. ' : ''}${detail}${envNote}`,
  );
}

interface QueueItem {
  info: TrackInfo;
  resolved?: ResolvedTrack;
  requester: string | null;
}

interface GuildState {
  queue: QueueItem[];
  current: QueueItem | null;
  starting: boolean;
  /** Pipeline đã đẩy xong bài hiện tại, đang chờ pacer phát nốt phần audio còn trong ring. */
  finishing: boolean;
  startToken: number;
  advanceRequested: boolean;
  advanceReason: 'finished' | 'loadFailed' | null;
  notifyChannelId: string | null;
  volume: number;
}

const guildStates = new Map<string, GuildState>();
/** guildId -> (userId -> channelId) */
const guildVoiceMembers = new Map<string, Map<string, string>>();
/** guildId -> channel hiện tại của bot theo sự kiện gateway */
const botVoiceStates = new Map<string, { channelId: string | null; sessionId: string }>();
/** guildId -> voice server gần nhất */
const pendingVoiceServers = new Map<string, DiscordVoiceServer>();
/** guildId -> voice channel bot đang muốn vào (null = muốn rời) */
const desiredVoiceChannel = new Map<string, string | null>();
/** channelId -> tên kênh */
const channelNames = new Map<string, string>();

let gateway!: DiscordGateway;

function getGuildState(guildId: string): GuildState {
  let state = guildStates.get(guildId);
  if (!state) {
    state = {
      queue: [],
      current: null,
      starting: false,
      finishing: false,
      startToken: 0,
      advanceRequested: false,
      advanceReason: null,
      notifyChannelId: null,
      volume: 100,
    };
    guildStates.set(guildId, state);
  }
  return state;
}

function memberVoiceChannel(guildId: string, userId: string): string | null {
  const fromCache = guildVoiceMembers.get(guildId)?.get(userId);
  if (fromCache) return fromCache;
  // Hỗ trợ tự test bằng tin nhắn của chính bot (không có người dùng thật gõ lệnh).
  if (userId === botUserId && testVoiceChannelId !== null) return testVoiceChannelId;
  return null;
}

function sendVoiceState(guildId: string, channelId: string | null): boolean {
  // Op 4 bắt đầu một phiên voice mới: token/endpoint cũ (nếu có) không còn giá trị.
  if (!gateway.updateVoiceState(guildId, channelId)) return false;
  desiredVoiceChannel.set(guildId, channelId);
  pendingVoiceServers.delete(guildId);
  return true;
}

async function waitForVoiceReady(guildId: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (node.getPlayer(guildId)?.isVoiceReady() === true) return true;
    await sleep(100);
  }
  return node.getPlayer(guildId)?.isVoiceReady() === true;
}

// ---------------------------------------------------------------------------
// Xử lý sự kiện NodeLink
// ---------------------------------------------------------------------------

/**
 * TrackEnd `finished` của NodeLink phát ra khi pipeline đẩy xong frame cuối vào ring buffer
 * (tối đa 256 frame = 5.12s), trong khi pacer còn phát nốt phần đã đệm. Chờ ring rỗng rồi mới
 * bắt đầu bài kế tiếp để không cắt mất đuôi bài trước (play bài mới sẽ flush ring).
 */
async function finishAndAdvance(guildId: string, waitTail: boolean): Promise<void> {
  const st = getGuildState(guildId);
  if (st.finishing) return;
  st.finishing = true;
  st.current = null;
  const token = st.startToken;
  try {
    if (waitTail) {
      while (st.startToken === token) {
        const voice = node.getPlayer(guildId)?.voiceTelemetry() ?? null;
        if (!voice || voice.bufferedFrames <= 0) break;
        await sleep(15);
      }
    }
  } finally {
    if (st.startToken === token) st.finishing = false;
  }
  if (st.startToken !== token) return;
  if (st.queue.length > 0) void startNextIfIdle(guildId);
}

async function startNextIfIdle(guildId: string): Promise<void> {
  const st = getGuildState(guildId);
  if (st.starting || st.finishing) return;
  const existing = node.getPlayer(guildId);
  if (existing?.isPlaying()) return;
  const item = st.queue.shift();
  if (!item) {
    st.current = null;
    return;
  }
  st.starting = true;
  st.current = item;
  const token = ++st.startToken;
  let failure: unknown = null;
  try {
    const player = node.getOrCreatePlayer(guildId);
    if (st.volume !== 100) player.setVolume(st.volume);
    await node.play(guildId, item.resolved ?? item.info, { requester: item.requester });
  } catch (err) {
    failure = err;
  }
  const stale = st.startToken !== token;
  if (stale) {
    const player = node.getPlayer(guildId);
    if (player?.isPlaying()) {
      try {
        await player.stop();
      } catch {
        // ignore
      }
    }
  }
  if (st.current === item) st.current = stale || failure !== null ? null : item;
  st.starting = false;

  if (failure !== null && !stale) {
    const message = `❌ Không phát được ${trackLabel(item.info)}: ${errorMessage(failure)}`;
    log(message);
    if (st.notifyChannelId) await sendMessage(st.notifyChannelId, message);
  }

  const advance = st.advanceRequested;
  const advanceReason = st.advanceReason;
  st.advanceRequested = false;
  st.advanceReason = null;

  if (stale) {
    // ?skip / ?stop / ?leave xảy ra lúc đang chờ voice/khởi động.
    if (failure === null && advance && st.queue.length > 0) void startNextIfIdle(guildId);
    return;
  }
  if (failure !== null) return;
  if (advance) {
    // TrackEnd đã tới ngay lúc play() còn đang chờ voice.
    void finishAndAdvance(guildId, advanceReason === 'finished').catch((err: unknown) => {
      log(`Lỗi chuyển bài: ${errorMessage(err)}`);
    });
  }
}

function onEngineEvent(event: RustlinkEvent): void {
  if (event.kind === 'TrackStart') {
    log(`▶️ [${event.guildId}] ${event.track.title} — ${event.track.author}`);
    return;
  }
  if (event.kind === 'TrackEnd') {
    log(`⏹️ [${event.guildId}] kết thúc (${event.reason}): ${event.track.title}`);
    if (event.reason !== 'finished' && event.reason !== 'loadFailed') return;
    const st = getGuildState(event.guildId);
    if (st.starting) {
      st.advanceRequested = true;
      st.advanceReason = event.reason;
      return;
    }
    if (st.finishing) return;
    void finishAndAdvance(event.guildId, event.reason === 'finished').catch((err: unknown) => {
      log(`Lỗi chuyển bài: ${errorMessage(err)}`);
    });
    return;
  }
  if (event.kind === 'TrackException') {
    const st = getGuildState(event.guildId);
    log(`⚠️ [${event.guildId}] TrackException: ${event.exception.message}`);
    if (st.notifyChannelId) {
      void sendMessage(st.notifyChannelId, `⚠️ Lỗi phát **${event.track.title}**: ${event.exception.message}`);
    }
    return;
  }
  if (event.kind === 'TrackStuck') {
    const st = getGuildState(event.guildId);
    log(`⚠️ [${event.guildId}] TrackStuck: ${event.track.title}`);
    if (st.notifyChannelId) {
      void sendMessage(st.notifyChannelId, `⚠️ Bài **${event.track.title}** bị kẹt quá ${Math.round(event.thresholdMs / 1000)}s.`);
    }
  }
}

node.on(onEngineEvent);

// ---------------------------------------------------------------------------
// Gateway voice events -> NodeLink
// ---------------------------------------------------------------------------

function handleVoiceStateUpdate(d: DiscordVoiceState): void {
  const guildId = d.guild_id;
  if (!guildId) return;
  let members = guildVoiceMembers.get(guildId);
  if (!members) {
    members = new Map();
    guildVoiceMembers.set(guildId, members);
  }
  if (d.channel_id !== null) members.set(d.user_id, d.channel_id);
  else members.delete(d.user_id);

  if (botUserId === '' || d.user_id !== botUserId) return;
  const sessionId = d.session_id ?? '';
  log(`VOICE_STATE_UPDATE (bot): channel=${d.channel_id ?? 'null'} session=${sessionId !== '' ? 'có' : 'trống'}`);
  if (d.channel_id === null) {
    botVoiceStates.delete(guildId);
    desiredVoiceChannel.delete(guildId);
    const player = node.getPlayer(guildId);
    if (player) {
      player.handleVoiceStateUpdate({ guildId, channelId: null, userId: d.user_id, sessionId });
    }
    return;
  }
  const desired = desiredVoiceChannel.get(guildId);
  if (desired !== undefined && desired !== d.channel_id) {
    // Sự kiện cũ sau khi đã yêu cầu rời/đổi kênh.
    return;
  }
  // Đã nhận state khớp yêu cầu; các VOICE_SERVER_UPDATE tiếp theo thuộc phiên hiện tại.
  desiredVoiceChannel.delete(guildId);
  botVoiceStates.set(guildId, { channelId: d.channel_id, sessionId });
  const state: VoiceStateUpdate = { guildId, channelId: d.channel_id, userId: d.user_id, sessionId };
  const server = pendingVoiceServers.get(guildId);
  if (server) {
    node.joinVoice(guildId, state, { guildId: server.guild_id, token: server.token, endpoint: server.endpoint });
  } else {
    node.joinVoice(guildId, state);
  }
}

function handleVoiceServerUpdate(d: DiscordVoiceServer): void {
  const guildId = d.guild_id;
  log(`VOICE_SERVER_UPDATE: endpoint=${d.endpoint ?? 'null'}`);
  const server: DiscordVoiceServer = { guild_id: guildId, token: d.token, endpoint: d.endpoint };
  pendingVoiceServers.set(guildId, server);
  if (botUserId === '') return;
  const st = botVoiceStates.get(guildId);
  if (!st || st.channelId === null) return;
  const desired = desiredVoiceChannel.get(guildId);
  if (desired !== undefined && desired !== st.channelId) return;
  node.joinVoice(
    guildId,
    { guildId, channelId: st.channelId, userId: botUserId, sessionId: st.sessionId },
    { guildId, token: server.token, endpoint: server.endpoint },
  );
}

function handleGuildCreate(d: DiscordGuildCreate): void {
  if (!d || typeof d.id !== 'string') return;
  if (Array.isArray(d.channels)) {
    for (const channel of d.channels) {
      if (channel && typeof channel.id === 'string' && typeof channel.name === 'string') {
        channelNames.set(channel.id, channel.name);
      }
    }
  }
  if (Array.isArray(d.voice_states)) {
    let members = guildVoiceMembers.get(d.id);
    if (!members) {
      members = new Map();
      guildVoiceMembers.set(d.id, members);
    }
    for (const vs of d.voice_states) {
      if (vs && typeof vs.user_id === 'string') {
        if (typeof vs.channel_id === 'string' && vs.channel_id !== '') members.set(vs.user_id, vs.channel_id);
        else members.delete(vs.user_id);
      }
    }
  }
  log(`Vào guild: ${d.name ?? '?'} (${d.id})`);
}

// ---------------------------------------------------------------------------
// Lệnh `?`
// ---------------------------------------------------------------------------

const HELP_TEXT = [
  '🎵 **NodeLink Discord Bot — lệnh `?`**',
  '`?join` — vào voice channel của bạn',
  '`?play <từ khoá | URL>` — phát nhạc (YouTube, SoundCloud, Spotify, HLS, MP3 trực tiếp...)',
  '`?pause` / `?resume` — tạm dừng / tiếp tục',
  '`?skip` — bỏ qua bài đang phát',
  '`?stop` — dừng nhạc và xoá hàng đợi (vẫn ở trong voice)',
  '`?leave` — rời voice channel',
  '`?queue` — xem hàng đợi',
  '`?nowplaying` — bài đang phát',
  '`?volume <0-100>` — chỉnh âm lượng',
  '`?seek <giây>` — tua (nếu track hỗ trợ)',
  '`?ping` — kiểm tra độ trễ REST/gateway',
  '`?stats` — thống kê voice/pacer/pipeline của player',
  '`?ytlogin` — đăng nhập YouTube TV (TVHTML5 OAuth2 device), lưu token vào `.env`',
  '`?ytlogout` — xoá token YouTube TV OAuth khỏi bộ nhớ và `.env`',
  '`?help` — hiện trợ giúp này',
].join('\n');

function normalizeQuery(raw: string): string {
  const text = raw.trim();
  if (/^https?:\/\//i.test(text)) return text;
  if (/^(ytsearch|ytmsearch|scsearch|spsearch):/i.test(text)) return text;
  return `ytsearch:${text}`;
}

async function ensureVoiceChannelForCommand(
  guildId: string,
  authorId: string,
  channelId: string,
): Promise<string | null> {
  const voiceChannel = memberVoiceChannel(guildId, authorId);
  if (voiceChannel === null) {
    await sendMessage(channelId, '🔇 Bạn cần vào một voice channel trước (hoặc bot chưa thấy bạn trong voice).');
    return null;
  }
  const current = botVoiceStates.get(guildId)?.channelId ?? null;
  // Đang ở trong kênh hoặc đã gửi Op 4 vào đúng kênh đó (handshake đang chạy): không gửi trùng.
  if (current === voiceChannel || (current === null && desiredVoiceChannel.get(guildId) === voiceChannel)) {
    return voiceChannel;
  }
  if (!sendVoiceState(guildId, voiceChannel)) {
    await sendMessage(channelId, '⚠️ Gateway chưa sẵn sàng, thử lại sau vài giây.');
    return null;
  }
  log(`Yêu cầu vào voice channel ${channelNames.get(voiceChannel) ?? voiceChannel} (${voiceChannel}) ở guild ${guildId}`);
  return voiceChannel;
}

async function collectQueueItems(result: LoadResult, requester: string): Promise<{ items: QueueItem[]; note: string }> {
  if (result.kind === 'Track') {
    return { items: [{ info: result.track.info, resolved: result.track, requester }], note: '' };
  }
  if (result.kind === 'Search') {
    const first = result.tracks[0];
    if (!first) return { items: [], note: 'Không tìm thấy kết quả.' };
    return { items: [{ info: first, requester }], note: `🔎 Chọn kết quả đầu tiên trong ${result.tracks.length} kết quả.` };
  }
  if (result.kind === 'Playlist') {
    const items = result.playlist.tracks.slice(0, MAX_QUEUE).map((info) => ({ info, requester }));
    if (items.length === 0) return { items: [], note: 'Playlist rỗng.' };
    const extra = result.playlist.tracks.length > items.length ? ` (đã giới hạn ${items.length}/${result.playlist.tracks.length} bài)` : '';
    return { items, note: `📃 Playlist **${result.playlist.name}**: ${items.length} bài${extra}.` };
  }
  if (result.kind === 'Empty') return { items: [], note: 'Không tìm thấy kết quả.' };
  return { items: [], note: `Lỗi tải track: ${result.message}` };
}

async function handlePlay(guildId: string, message: DiscordMessage, args: string): Promise<void> {
  const channelId = message.channel_id;
  if (args === '') {
    await sendMessage(channelId, 'Cú pháp: `?play <từ khoá hoặc URL>`');
    return;
  }
  const st = getGuildState(guildId);
  st.notifyChannelId = channelId;
  const voiceChannel = await ensureVoiceChannelForCommand(guildId, message.author.id, channelId);
  if (voiceChannel === null) return;

  const query = normalizeQuery(args);
  let result: LoadResult;
  try {
    // Voice handshake chạy song song với resolve nguồn.
    result = await node.loadTracks(query, message.author.id);
  } catch (err) {
    await sendMessage(channelId, `❌ Không tải được track: ${errorMessage(err)}`);
    return;
  }
  const { items, note } = await collectQueueItems(result, message.author.id);
  if (items.length === 0) {
    await sendMessage(channelId, `❌ ${note}`);
    return;
  }
  const room = Math.max(0, MAX_QUEUE - st.queue.length - (st.current !== null ? 1 : 0));
  const accepted = items.slice(0, room);
  if (accepted.length === 0) {
    await sendMessage(channelId, `⚠️ Hàng đợi đã đầy (${MAX_QUEUE} bài). Dùng \`?stop\` hoặc \`?skip\` để giải phóng.`);
    return;
  }
  st.queue.push(...accepted);
  const first = accepted[0]!;
  const position = st.queue.length;
  let reply: string;
  if (accepted.length === 1) {
    reply = `➕ Đã thêm ${trackLabel(first.info)} vào hàng đợi (#${position}).${note ? `\n${note}` : ''}`;
  } else {
    reply = `${note}\n➕ Đã thêm **${accepted.length}** bài (bài đầu: ${trackLabel(first.info)}).`;
  }
  if (accepted.length < items.length) reply += `\n⚠️ Hàng đợi đầy, bỏ qua ${items.length - accepted.length} bài.`;
  await sendMessage(channelId, reply);
  void startNextIfIdle(guildId).catch((err: unknown) => {
    log(`Lỗi bắt đầu phát: ${errorMessage(err)}`);
  });
}

async function handleJoin(guildId: string, message: DiscordMessage): Promise<void> {
  const channelId = message.channel_id;
  const started = Date.now();
  const voiceChannel = await ensureVoiceChannelForCommand(guildId, message.author.id, channelId);
  if (voiceChannel === null) return;
  const ready = await waitForVoiceReady(guildId);
  if (ready) {
    const name = channelNames.get(voiceChannel) ?? voiceChannel;
    log(`Voice Ready sau ${Date.now() - started}ms (${name})`);
    await sendMessage(channelId, `🔊 Đã vào voice **${name}**. Dùng \`?play <từ khoá>\` để phát nhạc.`);
  } else {
    log(`Voice chưa Ready sau ${Date.now() - started}ms`);
    await sendMessage(channelId, '❌ Không vào được voice channel (kiểm tra quyền Connect/Speak của bot hoặc thử lại).');
  }
}

async function handleStats(guildId: string, message: DiscordMessage): Promise<void> {
  const st = getGuildState(guildId);
  const player = node.getPlayer(guildId);
  if (!player) {
    await sendMessage(message.channel_id, '📊 Chưa có player nào cho server này. Dùng `?join` hoặc `?play` trước.');
    return;
  }
  const stats = player.stats();
  const voice = player.voiceTelemetry();
  const lines = [
    '📊 **NodeLink player stats**',
    `• Voice: ${voice?.state ?? 'chưa có'} • Đang phát: ${player.isPlaying() ? 'có' : 'không'}${player.isPaused() ? ' (tạm dừng)' : ''}`,
    `• DAVE: v${voice?.daveProtocolVersion ?? 0} • Mã hoá: \`${voice?.encryptionMode ?? 'N/A'}\` • SSRC: ${voice?.ssrc ?? 'N/A'}`,
    `• Pipeline: \`${player.pipelineMode()}\` • Position: ${formatDuration(player.positionMs())}`,
    `• Pacer: đã gửi ${stats.packetsSent} gói • mất ${stats.packetsLost} • buffer ${stats.bufferHealthPct.toFixed(1)}% • jitter ${Math.round(stats.pacerJitterUs)}µs`,
    `• Hàng đợi: ${st.queue.length} bài • Âm lượng: ${st.volume}% • Gateway ping: ${gateway.pingMs() ?? '?'}ms`,
    `• YouTube TV OAuth (TVHTML5): ${node.sources.youtube.oauthRefreshToken !== null ? 'đã đăng nhập' : 'chưa đăng nhập (`?ytlogin`)'}`,
  ];
  await sendMessage(message.channel_id, lines.join('\n'));
}

async function handleSkip(guildId: string, message: DiscordMessage): Promise<void> {
  const st = getGuildState(guildId);
  const player = node.getPlayer(guildId);
  const hasTail = st.finishing;
  const hadCurrent = st.current !== null || hasTail || (player?.isPlaying() ?? false);
  if (!hadCurrent && st.queue.length === 0) {
    await sendMessage(message.channel_id, '⏭️ Không có bài nào đang phát.');
    return;
  }
  st.notifyChannelId = message.channel_id;
  st.startToken += 1; // vô hiệu hoá lần start đang chờ voice và vòng chờ drain
  st.finishing = false;
  st.current = null;
  if (player && (player.isPlaying() || hasTail)) {
    try {
      await player.stop();
    } catch {
      // ignore
    }
  }
  if (st.queue.length > 0) {
    const next = st.queue[0]!;
    if (st.starting) {
      st.advanceRequested = true;
      st.advanceReason = null;
    } else {
      void startNextIfIdle(guildId);
    }
    await sendMessage(message.channel_id, `⏭️ Đã bỏ qua. Tiếp theo: ${trackLabel(next.info)}.`);
  } else {
    st.advanceRequested = false;
    st.advanceReason = null;
    await sendMessage(message.channel_id, '⏭️ Đã bỏ qua. Hàng đợi trống.');
  }
}

async function handleStop(guildId: string, message: DiscordMessage): Promise<void> {
  const st = getGuildState(guildId);
  const player = node.getPlayer(guildId);
  const hasTail = st.finishing;
  st.startToken += 1;
  st.finishing = false;
  st.advanceRequested = false;
  st.advanceReason = null;
  st.queue.length = 0;
  st.current = null;
  st.notifyChannelId = message.channel_id;
  if (player && (player.isPlaying() || hasTail)) {
    try {
      await player.stop();
    } catch {
      // ignore
    }
  }
  await sendMessage(message.channel_id, '⏹️ Đã dừng và xoá hàng đợi.');
}

async function handleLeave(guildId: string, message: DiscordMessage): Promise<void> {
  const st = getGuildState(guildId);
  st.startToken += 1;
  st.finishing = false;
  st.advanceRequested = false;
  st.advanceReason = null;
  st.queue.length = 0;
  st.current = null;
  desiredVoiceChannel.set(guildId, null);
  pendingVoiceServers.delete(guildId);
  gateway.updateVoiceState(guildId, null);
  botVoiceStates.delete(guildId);
  try {
    await node.destroyPlayer(guildId);
  } catch (err) {
    log(`Lỗi khi rời voice: ${errorMessage(err)}`);
  }
  await sendMessage(message.channel_id, '👋 Đã rời voice channel.');
}

async function handleQueue(guildId: string, message: DiscordMessage): Promise<void> {
  const st = getGuildState(guildId);
  const player = node.getPlayer(guildId);
  const lines: string[] = [];
  if (st.current !== null) {
    const paused = player?.isPaused() ? ' (tạm dừng)' : '';
    lines.push(`▶️ **Đang phát${paused}:** ${trackLabel(st.current.info)}`);
  }
  if (st.queue.length === 0) {
    if (lines.length === 0) lines.push('📭 Hàng đợi trống.');
    else lines.push('📭 Không còn bài nào tiếp theo.');
  } else {
    lines.push(`📜 **Hàng đợi (${st.queue.length} bài):**`);
    const shown = st.queue.slice(0, 10);
    shown.forEach((item, index) => {
      lines.push(`${index + 1}. ${trackLabel(item.info)}`);
    });
    if (st.queue.length > shown.length) lines.push(`… và ${st.queue.length - shown.length} bài nữa.`);
  }
  await sendMessage(message.channel_id, lines.join('\n'));
}

async function handleNowPlaying(guildId: string, message: DiscordMessage): Promise<void> {
  const st = getGuildState(guildId);
  const player = node.getPlayer(guildId);
  if (st.current === null || !player?.isPlaying()) {
    await sendMessage(message.channel_id, '🔇 Hiện không có bài nào đang phát.');
    return;
  }
  const info = st.current.info;
  const position = formatDuration(player.positionMs());
  const total = info.isStream ? 'live' : formatDuration(info.durationMs);
  const paused = player.isPaused() ? ' ⏸️' : '';
  await sendMessage(
    message.channel_id,
    `🎵 **Đang phát${paused}:** ${info.title} — ${info.author}\n⏱️ ${position} / ${total} • 🔊 ${st.volume}% • mode: \`${player.pipelineMode()}\``,
  );
}

async function handleVolume(guildId: string, message: DiscordMessage, args: string): Promise<void> {
  const st = getGuildState(guildId);
  const value = Number.parseInt(args.trim(), 10);
  if (!Number.isFinite(value)) {
    await sendMessage(message.channel_id, `🔊 Âm lượng hiện tại: ${st.volume}%. Cú pháp: \`?volume <0-100>\``);
    return;
  }
  const clamped = Math.max(0, Math.min(100, value));
  st.volume = clamped;
  const player = node.getPlayer(guildId);
  if (player) player.setVolume(clamped);
  await sendMessage(message.channel_id, `🔊 Đã đặt âm lượng: **${clamped}%**.`);
}

async function handleSeek(guildId: string, message: DiscordMessage, args: string): Promise<void> {
  const player = node.getPlayer(guildId);
  if (!player || !player.isPlaying()) {
    await sendMessage(message.channel_id, '⏩ Không có bài nào đang phát để tua.');
    return;
  }
  const seconds = Number.parseFloat(args.trim());
  if (!Number.isFinite(seconds) || seconds < 0) {
    await sendMessage(message.channel_id, 'Cú pháp: `?seek <giây>` (ví dụ `?seek 30`).');
    return;
  }
  try {
    player.seekMs(Math.floor(seconds * 1000));
    await sendMessage(message.channel_id, `⏩ Đã tua tới **${formatDuration(seconds * 1000)}**.`);
  } catch (err) {
    await sendMessage(message.channel_id, `❌ Không tua được: ${errorMessage(err)}`);
  }
}

async function handlePauseResume(guildId: string, message: DiscordMessage, paused: boolean): Promise<void> {
  const player = node.getPlayer(guildId);
  if (!player || !player.isPlaying()) {
    await sendMessage(message.channel_id, paused ? '⏸️ Không có bài nào đang phát.' : '▶️ Không có bài nào để tiếp tục.');
    return;
  }
  player.setPaused(paused);
  await sendMessage(message.channel_id, paused ? '⏸️ Đã tạm dừng.' : '▶️ Đã tiếp tục phát.');
}

async function handlePing(message: DiscordMessage): Promise<void> {
  const started = Date.now();
  let restMs: number | null = null;
  try {
    await discordRest('GET', '/gateway');
    restMs = Date.now() - started;
  } catch {
    restMs = null;
  }
  const wsPing = gateway.pingMs();
  const wsText = wsPing === null ? 'chưa có số liệu' : `${wsPing}ms`;
  const restText = restMs === null ? 'lỗi' : `${restMs}ms`;
  await sendMessage(message.channel_id, `🏓 Pong!\n• REST: ${restText}\n• Gateway heartbeat: ${wsText}`);
}

async function handleMessage(message: DiscordMessage): Promise<void> {
  if (!message || typeof message.content !== 'string') return;
  const author = message.author;
  if (!author || typeof author.id !== 'string') return;
  if (author.bot === true && author.id !== botUserId) return;
  const content = message.content.trim();
  if (!content.startsWith(PREFIX)) return;
  const match = /^\?(\S+)(?:\s+([\s\S]*))?$/.exec(content);
  if (!match) return;
  const command = (match[1] ?? '').toLowerCase();
  const args = (match[2] ?? '').trim();
  const guildId = message.guild_id;
  if (!guildId) {
    await sendMessage(message.channel_id, 'Bot chỉ hoạt động trong server (guild).');
    return;
  }
  log(`Lệnh ?${command}${args ? ` ${args}` : ''} từ ${author.username} (${author.id}) ở kênh ${message.channel_id}`);

  switch (command) {
    case 'help':
    case 'h':
      await sendMessage(message.channel_id, HELP_TEXT);
      return;
    case 'play':
    case 'p':
      await handlePlay(guildId, message, args);
      return;
    case 'join':
    case 'j':
      await handleJoin(guildId, message);
      return;
    case 'skip':
    case 'next':
    case 's':
      await handleSkip(guildId, message);
      return;
    case 'stop':
      await handleStop(guildId, message);
      return;
    case 'leave':
    case 'disconnect':
    case 'dc':
      await handleLeave(guildId, message);
      return;
    case 'queue':
    case 'q':
      await handleQueue(guildId, message);
      return;
    case 'nowplaying':
    case 'np':
      await handleNowPlaying(guildId, message);
      return;
    case 'pause':
      await handlePauseResume(guildId, message, true);
      return;
    case 'resume':
      await handlePauseResume(guildId, message, false);
      return;
    case 'volume':
    case 'vol':
      await handleVolume(guildId, message, args);
      return;
    case 'seek':
      await handleSeek(guildId, message, args);
      return;
    case 'ping':
      await handlePing(message);
      return;
    case 'stats':
    case 'voice':
      await handleStats(guildId, message);
      return;
    case 'ytlogin':
    case 'ytauth':
      await handleYouTubeLogin(guildId, message);
      return;
    case 'ytlogout':
      await handleYouTubeLogout(guildId, message);
      return;
    default:
      await sendMessage(message.channel_id, `❓ Lệnh \`?${command}\` không tồn tại. Gõ \`?help\` để xem danh sách.`);
      return;
  }
}

// ---------------------------------------------------------------------------
// Khởi động bot
// ---------------------------------------------------------------------------

gateway = new DiscordGateway(TOKEN, INTENTS, {
  onReady(user) {
    botUserId = user.id;
    node.setBotUserId(user.id);
  },
  onDispatch(type, data) {
    if (type === 'MESSAGE_CREATE') {
      void handleMessage(data as DiscordMessage).catch((err: unknown) => {
        log(`Lỗi xử lý lệnh: ${errorMessage(err)}`);
      });
    } else if (type === 'VOICE_STATE_UPDATE') {
      handleVoiceStateUpdate(data as DiscordVoiceState);
    } else if (type === 'VOICE_SERVER_UPDATE') {
      handleVoiceServerUpdate(data as DiscordVoiceServer);
    } else if (type === 'GUILD_CREATE') {
      handleGuildCreate(data as DiscordGuildCreate);
    }
  },
  onFatal(message) {
    log(message);
    void shutdown(1);
  },
});

let shuttingDown = false;

async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log('Đang tắt bot...');
  gateway.stop();
  try {
    await node.close();
  } catch (err) {
    log(`Lỗi khi đóng NodeLink: ${errorMessage(err)}`);
  }
  process.exit(exitCode);
}

process.on('SIGINT', () => {
  void shutdown(0);
});
process.on('SIGTERM', () => {
  void shutdown(0);
});
process.on('unhandledRejection', (reason) => {
  log(`unhandledRejection: ${errorMessage(reason)}`);
});
process.on('uncaughtException', (err) => {
  log(`uncaughtException: ${err.stack ?? err.message}`);
});

log(`YouTube TV OAuth: ${node.sources.youtube.oauthRefreshToken !== null ? 'đã cấu hình token (TVHTML5 Bearer)' : 'chưa đăng nhập (dùng ?ytlogin để lấy token)'}`);
log('Đang kết nối Discord Gateway...');
gateway.start();
