/**
 * Standalone Lavalink v4 compatible server example.
 *
 * Mirrors Rustlink's `examples/standalone_server.rs`: starts the HTTP/WS server backed by
 * `NodeLinkEngine` (with the worker-thread media pipeline enabled by default) and shuts
 * down gracefully on SIGINT/SIGTERM.
 *
 * Run:
 *   npx tsx examples/standalone-server.ts
 *   npx tsx examples/standalone-server.ts --port 2333 --password youshallnotpass
 *
 * Or use the production CLI after `npm run build`: `nodelink-server` / `node dist/esm/cli.js`.
 */
import { startNodeLinkServer, type NodeLinkServerHandle } from '../src/index.js';

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  const prefix = `${flag}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match?.slice(prefix.length);
}

async function main(): Promise<void> {
  const port = Number(argValue('--port') ?? process.env['SERVER_PORT'] ?? '2333');
  const host = argValue('--host') ?? process.env['SERVER_ADDRESS'] ?? '127.0.0.1';
  const password =
    argValue('--password') ?? process.env['LAVALINK_SERVER_PASSWORD'] ?? 'youshallnotpass';

  const server: NodeLinkServerHandle = await startNodeLinkServer({
    host,
    port,
    password,
    warmup: true,
  });

  console.log(`[nodelink] Lavalink v4 server listening on ${server.url}`);
  console.log(`[nodelink] WebSocket endpoint: ${server.wsUrl}`);
  console.log(`[nodelink] Password: ${password || '(disabled)'}`);

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log(`\n[nodelink] ${signal} received, shutting down...`);
    try {
      await server.close();
    } catch (err) {
      console.error('[nodelink] shutdown error:', err);
      process.exitCode = 1;
    }
    process.exit();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
