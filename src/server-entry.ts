import type { CompositeSourceEngine } from './source-engine/manager.js';
import {
  NodeLinkEngine,
  type NodeLinkConfig,
  type NodeLinkEngineOptions,
  type VoiceDefaults,
} from './lavalink/engine.js';
import {
  startLavalinkV4Server,
  type LavalinkServerConfig,
  type LavalinkServerHandle,
} from './lavalink/http-server.js';
import { toSnowflake, type Snowflake, type SnowflakeInput } from './core-types/id.js';

/** Options accepted by `startNodeLinkServer`. */
export interface NodeLinkServerOptions extends LavalinkServerConfig {
  /** Reuse an existing engine instead of creating a fresh one. */
  engine?: NodeLinkEngine;
  /** Optional source engine for a newly created engine. */
  sourceEngine?: CompositeSourceEngine;
  /** Runtime config for a newly created engine. */
  engineConfig?: Partial<NodeLinkConfig>;
  /** Engine-level options for a newly created engine. */
  engineOptions?: Omit<NodeLinkEngineOptions, 'sourceEngine' | 'config' | 'botUserId'>;
  /** Voice defaults for a newly created engine. */
  voice?: VoiceDefaults;
  /** Pre-warm YouTube cipher, PO-Token, visitorData, and OAuth in the background (default false). */
  warmup?: boolean;
}

/** Running standalone NodeLink server handle. */
export interface NodeLinkServerHandle extends LavalinkServerHandle {
  /** Engine backing this server. */
  readonly engine: NodeLinkEngine;
  /** Whether this server created (and therefore owns/closes) the engine. */
  readonly ownsEngine: boolean;
}

/**
 * Starts the standalone Lavalink v4 compatible server backed by a shared `NodeLinkEngine`.
 * Graceful shutdown is performed via `await handle.close()`.
 */
export async function startNodeLinkServer(
  options: NodeLinkServerOptions = {},
): Promise<NodeLinkServerHandle> {
  const ownsEngine = options.engine === undefined;
  const engine =
    options.engine ??
    new NodeLinkEngine({
      config: options.engineConfig,
      sourceEngine: options.sourceEngine,
      botUserId: options.botUserId ?? null,
      voice: options.voice ?? options.engineOptions?.voice,
      pipelineWorker: options.engineOptions?.pipelineWorker ?? true,
      ...(options.engineOptions ?? {}),
    });

  if (options.botUserId !== undefined && options.botUserId !== null) {
    engine.setBotUserId(toSnowflake(options.botUserId));
  }
  if (options.warmup) {
    void engine.warmup();
  }

  const serverHandle = await startLavalinkV4Server(engine, {
    host: options.host,
    port: options.port,
    bindAddr: options.bindAddr,
    password: options.password,
    botUserId: options.botUserId ?? null,
  });

  let closed = false;
  return {
    engine,
    ownsEngine,
    get server() {
      return serverHandle.server;
    },
    get host() {
      return serverHandle.host;
    },
    get port() {
      return serverHandle.port;
    },
    get url() {
      return serverHandle.url;
    },
    get wsUrl() {
      return serverHandle.wsUrl;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await serverHandle.close();
      if (ownsEngine) {
        await engine.close();
      }
    },
  };
}

export type { Snowflake, SnowflakeInput };
