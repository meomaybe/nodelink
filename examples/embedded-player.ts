/**
 * Embedded (in-process) NodeLink example — no HTTP/WS server, no port.
 *
 * Mirrors Rustlink's `examples/embedded_player.rs`:
 *   1. create an engine with `createNodeLink()` (optionally `{ warmup: true, monitor: true }`)
 *   2. resolve a query in-process
 *   3. print the first results and their Lavalink v3 encoded track strings
 *   4. create a guild player (attach a voice connection via `joinVoice()` to actually play)
 *
 * Run:
 *   npx tsx examples/embedded-player.ts
 *   npx tsx examples/embedded-player.ts "ytsearch:Lofi Hip Hop"
 *   npx tsx examples/embedded-player.ts "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
 *
 * After `npm run build`, import from the package root (`nodelink`) instead of `../src/index.js`.
 */
import {
  createNodeLink,
  type LoadResult,
  type RustlinkEvent,
} from '../src/index.js';

async function main(): Promise<void> {
  const query = process.argv[2] ?? 'ytsearch:Lofi Hip Hop';

  // `pipelineWorker: false` (default for library mode) keeps first-frame latency minimal.
  // Pass `{ pipelineWorker: true }` to move demux/DSP/Opus work off your bot's event loop.
  const node = createNodeLink({
    monitor: false,
    warmup: false,
  });

  const unsubscribe = node.on((event: RustlinkEvent) => {
    if (event.kind === 'TrackStart') {
      console.log(`[event] TrackStart: ${event.track.title} (${event.track.author})`);
    } else if (event.kind === 'TrackEnd') {
      console.log(`[event] TrackEnd: ${event.reason}`);
    } else if (event.kind === 'TrackException') {
      console.log(`[event] TrackException: ${event.exception.message}`);
    }
  });

  try {
    const result: LoadResult = await node.loadTracks(query, '1');
    if (result.kind === 'Search') {
      console.log(`Found ${result.tracks.length} tracks:`);
      for (const [index, track] of result.tracks.slice(0, 5).entries()) {
        const encoded = node.encodeTrack(track);
        console.log(
          `  ${index + 1}. ${track.title} — ${track.author} [encoded=${encoded.length} chars]`,
        );
      }
    } else if (result.kind === 'Track') {
      const encoded = node.encodeTrack(result.track.info);
      console.log(
        `Track: ${result.track.info.title} — ${result.track.info.author} [encoded=${encoded.length} chars]`,
      );
      console.log(`Stream container hint: ${result.track.containerHint}`);
    } else if (result.kind === 'Playlist') {
      console.log(
        `Playlist "${result.playlist.name}" with ${result.playlist.tracks.length} tracks`,
      );
    } else if (result.kind === 'Empty') {
      console.log('No results.');
    } else {
      console.log(`Load failed: ${result.message}`);
    }

    // A guild player is created lazily. In a real bot you would join voice first:
    //   await node.joinVoice(guildId, { ...voiceStateUpdate, token, endpoint });
    //   await node.play(guildId, firstTrack, { requester: '1' });
    const player = node.getOrCreatePlayer('123456789');
    console.log(`Player ready for guild 123456789 (playing=${player.isPlaying()})`);
  } finally {
    unsubscribe();
    await node.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
