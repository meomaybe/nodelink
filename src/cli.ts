#!/usr/bin/env node
import { startNodeLinkServer, type NodeLinkServerHandle } from './server-entry.js';

interface CliOptions {
  host?: string;
  port?: number;
  password?: string;
  warmup?: boolean;
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 65535) return undefined;
  return value;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--no-warmup') {
      options.warmup = false;
    } else if (arg === '--warmup') {
      options.warmup = true;
    } else if (arg === '--host' || arg === '--address') {
      const value = argv[++i];
      if (value !== undefined) options.host = value;
    } else if (arg.startsWith('--host=')) {
      options.host = arg.slice('--host='.length);
    } else if (arg.startsWith('--address=')) {
      options.host = arg.slice('--address='.length);
    } else if (arg === '--port') {
      const value = argv[++i];
      const p = parsePort(value);
      if (p !== undefined) options.port = p;
    } else if (arg.startsWith('--port=')) {
      const p = parsePort(arg.slice('--port='.length));
      if (p !== undefined) options.port = p;
    } else if (arg === '--password') {
      const value = argv[++i];
      if (value !== undefined) options.password = value;
    } else if (arg.startsWith('--password=')) {
      options.password = arg.slice('--password='.length);
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
  }
  return options;
}

function printHelp(): void {
  process.stdout.write(
    [
      'nodelink-server — Lavalink v4 compatible Discord audio server',
      '',
      'Usage: nodelink-server [options]',
      '',
      'Options:',
      '  --host <addr>       Bind address (default: SERVER_ADDRESS or 0.0.0.0)',
      '  --port <port>       Bind port (default: SERVER_PORT or 2333)',
      '  --password <pass>   Authorization password (default: LAVALINK_SERVER_PASSWORD or youshallnotpass)',
      '  --no-warmup         Disable background YouTube cipher/PO-Token/visitorData warmup',
      '  --warmup            Force background warmup (default unless NODELINK_WARMUP=0)',
      '  -h, --help          Show this help',
      '',
      'Environment: SERVER_ADDRESS, SERVER_PORT, LAVALINK_SERVER_PASSWORD, NODELINK_WARMUP',
      '',
    ].join('\n'),
  );
}

function log(message: string): void {
  process.stdout.write(`[nodelink] ${message}\n`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;
  const host =
    args.host ??
    (env['SERVER_ADDRESS'] && env['SERVER_ADDRESS'].trim() !== ''
      ? env['SERVER_ADDRESS'].trim()
      : '0.0.0.0');
  const port =
    args.port ??
    parsePort(env['SERVER_PORT']) ??
    2333;
  const password =
    args.password ??
    (env['LAVALINK_SERVER_PASSWORD'] !== undefined
      ? env['LAVALINK_SERVER_PASSWORD']
      : 'youshallnotpass');
  const envWarmup = env['NODELINK_WARMUP']?.trim().toLowerCase();
  const warmup =
    args.warmup ?? !(envWarmup === '0' || envWarmup === 'false' || envWarmup === 'off');

  let handle: NodeLinkServerHandle;
  try {
    handle = await startNodeLinkServer({
      host,
      port,
      password,
      warmup,
    });
  } catch (err) {
    process.stderr.write(
      `[nodelink] failed to start server: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  log(`Rustlink/NodeLink Lavalink v4 server listening on ${handle.url}`);
  log(`WebSocket endpoint: ${handle.wsUrl}`);
  if (warmup) {
    log('Pre-warming YouTube BotGuard PO-Token, visitorData, OAuth, and local cipher...');
    void handle.engine.warmup().then(() => {
      log('Warmup complete');
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${signal}, shutting down gracefully...`);
    try {
      await handle.close();
    } catch (err) {
      process.stderr.write(
        `[nodelink] shutdown error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    log('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

void main();
