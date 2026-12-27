import dgram from 'node:dgram';
import { isIP } from 'node:net';
import WebSocket, { type RawData } from 'ws';
import {
  AudioPacer,
  EncryptionMode,
  type AudioPacerHandle,
} from '../audio-pacer/index.js';
import { EngineError, errorMessage } from '../core-types/error.js';
import type { Snowflake } from '../core-types/id.js';
import { defaultPlayerStats, type PlayerStats } from '../core-types/stats.js';
import {
  OP_DAVE_PREPARE_EPOCH,
  defaultDaveSessionFactory,
  encodeBinaryDaveFrame,
  parseBinaryDaveFrame,
  type DaveOutbound,
  type DaveSession,
} from './dave.js';
import { discoverExternalEndpoint } from './discovery.js';
import {
  OP_CLIENTS_CONNECT,
  OP_CLIENT_DISCONNECT,
  OP_HELLO,
  OP_HEARTBEAT,
  OP_HEARTBEAT_ACK,
  OP_IDENTIFY,
  OP_READY,
  OP_RESUMED,
  OP_SELECT_PROTOCOL,
  OP_SESSION_DESCRIPTION,
  OP_SPEAKING,
  SPEAKING_MICROPHONE,
  SPEAKING_NONE,
  type GatewayPayload,
  type Op0Identify,
  type Op2Ready,
  type Op4SessionDescription,
  type Op5Speaking,
  type Op8Hello,
  type VoiceConfig,
  type VoiceGatewayState,
  type VoiceTelemetry,
} from './types.js';

/** Active connection credentials required to dial a Discord Voice Gateway v8 session. */
export interface VoiceSessionParams {
  guildId: Snowflake;
  channelId: Snowflake;
  userId: Snowflake;
  sessionId: string;
  token: string;
  endpoint: string;
}

type StateListener = (state: VoiceGatewayState) => void;

/** Thread-safe shared state accessed both by the async gateway session and callers. */
export class SharedVoiceState {
  readonly config: VoiceConfig;
  private stateValue: VoiceGatewayState = 'Disconnected';
  private readonly stateListeners = new Set<StateListener>();
  pacer: AudioPacerHandle | null = null;
  /** Bound UDP socket owned by the active pacer (closed on stopPacer). */
  pacerUdpSocket: dgram.Socket | null = null;
  /** Command hook into the active gateway session (Op 5 speaking updates). */
  commandSender: ((speaking: boolean) => void) | null = null;
  paused = false;
  speaking = false;
  ssrc = 0;
  hasSsrc = false;
  encryptionMode: EncryptionMode | null = null;
  externalAddr: [string, number] | null = null;
  daveProtocolVersion = 0;

  constructor(config: VoiceConfig) {
    this.config = config;
  }

  setState(state: VoiceGatewayState): void {
    this.stateValue = state;
    for (const listener of [...this.stateListeners]) {
      try {
        listener(state);
      } catch {
        // listener errors must not break the gateway
      }
    }
  }

  state(): VoiceGatewayState {
    return this.stateValue;
  }

  onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  stopPacer(): void {
    if (this.pacer !== null) {
      try {
        this.pacer.stop();
      } catch {
        // ignore
      }
      this.pacer = null;
    }
    if (this.pacerUdpSocket !== null) {
      try {
        this.pacerUdpSocket.close();
      } catch {
        // ignore
      }
      this.pacerUdpSocket = null;
    }
    this.speaking = false;
    this.hasSsrc = false;
    this.encryptionMode = null;
    this.externalAddr = null;
    this.daveProtocolVersion = 0;
  }

  telemetry(): VoiceTelemetry {
    let playerStats: PlayerStats;
    let bufferedFrames: number;
    let ringCapacity: number;
    let speaking: boolean;
    if (this.pacer !== null) {
      playerStats = this.pacer.stats();
      bufferedFrames = this.pacer.bufferedFrames();
      ringCapacity = this.pacer.capacity();
      speaking = this.pacer.isSpeaking();
    } else {
      playerStats = defaultPlayerStats();
      bufferedFrames = 0;
      ringCapacity = this.config.ringCapacity;
      speaking = this.speaking;
    }
    return {
      state: this.stateValue,
      ssrc: this.hasSsrc ? this.ssrc >>> 0 : null,
      encryptionMode: this.encryptionMode,
      daveProtocolVersion: this.daveProtocolVersion,
      playerStats,
      bufferedFrames,
      ringCapacity,
      speaking,
      externalAddr: this.externalAddr === null ? null : [this.externalAddr[0], this.externalAddr[1]],
    };
  }
}

/** Normalizes a Discord voice server endpoint into a Voice Gateway v8 WebSocket URL. */
export function buildVoiceWsUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) {
    if (trimmed.includes('?')) return trimmed;
    return `${trimmed}/?v=8`;
  }
  return `wss://${trimmed}/?v=8`;
}

function bindUdpSocket(ipv6: boolean): Promise<dgram.Socket> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(ipv6 ? 'udp6' : 'udp4');
    socket.once('error', (err) => {
      reject(EngineError.voiceConnection(`UDP socket bind failed: ${err.message}`));
    });
    socket.bind(0, ipv6 ? '::' : '0.0.0.0', () => {
      resolve(socket);
    });
  });
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data as ArrayBufferLike);
}

function parseReady(d: unknown): Op2Ready {
  const rec = typeof d === 'object' && d !== null ? (d as Record<string, unknown>) : {};
  const ssrc = typeof rec['ssrc'] === 'number' ? rec['ssrc'] : 0;
  const ip = typeof rec['ip'] === 'string' ? rec['ip'] : '';
  const port = typeof rec['port'] === 'number' ? rec['port'] : 0;
  const modes = Array.isArray(rec['modes'])
    ? rec['modes'].filter((m): m is string => typeof m === 'string')
    : [];
  return { ssrc, ip, port, modes };
}

function parseSessionDescription(d: unknown): Op4SessionDescription {
  const rec = typeof d === 'object' && d !== null ? (d as Record<string, unknown>) : {};
  const mode = typeof rec['mode'] === 'string' ? rec['mode'] : '';
  const rawKey = rec['secret_key'];
  if (!Array.isArray(rawKey) || rawKey.length !== 32) {
    throw EngineError.json('Op 4 Session Description secret_key must be an array of 32 bytes');
  }
  const secret_key = rawKey.map((v) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 255) {
      throw EngineError.json('Op 4 Session Description secret_key contains invalid byte');
    }
    return v;
  });
  const dave =
    typeof rec['dave_protocol_version'] === 'number' ? rec['dave_protocol_version'] : 0;
  return { mode, secret_key, dave_protocol_version: dave };
}

function extractDaveJsonData(op: number, d: unknown): Record<string, unknown> {
  if (op === OP_DAVE_PREPARE_EPOCH) {
    if (typeof d === 'object' && d !== null && !Array.isArray(d)) {
      return d as Record<string, unknown>;
    }
    throw EngineError.json('invalid DAVE prepare epoch payload');
  }
  if (typeof d === 'object' && d !== null && !Array.isArray(d)) {
    return d as Record<string, unknown>;
  }
  return {};
}

/**
 * Runs a single Discord Voice Gateway v8 connection lifecycle until closed, aborted, or errored.
 * Resolves cleanly when `shutdownSignal` is aborted; rejects with an EngineError on failure.
 */
export function runGatewaySession(
  params: VoiceSessionParams,
  shared: SharedVoiceState,
  shutdownSignal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const wsUrl = buildVoiceWsUrl(params.endpoint);
    shared.setState('Connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      shared.setState('Disconnected');
      reject(EngineError.voiceConnection(`websocket connect failed: ${errorMessage(e)}`));
      return;
    }

    let finished = false;
    let opened = false;
    let abortRequested = shutdownSignal?.aborted ?? false;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let heartbeatMs: number | null = null;
    let unackedHeartbeats = 0;
    let lastSeq = -1;
    let identified = false;
    let activeSsrc: number | null = null;
    let activeRemoteAddr: { address: string; port: number } | null = null;
    let pendingUdpSocket: dgram.Socket | null = null;
    let discoverySocket: dgram.Socket | null = null;
    let messageChain: Promise<void> = Promise.resolve();
    let daveSession: DaveSession | null = null;
    let commandSender: ((speaking: boolean) => void) | null = null;

    const connectTimer = setTimeout(() => {
      if (opened || finished) return;
      fail(EngineError.timeout(`voice gateway connect timed out: ${wsUrl}`));
    }, shared.config.connectTimeoutMs);
    connectTimer.unref?.();

    const onAbort = (): void => {
      abortRequested = true;
      finish();
    };

    const cleanup = (): void => {
      clearTimeout(connectTimer);
      if (heartbeatTimer !== null) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (shutdownSignal) shutdownSignal.removeEventListener('abort', onAbort);
      if (commandSender !== null && shared.commandSender === commandSender) {
        shared.commandSender = null;
      }
      if (discoverySocket !== null) {
        try {
          discoverySocket.close();
        } catch {
          // ignore
        }
        discoverySocket = null;
      }
      if (pendingUdpSocket !== null) {
        try {
          pendingUdpSocket.close();
        } catch {
          // ignore
        }
        pendingUdpSocket = null;
      }
      ws.removeAllListeners();
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close();
        else ws.terminate();
      } catch {
        // ignore
      }
      shared.stopPacer();
    };

    const finish = (error?: unknown): void => {
      if (finished) return;
      finished = true;
      cleanup();
      if (error !== undefined) reject(error);
      else resolve();
    };

    const fail = (error: unknown): void => {
      if (finished) return;
      const err =
        error instanceof EngineError
          ? error
          : EngineError.voiceConnection(errorMessage(error));
      finish(err);
    };

    const sendJsonOp = (op: number, d: unknown): void => {
      if (finished) return;
      try {
        const text = JSON.stringify({ op, d });
        ws.send(text, (err) => {
          if (err && !finished) {
            fail(EngineError.voiceConnection(`websocket send error: ${err.message}`));
          }
        });
      } catch (e) {
        throw EngineError.voiceConnection(`websocket send error: ${errorMessage(e)}`);
      }
    };

    const sendBinary = (frame: Uint8Array): void => {
      if (finished) return;
      try {
        ws.send(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength), (err) => {
          if (err && !finished) {
            fail(EngineError.voiceConnection(`websocket binary send error: ${err.message}`));
          }
        });
      } catch (e) {
        throw EngineError.voiceConnection(`websocket binary send error: ${errorMessage(e)}`);
      }
    };

    const sendDaveOutbound = (outbound: DaveOutbound[]): void => {
      for (const msg of outbound) {
        if (msg.kind === 'Json') {
          sendJsonOp(msg.op, msg.data);
        } else {
          sendBinary(encodeBinaryDaveFrame(msg.op, msg.payload));
        }
      }
    };

    const scheduleHeartbeat = (ms: number): void => {
      heartbeatMs = Math.max(100, Math.floor(ms));
      const arm = (): void => {
        if (finished || heartbeatMs === null) return;
        heartbeatTimer = setTimeout(() => {
          heartbeatTimer = null;
          if (finished) return;
          if (unackedHeartbeats >= 2) {
            fail(EngineError.timeout('voice gateway heartbeat timeout'));
            return;
          }
          unackedHeartbeats += 1;
          try {
            sendJsonOp(OP_HEARTBEAT, { t: Date.now(), seq_ack: lastSeq });
          } catch (e) {
            fail(e);
            return;
          }
          arm();
        }, heartbeatMs);
        heartbeatTimer.unref?.();
      };
      arm();
    };

    const syncDavePacer = (): void => {
      if (daveSession === null) return;
      shared.daveProtocolVersion = daveSession.protocolVersion();
      if (shared.pacer !== null) {
        shared.pacer.setDaveEncryptor(daveSession.encryptor());
      }
    };

    const handleReady = async (d: unknown): Promise<void> => {
      const ready = parseReady(d);
      const mode = EncryptionMode.selectPreferred(ready.modes);
      if (mode === null) {
        throw EngineError.crypto(
          `no supported AEAD encryption mode offered by Discord: ${JSON.stringify(ready.modes)}`,
        );
      }
      if (
        typeof ready.ip !== 'string' ||
        ready.ip === '' ||
        isIP(ready.ip) === 0 ||
        !Number.isInteger(ready.port) ||
        ready.port < 0 ||
        ready.port > 65535
      ) {
        throw EngineError.voiceConnection(
          `invalid voice UDP endpoint ${ready.ip}:${ready.port}: invalid socket address`,
        );
      }
      const remoteAddr = { address: ready.ip, port: ready.port };
      activeSsrc = ready.ssrc >>> 0;
      activeRemoteAddr = remoteAddr;
      shared.ssrc = activeSsrc;
      shared.hasSsrc = true;
      shared.encryptionMode = mode;
      shared.setState('DiscoveringIp');

      const udpSocket = await bindUdpSocket(isIP(remoteAddr.address) === 6);
      if (finished) {
        try {
          udpSocket.close();
        } catch {
          // ignore
        }
        return;
      }
      discoverySocket = udpSocket;
      const [extIp, extPort] = await discoverExternalEndpoint(
        udpSocket,
        remoteAddr,
        activeSsrc,
        shared.config.discoveryTimeoutMs,
      );
      if (finished) return;
      discoverySocket = null;
      pendingUdpSocket = udpSocket;
      shared.externalAddr = [extIp, extPort];
      shared.setState('SelectingProtocol');
      sendJsonOp(OP_SELECT_PROTOCOL, {
        protocol: 'udp',
        data: { address: extIp, port: extPort, mode },
      });
    };

    const handleSessionDescription = async (d: unknown): Promise<void> => {
      const desc = parseSessionDescription(d);
      const mode = EncryptionMode.parse(desc.mode);
      shared.encryptionMode = mode;

      if (daveSession === null) {
        daveSession = defaultDaveSessionFactory();
        daveSession.onSessionContext(params.userId, params.channelId);
      }
      const outbound = await daveSession.onSessionDescription(desc.dave_protocol_version);
      shared.daveProtocolVersion = daveSession.protocolVersion();
      if (finished) return;
      sendDaveOutbound(outbound);

      const ssrc = activeSsrc;
      if (ssrc === null) {
        throw EngineError.invalidState('received Op 4 Session Description before Op 2 Ready');
      }
      const remoteAddr = activeRemoteAddr;
      if (remoteAddr === null) {
        throw EngineError.invalidState('missing remote UDP address on Op 4 Session Description');
      }
      const udpSocket = pendingUdpSocket;
      if (udpSocket === null) {
        throw EngineError.invalidState('missing UDP socket on Op 4 Session Description');
      }

      if (shared.pacer !== null) {
        shared.stopPacer();
      }
      const pacerConfig = {
        remoteAddr,
        ssrc,
        secretKey: Uint8Array.from(desc.secret_key),
        encryptionMode: mode,
        ringCapacity: shared.config.ringCapacity,
        daveEncryptor: daveSession.encryptor(),
        onSpeakingChange: (speaking: boolean): void => {
          commandSender?.(speaking);
        },
      };
      let pacer: AudioPacerHandle;
      try {
        pacer = AudioPacer.spawn(pacerConfig, udpSocket);
      } catch (e) {
        throw e instanceof EngineError ? e : EngineError.pacer(errorMessage(e));
      }
      pendingUdpSocket = null;
      shared.pacerUdpSocket = udpSocket;
      pacer.setPaused(shared.paused);
      shared.pacer = pacer;
      shared.setState('Ready');
    };

    const handleMessage = async (data: RawData, isBinary: boolean): Promise<void> => {
      const buf = toBuffer(data);
      if (isBinary) {
        const frame = parseBinaryDaveFrame(
          new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        );
        if (frame === null || daveSession === null) return;
        lastSeq = frame.seq;
        const outbound = daveSession.handleBinaryOpcode(frame.op, frame.seq, frame.payload);
        syncDavePacer();
        sendDaveOutbound(outbound);
        return;
      }

      const text = buf.toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw EngineError.json(`voice gateway payload JSON error: ${errorMessage(e)}`);
      }
      const envelope = parsed as Partial<GatewayPayload<unknown>>;
      if (
        typeof envelope !== 'object' ||
        envelope === null ||
        typeof envelope.op !== 'number'
      ) {
        throw EngineError.json('voice gateway payload missing numeric op');
      }
      if (typeof envelope.seq === 'number') lastSeq = envelope.seq;
      const op = envelope.op;
      const d = envelope.d;

      switch (op) {
        case OP_HELLO: {
          const hello = d as Partial<Op8Hello>;
          const intervalMs = Math.max(100, Math.floor(Number(hello?.heartbeat_interval ?? 0) || 0));
          heartbeatMs = intervalMs;
          // First heartbeat waits one full interval (matches Rust's consumed immediate tick).
          scheduleHeartbeat(intervalMs);
          if (!identified) {
            identified = true;
            shared.setState('Identifying');
            const dave = daveSession ?? defaultDaveSessionFactory();
            daveSession = dave;
            daveSession.onSessionContext(params.userId, params.channelId);
            const maxDave = dave.maxProtocolVersion();
            const identify: Op0Identify = {
              server_id: params.guildId,
              user_id: params.userId,
              session_id: params.sessionId,
              token: params.token,
            };
            if (maxDave > 0) identify.max_dave_protocol_version = maxDave;
            sendJsonOp(OP_IDENTIFY, identify);
          }
          return;
        }
        case OP_READY:
          await handleReady(d);
          return;
        case OP_SESSION_DESCRIPTION:
          await handleSessionDescription(d);
          return;
        case OP_HEARTBEAT_ACK:
          unackedHeartbeats = 0;
          return;
        case OP_RESUMED:
          shared.setState('Ready');
          return;
        case OP_CLIENTS_CONNECT: {
          if (daveSession !== null && typeof d === 'object' && d !== null) {
            const arr = (d as Record<string, unknown>)['user_ids'];
            if (Array.isArray(arr)) {
              const ids = arr.filter((v): v is string => typeof v === 'string');
              daveSession.onClientsConnect?.(ids);
            }
          }
          return;
        }
        case OP_CLIENT_DISCONNECT: {
          if (daveSession !== null && typeof d === 'object' && d !== null) {
            const uid = (d as Record<string, unknown>)['user_id'];
            if (typeof uid === 'string') daveSession.onClientDisconnect?.(uid);
          }
          return;
        }
        default: {
          if (op >= 21 && op <= 31) {
            if (daveSession === null) {
              daveSession = defaultDaveSessionFactory();
              daveSession.onSessionContext(params.userId, params.channelId);
            }
            const outbound = daveSession.handleJsonOpcode(op, extractDaveJsonData(op, d));
            syncDavePacer();
            sendDaveOutbound(outbound);
            return;
          }
          // Unhandled gateway opcode ignored.
        }
      }
    };

    const enqueueMessage = (data: RawData, isBinary: boolean): void => {
      messageChain = messageChain
        .then(async () => {
          if (finished) return;
          await handleMessage(data, isBinary);
        })
        .catch((err: unknown) => {
          fail(err);
        });
    };

    const beginSession = (): void => {
      opened = true;
      clearTimeout(connectTimer);
      const factory = shared.config.daveSessionFactory ?? defaultDaveSessionFactory;
      try {
        daveSession = factory();
        daveSession.onSessionContext(params.userId, params.channelId);
      } catch (e) {
        fail(EngineError.crypto(`DAVE session factory failed: ${errorMessage(e)}`));
        return;
      }

      commandSender = (isSpeaking: boolean): void => {
        if (finished) return;
        shared.speaking = isSpeaking;
        if (activeSsrc !== null) {
          const payload: Op5Speaking = {
            speaking: isSpeaking ? SPEAKING_MICROPHONE : SPEAKING_NONE,
            delay: 0,
            ssrc: activeSsrc,
          };
          try {
            sendJsonOp(OP_SPEAKING, payload);
          } catch (e) {
            fail(e);
          }
        }
      };
      shared.commandSender = commandSender;

      ws.on('message', (data, isBinary) => {
        enqueueMessage(data as RawData, isBinary);
      });
      ws.on('error', (err) => {
        if (finished) return;
        if (!opened) {
          fail(EngineError.voiceConnection(`websocket connect failed: ${errorMessage(err)}`));
        } else {
          fail(EngineError.voiceConnection(`voice websocket read error: ${errorMessage(err)}`));
        }
      });
      ws.on('close', (code, reasonBuf) => {
        if (finished) return;
        if (abortRequested) {
          finish();
          return;
        }
        if (code === 1005 || code === 1006) {
          finish(EngineError.voiceConnection('voice websocket stream closed'));
        } else {
          const reason = reasonBuf.toString('utf8');
          finish(
            EngineError.voiceConnection(
              `voice websocket closed by server: code ${code} (${reason})`,
            ),
          );
        }
      });
    };

    ws.once('open', () => {
      if (finished) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      beginSession();
    });
    ws.once('error', (err) => {
      if (finished || opened) return;
      clearTimeout(connectTimer);
      fail(EngineError.voiceConnection(`websocket connect failed: ${errorMessage(err)}`));
    });

    if (shutdownSignal) {
      if (shutdownSignal.aborted) {
        abortRequested = true;
        finish();
        return;
      }
      shutdownSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
