/**
 * NodeLink public API: a Node.js/TypeScript port of Rustlink with full Lavalink v4
 * compatibility, usable both as an embeddable library and a standalone server.
 */
export * from './core-types/index.js';
export * from './cache.js';
export * from './metrics.js';
export * from './http/client.js';
export * from './dsp-filters/index.js';
export * from './audio-pacer/index.js';
export * from './source-engine/index.js';
export * from './voice-link/index.js';
export * from './lavalink/index.js';
export * from './library.js';
export * from './server-entry.js';

// media-core exports (PipelineMode type/value is already exported from core-types; re-export
// all non-conflicting media-core symbols explicitly so both entry points stay unambiguous).
export {
  OpusDemuxerFactory,
  OggOpusDemuxer,
  WebmOpusDemuxer,
  oggCrc32,
  buildOggOpusStream,
  opusPacketSamples48k,
  opusPacketDurationMs,
  OpusScriptDecoder,
  OpusScriptEncoder,
  LibOpusDecoder,
  LibOpusEncoder,
  opus_packet_samples_48k,
  opus_packet_duration_ms,
  PipelineTelemetry,
  producerSink,
  OpenedMediaSource,
  runPipelineBorrowed,
  MediaPipelineHandle,
  spawnTrackPipelineReusable,
  spawnTrackPipeline,
  spawnSourcePipeline,
  NO_SEEK,
  PART_MEDIA_HEADER,
  PART_MEDIA,
  PART_MEDIA_END,
  PART_NEXT_REQUEST_POLICY,
  PART_FORMAT_INIT_METADATA,
  PART_SABR_REDIRECT,
  PART_SABR_ERROR,
  PART_SABR_CONTEXT_UPDATE,
  PART_STREAM_PROTECTION_STATUS,
  PART_SABR_CONTEXT_SENDING_POLICY,
  MAX_BUFFERED_BYTES,
  MAX_EMPTY_RETRIES,
  ProtoReader,
  umpReadVarint,
  parseUmpParts,
  encodeUmpPart,
  encodeFormatId,
  decodeFormatId,
  parseMediaHeader,
  SabrState,
  patchWebmSegmentToUnknownSize,
  SabrMediaSource,
  PAGE_SIZE,
  MAX_CACHED_PAGES,
  NON_RANGE_RING_CAP,
  MemoryStream,
  LocalFileStream,
  isGooglevideoUrl,
  isHttpOpen403,
  parseContentRangeTotal,
  HttpRangeStream,
  HlsMediaStream,
  isHlsResolvedTrack,
  StreamReader,
  SymphoniaSource,
  convertToStereo,
  StereoCubicResampler,
  spawnTrackPipelineWorker,
  warmPipelineWorkerPool,
  RemotePipelineTelemetry,
  PREFETCH_PAGE_BYTES,
  isHttpMediaUrl,
  pagePrefetchKey,
  registerHttpPagePrefetch,
  takeHttpPagePrefetch,
  clearPagePrefetchCache,
} from './media-core/index.js';
export type {
  OpusDemuxerLike,
  OpusDemuxer,
  OpusFrameSink,
  FilterWatch,
  OpenedMediaSource as OpenedMediaSourceType,
  ReusablePipelineHandle,
  ProtoField,
  UmpPart,
  FormatIdProto,
  BufferedRange,
  MediaHeaderInfo,
  SabrFetchResult,
  MediaStream,
  HttpRangeStreamOptions,
  WorkerPipelineOptions,
  PipelineWorkerInit,
  PipelineWorkerRequest,
  PipelineWorkerMessage,
  PrefetchedPage,
  PagePrefetchHandle,
} from './media-core/index.js';
export { runPipeline } from './media-core/pipeline.js';
