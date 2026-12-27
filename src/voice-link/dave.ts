import { EngineError, errorMessage } from '../core-types/error.js';
import { NoopDaveEncryptor, type DaveEncryptor } from '../audio-pacer/crypto.js';
import type { Snowflake } from '../core-types/id.js';
import { requireFromModule } from '../runtime.js';

/** Discord Voice Gateway v8 DAVE protocol opcodes (21-31). */
export const OP_DAVE_PREPARE_TRANSITION = 21;
export const OP_DAVE_EXECUTE_TRANSITION = 22;
export const OP_DAVE_TRANSITION_READY = 23;
export const OP_DAVE_PREPARE_EPOCH = 24;
export const OP_DAVE_MLS_EXTERNAL_SENDER_PACKAGE = 25;
export const OP_DAVE_MLS_KEY_PACKAGE = 26;
export const OP_DAVE_MLS_PROPOSALS = 27;
export const OP_DAVE_MLS_COMMIT_WELCOME = 28;
export const OP_DAVE_MLS_ANNOUNCE_COMMIT_TRANSITION = 29;
export const OP_DAVE_MLS_WELCOME = 30;
export const OP_DAVE_MLS_INVALID_COMMIT_WELCOME = 31;

/** Outbound gateway frame emitted by a `DaveSession` implementation. */
export type DaveOutbound =
  | { kind: 'Json'; op: number; data: Record<string, unknown> }
  | { kind: 'Binary'; op: number; payload: Uint8Array };

/** Hook interface for integrating a DAVE (Discord Audio/Video E2EE) MLS session into `voice-link`. */
export interface DaveSession {
  /** Maximum DAVE protocol version advertised in Voice Gateway Op 0 Identify (`0` disables DAVE). */
  maxProtocolVersion(): number;
  /** Active DAVE protocol version for the current voice session (`0` = transport-only AEAD). */
  protocolVersion(): number;
  /** Supplies bot `user_id` and voice `channel_id` context for MLS credentials/groups. */
  onSessionContext(userId: Snowflake, channelId: Snowflake): void;
  onClientsConnect?(userIds: string[]): void;
  onClientDisconnect?(userId: string): void;
  /** Called when Op 4 Session Description sets the initial `dave_protocol_version`. */
  onSessionDescription(daveProtocolVersion: number): DaveOutbound[] | Promise<DaveOutbound[]>;
  /** Handles DAVE JSON opcodes (Op 21, 22, 24). */
  handleJsonOpcode(op: number, data: Record<string, unknown>): DaveOutbound[];
  /** Handles DAVE binary MLS opcodes (Op 25, 27, 29, 30). */
  handleBinaryOpcode(op: number, seq: number, payload: Uint8Array): DaveOutbound[];
  /** Returns the frame-level `DaveEncryptor` wired into `audio-pacer`. */
  encryptor(): DaveEncryptor;
}

export type DaveSessionFactory = () => DaveSession;

// ---------------------------------------------------------------------------
// Optional native `@snazzah/davey` binding (falls back to NoopDaveSession)
// ---------------------------------------------------------------------------

interface DaveyProposalsResult {
  commit?: Buffer;
  welcome?: Buffer;
}

interface DaveySessionLike {
  reinit(protocolVersion: number, userId: string, channelId: string, keyPair?: unknown): void;
  canEncrypt: boolean;
  setExternalSender(data: Buffer): void;
  getSerializedKeyPackage(): Buffer;
  processProposals(
    opType: number,
    proposals: Buffer,
    recognizedUserIds?: string[] | null,
  ): DaveyProposalsResult;
  processWelcome(welcome: Buffer, recognizedUserIds?: string[] | null): void;
  processCommit(commit: Buffer): boolean;
  prepareTransition(transitionId: number, protocolVersion: number): void;
  executeTransition(transitionId: number): boolean;
  setPassthroughMode(passthroughMode: boolean, transitionExpiry?: number | null): void;
  encrypt(mediaType: number, codec: number, packet: Buffer): Buffer;
}

interface DaveyModule {
  DAVESession: new (
    protocolVersion: number,
    userId: string,
    channelId: string,
    keyPair?: unknown,
  ) => DaveySessionLike;
  DAVE_PROTOCOL_VERSION?: number;
}

let daveyModuleCache: DaveyModule | null | undefined;

function loadDavey(): DaveyModule | null {
  if (daveyModuleCache !== undefined) return daveyModuleCache;
  try {
    const mod = requireFromModule<DaveyModule>('@snazzah/davey');
    if (mod && typeof mod.DAVESession === 'function') {
      daveyModuleCache = mod;
    } else {
      daveyModuleCache = null;
    }
  } catch {
    daveyModuleCache = null;
  }
  return daveyModuleCache;
}

/** Returns true when the native `@snazzah/davey` DAVE implementation is available. */
export function isDaveyAvailable(): boolean {
  return loadDavey() !== null;
}

/** Maximum DAVE protocol version supported by the installed binding (`0` when unavailable). */
export function daveMaxProtocolVersion(): number {
  const mod = loadDavey();
  if (!mod) return 0;
  return typeof mod.DAVE_PROTOCOL_VERSION === 'number' ? mod.DAVE_PROTOCOL_VERSION : 1;
}

interface DaveyShared {
  session: DaveySessionLike | null;
  canEncrypt: boolean;
}

/** Real-time frame encryptor backed by `davey`'s DAVESession. */
export class DaveyEncryptor implements DaveEncryptor {
  readonly shared: DaveyShared;

  constructor(shared: DaveyShared) {
    this.shared = shared;
  }

  isActive(): boolean {
    return this.shared.canEncrypt;
  }

  encryptFrame(opusFrame: Uint8Array): Uint8Array {
    const session = this.shared.session;
    if (session === null) {
      return opusFrame;
    }
    try {
      if (session.canEncrypt) {
        // MediaType.AUDIO = 0, Codec.OPUS = 1
        const out = session.encrypt(0, 1, Buffer.from(opusFrame));
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      }
      return opusFrame;
    } catch (e) {
      throw EngineError.crypto(`DAVE frame encrypt failed: ${errorMessage(e)}`);
    }
  }
}

/** Production DAVE protocol session powered by `@snazzah/davey` (OpenMLS + AES-128-GCM). */
export class DaveyDaveSession implements DaveSession {
  readonly shared: DaveyShared = { session: null, canEncrypt: false };
  readonly daveyEncryptor: DaveyEncryptor;
  userId: string = '';
  channelId: string = '';
  protocolVersionValue: number = 0;
  targetVersion: number = 0;
  pendingTransitions = new Map<number, number>();
  private readonly mod: DaveyModule | null;

  constructor(mod: DaveyModule | null = loadDavey()) {
    this.mod = mod;
    this.daveyEncryptor = new DaveyEncryptor(this.shared);
  }

  maxProtocolVersion(): number {
    const v = this.mod?.DAVE_PROTOCOL_VERSION;
    return typeof v === 'number' ? v : 1;
  }

  protocolVersion(): number {
    return this.protocolVersionValue;
  }

  onSessionContext(userId: Snowflake, channelId: Snowflake): void {
    this.userId = userId;
    this.channelId = channelId;
  }

  private ensureOrReinit(version: number, forceReinit: boolean): Uint8Array {
    if (!Number.isInteger(version) || version <= 0) {
      throw EngineError.crypto('cannot initialize DAVE session with protocol version 0');
    }
    if (this.userId === '' || this.userId === '0' || this.channelId === '' || this.channelId === '0') {
      throw EngineError.invalidState('missing user_id or channel_id for DAVE MLS initialization');
    }
    const mod = this.mod;
    if (!mod) {
      throw EngineError.crypto('DAVE native binding @snazzah/davey is unavailable');
    }
    try {
      if (this.shared.session !== null) {
        if (forceReinit) {
          this.shared.session.reinit(version, this.userId, this.channelId);
        }
      } else {
        this.shared.session = new mod.DAVESession(version, this.userId, this.channelId);
      }
    } catch (e) {
      if (forceReinit) {
        throw EngineError.crypto(`DAVE reinit failed: ${errorMessage(e)}`);
      }
      throw EngineError.crypto(`DAVE init failed: ${errorMessage(e)}`);
    }
    const session = this.shared.session;
    this.shared.canEncrypt = session.canEncrypt;
    try {
      const kp = session.getSerializedKeyPackage();
      return new Uint8Array(kp.buffer, kp.byteOffset, kp.byteLength);
    } catch (e) {
      throw EngineError.crypto(`DAVE create_key_package failed: ${errorMessage(e)}`);
    }
  }

  private syncCanEncrypt(session: DaveySessionLike): void {
    this.shared.canEncrypt = this.protocolVersionValue > 0 && session.canEncrypt;
  }

  private handleInvalidCommitWelcome(transitionId: number): DaveOutbound[] {
    const out: DaveOutbound[] = [
      {
        kind: 'Json',
        op: OP_DAVE_MLS_INVALID_COMMIT_WELCOME,
        data: { transition_id: transitionId },
      },
    ];
    const recoverVersion = Math.max(this.targetVersion, this.protocolVersionValue, 1);
    const kp = this.ensureOrReinit(recoverVersion, true);
    out.push({ kind: 'Binary', op: OP_DAVE_MLS_KEY_PACKAGE, payload: kp });
    return out;
  }

  onSessionDescription(daveProtocolVersion: number): DaveOutbound[] {
    this.protocolVersionValue = daveProtocolVersion;
    this.targetVersion = daveProtocolVersion;
    this.pendingTransitions.clear();

    if (daveProtocolVersion === 0) {
      this.shared.session = null;
      this.shared.canEncrypt = false;
      return [];
    }
    const keyPkg = this.ensureOrReinit(daveProtocolVersion, false);
    return [{ kind: 'Binary', op: OP_DAVE_MLS_KEY_PACKAGE, payload: keyPkg }];
  }

  handleJsonOpcode(op: number, data: Record<string, unknown>): DaveOutbound[] {
    const getU64 = (key: string): number => {
      const v = data[key];
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
    };
    switch (op) {
      case OP_DAVE_PREPARE_TRANSITION: {
        const protocolVersion = getU64('protocol_version') & 0xffff;
        const transitionId = getU64('transition_id') & 0xffff;
        this.targetVersion = protocolVersion;
        const session = this.shared.session;
        if (session !== null) {
          if (protocolVersion === 0) {
            try {
              session.setPassthroughMode(true);
            } catch (e) {
              throw EngineError.crypto(`DAVE prepare_transition failed: ${errorMessage(e)}`);
            }
          }
          try {
            session.prepareTransition(transitionId, protocolVersion);
          } catch (e) {
            throw EngineError.crypto(`DAVE prepare_transition failed: ${errorMessage(e)}`);
          }
          if (transitionId === 0) this.protocolVersionValue = protocolVersion;
          this.syncCanEncrypt(session);
        } else if (transitionId === 0) {
          this.protocolVersionValue = protocolVersion;
          this.shared.canEncrypt = false;
        }
        if (transitionId !== 0) {
          this.pendingTransitions.set(transitionId, protocolVersion);
          return [
            {
              kind: 'Json',
              op: OP_DAVE_TRANSITION_READY,
              data: { transition_id: transitionId },
            },
          ];
        }
        return [];
      }
      case OP_DAVE_EXECUTE_TRANSITION: {
        const transitionId = getU64('transition_id') & 0xffff;
        const nextVersion = this.pendingTransitions.get(transitionId);
        if (nextVersion !== undefined) {
          this.pendingTransitions.delete(transitionId);
          this.protocolVersionValue = nextVersion;
        }
        const session = this.shared.session;
        if (session !== null) {
          try {
            session.executeTransition(transitionId);
          } catch (e) {
            throw EngineError.crypto(`DAVE execute_transition failed: ${errorMessage(e)}`);
          }
          this.syncCanEncrypt(session);
        } else {
          this.shared.canEncrypt = false;
        }
        return [];
      }
      case OP_DAVE_PREPARE_EPOCH: {
        const protocolVersion = getU64('protocol_version') & 0xffff;
        const epoch = getU64('epoch');
        if (epoch === 1 && protocolVersion > 0) {
          this.targetVersion = protocolVersion;
          const keyPkg = this.ensureOrReinit(protocolVersion, true);
          return [{ kind: 'Binary', op: OP_DAVE_MLS_KEY_PACKAGE, payload: keyPkg }];
        }
        return [];
      }
      default:
        return [];
    }
  }

  handleBinaryOpcode(op: number, _seq: number, payload: Uint8Array): DaveOutbound[] {
    switch (op) {
      case OP_DAVE_MLS_EXTERNAL_SENDER_PACKAGE: {
        const ver = Math.max(this.targetVersion, this.protocolVersionValue, 1);
        if (this.shared.session === null) {
          this.ensureOrReinit(ver, false);
        }
        const session = this.shared.session;
        if (session !== null) {
          try {
            session.setExternalSender(Buffer.from(payload));
          } catch (e) {
            throw EngineError.crypto(`DAVE set_external_sender failed: ${errorMessage(e)}`);
          }
        }
        return [];
      }
      case OP_DAVE_MLS_PROPOSALS: {
        if (payload.length === 0) {
          throw EngineError.crypto('empty Op 27 DAVE proposals payload');
        }
        const opType = payload[0]!;
        if (opType !== 0 && opType !== 1) {
          throw EngineError.crypto(`unknown Op 27 proposals operation_type: ${opType}`);
        }
        const session = this.shared.session;
        if (session === null) return [];
        try {
          const result = session.processProposals(opType, Buffer.from(payload.subarray(1)));
          if (result && result.commit) {
            const commit = Buffer.from(result.commit);
            const combined = result.welcome
              ? Buffer.concat([commit, Buffer.from(result.welcome)])
              : commit;
            return [
              {
                kind: 'Binary',
                op: OP_DAVE_MLS_COMMIT_WELCOME,
                payload: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
              },
            ];
          }
          return [];
        } catch {
          return [];
        }
      }
      case OP_DAVE_MLS_ANNOUNCE_COMMIT_TRANSITION: {
        if (payload.length < 2) {
          throw EngineError.crypto('truncated Op 29 announce commit transition');
        }
        const transitionId = (payload[0]! << 8) | payload[1]!;
        const commit = Buffer.from(payload.subarray(2));
        const prepareVer = Math.max(this.targetVersion, this.protocolVersionValue, 1);
        const session = this.shared.session;
        if (session === null) return [];

        let processed: boolean;
        try {
          processed = session.processCommit(commit);
        } catch {
          return this.handleInvalidCommitWelcome(transitionId);
        }
        if (!processed) return [];
        try {
          session.prepareTransition(transitionId, prepareVer);
        } catch (e) {
          throw EngineError.crypto(
            `DAVE prepare_transition after commit failed: ${errorMessage(e)}`,
          );
        }
        if (transitionId === 0) this.protocolVersionValue = prepareVer;
        this.syncCanEncrypt(session);
        if (transitionId !== 0) {
          this.pendingTransitions.set(transitionId, prepareVer);
          return [
            {
              kind: 'Json',
              op: OP_DAVE_TRANSITION_READY,
              data: { transition_id: transitionId },
            },
          ];
        }
        return [];
      }
      case OP_DAVE_MLS_WELCOME: {
        if (payload.length < 2) {
          throw EngineError.crypto('truncated Op 30 welcome payload');
        }
        const transitionId = (payload[0]! << 8) | payload[1]!;
        const welcome = Buffer.from(payload.subarray(2));
        const prepareVer = Math.max(this.targetVersion, this.protocolVersionValue, 1);
        const session = this.shared.session;
        if (session === null) return [];

        try {
          session.processWelcome(welcome);
        } catch {
          return this.handleInvalidCommitWelcome(transitionId);
        }
        try {
          session.prepareTransition(transitionId, prepareVer);
        } catch (e) {
          throw EngineError.crypto(
            `DAVE prepare_transition after welcome failed: ${errorMessage(e)}`,
          );
        }
        if (transitionId === 0) this.protocolVersionValue = prepareVer;
        this.syncCanEncrypt(session);
        if (transitionId !== 0) {
          this.pendingTransitions.set(transitionId, prepareVer);
          return [
            {
              kind: 'Json',
              op: OP_DAVE_TRANSITION_READY,
              data: { transition_id: transitionId },
            },
          ];
        }
        return [];
      }
      default:
        return [];
    }
  }

  encryptor(): DaveEncryptor {
    return this.daveyEncryptor;
  }
}

/** Pass-through DAVE session stub for tests or explicit non-E2EE sessions. */
export class NoopDaveSession implements DaveSession {
  protocolVersionValue: number = 0;
  pendingVersion: number | null = null;
  private readonly noopEncryptor: DaveEncryptor = new NoopDaveEncryptor();

  maxProtocolVersion(): number {
    return 0;
  }

  protocolVersion(): number {
    return this.protocolVersionValue;
  }

  onSessionContext(_userId: Snowflake, _channelId: Snowflake): void {
    // no-op
  }

  onSessionDescription(daveProtocolVersion: number): DaveOutbound[] {
    this.protocolVersionValue = daveProtocolVersion;
    this.pendingVersion = null;
    return [];
  }

  handleJsonOpcode(op: number, data: Record<string, unknown>): DaveOutbound[] {
    const u64 = (key: string): number => {
      const v = data[key];
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
    };
    switch (op) {
      case OP_DAVE_PREPARE_TRANSITION: {
        const protocolVersion = u64('protocol_version') & 0xffff;
        const transitionId = u64('transition_id');
        this.pendingVersion = protocolVersion;
        if (transitionId !== 0) {
          return [
            {
              kind: 'Json',
              op: OP_DAVE_TRANSITION_READY,
              data: { transition_id: transitionId },
            },
          ];
        }
        return [];
      }
      case OP_DAVE_EXECUTE_TRANSITION: {
        if (this.pendingVersion !== null) {
          this.protocolVersionValue = this.pendingVersion;
          this.pendingVersion = null;
        }
        return [];
      }
      case OP_DAVE_PREPARE_EPOCH: {
        const protocolVersion = u64('protocol_version') & 0xffff;
        const epoch = u64('epoch');
        if (epoch <= 1) this.pendingVersion = protocolVersion;
        return [];
      }
      default:
        return [];
    }
  }

  handleBinaryOpcode(_op: number, _seq: number, _payload: Uint8Array): DaveOutbound[] {
    return [];
  }

  encryptor(): DaveEncryptor {
    return this.noopEncryptor;
  }
}

/** Creates the default DAVE session factory: `DaveyDaveSession` when native davey is installed, else Noop. */
export function defaultDaveSessionFactory(): DaveSession {
  if (loadDavey() !== null) return new DaveyDaveSession();
  return new NoopDaveSession();
}

/** Parses a Discord Voice Gateway v8 server->client binary frame (`[seq_be(2), op(1), payload...]`). */
export function parseBinaryDaveFrame(
  data: Uint8Array,
): { seq: number; op: number; payload: Uint8Array } | null {
  if (data.length < 3) return null;
  return {
    seq: (data[0]! << 8) | data[1]!,
    op: data[2]!,
    payload: data.subarray(3),
  };
}

/** Encodes a client->server DAVE binary frame (`[op(1), payload...]`). */
export function encodeBinaryDaveFrame(op: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.length);
  out[0] = op & 0xff;
  out.set(payload, 1);
  return out;
}
