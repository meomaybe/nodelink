import dgram from 'node:dgram';
import { performance } from 'node:perf_hooks';
import {
  FRAME_DURATION_MS,
  OPUS_SILENCE_BYTES,
  opusFrameSilence,
  type OpusFrame,
} from '../core-types/audio.js';
import { EngineError } from '../core-types/error.js';
import {
  defaultPlayerStats,
  type PlayerStats,
} from '../core-types/stats.js';
import {
  NoopDaveEncryptor,
  VoiceCipher,
  type DaveEncryptor,
  type EncryptionMode,
} from './crypto.js';
import { RingBuffer, RingProducer } from './ring.js';

/** Default SPSC ring buffer capacity (256 * 20ms = 5.12 seconds of buffered Opus audio). */
export const DEFAULT_RING_CAPACITY = 256;
/** Number of canonical silence frames sent when transitioning from active audio to paused/underrun. */
export const TRAILING_SILENCE_FRAMES = 5;
const TICK_DURATION_MS = FRAME_DURATION_MS;

export interface UdpEndpoint {
  address: string;
  port: number;
}

export type SpeakingCallback = (speaking: boolean) => void;

/** Configuration used to spawn an audio pacer. */
export interface PacerConfig {
  remoteAddr: UdpEndpoint;
  ssrc: number;
  secretKey: Uint8Array;
  encryptionMode: EncryptionMode;
  ringCapacity?: number;
  daveEncryptor?: DaveEncryptor | null;
  onSpeakingChange?: SpeakingCallback | null;
  /** Optional pre-bound UDP socket (e.g. the socket used for IP discovery). */
  socket?: dgram.Socket | null;
}

/** Shared telemetry/control block mirroring Rustlink's `PacerShared`. */
export class PacerShared {
  playing = true;
  paused = false;
  stop = false;
  flush = false;
  speaking = false;
  packetsSent = 0;
  packetsLost = 0;
  pacerJitterUs = 0;
  bufferedFrames = 0;
  audioFramesSent = 0;
  readonly capacity: number;
  private daveEncryptor: DaveEncryptor;
  daveDirty = false;

  constructor(capacity: number, daveEncryptor: DaveEncryptor) {
    this.capacity = capacity;
    this.daveEncryptor = daveEncryptor;
  }

  setDaveEncryptor(encryptor: DaveEncryptor): void {
    this.daveEncryptor = encryptor;
    this.daveDirty = true;
  }

  takeDaveEncryptor(): DaveEncryptor | null {
    if (!this.daveDirty) return null;
    this.daveDirty = false;
    return this.daveEncryptor;
  }

  currentDaveEncryptor(): DaveEncryptor {
    return this.daveEncryptor;
  }

  /** Computes a snapshot of `PlayerStats` from counters. */

  stats(): PlayerStats {
    const buffered = this.bufferedFrames;
    const bufferHealthPct =
      this.capacity === 0
        ? 0
        : Math.min(100, Math.max(0, (buffered / this.capacity) * 100));
    const audioFrames = this.audioFramesSent;
    return {
      ...defaultPlayerStats(),
      mode: 'Passthrough',
      positionMs: audioFrames * FRAME_DURATION_MS,
      bufferHealthPct,
      pacerJitterUs: this.pacerJitterUs,
      packetsSent: this.packetsSent,
      packetsLost: this.packetsLost,
    };
  }
}

/**
 * Real-time 20ms UDP audio pacer (timer loop + dgram UDP socket on the main thread). It reuses the
 * UDP socket already bound by voice discovery; `dgram.Socket` is not transferable to a
 * `worker_threads` worker and the DAVE encryptor is a main-thread callback, so no pacer worker is
 * currently used (see docs/02-port-report.md).
 */
export class AudioPacerHandle {
  readonly shared: PacerShared;
  readonly localAddr: UdpEndpoint;
  readonly remoteAddr: UdpEndpoint;
  readonly ssrc: number;
  private readonly ring: RingBuffer<OpusFrame>;
  private producer: RingProducer<OpusFrame> | null;
  private readonly cipher: VoiceCipher;
  private readonly socket: dgram.Socket;
  private readonly ownsSocket: boolean;
  private readonly onSpeakingChange: SpeakingCallback | null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private activeAudio = false;
  private silenceRemaining = 0;
  private nextTick = performance.now();
  private daveEncryptor: DaveEncryptor;

  constructor(
    config: PacerConfig,
    socket: dgram.Socket,
    ownsSocket: boolean,
    localAddr: UdpEndpoint,
  ) {
    const capacity = config.ringCapacity ?? DEFAULT_RING_CAPACITY;
    if (capacity <= 0) throw EngineError.pacer('ring_capacity must be greater than zero');
    this.remoteAddr = { address: config.remoteAddr.address, port: config.remoteAddr.port };
    this.ssrc = config.ssrc >>> 0;
    this.localAddr = localAddr;
    this.cipher = new VoiceCipher(config.encryptionMode, config.secretKey, this.ssrc);
    this.daveEncryptor = config.daveEncryptor ?? new NoopDaveEncryptor();
    this.shared = new PacerShared(capacity, this.daveEncryptor);
    this.onSpeakingChange = config.onSpeakingChange ?? null;
    this.ring = new RingBuffer<OpusFrame>(capacity);
    this.producer = new RingProducer<OpusFrame>(this.ring, (count) => {
      this.shared.bufferedFrames = count;
    });
    this.socket = socket;
    this.ownsSocket = ownsSocket;
    this.nextTick = performance.now();
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    const delay = Math.max(0, this.nextTick - performance.now());
    this.timer = setTimeout(() => this.tick(), Math.floor(delay));
  }

  private tick(): void {
    if (this.stopped) return;
    const now = performance.now();
    if (now + 0.5 < this.nextTick) {
      // Timer fired slightly early; wait for the remainder.
      this.schedule();
      return;
    }
    const jitterMs = Math.max(0, now - this.nextTick);
    this.shared.pacerJitterUs = Math.round(jitterMs * 1000);
    if (now - this.nextTick > TICK_DURATION_MS * 4) {
      this.nextTick = now + TICK_DURATION_MS;
    } else {
      this.nextTick += TICK_DURATION_MS;
    }

    const newDave = this.shared.takeDaveEncryptor();
    if (newDave) this.daveEncryptor = newDave;

    this.processTick();
    this.schedule();
  }

  private processTick(): void {
    const shared = this.shared;
    if (shared.flush) {
      shared.flush = false;
      // The ring/counters were already cleared synchronously in `flush()`. Do not clear them
      // again here: frames pushed after `flush()` but before this tick belong to the new track.
      if (this.activeAudio) {
        this.activeAudio = false;
        this.silenceRemaining = TRAILING_SILENCE_FRAMES;
      }
    }

    const isPaused = shared.paused;
    shared.playing = !isPaused;

    if (isPaused) {
      shared.bufferedFrames = this.ring.len;
      if (this.activeAudio) {
        this.activeAudio = false;
        this.silenceRemaining = TRAILING_SILENCE_FRAMES;
      }
      if (this.silenceRemaining > 0) {
        this.transmitFrame(opusFrameSilence(FRAME_DURATION_MS));
        this.silenceRemaining -= 1;
        if (this.silenceRemaining === 0) this.updateSpeaking(false);
      }
      return;
    }

    const frame = this.ring.pop();
    if (frame !== undefined) {
      shared.bufferedFrames = this.ring.len;
      if (!frame.isSilence) {
        if (!this.activeAudio) {
          this.activeAudio = true;
          this.silenceRemaining = 0;
          this.updateSpeaking(true);
        }
        shared.audioFramesSent += 1;
      } else if (this.activeAudio) {
        this.activeAudio = false;
        this.silenceRemaining = 0;
        this.updateSpeaking(false);
      }
      this.transmitFrame(frame);
    } else {
      shared.bufferedFrames = 0;
      if (this.activeAudio) {
        // Underrun while active audio was playing.
        shared.packetsLost += 1;
        this.activeAudio = false;
        this.silenceRemaining = TRAILING_SILENCE_FRAMES;
        this.transmitFrame(opusFrameSilence(FRAME_DURATION_MS));
        this.silenceRemaining -= 1;
        if (this.silenceRemaining === 0) this.updateSpeaking(false);
      } else if (this.silenceRemaining > 0) {
        this.transmitFrame(opusFrameSilence(FRAME_DURATION_MS));
        this.silenceRemaining -= 1;
        if (this.silenceRemaining === 0) this.updateSpeaking(false);
      }
    }
  }

  private updateSpeaking(state: boolean): void {
    const prev = this.shared.speaking;
    this.shared.speaking = state;
    if (prev !== state) this.onSpeakingChange?.(state);
  }

  private transmitFrame(frame: OpusFrame): void {
    let payload: Uint8Array = frame.data;
    if (!frame.isSilence && this.daveEncryptor.isActive()) {
      try {
        payload = this.daveEncryptor.encryptFrame(frame.data);
      } catch {
        return;
      }
    }
    let packet: Uint8Array;
    try {
      packet = this.cipher.encryptPacket(payload);
    } catch {
      return;
    }
    try {
      this.socket.send(packet, this.remoteAddr.port, this.remoteAddr.address, (err) => {
        if (this.stopped) return;
        if (err) this.shared.packetsLost += 1;
        else this.shared.packetsSent += 1;
      });
    } catch {
      this.shared.packetsLost += 1;
    }
  }

  // -------------------------------------------------------------------------
  // Public API parity with Rustlink's `AudioPacerHandle`.
  // -------------------------------------------------------------------------

  /** Takes ownership of the ring producer for direct pushing. */
  takeProducer(): RingProducer<OpusFrame> | null {
    const p = this.producer;
    this.producer = null;
    return p;
  }

  /** Returns a previously taken producer back to this handle. */
  replaceProducer(producer: RingProducer<OpusFrame>): boolean {
    if (this.producer !== null) return false;
    this.producer = producer;
    return true;
  }

  /** Convenience thread-safe push for callers that haven't taken the direct producer. */
  pushFrame(frame: OpusFrame): void {
    if (this.producer === null) {
      throw EngineError.invalidState('audio pacer producer has already been taken');
    }
    this.producer.push(frame);
  }

  /** Pauses or resumes audio transmission. */
  setPaused(paused: boolean): void {
    this.shared.paused = paused;
    this.shared.playing = !paused;
  }

  isPaused(): boolean {
    return this.shared.paused;
  }

  isSpeaking(): boolean {
    return this.shared.speaking;
  }

  /**
   * Drops all currently buffered frames immediately. The pacer tick still observes the flush
   * to stop the "speaking" state cleanly, but frames pushed after this call are preserved.
   */
  flush(): void {
    this.shared.flush = true;
    this.ring.clear();
    this.shared.bufferedFrames = 0;
    this.shared.audioFramesSent = 0;
  }

  setDaveEncryptor(encryptor: DaveEncryptor): void {
    this.shared.setDaveEncryptor(encryptor);
  }

  stats(): PlayerStats {
    return this.shared.stats();
  }

  bufferedFrames(): number {
    return this.shared.bufferedFrames;
  }

  capacity(): number {
    return this.shared.capacity;
  }

  /** Stops the timer loop and closes the socket if owned by the pacer. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.shared.stop = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.updateSpeaking(false);
    if (this.ownsSocket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
    }
  }
}

/** Factory helpers mirroring Rustlink's `AudioPacer::spawn` / `spawn_with_new_socket`. */
export class AudioPacer {
  /**
   * Spawns the pacer using an existing bound UDP socket (e.g. from IP discovery) or binds a new
   * ephemeral socket when none is provided.
   */
  static spawn(config: PacerConfig, socket?: dgram.Socket): AudioPacerHandle {
    const capacity = config.ringCapacity ?? DEFAULT_RING_CAPACITY;
    if (capacity <= 0) throw EngineError.pacer('ring_capacity must be greater than zero');
    if (!Number.isInteger(capacity)) throw EngineError.pacer('ring_capacity must be an integer');
    if (socket) {
      const addr = socket.address();
      return new AudioPacerHandle(
        config,
        socket,
        false,
        { address: addr.address, port: addr.port },
      );
    }
    return AudioPacer.spawnWithNewSocket(config);
  }

  /** Binds an ephemeral `0.0.0.0:0` (or `[::]:0`) UDP socket and spawns the pacer. */
  static spawnWithNewSocket(config: PacerConfig): AudioPacerHandle {
    const capacity = config.ringCapacity ?? DEFAULT_RING_CAPACITY;
    if (capacity <= 0) throw EngineError.pacer('ring_capacity must be greater than zero');
    if (!Number.isInteger(capacity)) throw EngineError.pacer('ring_capacity must be an integer');
    const isV6 = config.remoteAddr.address.includes(':');
    const socket = dgram.createSocket(isV6 ? 'udp6' : 'udp4');
    // Bind synchronously-ish: dgram bind is async; pacer sends via send() which queues until bound.
    let boundAddr: UdpEndpoint = { address: isV6 ? '::' : '0.0.0.0', port: 0 };
    socket.once('listening', () => {
      const a = socket.address();
      boundAddr = { address: a.address, port: a.port };
    });
    socket.bind(0, isV6 ? '::' : '0.0.0.0');
    return new AudioPacerHandle(config, socket, true, boundAddr);
  }
}

export { OPUS_SILENCE_BYTES };
