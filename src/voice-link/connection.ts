import type { RingProducer } from '../audio-pacer/index.js';
import type { AudioPacerHandle } from '../audio-pacer/index.js';
import type { OpusFrame } from '../core-types/audio.js';
import { EngineError } from '../core-types/error.js';
import type { Snowflake } from '../core-types/id.js';
import type { VoiceServerUpdate, VoiceStateUpdate } from '../core-types/voice.js';
import { runGatewaySession, SharedVoiceState, type VoiceSessionParams } from './gateway.js';
import {
  VoiceConfig,
  type VoiceEvent,
  type VoiceGatewayState,
  type VoiceTelemetry,
} from './types.js';

interface ActiveSession {
  abort: AbortController;
  promise: Promise<void>;
  settled: boolean;
}

/** Clonable sender for forwarding Discord Gateway v10 voice events to a `VoiceLinkClient`. */
export interface VoiceEventSender {
  send(event: VoiceEvent): void;
}

/**
 * Manages a guild's Discord Voice Gateway v8 session, UDP IP discovery, and `audio-pacer`.
 * Consumes `VoiceStateUpdate` / `VoiceServerUpdate` events, automatically connects once
 * `session_id`, `token`, and `endpoint` are available, handles reconnects, and exposes a
 * `RingProducer<OpusFrame>` handoff for `media-core`.
 */
export class VoiceLinkClient {
  readonly config: VoiceConfig;
  readonly shared: SharedVoiceState;
  private readonly eventQueue: VoiceEvent[] = [];
  private readonly wakeWaiters: Array<() => void> = [];
  private closed = false;
  private active: ActiveSession | null = null;
  private pendingReconnect = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private channelId: Snowflake | null = null;
  private sessionId: string | null = null;
  private token: string | null = null;
  private endpoint: string | null = null;
  private readonly coordinator: Promise<void>;

  constructor(config: VoiceConfig | Snowflake, userId?: Snowflake) {
    this.config =
      config instanceof VoiceConfig ? config : new VoiceConfig(config, userId ?? '0');
    this.shared = new SharedVoiceState(this.config);
    this.coordinator = this.runCoordinator();
    // The coordinator promise intentionally runs for the lifetime of the client.
    void this.coordinator;
  }

  /** Creates a client for the given guild and bot user IDs with default config. */
  static new(guildId: Snowflake, userId: Snowflake): VoiceLinkClient {
    return new VoiceLinkClient(new VoiceConfig(guildId, userId));
  }

  /** Creates a client for the given guild and bot user IDs with default config. */
  static create(guildId: Snowflake, userId: Snowflake): VoiceLinkClient {
    return VoiceLinkClient.new(guildId, userId);
  }

  /** Creates a client with a custom `VoiceConfig`. */
  static withConfig(config: VoiceConfig): VoiceLinkClient {
    return new VoiceLinkClient(config);
  }

  /** Returns a sender that forwards Gateway v10 voice events into this client. */
  eventSender(): VoiceEventSender {
    return {
      send: (event: VoiceEvent): void => {
        this.submit(event);
      },
    };
  }

  private submit(event: VoiceEvent): void {
    if (this.closed) throw EngineError.channelClosed();
    this.eventQueue.push(event);
    this.wake();
  }

  private wake(): void {
    const waiters = this.wakeWaiters.splice(0, this.wakeWaiters.length);
    for (const wake of waiters) wake();
  }

  private waitForWake(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wakeWaiters.push(resolve);
    });
  }

  private clearReconnect(): void {
    this.pendingReconnect = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private armReconnect(): void {
    this.clearReconnect();
    this.pendingReconnect = true;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.pendingReconnect = false;
      this.wake();
    }, this.config.reconnectDelayMs);
  }

  private startSession(params: VoiceSessionParams): void {
    const abort = new AbortController();
    const session: ActiveSession = {
      abort,
      promise: Promise.resolve(),
      settled: false,
    };
    session.promise = runGatewaySession(params, this.shared, abort.signal).then(
      () => {
        session.settled = true;
        this.wake();
      },
      () => {
        session.settled = true;
        this.wake();
      },
    );
    this.active = session;
  }

  private async stopActive(): Promise<void> {
    const session = this.active;
    if (session === null) return;
    this.active = null;
    session.abort.abort();
    try {
      await session.promise;
    } catch {
      // session failures are already reflected in shared state
    }
  }

  private async runCoordinator(): Promise<void> {
    while (!this.closed) {
      if (
        this.active === null &&
        !this.pendingReconnect &&
        this.channelId !== null &&
        this.sessionId !== null &&
        this.token !== null &&
        this.endpoint !== null
      ) {
        this.startSession({
          guildId: this.config.guildId,
          channelId: this.channelId,
          userId: this.config.userId,
          sessionId: this.sessionId,
          token: this.token,
          endpoint: this.endpoint,
        });
      }

      while (this.eventQueue.length > 0 && !this.closed) {
        const event = this.eventQueue.shift()!;
        if (event.kind === 'StateUpdate') {
          const st = event.update;
          if (st.guildId !== this.config.guildId || st.userId !== this.config.userId) {
            continue;
          }
          if (st.channelId === null) {
            this.channelId = null;
            this.sessionId = null;
            this.clearReconnect();
            await this.stopActive();
            this.shared.stopPacer();
            this.shared.setState('Disconnected');
          } else {
            const sessionChanged = this.sessionId !== st.sessionId;
            const channelChanged = this.channelId !== st.channelId;
            this.channelId = st.channelId;
            this.sessionId = st.sessionId;
            if (sessionChanged || channelChanged) {
              this.clearReconnect();
              await this.stopActive();
              if (this.token === null || this.endpoint === null) {
                this.shared.setState('WaitingForSession');
              }
            }
          }
        } else {
          const srv = event.update;
          if (srv.guildId !== this.config.guildId) continue;
          const tokenChanged = this.token !== srv.token;
          const endpointChanged = this.endpoint !== srv.endpoint;
          this.token = srv.token;
          this.endpoint = srv.endpoint;
          if (this.endpoint === null) {
            this.clearReconnect();
            await this.stopActive();
            this.shared.setState('WaitingForSession');
          } else if (tokenChanged || endpointChanged) {
            this.clearReconnect();
            await this.stopActive();
          }
        }
      }
      if (this.closed) break;

      // Events processed above may have completed the credentials required to start a session;
      // re-check the start condition before parking on the wake queue.
      if (
        this.active === null &&
        !this.pendingReconnect &&
        this.channelId !== null &&
        this.sessionId !== null &&
        this.token !== null &&
        this.endpoint !== null
      ) {
        continue;
      }

      if (this.active !== null && this.active.settled) {
        this.active = null;
        if (
          this.sessionId !== null &&
          this.token !== null &&
          this.endpoint !== null
        ) {
          this.shared.setState('Reconnecting');
          this.armReconnect();
          continue;
        }
        this.shared.setState('Disconnected');
        continue;
      }

      if (this.pendingReconnect) {
        await this.waitForWake();
        continue;
      }

      await this.waitForWake();
    }

    this.clearReconnect();
    await this.stopActive();
    this.shared.stopPacer();
    this.shared.setState('Disconnected');
  }

  /** Submits a `VoiceStateUpdate` from Discord Gateway v10. */
  onVoiceStateUpdate(update: VoiceStateUpdate): void {
    this.submit({ kind: 'StateUpdate', update });
  }

  /** Submits a `VoiceServerUpdate` from Discord Gateway v10. */
  onVoiceServerUpdate(update: VoiceServerUpdate): void {
    this.submit({ kind: 'ServerUpdate', update });
  }

  /** Returns the guild ID managed by this voice client. */
  guildId(): Snowflake {
    return this.config.guildId;
  }

  /** Returns the bot user ID managed by this voice client. */
  userId(): Snowflake {
    return this.config.userId;
  }

  /** Returns the current Voice Gateway v8 lifecycle state. */
  state(): VoiceGatewayState {
    return this.shared.state();
  }

  /** Waits until the voice connection reaches `Ready` or times out (default 10s). */
  async waitReady(timeoutMs = 10_000): Promise<void> {
    if (this.shared.state() === 'Ready') return;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        reject(EngineError.timeout('timed out waiting for voice connection ready'));
      }, timeoutMs);
      timer.unref?.();

      unsubscribe = this.shared.onStateChange((state) => {
        if (settled || state !== 'Ready') return;
        settled = true;
        clearTimeout(timer);
        unsubscribe?.();
        resolve();
      });
      if (this.shared.state() === 'Ready' && !settled) {
        settled = true;
        clearTimeout(timer);
        unsubscribe?.();
        resolve();
      }
    });
  }

  /** Returns the active `AudioPacerHandle` once Op 4 Session Description has completed. */
  pacerHandle(): AudioPacerHandle | null {
    return this.shared.pacer;
  }

  /** Takes ownership of the direct ring producer for zero-lock pushing by `media-core`. */
  takeAudioProducer(): RingProducer<OpusFrame> | null {
    return this.shared.pacer?.takeProducer() ?? null;
  }

  /** Returns a previously taken ring producer back to the active pacer handle. */
  replaceAudioProducer(producer: RingProducer<OpusFrame>): boolean {
    return this.shared.pacer?.replaceProducer(producer) ?? false;
  }

  /** Convenience push of a single `OpusFrame` into the active pacer ring buffer. */
  pushOpusFrame(frame: OpusFrame): void {
    const pacer = this.pacerHandle();
    if (pacer === null) {
      throw EngineError.invalidState('voice audio pacer is not active yet');
    }
    pacer.pushFrame(frame);
  }

  /** Pauses or resumes audio pacing (persists across pacer setup/reconnects). */
  setPaused(paused: boolean): void {
    this.shared.paused = paused;
    this.shared.pacer?.setPaused(paused);
  }

  /** Flushes all buffered Opus frames safely on the pacer loop. */
  flush(): void {
    this.shared.pacer?.flush();
  }

  /** Manually sends an Op 5 Speaking state update over the Voice Gateway WebSocket. */
  setSpeaking(speaking: boolean): void {
    this.shared.speaking = speaking;
    this.shared.commandSender?.(speaking);
  }

  /** Returns a snapshot of gateway and pacer telemetry. */
  telemetry(): VoiceTelemetry {
    return this.shared.telemetry();
  }

  /** Disconnects the voice gateway session and stops the audio pacer. */
  disconnect(): void {
    this.closed = true;
    this.clearReconnect();
    this.eventQueue.length = 0;
    const session = this.active;
    this.active = null;
    session?.abort.abort();
    this.shared.stopPacer();
    this.shared.setState('Disconnected');
    this.wake();
  }
}

/** Convenience alias for `VoiceLinkClient`. */
export const VoiceConnection = VoiceLinkClient;
export type VoiceConnection = VoiceLinkClient;
