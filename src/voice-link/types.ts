import { DEFAULT_RING_CAPACITY, type EncryptionMode } from '../audio-pacer/index.js';
import { defaultPlayerStats, type PlayerStats } from '../core-types/stats.js';
import type { Snowflake } from '../core-types/id.js';
import type { VoiceServerUpdate, VoiceStateUpdate } from '../core-types/voice.js';
import type { DaveSessionFactory } from './dave.js';

/** Voice Gateway v8 opcodes used by Discord voice connections. */
export const OP_IDENTIFY = 0;
export const OP_SELECT_PROTOCOL = 1;
export const OP_READY = 2;
export const OP_HEARTBEAT = 3;
export const OP_SESSION_DESCRIPTION = 4;
export const OP_SPEAKING = 5;
export const OP_HEARTBEAT_ACK = 6;
export const OP_RESUME = 7;
export const OP_HELLO = 8;
export const OP_RESUMED = 9;
export const OP_CLIENTS_CONNECT = 11;
export const OP_CLIENT_DISCONNECT = 13;

/** Speaking bitmask flags for Voice Gateway Op 5. */
export const SPEAKING_MICROPHONE = 1 << 0;
export const SPEAKING_NONE = 0;

/** Current lifecycle state of a Discord Voice Gateway v8 connection. */
export type VoiceGatewayState =
  | 'Disconnected'
  | 'WaitingForSession'
  | 'Connecting'
  | 'Identifying'
  | 'DiscoveringIp'
  | 'SelectingProtocol'
  | 'Ready'
  | 'Reconnecting';

export const VoiceGatewayState = {
  Disconnected: 'Disconnected',
  WaitingForSession: 'WaitingForSession',
  Connecting: 'Connecting',
  Identifying: 'Identifying',
  DiscoveringIp: 'DiscoveringIp',
  SelectingProtocol: 'SelectingProtocol',
  Ready: 'Ready',
  Reconnecting: 'Reconnecting',
} as const;

/** Configuration for a guild `VoiceLinkClient` / `VoiceConnection`. */
export interface VoiceConfigInit {
  guildId: Snowflake;
  userId: Snowflake;
  ringCapacity?: number;
  /** UDP IP discovery timeout (default 5000 ms). */
  discoveryTimeoutMs?: number;
  /** WebSocket connect timeout (default 10000 ms). */
  connectTimeoutMs?: number;
  /** Delay before reconnecting after a failed session (default 2000 ms). */
  reconnectDelayMs?: number;
  daveSessionFactory?: DaveSessionFactory | null;
}

export class VoiceConfig {
  guildId: Snowflake;
  userId: Snowflake;
  ringCapacity: number;
  discoveryTimeoutMs: number;
  connectTimeoutMs: number;
  reconnectDelayMs: number;
  daveSessionFactory: DaveSessionFactory | null;

  constructor(guildId: Snowflake, userId: Snowflake) {
    this.guildId = guildId;
    this.userId = userId;
    this.ringCapacity = DEFAULT_RING_CAPACITY;
    this.discoveryTimeoutMs = 5_000;
    this.connectTimeoutMs = 10_000;
    this.reconnectDelayMs = 2_000;
    this.daveSessionFactory = null;
  }

  static create(guildId: Snowflake, userId: Snowflake): VoiceConfig {
    return new VoiceConfig(guildId, userId);
  }
}

/** Gateway v10 voice dispatch events consumed by `voice-link`. */
export type VoiceEvent =
  | { kind: 'StateUpdate'; update: VoiceStateUpdate }
  | { kind: 'ServerUpdate'; update: VoiceServerUpdate };

/** Live telemetry snapshot combining Voice Gateway v8 status and `audio-pacer` metrics. */
export interface VoiceTelemetry {
  state: VoiceGatewayState;
  ssrc: number | null;
  encryptionMode: EncryptionMode | null;
  daveProtocolVersion: number;
  playerStats: PlayerStats;
  bufferedFrames: number;
  ringCapacity: number;
  speaking: boolean;
  externalAddr: [string, number] | null;
}

export function defaultVoiceTelemetry(ringCapacity = DEFAULT_RING_CAPACITY): VoiceTelemetry {
  return {
    state: 'Disconnected',
    ssrc: null,
    encryptionMode: null,
    daveProtocolVersion: 0,
    playerStats: defaultPlayerStats(),
    bufferedFrames: 0,
    ringCapacity,
    speaking: false,
    externalAddr: null,
  };
}

/** Generic Voice Gateway v8 JSON envelope. */
export interface GatewayPayload<T = unknown> {
  op: number;
  d: T;
  seq?: number;
}

/** Op 0 Identify payload. */
export interface Op0Identify {
  server_id: string;
  user_id: string;
  session_id: string;
  token: string;
  max_dave_protocol_version?: number;
}

/** Op 1 Select Protocol payload. */
export interface SelectProtocolData {
  address: string;
  port: number;
  mode: string;
}

export interface Op1SelectProtocol {
  protocol: string;
  data: SelectProtocolData;
}

/** Op 2 Ready payload. */
export interface Op2Ready {
  ssrc: number;
  ip: string;
  port: number;
  modes: string[];
}

/** Op 3 Heartbeat payload (`{ "t": nonce, "seq_ack": seq }`). */
export interface Op3Heartbeat {
  t: number;
  seq_ack: number;
}

/** Op 4 Session Description payload. */
export interface Op4SessionDescription {
  mode: string;
  secret_key: number[];
  dave_protocol_version: number;
}

/** Op 5 Speaking payload. */
export interface Op5Speaking {
  speaking: number;
  delay: number;
  ssrc: number;
}

/** Op 6 Heartbeat Ack payload. */
export interface Op6HeartbeatAck {
  t: unknown;
}

/** Op 7 Resume payload. */
export interface Op7Resume {
  server_id: string;
  session_id: string;
  token: string;
  seq_ack: number;
}

/** Op 8 Hello payload. */
export interface Op8Hello {
  heartbeat_interval: number;
}

export type { VoiceServerUpdate, VoiceStateUpdate };
