# NodeLink

**Node.js / TypeScript port của [Rustlink](https://github.com/meomaybe/rustlink)** — engine audio Discord tương thích **Lavalink v4**, chạy được ở **hai chế độ**:

1. **Library in-process**: `createNodeLink()` / `NodeLinkEngine` — không mở cổng HTTP/WS, không REST/WS loopback, event phát trực tiếp trong tiến trình.
2. **Standalone server**: `startNodeLinkServer()` hoặc CLI `nodelink-server` — HTTP + WebSocket Lavalink v4, dùng chung `NodeLinkEngine`.

Mục tiêu thiết kế: giữ nguyên contract wire/event/REST/WS của Lavalink v4 và Rustlink, đồng thời tận dụng các adapter native/WASM/worker của Node để đạt **TTFA p95 < 1 giây** (benchmark nội bộ đạt vài ms tới vài chục ms với nguồn local).

> Trạng thái: `v0.1.0` — toàn bộ module đã port, 130 test JS pass, build ESM + CJS + types, đã chạy live check với mạng thật (`npm run live:check`). Bot Discord mẫu (`examples/discord-bot.ts`) cũng đã được test live với Discord Gateway/voice/DAVE thật. Một số điểm không thể port 1:1 sang JS thuần được ghi rõ ở mục [Adapter & điểm không port 1:1](#adapter--điểm-không-port-11) và [Giới hạn đã biết](#giới-hạn-đã-biết).

---

## Tính năng

- **Đa nguồn**: YouTube (`youtube.com`, `youtu.be`, `music.youtube.com`, playlist, `ytsearch:`, `ytmsearch:`), Spotify metadata mirror, SoundCloud (`soundcloud.com`, `scsearch:`), HLS `.m3u8`, HTTP trực tiếp, file local (`file://` / đường dẫn), và các định dạng file qua adapter `audio-decode`.
  - SoundCloud: giữ thứ tự ưu tiên transcoding như Rustlink, đồng thời tự fallback sang transcoding kế tiếp khi endpoint trả lỗi (live: `audio/mpegurl abr_sq` 404 → `aac_160k` HLS).
  - HLS: `HlsMediaStream` chọn audio rendition từ master playlist, ghép `EXT-X-MAP` + segment (kể cả byte-range), stream segment trực tiếp từ network (không buffer cả segment) và refresh playlist live cơ bản; segment fMP4/AAC phát được, segment muxed MPEG-TS fail-fast kèm `TrackException`.
- **Lavalink v4**:
  - Track codec base64 v1/v2/v3 (encode/decode, kèm position).
  - Event JSON: `TrackStartEvent`, `TrackEndEvent`, `TrackExceptionEvent`, `TrackStuckEvent`, `WebSocketClosedEvent`, `PlayerUpdate`, `Stats`.
  - HTTP: `/version`, `/v4/info`, `/v4/stats`, `/v4/loadtracks`, `/v4/decodetrack`, `/v4/decodetracks`, `/v4/sessions/{id}`, `/v4/sessions/{id}/players`, `/v4/sessions/{id}/players/{guildId}` (GET/PATCH/DELETE).
  - WebSocket `/v4/websocket` (và `/`): `ready`, event broadcast, `Ping`/`Pong`, `User-Id`.
  - Auth `Authorization` (password rỗng = tắt auth), header `Lavalink-Api-Version: 4`.
- **Pipeline media thích ứng**:
  - Ogg Opus & WebM Opus **passthrough** (không decode/re-encode) khi filter rỗng.
  - Hot-swap sang **Decode → DSP → Opus encode** tại ranh giới frame 20ms khi bật filter, và ngược lại.
  - Demux Ogg/WebM, tìm kiếm granule/Cues/SeekHead, WebM EBML lacing.
  - Streaming decode MP3 / ADTS AAC / fMP4 M4A qua `audio-decode` chunked decoder (không cần tải hết file); WAV built-in; Ogg/WebM Opus demux + decode.
  - `SABR/UMP` + protobuf (`SabrMediaSource`).
  - HTTP range stream với page cache LRU 256KiB × 32, ring 512KiB cho server không hỗ trợ range, retry 403 `[5s, 4s]`.
- **DSP**: EQ 15 band (Q 2.1), timescale (speed/pitch/rate), karaoke, tremolo, vibrato, rotation/8D, low-pass, distortion, channel mix, volume.
- **Voice**: Discord Voice Gateway v8, UDP IP discovery, AEAD `aead_xchacha20_poly1305_rtpsize` / `aead_aes256_gcm_rtpsize`, DAVE E2EE qua `@snazzah/davey` (fallback `NoopDaveSession`), pacer 20ms ring 256 + 5 frame silence khi underrun/pause/flush.
- **Hiệu năng**:
  - Worker-thread pool cho toàn bộ pipeline media (HTTP/SABR/file I/O, demux, decode, DSP, Opus encode) — bật mặc định ở server mode, tùy chọn ở library mode.
  - **Speculative prebuffer byte 0**: `playResolved()` khởi động `GET Range: bytes=0-262143` ngay khi bắt đầu chờ voice (và song song lúc giành worker); `HttpRangeStream.open` (inline) hoặc `prefetched` trong job message (worker) dùng page 0 đã có, fallback im lặng sang request thường nếu lỗi.
  - LRU cache TTL + stale-while-revalidate + singleflight cho search/load/resolve; cache TTL + disk cho cipher; cache TTL + giới hạn 256 cho PO Token.
  - HTTP keep-alive pool (undici Agent dùng chung), timeout, SSRF guard, redirect tối đa 10.
  - Histogram metrics: `resolve_ms`, `url_extract_ms`, `demux_first_frame_ms`, `voice_ready_ms`, `ttfa_ms` (p50/p95/p99).

---

## Cài đặt & build

Yêu cầu: **Node.js >= 20** (đã kiểm thử trên Node v26.13.1), npm.

```bash
npm install
npm run build        # dist/esm + dist/cjs + dist/types + dist/types-cjs
npm test             # vitest: 130 tests (offline, deterministic)
npm run bench:ttfa   # build + benchmark TTFA local
npm run live:check   # build + live check với mạng thật (YouTube/Spotify/SoundCloud/HLS/HTTP + Lavalink server)
npm run bot          # bot Discord mẫu (cần DISCORD_TOKEN trong .env; xem mục Bot Discord mẫu)
```

Optional dependencies:
- `@snazzah/davey` (native N-API, DAVE E2EE). Nếu không cài được, NodeLink tự fallback sang `NoopDaveSession`.
- `audio-decode` (WASM decoder cho mp3/aac/flac/vorbis/... ngoài WAV built-in và Ogg/WebM Opus).

---

## Chế độ 1 — Standalone server

### CLI

```bash
npm run build
node dist/esm/cli.js --host 0.0.0.0 --port 2333 --password youshallnotpass
# hoặc sau khi npm link / cài global:
nodelink-server --port 2333
```

Cờ CLI:

| Cờ | Mặc định | Ghi chú |
|---|---|---|
| `--host`, `--address` | `SERVER_ADDRESS` hoặc `0.0.0.0` | Địa chỉ bind |
| `--port` | `SERVER_PORT` hoặc `2333` | Cổng TCP (0 = ephemeral) |
| `--password` | `LAVALINK_SERVER_PASSWORD` hoặc `youshallnotpass` | Chuỗi rỗng = tắt auth |
| `--warmup` / `--no-warmup` | bật (trừ khi `NODELINK_WARMUP=0/false/off`) | Warmup cipher/PO-Token/visitorData/OAuth |
| `-h`, `--help` | — | In trợ giúp |

`SIGINT`/`SIGTERM` thực hiện graceful shutdown (đóng WS, HTTP, player, pacer, voice, worker).

### API

```ts
import { startNodeLinkServer } from 'nodelink'; // hoặc '../src/index.js' khi chạy source

const server = await startNodeLinkServer({
  host: '127.0.0.1',
  port: 2333,
  password: 'youshallnotpass',
  warmup: true,
  // Có thể truyền engine riêng:
  // engine: existingEngine,
  // hoặc engineOptions: { pipelineWorker: false }
});

console.log(server.url, server.wsUrl); // http://127.0.0.1:2333  ws://127.0.0.1:2333/v4/websocket
await server.close();
```

- `startLavalinkV4Server(engine, config)` (alias `runLavalinkV4Server`) là lớp transport HTTP/WS dùng engine có sẵn.
- `startNodeLinkServer(options)` tạo engine (trừ khi truyền `engine`), trả về `{ engine, ownsEngine, server, host, port, url, wsUrl, close() }`.
- Server tự bật `pipelineWorker: true` cho engine do nó tạo; truyền `engineOptions.pipelineWorker = false` để tắt.
- `resolveServerConfig` hỗ trợ `host`, `port`, `bindAddr` dạng `host:port`, `password`, `botUserId`.

Ví dụ client Lavalink v4 chuẩn:

```ts
// Ví dụ với shoukaku / lavalink-client / kazagumo: đặt host, port, password như trên.
// WebSocket URL: ws://127.0.0.1:2333/v4/websocket
const res = await fetch('http://127.0.0.1:2333/v4/loadtracks?identifier=ytsearch:lofi', {
  headers: { Authorization: 'youshallnotpass' },
});
const result = await res.json();
```

---

## Chế độ 2 — Embedded library

```ts
import { createNodeLink, LoadResult } from 'nodelink';

const node = createNodeLink({
  // warmup: true,
  // monitor: true,          // bật monitor 1s (player update / stuck / stats)
  // pipelineWorker: false,  // mặc định library: inline, TTFA thấp nhất
});

node.on((event) => {
  if (event.kind === 'TrackEnd') console.log('end:', event.reason);
});
// hoặc: const sub = node.subscribe(512); const ev = await sub.next();

// 1) Resolve
const loaded = await node.loadTracks('ytsearch:Lofi Hip Hop', '1');
if (loaded.kind === 'Search') {
  console.log(loaded.tracks.slice(0, 5).map((t) => `${t.title} — ${t.author}`));
}

// 2) Voice (khi có voice state/server update từ Discord gateway của bot)
const player = node.getOrCreatePlayer(guildId);
player.handleVoiceStateUpdate({ guild_id: guildId, channel_id: '...', user_id: userId, session_id: '...' });
player.handleVoiceServerUpdate({ guild_id: guildId, token: '...', endpoint: '...' });
// hoặc helper:
await node.joinVoice(guildId, voiceState, voiceServer);

// 3) Play (encoded string / ResolvedTrack / TrackInfo / query)
await node.play(guildId, loaded.tracks[0], { requester: '1' });

// 4) Điều khiển
node.setFilters(guildId, { equalizer: [{ band: 0, gain: 0.25 }] });
node.setVolume(guildId, 80);
node.setPaused(guildId, true);
node.seek(guildId, 30_000);
console.log(node.getPlayerSnapshot(guildId));
console.log(node.metrics.formatHistogramLine('ttfa_ms'));

await node.close(); // dừng monitor, player, voice, worker
```

`createNodeLink(options)` nhận `CreateNodeLinkOptions` (`warmup`, `monitor`, `pipelineWorker`, `config`, `sourceEngine`, `botUserId`, `voice`). Không bind bất kỳ cổng mạng nào.

### Engine / source API chính

- `engine.loadTracks(query, requester)` / `engine.loadTrack(...)`
- `engine.encodeTrack(info)` / `engine.decodeTrack(encoded)`
- `engine.getOrCreatePlayer(guildId)`, `engine.getPlayer(guildId)`, `engine.destroyPlayer(guildId)`
- `engine.play(guildId, track, { requester?, positionMs?, noReplace? })`
- `engine.joinVoice(guildId, voiceState, voiceServer?)` / `engine.leaveVoice(guildId)`
- `engine.setFilters(guildId, patch)`, `setVolume`, `setPaused`, `seek`, `getPlayerSnapshot`
- `engine.startMonitor()` / `stopMonitor()` / `spawnMonitor()`
- `engine.warmup()`, `engine.metrics`, `engine.metricsSnapshot()`, `engine.sources`
- `engine.on(listener)`, `engine.subscribe(capacity?)`, `engine.close()` (alias `shutdown()`)

`ManagedPlayer` (trong `src/lavalink/engine.ts`) có `playResolved`, `play` (qua engine), `stop`, `destroy`, `setPaused`, `setVolume`, `setFilters`, `seekMs`, `checkStuckAndEmit`, `pipelineMode`, `pipelineTelemetry`, `stats`, `voiceTelemetry`, `toLavalinkV4Json`.

### Bot Discord mẫu (`examples/discord-bot.ts`)

Ví dụ bot Discord hoàn chỉnh, không cần `discord.js`: Gateway v10 + REST v10 viết trực tiếp bằng `ws`/`fetch`, phần voice/UDP/DAVE/Opus/nhạc giao cho `createNodeLink({ pipelineWorker: true, monitor: true })`.

```bash
cp .env.example .env      # điền DISCORD_TOKEN=... (file .env đã nằm trong .gitignore)
npm run bot               # hoặc: node --import tsx examples/discord-bot.ts
```

- Bật **Message Content Intent** trong Developer Portal → Bot và mời bot với quyền View Channels, Send Messages, Connect, Speak (bot chỉ đọc lệnh trong guild).
- Lệnh tiền tố `?`: `?help`, `?join`, `?play <từ khoá|URL>`, `?pause`, `?resume`, `?skip`, `?stop`, `?queue`, `?nowplaying` (`?np`), `?leave` (`?disconnect`), `?volume <0-100>`, `?seek <giây>`, `?ping`, `?stats`, `?ytlogin`, `?ytlogout`.
- Hàng đợi lưu trong bộ nhớ theo guild (tối đa 100 bài); `?play` nhận Track/Playlist hoặc tự chọn kết quả đầu tiên của Search. Khi pipeline đẩy xong bài, bot chờ pacer phát hết phần đã đệm trong ring (tối đa 5.12s) rồi mới sang bài kế tiếp để không cắt đuôi bài trước.
- Token Discord lấy từ `.env`/`DISCORD_TOKEN` hoặc `--token` (không hardcode). Có thể đặt `BOT_TEST_VOICE_CHANNEL=<voiceChannelId>` (hoặc `--test-voice <id>`) để tự test bằng tin nhắn do chính bot gửi khi chưa có voice state của người dùng; tuỳ chọn này chỉ áp dụng cho tin nhắn của chính bot, không ảnh hưởng người dùng thật.
- **YouTube TV (TVHTML5) OAuth2 + token**: `?ytlogin` bắt đầu Google TV Limited-Input Device OAuth2 flow, trả link `https://www.google.com/device` + mã người dùng, poll tới khi bạn xác nhận; thành công thì bot lưu `YOUTUBE_OAUTH_REFRESH_TOKEN` vào `.env` (đã gitignore) và client `TVHTML5` gửi kèm Bearer token khi resolve YouTube (vẫn là client dự phòng cuối như Rustlink). Có thể điền sẵn `YOUTUBE_OAUTH_REFRESH_TOKEN` trong `.env`; `?ytlogout` xoá token khỏi bộ nhớ + `.env`; `?stats` hiển thị trạng thái đăng nhập YouTube TV OAuth. Lưu ý: cần tự xác nhận bằng tài khoản Google của bạn, không có cách nào lấy token nếu chưa xác nhận.
- **Thứ tự client YouTube (fix 403 sau 1 MiB)**: `DEFAULT_PLAYER_CLIENTS` đặt `CLIENT_VISIONOS` (`VISIONOS 1.02`, visionOS — giống default `visionos` hiện tại của yt-dlp) lên đầu, rồi mới tới `IOS`, `ANDROID_VR`, `WEB_REMIX`, `WEB_EMBEDDED`, `WEB`, `TVHTML5`. Lý do: YouTube hiện chặn URL `googlevideo.com` của các client cũ sau **1 MiB đầu** bằng HTTP 403 nếu không có GVS PO token hợp lệ (IOS, TVHTML5 kể cả khi có Bearer, WEB_REMIX kể cả khi gắn `pot` mint local đều bị); URL audio của VISIONOS trả đủ mọi byte range. `CLIENT_VISIONOS` cần `visitorData` (bật `useWebVisitorData`), không cần PO token/OAuth; client lạ và chuỗi fallback vẫn giữ nguyên.
- Giới hạn: bot mẫu đơn giản, 1 tiến trình, không lưu hàng đợi qua restart, không slash command; đường voice thật đã test headless (xem mục Live check), chưa có người thứ hai xác nhận chất lượng nghe.

---

## Kiến trúc

```
src/
  core-types/       # contract dữ liệu thuần, không I/O
  metrics.ts        # Histogram + MetricsRegistry (p50/p95/p99, formatHistogramLine)
  cache.ts          # LruTtlCache(TTL + stale-while-revalidate + singleflight)
  http/client.ts    # HttpClient: undici keep-alive pool, timeout, redirect guard, stream
  source-engine/    # util, direct, spotify, hls, soundcloud, pot, cipher, youtube, manager
  media-core/       # stream, prefetch, demuxer, opus-codec, sabr, symphonia-source, pipeline, worker-pipeline
  dsp-filters/      # biquad, eq, timescale, effects, chain
  audio-pacer/      # crypto (XChaCha20-Poly1305 / AES-256-GCM), ring, pacer
  voice-link/       # types, discovery, dave (Noop + Davey adapter), gateway, connection
  workers/          # pipeline-worker.ts (worker_threads)
  lavalink/         # codec, events, engine, http-server
  library.ts        # createNodeLink
  server-entry.ts   # startNodeLinkServer
  cli.ts            # nodelink-server
  index.ts          # public API
```

### Worker-thread media pipeline

- `src/media-core/prefetch.ts`: prebuffer byte 0 (page 256KiB) đăng ký theo `(url, headers)`, giới hạn 16 entry / TTL 30s / timeout 5s, tự huỷ khi bị ghi đè hoặc `clearPagePrefetchCache()`. Page được truyền vào `HttpRangeStream.open(url, headers, { prefetched })`; worker nhận page qua trường `prefetched` của job `run`.
- `src/media-core/hls-stream.ts`: `HlsMediaStream` (implements `MediaStream`, `isSeekable = false`) cho HLS VOD/live cơ bản; segment được stream tăng dần qua `HttpClient.openStream` (không chờ tải hết segment), prefetch segment kế tiếp; `isHlsResolvedTrack()` dùng để bỏ qua prefetch byte-range và route sang HLS stream.
- `src/workers/pipeline-worker.ts`: worker nhận job `{ track, filters, maxInFlight, prefetched? }`, tự mở nguồn (file/HTTP range/SABR/HLS — dùng page 0 được truyền sẵn nếu có), demux, decode (Symphonia adapter / WAV / audio-decode streaming), DSP và Opus encode; trả frame Opus 20ms qua `postMessage` kèm credit-based backpressure (`ack`).
- `src/media-core/worker-pipeline.ts`: pool worker dài hạn (mặc định `clamp(availableParallelism()-1, 1, 4)`, tối đa 16), tái sử dụng giữa các track; worker rảnh được `unref()`; pre-warm bằng `warmPipelineWorkerPool()`. `spawnTrackPipelineWorker(track, sink, filterWatch, options)` tương thích API với `spawnTrackPipelineReusable`.
- Hỗ trợ hot-swap filter (poll `filterWatch` trong main thread → gửi message), pause/resume, seek, stop, telemetry mode/position.
- Chọn backend: `NodeLinkEngine({ pipelineWorker: true })`; `startNodeLinkServer` mặc định bật; `createNodeLink` mặc định tắt.

---

## Adapter & điểm không port 1:1

| # | Rust | Vì sao không 1:1 trong JS thuần | Adapter NodeLink |
|---|---|---|---|
| 1 | `voice-link/dave.rs` (OpenMLS + AES-128-GCM) | MLS state machine/key schedule/commit/welcome không nên viết lại bằng JS thuần | Giữ nguyên `DaveSession` interface, `NoopDaveSession` fallback, `DaveyDaveSession` gọi `@snazzah/davey` (native N-API), map opcode 21–31; encryptor passthrough khi `!canEncrypt`. Không có addon → warn + fallback Noop. |
| 2 | `audio-pacer/crypto.rs` (`chacha20poly1305`, `aes-gcm`) | Node `crypto` không có XChaCha20-Poly1305 dựng sẵn | `HChaCha20` viết bằng TS (sinh subkey), còn lại dùng `crypto.createCipheriv('chacha20-poly1305')` / `'aes-256-gcm'` (OpenSSL native). Nonce 24B (XChaCha) / 12B (AES), AAD = RTP header, layout `header|ciphertext|tag16|counter4`. |
| 3 | `media-core/opus_codec.rs` (`opus` crate C) | Không có libopus native mặc định | `opusscript` (WASM/asm.js) qua `OpusScriptDecoder`/`OpusScriptEncoder`; giữ interface `OpusCodec`, TOC duration, PLC, encoder 128kbps 48k stereo. |
| 4 | `media-core/symphonia_source.rs` (Symphonia) | Symphonia là decoder Rust đa định dạng, không có tương đương JS built-in đầy đủ | WAV PCM parser built-in; Ogg/WebM Opus demux + decode; codec khác dùng optional `audio-decode` (chunked streaming cho MP3/ADTS AAC/fMP4 M4A, whole-file fallback cho định dạng khác); giữ stereo fold-down, Catmull-Rom resample 48k, frame 20ms, seek (stream mode không seek được). |
| 5 | `media-core/sabr.rs` | — (port được) | Port 1:1 UMP varint/parts, protobuf reader, FormatId, SABR state/request/part 20..59, redirect, protection status 3, 48MiB window, patch WebM segment size. |
| 6 | `source-engine/pot.rs` (QuickJS + BotGuard bundle) | QuickJS không có sẵn; bundle là JS thuần | Brotli-giải nén bundle, chạy trong Node `vm` với polyfill, timeout 15s, static token → HTTP provider → local minter, cache TTL 30m max 256, `integrity_token_ttl` (mặc định 11h, max 12h, margin 300s). **Chưa chạy trong worker_threads** (xem Giới hạn). |
| 7 | `source-engine/cipher.rs` (QuickJS + tree-shake base.js) | Tương tự POT | Node `vm` với player stub; port các hàm extract/pattern, tree-shake minimal cipher, disk cache `os.tmpdir()/nodelink-yt-cipher` (đọc cả cache Rust nếu có), remote fallback `cipher.kikkia.dev` (tắt bằng `YOUTUBE_CIPHER_URL=off`). **Chưa chạy trong worker_threads**. |
| 8 | `reqwest` | Không có sẵn trong Node | `undici` `Agent` keep-alive dùng chung (`globalHttpAgent`), `HttpClient` hỗ trợ timeout, redirect có SSRF guard, range/HEAD, stream. |
| 9 | `tokio-tungstenite` | — | `ws` cho voice gateway client và Lavalink WS server. |
| 10 | `tokio::time` + OS thread pacer + `rtrb` | JS event loop không realtime; `dgram.Socket` không transferable sang worker, DAVE encryptor là callback JS | Ring buffer TS mô phỏng SPSC; pacer 20ms `setTimeout` + deadline tuyệt đối + `dgram` UDP trên main thread. API `AudioPacerHandle` giữ nguyên. **Chưa có `PacerWorker`**. |
| 11 | `tokio::spawn` pipeline & CPU work | Event loop đơn luồng | `pipeline-worker.ts` + pool trong `worker_threads` gom demux + Symphonia + DSP + Opus + I/O. Chưa tách thành 6 worker riêng (dsp/opus/demux/pot/cipher/pacer). |
| 12 | `include_bytes!` assets | — | Copy `bg_bundle.min.js.br` vào `assets/`; resolve qua `_module-dir.ts` (ESM `import.meta.url`, CJS `__dirname`). |
| 13 | `std::env::temp_dir()` disk cache | — | `os.tmpdir()/nodelink-yt-cipher`; fallback đọc `rustlink-yt-cipher`. |
| 14 | `tracing` | — | Metrics histogram + logger line; `/v4/stats` giữ contract. |
| 15 | HLS playback (`.m3u8` segments) | HTTP stream của Rustlink chỉ tải một URL; playlist HLS cần chọn rendition + ghép segment | `HlsMediaStream` (`media-core/hls-stream.ts`): parse master/media playlist, chọn audio rendition, ghép `EXT-X-MAP` + segment (byte-range), stream segment tăng dần (không buffer cả segment), prefetch segment kế tiếp, refresh playlist live cơ bản; không seek. Segment fMP4/AAC/MP3/WAV phát qua pipeline; segment muxed MPEG-TS bị từ chối rõ ràng. |

---

## Giới hạn đã biết

1. **Pacer chưa nằm trong worker_threads.** `AudioPacerHandle` chạy timer + `dgram` trên main thread. Lý do kỹ thuật: `dgram.Socket` không truyền được qua `worker_threads` và DAVE encryptor là callback JS sống trong voice gateway; tách pacer đòi hỏi worker tự bind UDP + tự làm IP discovery + sở hữu DAVE session. Trong khi chờ, jitter được giảm bằng deadline tuyệt đối và ring 256 frame (5.12s).
2. **POT/Cipher chạy `vm` inline**, chưa có `pot-worker.ts` / `cipher-worker.ts`. `getPoTokenWithWorker()` hiện là entrypoint tương thích tên gọi, thực thi local trong `vm`; biến môi trường `YOUTUBE_POT_DISABLE_WORKER` / `..._DISABLE_LOCAL` vẫn được tôn trọng để tắt local minter.
3. **Phạm vi speculative prebuffer.** Prefetch byte 0 bắt đầu trong `ManagedPlayer.playResolved()` (trước khi chờ voice `Ready` và trước khi pipeline mở stream), nên `loadTracks()`/`resolveTrack()` đơn thuần (ví dụ REST loadtracks để khám phá) không tự động tải trước. Nếu voice đã `Ready` sẵn, prefetch và pipeline khởi động gần như đồng thời; page 0 vẫn được dùng chung, không phát sinh request thứ hai. Các nguồn Local/SABR/HLS không dùng prefetch byte-range này (HLS có prefetch segment nội bộ trong `HlsMediaStream`).
4. **HLS & streaming decode bị giới hạn seek.** `HlsMediaStream.isSeekable = false` (pipeline bỏ qua seek, tiếp tục phát); `SymphoniaSource` ở stream mode (MP3/ADTS/M4A) ném lỗi `symphonia seek failed: streaming decode mode is not seekable` khi seek — pipeline bắt lỗi và tiếp tục phát. Seek vẫn hoạt động với WAV, Ogg/WebM Opus và file local whole-file.
5. **HLS muxed MPEG-TS không decode được.** `audio-decode` không có demuxer MPEG-TS; các variant HLS chỉ có video+audio muxed (không có `EXT-X-MEDIA` audio rendition) bị fail-fast với `TrackException` thay vì treo. HLS có audio rendition riêng (fMP4/AAC như Apple bipbop, SoundCloud `aac_160k`) phát bình thường.
6. **Không có cargo/Rust toolchain trong môi trường này**, nên các test Rust gốc (`contracts.rs`, `source_tests.rs`) không chạy trực tiếp; bộ test JS port lại contract và các case unit tương ứng (xem `docs/rust-test-index.txt`). Live network check (`npm run live:check`) nằm tách khỏi `npm test` vì phụ thuộc mạng thật. Discord Gateway/voice/DAVE đã được test live qua bot mẫu `examples/discord-bot.ts` (kết quả ở mục Live check); test offline/mock và UDP loopback vẫn giữ nguyên.
7. **Worker pool dùng chung** giữa các engine trong cùng process; đóng một engine không kill worker đang rảnh (đã `unref()`), worker đang chạy sẽ kết thúc theo job. Đây là chủ ý để tái sử dụng module/WASM đã nạp.

---

## Kiểm thử & benchmark

```bash
npm run typecheck
npm test
npm run build
npm run bench:ttfa
npm run live:check   # cần mạng thật; có thể đặt LIVE_CHECK_JSON=<path> để xuất JSON
```

Bộ test hiện có (130 tests, offline):

| File | Tests | Nội dung |
|---|---:|---|
| `tests/core-contracts.test.ts` | 13 | core-types, errors, codec, events, cache LRU/SWR/singleflight, metrics, TrackSource, filter state... |
| `tests/dsp-pacer.test.ts` | 23 | Biquad/EQ/timescale/effects, crypto XChaCha/AES, ring, pacer UDP loopback, silence/underrun/pause/flush |
| `tests/media-core.test.ts` | 25 | HTTP range/non-range, speculative prefetch byte 0 + fallback, Ogg/WebM demux, Opus codec, SABR/UMP, Symphonia/WAV, pipeline hot-swap/backpressure, HLS stream adapter (master/audio rendition, init + byte-range segment, streaming từng phần trước khi hết body, live refresh, WAV-over-HLS qua pipeline, fail-fast MPEG-TS) |
| `tests/source-engine.test.ts` | 19 | mock HTTP cho direct/YouTube/Spotify/SoundCloud/HLS, SSRF guard, cipher/POT helpers, CompositeSourceEngine cache, SoundCloud fallback khi transcoding ưu tiên trả 404 + lỗi khi tất cả fail |
| `tests/voice-link.test.ts` | 13 | types/discovery/DAVE frame/gateway handshake/coordinator |
| `tests/lavalink.test.ts` | 24 | codec v1/v2/v3, events JSON, engine/player lifecycle, fake voice, TTFA, stuck, monitor |
| `tests/server-codec.test.ts` | 7 | REST/WS Lavalink v4, auth, session/player, config, `startNodeLinkServer`, shutdown |
| `tests/worker-pipeline.test.ts` | 6 | worker-thread pipeline end-to-end, lỗi, hot-swap/pause/seek/stop, mặc định server, truyền prefetch page 0 vào worker |

Benchmark `bench/ttfa.bench.ts` dùng HTTP loopback với fixture WAV (decode → DSP → Opus) và Ogg Opus (passthrough), fake voice `Connecting → Ready` mô phỏng 20ms, chạy 25 vòng cho mỗi tổ hợp inline/worker. Kết quả tham khảo trên máy phát triển (Node v26.13.1, Windows):

| Kịch bản | `resolve_ms` p50 | `url_extract_ms` p50 | `demux_first_frame_ms` p50 | `voice_ready_ms` p50 | `ttfa_ms` p50 / p95 / p99 | `play → first frame` p50 / p95 |
|---|---:|---:|---:|---:|---|---|
| inline/wav | 0.03 | 0.08 | 1.46 | 34.19 | 1.46 / 2.02 / 2.92 | 36.12 / 39.48 |
| inline/ogg | 0.03 | 0.10 | 0.31 | 29.67 | 0.32 / 0.52 / 0.54 | 30.55 / 31.84 |
| worker/wav | 0.03 | 0.09 | 1.62 | 29.09 | 1.62 / 2.44 / 2.63 | 31.62 / 33.72 |
| worker/ogg | 0.03 | 0.11 | 0.66 | 30.48 | 0.66 / 0.79 / 1.18 | 31.81 / 32.40 |

(Giá trị mili-giây, đo trên Windows Node v26.13.1, 25 vòng/kịch bản; sẽ thay đổi theo máy. Benchmark tự assert `ttfa_ms` p95 và `play→first frame` p95 < 1000ms và in histogram p50/p95/p99 của cả 5 metric. Chạy lại `npm run bench:ttfa` để lấy số thực tế.)

> Lưu ý: các số `resolve_ms`/`url_extract_ms` trong bảng trên đến từ cache load URL sau vòng warmup; lần resolve đầu tiên chậm hơn (vài ms trên loopback). `demux_first_frame_ms`/`ttfa_ms` hưởng lợi từ speculative prebuffer byte 0 (page 0 tải xong trong lúc chờ voice `Ready` mô phỏng 20ms). `ttfa_ms` đo từ lúc gọi `playResolved` đến frame Opus đầu tiên vào sink; `play → first frame` đo từ `engine.play()` (bao gồm resolve từ cache, chờ voice `Ready` mô phỏng 20ms, pipeline) đến frame đầu tiên.

### Live check với mạng thật (`npm run live:check`)

Chạy `scripts/live-check.ts` trên built `dist/esm` (Node v26.13.1, Windows, có proxy môi trường): **29/29 check pass** — 10 resolve nguồn thật, 11 playback qua `NodeLinkEngine` + fake voice (inline/worker), 8 check Lavalink v4 server (REST auth/`/version`/`/v4/info`/`/v4/loadtracks` + WS `ready`/ping-pong/session players). Kết quả đầy đủ: [`docs/live-check-result.json`](docs/live-check-result.json) và mục 2.1 trong [`docs/02-port-report.md`](docs/02-port-report.md).

| Target live playback | Backend | TTFA | Kết quả |
|---|---|---:|---|
| YouTube `Me at the zoo` (webm Opus passthrough) | inline / worker | 669ms / 729ms | 25/25 frame non-silence |
| Spotify → YouTube mirror | inline | 397ms | 25/25 frame |
| SoundCloud `Flickermood` (HLS `aac_160k` fMP4) | inline / worker | 745ms / 926ms | 25/25 frame |
| MP3 nhỏ (`sample-6s.mp3`) | inline / worker | 1385ms / 503ms | 25/25 frame |
| MP3 lớn (`SoundHelix-Song-1.mp3`, ~9MB) | inline | 2266ms | 25/25 frame, streaming decode (không tải hết file) |
| HLS Apple fMP4 (audio rendition) | inline / worker | 387ms / 719ms | 25/25 frame |
| HLS muxed TS (`test-streams.mux.dev`) | inline | ~502ms (báo lỗi) | `TrackException` MPEG-TS rõ ràng, 0 frame |

- **TTFA live (10 target phát thành công): p50 = 719ms, p95 = 2266ms**; các nguồn chính (YouTube/Spotify/SoundCloud/HLS) ~0.4–0.9s, outlier là direct MP3 qua proxy chậm (page 256KiB đầu) và dao động mạng giữa các lần chạy. Benchmark local deterministic vẫn là p95 < 10ms.
- Live resolve: `ytsearch` 941ms (20), YouTube 1939ms, Spotify track 1409ms, Spotify playlist 238ms (50 track), SoundCloud 4251ms (lần đầu, gồm fallback `abr_sq` 404 → `aac_160k`), `scsearch` 415ms (10), direct MP3 nhỏ 693ms, MP3 lớn 2253ms, HLS Apple 436ms, HLS mux 445ms.
#### Bot Discord live (headless, qua `examples/discord-bot.ts`)

- Chạy source bằng `tsx` với `pipelineWorker: true`, token đọc từ `.env` (không ghi vào báo cáo); test bằng tin nhắn REST do chính bot gửi + `BOT_TEST_VOICE_CHANNEL` (chỉ áp dụng cho tin nhắn của chính bot), sau đó xoá toàn bộ tin nhắn test.
- **Gateway v10**: READY, GUILD_CREATE cho 2 guild, heartbeat 250–290ms; REST `?ping` 54ms.
- **Voice/DAVE live**: 3 lần join voice channel thật (`?join` / `?play`), Voice `Ready` sau ~1.1–1.2s (`1208ms`, `1155ms` được log); Session Description trả `dave_protocol_version=1` và chọn `aead_xchacha20_poly1305_rtpsize` — tức DAVE v1 qua `@snazzah/davey` (không rơi về Noop), SSRC được cấp (20027/20051/20057). Pacer gửi UDP thật: `packetsSent` 90–6.003 tuỳ phiên, `packetsLost` 0–1 (đứt quãng ring khi hết bài/underflow), buffer health/jitter được cập nhật.
- **Lệnh đã chạy live**: `?help`, `?join`, `?play` (YouTube URL, `ytsearch:`, SoundCloud HLS fMP4, MP3 trực tiếp, HLS muxed TS fail-fast), `?pause`, `?resume`, `?volume 50`, `?seek 60`, `?skip`, `?stop`, `?queue`, `?nowplaying`, `?stats`, `?ping`, `?leave`, `?ytlogin`. YouTube `Me at the zoo` phát `Passthrough`, seek 60s trên track 3:34 chuyển `Dsp`; auto-advance chờ ring drain giữ đủ đuôi bài (6s MP3: TrackStart→TrackStart ~6–7s; 19s YouTube→bài kế ~20s); HLS muxed TS báo `TrackException` rõ ràng và không làm treo hàng đợi.
- **YouTube TV OAuth live**: `?ytlogin` gọi Google device-code endpoint thật, bot trả `https://www.google.com/device` + mã người dùng, poll tới khi xác nhận; gọi `?ytlogin` lần nữa trả lại đúng mã đang chờ. Sau khi tài khoản Google xác nhận, bot tự ghi `YOUTUBE_OAUTH_REFRESH_TOKEN` vào `.env` (đã kiểm tra file chỉ thêm đúng dòng này, giữ nguyên `DISCORD_TOKEN`); khởi động lại bot log `YouTube TV OAuth: đã cấu hình token (TVHTML5 Bearer)`, `?stats` báo `đã đăng nhập`. Probe TV-only với token thật: resolve `TVHTML5` trả đúng metadata + URL `googlevideo.com`, phát qua worker pipeline 25/25 frame Opus non-silence, TTFA ~1033ms, không exception.
- `?ytlogout` đã implement (xoá token khỏi bộ nhớ + `.env`, huỷ phiên chờ); chưa chạy live trên bot để khỏi xoá token thật, logic ghi/xoá `.env` đã test riêng trên file tạm (LF/CRLF, thêm/ghi đè/xoá).
- **Sự cố & fix `http range status 403` (bài YouTube dài)**: bài `HEPIHEPI 'Em Trong Mắt Anh' Official M/V` (3:42) trước đây resolve qua `IOS` rồi phát tới ~60s (đúng mốc 1 MiB = 1.048.576 byte của file 3.685.033 byte) thì báo `TrackException: http transport error: http range status 403` và `TrackEnd loadFailed`. Probe xác nhận mọi byte range từ offset `1048576` trả 403 với IOS (kể cả khi thêm `pot`), TVHTML5+OAuth (itag 18), WEB_REMIX/WEB (đã gắn `pot` visitor-bound; SABR cũng 403 `rn=0`). Thêm `CLIENT_VISIONOS` lên đầu default chain: probe resolve ~1s, URL itag 251 `audio/webm` không cần `pot`, range 1 MiB+ trả 206; phát trọn qua worker pipeline **11.101/11.101 frame Opus non-silence**, `TrackEnd finished`, không exception.
- **Bot live sau fix**: `?play` bài HEPIHEPI qua bot (PID 7244): `TrackStart` 15:57:31 → `?stats` lúc 1:21 `Passthrough`, buffer 100%, pacer 3.801 gói / mất 0 → 16:01:08 `TrackEnd finished` (không exception, stderr rỗng); cuối bài vị trí 3:42, pacer 11.091 gói gửi / 1 mất. `live:check` sau đó **29/29 pass** (YouTube inline TTFA 622ms, worker 592ms).
- **Lệnh người dùng thật**: tài khoản `itsdinhmcreal_` đã gửi `?p em trong mắt anh hepihepi` và `?help` nhiều lần; bot nhận được (Message Content Intent + voice state hoạt động), thêm bài vào hàng đợi sau ~1.4s. Phiên 15:48–15:49 của tài khoản thật ghi lại đúng lỗi 403 nêu trên (log TrackStart 15:48:33 → TrackException 15:49:33); sau fix mới test lại bằng tin nhắn REST của chính bot + `BOT_TEST_VOICE_CHANNEL`, chưa test lại trực tiếp bằng tài khoản người dùng.
- **Chưa xác nhận**: không có người thứ hai trong voice channel để nghe và xác nhận chất lượng âm thanh thực tế; đường voice của lệnh người dùng thật sau fix chưa chạy lại trực tiếp.

---

## Tài liệu

- [`docs/00-audit-rfc.md`](docs/00-audit-rfc.md) — audit Rustlink & RFC port.
- [`docs/01-parity-checklist.md`](docs/01-parity-checklist.md) — checklist parity đã cập nhật trạng thái.
- [`docs/02-port-report.md`](docs/02-port-report.md) — báo cáo tổng hợp, adapter, test và giới hạn.
- [`docs/rust-test-index.txt`](docs/rust-test-index.txt) — index test Rust tham chiếu.

---

## License

MIT — xem [`LICENSE`](LICENSE). Bundle BotGuard (`assets/bg_bundle.min.js.br`) có nguồn gốc từ `rustypipe-botguard` (MIT).
