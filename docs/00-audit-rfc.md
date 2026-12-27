# NodeLink — Audit & RFC (Pha 0)

> Bản dịch kiến trúc từ workspace Rust **rustlink** (`D:\rustlink`, working tree mới hơn HEAD `6d95340`) sang **Node.js/TypeScript** (`D:\nodelink`).
> Mục tiêu: **giữ nguyên 100% contract** (Lavalink v4 + các event/wire đặc thù của Rustlink), chạy được **2 chế độ** (thư viện in-process và server độc lập), **TTFA < 1s ± 500ms** với đường nóng streaming.

> **Cập nhật triển khai (2026-12-27):** RFC này là bản thiết kế ban đầu; kết quả thực tế và các điểm lệch được ghi chi tiết tại [`docs/02-port-report.md`](02-port-report.md) và [`docs/01-parity-checklist.md`](01-parity-checklist.md). Các khác biệt chính:
> - **Workers:** chỉ có `src/workers/pipeline-worker.ts` + pool (`src/media-core/worker-pipeline.ts`) gom I/O + demux + Symphonia/WAV/`audio-decode` + DSP + Opus encode trong `worker_threads`. Không có `dsp-worker`, `opus-worker`, `demux-worker`, `pacer-worker`, `pot-worker`, `cipher-worker` riêng; pacer và POT/Cipher `vm` chạy inline trên main thread (lý do: `dgram.Socket` không transferable sang worker và DAVE encryptor là callback JS trong gateway; worker hoá POT/Cipher cần RPC async chưa làm).
> - **Speculative prebuffer byte 0:** đã triển khai trong `src/media-core/prefetch.ts`, khởi động trong `ManagedPlayer.playResolved()` trước khi chờ voice/worker (không phải trong lúc `loadTracks`/`resolveTrack`); inline `HttpRangeStream.open` hoặc worker job `prefetched` tiêu thụ page 0.
> - **API library thực tế:** `node.on(listener)` / `node.subscribe(capacity)` (không phải `node.on('event', ...)`); đóng engine bằng `await node.close()` (alias `shutdown()`), không phải `destroy()`. Player có `destroyPlayer(guildId)` / `player.destroy()`.
> - **HTTP server:** header limit 256KiB (`maxHeaderSize`), body limit 16MiB; CLI/env đúng như `src/cli.ts`/README (`SERVER_ADDRESS`, `SERVER_PORT`, `LAVALINK_SERVER_PASSWORD`, `NODELINK_WARMUP`).
> - **Cache:** `LruTtlCache` TTL + SWR + singleflight đã nối cho search/load/resolve của `CompositeSourceEngine`; POT/cipher vẫn dùng TTL + disk/lock chain hiện có (chưa SWR).

## 1. Kết quả audit mã nguồn Rust

### 1.1 Bản đồ crate → module Node

| Crate / file Rust | LOC | Module Node (`src/`) | Ghi chú parity |
|---|---:|---|---|
| `core-types` (`audio,error,filters,id,stats,track,voice`) | ~700 | `core-types/` | Port 1:1. Snowflake serialize chuỗi, nhận cả chuỗi/số. `FilterState` epsilon `1e-4`, 15 band EQ. |
| `audio-pacer` (`pacer.rs`, `crypto.rs`) | 1.283 | `audio-pacer/` | Port thuật toán ring 256, 5 frame silence khi underrun/pause/flush, tick 20ms, deadline tuyệt đối. Crypto XChaCha20-Poly1305/AES-256-GCM dùng Node crypto + HChaCha20. **Thực tế:** pacer chạy inline trên main thread (không có `PacerWorker`). |
| `dsp-filters` (`biquad,eq,timescale,effects,lib`) | 1.443 | `dsp-filters/` | Port 1:1 công thức RBJ biquad, 15-band EQ, WSOLA/resample timescale, karaoke/tremolo/vibrato/rotation/lowpass/distortion/channelMix. **Thực tế:** DSP chạy trong `pipeline-worker` khi bật `pipelineWorker` (không có `DspWorker` riêng). |
| `media-core` (`http_stream,demuxer,opus_codec,pipeline,sabr,symphonia_source`) | 3.835 | `media-core/` | HTTP range ring 256KiB×32 + speculative first-byte prebuffer (`prefetch.ts`); demuxer Ogg/Opus + WebM/EBML; SABR/UMP protobuf; Opus TOC + codec; pipeline passthrough/DSP hot-swap; decoder PCM thay Symphonia. |
| `source-engine` (`manager,util,direct,spotify,hls,soundcloud,pot,cipher,youtube`) | ~9.500 | `source-engine/` | Port 1:1 routing, SSRF guard, direct/HLS/Spotify/SoundCloud, BotGuard WebPO (`vm` inline), cipher base.js (`vm` inline), YouTube InnerTube đa client + SABR + oEmbed + OAuth device flow. |
| `voice-link` (`types,discovery,dave,gateway,connection`) | 2.600 | `voice-link/` | Gateway v8, UDP IP discovery, DAVE (Noop + adapter `@snazzah/davey`), coordinator reconnect, pacer wiring. |
| `src` (lib) (`codec,events,engine,server,bin`) | ~2.000 | `lavalink/` + gốc package | Base64 track codec v1/v2/v3, event JSON, `NodeLinkEngine`, HTTP/WS Lavalink v4 server, CLI. |
| `examples/` | 40 | `examples/` | `embedded-player.ts`, `standalone-server.ts`. |
| Tests Rust (contracts + inline unit + `source_tests.rs`) | ~2.000 | `tests/` | Port toàn bộ test contract; các test live/network đánh dấu skip. |

### 1.2 Contract đã đóng băng (không được phá)

- Hằng số audio: `SAMPLE_RATE_HZ=48000`, `CHANNELS=2`, `FRAME_DURATION_MS=20`, `SAMPLES_PER_CHANNEL=960`, `OPUS_SILENCE_BYTES=[0xF8,0xFF,0xFE]`.
- `FilterState`: default volume 1.0, equalizer 15 band `[25,40,63,100,160,250,400,630,1000,1600,2500,4000,6300,10000,16000]` Q=2.1, bassboost `[0.25,0.20,0.15,0.08]*clamp(level,0,1)`, nightcore `speed=1.25,pitch=1.25,rate=1.0`, Lavalink gain clamp `[-0.25,1.0]`, dB = `gain*15` (≥0) / `gain*48` (<0).
- Track codec: version byte 3, u16-length UTF title/author, i64 BE duration (-1 nếu none), identifier, bool is_stream, optional uri, optional artwork, bool isrc vắng mặt, source name, i64 BE position; frame 4-byte BE header `len | 0x40000000`. Decode chấp nhận v1/v2/v3, UTF-8 lossy.
- Event JSON: `op=playerUpdate|stats|event`, event types `TrackStartEvent|TrackEndEvent|TrackExceptionEvent|TrackStuckEvent|WebSocketClosedEvent`, lý do `Finished|LoadFailed|Stopped|Replaced|Cleanup`, `track.exception.severity="suspicious"`, `cause="rustlink::media_core"`.
- REST: `/version` → `text/plain` `4.0.0-rustlink`; `/v4/info`, `/v4/stats`, `/v4/loadtracks`, `/v4/decodetrack`, `/v4/decodetracks`, `/v4/sessions/{id}`, `/v4/sessions/{id}/players`, `/v4/sessions/{id}/players/{guildId}` (GET/PATCH/DELETE); auth header `Authorization` phải khớp chính xác password (trừ khi password rỗng), lỗi 401 JSON `{status,error,message}`; response JSON có header `Lavalink-Api-Version: 4`.
- WebSocket: `/v4/websocket` hoặc `/`, `ready` opcode `{op:"ready",resumed:false,sessionId:"rustlink-<pid>"}`, broadcast event engine, trả lời `Ping` bằng `Pong`.
- Voice gateway v8: opcodes 0..13, DAVE 21..31, frame nhị phân `[seq_be16, op, payload]` (inbound) / `[op, payload]` (outbound DAVE), UDP discovery 74 byte `[00 01 00 46 ssrc_be 0*66]`, mode ưu tiên `aead_xchacha20_poly1305_rtpsize` rồi `aead_aes256_gcm_rtpsize`.
- RTP header 12 byte `[0x80,0x78,seq_be16,ts_be32,ssrc_be32]`, nonce XChaCha 24 byte (4 byte counter BE + 20 zero), AAD = RTP header, output `header|ciphertext|tag16|counter4`; AES-256-GCM nonce 12 byte (4 byte counter + 8 zero).

## 2. Danh sách điểm KHÔNG THỂ port 1:1 sang JS thuần & adapter đã chốt

| # | Rust | Vì sao không 1:1 | Adapter Node đã chốt |
|---|---|---|---|
| 1 | `voice-link/dave.rs` — `davey` (OpenMLS + AES-128-GCM) | MLS state machine, key schedule, commit/welcome processing, E2EE frame — không tự viết lại an toàn trong JS thuần | `DaveSession` interface giữ nguyên. `NoopDaveSession` (mặc định an toàn, max protocol 0) port 1:1. `DaveyDaveSession` gọi `@snazzah/davey` (N-API, đã cài) qua dynamic import; map opcodes 21–31, `OnDaveOutbound` tương đương. Encryptor gọi `session.encryptOpus`, passthrough nếu `!canEncrypt`. Nếu addon không load được → log warn + fallback Noop. |
| 2 | `audio-pacer/crypto.rs` — `chacha20poly1305`, `aes-gcm` | Node crypto không có XChaCha20-Poly1305 dựng sẵn | `HChaCha20` viết bằng TS (chỉ ~40 dòng, sinh subkey), còn lại dùng `crypto.createCipheriv('chacha20-poly1305')` / `'aes-256-gcm'` (native OpenSSL). Test vector RFC 8439 + roundtrip Rust tương thích. |
| 3 | `media-core/opus_codec.rs` — crate `opus` (libopus C) | Không có libopus native mặc định | `OpusCodec` interface (`decode/decodePlc/encode/setBitrate/reset`). Adapter `OpusScriptCodec` (`opusscript`, WASM/asm.js thuần), chạy inline hoặc trong `pipeline-worker` (không có `opus-worker` riêng). TOC parser + `packetDurationMs` port 1:1 bằng TS. |
| 4 | `media-core/symphonia_source.rs` — Symphonia (mp3/aac/flac/vorbis/wav/ogg/webm/mp4) | Symphonia là bộ decode Rust khổng lồ; Node không có built-in | `SymphoniaSource`: (a) Ogg Opus & WebM Opus đi đường passthrough/demux gốc; (b) WAV PCM parser built-in; (c) các codec khác dùng `audio-decode` (WASM decoders, optionalDependency) trong `pipeline-worker`; (d) giữ chuẩn hoá stereo fold-down, Catmull-Rom resample 48k, cắt frame đúng 20ms, seek. Không có `demux-worker` riêng. |
| 5 | `media-core/sabr.rs` — SABR/UMP + protobuf | Không phải vấn đề runtime, chỉ cần port | Port 1:1 bằng TS: `ProtoReader`, UMP varint/parts, `FormatIdProto`, state, request body, xử lý part 20/21/22/35/42/43/44/57/58/59, redirect, context, protection status 3 → lỗi, buffering 48MiB, patch WebM segment size. Dùng `fetch` keep-alive. |
| 6 | `source-engine/pot.rs` — QuickJS + BotGuard bundle | QuickJS không có sẵn; nhưng bundle là JS thuần | Chạy `bg_bundle.min.js.br` (giải nén brotli) trong Node `vm` inline với polyfill; timeout 15s; static token → HTTP provider → local minter; cache TTL 30m, max 256; `integrity_token_ttl` 1:1. **Thực tế:** chưa có `pot-worker.ts`; `getPoTokenWithWorker()` là entrypoint tương thích tên gọi nhưng chạy inline. |
| 7 | `source-engine/cipher.rs` — QuickJS + tree-shaking base.js | QuickJS → thay bằng `vm` inline | Port các regex/pattern: `extract_player_id_from_iframe`, `extract_sts_from_player_js`, `extract_sig_fn_name`, `extract_n_hook`, `find_split_empty_pair`, `split_top_level_chunks`, `extract_chunk_def`, `scan_idents`, `extract_minimal_cipher_js`, `build_instrumented_suffix/pair`, disk cache `latest.json/<id>.js/<id>.min.js` trong `os.tmpdir()/nodelink-yt-cipher` (đọc cả cache Rust cũ nếu có), remote fallback `cipher_url` (mặc định `https://cipher.kikkia.dev`, tắt bằng `YOUTUBE_CIPHER_URL=off`), timeout 10s/20s. **Thực tế:** chưa có `cipher-worker.ts`. |
| 8 | `reqwest` HTTP client | Không có sẵn connection pool tuỳ biến | `UndiciPool` dùng `fetch` (undici) + `undici.Agent` keep-alive (`keepAliveTimeout` 60s, `connections` 64) qua `setGlobalDispatcher` hoặc `undici.request`; timeout, redirect thủ công có SSRF guard, range/HEAD, streaming body. |
| 9 | `tokio-tungstenite` | Không built-in WS server | `ws` (client + server) cho voice gateway (client) và Lavalink WS (server). |
| 10 | `tokio::time` + thread pacer + `rtrb` | JS event loop không realtime | Ring buffer TS; pacer dùng `performance.now()` + `setTimeout` + deadline tuyệt đối + `dgram` UDP trên main thread, tái sử dụng socket từ discovery. **Thực tế:** chưa có `PacerWorker` (xem ghi chú đầu tài liệu). |
| 11 | `tokio::spawn` pipeline & CPU DSP/demux | Event loop đơn luồng | `worker_threads`: một `pipeline-worker` + pool dài hạn (`src/media-core/worker-pipeline.ts`) gom I/O + demux + decode + DSP + Opus encode; main thread chỉ giữ sink backpressure + telemetry/control. Chế độ inline vẫn có cho library nhẹ và test. Không tách 6 worker riêng. |
| 12 | `include_bytes!` asset | Bundling | Copy `bg_bundle.min.js.br` vào `assets/`; resolve URL bằng `import.meta.url` (ESM) và fallback `__dirname` khi CJS build. |
| 13 | `std::env::temp_dir()` disk cipher cache | — | `os.tmpdir()/nodelink-yt-cipher` (đọc thêm `rustlink-yt-cipher` nếu có). |
| 14 | `tracing` | — | Logger nhỏ `createLogger` (level, JSON line, fields), metrics histogram ring. |

## 3. Kiến trúc NodeLink

```
src/
  core-types/      # contract dữ liệu thuần, không I/O
  metrics.ts       # Histogram (count/sum/min/max/bucket) + p50/p95/p99 + snapshot
  cache.ts         # LruTtlCache (TTL + stale-while-revalidate + singleflight)
  http/client.ts   # HttpClient: keep-alive pool, timeout, redirect guard, stream
  source-engine/   # util, direct, spotify, hls, soundcloud, pot, cipher, youtube, manager
  media-core/      # stream, prefetch, demuxer, opus-codec, sabr, symphonia-source, pipeline, worker-pipeline
  dsp-filters/     # biquad, eq, timescale, effects, chain
  audio-pacer/     # crypto, ring, pacer
  voice-link/      # types, discovery, dave(Noop/Davey), gateway, connection
  lavalink/        # codec, events, engine, http-server
  workers/         # pipeline-worker.ts (worker_threads; gom demux/DSP/Opus/I/O)
  library.ts       # createNodeLink(options)
  server-entry.ts  # startNodeLinkServer(options)
  cli.ts           # CLI nodelink-server
  index.ts         # public API
```

### 3.1 Hai chế độ chạy

- **Library**: `const node = createNodeLink(options)` → `NodeLinkEngine`. `await node.loadTracks(q)`, `await node.play(guildId, track, opts)`, `node.setFilters(guildId, patch)`, `await node.joinVoice(...)`, `await node.leaveVoice(guildId)`, `node.on(listener)` / `node.subscribe(capacity)`, `await node.close()` (alias `shutdown()`). Không mở cổng HTTP.
- **Server**: `startNodeLinkServer(options)` hoặc CLI `nodelink-server`. Dùng **cùng** `NodeLinkEngine`; HTTP + WS chỉ là lớp transport. Graceful shutdown: ngừng nhận request, đóng WS, dừng pipeline/pacer, đóng voice; worker pool dùng chung giữ worker rảnh đã `unref()` (không kill cưỡng bức).

### 3.2 Pipeline & TTFA

1. `loadTracks`/`resolveTrack` → `CompositeSourceEngine` (youtube → spotify → soundcloud → hls → direct), LRU search/resolve cache.
2. `play` → lấy `ResolvedTrack`, mở nguồn:
   - SABR: `SabrMediaSource` (UMP turn đầu tiên ngay lập tức).
   - HTTP: `HttpRangeStream` range page 256KiB (cache 32 page), **speculative prebuffer byte 0** (`prefetch.ts`) khởi động trong `playResolved()` trước khi chờ voice/worker và được `HttpRangeStream.open`/worker job tiêu thụ; ring tối đa 512KiB non-range.
   - Local file: đọc trực tiếp.
3. Demux: Ogg/Opus (granule bisection seek) hoặc WebM/EBML `A_OPUS` (Xiph/fixed/EBML lacing).
4. Pipeline: nếu `filters.IsPassthroughEligible` + `is_opus_passthrough` → zero-copy Opus; ngược lại decode → `DspChain` → encode. Hot-swap tại ranh giới frame 20ms, flush tail khi swap/EOF.
5. Encoder Opus + DSP + demux chạy trong `pipeline-worker` (worker_threads pool) khi bật `pipelineWorker` (mặc định server), hoặc inline ở library; frame được đẩy vào pacer UDP (main thread) hoặc producer handle (library/voice loopback).
6. Voice join song song: `VoiceLinkClient` kết nối WS + UDP discovery + DAVE handshake; pacer bắt đầu khi `Ready`.
7. TTFA = từ lúc gọi `play()` đến khi frame Opus đầu tiên được gửi ra UDP sink (hoặc `onFirstFrame`).

Metrics ghi nhận: `resolve_ms`, `url_extract_ms`, `demux_first_frame_ms`, `voice_ready_ms`, `ttfa_ms` (Histogram + log + `/v4/stats` extension fields).

### 3.3 Cache

- `LruTtlCache<T>`: `maxEntries`, `ttlMs`, `staleWhileRevalidate` (trả stale ngay + refresh nền), `singleflight` (chỉ 1 request đồng thời cho cùng key).
- Áp dụng: YouTube search (60s), resolve/player (10m, SWR 20m), cipher player (6h + disk), POT (30m, max 256), SoundCloud client_id (1h + SWR), HLS stream resolve (5s SWR).

## 4. Phân pha & tiêu chí nghiệm thu

| Pha | Nội dung | Nghiệm thu |
|---|---|---|
| 0 | Audit/RFC, parity checklist, scaffold package dual ESM/CJS/types | `npm run build` OK; docs đầy đủ |
| 1 | Core contracts + dual-mode shell | Test contracts core-types pass; `createNodeLink` + `startNodeLinkServer` chạy; codec/events tests pass |
| 2 | Source & Media stream | Toàn bộ `source_tests.rs` port pass (mock HTTP), SABR/UMP tests, cipher/pot unit tests, HTTP stream/demux tests |
| 3 | DSP/Pacer/Voice | Test DSP (8), pacer/crypto (8), discovery/gateway/dave/loopback pass; crypto Rust-compatible |
| 4 | Server & TTFA benchmark | REST/WS Lavalink tests pass; benchmark local TTFA p50 < 1000ms, báo cáo histogram/p50/p95/p99 |
| 5 | Workers hoá CPU + đóng gói CJS/ESM | Build dual; test chạy cả producer inline & worker; README hướng dẫn |

## 5. Rủi ro & giảm thiểu

- **Realtime jitter của JS timer**: dùng deadline tuyệt đối + ring 256 frame + `dgram` UDP trên main thread; worker pacer riêng chưa làm vì `dgram.Socket` không transferable và DAVE encryptor là callback JS.
- **Thiếu codec PCM**: adapter `audio-decode` / WASM; lõi Ogg/WebM Opus passthrough không cần decode; test WAV built-in đảm bảo pipeline DSP chạy không phụ thuộc optional.
- **MLS/DAVE**: `@snazzah/davey` (cùng hệ sinh thái davey Rust, N-API) + fallback Noop; opcode-level test không cần network.
- **YouTube thay đổi liên tục**: giữ đủ nhiều lớp fallback (local cipher → remote cipher → SABR → oEmbed → nhiều client).
- **BotGuard bundle eval trong Node vm**: bundle chạy trong Node `vm` inline với polyfill; lỗi được cô lập, timeout 15s; luôn có HTTP/static token fallback. (Chưa chạy trong worker_threads — xem ghi chú đầu tài liệu.)
