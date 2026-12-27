import { NodeLinkEngine, type NodeLinkEngineOptions } from './lavalink/engine.js';

/** Options accepted by `createNodeLink`. */
export interface CreateNodeLinkOptions extends NodeLinkEngineOptions {
  /** Pre-warm YouTube cipher, PO-Token, visitorData, and OAuth in the background (default false). */
  warmup?: boolean;
  /** Start the 1s player-update/stats/stuck monitor (default false). */
  monitor?: boolean;
  /**
   * Run media I/O, demuxing, DSP and Opus encoding inside a worker thread.
   * Defaults to `false` for the in-process library (lowest first-frame latency);
   * pass `true` to keep heavy decoding off the host event loop.
   */
  pipelineWorker?: boolean;
}

/**
 * Creates an embeddable NodeLink engine without binding any network port.
 *
 * The returned `NodeLinkEngine` exposes `loadTrack`/`loadTracks`, `play`, `setFilters`,
 * `joinVoice`/`leaveVoice`, `on`/`subscribe` in-process events, and full player control.
 */
export function createNodeLink(options: CreateNodeLinkOptions = {}): NodeLinkEngine {
  const { warmup = false, monitor = false, ...engineOptions } = options;
  const engine = new NodeLinkEngine(engineOptions);
  if (warmup) {
    void engine.warmup();
  }
  if (monitor) {
    engine.startMonitor();
  }
  return engine;
}

export { NodeLinkEngine };
