import { CHANNELS, SAMPLE_RATE_HZ, type OpusFrame } from '../core-types/audio.js';
import { EngineError, asEngineError } from '../core-types/error.js';
import {
  filterStatesEqual,
  isPassthroughEligible,
  type FilterState,
} from '../core-types/filters.js';
import type { ResolvedTrack } from '../core-types/track.js';
import { DspChain } from '../dsp-filters/chain.js';
import { OpusDemuxerFactory, type OpusDemuxerLike } from './demuxer.js';
import { HlsMediaStream, isHlsResolvedTrack } from './hls-stream.js';
import { OpusScriptDecoder, OpusScriptEncoder } from './opus-codec.js';
import {
  isHttpMediaUrl,
  takeHttpPagePrefetch,
  type PrefetchedPage,
} from './prefetch.js';
import { SabrMediaSource } from './sabr.js';
import {
  HttpRangeStream,
  LocalFileStream,
  type MediaStream,
} from './stream.js';
import { SymphoniaSource } from './symphonia-source.js';

/** Adaptive pipeline operating mode. */
export type PipelineMode = 'Passthrough' | 'Dsp';
export const PipelineMode = {
  Passthrough: 'Passthrough' as PipelineMode,
  Dsp: 'Dsp' as PipelineMode,
};

const NO_SEEK = -1;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Shared telemetry + control flags for a running media pipeline. */
export class PipelineTelemetry {
  private currentMode: PipelineMode = PipelineMode.Passthrough;
  private position = 0;
  private paused = false;
  private stopped = false;
  private finished = false;
  private pendingSeek: number | null = null;

  mode(): PipelineMode {
    return this.currentMode;
  }

  setMode(mode: PipelineMode): void {
    this.currentMode = mode;
  }

  positionMs(): number {
    return this.position;
  }

  setPositionMs(posMs: number): void {
    this.position = posMs;
  }

  isPaused(): boolean {
    return this.paused;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    this.stopped = true;
  }

  isFinished(): boolean {
    return this.finished;
  }

  markFinished(): void {
    this.finished = true;
  }

  seekToMs(targetMs: number): void {
    this.pendingSeek = Math.max(0, Math.trunc(targetMs));
  }

  takePendingSeek(): number | null {
    const v = this.pendingSeek;
    this.pendingSeek = null;
    return v;
  }
}

/** Sink receiving encoded frames from the pipeline (stand-in for `rtrb::Producer<OpusFrame>`). */
export interface OpusFrameSink {
  /** Attempts to enqueue a frame; returns `false` when full (backpressure). */
  tryPush(frame: OpusFrame): boolean;
  /** Optional abandonment signal (consumer dropped). */
  isAbandoned?(): boolean;
}

/** Structural adapter for Rustlink-style ring producers (`slots()` + throwing `push()`). */
export function producerSink(producer: {
  slots(): number;
  push(item: OpusFrame): void;
}): OpusFrameSink {
  return {
    tryPush(frame: OpusFrame): boolean {
      if (producer.slots() <= 0) return false;
      producer.push(frame);
      return true;
    },
  };
}

/** Filter source accepted by the pipeline: a getter function, a watch-like, or a static state. */
export type FilterWatch = (() => FilterState) | { borrow(): FilterState } | FilterState;

function readFilters(watch: FilterWatch): FilterState {
  if (typeof watch === 'function') return watch();
  if (typeof watch === 'object' && watch !== null && 'borrow' in watch && typeof watch.borrow === 'function') {
    return watch.borrow();
  }
  return watch as FilterState;
}

/** Opened audio source feeding the adaptive pipeline. */
export type OpenedMediaSource =
  | { kind: 'NativeOpus'; demuxer: OpusDemuxerLike }
  | { kind: 'Symphonia'; symphonia: SymphoniaSource };

function annotateClient(client: string | null | undefined, err: unknown): unknown {
  if (!client) return err;
  const e = asEngineError(err);
  if (e.kind === 'Http' || e.kind === 'Source') {
    return new EngineError(e.kind, `YouTube client ${client}: ${e.message}`);
  }
  return e;
}

function looksLikeOpusContainer(hint: string | null, url: string): boolean {
  if (hint) {
    const l = hint.toLowerCase();
    if (l.includes('ogg') || l.includes('opus') || l.includes('webm') || l.includes('matroska')) {
      return true;
    }
  }
  const lowerUrl = url.toLowerCase();
  return (
    lowerUrl.endsWith('.opus') ||
    lowerUrl.endsWith('.ogg') ||
    lowerUrl.endsWith('.webm') ||
    lowerUrl.includes('mime=audio%2fwebm') ||
    lowerUrl.includes('mime=audio/webm')
  );
}

async function openTrackSource(
  track: ResolvedTrack,
  prefetched?: PrefetchedPage | null,
): Promise<OpenedMediaSource> {
  // Resolve the speculative first page once so a native-Opus probe fallback can reuse it too.
  let page: PrefetchedPage | null = prefetched ?? null;
  if (
    prefetched === undefined &&
    track.sabr == null &&
    track.info.source !== 'Local' &&
    !isHlsResolvedTrack(track) &&
    isHttpMediaUrl(track.streamUrl)
  ) {
    const handle = takeHttpPagePrefetch(track.streamUrl, track.headers);
    if (handle !== null) page = await handle.promise;
  }
  const openStream = async (): Promise<MediaStream> => {
    try {
      if (track.sabr) return await SabrMediaSource.open(track.sabr, track.headers);
      if (track.info.source === 'Local') return await LocalFileStream.open(track.streamUrl);
      if (isHlsResolvedTrack(track)) return await HlsMediaStream.open(track.streamUrl, track.headers);
      return await HttpRangeStream.open(track.streamUrl, track.headers, { prefetched: page });
    } catch (err) {
      throw annotateClient(track.client, err);
    }
  };

  const hint = track.containerHint ?? null;
  if (track.isOpusPassthrough || looksLikeOpusContainer(hint, track.streamUrl)) {
    const stream = await openStream();
    try {
      const demuxer = await OpusDemuxerFactory.open(stream, hint);
      return { kind: 'NativeOpus', demuxer };
    } catch {
      try {
        await stream.close();
      } catch {
        // ignore close failure on the discarded probe stream
      }
      // Native Opus probe fell back to the generic decoder (re-opens the stream, like Rustlink).
    }
  }

  const stream = await openStream();
  try {
    const symphonia = await SymphoniaSource.open(stream, hint);
    return { kind: 'Symphonia', symphonia };
  } catch (err) {
    try {
      await stream.close();
    } catch {
      // ignore close failure on the failed stream
    }
    throw err;
  }
}

async function openStreamSource(
  stream: MediaStream,
  containerHint: string | null | undefined,
  tryNativeOpus: boolean,
): Promise<OpenedMediaSource> {
  if (tryNativeOpus) {
    try {
      const demuxer = await OpusDemuxerFactory.open(stream, containerHint ?? undefined);
      return { kind: 'NativeOpus', demuxer };
    } catch {
      throw EngineError.demux('failed to open stream as native Opus container');
    }
  }
  const symphonia = await SymphoniaSource.open(stream, containerHint ?? null);
  return { kind: 'Symphonia', symphonia };
}

/** Factory namespace mirroring Rustlink's `OpenedMediaSource::open_track` / `open_stream`. */
export const OpenedMediaSource = {
  openTrack: openTrackSource,
  openStream: openStreamSource,
};

// ============================================================================
// Pipeline execution
// ============================================================================

async function pushWithBackpressure(
  sink: OpusFrameSink,
  frame: OpusFrame,
  telemetry: PipelineTelemetry,
): Promise<boolean> {
  for (;;) {
    if (telemetry.isStopped()) return false;
    if (telemetry.isPaused()) {
      await sleep(10);
      continue;
    }
    if (sink.tryPush(frame)) return true;
    if (sink.isAbandoned?.()) return false;
    await sleep(4);
  }
}

async function runNativeOpusPipeline(
  demuxer: OpusDemuxerLike,
  sink: OpusFrameSink,
  filterWatch: FilterWatch,
  telemetry: PipelineTelemetry,
): Promise<void> {
  let decoder: OpusScriptDecoder | null = null;
  let encoder: OpusScriptEncoder | null = null;
  const dsp = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
  let lastFilterState: FilterState | null = null;

  let inDspMode = !isPassthroughEligible(readFilters(filterWatch));
  telemetry.setMode(inDspMode ? PipelineMode.Dsp : PipelineMode.Passthrough);
  if (inDspMode) {
    // Initialize codecs up front so DSP mode never fails on the first frame.
    decoder = OpusScriptDecoder.newDiscord();
    encoder = OpusScriptEncoder.newDiscord();
  }

  try {
    for (;;) {
      if (telemetry.isStopped()) break;

      const targetMs = telemetry.takePendingSeek();
      if (targetMs !== null) {
        try {
          const actualMs = await demuxer.seekMs(targetMs);
          telemetry.setPositionMs(actualMs);
          decoder?.reset();
          encoder?.reset();
          dsp.reset();
        } catch {
          // warn: seek failed, keep playing from current position
        }
      }

      if (telemetry.isPaused()) {
        await sleep(10);
        continue;
      }

      // Check filter state at every 20ms frame boundary for seamless hot-swapping.
      const currentFilters = readFilters(filterWatch);
      const passthroughEligible = isPassthroughEligible(currentFilters);

      if (inDspMode && passthroughEligible) {
        // Hot-swap DSP -> Passthrough cleanly at a frame boundary.
        if (encoder) {
          for (const tailPcm of dsp.flush()) {
            const encoded = encoder.encode(tailPcm);
            if (!(await pushWithBackpressure(sink, encoded, telemetry))) return;
          }
          encoder.reset();
        }
        decoder?.reset();
        dsp.reset();
        inDspMode = false;
        lastFilterState = currentFilters;
        telemetry.setMode(PipelineMode.Passthrough);
      } else if (!inDspMode && !passthroughEligible) {
        // Hot-swap Passthrough -> DSP cleanly at a frame boundary.
        if (!decoder) decoder = OpusScriptDecoder.newDiscord();
        if (!encoder) encoder = OpusScriptEncoder.newDiscord();
        dsp.updateFilters(currentFilters);
        lastFilterState = currentFilters;
        inDspMode = true;
        telemetry.setMode(PipelineMode.Dsp);
      } else if (
        inDspMode &&
        (lastFilterState === null || !filterStatesEqual(lastFilterState, currentFilters))
      ) {
        dsp.updateFilters(currentFilters);
        lastFilterState = currentFilters;
      }

      const frame = await demuxer.nextFrame();
      if (!frame) {
        // EOF: flush any remaining DSP frames when in DSP mode.
        if (inDspMode && encoder) {
          for (const tailPcm of dsp.flush()) {
            const encoded = encoder.encode(tailPcm);
            if (!(await pushWithBackpressure(sink, encoded, telemetry))) return;
          }
        }
        break;
      }

      telemetry.setPositionMs(demuxer.positionMs());

      if (!inDspMode) {
        // Zero-copy Passthrough: raw OpusFrame straight to the sink.
        if (!(await pushWithBackpressure(sink, frame, telemetry))) return;
      } else {
        if (!decoder) throw EngineError.other('opus decoder not initialized');
        if (!encoder) throw EngineError.other('opus encoder not initialized');
        const pcm = decoder.decode(frame.data);
        for (const outPcm of dsp.process(pcm)) {
          const encoded = encoder.encode(outPcm);
          if (!(await pushWithBackpressure(sink, encoded, telemetry))) return;
        }
      }
    }
  } finally {
    decoder?.dispose();
    encoder?.dispose();
    try {
      await demuxer.close();
    } catch {
      // ignore close errors
    }
    telemetry.markFinished();
  }
}

async function runSymphoniaPipeline(
  symphonia: SymphoniaSource,
  sink: OpusFrameSink,
  filterWatch: FilterWatch,
  telemetry: PipelineTelemetry,
): Promise<void> {
  telemetry.setMode(PipelineMode.Dsp);
  const encoder = OpusScriptEncoder.newDiscord();
  const dsp = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
  let lastFilterState: FilterState | null = null;

  try {
    for (;;) {
      if (telemetry.isStopped()) break;

      const targetMs = telemetry.takePendingSeek();
      if (targetMs !== null) {
        try {
          const actualMs = await symphonia.seekMs(targetMs);
          telemetry.setPositionMs(actualMs);
          encoder.reset();
          dsp.reset();
        } catch {
          // warn: seek failed, keep playing
        }
      }

      if (telemetry.isPaused()) {
        await sleep(10);
        continue;
      }

      const currentFilters = readFilters(filterWatch);
      if (lastFilterState === null || !filterStatesEqual(lastFilterState, currentFilters)) {
        dsp.updateFilters(currentFilters);
        lastFilterState = currentFilters;
      }

      const pcm = await symphonia.nextFrame();
      if (!pcm) {
        for (const tailPcm of dsp.flush()) {
          const encoded = encoder.encode(tailPcm);
          if (!(await pushWithBackpressure(sink, encoded, telemetry))) return;
        }
        break;
      }

      telemetry.setPositionMs(symphonia.positionMs());

      for (const outPcm of dsp.process(pcm)) {
        const encoded = encoder.encode(outPcm);
        if (!(await pushWithBackpressure(sink, encoded, telemetry))) return;
      }
    }
  } finally {
    encoder.dispose();
    try {
      await symphonia.close();
    } catch {
      // ignore close errors
    }
    telemetry.markFinished();
  }
}

/**
 * Runs the adaptive Passthrough / DSP loop until EOF, stop, or cancellation.
 * Mirrors `run_pipeline` / `run_pipeline_borrowed` from Rustlink.
 */
export async function runPipeline(
  source: OpenedMediaSource,
  sink: OpusFrameSink,
  filterWatch: FilterWatch,
  telemetry: PipelineTelemetry,
): Promise<void> {
  if (source.kind === 'NativeOpus') {
    await runNativeOpusPipeline(source.demuxer, sink, filterWatch, telemetry);
  } else {
    await runSymphoniaPipeline(source.symphonia, sink, filterWatch, telemetry);
  }
}

/** Alias kept for API parity (`rtrb` borrows are implicit in JS). */
export const runPipelineBorrowed = runPipeline;

// ============================================================================
// Handles & spawn helpers
// ============================================================================

interface TrackedOutcome {
  wait(): Promise<void>;
}

function startTracked(telemetry: PipelineTelemetry, fn: () => Promise<void>): TrackedOutcome {
  let resolveOutcome!: (err: unknown) => void;
  const outcome = new Promise<unknown>((resolve) => {
    resolveOutcome = resolve;
  });
  void (async () => {
    try {
      await fn();
      if (!telemetry.isFinished()) telemetry.markFinished();
      resolveOutcome(null);
    } catch (err) {
      telemetry.markFinished();
      resolveOutcome(err ?? new Error('pipeline failed'));
    }
  })();
  return {
    wait(): Promise<void> {
      return outcome.then((err) => {
        if (err !== null) throw err;
      });
    },
  };
}

/** Handle for controlling and inspecting a spawned media decoding/transcoding pipeline. */
export class MediaPipelineHandle {
  constructor(
    readonly telemetry: PipelineTelemetry,
    private readonly outcome: TrackedOutcome,
  ) {}

  mode(): PipelineMode {
    return this.telemetry.mode();
  }

  positionMs(): number {
    return this.telemetry.positionMs();
  }

  pause(): void {
    this.telemetry.setPaused(true);
  }

  resume(): void {
    this.telemetry.setPaused(false);
  }

  isPaused(): boolean {
    return this.telemetry.isPaused();
  }

  isFinished(): boolean {
    return this.telemetry.isFinished();
  }

  seekToMs(targetMs: number): void {
    this.telemetry.seekToMs(targetMs);
  }

  stop(): void {
    this.telemetry.stop();
  }

  wait(): Promise<void> {
    return this.outcome.wait();
  }
}

/** Return value of `spawnTrackPipelineReusable`. */
export interface ReusablePipelineHandle {
  telemetry: PipelineTelemetry;
  /** Decoded frames still buffered outside the pacer ring (worker bridge), when applicable. */
  pendingFrames?(): number;
  wait(): Promise<void>;
}

/** Spawns the adaptive pipeline for a resolved track, keeping the sink reusable across tracks. */
export function spawnTrackPipelineReusable(
  track: ResolvedTrack,
  sink: OpusFrameSink,
  filterWatch: FilterWatch,
): ReusablePipelineHandle {
  const telemetry = new PipelineTelemetry();
  const outcome = startTracked(telemetry, async () => {
    const source = await OpenedMediaSource.openTrack(track);
    await runPipeline(source, sink, filterWatch, telemetry);
  });
  return {
    telemetry,
    wait: () => outcome.wait(),
  };
}

/** Spawns the adaptive playback pipeline for a resolved track. */
export function spawnTrackPipeline(
  track: ResolvedTrack,
  sink: OpusFrameSink,
  filterWatch: FilterWatch,
): MediaPipelineHandle {
  const reusable = spawnTrackPipelineReusable(track, sink, filterWatch);
  return new MediaPipelineHandle(reusable.telemetry, {
    wait: () => reusable.wait(),
  });
}

/** Spawns the adaptive pipeline from an already-opened `OpenedMediaSource`. */
export function spawnSourcePipeline(
  source: OpenedMediaSource,
  sink: OpusFrameSink,
  filterWatch: FilterWatch,
): MediaPipelineHandle {
  const telemetry = new PipelineTelemetry();
  const outcome = startTracked(telemetry, async () => {
    await runPipeline(source, sink, filterWatch, telemetry);
  });
  return new MediaPipelineHandle(telemetry, outcome);
}

export { NO_SEEK };
