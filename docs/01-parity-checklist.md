# NodeLink — Parity Checklist (theo dõi tiến độ)

Ký hiệu: `[x]` đã port + có test, `[~]` đã port một phần / adapter optional / chưa có worker riêng, `[ ]` chưa.

Cập nhật lần cuối: 2026-12-27 — 130 test JS pass, build ESM + CJS + types, benchmark TTFA pass (p95 < 1000ms), live check với mạng thật (`npm run live:check`) đã chạy và ghi kết quả trong `docs/02-port-report.md`; bot mẫu `examples/discord-bot.ts` đã test live Discord Gateway/voice/DAVE (mục 2.2).

## core-types
- [x] Hằng số audio + `OpusFrame`/`PcmFrame` + interface `AudioDecoder/AudioEncoder`
- [x] `EngineError` đủ biến thể + message prefix
- [x] Snowflake IDs (string/u64), VoiceStateUpdate/VoiceServerUpdate JSON
- [x] `FilterState` (epsilon 1e-4, bassboost, nightcore, passthrough eligible)
- [x] `TrackInfo`, `ResolvedTrack` (+client, sabr), `PlaylistData`, `LoadResult`, `TrackSource`
- [x] `PipelineMode`, `PlayerStats`

## audio-pacer
- [x] Ring 256, silence ×5, underrun/pause/flush, `packets_lost`, speaking callback
- [x] XChaCha20-Poly1305 rtpsize + AES-256-GCM rtpsize (nonce, AAD, output layout)
- [ ] `PacerWorker` (worker_threads + dgram UDP) — **chưa có**; pacer chạy inline (`setTimeout` deadline tuyệt đối + `dgram`, ring 256). Lý do: `dgram.Socket` không transferable sang worker và DAVE encryptor là callback JS trong voice gateway. Ghi rõ trong README/report.

## dsp-filters
- [x] Biquad RBJ + EQ 15 band (Q 2.1)
- [x] Timescale (speed/pitch/rate) WSOLA/cubic
- [x] Effects: karaoke, tremolo, vibrato, rotation, lowpass, distortion, channel mix, volume
- [x] `DspChain` hot-swap + tail flush
- [~] `DspWorker` riêng — DSP chạy trong `pipeline-worker` (worker_threads) cùng Opus/demux, không có worker độc lập

## media-core
- [x] `HttpStream` page 256KiB × 32, non-range ring 512KiB, 403 retry `[5s,4s]`; speculative prebuffer byte 0 (`prefetch.ts`: `registerHttpPagePrefetch`/`takeHttpPagePrefetch`/`HttpRangeStream.open({prefetched})`, worker nhận `prefetched` trong job) — có test consume + fallback + worker không GET lại page 0; HLS được loại khỏi prefetch byte-range (`isHlsResolvedTrack`)
- [x] `HlsMediaStream` (`hls-stream.ts`): master → audio rendition/media playlist, ghép `EXT-X-MAP` + segment, byte-range, stream segment tăng dần từ network (`HttpClient.openStream`, trả byte đầu tiên trước khi hết body), prefetch segment kế tiếp, refresh playlist live cơ bản — test mock (metadata, init+segments, streaming từng phần, live refresh, WAV-over-HLS qua pipeline, fail-fast muxed MPEG-TS); live Apple fMP4 + SoundCloud HLS phát được
- [~] HLS muxed MPEG-TS (video+audio trong cùng segment) không decode được — fail-fast bằng `EngineError.demux` kèm `TrackException`; cần demuxer MPEG-TS + decode AAC/MP3 từ TS nếu muốn hỗ trợ đầy đủ
- [x] Demuxer Ogg/Opus + WebM/EBML, lacing, Cues/SeekHead, granule seek, `buildOggOpusStream`
- [~] `OpusCodec`: TOC duration, encode 128kbps 48k stereo, decode_plc; worker hoá — codec dùng `opusscript`, chạy trong `pipeline-worker` (không có `opus-worker` riêng)
- [x] `SabrMediaSource`: UMP varint/parts, protobuf, part 20..59, redirect, protection status 3, WebM patch, 48MiB window
- [~] `symphonia_source`: probe, stereo fold-down, Catmull-Rom 48k, frame 20ms, seek; adapter `audio-decode` + WAV built-in — WAV/Ogg/WebM Opus test offline; streaming decode chunked cho MP3/ADTS AAC/fMP4 M4A (`mode 'stream'`) đã chạy live (MP3 nhỏ/lớn, SoundCloud fMP4, Apple HLS fMP4) nhưng chưa có fixture offline cho MP3/AAC; stream mode không seek được; định dạng khác dùng whole-file fallback qua `audio-decode`
- [x] `Pipeline`: passthrough/DSP hot-swap, backpressure, telemetry (+ `pipeline-worker` / worker pool, hot-swap/pause/seek/stop)

## source-engine
- [x] `util`: SSRF guard (IPv4/IPv6/hostname), redirect tối đa 10, parse URL, percent encode/decode, relative URL, infer format, duration, thumbnail
- [x] `CompositeSourceEngine`: routing order, restricted/unrestricted, `resolveTrack`; LRU cache TTL + SWR + singleflight cho search/load/resolve (có test coalesce/requester/clear)
- [x] `DirectSource`: local path/file://, HEAD probe + Range fallback, ICY/stream/seekable
- [x] `SpotifySource`: URL parse, embed `__NEXT_DATA__`, collection, mirrorToYouTube (mock fixture)
- [x] `HlsSource`: master/media parse, variants/audio renditions, resolve ≤4 hops, VOD/stream
- [x] `SoundCloudSource`: client_id discovery, resolve, playlist, transcoding priority, search, resolve_track (mock server); fallback qua danh sách transcoding đã xếp hạng khi endpoint ưu tiên trả lỗi (live: `audio/mpegurl abr_sq` 404 → `aac_160k` HLS) + test 404 fallback/all-fail
- [~] `PoTokenProvider`: static → HTTP → local BotGuard; TTL/cache 256; `integrity_token_ttl`; append pot — static/HTTP/TTL/append/integrity có test; BotGuard local dùng Node `vm` inline, **chưa có `pot-worker.ts`**; live 27/12/2026: local BotGuard mint ra token (~1.5s, dài 120 ký tự) nhưng URL WEB_REMIX gắn `pot` visitor-bound vẫn bị googlevideo trả 403 sau 1 MiB và SABR trả 403 `rn=0` — token local chưa được server chấp nhận, nên live dùng `VISIONOS` (không cần PO token)
- [~] `LocalCipherSolver`: disk cache, minimal tree-shake, sig/n solver, remote fallback, worker — port đầy đủ + helper tests; solver dùng `vm` inline, **chưa có `cipher-worker.ts`**; test live base.js cần mạng
- [x] `YouTubeSource`: clients `VISIONOS` (mặc định đầu tiên)/IOS/ANDROID_VR/WEB_REMIX/WEB_EMBEDDED/WEB/TV, cooldown 429/bot-check, oEmbed, OAuth device, visitorData, parse player/search/playlist, ciphered + SABR candidate, cache — test mock offline (fallback chain VISIONOS → IOS → ANDROID_VR); live check 29/29: ytsearch, video `Me at the zoo`, Spotify→YouTube mirror; live OAuth TV: `?ytlogin` lấy token thật, probe TV-only resolve `TVHTML5` + phát 25/25 frame Opus, không exception; **fix 403 sau 1 MiB**: IOS/TV/WEB_REMIX (kể cả có `pot` local) bị googlevideo chặn từ byte 1.048.576, còn `VISIONOS` (cần visitorData) trả 206 cho mọi range — probe worker phát trọn bài 3:42 HEPIHEPI **11.101/11.101 frame Opus non-silence** (3.606.405 byte), `TrackEnd finished`, không exception; vẫn có thể bị rate-limit/experiment theo thời điểm

## voice-link
- [x] Types/state/config/telemetry; `build_voice_ws_url`
- [x] Discovery 74-byte request/response + UDP loopback
- [x] NoopDaveSession + DaveyDaveSession (`@snazzah/davey`) + frame format — live qua bot mẫu: `daveProtocolVersion=1` (không rơi về Noop)
- [x] Gateway: Identify/Ready/SelectProtocol/SessionDescription/heartbeat/ACK, DAVE 21..31 (adapter davey), cleanup — handshake mock + pacer loopback test; live qua bot mẫu: voice Ready ~1.1–1.2s, `dave_protocol_version=1`, `aead_xchacha20_poly1305_rtpsize`, UDP packetsSent > 0
- [x] Connection coordinator: creds, reconnect, paused persistence, producer + flush, loopback test; live leave/rejoin qua bot mẫu

## lavalink (src)
- [x] Codec v1/v2/v3 + position
- [x] Events JSON + `track_to_lavalink_json` + `filter_state_from_lavalink_json`
- [x] `NodeLinkEngine`: managed players, monitor 1s, update 5s, stats 60s, stuck 10s, events buffer 512
- [x] HTTP server: auth, `/version`, `/v4/info`, `/v4/stats`, `/v4/loadtracks`, `/v4/decodetrack(s)`, sessions/players, header 256KiB (`maxHeaderSize`), body 16MiB, keep-alive
- [x] WS `/v4/websocket` + `/`: ready, events, ping/pong, user-id
- [x] CLI + `startNodeLinkServer` graceful shutdown — CLI smoke `/version`, `/v4/info`, auth; `handle.close()` test
- [x] Library `createNodeLink`

## Hiệu năng & đóng gói
- [~] LRU TTL + SWR + singleflight caches — đã áp dụng + test cho search/load/resolve ở `CompositeSourceEngine`; cipher có in-memory TTL 6h + disk cache; POT có TTL 30m + giới hạn 256 (chưa có SWR/singleflight cho cipher/POT)
- [x] Metrics histograms + p50/p95/p99 (`resolve_ms`, `url_extract_ms`, `demux_first_frame_ms`, `voice_ready_ms`, `ttfa_ms`)
- [~] Worker threads: `pipeline-worker` + pool đã xử lý source I/O + demux + Symphonia + DSP + Opus encoder; **chưa có worker riêng cho Pot, Cipher, Pacer** (và không tách Dsp/Opus/Demux thành worker độc lập)
- [x] Benchmark TTFA (mock local HTTP WAV + Ogg Opus, inline + worker) + báo cáo histogram p50/p95/p99 — `npm run bench:ttfa`, p95 < 1000ms; prebuffer byte 0 giảm `demux_first_frame_ms` p50 còn ~0.31–1.62ms
- [x] Live check (`npm run live:check`, tách khỏi `npm test`): resolve YouTube/Spotify/SoundCloud/HLS/direct HTTP; phát thật qua `NodeLinkEngine` + fake voice (inline + worker, TTFA đo tới frame Opus non-silence đầu tiên); REST + WS Lavalink server thật (`/version`, `/v4/info`, `/v4/loadtracks`, `ready`, ping/pong, session players)
- [x] Live Discord voice/DAVE/gateway — test headless qua `examples/discord-bot.ts` + `BOT_TEST_VOICE_CHANNEL` (mục 2.2 trong `docs/02-port-report.md`): Gateway v10 READY, voice Ready ~1.1–1.2s, DAVE v1 bằng `@snazzah/davey`, pacer gửi UDP thật (`packetsSent` 90–11.091, `packetsLost` 0–1), leave/rejoin ổn định. Tài khoản người dùng thật đã gửi `?p em trong mắt anh hepihepi` và `?help`, bot nhận + trả lời thêm HEPIHEPI vào hàng đợi sau ~1.4s (phiên 15:48 ghi đúng lỗi 403 cũ). Sau fix `VISIONOS`: bot phát trọn bài 3:42, `TrackStart` 15:57:31 → `TrackEnd finished` 16:01:08, vị trí cuối 3:42, không exception, stderr rỗng. **Chưa có** người thứ hai xác nhận nghe được âm thanh; phiên lệnh người dùng thật sau fix chưa chạy lại trực tiếp.
- [x] Bot Discord mẫu (`examples/discord-bot.ts`, tiền tố `?`, Gateway/REST v10 tự viết bằng `ws`/`fetch` + `createNodeLink`, `.env.example`, script `npm run bot`) — test live các lệnh `?help`, `?join`, `?play`, `?pause`, `?resume`, `?volume`, `?seek`, `?skip`, `?stop`, `?queue`, `?nowplaying`, `?stats`, `?ping`, `?leave`, `?ytlogin`; auto-advance chờ ring drain để không cắt đuôi bài; YouTube TV (TVHTML5) OAuth2 device login + lưu token vào `.env` + `?ytlogout` (live: device code OK, người dùng xác nhận Google, token lưu vào `.env`, bot restart nhận token, probe TV-only resolve + phát 25/25 frame Opus non-silence, TTFA ~1033ms; `?ytlogout` implement + test ghi/xoá `.env` riêng, chưa chạy live trên token thật); fix 403 sau 1 MiB bằng `CLIENT_VISIONOS` (live lại toàn bộ bài HEPIHEPI qua bot OK)
- [x] Build dual ESM + CJS + types; smoke import cả hai + worker pipeline ở cả ESM và CJS
- [x] `examples/embedded-player.ts`, `examples/standalone-server.ts`, `examples/discord-bot.ts`, `scripts/live-check.ts`, `README.md`, `LICENSE`
- [x] Tests: 130 tests / 8 file pass (core-contracts 13, dsp-pacer 23, media-core 25, source-engine 19, voice-link 13, lavalink 24, server-codec 7, worker-pipeline 6)
