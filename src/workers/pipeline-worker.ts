/**
 * Worker-thread entrypoint for the adaptive media pipeline.
 *
 * A single long-lived worker executes playback jobs sequentially (reusing the loaded
 * modules, WASM/asm.js Opus codec and DSP code across tracks). Each job runs source I/O
 * (HTTP range / SABR / local file), demuxing (Ogg/WebM Opus), container decoding (Symphonia
 * adapter), DSP filters and Opus encoding off the main event loop. Encoded 20ms Opus frames
 * are transferred back to the parent thread with credit-based backpressure.
 */
import { parentPort } from 'node:worker_threads';
import type { OpusFrame } from '../core-types/audio.js';
import { EngineError, errorMessage } from '../core-types/error.js';
import type { FilterState } from '../core-types/filters.js';
import type { ResolvedTrack } from '../core-types/track.js';
import type { PrefetchedPage } from '../media-core/prefetch.js';
import {
  OpenedMediaSource,
  PipelineTelemetry,
  runPipeline,
  type FilterWatch,
  type OpusFrameSink,
} from '../media-core/pipeline.js';

export interface PipelineWorkerRunRequest {
  type: 'run';
  jobId: number;
  track: ResolvedTrack;
  filters: FilterState;
  maxInFlight: number;
  /** Speculative byte-0 page captured on the main thread while waiting for voice/worker startup. */
  prefetched?: PrefetchedPage | null;
}

export type PipelineWorkerRequest =
  | PipelineWorkerRunRequest
  | { type: 'ack'; jobId: number }
  | { type: 'abort'; jobId: number }
  | { type: 'pause'; jobId: number }
  | { type: 'resume'; jobId: number }
  | { type: 'stop'; jobId: number }
  | { type: 'seek'; jobId: number; targetMs: number }
  | { type: 'filters'; jobId: number; filters: FilterState }
  | { type: 'credits'; jobId: number; maxInFlight: number };

export interface PipelineWorkerFrameMessage {
  type: 'frame';
  jobId: number;
  data: Uint8Array;
  durationMs: number;
  isSilence: boolean;
  positionMs: number;
  mode: 'Passthrough' | 'Dsp';
}

export type PipelineWorkerMessage =
  | PipelineWorkerFrameMessage
  | { type: 'done'; jobId: number; positionMs: number; mode: 'Passthrough' | 'Dsp' }
  | { type: 'error'; jobId: number; message: string; kind: string };

/** Payload used by the main thread when creating a job request. */
export interface PipelineWorkerInit {
  track: ResolvedTrack;
  filters: FilterState;
  maxInFlight: number;
}

interface ActiveJob {
  jobId: number;
  filters: FilterState;
  inFlight: number;
  maxInFlight: number;
  aborted: boolean;
  telemetry: PipelineTelemetry;
}

const port = parentPort;
if (!port) {
  throw new Error('pipeline-worker must be started as a worker thread');
}

let current: ActiveJob | null = null;

function post(message: PipelineWorkerMessage, transfer?: readonly ArrayBuffer[]): void {
  if (transfer && transfer.length > 0) port!.postMessage(message, transfer as ArrayBuffer[]);
  else port!.postMessage(message);
}

function startJob(req: PipelineWorkerRunRequest): void {
  if (current !== null) {
    post({
      type: 'error',
      jobId: req.jobId,
      kind: 'InvalidState',
      message: 'pipeline worker is already busy',
    });
    return;
  }
  if (!req.track || typeof req.track !== 'object') {
    post({ type: 'error', jobId: req.jobId, kind: 'InvalidState', message: 'invalid pipeline job' });
    return;
  }

  const job: ActiveJob = {
    jobId: req.jobId,
    filters: req.filters,
    inFlight: 0,
    maxInFlight: Math.max(1, req.maxInFlight | 0),
    aborted: false,
    telemetry: new PipelineTelemetry(),
  };
  current = job;

  const sink: OpusFrameSink = {
    tryPush(frame: OpusFrame): boolean {
      if (job.aborted || job.telemetry.isStopped()) return false;
      if (job.inFlight >= job.maxInFlight) return false;
      job.inFlight += 1;
      // Frames are tiny (~100-400 bytes). Copy so the transferred buffer never aliases decoder state.
      const copy = frame.data.slice();
      post(
        {
          type: 'frame',
          jobId: job.jobId,
          data: copy,
          durationMs: frame.durationMs,
          isSilence: frame.isSilence,
          positionMs: job.telemetry.positionMs(),
          mode: job.telemetry.mode(),
        },
        [copy.buffer],
      );
      return true;
    },
    isAbandoned(): boolean {
      return job.aborted;
    },
  };

  const filterWatch: FilterWatch = () => job.filters;

  void (async () => {
    try {
      const source = await OpenedMediaSource.openTrack(req.track, req.prefetched ?? null);
      if (!job.telemetry.isStopped()) {
        await runPipeline(source, sink, filterWatch, job.telemetry);
      }
      post({
        type: 'done',
        jobId: job.jobId,
        positionMs: job.telemetry.positionMs(),
        mode: job.telemetry.mode(),
      });
    } catch (err) {
      post({
        type: 'error',
        jobId: job.jobId,
        message: errorMessage(err),
        kind: err instanceof EngineError ? err.kind : 'Other',
      });
    } finally {
      if (current === job) current = null;
    }
  })();
}

port.on('message', (raw: unknown) => {
  if (raw === null || typeof raw !== 'object') return;
  const msg = raw as PipelineWorkerRequest;
  if (msg.type === 'run') {
    startJob(msg);
    return;
  }
  const job = current;
  if (job === null || msg.jobId !== job.jobId) return;
  switch (msg.type) {
    case 'ack':
      if (job.inFlight > 0) job.inFlight -= 1;
      break;
    case 'abort':
      job.aborted = true;
      job.telemetry.stop();
      break;
    case 'pause':
      job.telemetry.setPaused(true);
      break;
    case 'resume':
      job.telemetry.setPaused(false);
      break;
    case 'stop':
      job.telemetry.stop();
      break;
    case 'seek':
      if (typeof msg.targetMs === 'number' && Number.isFinite(msg.targetMs)) {
        job.telemetry.seekToMs(msg.targetMs);
      }
      break;
    case 'filters':
      if (msg.filters !== null && typeof msg.filters === 'object') {
        job.filters = msg.filters;
      }
      break;
    case 'credits':
      if (typeof msg.maxInFlight === 'number') {
        job.maxInFlight = Math.max(1, msg.maxInFlight | 0);
      }
      break;
  }
});
