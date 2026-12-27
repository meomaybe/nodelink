import { EngineError, errorMessage } from '../core-types/error.js';
import type { OpusFrame } from '../core-types/audio.js';
import { opusFrameNew } from '../core-types/audio.js';
import { opusPacketDurationMs, opusPacketSamples48k } from './opus-codec.js';
import { StreamReader, type MediaStream } from './stream.js';

/** Common async interface implemented by Ogg and WebM native Opus demuxers. */
export interface OpusDemuxerLike {
  nextFrame(): Promise<OpusFrame | null>;
  seekMs(targetMs: number): Promise<number>;
  positionMs(): number;
  preSkipSamples(): number;
  close(): Promise<void>;
}

export type OpusDemuxer = OggOpusDemuxer | WebmOpusDemuxer;

type DemuxKind = 'ogg' | 'webm';

export class OpusDemuxerFactory {
  /**
   * Probes stream magic bytes (and optional container hint) and opens a native Opus demuxer.
   * Mirrors Rustlink's `OpusDemuxer::open`.
   */
  static async open(stream: MediaStream, containerHint?: string | null): Promise<OpusDemuxer> {
    return OpusDemuxerFactory.openWithReader(new StreamReader(stream), containerHint);
  }

  /** Opens from an existing `StreamReader` (keeps already-buffered bytes intact for non-seekable streams). */
  static async openWithReader(
    reader: StreamReader,
    containerHint?: string | null,
  ): Promise<OpusDemuxer> {
    const magic = await reader.readUpTo(4);
    reader.unreadBuffered(magic.length);
    if (magic.length >= 4 && magic[0] === 0x4f && magic[1] === 0x67 && magic[2] === 0x67 && magic[3] === 0x53) {
      return OggOpusDemuxer.openWithReader(reader);
    }
    if (
      magic.length >= 4 &&
      magic[0] === 0x1a &&
      magic[1] === 0x45 &&
      magic[2] === 0xdf &&
      magic[3] === 0xa3
    ) {
      return WebmOpusDemuxer.openWithReader(reader);
    }
    if (containerHint) {
      const lower = containerHint.toLowerCase();
      if (lower.includes('ogg') || lower.includes('opus')) return OggOpusDemuxer.openWithReader(reader);
      if (lower.includes('webm') || lower.includes('matroska') || lower.includes('mkv')) {
        return WebmOpusDemuxer.openWithReader(reader);
      }
    }
    throw EngineError.demux('stream is neither Ogg Opus nor WebM/EBML');
  }
}

// ============================================================================
// Ogg Opus Demuxer (RFC 3533 / RFC 7845)
// ============================================================================

interface OggPage {
  headerType: number;
  granulePos: bigint;
  serial: number;
  segmentTable: Uint8Array;
  payload: Uint8Array;
}

const OGG_UNSET_GRANULE = 0xffffffffffffffffn;
const OGG_MAGIC = new Uint8Array([0x4f, 0x67, 0x67, 0x53]); // "OggS"

/** Native zero-copy Ogg Opus demuxer. */
export class OggOpusDemuxer implements OpusDemuxerLike {
  private channels = 2;
  private preSkip = 0;
  private dataStartOffset = 0;
  private readonly pendingPackets: Uint8Array[] = [];
  private partialPacket: number[] = [];
  private position = 0;
  private eos = false;

  private constructor(private readonly reader: StreamReader) {}

  static async open(stream: MediaStream): Promise<OggOpusDemuxer> {
    return OggOpusDemuxer.openWithReader(new StreamReader(stream));
  }

  static async openWithReader(reader: StreamReader): Promise<OggOpusDemuxer> {
    const demux = new OggOpusDemuxer(reader);

    // Packet 1: OpusHead
    const head = await demux.readNextRawPacket();
    if (!head) throw EngineError.demux('unexpected EOF before OpusHead');
    if (head.length < 19 || !matchesAscii(head, 0, 'OpusHead')) {
      throw EngineError.demux('missing OpusHead magic in Ogg BOS');
    }
    const version = head[8]!;
    if ((version & 0xf0) !== 0) {
      throw EngineError.demux(`unsupported OpusHead version: ${version}`);
    }
    const channels = head[9]!;
    if (channels === 0 || channels > 2) {
      throw EngineError.demux(`unsupported Ogg Opus channel count for Discord: ${channels}`);
    }
    demux.channels = channels;
    demux.preSkip = head[10]! | (head[11]! << 8);

    // Packet 2: OpusTags
    const tags = await demux.readNextRawPacket();
    if (!tags) throw EngineError.demux('unexpected EOF before OpusTags');
    if (tags.length < 8 || !matchesAscii(tags, 0, 'OpusTags')) {
      throw EngineError.demux('missing OpusTags header');
    }

    demux.dataStartOffset = demux.reader.position();
    demux.eos = false;
    return demux;
  }

  positionMs(): number {
    return this.position;
  }

  preSkipSamples(): number {
    return this.preSkip;
  }

  get channelCount(): number {
    return this.channels;
  }

  /** Reads the next complete Opus packet as an `OpusFrame`. */
  async nextFrame(): Promise<OpusFrame | null> {
    const pkt = await this.readNextRawPacket();
    if (!pkt) return null;
    const durationMs = opusPacketDurationMs(pkt);
    this.position += durationMs;
    return opusFrameNew(pkt, durationMs);
  }

  /** Seeks to `targetMs` using granule-position bisection on seekable streams. */
  async seekMs(targetMs: number): Promise<number> {
    if (!this.reader.seekable) throw EngineError.demux('Ogg Opus stream is not seekable');
    this.pendingPackets.length = 0;
    this.partialPacket = [];
    this.eos = false;

    if (targetMs === 0) {
      await this.reader.seek(this.dataStartOffset);
      this.position = 0;
      return 0;
    }

    const totalLen = this.reader.byteLength;
    if (totalLen === null) throw EngineError.demux('cannot seek Ogg without byte length');

    const targetGranule = BigInt(this.preSkip) + BigInt(Math.trunc((targetMs * 48000) / 1000));
    let lo = this.dataStartOffset;
    let hi = totalLen;

    for (let i = 0; i < 24; i++) {
      if (hi - lo <= 8192) break;
      const mid = Math.floor(lo + (hi - lo) / 2);
      await this.reader.seek(mid);
      if (!(await this.syncToOggs())) {
        hi = mid;
        continue;
      }
      const pageOffset = this.reader.position();
      const page = await this.readPageAtSync();
      if (!page) {
        hi = mid;
        continue;
      }
      if (page.granulePos === OGG_UNSET_GRANULE) {
        lo = this.reader.position();
        continue;
      }
      if (page.granulePos < targetGranule) {
        lo = pageOffset;
      } else {
        hi = pageOffset;
      }
    }

    await this.reader.seek(lo);
    await this.syncToOggs();

    for (;;) {
      const pageStart = this.reader.position();
      const page = await this.readPageAtSync();
      if (!page) break;
      if (page.granulePos !== OGG_UNSET_GRANULE && page.granulePos >= targetGranule) {
        await this.reader.seek(pageStart);
        const granule = page.granulePos;
        const pre = BigInt(this.preSkip);
        const prevSamples = granule > pre ? granule - pre - 960n : 0n;
        this.position = Number((prevSamples * 1000n) / 48000n);
        break;
      }
    }
    return this.position;
  }

  private async readNextRawPacket(): Promise<Uint8Array | null> {
    for (;;) {
      const pending = this.pendingPackets.shift();
      if (pending) return pending;
      if (this.eos) return null;
      if (!(await this.syncToOggs())) {
        this.eos = true;
        return null;
      }
      const page = await this.readPageAtSync();
      if (!page) {
        this.eos = true;
        return null;
      }
      // If page is not a continuation, discard any stale partial packet (e.g. after seek).
      if ((page.headerType & 0x01) === 0) this.partialPacket = [];
      let offset = 0;
      for (let i = 0; i < page.segmentTable.length; i++) {
        const segLen = page.segmentTable[i]!;
        const end = offset + segLen;
        if (end > page.payload.length) throw EngineError.demux('corrupt Ogg segment length');
        for (let j = offset; j < end; j++) this.partialPacket.push(page.payload[j]!);
        offset = end;
        if (segLen < 255) {
          const completed = Uint8Array.from(this.partialPacket);
          this.partialPacket = [];
          this.pendingPackets.push(completed);
        }
      }
      if ((page.headerType & 0x04) !== 0) this.eos = true;
    }
  }

  private async syncToOggs(): Promise<boolean> {
    return this.reader.scanFor(OGG_MAGIC);
  }

  private async readPageAtSync(): Promise<OggPage | null> {
    const header = await readExactOrEof(this.reader, 27);
    if (!header) return null;
    if (!matchesAscii(header, 0, 'OggS')) throw EngineError.demux('expected OggS capture pattern');
    if (header[4] !== 0) throw EngineError.demux(`unsupported Ogg stream version ${header[4]}`);
    const headerType = header[5]!;
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const granulePos = view.getBigUint64(6, true);
    const serial = view.getUint32(14, true);
    const numSegments = header[26]!;

    const segmentTable = await this.reader.readExact(numSegments);
    if (!segmentTable) throw EngineError.io('unexpected EOF');
    let payloadLen = 0;
    for (let i = 0; i < segmentTable.length; i++) payloadLen += segmentTable[i]!;
    const payload = payloadLen > 0 ? await this.reader.readExact(payloadLen) : new Uint8Array(0);
    if (!payload) throw EngineError.io('unexpected EOF');

    return { headerType, granulePos, serial, segmentTable, payload };
  }

  async close(): Promise<void> {
    await this.reader.close();
  }
}

// ============================================================================
// WebM / Matroska Opus Demuxer
// ============================================================================

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POS = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_CODEC_DELAY = 0x56aa;
const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_TRACK = 0xf7;
const ID_CUE_CLUSTER_POSITION = 0xf1;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMECODE = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;

interface CueEntry {
  timeMs: number;
  clusterAbsOffset: number;
}

const dec = new TextDecoder('utf-8', { fatal: false });

/** Native zero-copy WebM / Matroska (`A_OPUS`) demuxer. */
export class WebmOpusDemuxer implements OpusDemuxerLike {
  private segmentDataStart = 0;
  private segmentEnd: number | null = null;
  private timecodeScaleNs = 1_000_000;
  private opusTrackNum = 0;
  private codecDelayNs = 0;
  private firstClusterOffset = 0;
  private currentClusterEnd: number | null = null;
  private currentClusterTimecode = 0;
  private cuesAbsOffset: number | null = null;
  private cues: CueEntry[] = [];
  private readonly pendingFrames: OpusFrame[] = [];
  private position = 0;

  private constructor(private readonly reader: StreamReader) {}

  static async open(stream: MediaStream): Promise<WebmOpusDemuxer> {
    return WebmOpusDemuxer.openWithReader(new StreamReader(stream));
  }

  static async openWithReader(reader: StreamReader): Promise<WebmOpusDemuxer> {
    // Expect EBML header element.
    const first = await readEbmlId(reader);
    if (!first) throw EngineError.demux('empty WebM stream');
    if (first.id !== ID_EBML) {
      throw EngineError.demux(`expected EBML header (0x1A45DFA3), got 0x${first.id.toString(16).toUpperCase()}`);
    }
    const ebmlSize = await readEbmlSize(reader);
    if (ebmlSize.unknown) throw EngineError.demux('EBML header cannot have unknown size');
    await reader.skip(ebmlSize.value);

    // Expect Segment element.
    const seg = await readEbmlId(reader);
    if (!seg) throw EngineError.demux('missing WebM Segment');
    if (seg.id !== ID_SEGMENT) {
      throw EngineError.demux(
        `expected WebM Segment (0x18538067), got 0x${seg.id.toString(16).toUpperCase()}`,
      );
    }
    const segSize = await readEbmlSize(reader);
    const demux = new WebmOpusDemuxer(reader);
    demux.segmentDataStart = reader.position();
    demux.segmentEnd = segSize.unknown ? null : demux.segmentDataStart + segSize.value;

    // Scan top-level Segment children until the first Cluster.
    for (;;) {
      if (demux.segmentEnd !== null && reader.position() >= demux.segmentEnd) break;
      const elemStart = reader.position();
      const child = await readEbmlId(reader);
      if (!child) break;
      const childSize = await readEbmlSize(reader);
      const childDataStart = reader.position();

      switch (child.id) {
        case ID_SEEK_HEAD:
          if (!childSize.unknown) await demux.parseSeekHead(childDataStart + childSize.value);
          break;
        case ID_INFO:
          if (!childSize.unknown) await demux.parseInfo(childDataStart + childSize.value);
          break;
        case ID_TRACKS:
          if (!childSize.unknown) await demux.parseTracks(childDataStart + childSize.value);
          break;
        case ID_CUES:
          if (!childSize.unknown) await demux.parseCues(childDataStart + childSize.value);
          break;
        case ID_CLUSTER:
          demux.firstClusterOffset = elemStart;
          demux.currentClusterEnd = childSize.unknown ? null : childDataStart + childSize.value;
          demux.currentClusterTimecode = 0;
          return demux.afterOpen();
        default:
          if (childSize.unknown) {
            throw EngineError.demux('unexpected unknown-size element before Cluster');
          }
          await reader.skip(childSize.value);
      }
    }
    return demux.afterOpen();
  }

  private afterOpen(): WebmOpusDemuxer {
    if (this.opusTrackNum === 0) throw EngineError.demux('no A_OPUS track found in WebM');
    return this;
  }

  positionMs(): number {
    return this.position;
  }

  preSkipSamples(): number {
    return Math.floor((this.codecDelayNs * 48000) / 1_000_000_000);
  }

  /** Reads the next raw `OpusFrame` from WebM Clusters. */
  async nextFrame(): Promise<OpusFrame | null> {
    for (;;) {
      const frame = this.pendingFrames.shift();
      if (frame) {
        this.position += frame.durationMs;
        return frame;
      }
      if (!(await this.advanceClusterStep())) return null;
    }
  }

  /** Seeks to `targetMs` using WebM Cues (if present or discoverable via SeekHead). */
  async seekMs(targetMs: number): Promise<number> {
    if (!this.reader.seekable) throw EngineError.demux('WebM stream is not seekable');
    this.pendingFrames.length = 0;

    if (targetMs === 0 && this.firstClusterOffset > 0) {
      await this.reader.seek(this.firstClusterOffset);
      this.currentClusterEnd = null;
      this.currentClusterTimecode = 0;
      this.position = 0;
      await this.enterNextCluster();
      return 0;
    }

    // Lazy-load Cues from SeekHead if Cues are located at end of file.
    if (this.cues.length === 0 && this.cuesAbsOffset !== null) {
      await this.reader.seek(this.cuesAbsOffset);
      const id = await readEbmlId(this.reader);
      if (id && id.id === ID_CUES) {
        const size = await readEbmlSize(this.reader);
        if (!size.unknown) {
          const end = this.reader.position() + size.value;
          await this.parseCues(end);
        }
      }
    }

    let targetClusterOff: number;
    let baseTimeMs: number;
    if (this.cues.length > 0) {
      // partition_point(c => c.timeMs <= targetMs) - 1 (saturating)
      let count = 0;
      while (count < this.cues.length && this.cues[count]!.timeMs <= targetMs) count++;
      const idx = Math.max(0, count - 1);
      targetClusterOff = this.cues[idx]!.clusterAbsOffset;
      baseTimeMs = this.cues[idx]!.timeMs;
    } else if (this.firstClusterOffset > 0) {
      targetClusterOff = this.firstClusterOffset;
      baseTimeMs = 0;
    } else {
      throw EngineError.demux('no Clusters or Cues available to seek');
    }

    await this.reader.seek(targetClusterOff);
    this.currentClusterEnd = null;
    this.currentClusterTimecode = 0;
    this.position = baseTimeMs;
    await this.enterNextCluster();

    // Skip blocks whose end time is <= target_ms.
    for (;;) {
      const frame = await this.nextFrame();
      if (!frame) break;
      if (this.position > targetMs) {
        this.position = Math.max(0, this.position - frame.durationMs);
        this.pendingFrames.unshift(frame);
        break;
      }
    }
    return this.position;
  }

  private async advanceClusterStep(): Promise<boolean> {
    for (;;) {
      const curPos = this.reader.position();
      if (this.currentClusterEnd !== null && curPos >= this.currentClusterEnd) {
        this.currentClusterEnd = null;
      }

      if (this.currentClusterEnd === null) {
        if (!(await this.enterNextCluster())) return false;
        continue;
      }

      const elem = await readEbmlId(this.reader);
      if (!elem) return false;
      const elemSize = await readEbmlSize(this.reader);
      if (elemSize.unknown) {
        if (elem.id === ID_CLUSTER) {
          this.currentClusterTimecode = 0;
          continue;
        }
        throw EngineError.demux('unknown element size inside WebM Cluster');
      }
      const dataEnd = this.reader.position() + elemSize.value;

      switch (elem.id) {
        case ID_CLUSTER_TIMECODE:
          this.currentClusterTimecode = Number(await readBeUint(this.reader, elemSize.value));
          break;
        case ID_SIMPLE_BLOCK: {
          const buf = await this.reader.readExact(elemSize.value);
          if (!buf) throw EngineError.io('unexpected EOF');
          this.parseBlockPayload(buf);
          if (this.pendingFrames.length > 0) return true;
          break;
        }
        case ID_BLOCK_GROUP:
          await this.parseBlockGroup(dataEnd);
          if (this.pendingFrames.length > 0) return true;
          break;
        case ID_CLUSTER:
          this.currentClusterEnd = dataEnd;
          this.currentClusterTimecode = 0;
          break;
        default:
          await this.reader.skip(elemSize.value);
      }
    }
  }

  private async enterNextCluster(): Promise<boolean> {
    for (;;) {
      if (this.segmentEnd !== null && this.reader.position() >= this.segmentEnd) return false;
      const id = await readEbmlId(this.reader);
      if (!id) return false;
      const size = await readEbmlSize(this.reader);
      const dataStart = this.reader.position();
      if (id.id === ID_CLUSTER) {
        this.currentClusterEnd = size.unknown ? null : dataStart + size.value;
        this.currentClusterTimecode = 0;
        return true;
      }
      if (size.unknown) return false;
      await this.reader.skip(size.value);
    }
  }

  private async parseBlockGroup(groupEnd: number): Promise<void> {
    while (this.reader.position() < groupEnd) {
      const id = await readEbmlId(this.reader);
      if (!id) break;
      const size = await readEbmlSize(this.reader);
      if (size.unknown) break;
      if (id.id === ID_BLOCK) {
        const buf = await this.reader.readExact(size.value);
        if (!buf) throw EngineError.io('unexpected EOF');
        this.parseBlockPayload(buf);
      } else {
        await this.reader.skip(size.value);
      }
    }
  }

  private parseBlockPayload(data: Uint8Array): void {
    const vint = parseVintSlice(data);
    if (!vint) return;
    const [trackNum, hdrLen] = vint;
    if (trackNum !== this.opusTrackNum) return;
    if (data.length < hdrLen + 3) throw EngineError.demux('truncated WebM block header');
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const relTc = dv.getInt16(hdrLen, false);
    const flags = data[hdrLen + 2]!;
    const lacing = (flags >> 1) & 0x03;

    const blockTcMs = Math.max(
      0,
      Math.floor(((this.currentClusterTimecode + relTc) * this.timecodeScaleNs) / 1_000_000),
    );
    if (this.pendingFrames.length === 0 && blockTcMs > this.position) {
      this.position = blockTcMs;
    }

    const payload = data.subarray(hdrLen + 3);
    extractLacedFrames(payload, lacing, this.pendingFrames);
  }

  private async parseSeekHead(end: number): Promise<void> {
    while (this.reader.position() < end) {
      const id = await readEbmlId(this.reader);
      if (!id) break;
      const size = await readEbmlSize(this.reader);
      if (size.unknown) break;
      const subEnd = this.reader.position() + size.value;
      if (id.id === ID_SEEK) {
        let targetId: number | null = null;
        let targetPos: number | null = null;
        while (this.reader.position() < subEnd) {
          const sid = await readEbmlId(this.reader);
          if (!sid) break;
          const ssize = await readEbmlSize(this.reader);
          if (sid.id === ID_SEEK_ID) {
            targetId = Number(await readBeUint(this.reader, ssize.value)) >>> 0;
          } else if (sid.id === ID_SEEK_POS) {
            targetPos = Number(await readBeUint(this.reader, ssize.value));
          } else {
            await this.reader.skip(ssize.value);
          }
        }
        if (targetId === ID_CUES && targetPos !== null) {
          this.cuesAbsOffset = this.segmentDataStart + targetPos;
        }
      } else {
        await this.reader.skip(size.value);
      }
    }
  }

  private async parseInfo(end: number): Promise<void> {
    while (this.reader.position() < end) {
      const id = await readEbmlId(this.reader);
      if (!id) break;
      const size = await readEbmlSize(this.reader);
      if (size.unknown) break;
      if (id.id === ID_TIMECODE_SCALE) {
        this.timecodeScaleNs = Number(await readBeUint(this.reader, size.value));
      } else {
        await this.reader.skip(size.value);
      }
    }
  }

  private async parseTracks(end: number): Promise<void> {
    while (this.reader.position() < end) {
      const id = await readEbmlId(this.reader);
      if (!id) break;
      const size = await readEbmlSize(this.reader);
      if (size.unknown) break;
      const entryEnd = this.reader.position() + size.value;
      if (id.id === ID_TRACK_ENTRY) {
        let trackNum = 0;
        let trackType = 0;
        let codecId = '';
        let codecDelay = 0;
        while (this.reader.position() < entryEnd) {
          const tid = await readEbmlId(this.reader);
          if (!tid) break;
          const tsize = await readEbmlSize(this.reader);
          switch (tid.id) {
            case ID_TRACK_NUMBER:
              trackNum = Number(await readBeUint(this.reader, tsize.value));
              break;
            case ID_TRACK_TYPE:
              trackType = Number(await readBeUint(this.reader, tsize.value));
              break;
            case ID_CODEC_ID: {
              const s = await this.reader.readExact(tsize.value);
              if (!s) throw EngineError.io('unexpected EOF');
              codecId = dec.decode(s).replace(/\0+$/, '');
              break;
            }
            case ID_CODEC_DELAY:
              codecDelay = Number(await readBeUint(this.reader, tsize.value));
              break;
            default:
              await this.reader.skip(tsize.value);
          }
        }
        if (trackType === 2 && codecId === 'A_OPUS' && this.opusTrackNum === 0) {
          this.opusTrackNum = trackNum;
          this.codecDelayNs = codecDelay;
        }
      } else {
        await this.reader.skip(size.value);
      }
    }
  }

  private async parseCues(end: number): Promise<void> {
    while (this.reader.position() < end) {
      const id = await readEbmlId(this.reader);
      if (!id) break;
      const size = await readEbmlSize(this.reader);
      if (size.unknown) break;
      const ptEnd = this.reader.position() + size.value;
      if (id.id === ID_CUE_POINT) {
        let cueTime: number | null = null;
        let cueClusterPos: number | null = null;
        let cueTrack: number | null = null;
        while (this.reader.position() < ptEnd) {
          const cid = await readEbmlId(this.reader);
          if (!cid) break;
          const csize = await readEbmlSize(this.reader);
          const cEnd = this.reader.position() + csize.value;
          if (cid.id === ID_CUE_TIME) {
            cueTime = Number(await readBeUint(this.reader, csize.value));
          } else if (cid.id === ID_CUE_TRACK_POSITIONS) {
            while (this.reader.position() < cEnd) {
              const pid = await readEbmlId(this.reader);
              if (!pid) break;
              const psize = await readEbmlSize(this.reader);
              if (pid.id === ID_CUE_TRACK) {
                cueTrack = Number(await readBeUint(this.reader, psize.value));
              } else if (pid.id === ID_CUE_CLUSTER_POSITION) {
                cueClusterPos = Number(await readBeUint(this.reader, psize.value));
              } else {
                await this.reader.skip(psize.value);
              }
            }
          } else {
            await this.reader.skip(csize.value);
          }
        }
        if (
          cueTime !== null &&
          cueClusterPos !== null &&
          (cueTrack === null || cueTrack === this.opusTrackNum)
        ) {
          const timeMs = Math.floor((cueTime * this.timecodeScaleNs) / 1_000_000);
          this.cues.push({
            timeMs,
            clusterAbsOffset: this.segmentDataStart + cueClusterPos,
          });
        }
      } else {
        await this.reader.skip(size.value);
      }
    }
    this.cues.sort((a, b) => a.timeMs - b.timeMs);
  }

  async close(): Promise<void> {
    await this.reader.close();
  }
}

function extractLacedFrames(payload: Uint8Array, lacing: number, out: OpusFrame[]): void {
  if (lacing === 0) {
    if (payload.length > 0) {
      const dur = opusPacketDurationMs(payload);
      out.push(opusFrameNew(payload.slice(), dur));
    }
    return;
  }
  if (payload.length === 0) throw EngineError.demux('empty laced WebM block');
  const numFrames = payload[0]! + 1;
  const rest = payload.subarray(1);

  if (lacing === 1) {
    // Xiph lacing.
    let pos = 0;
    const sizes: number[] = [];
    for (let i = 0; i < numFrames - 1; i++) {
      let sz = 0;
      for (;;) {
        if (pos >= rest.length) throw EngineError.demux('truncated Xiph lace');
        const b = rest[pos++]!;
        sz += b;
        if (b < 255) break;
      }
      sizes.push(sz);
    }
    for (const sz of sizes) {
      if (pos + sz > rest.length) throw EngineError.demux('Xiph laced frame out of bounds');
      const pkt = rest.subarray(pos, pos + sz);
      out.push(opusFrameNew(pkt.slice(), opusPacketDurationMs(pkt)));
      pos += sz;
    }
    if (pos <= rest.length) {
      const pkt = rest.subarray(pos);
      out.push(opusFrameNew(pkt.slice(), opusPacketDurationMs(pkt)));
    }
  } else if (lacing === 2) {
    // Fixed-size lacing.
    if (rest.length % numFrames !== 0) {
      throw EngineError.demux('invalid fixed-size WebM lacing');
    }
    const frameLen = rest.length / numFrames;
    for (let i = 0; i < numFrames; i++) {
      const pkt = rest.subarray(i * frameLen, (i + 1) * frameLen);
      out.push(opusFrameNew(pkt.slice(), opusPacketDurationMs(pkt)));
    }
  } else if (lacing === 3) {
    // EBML lacing.
    const first = parseVintSlice(rest);
    if (!first) throw EngineError.demux('truncated EBML lace size');
    const [firstSz, firstLen] = first;
    let pos = firstLen;
    const sizes: number[] = [firstSz];
    let prev = firstSz;
    for (let i = 1; i < numFrames - 1; i++) {
      const parsed = parseVintSlice(rest.subarray(pos));
      if (!parsed) throw EngineError.demux('truncated EBML lace delta');
      const [raw, len] = parsed;
      pos += len;
      const bias = 2 ** (7 * len - 1) - 1;
      prev += raw - bias;
      if (prev < 0) throw EngineError.demux('negative EBML lace size');
      sizes.push(prev);
    }
    for (const sz of sizes) {
      if (pos + sz > rest.length) throw EngineError.demux('EBML laced frame out of bounds');
      const pkt = rest.subarray(pos, pos + sz);
      out.push(opusFrameNew(pkt.slice(), opusPacketDurationMs(pkt)));
      pos += sz;
    }
    if (pos <= rest.length) {
      const pkt = rest.subarray(pos);
      out.push(opusFrameNew(pkt.slice(), opusPacketDurationMs(pkt)));
    }
  }
}

async function readExactOrEof(reader: StreamReader, n: number): Promise<Uint8Array | null> {
  const buf = await reader.readExact(n);
  return buf;
}

async function readEbmlId(reader: StreamReader): Promise<{ id: number; len: number } | null> {
  const b0 = await reader.readByte();
  if (b0 === null) return null;
  let lz = 0;
  for (let bit = 7; bit >= 0; bit--) {
    if ((b0 & (1 << bit)) !== 0) break;
    lz++;
  }
  if (lz > 3) throw EngineError.demux(`invalid EBML ID byte 0x${b0.toString(16).padStart(2, '0').toUpperCase()}`);
  let val = b0;
  for (let i = 0; i < lz; i++) {
    const b = await reader.readByte();
    if (b === null) throw EngineError.io('unexpected EOF');
    val = (val << 8) | b;
  }
  return { id: val >>> 0, len: lz + 1 };
}

async function readEbmlSize(reader: StreamReader): Promise<{ value: number; unknown: boolean }> {
  const b0 = await reader.readByte();
  if (b0 === null) throw EngineError.io('unexpected EOF');
  let lz = 0;
  for (let bit = 7; bit >= 0; bit--) {
    if ((b0 & (1 << bit)) !== 0) break;
    lz++;
  }
  if (lz > 7) throw EngineError.demux('invalid EBML size 0x00');
  const mask = lz === 7 ? 0 : 0xff >> (lz + 1);
  let val = b0 & mask;
  for (let i = 0; i < lz; i++) {
    const b = await reader.readByte();
    if (b === null) throw EngineError.io('unexpected EOF');
    val = val * 256 + b;
  }
  const allOnes = 2 ** (7 * (lz + 1)) - 1;
  return { value: val, unknown: val === allOnes };
}

function parseVintSlice(data: Uint8Array): [value: number, len: number] | null {
  if (data.length === 0) return null;
  const b0 = data[0]!;
  let lz = 0;
  for (let bit = 7; bit >= 0; bit--) {
    if ((b0 & (1 << bit)) !== 0) break;
    lz++;
  }
  if (lz > 7 || data.length < lz + 1) return null;
  const mask = lz === 7 ? 0 : 0xff >> (lz + 1);
  let val = b0 & mask;
  for (let i = 1; i <= lz; i++) val = val * 256 + data[i]!;
  return [val, lz + 1];
}

async function readBeUint(reader: StreamReader, len: number): Promise<bigint> {
  if (len > 8) throw EngineError.demux(`uint length too large: ${len}`);
  if (len === 0) return 0n;
  const buf = await reader.readExact(len);
  if (!buf) throw EngineError.io('unexpected EOF');
  let val = 0n;
  for (let i = 0; i < len; i++) val = (val << 8n) | BigInt(buf[i]!);
  return val;
}

function matchesAscii(buf: Uint8Array, offset: number, text: string): boolean {
  if (buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

// ============================================================================
// Synthetic Ogg Opus Builder (usable in tests and benchmarks)
// ============================================================================

function pushOggPage(
  out: number[],
  headerType: number,
  granulePos: bigint,
  serial: number,
  seq: number,
  packet: Uint8Array,
): void {
  const start = out.length;
  // "OggS"
  out.push(0x4f, 0x67, 0x67, 0x53, 0, headerType);
  let g = granulePos;
  for (let i = 0; i < 8; i++) {
    out.push(Number(g & 0xffn));
    g >>= 8n;
  }
  out.push(serial & 0xff, (serial >>> 8) & 0xff, (serial >>> 16) & 0xff, (serial >>> 24) & 0xff);
  out.push(seq & 0xff, (seq >>> 8) & 0xff, (seq >>> 16) & 0xff, (seq >>> 24) & 0xff);
  out.push(0, 0, 0, 0); // CRC placeholder

  const segments: number[] = [];
  let rem = packet.length;
  while (rem >= 255) {
    segments.push(255);
    rem -= 255;
  }
  segments.push(rem);
  out.push(segments.length);
  for (const s of segments) out.push(s);
  for (let i = 0; i < packet.length; i++) out.push(packet[i]!);

  const pageBytes = Uint8Array.from(out.slice(start));
  const crc = oggCrc32(pageBytes);
  out[start + 22] = crc & 0xff;
  out[start + 23] = (crc >>> 8) & 0xff;
  out[start + 24] = (crc >>> 16) & 0xff;
  out[start + 25] = (crc >>> 24) & 0xff;
}

export function oggCrc32(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    crc = (crc ^ (data[i]! << 24)) >>> 0;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80000000 ? (((crc << 1) ^ 0x04c11db7) >>> 0) : ((crc << 1) >>> 0);
    }
  }
  return crc >>> 0;
}

/** Builds a valid Ogg Opus stream from raw Opus packets (one packet per page). */
export function buildOggOpusStream(
  packets: ReadonlyArray<Uint8Array>,
  preSkip: number,
  channels: number,
): Uint8Array {
  const out: number[] = [];
  const serial = 0x12345678;
  let seq = 0;

  // 1. OpusHead
  const head: number[] = [];
  for (const ch of 'OpusHead') head.push(ch.charCodeAt(0));
  head.push(1, channels);
  head.push(preSkip & 0xff, (preSkip >>> 8) & 0xff);
  head.push(0x80, 0xbb, 0, 0); // 48000 LE
  head.push(0, 0, 0); // output gain i16 + mapping family
  pushOggPage(out, 0x02, 0n, serial, seq++, Uint8Array.from(head));

  // 2. OpusTags
  const tags: number[] = [];
  for (const ch of 'OpusTags') tags.push(ch.charCodeAt(0));
  const vendor = 'rust-media-core';
  tags.push(vendor.length & 0xff, (vendor.length >>> 8) & 0xff, (vendor.length >>> 16) & 0xff, (vendor.length >>> 24) & 0xff);
  for (const ch of vendor) tags.push(ch.charCodeAt(0));
  tags.push(0, 0, 0, 0);
  pushOggPage(out, 0x00, 0n, serial, seq++, Uint8Array.from(tags));

  // 3. Audio packets
  let granule = BigInt(preSkip);
  for (let idx = 0; idx < packets.length; idx++) {
    const pkt = packets[idx]!;
    granule += BigInt(opusPacketSamples48k(pkt));
    const headerType = idx + 1 === packets.length ? 0x04 : 0x00;
    pushOggPage(out, headerType, granule, serial, seq++, pkt);
  }
  return Uint8Array.from(out);
}

export { errorMessage };
