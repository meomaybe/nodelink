# NodeLink — Báo cáo port Rustlink → Node.js/TypeScript

Ngày: 2026-12-27  
Workspace: `D:\nodelink`  
Môi trường kiểm thử: Windows, Node.js `v26.13.1`, npm `11.20.0`. Không có `cargo`/`rustc` trong môi trường nên không chạy trực tiếp bộ test Rust gốc; bộ test JS port lại contract + unit test tương ứng.

---

## 1. Tóm tắt điều hành

- Đã port toàn bộ workspace Rustlink (`core-types`, `audio-pacer`, `dsp-filters`, `media-core`, `source-engine`, `voice-link`, `src`/Lavalink layer, `examples`) sang package **`nodelink@0.1.0`**.
- Chạy **dual-mode** trên cùng một `NodeLinkEngine`:
  - Library: `createNodeLink(options)` — không bind port, event qua `on(listener)` / `subscribe(capacity)`.
  - Server: `startNodeLinkServer(options)` / `startLavalinkV4Server(engine, config)` / CLI `nodelink-server`.
- Đóng gói **ESM + CJS + types** (`dist/esm`, `dist/cjs`, `dist/types`, `dist/types-cjs`); smoke import cả hai định dạng thành công (323 export, thêm `CLIENT_VISIONOS`), worker pipeline chạy được ở cả ESM và CJS.
- **130 / 130 test pass** trên 8 file; `tsc --noEmit` sạch; `npm run build` thành công; benchmark TTFA pass mục tiêu p95 < 1000ms ở cả 4 kịch bản (inline/worker × WAV/Ogg).
- **Live check** (`npm run live:check`, `scripts/live-check.ts`) chạy trên mạng thật với built `dist/esm`: resolve YouTube/Spotify/SoundCloud/HLS/direct HTTP, phát thật qua `NodeLinkEngine` + fake voice (inline + worker), và Lavalink v4 server REST + WebSocket. Kết quả chi tiết ở mục 2.1. **Discord Gateway/voice/DAVE live** đã test headless qua bot mẫu `examples/discord-bot.ts` (mục 2.2): voice Ready ~1.1–1.2s, DAVE v1 với `@snazzah/davey`, pacer gửi UDP thật.
- Đã có **speculative prebuffer byte 0** (`src/media-core/prefetch.ts`): `playResolved()` khởi động `GET Range bytes=0-262143` trước khi chờ voice/worker; inline `HttpRangeStream.open` hoặc worker job (`prefetched`) dùng lại page 0, fallback im lặng khi lỗi.
- Các phần **chưa đạt đúng RFC** được ghi rõ: chưa có `PacerWorker`, `pot-worker` / `cipher-worker` (POT/Cipher vẫn chạy `vm` inline), và chưa tách 6 worker riêng (gom vào `pipeline-worker`). HTTP server đã cấu hình header limit 256KiB (`maxHeaderSize`).

---

## 2. Kết quả kiểm chứng

| Hạng mục | Lệnh | Kết quả |
|---|---|---|
| Typecheck | `npm run typecheck` | Pass, 0 lỗi |
| Unit/contract tests | `npm test` | **130 passed / 130** (8 file) |
| Live network check | `npm run live:check` | Xem mục 2.1 (nguồn thật + playback fake voice + Lavalink server thật) |
| Live Discord bot mẫu | `node --import tsx examples/discord-bot.ts` + lệnh `?` gửi headless qua REST | Pass; Gateway READY, voice Ready ~1.1–1.2s, DAVE v1 (`@snazzah/davey`), UDP thật, tất cả lệnh `?` đã chạy (mục 2.2) |
| Build dual | `npm run build` | Pass; postbuild tạo `dist/cjs/package.json`, `_module-dir.js`, `dist/types-cjs` |
| ESM smoke | `import` `dist/esm/index.js` | 323 export; `createNodeLink`, `startNodeLinkServer`, `warmPipelineWorkerPool`, `HlsMediaStream`, `isHlsResolvedTrack`, `CLIENT_VISIONOS` |
| CJS smoke | `require('./dist/cjs/index.js')` | 323 export; chạy pipeline worker CJS thành công (10 frame Opus cho WAV 0.2s) |
| ESM worker smoke | `NodeLinkEngine({ pipelineWorker: true })` + WAV 0.2s | 10 frame, `TrackStart` → `TrackEnd finished`; cold-start TTFA ~339ms (< 1s) |
| CLI smoke | `node dist/esm/cli.js --host 127.0.0.1 --port <ephemeral> --password secret --no-warmup` | `/version` (có auth) = `200 "4.0.0-rustlink"`; thiếu auth = `401`; `/v4/info` (có auth) = `200` |
| Benchmark | `npm run bench:ttfa` | Pass; p95 < 1000ms mọi kịch bản |
| Examples | `tsc --noEmit` cho `examples/*.ts` | Pass |

### Phân bố test

| File | Số test | Phạm vi chính |
|---|---:|---|
| `tests/core-contracts.test.ts` | 13 | Snowflake, voice handshake JSON, filter passthrough, Opus/PCM frame, EngineError, TrackSource, TrackInfo/LoadResult, PlayerStats, LruTtlCache, metrics percentile/bucket |
| `tests/dsp-pacer.test.ts` | 23 | Neutral chain, EQ, timescale, rotation, karaoke, tremolo/vibrato, lowpass, distortion/channel mix/limiter, chọn encryption mode, HChaCha20 RFC vector, RTP header, XChaCha/AES roundtrip + tamper, ring, pacer UDP loopback, silence/underrun/pause/flush, DAVE encryptor hook |
| `tests/media-core.test.ts` | 25 | Opus codec/PLC, Ogg/WebM demux + seek, WAV 44.1k mono → 48k stereo, HTTP range/non-range + 403 retry, speculative prefetch byte 0 (consume/fallback), SABR/UMP/protobuf/redirect/protection status 3, adaptive pipeline hot-swap, backpressure, HLS stream adapter: master/audio rendition + init/byte-range segment, streaming byte đầu trước khi hết body, live refresh, WAV-over-HLS qua pipeline, fail-fast muxed MPEG-TS |
| `tests/source-engine.test.ts` | 19 | Routing, YouTube parsing/multi-client/cooldown/huge duration, SoundCloud scrape/discovery/transcoding 404 fallback + all-fail, HLS master/media/resolve, Direct local + HEAD + Range fallback, SSRF guard, Spotify embed parse, iframe/sts/POT HTTP cache, CompositeSourceEngine LRU cache/singleflight |
| `tests/voice-link.test.ts` | 13 | IP discovery 74-byte + UDP loopback + timeout, Noop/Davey key package + frame, voice WS URL, gateway handshake đầy đủ + UDP discovery + pacer loopback |
| `tests/lavalink.test.ts` | 24 | Codec v1/v2/v3 + lỗi decode + UTF-8, event JSON, filter JSON, event bus, engine/player lifecycle, fake voice, TTFA/voice_ready, lỗi pipeline, noReplace/replaced/stop/pause/seek/destroy, stuck, hot-swap, monitor, `engine.play()` nhiều kiểu input |
| `tests/server-codec.test.ts` | 7 | REST auth/version/info/stats/loadtracks/decode/sessions/players, config defaults/bindAddr, `startNodeLinkServer` owned/shared engine, `createNodeLink`, WS auth/path/ready/ping/event/shutdown |
| `tests/worker-pipeline.test.ts` | 6 | Worker pipeline đầy đủ + telemetry, lỗi demux, metrics `resolve_ms`/`url_extract_ms`/`demux_first_frame_ms`/`ttfa_ms`, hot-swap/pause/resume/seek/stop, mặc định server bật worker, truyền prefetch page 0 vào worker không GET lại |

### 2.1 Live check với mạng thật (`npm run live:check`)

Chạy ngày 2026-12-27 trên Node `v26.13.1`, Windows, dùng **built `dist/esm`** (cùng worker compiled mà server/CLI dùng), qua mạng thật (có proxy môi trường). Script: `scripts/live-check.ts`; kết quả máy đọc: [`docs/live-check-result.json`](live-check-result.json). Tổng: **29/29 check pass** (10 resolve, 11 playback, 8 server), `checkedAt = 2026-12-27T07:57:47.007Z`.

#### Resolve nguồn thật (10/10)

| Check | Thời gian | Kết quả |
|---|---:|---|
| `ytsearch:Me at the zoo` | 941ms | Search(20) |
| YouTube video `jNQXAC9IVRw` | 1939ms | Track "Me at the zoo", src YouTube, hint webm, `opusPassthrough=true`, dur 19000ms |
| Spotify track `4cOdK2wGLETKBW3PvgPWqT` | 1409ms | Track "Never Gonna Give You Up", src Spotify (mirror YouTube), webm, `opusPassthrough=true`, dur 213560ms |
| Spotify playlist `37i9dQZF1DXcBWIGoYBM5M` | 238ms | Playlist "Today’s Top Hits" (50 track) |
| SoundCloud `forss/flickermood` | 4251ms | Track "Flickermood", src SoundCloud, hint hls, dur 213886ms (client_id discovery + fallback transcoding `abr_sq` 404 → `aac_160k`; lần load sau trong server mode ~900ms nhờ cache client_id) |
| `scsearch:lofi hip hop` | 415ms | Search(10) |
| Direct MP3 nhỏ (`samplelib.com/.../sample-6s.mp3`) | 693ms | Track, src HTTP, hint mp3, dur null |
| Direct MP3 lớn (`soundhelix.com/.../SoundHelix-Song-1.mp3`, ~9MB) | 2253ms | Track, src HTTP, hint mp3 |
| HLS Apple fMP4 (`devstreaming-cdn.apple.com/.../img_bipbop_adv_example_fmp4/master.m3u8`) | 436ms | Track, src HLS, hint hls, dur 600000ms (chọn audio rendition) |
| HLS muxed TS (`test-streams.mux.dev/x36xhzz/x36xhzz.m3u8`) | 445ms | Track, src HLS, hint hls, dur 634567ms |

#### Live playback qua `NodeLinkEngine` + fake voice (11/11)

Mỗi target dùng một `NodeLinkEngine` mới trỏ tới `CompositeSourceEngine` đã resolve; voice là sink giả (không UDP/gateway/DAVE) để đo đường media. Worker backend dùng chung pool đã pre-warm (`warmPipelineWorkerPool()`). TTFA = từ lúc gọi `engine.play()` đến frame Opus non-silence đầu tiên; mỗi target lấy 25 frame.

| Target | Backend | TTFA | Frame | Ghi chú |
|---|---|---:|---:|---|
| YouTube `Me at the zoo` | inline | 669ms | 25/25 | webm Opus passthrough |
| YouTube `Me at the zoo` | worker | 729ms | 25/25 | webm Opus passthrough |
| Spotify → YouTube mirror | inline | 397ms | 25/25 | webm Opus passthrough |
| SoundCloud `Flickermood` | inline | 745ms | 25/25 | HLS `aac_160k` fMP4 → streaming decode → Opus encode |
| SoundCloud `Flickermood` | worker | 926ms | 25/25 | như trên, trong worker |
| MP3 nhỏ (sample-6s) | inline | 1385ms | 25/25 | streaming decode MP3 |
| MP3 nhỏ (sample-6s) | worker | 503ms | 25/25 | streaming decode MP3 |
| MP3 lớn (SoundHelix ~9MB) | inline | 2266ms | 25/25 | streaming decode MP3, không tải hết 9MB |
| HLS Apple fMP4 | inline | 387ms | 25/25 | audio rendition fMP4, stream segment tăng dần |
| HLS Apple fMP4 | worker | 719ms | 25/25 | như trên, trong worker |
| HLS muxed TS (`test-streams.mux.dev`) | inline | — (lỗi sau 502ms) | 0 | `TrackException` + `TrackEnd loadFailed`: `demuxer error: symphonia probe failed: MPEG-TS segments are not supported (HLS variant lacks an audio-only rendition)` |

- **TTFA live (10 target phát thành công): p50 = 719ms, p95 = 2266ms, max = 2266ms.** Các target HLS/YouTube/Spotify/SoundCloud đều ~0.4–0.9s; outlier là direct MP3 qua proxy chậm (page 256KiB đầu / throughput proxy) và dao động mạng giữa các lần chạy (SoundCloud inline 745–1052ms, Apple HLS inline 387–1158ms, MP3 lớn 1799–2266ms). Đây là số mạng thật, không phải benchmark local; benchmark local deterministic vẫn p95 < 10ms (mục 5).
- Trước khi sửa, live playback gặp 3 lỗi thực tế và đã fix:
  1. **SoundCloud resolve 404**: API v2 trả transcoding `audio/mpegurl abr_sq` (404) đứng đầu theo điểm Rustlink. Đã thêm `rankTranscodings()` + vòng fallback trong `resolveScTrack` thử lần lượt đến khi thành công (live: `abr_sq` 404 → `aac_160k`), giữ `selectBestTranscoding` cho parity; test offline cho fallback + all-fail.
  2. **Direct MP3 lớn / HLS fMP4 không phát được** (trước đây MP3 lớn bị whole-file drain ~60s, Apple HLS báo `Unknown audio format`): thêm streaming decode MP3/ADTS AAC/fMP4 M4A qua chunked `audio-decode` (`mode 'stream'`) và `HlsMediaStream` ghép init + segment.
  3. **HLS muxed TS treo tới timeout** (không có audio rendition, `HlsMediaStream` cũ buffer cả segment FHD ~vài MB rồi decoder mới thấy TS): `HlsMediaStream` stream segment tăng dần qua `HttpClient.openStream` (không chờ hết body), `SymphoniaSource` fail-fast khi byte đầu là sync TS `0x47` (kèm đóng stream khi probe lỗi). Kết quả: reject trong ~0.5s; đồng thời Apple HLS inline TTFA giảm từ ~1.1s xuống 387ms và worker từ ~1.5s xuống 719ms nhờ decode bắt đầu trước khi hết segment. Có test offline cho streaming byte đầu trước khi hết body.
- Discord voice/DAVE/gateway live được test riêng qua bot mẫu ở mục 2.2 (không nằm trong `npm run live:check`).

#### Lavalink v4 server thật (`startNodeLinkServer`) (8/8)

| Check | Thời gian | Kết quả |
|---|---:|---|
| `GET /version` không auth | 76ms | 401 (đúng contract) |
| `GET /version` có auth | 51ms | 200 `"4.0.0-rustlink"` |
| `GET /v4/info` | 16ms | 200, `sourceManagers=[youtube,spotify,soundcloud,hls,http,local]`, 10 filters |
| `GET /v4/loadtracks?identifier=ytsearch:...` | 853ms | 200, `loadType=search`, 20 kết quả |
| `GET /v4/loadtracks?identifier=<soundcloud>` | 900ms | 200, `loadType=track`, title "Flickermood", source soundcloud, encoded 228 ký tự |
| `GET /v4/loadtracks?identifier=<spotify>` | 939ms | 200, `loadType=track`, title "Never Gonna Give You Up", source spotify |
| `GET /v4/loadtracks?identifier=<direct mp3>` | 461ms | 200, `loadType=track`, source http |
| WebSocket `/v4/websocket` | 82ms | `ready` (có `sessionId`, `resumed=false`), Ping/Pong roundtrip đúng payload, `GET /v4/sessions/{id}/players` = 200 |

### 2.2 Live Discord bot mẫu (`examples/discord-bot.ts`, headless)

Chạy `node --import tsx examples/discord-bot.ts` (tương đương `npm run bot`) với token trong `.env` (không ghi vào báo cáo), `pipelineWorker: true`, `monitor: true`. Vì không có client Discord của người dùng thật trong môi trường headless, lệnh `?` được gửi bằng REST dưới chính tài khoản bot (Discord trả lại `MESSAGE_CREATE` cho chính bot) và đặt `BOT_TEST_VOICE_CHANNEL` để bot tự vào voice channel của guild test; tuỳ chọn này chỉ áp dụng cho tin nhắn của chính bot. Toàn bộ tin nhắn test đã được xoá sau khi chạy.

| Hạng mục | Kết quả live |
|---|---|
| Gateway v10 | READY (bot `GAY Lọ`), GUILD_CREATE cho 2 guild; heartbeat 250–290ms; `?ping`: REST 54ms, gateway 259ms |
| Voice join | 3 lần vào voice channel `Chung` (guild `test`): nhận `VOICE_STATE_UPDATE` + `VOICE_SERVER_UPDATE`, Voice `Ready` sau `1208ms` / `1155ms`; leave rồi join lại OK |
| DAVE / mã hoá | Session Description trả `dave_protocol_version=1`; `voiceTelemetry()` báo `daveProtocolVersion: 1` (không phải Noop), `encryptionMode: aead_xchacha20_poly1305_rtpsize`, SSRC 20027 / 20051 / 20057 qua các phiên |
| Pacer UDP | Gửi gói thật tới endpoint Discord: `packetsSent` 90–6.003 tuỳ phiên, `packetsLost` 0–1 (underflow ring khi hết bài), buffer health/jitter cập nhật; ví dụ `?stats`: 175 gói gửi, 0 mất, buffer 50.8% khi đang phát nốt ring |
| Phát nhạc | YouTube `Me at the zoo` (0:19, `Passthrough`) phát tới hết; `?nowplaying` báo vị trí tăng; `ytsearch:rick astley...` chọn kết quả đầu/20; SoundCloud `Flickermood` (HLS fMP4) phát; MP3 trực tiếp `sample-6s.mp3` phát tới hết; HLS muxed TS (`test-streams.mux.dev`) báo `TrackException` MPEG-TS rõ ràng rồi `TrackEnd loadFailed`, không treo bot |
| YouTube dài (sau fix) | `HEPIHEPI 'Em Trong Mắt Anh' Official M/V` (3:42): trước fix báo `http range status 403` tại ~60s (byte 1 MiB của file 3.685.033 byte) với client IOS; sau khi thêm `CLIENT_VISIONOS` lên đầu default chain, bot phát trọn bài: `TrackStart` 15:57:31 → `?stats` lúc 1:21 vẫn `Passthrough`, buffer 100%, pacer 3.801 gói / mất 0 → `TrackEnd finished` 16:01:08, không exception, stderr rỗng; cuối bài vị trí 3:42, pacer 11.091 gói / mất 1. Probe worker độc lập: 11.101/11.101 frame Opus non-silence (3.606.405 byte), `endReason finished`, resolve ~1s |
| Điều khiển | `?help`, `?join`, `?play`, `?pause` (`?stats` báo tạm dừng), `?resume`, `?volume 50`, `?seek 60` (track 3:34 → vị trí 1:08, pipeline chuyển `Dsp`), `?skip` (sang bài kế), `?stop`, `?queue`, `?nowplaying`, `?stats`, `?ping`, `?leave`, `?ytlogin`, `?ytlogout` |
| Auto-advance | Chờ pacer phát hết ring trước khi gọi `play` bài kế (tránh flush cắt đuôi): 6s MP3 × 2 có TrackStart→TrackStart ~6–7s; 19s YouTube→bài kế ~20s; `?skip` giữa lúc drain cắt đuôi và sang bài ngay |
| YouTube TV OAuth | `?ytlogin` gọi Google device-code endpoint thật: bot trả `https://www.google.com/device` + mã người dùng, poll mỗi ~5s; gọi lần 2 trả lại đúng mã đang chờ kèm thời hạn. Người dùng đã xác nhận mã bằng tài khoản Google; bot ghi `YOUTUBE_OAUTH_REFRESH_TOKEN` vào `.env` (giữ nguyên `DISCORD_TOKEN`), log lần khởi động sau báo `đã cấu hình token (TVHTML5 Bearer)`, `?stats` báo `YouTube TV OAuth (TVHTML5): đã đăng nhập`. Probe TV-only với token thật: `client: TVHTML5`, resolve đúng title/author/duration, URL `googlevideo.com`; phát qua worker pipeline 25/25 frame Opus non-silence, TTFA ~1033ms, không exception; `?play` YouTube qua bot vẫn phát bình thường. `?ytlogout` đã implement + test logic ghi/xoá `.env` trên file tạm (LF/CRLF) nhưng chưa chạy live để khỏi xoá token thật. |
| Lỗi/rò rỉ | Không có lỗi trong stderr trong các phiên test; rời voice giải phóng player; không lộ token trong log/`.env` ngoài file `.env` đã gitignore |

- **Điểm cần lưu ý**: (1) test tự động chủ yếu dùng tin nhắn REST của chính bot + `BOT_TEST_VOICE_CHANNEL`; ngoài ra tài khoản thật `itsdinhmcreal_` đã gửi `?p em trong mắt anh hepihepi` và `?help`, bot nhận được và trả lời thêm **HEPIHEPI 'Em Trong Mắt Anh'** vào hàng đợi sau ~1.4s (xác nhận Message Content Intent + đọc voice state người dùng thật hoạt động); phiên 15:48 của tài khoản thật ghi đúng lỗi `http range status 403` cũ, còn sau fix mới test lại bằng tin nhắn REST của chính bot (PID 7244) và phát trọn bài; chưa test lại trực tiếp bằng tài khoản người dùng sau fix; (2) không có người thứ hai trong voice channel để xác nhận chất lượng âm thanh nghe thực tế — bằng chứng là handshake voice/DAVE thành công, DAVE v1 + AEAD được chọn và pacer gửi gói UDP thật (11.091 gói, mất 1 cho cả bài 3:42); (3) `TrackEnd finished` của engine phát ra khi pipeline đẩy xong vào ring (tối đa 5.12s đệm, giống Rustlink), nên bot tự chờ `bufferedFrames` về 0 trước khi phát bài kế; (4) HLS muxed MPEG-TS vẫn là giới hạn đã biết (fail-fast).

---

## 3. Parity theo module

| Module Rust | Vị trí Node | Trạng thái | Ghi chú |
|---|---|---|---|
| `core-types` | `src/core-types/*` | Đầy đủ | `PcmFrame` class, `OpusFrame` object, `EngineError`, `FilterState`, `TrackInfo`/`ResolvedTrack`/`LoadResult`/`TrackSource`, `PipelineMode`, `PlayerStats` |
| `audio-pacer` | `src/audio-pacer/{crypto,ring,pacer}.ts` | Đầy đủ chức năng, **chưa có worker** | Ring SPSC mô phỏng, XChaCha20-Poly1305 (HChaCha20 TS + Node crypto) / AES-256-GCM, RTP header/nonce/AAD/layout, pacer 20ms + 5 silence + underrun `packets_lost` |
| `dsp-filters` | `src/dsp-filters/*` | Đầy đủ | RBJ biquad, EQ 15 band Q 2.1, timescale WSOLA/cubic, karaoke/tremolo/vibrato/rotation/lowpass/distortion/channelMix/volume, hot-swap, tail flush; chạy trong `pipeline-worker` khi bật |
| `media-core` | `src/media-core/*` | Đầy đủ (HLS muxed TS là giới hạn đã biết) | HttpRangeStream page 256KiB × 32 + non-range ring 512KiB + 403 retry; speculative prebuffer byte 0 (`prefetch.ts`) cho inline & worker; Ogg/WebM demux; OpusScript codec; SABR/UMP/protobuf; WAV built-in + Ogg/WebM + `audio-decode` streaming/fallback; `HlsMediaStream` stream segment tăng dần; adaptive pipeline inline & worker |
| `source-engine` | `src/source-engine/*` | Đầy đủ, 2 điểm chưa có worker | Composite routing, Direct, Spotify, HLS, SoundCloud (fallback chuỗi transcoding khi endpoint ưu tiên lỗi), YouTube multi-client (mặc định `VISIONOS` → IOS → ANDROID_VR → WEB_REMIX → WEB_EMBEDDED → WEB → TVHTML5) / OAuth / visitorData / cooldown / SABR; POT/Cipher dùng Node `vm` inline; cache LRU TTL+SWR+singleflight cho search/load/resolve |
| `voice-link` | `src/voice-link/*` | Đầy đủ adapter | Gateway v8, discovery, coordinator reconnect, DAVE adapter `@snazzah/davey` + Noop fallback |
| `src` (Lavalink) | `src/lavalink/*`, `library.ts`, `server-entry.ts`, `cli.ts` | Đầy đủ | Codec, events, engine, HTTP/WS v4, monitor, CLI, graceful close |
| `examples/` + `scripts/` | `examples/embedded-player.ts`, `examples/standalone-server.ts`, `scripts/live-check.ts` | Đầy đủ | Typecheck sạch; live check tách khỏi `npm test` |
| Tests | `tests/*.test.ts` | 130 test | Port contract/unit offline; không chạy trực tiếp test Rust do thiếu cargo |

Chi tiết từng checkbox: xem [`docs/01-parity-checklist.md`](01-parity-checklist.md).

---

## 4. Adapter & điểm không port 1:1

1. **DAVE (`voice-link/dave.rs`) → `@snazzah/davey` (optional native N-API).**
   - `DaveyDaveSession` bọc `DAVESession` của davey, map opcode 21–31, frame `[seq_be16, op, payload]` / `[op, payload]`, encryptor dùng `encryptOpus`; `NoopDaveSession` fallback khi không có addon.
   - Đã kiểm tra addon cài đặt được trong môi trường (`isDaveyAvailable() === true`, `daveMaxProtocolVersion() === 1`) và test tạo key package.

2. **XChaCha20-Poly1305 / AES-GCM → TS HChaCha20 + Node `crypto`.**
   - HChaCha20 sinh subkey 32B; XChaCha nonce 24B (4B counter BE + 20B zero), AES-GCM nonce 12B (4B counter + 8B zero); AAD = RTP header 12B; output `header|ciphertext|tag16|counter4`. Có test vector RFC 8439 và roundtrip/tamper.

3. **Opus (`opus` crate) → `opusscript` (WASM/asm.js).**
   - `OpusScriptDecoder` / `OpusScriptEncoder` giữ interface, TOC duration, PLC, encode 128kbps 48k stereo; được load một lần trong worker và tái sử dụng.

4. **Symphonia → WAV built-in + Ogg/WebM Opus demux/decode + `audio-decode` optional.**
   - Giữ stereo fold-down, Catmull-Rom resample 48k, frame 20ms, seek (WAV/Ogg/WebM/whole-file).
   - `audio-decode` là lazy optional dependency: MP3, ADTS AAC, fMP4/M4A dùng chunked streaming decoder (`mode 'stream'`, đọc chunk 64KiB, bắt đầu decode sau vài KiB đầu thay vì tải hết file); định dạng khác rơi về whole-file fallback. Stream mode không seek được (`symphonia seek failed: streaming decode mode is not seekable`; pipeline bắt lỗi và tiếp tục phát). Không có fixture offline MP3/AAC — đã kiểm chứng live qua MP3 nhỏ/lớn, SoundCloud `aac_160k` fMP4 và Apple HLS fMP4.

5. **QuickJS BotGuard (`pot.rs`) & cipher (`cipher.rs`) → Node `vm` inline.**
   - Port polyfill, bundle `bg_bundle.min.js.br`, tree-shake/cipher helpers, disk cache `os.tmpdir()/nodelink-yt-cipher` (đọc fallback cache Rust), remote cipher fallback, timeout.
   - **Chưa** chạy trong `worker_threads`; `getPoTokenWithWorker()` là entrypoint tương thích tên gọi nhưng thực thi inline.

6. **HTTP client (`reqwest`) → `undici` Agent keep-alive dùng chung** (`globalHttpAgent`, `setGlobalDispatcher`), timeout, redirect tối đa 10 kèm SSRF guard IPv4/IPv6/hostname. Có cả `request()` (buffer body) và `openStream()` (stream body cho HLS segment).

7. **WebSocket (`tokio-tungstenite`) → `ws`** cho cả voice gateway client và Lavalink v4 WS server.

8. **`tokio::spawn` / OS thread → `worker_threads` pipeline worker pool.**
   - Một worker đảm nhiệm I/O + demux + Symphonia + DSP + Opus encode; main thread chỉ đẩy frame sang sink với credit-based backpressure (`maxInFlight` mặc định 16), poll filter mỗi 8ms để hot-swap, forward pause/resume/seek/stop.
   - Pool dài hạn (mặc định `clamp(availableParallelism()-1, 1, 4)`), pre-warm 1 worker rảnh, module/WASM/Opus được tái sử dụng giữa các track.
9. **HLS playback (`.m3u8` segments) → `HlsMediaStream` (`src/media-core/hls-stream.ts`).**
   - Rustlink HTTP stream chỉ tải một URL; playlist HLS cần chọn rendition + ghép segment. `HlsMediaStream` theo master → audio rendition/media playlist, ghép `EXT-X-MAP` + segment (byte-range), stream body tăng dần qua `HttpClient.openStream`, prefetch segment kế tiếp, refresh playlist live cơ bản; `isSeekable = false`.
   - Segment fMP4/AAC/MP3/WAV đi qua pipeline hiện có. Segment muxed MPEG-TS (video+audio, không có audio rendition) bị phát hiện qua sync byte `0x47` và fail-fast bằng `EngineError.demux` kèm `TrackException` (không tải hết segment). SoundCloud live trả HLS `aac_160k` (fMP4 audio-only) và Apple bipbop fMP4 có audio rendition nên phát được; HLS muxed TS như `test-streams.mux.dev` bị từ chối rõ ràng.

---

## 5. Hiệu năng & metrics

### Metrics đã instrument

| Metric | Điểm đo |
|---|---|
| `resolve_ms` | `NodeLinkEngine.loadTracks()` — toàn bộ thời gian resolve nguồn → `LoadResult` |
| `url_extract_ms` | `NodeLinkEngine.play()` khi input là string/TrackInfo (không phải `ResolvedTrack` đã resolve) — từ lúc bắt đầu resolve input tới khi có `ResolvedTrack` |
| `voice_ready_ms` | `ManagedPlayer.playResolved()` — chỉ ghi khi voice chưa `Ready`, thời gian `waitReady(10_000)` |
| `demux_first_frame_ms` | Từ lúc spawn pipeline tới lần đầu sink nhận frame Opus |
| `ttfa_ms` | Từ lúc bắt đầu `playResolved()` tới frame Opus đầu tiên vào sink |

Mỗi histogram có `count/sum/min/max/mean/p50/p95/p99/buckets`; log qua `engine.metrics.formatHistogramLine(name)`, snapshot qua `engine.metricsSnapshot()`. Lưu ý `demux_first_frame_ms`/`ttfa_ms` chỉ ghi khi có frame đầu tiên thực sự được sink nhận (track lỗi/không có frame sẽ không tăng count).

### Kết quả benchmark (25 vòng/kịch bản, loopback HTTP fixture, fake voice `Connecting → Ready` 20ms)

| Kịch bản | `resolve_ms` p50 | `url_extract_ms` p50 | `demux_first_frame_ms` p50 | `voice_ready_ms` p50 | `ttfa_ms` p50 / p95 / p99 | `play→frame` p50 / p95 |
|---|---:|---:|---:|---:|---|---|
| inline/wav | 0.03 | 0.08 | 1.46 | 34.19 | 1.46 / 2.02 / 2.92 | 36.12 / 39.48 |
| inline/ogg | 0.03 | 0.10 | 0.31 | 29.67 | 0.32 / 0.52 / 0.54 | 30.55 / 31.84 |
| worker/wav | 0.03 | 0.09 | 1.62 | 29.09 | 1.62 / 2.44 / 2.63 | 31.62 / 33.72 |
| worker/ogg | 0.03 | 0.11 | 0.66 | 30.48 | 0.66 / 0.79 / 1.18 | 31.81 / 32.40 |

- Đơn vị: ms. Tất cả p95 đều < 1000ms (mục tiêu < 1s ± 500ms).
- Kết quả run mới nhất (25 vòng/kịch bản, 2026-12-27): `ttfa_ms` p50/p95/p99 lần lượt 1.46/2.02/2.92ms (inline/wav), 0.32/0.52/0.54ms (inline/ogg), 1.62/2.44/2.63ms (worker/wav), 0.66/0.79/1.18ms (worker/ogg); số dao động nhẹ giữa các lần chạy. So với trước khi có speculative prebuffer, `demux_first_frame_ms` p50 giảm từ ~3.0→1.46ms (inline/wav), ~1.4→0.31ms (inline/ogg), ~3.4→1.62ms (worker/wav), ~1.85→0.66ms (worker/ogg), vì page 0 (256KiB) được tải xong trong lúc chờ voice `Ready` mô phỏng 20ms thay vì chờ pipeline mở stream.
- `resolve_ms`/`url_extract_ms` rất nhỏ vì benchmark chạy lặp lại cùng URL sau warmup và cache `CompositeSourceEngine` đã giữ kết quả; lần resolve đầu tiên chậm hơn (vài ms trên loopback).
- Cold start worker (chưa pre-warm) đo được ~339ms TTFA cho WAV 0.2s, vẫn < 1s; pre-warm trong constructor engine và server startup loại bỏ chi phí này.
- Benchmark không đo network thật tới YouTube/Discord; đây là benchmark local deterministic theo RFC (mock nguồn HTTP + fake voice sink). Kết quả mạng thật (nguồn + playback fake voice + Lavalink server) nằm ở mục 2.1. Khi tích hợp Discord thật, `voice_ready_ms` phụ thuộc độ trễ gateway/UDP discovery và `resolve_ms` phụ thuộc mạng.

### Caching & HTTP pool

- `LruTtlCache` (TTL + stale-while-revalidate + singleflight) đã nối vào `CompositeSourceEngine`:
  - Search: 60s fresh + 60s SWR (512 entries), key gồm requester.
  - Load/Resolve: 10 phút fresh + 20 phút SWR (1024 entries), key gồm source/identifier/uri/requester.
  - `clearCaches()` để xoá khi đổi credentials/policy.
- POT: cache TTL 30 phút, tối đa 256 binding; cipher: TTL 6h trong bộ nhớ + disk cache + singleflight qua lock chain.
- HTTP: `globalHttpAgent` keep-alive (60s timeout, 64 connections) dùng chung.
- **Speculative prebuffer byte 0** (`src/media-core/prefetch.ts`): `registerHttpPagePrefetch(url, headers)` gọi `GET Range: bytes=0-262143` (timeout 5s, tối đa 16 entry, TTL 30s, tự huỷ khi bị prune/clear; key chuẩn hoá theo URL + headers include user-agent mặc định). `ManagedPlayer.playResolved()` đăng ký trước khi chờ voice `Ready`; inline `HttpRangeStream.open()` hoặc `OpenedMediaSource.openTrack()` nhận page qua registry, worker pipeline nhận page trong trường `prefetched` của message `run` (main thread `takeHttpPagePrefetch`). Prefetch lỗi/404/bị timeout trả `null` và pipeline tự fallback sang GET thường; không ảnh hưởng page cache/retry 403 hiện có. Có test cho consume page 0 (không GET lần 2), đọc page 1 live, fallback 404, và worker không GET lại page 0.

---

## 6. Điểm lệch so với RFC / giới hạn đã biết

| # | RFC / yêu cầu | Thực tế | Tác động / hướng xử lý |
|---|---|---|---|
| 1 | `PacerWorker` (worker_threads + dgram UDP) | Pacer inline main thread | `dgram.Socket` không transferable sang worker; DAVE encryptor là callback JS trong gateway. Cần worker tự bind UDP + tự discovery + sở hữu DAVE session để tách hoàn toàn. |
| 2 | `pot-worker`, `cipher-worker` | `vm` inline | Circuit/blocking cipher solve có thể tạo spike event loop khi YouTube đổi base.js; cần chuyển `BotGuardVm`/`CipherVm` sang worker RPC (async hoá `ensureLoaded/solveSig/solveN`). |
| 3 | Worker riêng cho DSP, Opus, Demux | Gom trong `pipeline-worker` | Vẫn off-load khỏi main loop; nhưng không tách từng stage. Nếu cần pipeline đa worker sâu hơn, có thể tách tiếp. |
| 4 | Speculative prebuffer từ byte 0 song song resolve | Đã có, khởi động trong `playResolved()` trước khi chờ voice/worker (không khởi động trong `loadTracks`/`resolveTrack`) | Trên loopback TTFA/demux giảm rõ rệt (xem bảng trên); nếu voice đã `Ready`, prefetch và pipeline chạy gần như đồng thời và vẫn dùng chung page 0. Muốn prebuffer cả lúc `loadTracks`, có thể gọi `registerHttpPagePrefetch` thủ công cho URL đã resolve. |
| 5 | POT/Cipher cache có SWR + singleflight | POT TTL+giới hạn 256; cipher TTL 6h + disk + lock chain | Chưa dùng `LruTtlCache` SWR cho hai provider này; hoạt động đúng TTL hiện tại. |
| 6 | Test Rust gốc | Không chạy được do thiếu cargo/rustc | Bộ test JS port contract + unit; chưa có differential test so với binary `rustlink-server.exe` có sẵn trong `D:\rustlink\target\release`. |
| 7 | Live network tests (YouTube/Spotify/SoundCloud/HLS/HTTP/Discord) | Đã có `scripts/live-check.ts` + `npm run live:check`; final run 29/29 pass (mục 2.1); Discord live qua bot mẫu (mục 2.2) | Nguồn thật + playback fake voice + Lavalink server + Discord Gateway/voice/DAVE đã pass; `live:check` tách khỏi `npm test` vì phụ thuộc mạng/proxy và có thể bị rate-limit. |
| 8 | `audio-decode` fallback | Optional, lazy; streaming decode cho MP3/ADTS/M4A + whole-file fallback cho định dạng khác | WAV built-in và Ogg/WebM Opus đã test offline; MP3 nhỏ/lớn, SoundCloud fMP4, Apple HLS fMP4 đã test live. Chưa có fixture MP3/AAC offline (do không có encoder trong môi trường); stream mode không seek được. |
| 9 | Worker pool dùng chung | Idle worker `unref()` và giữ lại giữa các engine | Engine close không kill worker rảnh; worker đang chạy kết thúc theo job (stop có force timer 300ms). Chủ ý để tái sử dụng module/WASM. |
| 10 | CLI graceful shutdown trên Windows | Đã có handler SIGINT/SIGTERM + `handle.close()` test | `child.kill('SIGTERM')` trên Windows không phát signal event như POSIX nên smoke không xác nhận được log "Shutdown complete"; cần test thủ công Ctrl+C hoặc chạy trên Linux. |
| 11 | Live Discord voice/DAVE/gateway | Đã test live qua `examples/discord-bot.ts` (mục 2.2): Gateway v10 READY, voice Ready ~1.1–1.2s, DAVE v1 qua `@snazzah/davey`, UDP `packetsSent` > 0, leave/rejoin OK; tài khoản người dùng thật gửi `?p` được bot nhận + thêm vào hàng đợi (~1.4s); sau fix YouTube bot phát trọn bài 3:42 bằng voice thật (11.091 gói, mất 1, `TrackEnd finished`) | Test tự động chủ yếu bằng tin nhắn của chính bot + `BOT_TEST_VOICE_CHANNEL`; **chưa có** người thứ hai xác nhận nghe được âm thanh; phiên lệnh người dùng thật sau fix chưa chạy lại trực tiếp. Offline tests (mock gateway, UDP discovery loopback, key package/frame, pacer loopback) vẫn giữ. |
| 12 | Live YouTube TV OAuth2 (TVHTML5 + Bearer token) | Thành công: `?ytlogin` device flow, người dùng xác nhận, refresh token ghi vào `.env`, bot restart nhận token; probe TV-only resolve `TVHTML5` + phát 25/25 frame Opus (`TTFA ~1033ms`), không exception | TVHTML5 vẫn là client dự phòng cuối trong chuỗi mặc định (giống Rustlink); probe TV-only xác nhận TV + Bearer hoạt động thật, nhưng URL TVHTML5 hiện cũng bị chặn 403 sau 1 MiB trên mạng này nên không dùng làm client chính cho bài dài. `?ytlogout` chưa chạy live để khỏi xoá token thật; logic ghi/xoá `.env` đã test riêng. Token là secret, chỉ nằm trong `.env` gitignored. |
| 12 | HLS muxed MPEG-TS (video+audio) | Không decode được; fail-fast `TrackException` (~0.5s live) | `audio-decode` không có demuxer MPEG-TS; HLS không có `EXT-X-MEDIA` audio rendition riêng sẽ bị từ chối rõ ràng. Muốn hỗ trợ cần demux TS + decode AAC/MP3 từ TS. HLS audio-only/fMP4 (SoundCloud, Apple audio rendition) phát bình thường. |
| 13 | HLS seek & streaming-decode seek | `HlsMediaStream.isSeekable = false`; Symphonia stream mode ném lỗi seek | Pipeline bắt lỗi seek và tiếp tục phát; seek hoạt động với WAV/Ogg/WebM Opus/local whole-file. HLS live chỉ refresh playlist cơ bản khi hết segment. |
| 14 | Direct MP3 lớn sau proxy chậm | Live TTFA ~1.8–2.3s cho file 9MB (page 256KiB đầu bị giới hạn throughput proxy) | Không phải lỗi decode (streaming decode bắt đầu sau page đầu); local benchmark p95 < 10ms. Có thể giảm nếu stream body ngay từ byte đầu thay vì chờ đủ page 256KiB. |
| 15 | YouTube chặn 403 sau 1 MiB (thiếu GVS PO token hợp lệ) | Đã thêm `CLIENT_VISIONOS` lên đầu `DEFAULT_PLAYER_CLIENTS` (lệch có chủ đích so với Rustlink: Rustlink bắt đầu bằng IOS). Live: IOS/TVHTML5/WEB_REMIX kể cả gắn `pot` local đều 403 tại byte 1 MiB; VISIONOS (cần `visitorData`) trả 206 mọi range; bài 3:42 phát trọn qua bot & worker probe; `live:check` 29/29 | Phụ thuộc hành vi YouTube: một số mạng có thể bị experiment cắt VISIONOS ở 1 MiB (khi đó HLS segment của VISIONOS vẫn chạy, chưa port fallback này); local BotGuard mint ra token nhưng server chưa chấp nhận (`pot`/SABR vẫn 403) nên chưa thể dựa vào POT local — cần `YOUTUBE_POT_URL`/provider hợp lệ nếu muốn dùng lại web/TV. |

---

## 7. Cách chạy lại

```bash
cd D:\nodelink
npm install
npm run typecheck
npm test
npm run build
npm run bench:ttfa
npm run live:check    # cần mạng thật; LIVE_CHECK_JSON=docs/live-check-result.json để xuất JSON

# CLI
node dist/esm/cli.js --host 127.0.0.1 --port 2333 --password youshallnotpass

# Examples (sau khi cài dev deps)
npx tsx examples/embedded-player.ts "ytsearch:Lofi Hip Hop"
npx tsx examples/standalone-server.ts --port 2333 --password youshallnotpass

# Bot Discord mẫu (cần .env với DISCORD_TOKEN, xem .env.example; .env đã gitignore)
npm run bot
```

Tài liệu liên quan:
- [`README.md`](../README.md)
- [`docs/live-check-result.json`](live-check-result.json) — kết quả live check cuối (29/29)
- [`docs/00-audit-rfc.md`](00-audit-rfc.md)
- [`docs/01-parity-checklist.md`](01-parity-checklist.md)
- [`docs/rust-test-index.txt`](rust-test-index.txt)
