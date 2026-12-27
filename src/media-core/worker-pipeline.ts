/**
 * Main-thread bridge for the worker-thread adaptive media pipeline.
 *
 * A lazily populated pool of long-lived `pipeline-worker` threads executes playback jobs.
 * Each worker owns HTTP/SABR/file I/O, demuxing, Symphonia decoding, the DSP chain and the
 * Opus encoder off the main event loop, and is reused across tracks so module loading and
 * Opus WASM initialization are paid once. The main thread only forwards encoded 20ms Opus
 * frames to the sink with credit-based backpressure and mirrors pipeline telemetry/control.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { OpusFrame } from '../core-types/audio.js';
import { EngineError, type EngineErrorKind } from '../core-types/error.js';
import {
  cloneFilterState,
  defaultFilterState,
  filterStatesEqual,
  type FilterState,
} from '../core-types/filters.js';
import type { ResolvedTrack } from '../core-types/track.js';
import { moduleDir } from '../_module-dir.js';
import { isHlsResolvedTrack } from './hls-stream.js';
import {
  isHttpMediaUrl,
  takeHttpPagePrefetch,
  type PrefetchedPage,
} from './prefetch.js';
import {
  PipelineTelemetry,
  type FilterWatch,
  type OpusFrameSink,
  type PipelineMode,
  type ReusablePipelineHandle,
} from './pipeline.js';
import type {
  PipelineWorkerInit,
  PipelineWorkerMessage,
  PipelineWorkerRequest,
} from '../workers/pipeline-worker.js';

export type { PipelineWorkerInit, PipelineWorkerMessage, PipelineWorkerRequest };

/** Options for `spawnTrackPipelineWorker`. */
export interface WorkerPipelineOptions {
  /** Maximum number of frames the worker may run ahead of the main-thread sink (default 16). */
  maxInFlight?: number;
  /** Poll interval for filter-state changes in milliseconds (default 8). */
  filterPollMs?: number;
  /** Stable worker name for debugging/benchmarks. */
  name?: string;
  /**
   * Number of idle pipeline workers kept warm in the shared pool (defaults to
   * `clamp(availableParallelism() - 1, 1, 4)`). Concurrent jobs are still allowed to grow
   * beyond this with overflow workers up to a generous hard cap, so one busy track can never
   * starve another player on a 1-vCPU host.
   */
  maxWorkers?: number;
}

/** Absolute ceiling on concurrently allocated pipeline workers (idle + busy). */
const MAX_PIPELINE_WORKERS = 32;

function readFilters(watch: FilterWatch): FilterState {
  if (typeof watch === 'function') return watch();
  if (typeof watch === 'object' && watch !== null && 'borrow' in watch && typeof watch.borrow === 'function') {
    return watch.borrow();
  }
  return watch as FilterState;
}

interface ResolvedWorkerEntry {
  path: string;
  execArgv?: string[];
}

let cachedEntry: ResolvedWorkerEntry | null = null;

/**
 * Resolves the worker entrypoint for both built distributions (`dist/*`) and in-repo source
 * execution (`vitest`, `tsx`), where `moduleDir` points at the project root and the worker
 * is loaded through the local `tsx` loader.
 */
function resolveWorkerEntry(): ResolvedWorkerEntry {
  if (cachedEntry) return cachedEntry;
  const sourceEntry = join(moduleDir, 'src', 'workers', 'pipeline-worker.ts');
  if (existsSync(sourceEntry)) {
    let execArgv: string[] | undefined;
    try {
      const req = createRequire(join(moduleDir, 'noop.js'));
      const tsxEntry = req.resolve('tsx');
      execArgv = ['--import', pathToFileURL(tsxEntry).href];
    } catch {
      execArgv = ['--import', 'tsx'];
    }
    cachedEntry = { path: sourceEntry, execArgv };
    return cachedEntry;
  }
  const candidates = [
    join(moduleDir, 'workers', 'pipeline-worker.js'),
    join(moduleDir, 'dist', 'esm', 'workers', 'pipeline-worker.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedEntry = { path: candidate };
      return cachedEntry;
    }
  }
  throw EngineError.io('pipeline worker entrypoint not found (run npm run build)');
}

/**
 * Main-thread telemetry/control proxy for a running `pipeline-worker`. Exposes the same
 * methods as `PipelineTelemetry` so `ManagedPlayer` can treat both interchangeably.
 */
export class RemotePipelineTelemetry {
  private currentMode: PipelineMode = 'Passthrough';
  private position = 0;
  private paused = false;
  private stopped = false;
  private finished = false;

  constructor(
    private readonly send: (request: PipelineWorkerRequest) => void,
    private readonly onResume: () => void = () => undefined,
  ) {}

  mode(): PipelineMode {
    return this.currentMode;
  }

  /** @internal */
  _setMode(mode: PipelineMode): void {
    this.currentMode = mode;
  }

  positionMs(): number {
    return this.position;
  }

  setPositionMs(posMs: number): void {
    this.position = posMs;
  }

  /** @internal */
  _setPositionMs(posMs: number): void {
    this.position = posMs;
  }

  isPaused(): boolean {
    return this.paused;
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.send({ type: paused ? 'pause' : 'resume', jobId: 0 } as PipelineWorkerRequest);
    if (!paused) this.onResume();
  }

  isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.send({ type: 'stop', jobId: 0 } as PipelineWorkerRequest);
  }

  isFinished(): boolean {
    return this.finished;
  }

  /** @internal */
  _markFinished(): void {
    this.finished = true;
  }

  seekToMs(targetMs: number): void {
    this.send({ type: 'seek', jobId: 0, targetMs: Math.max(0, Math.trunc(targetMs)) } as PipelineWorkerRequest);
  }

  takePendingSeek(): number | null {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Shared pipeline worker pool (long-lived workers, sequential jobs per worker)
// ---------------------------------------------------------------------------

interface PoolWorker {
  worker: Worker;
  busy: boolean;
  dead: boolean;
  onMessage: ((msg: PipelineWorkerMessage) => void) | null;
  onFailure: ((err: Error) => void) | null;
}

class PipelineWorkerPool {
  private readonly idle: PoolWorker[] = [];
  private readonly all = new Set<PoolWorker>();
  private readonly waiters: Array<(pw: PoolWorker) => void> = [];
  private readonly hardMaxWorkers: number;
  private nextJobId = 1;

  constructor(
    private readonly entry: ResolvedWorkerEntry,
    readonly maxWorkers: number,
    private readonly workerName: string,
  ) {
    this.hardMaxWorkers = Math.max(maxWorkers, MAX_PIPELINE_WORKERS);
  }

  allocJobId(): number {
    return this.nextJobId++;
  }

  /** Spawns one idle worker ahead of demand so module/JIT startup is not paid by the first track. */
  warm(): void {
    if (this.all.size > 0) return;
    const pw = this.spawnWorker();
    pw.worker.unref();
    this.idle.push(pw);
  }

  private spawnWorker(): PoolWorker {
    const worker = new Worker(this.entry.path, {
      execArgv: this.entry.execArgv,
      name: this.workerName,
    });
    const pw: PoolWorker = {
      worker,
      busy: false,
      dead: false,
      onMessage: null,
      onFailure: null,
    };
    this.all.add(pw);
    worker.on('message', (msg: PipelineWorkerMessage) => {
      if (!pw.dead) pw.onMessage?.(msg);
    });
    worker.on('error', (err: Error) => this.handleDeath(pw, err));
    worker.on('exit', (code: number) => {
      if (!pw.dead) {
        this.handleDeath(pw, new Error(`pipeline worker exited with code ${code}`));
      }
    });
    return pw;
  }

  private handleDeath(pw: PoolWorker, err: Error): void {
    if (pw.dead) return;
    pw.dead = true;
    this.all.delete(pw);
    const idleIdx = this.idle.indexOf(pw);
    if (idleIdx >= 0) this.idle.splice(idleIdx, 1);
    const failure = pw.onFailure;
    pw.onFailure = null;
    pw.onMessage = null;
    // Satisfy queued jobs first (a replacement worker may be spawned), then report failure.
    this.pumpWaiters();
    failure?.(err);
  }

  private checkout(pw: PoolWorker): PoolWorker {
    pw.busy = true;
    pw.worker.ref();
    return pw;
  }

  private terminateWorker(pw: PoolWorker): void {
    try {
      void pw.worker.terminate().catch(() => undefined);
    } catch {
      // ignore
    }
  }

  private pumpWaiters(): void {
    while (this.waiters.length > 0) {
      let pw = this.idle.pop();
      if (pw === undefined) {
        if (this.all.size >= this.hardMaxWorkers) break;
        pw = this.spawnWorker();
      }
      const resolve = this.waiters.shift()!;
      resolve(this.checkout(pw));
    }
  }

  private trimIdle(): void {
    while (this.idle.length > this.maxWorkers) {
      const pw = this.idle.shift()!;
      if (pw.dead) continue;
      pw.dead = true;
      this.all.delete(pw);
      this.terminateWorker(pw);
    }
  }

  acquire(): Promise<PoolWorker> {
    const idleWorker = this.idle.pop();
    if (idleWorker !== undefined) {
      return Promise.resolve(this.checkout(idleWorker));
    }
    // Grow beyond the warm-retention target when jobs overlap; on a 1-vCPU host the
    // default retention is 1, but a second player must never queue behind a busy track.
    if (this.all.size < this.hardMaxWorkers) {
      return Promise.resolve(this.checkout(this.spawnWorker()));
    }
    return new Promise<PoolWorker>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /** Returns a worker to the pool (`healthy`) or discards/terminates it. */
  release(pw: PoolWorker, healthy: boolean): void {
    pw.onMessage = null;
    pw.onFailure = null;
    if (!healthy || pw.dead) {
      if (!pw.dead) {
        pw.dead = true;
        this.all.delete(pw);
        pw.busy = false;
        this.terminateWorker(pw);
        this.pumpWaiters();
      }
      return;
    }
    pw.busy = false;
    if (this.waiters.length > 0) {
      const resolve = this.waiters.shift()!;
      resolve(this.checkout(pw));
      return;
    }
    pw.worker.unref();
    this.idle.push(pw);
    this.trimIdle();
  }
}

let sharedPool: PipelineWorkerPool | null = null;
let sharedPoolKey = '';

function getPool(entry: ResolvedWorkerEntry, options: WorkerPipelineOptions): PipelineWorkerPool {
  const maxWorkers = Math.max(
    1,
    Math.min(
      16,
      options.maxWorkers ?? Math.max(1, Math.min(4, availableParallelism() - 1)),
    ),
  );
  const key = `${entry.path}|${(entry.execArgv ?? []).join(' ')}|${maxWorkers}`;
  if (sharedPool === null || sharedPoolKey !== key) {
    sharedPool = new PipelineWorkerPool(entry, maxWorkers, options.name ?? 'nodelink-pipeline');
    sharedPoolKey = key;
  }
  return sharedPool;
}

/**
 * Pre-warms one idle pipeline worker so the first track does not pay worker startup and module
 * evaluation latency. Safe to call repeatedly; the idle worker is unref'd and does not keep the
 * process alive.
 */
export function warmPipelineWorkerPool(options: WorkerPipelineOptions = {}): void {
  try {
    const entry = resolveWorkerEntry();
    getPool(entry, options).warm();
  } catch {
    // Worker entrypoints are optional at import time (e.g. types-only / source-only runs).
  }
}

/**
 * Spawns a playback job on the shared pipeline worker pool.
 * The returned handle is API-compatible with `spawnTrackPipelineReusable`.
 */
export function spawnTrackPipelineWorker(
  track: ResolvedTrack,
  sink: OpusFrameSink,
  filterWatch: FilterWatch,
  options: WorkerPipelineOptions = {},
): ReusablePipelineHandle {
  const maxInFlight = Math.max(1, options.maxInFlight ?? 16);
  const filterPollMs = Math.max(1, options.filterPollMs ?? 8);
  const entry = resolveWorkerEntry();
  const pool = getPool(entry, options);
  const jobId = pool.allocJobId();
  // Consume the main-thread speculative first page (if any) now so the worker can receive it in
  // the job message; the worker thread cannot share the main thread's registry.
  const prefetchHandle =
    track.sabr == null &&
    track.info.source !== 'Local' &&
    !isHlsResolvedTrack(track) &&
    isHttpMediaUrl(track.streamUrl)
      ? takeHttpPagePrefetch(track.streamUrl, track.headers)
      : null;

  let initialFilters: FilterState;
  try {
    initialFilters = cloneFilterState(readFilters(filterWatch) ?? defaultFilterState());
  } catch {
    initialFilters = defaultFilterState();
  }
  let latestFilters: FilterState = initialFilters;

  const pending: OpusFrame[] = [];
  let settled = false;
  let workerDone = false;
  let activeWorker: PoolWorker | null = null;
  let resolveOutcome!: (err: unknown) => void;
  const outcome = new Promise<unknown>((resolve) => {
    resolveOutcome = resolve;
  });

  let filterTimer: NodeJS.Timeout | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let forceTimer: NodeJS.Timeout | null = null;
  let lastFilters: FilterState = initialFilters;
  const preStartQueue: PipelineWorkerRequest[] = [];

  const sendToWorker = (request: PipelineWorkerRequest): void => {
    if (settled || activeWorker === null) return;
    try {
      activeWorker.worker.postMessage(request);
    } catch {
      // worker terminated concurrently; failure handler settles the job
    }
  };

  const telemetry = new RemotePipelineTelemetry(
    (rawRequest) => {
      const request = { ...rawRequest, jobId } as PipelineWorkerRequest;
      if (request.type === 'stop') {
        if (activeWorker !== null) {
          sendToWorker(request);
          if (forceTimer === null) {
            forceTimer = setTimeout(() => {
              forceTimer = null;
              if (!settled) finish(null, true);
            }, 300);
            forceTimer.unref?.();
          }
        }
        return;
      }
      if (activeWorker === null) {
        if (!settled) preStartQueue.push(request);
        return;
      }
      sendToWorker(request);
    },
    () => {
      if (!settled && activeWorker !== null) pump();
    },
  );

  const scheduleRetry = (): void => {
    if (retryTimer !== null || settled) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      pump();
    }, 4);
    retryTimer.unref?.();
  };

  function pump(): void {
    while (!settled && !telemetry.isStopped() && !telemetry.isPaused() && pending.length > 0) {
      if (sink.isAbandoned?.()) {
        pending.length = 0;
        telemetry.stop();
        break;
      }
      const frame = pending[0]!;
      if (!sink.tryPush(frame)) {
        scheduleRetry();
        break;
      }
      pending.shift();
      sendToWorker({ type: 'ack', jobId });
    }
    if (telemetry.isStopped() && pending.length > 0) {
      pending.length = 0;
    }
    // `done` can arrive while the last batch of frames is still waiting for pacer-ring
    // space in `pending`. Do not settle until every decoded frame has reached the ring.
    if (!settled && workerDone && pending.length === 0) {
      finish(null, false);
    }
  }

  const stopTimers = (): void => {
    if (filterTimer !== null) {
      clearInterval(filterTimer);
      filterTimer = null;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (forceTimer !== null) {
      clearTimeout(forceTimer);
      forceTimer = null;
    }
  };

  const finish = (err: unknown, discardWorker: boolean): void => {
    if (settled) return;
    settled = true;
    stopTimers();
    pending.length = 0;
    telemetry._markFinished();
    const pw = activeWorker;
    activeWorker = null;
    if (pw !== null) pool.release(pw, !discardWorker);
    resolveOutcome(err);
  };

  const handleMessage = (raw: PipelineWorkerMessage): void => {
    if (settled || raw === null || typeof raw !== 'object' || raw.jobId !== jobId) return;
    if (raw.type === 'frame') {
      telemetry._setMode(raw.mode);
      telemetry._setPositionMs(raw.positionMs);
      const data = raw.data instanceof Uint8Array ? raw.data : new Uint8Array(raw.data);
      pending.push({ data, durationMs: raw.durationMs, isSilence: raw.isSilence });
      pump();
      return;
    }
    if (raw.type === 'done') {
      telemetry._setMode(raw.mode);
      telemetry._setPositionMs(raw.positionMs);
      workerDone = true;
      pump();
      return;
    }
    if (raw.type === 'error') {
      finish(new EngineError(raw.kind as EngineErrorKind, raw.message), false);
    }
  };

  const start = async (): Promise<void> => {
    let pw: PoolWorker;
    let prefetched: PrefetchedPage | null = null;
    try {
      const [acquired, page] = await Promise.all([
        pool.acquire(),
        prefetchHandle !== null ? prefetchHandle.promise : Promise.resolve(null),
      ]);
      pw = acquired;
      prefetched = page;
    } catch (err) {
      finish(err, false);
      return;
    }
    if (settled || telemetry.isStopped()) {
      pool.release(pw, true);
      finish(null, false);
      return;
    }
    activeWorker = pw;
    pw.onMessage = handleMessage;
    pw.onFailure = (err) => finish(err, true);
    const init: PipelineWorkerInit = {
      track,
      filters: latestFilters,
      maxInFlight,
    };
    try {
      pw.worker.postMessage({
        type: 'run',
        jobId,
        ...init,
        prefetched,
      } satisfies PipelineWorkerRequest);
    } catch (err) {
      finish(err, true);
      return;
    }
    for (const queued of preStartQueue.splice(0, preStartQueue.length)) {
      sendToWorker(queued);
    }
  };
  void start();

  // Poll the filter watch so hot-swapping works identically to the inline pipeline.
  filterTimer = setInterval(() => {
    if (settled) return;
    try {
      const next = cloneFilterState(readFilters(filterWatch));
      if (!filterStatesEqual(lastFilters, next)) {
        lastFilters = next;
        latestFilters = next;
        if (activeWorker !== null) {
          sendToWorker({ type: 'filters', jobId, filters: next });
        }
      }
    } catch {
      // filter watch failures are non-fatal
    }
  }, filterPollMs);
  filterTimer.unref?.();

  return {
    telemetry: telemetry as unknown as PipelineTelemetry,
    pendingFrames: () => pending.length,
    wait: () =>
      outcome.then((err) => {
        if (err !== null) throw err;
      }),
  };
}
