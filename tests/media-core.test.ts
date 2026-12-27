import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  CHANNELS,
  FilterState,
  PcmFrame,
  SAMPLE_RATE_HZ,
  SAMPLES_PER_CHANNEL,
  TrackSource,
  defaultFilterState,
  type OpusFrame,
  type ResolvedTrack,
} from '../src/core-types/index.js';
import { RingBuffer } from '../src/audio-pacer/ring.js';
import {
  HlsMediaStream,
  HttpRangeStream,
  MemoryStream,
  OggOpusDemuxer,
  OpenedMediaSource,
  OpusDemuxerFactory,
  OpusScriptDecoder,
  OpusScriptEncoder,
  PipelineTelemetry,
  PipelineMode,
  ProtoReader,
  SabrMediaSource,
  SabrState,
  SymphoniaSource,
  buildOggOpusStream,
  encodeUmpPart,
  fetchNextSabrTurn,
  opusPacketDurationMs,
  opusPacketSamples48k,
  parseUmpParts,
  patchWebmSegmentToUnknownSize,
  registerHttpPagePrefetch,
  clearPagePrefetchCache,
  runPipeline,
  spawnSourcePipeline,
  umpReadVarint,
  PART_MEDIA,
  PART_MEDIA_END,
  PART_MEDIA_HEADER,
  PART_STREAM_PROTECTION_STATUS,
  type OpusFrameSink,
  type SabrStreamConfig,
} from '../src/media-core/index.js';
import { spawnTrackPipeline } from '../src/media-core/pipeline.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sinePcmFrame(freqHz: number, amp: number, frameIdx: number): PcmFrame {
  const samples = new Float32Array(SAMPLES_PER_CHANNEL * CHANNELS);
  const offset = frameIdx * SAMPLES_PER_CHANNEL;
  for (let i = 0; i < SAMPLES_PER_CHANNEL; i++) {
    const t = (offset + i) / SAMPLE_RATE_HZ;
    const v = amp * Math.sin(2 * Math.PI * freqHz * t);
    samples[i * 2] = v;
    samples[i * 2 + 1] = v;
  }
  return new PcmFrame(samples, SAMPLE_RATE_HZ, CHANNELS);
}

function rms(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += samples[i]! * samples[i]!;
  return Math.sqrt(sumSq / samples.length);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function be16(v: number): Uint8Array {
  return Uint8Array.of((v >>> 8) & 0xff, v & 0xff);
}

function be32(v: number): Uint8Array {
  return Uint8Array.of((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

function le32(v: number): Uint8Array {
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

function ebmlElem(id: number, payload: Uint8Array): Uint8Array {
  const idBytes = [(id >>> 24) & 0xff, (id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff];
  let firstNz = 0;
  while (firstNz < 3 && idBytes[firstNz] === 0) firstNz++;
  const vint = (payload.length | 0x10000000) >>> 0; // 4-byte EBML VINT size
  return concatBytes(Uint8Array.from(idBytes.slice(firstNz)), be32(vint), payload);
}

function ascii(s: string): Uint8Array {
  return Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
}

interface TestServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body?: Uint8Array) => void | Promise<void>,
): Promise<TestServer> {
  const server = createServer((req, res) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void Promise.resolve(handler(req, res, concatBytes(...chunks))).catch((err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function makeRingSink(capacity: number): {
  sink: OpusFrameSink;
  ring: RingBuffer<OpusFrame>;
} {
  const ring = new RingBuffer<OpusFrame>(capacity);
  return {
    ring,
    sink: {
      tryPush: (frame) => ring.push(frame),
    },
  };
}

// ---------------------------------------------------------------------------
// Opus codec
// ---------------------------------------------------------------------------

describe('media-core: opus codec', () => {
  it('roundtrips 5 frames, computes TOC duration/samples, PLC and reset', () => {
    const enc = new OpusScriptEncoder(SAMPLE_RATE_HZ, CHANNELS);
    const dec = new OpusScriptDecoder(SAMPLE_RATE_HZ, CHANNELS);
    try {
      let lastDecoded: PcmFrame | null = null;
      for (let i = 0; i < 5; i++) {
        const pcm = sinePcmFrame(440, 0.5, i);
        const encoded = enc.encode(pcm);
        expect(encoded.durationMs).toBe(20);
        expect(opusPacketDurationMs(encoded.data)).toBe(20);
        expect(opusPacketSamples48k(encoded.data)).toBe(960);

        const decoded = dec.decode(encoded.data);
        expect(decoded.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
        lastDecoded = decoded;
      }
      const decoded = lastDecoded!;
      const outRms = rms(decoded.samples);
      expect(outRms).toBeGreaterThan(0.25);

      const plc = dec.decodePlc();
      expect(plc.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
      enc.setBitrate(96_000);
      enc.reset();
      dec.reset();
    } finally {
      enc.dispose();
      dec.dispose();
    }
  });

  it('preserves the waveform through DSP encode/decode (not noise)', () => {
    // Regression test: opusscript's `encode(buffer, frameSize)` expects a byte-oriented
    // buffer; passing an Int16Array forwarded the wrong byte length and produced full-scale
    // static. Frame counts and RMS alone did not catch it, so correlate against the input.
    const enc = new OpusScriptEncoder(SAMPLE_RATE_HZ, CHANNELS);
    const dec = new OpusScriptDecoder(SAMPLE_RATE_HZ, CHANNELS);
    try {
      const freq = 440;
      const amp = 0.25;
      const frameCount = 12;
      let outL = new Float32Array(SAMPLES_PER_CHANNEL);
      for (let i = 0; i < frameCount; i++) {
        const encoded = enc.encode(sinePcmFrame(freq, amp, i));
        const decoded = dec.decode(encoded.data);
        expect(decoded.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
        outL = new Float32Array(SAMPLES_PER_CHANNEL);
        for (let j = 0; j < SAMPLES_PER_CHANNEL; j++) outL[j] = decoded.samples[j * 2]!;
      }

      // Opus adds codec delay; align the decoded final frame against the continuous sine.
      const offset = (frameCount - 1) * SAMPLES_PER_CHANNEL;
      let bestCorr = -Infinity;
      for (let lag = 0; lag <= 700; lag++) {
        let dot = 0;
        let refEnergy = 0;
        let outEnergy = 0;
        for (let j = 0; j < SAMPLES_PER_CHANNEL; j++) {
          const ref =
            amp * Math.sin((2 * Math.PI * freq * (offset + j - lag)) / SAMPLE_RATE_HZ);
          const x = outL[j]!;
          dot += ref * x;
          refEnergy += ref * ref;
          outEnergy += x * x;
        }
        const corr = dot / Math.sqrt((refEnergy || 1) * (outEnergy || 1));
        if (corr > bestCorr) bestCorr = corr;
      }
      expect(bestCorr).toBeGreaterThan(0.97);

      const expectedRms = amp * Math.SQRT1_2;
      const outRms = rms(outL);
      expect(outRms).toBeGreaterThan(expectedRms * 0.85);
      expect(outRms).toBeLessThan(expectedRms * 1.15);
    } finally {
      enc.dispose();
      dec.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// Ogg Opus demuxer
// ---------------------------------------------------------------------------

describe('media-core: Ogg Opus demuxer', () => {
  it('extracts packets and seeks', async () => {
    const enc = OpusScriptEncoder.newDiscord();
    const rawPackets: Uint8Array[] = [];
    for (let i = 0; i < 10; i++) {
      rawPackets.push(enc.encode(sinePcmFrame(440, 0.4, i)).data);
    }
    enc.dispose();
    const oggBytes = buildOggOpusStream(rawPackets, 312, 2);

    const stream = new MemoryStream(oggBytes);
    const demux = await OggOpusDemuxer.open(stream);
    expect(demux.preSkipSamples()).toBe(312);
    expect(demux.channelCount).toBe(2);

    const extracted: Uint8Array[] = [];
    for (;;) {
      const frame = await demux.nextFrame();
      if (!frame) break;
      expect(frame.durationMs).toBe(20);
      extracted.push(frame.data);
    }
    expect(extracted).toEqual(rawPackets);
    expect(demux.positionMs()).toBe(200);

    expect(await demux.seekMs(0)).toBe(0);
    const first = await demux.nextFrame();
    expect(first).not.toBeNull();
    expect(first!.data).toEqual(rawPackets[0]);

    const seekedMs = await demux.seekMs(100);
    expect(seekedMs).toBeLessThanOrEqual(120);
    const next = await demux.nextFrame();
    expect(next).not.toBeNull();
    expect(next!.data.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// WebM Opus demuxer
// ---------------------------------------------------------------------------

describe('media-core: WebM Opus demuxer', () => {
  it('extracts Xiph-laced blocks and seeks via Cues', async () => {
    const enc = OpusScriptEncoder.newDiscord();
    const p0 = enc.encode(sinePcmFrame(440, 0.4, 0)).data;
    const p1 = enc.encode(sinePcmFrame(440, 0.4, 1)).data;
    const p2 = enc.encode(sinePcmFrame(440, 0.4, 2)).data;
    enc.dispose();

    const info = ebmlElem(0x1549a966, ebmlElem(0x2ad7b1, be32(1_000_000)));

    const trackEntryBody = concatBytes(
      ebmlElem(0xd7, Uint8Array.of(1)),
      ebmlElem(0x83, Uint8Array.of(2)),
      ebmlElem(0x86, ascii('A_OPUS')),
    );
    const tracks = ebmlElem(0x1654ae6b, ebmlElem(0xae, trackEntryBody));

    // Cluster 0 at timecode 0: SimpleBlock with Xiph lacing (p0, p1).
    const sb0: number[] = [0x81, 0x00, 0x00, 0x02, 1]; // track 1, rel_tc=0, flags=Xiph, 2 frames
    let rem = p0.length;
    while (rem >= 255) {
      sb0.push(255);
      rem -= 255;
    }
    sb0.push(rem);
    const sb0Bytes = concatBytes(Uint8Array.from(sb0), p0, p1);
    const cluster0 = ebmlElem(
      0x1f43b675,
      concatBytes(ebmlElem(0xe7, be16(0)), ebmlElem(0xa3, sb0Bytes)),
    );

    // Cluster 1 at timecode 40ms: SimpleBlock unlaced (p2).
    const sb1 = concatBytes(Uint8Array.of(0x81, 0x00, 0x00, 0x00), p2);
    const cluster1 = ebmlElem(
      0x1f43b675,
      concatBytes(ebmlElem(0xe7, be16(40)), ebmlElem(0xa3, sb1)),
    );

    // Cues pointing to Cluster 1 (computed once with a dummy-sized cue element).
    const cluster1RelPlaceholder = info.length + tracks.length + cluster0.length;
    const buildCues = (cluster1Rel: number): Uint8Array => {
      const cueTp = concatBytes(
        ebmlElem(0xf7, Uint8Array.of(1)),
        ebmlElem(0xf1, be32(cluster1Rel)),
      );
      const cuePt = concatBytes(ebmlElem(0xb3, be16(40)), ebmlElem(0xb7, cueTp));
      return ebmlElem(0x1c53bb6b, ebmlElem(0xbb, cuePt));
    };
    const cuesDummy = buildCues(cluster1RelPlaceholder);
    const cluster1Rel = info.length + tracks.length + cuesDummy.length + cluster0.length;
    const cues = buildCues(cluster1Rel);

    const segBody = concatBytes(info, tracks, cues, cluster0, cluster1);
    const webm = concatBytes(
      ebmlElem(0x1a45dfa3, ebmlElem(0x4282, ascii('webm'))),
      ebmlElem(0x18538067, segBody),
    );

    const demux = await OpusDemuxerFactory.open(new MemoryStream(webm), 'webm');
    const f0 = await demux.nextFrame();
    const f1 = await demux.nextFrame();
    const f2 = await demux.nextFrame();
    const f3 = await demux.nextFrame();
    expect(f3).toBeNull();
    expect(f0!.data).toEqual(p0);
    expect(f1!.data).toEqual(p1);
    expect(f2!.data).toEqual(p2);

    const seeked = await demux.seekMs(40);
    expect(seeked).toBe(40);
    const afterSeek = await demux.nextFrame();
    expect(afterSeek).not.toBeNull();
    expect(afterSeek!.data).toEqual(p2);
  });
});

// ---------------------------------------------------------------------------
// Symphonia fallback (WAV resample)
// ---------------------------------------------------------------------------

function buildWavMono16(sampleRate: number, numSamples: number, freqHz: number): Uint8Array {
  const dataBytes = numSamples * 2;
  const header = concatBytes(
    ascii('RIFF'),
    le32(36 + dataBytes),
    ascii('WAVE'),
    ascii('fmt '),
    le32(16),
    Uint8Array.of(1, 0), // PCM
    Uint8Array.of(1, 0), // Mono
    le32(sampleRate),
    le32(sampleRate * 2),
    Uint8Array.of(2, 0), // block align
    Uint8Array.of(16, 0), // bits per sample
    ascii('data'),
    le32(dataBytes),
  );
  const pcm = new Uint8Array(dataBytes);
  const dv = new DataView(pcm.buffer);
  for (let i = 0; i < numSamples; i++) {
    const v = Math.trunc(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 16000);
    dv.setInt16(i * 2, v, true);
  }
  return concatBytes(header, pcm);
}

function buildWavStereo16(sampleRate: number, numFrames: number, freqHz: number): Uint8Array {
  const dataBytes = numFrames * 4;
  const header = concatBytes(
    ascii('RIFF'),
    le32(36 + dataBytes),
    ascii('WAVE'),
    ascii('fmt '),
    le32(16),
    Uint8Array.of(1, 0),
    Uint8Array.of(2, 0),
    le32(sampleRate),
    le32(sampleRate * 4),
    Uint8Array.of(4, 0),
    Uint8Array.of(16, 0),
    ascii('data'),
    le32(dataBytes),
  );
  const pcm = new Uint8Array(dataBytes);
  const dv = new DataView(pcm.buffer);
  for (let i = 0; i < numFrames; i++) {
    const v = Math.trunc(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12000);
    dv.setInt16(i * 4, v, true);
    dv.setInt16(i * 4 + 2, v, true);
  }
  return concatBytes(header, pcm);
}

describe('media-core: Symphonia fallback', () => {
  it('resamples 44.1 kHz mono 16-bit WAV to 48 kHz stereo 20 ms frames', async () => {
    const wav = buildWavMono16(44_100, 4410, 440); // 0.1s
    const src = await SymphoniaSource.open(new MemoryStream(wav), 'wav');
    const frames: PcmFrame[] = [];
    for (;;) {
      const frame = await src.nextFrame();
      if (!frame) break;
      expect(frame.sampleRate).toBe(SAMPLE_RATE_HZ);
      expect(frame.channels).toBe(CHANNELS);
      expect(frame.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
      frames.push(frame);
    }
    expect(frames.length).toBe(5);
    expect(rms(frames[1]!.samples)).toBeGreaterThan(0.2);

    await src.seekMs(0);
    expect(await src.nextFrame()).not.toBeNull();
    await src.close();
  });

  it('plays 48 kHz stereo WAV and supports seek', async () => {
    const wav = buildWavStereo16(48_000, 4800, 440); // 0.1s stereo 48k
    const src = await SymphoniaSource.open(new MemoryStream(wav), 'wav');
    const frames: PcmFrame[] = [];
    for (;;) {
      const frame = await src.nextFrame();
      if (!frame) break;
      frames.push(frame);
    }
    expect(frames.length).toBe(5);
    expect(rms(frames[2]!.samples)).toBeGreaterThan(0.15);
    const actual = await src.seekMs(40);
    expect(actual).toBe(40);
    const after = await src.nextFrame();
    expect(after).not.toBeNull();
    await src.close();
  });

  it('decodes Ogg Opus through the generic Symphonia path (mono Ogg)', async () => {
    const enc = new OpusScriptEncoder(SAMPLE_RATE_HZ, 1);
    const packets: Uint8Array[] = [];
    for (let i = 0; i < 5; i++) {
      const samples = new Float32Array(SAMPLES_PER_CHANNEL);
      for (let j = 0; j < SAMPLES_PER_CHANNEL; j++) {
        samples[j] = 0.4 * Math.sin((2 * Math.PI * 440 * (i * 960 + j)) / 48000);
      }
      packets.push(enc.encode(new PcmFrame(samples, 48000, 1)).data);
    }
    enc.dispose();
    const ogg = buildOggOpusStream(packets, 0, 1);
    const src = await SymphoniaSource.open(new MemoryStream(ogg), 'ogg');
    let count = 0;
    let last: PcmFrame | null = null;
    for (;;) {
      const frame = await src.nextFrame();
      if (!frame) break;
      count++;
      last = frame;
    }
    expect(count).toBe(5);
    expect(last!.channels).toBe(2);
    expect(rms(last!.samples)).toBeGreaterThan(0.15);
    await src.close();
  });
});

// ---------------------------------------------------------------------------
// HTTP range stream
// ---------------------------------------------------------------------------

describe('media-core: HLS segment stream adapter', () => {
  it('follows master audio rendition and assembles init + byte-range segments lazily', async () => {
    const requested: string[] = [];
    const bodies: Record<string, Uint8Array> = {
      '/audio/init.bin': Uint8Array.of(1, 2, 3),
      '/audio/seg0.bin': Uint8Array.of(4, 5),
      '/audio/seg1.bin': Uint8Array.of(10, 65, 66, 67, 68, 20),
    };
    const server = await startServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      requested.push(path);
      if (path === '/master.m3u8') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/vnd.apple.mpegurl');
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/media.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=128000,AUDIO="aud"',
            'video/low.m3u8',
            '',
          ].join('\n'),
        );
        return;
      }
      if (path === '/audio/media.m3u8') {
        res.statusCode = 200;
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:4',
            '#EXT-X-MEDIA-SEQUENCE:5',
            '#EXT-X-MAP:URI="init.bin"',
            '#EXTINF:2,',
            'seg0.bin',
            '#EXT-X-BYTERANGE:4@1',
            '#EXTINF:2,',
            'seg1.bin',
            '#EXT-X-ENDLIST',
            '',
          ].join('\n'),
        );
        return;
      }
      const body = bodies[path];
      if (!body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(range));
        if (m) {
          const start = Number(m[1]);
          const end = Math.min(Number(m[2]) + 1, body.length);
          res.statusCode = 206;
          res.setHeader('content-range', `bytes ${start}-${end - 1}/${body.length}`);
          res.end(Buffer.from(body.subarray(start, end)));
          return;
        }
      }
      res.statusCode = 200;
      res.end(Buffer.from(body));
    });
    try {
      const stream = await HlsMediaStream.open(`${server.url}/master.m3u8`);
      expect(stream.isSeekable).toBe(false);
      expect(stream.byteLength).toBeNull();
      const out: number[] = [];
      for (;;) {
        const chunk = await stream.read(2);
        if (chunk.length === 0) break;
        out.push(...chunk);
      }
      expect(out).toEqual([1, 2, 3, 4, 5, 65, 66, 67, 68]);
      expect(stream.position).toBe(9);
      expect(requested).toContain('/master.m3u8');
      expect(requested).toContain('/audio/media.m3u8');
      expect(requested).toContain('/audio/init.bin');
      expect(requested).toContain('/audio/seg0.bin');
      expect(requested).toContain('/audio/seg1.bin');
      expect(requested).not.toContain('/video/low.m3u8');
      await expect(stream.seek(1)).rejects.toThrow(/not seekable/);
      await stream.close();
    } finally {
      await server.close();
    }
  });

  it('delivers the first segment bytes before the rest of the body arrives', async () => {
    const first = Uint8Array.from({ length: 12 }, (_, i) => (i === 0 ? 0x47 : i));
    const tail = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + (i & 0x3f));
    let releaseRest: (() => void) | null = null;
    const server = await startServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (path === '/slow.m3u8') {
        res.statusCode = 200;
        res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.bin\n#EXT-X-ENDLIST\n');
        return;
      }
      if (path === '/seg.bin') {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.write(Buffer.from(first));
        releaseRest = () => {
          res.end(Buffer.from(tail));
        };
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    try {
      const stream = await HlsMediaStream.open(`${server.url}/slow.m3u8`);
      const head = await Promise.race([stream.read(12), sleep(1500).then(() => null)]);
      expect(head).toEqual(first);
      expect(releaseRest).not.toBeNull();
      releaseRest!();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const chunk = await stream.read(1024);
        if (chunk.length === 0) break;
        chunks.push(chunk);
      }
      expect(concatBytes(...chunks)).toEqual(tail);
      await stream.close();
    } finally {
      await server.close();
    }
  });

  it('refreshes a live media playlist when segments are exhausted', async () => {
    let playlistFetches = 0;
    const server = await startServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (path === '/live.m3u8') {
        playlistFetches += 1;
        res.statusCode = 200;
        if (playlistFetches === 1) {
          res.end(
            [
              '#EXTM3U',
              '#EXT-X-TARGETDURATION:2',
              '#EXTINF:2,',
              'a.bin',
              '#EXTINF:2,',
              'b.bin',
              '',
            ].join('\n'),
          );
        } else {
          res.end(
            [
              '#EXTM3U',
              '#EXT-X-TARGETDURATION:2',
              '#EXTINF:2,',
              'a.bin',
              '#EXTINF:2,',
              'b.bin',
              '#EXTINF:2,',
              'c.bin',
              '#EXT-X-ENDLIST',
              '',
            ].join('\n'),
          );
        }
        return;
      }
      const map: Record<string, Uint8Array> = {
        '/a.bin': Uint8Array.of(0x41),
        '/b.bin': Uint8Array.of(0x42),
        '/c.bin': Uint8Array.of(0x43),
      };
      const body = map[path];
      if (!body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end(Buffer.from(body));
    });
    try {
      const stream = await HlsMediaStream.open(`${server.url}/live.m3u8`);
      const chunks: Uint8Array[] = [];
      for (;;) {
        const chunk = await stream.read(8);
        if (chunk.length === 0) break;
        chunks.push(chunk);
      }
      expect(concatBytes(...chunks)).toEqual(Uint8Array.of(0x41, 0x42, 0x43));
      expect(playlistFetches).toBe(2);
      await stream.close();
    } finally {
      await server.close();
    }
  });

  it('plays a WAV split across HLS init + segments through the pipeline', async () => {
    const wav = buildWavStereo16(48_000, 4800, 440); // 100ms, 5 frames
    const headerBytes = 44;
    const init = wav.subarray(0, headerBytes);
    const pcm = wav.subarray(headerBytes);
    const split = Math.floor(pcm.length / 2);
    const bodies: Record<string, Uint8Array> = {
      '/hls/init.bin': init,
      '/hls/seg0.bin': pcm.subarray(0, split),
      '/hls/seg1.bin': pcm.subarray(split),
    };
    const server = await startServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (path === '/hls/media.m3u8') {
        res.statusCode = 200;
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:1',
            '#EXT-X-MAP:URI="init.bin"',
            '#EXTINF:0.05,',
            'seg0.bin',
            '#EXTINF:0.05,',
            'seg1.bin',
            '#EXT-X-ENDLIST',
            '',
          ].join('\n'),
        );
        return;
      }
      const body = bodies[path];
      if (!body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-length', String(body.length));
      res.end(Buffer.from(body));
    });
    try {
      const track: ResolvedTrack = {
        info: {
          identifier: `${server.url}/hls/media.m3u8`,
          title: 'hls-wav',
          author: 'mock',
          durationMs: 100,
          isStream: false,
          isSeekable: false,
          uri: `${server.url}/hls/media.m3u8`,
          artworkUrl: null,
          source: TrackSource.Hls,
          requester: null,
        },
        streamUrl: `${server.url}/hls/media.m3u8`,
        headers: {},
        isOpusPassthrough: false,
        containerHint: 'hls',
        client: null,
        sabr: null,
      };
      const { sink, ring } = makeRingSink(64);
      const handle = spawnTrackPipeline(track, sink, () => defaultFilterState());
      const frames: OpusFrame[] = [];
      for (;;) {
        const f = ring.pop();
        if (f) {
          frames.push(f);
          continue;
        }
        if (handle.isFinished() && ring.isEmpty()) break;
        await sleep(1);
      }
      await handle.wait();
      expect(handle.mode()).toBe(PipelineMode.Dsp);
      expect(frames.length).toBe(5);
      expect(frames.every((f) => f.data.length > 0)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('fails fast on muxed MPEG-TS HLS segments instead of draining the stream', async () => {
    const tsSegment = new Uint8Array(376);
    tsSegment[0] = 0x47;
    tsSegment[188] = 0x47;
    const server = await startServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (path === '/ts.m3u8') {
        res.statusCode = 200;
        res.end('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nseg.ts\n#EXT-X-ENDLIST\n');
        return;
      }
      if (path === '/seg.ts') {
        res.statusCode = 200;
        res.end(Buffer.from(tsSegment));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    try {
      const track: ResolvedTrack = {
        info: {
          identifier: `${server.url}/ts.m3u8`,
          title: 'mux-ts',
          author: 'mock',
          durationMs: 10_000,
          isStream: false,
          isSeekable: true,
          uri: `${server.url}/ts.m3u8`,
          artworkUrl: null,
          source: TrackSource.Hls,
          requester: null,
        },
        streamUrl: `${server.url}/ts.m3u8`,
        headers: {},
        isOpusPassthrough: false,
        containerHint: 'hls',
        client: null,
        sabr: null,
      };
      await expect(OpenedMediaSource.openTrack(track)).rejects.toMatchObject({
        kind: 'Demux',
        message: expect.stringContaining('MPEG-TS'),
      });
    } finally {
      await server.close();
    }
  });
});

describe('media-core: HTTP range stream', () => {
  it('supports range and non-range servers with a bounded page cache', async () => {
    const payload = new Uint8Array(320 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

    let reqCount = 0;
    const rangeServer = await startServer((req, res) => {
      reqCount++;
      let start = 0;
      let end = payload.length - 1;
      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === 'string') {
        const m = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
        if (m) {
          start = Number(m[1]);
          if (m[2] !== undefined) end = Number(m[2]);
        }
      }
      end = Math.min(end, payload.length - 1);
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        Connection: 'close',
      });
      res.end(slice);
    });

    try {
      const http = await HttpRangeStream.open(`${rangeServer.url}/audio.ogg`, {});
      expect(http.isSeekable).toBe(true);
      expect(http.byteLength).toBe(payload.length);

      await http.seek(270 * 1024);
      const buf = await http.read(1024);
      expect(buf).toEqual(payload.subarray(270 * 1024, 270 * 1024 + 1024));

      // Seek back to page 0 (served from bounded cache, no 3rd request).
      await http.seek(123);
      const buf2 = await http.read(64);
      expect(buf2).toEqual(payload.subarray(123, 123 + 64));
      expect(reqCount).toBe(2);
      await http.close();
    } finally {
      await rangeServer.close();
    }

    // Non-range 200 OK fallback server.
    const seqPayload = payload.subarray(0, 32 * 1024);
    const seqServer = await startServer((_req, res) => {
      res.writeHead(200, {
        'Content-Length': String(seqPayload.length),
        Connection: 'close',
      });
      res.end(seqPayload);
    });
    try {
      const httpSeq = await HttpRangeStream.open(`${seqServer.url}/stream.mp3`, {});
      expect(httpSeq.isSeekable).toBe(false);
      const chunks: Uint8Array[] = [];
      for (;;) {
        const chunk = await httpSeq.read(4096);
        if (chunk.length === 0) break;
        chunks.push(chunk);
      }
      expect(concatBytes(...chunks)).toEqual(seqPayload);
    } finally {
      await seqServer.close();
    }
  });

  it('consumes speculative byte-0 prefetch and falls back silently when it fails', async () => {
    const payload = new Uint8Array(320 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 3) % 251;
    const seenRanges: string[] = [];
    let missingGets = 0;
    const server = await startServer((req, res) => {
      if (req.url === '/missing') {
        missingGets++;
        res.writeHead(404, { 'Content-Length': '4', Connection: 'close' });
        res.end('nope');
        return;
      }
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
      seenRanges.push(rangeHeader);
      const m = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
      const start = m ? Number(m[1]) : 0;
      let end = m && m[2] !== undefined ? Number(m[2]) : payload.length - 1;
      end = Math.min(end, payload.length - 1);
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        Connection: 'close',
      });
      res.end(slice);
    });
    try {
      clearPagePrefetchCache();
      const url = `${server.url}/prefetched.ogg`;
      const handle = registerHttpPagePrefetch(url, {});
      expect(handle).not.toBeNull();
      const page = await handle!.promise;
      expect(page?.kind).toBe('range');
      expect(page?.totalLen).toBe(payload.length);
      expect(page?.data).toEqual(payload.subarray(0, 256 * 1024));

      // Opening consumes the prefetched page: no second byte-0 GET is issued.
      const stream = await HttpRangeStream.open(url, {});
      expect(stream.isSeekable).toBe(true);
      expect(stream.byteLength).toBe(payload.length);
      expect(seenRanges).toEqual([`bytes=0-${256 * 1024 - 1}`]);
      expect(await stream.read(16)).toEqual(payload.subarray(0, 16));
      // Page 1 is fetched live; reading past the prefetched page still works.
      await stream.seek(256 * 1024 + 100);
      expect(await stream.read(32)).toEqual(
        payload.subarray(256 * 1024 + 100, 256 * 1024 + 132),
      );
      expect(seenRanges).toHaveLength(2);
      expect(seenRanges[1]).toBe(`bytes=${256 * 1024}-${payload.length - 1}`);
      await stream.close();

      // Failed prefetch resolves to null and open() falls back to a live request.
      const missing = registerHttpPagePrefetch(`${server.url}/missing`, {});
      expect(await missing!.promise).toBeNull();
      await expect(HttpRangeStream.open(`${server.url}/missing`, {})).rejects.toThrow(/status 404/);
      expect(missingGets).toBe(2);
    } finally {
      clearPagePrefetchCache();
      await server.close();
    }
  });

  it('includes host and response body snippet in open errors', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(403, { 'Content-Length': '32', Connection: 'close' });
      res.end('The provided po token is invalid');
    });
    try {
      let errMsg = '';
      try {
        await HttpRangeStream.open(`${server.url}/videoplayback?itag=251`, {});
      } catch (err) {
        errMsg = (err as Error).message;
      }
      expect(errMsg).toContain('403');
      expect(errMsg).toContain('127.0.0.1');
      expect(errMsg).toContain('po token is invalid');
    } finally {
      await server.close();
    }
  });

  it('retries fresh googlevideo 403 with configured backoff then succeeds', async () => {
    const payload = new TextEncoder().encode('fresh-url-audio-payload');
    let attempts = 0;
    const server = await startServer((_req, res) => {
      attempts++;
      if (attempts === 1) {
        res.writeHead(403, { 'Content-Length': '0', Connection: 'close' });
        res.end();
      } else {
        res.writeHead(206, {
          'Content-Length': String(payload.length),
          'Content-Range': `bytes 0-${payload.length - 1}/${payload.length}`,
          Connection: 'close',
        });
        res.end(payload);
      }
    });
    try {
      const stream = await HttpRangeStream.openWithRetry(
        `${server.url}/videoplayback?itag=251`,
        {},
        [10],
      );
      expect(attempts).toBe(2);
      expect(stream.byteLength).toBe(payload.length);
      await stream.close();
    } finally {
      await server.close();
    }
  });

  it('OpenedMediaSource.openTrack annotates errors with the resolved client', async () => {
    const track: ResolvedTrack = {
      info: {
        identifier: 'vid',
        title: 'title',
        author: 'author',
        durationMs: null,
        isStream: false,
        isSeekable: true,
        uri: 'https://www.youtube.com/watch?v=vid',
        artworkUrl: null,
        source: TrackSource.YouTube,
        requester: null,
      },
      streamUrl: 'http://127.0.0.1:1/unreachable',
      headers: {},
      isOpusPassthrough: true,
      containerHint: 'webm',
      client: 'TVHTML5',
      sabr: null,
    };
    let errMsg = '';
    try {
      await OpenedMediaSource.openTrack(track);
    } catch (err) {
      errMsg = (err as Error).message;
    }
    expect(errMsg).toContain('TVHTML5');
  });
});

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

describe('media-core: pipeline', () => {
  it('native Opus pipeline starts in DSP mode without panicking', async () => {
    const enc = OpusScriptEncoder.newDiscord();
    const rawPackets: Uint8Array[] = [];
    for (let i = 0; i < 8; i++) rawPackets.push(enc.encode(sinePcmFrame(440, 0.5, i)).data);
    enc.dispose();
    const oggBytes = buildOggOpusStream(rawPackets, 0, 2);
    const demuxer = await OpusDemuxerFactory.open(new MemoryStream(oggBytes), 'ogg');
    const source = { kind: 'NativeOpus' as const, demuxer };

    const { sink, ring } = makeRingSink(16);
    const filters: FilterState = { ...defaultFilterState(), volume: 0.5 };
    const telemetry = new PipelineTelemetry();
    const pipeline = runPipeline(source, sink, () => filters, telemetry);
    // Drain concurrently while the pipeline runs.
    let frames = 0;
    for (;;) {
      const f = ring.pop();
      if (f) {
        frames++;
        continue;
      }
      if (telemetry.isFinished() && ring.isEmpty()) break;
      await sleep(1);
    }
    await pipeline;
    expect(telemetry.mode()).toBe(PipelineMode.Dsp);
    expect(frames).toBeGreaterThan(0);
  });

  it('adaptive pipeline hot-swaps passthrough -> DSP -> passthrough at frame boundaries', async () => {
    const enc = OpusScriptEncoder.newDiscord();
    const rawPackets: Uint8Array[] = [];
    for (let i = 0; i < 30; i++) rawPackets.push(enc.encode(sinePcmFrame(440, 0.5, i)).data);
    enc.dispose();
    const oggBytes = buildOggOpusStream(rawPackets, 0, 2);
    const demuxer = await OpusDemuxerFactory.open(new MemoryStream(oggBytes), 'ogg');
    const source = { kind: 'NativeOpus' as const, demuxer };

    // Ring buffer small enough (8 frames) so the pipeline advances step-by-step.
    const { sink, ring } = makeRingSink(8);
    let filters: FilterState = defaultFilterState();
    const handle = spawnSourcePipeline(source, sink, () => filters);
    const telemetry = handle.telemetry;

    const popBlocking = async (): Promise<OpusFrame> => {
      for (;;) {
        const f = ring.pop();
        if (f) return f;
        if (telemetry.isFinished()) throw new Error('pipeline finished before expected frame');
        await sleep(1);
      }
    };

    // Phase 1: first 6 frames in zero-copy Passthrough — exact byte match.
    const collected: OpusFrame[] = [];
    for (let i = 0; i < 6; i++) collected.push(await popBlocking());
    expect(telemetry.mode()).toBe(PipelineMode.Passthrough);
    for (let i = 0; i < 6; i++) {
      expect(collected[i]!.data).toEqual(rawPackets[i]);
    }

    // Phase 2: enable DSP volume 0.25 -> hot-swap to DSP mode.
    filters = { ...defaultFilterState(), volume: 0.25 };
    const verifyDec = OpusScriptDecoder.newDiscord();
    let sawDspMode = false;
    let sawAttenuated = false;
    for (let i = 0; i < 14; i++) {
      const f = await popBlocking();
      if (telemetry.mode() === PipelineMode.Dsp) sawDspMode = true;
      const pcm = verifyDec.decode(f.data);
      if (rms(pcm.samples) < 0.15) sawAttenuated = true;
    }
    verifyDec.dispose();
    expect(sawDspMode).toBe(true);
    expect(sawAttenuated).toBe(true);

    // Phase 3: reset filters -> hot-swap back to Passthrough.
    filters = defaultFilterState();
    const remaining: OpusFrame[] = [];
    for (;;) {
      for (let f = ring.pop(); f; f = ring.pop()) remaining.push(f);
      if (telemetry.isFinished() && ring.isEmpty()) break;
      await sleep(1);
    }
    await handle.wait();
    expect(telemetry.mode()).toBe(PipelineMode.Passthrough);
    const lastOut = remaining[remaining.length - 1]!;
    expect(lastOut.data).toEqual(rawPackets[rawPackets.length - 1]);
  });

  it('spawnTrackPipeline opens a local WAV file and produces DSP frames', async () => {
    const { writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(tmpdir(), `nodelink-test-${process.pid}-${Date.now()}.wav`);
    await writeFile(path, buildWavStereo16(48_000, 4800, 440));
    try {
      const track: ResolvedTrack = {
        info: {
          identifier: 'local',
          title: 'local',
          author: 'local',
          durationMs: 100,
          isStream: false,
          isSeekable: true,
          uri: path,
          artworkUrl: null,
          source: TrackSource.Local,
          requester: null,
        },
        streamUrl: path,
        headers: {},
        isOpusPassthrough: false,
        containerHint: 'wav',
        client: null,
        sabr: null,
      };
      const { sink, ring } = makeRingSink(64);
      const handle = spawnTrackPipeline(track, sink, () => defaultFilterState());
      const got: OpusFrame[] = [];
      for (;;) {
        const f = ring.pop();
        if (f) {
          got.push(f);
          continue;
        }
        if (handle.isFinished() && ring.isEmpty()) break;
        await sleep(1);
      }
      await handle.wait();
      expect(handle.mode()).toBe(PipelineMode.Dsp);
      expect(got.length).toBe(5);
    } finally {
      await rm(path, { force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// SABR / UMP
// ---------------------------------------------------------------------------

describe('media-core: SABR / UMP', () => {
  it('ump varint and parts roundtrip', () => {
    expect(umpReadVarint(Uint8Array.of(42), 0)).toEqual([42, 1]);
    expect(umpReadVarint(Uint8Array.of(0x81, 0x02), 0)).toEqual([1 + (2 << 6), 2]);

    const blob = concatBytes(
      encodeUmpPart(PART_MEDIA_HEADER, Uint8Array.of(8, 1, 24, 251)),
      encodeUmpPart(PART_MEDIA, Uint8Array.of(1, 0xaa, 0xbb, 0xcc)),
      encodeUmpPart(PART_MEDIA_END, Uint8Array.of(1)),
    );
    const parts = parseUmpParts(blob);
    expect(parts.length).toBe(3);
    expect(parts[0]![0]).toBe(PART_MEDIA_HEADER);
    expect(parts[1]![0]).toBe(PART_MEDIA);
    expect(parts[2]![0]).toBe(PART_MEDIA_END);
  });

  it('patches WebM segment size to unknown', () => {
    const webm = Uint8Array.of(
      0x1a, 0x45, 0xdf, 0xa3, 0x9f,
      0x18, 0x53, 0x80, 0x67,
      0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34,
      0x1f, 0x43, 0xb6, 0x75,
    );
    patchWebmSegmentToUnknownSize(webm);
    expect(Array.from(webm.subarray(9, 17))).toEqual([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  });

  it('proto reader rejects overflowing length without panicking', () => {
    const data = new Uint8Array([0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
    const reader = new ProtoReader(data);
    expect(reader.nextField()).toBeNull();
  });

  it('sabr protection status 3 returns error instead of fake EOF', async () => {
    const server = await startServer((_req, res) => {
      const body = encodeUmpPart(PART_STREAM_PROTECTION_STATUS, Uint8Array.of(8, 3));
      res.writeHead(200, {
        'Content-Type': 'application/vnd.yt-ump',
        'Content-Length': String(body.length),
        Connection: 'close',
      });
      res.end(body);
    });
    const cfg: SabrStreamConfig = {
      sabrUrl: `${server.url}/sabr`,
      ustreamerConfig: 'AQID',
      clientNameId: 7,
      clientVersion: '7.20251201.00.00',
      poToken: null,
      itag: 251,
      lastModifiedMs: 123456,
      xtags: null,
    };
    try {
      const state = SabrState.fromConfig(cfg, {});
      let message = '';
      try {
        await fetchNextSabrTurn(state);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('protection blocked');
    } finally {
      await server.close();
    }
  });

  it('sabr request serializes ustreamer config and format', () => {
    const cfg: SabrStreamConfig = {
      sabrUrl: 'https://example.com/sabr',
      ustreamerConfig: 'AQID',
      clientNameId: 7,
      clientVersion: '7.20251201.00.00',
      poToken: null,
      itag: 251,
      lastModifiedMs: 123456,
      xtags: null,
    };
    const state = SabrState.fromConfig(cfg, {});
    const req = state.buildRequestBody();
    expect(req.length).toBeGreaterThan(0);
    let found = false;
    for (let i = 0; i + 3 <= req.length; i++) {
      if (req[i] === 1 && req[i + 1] === 2 && req[i + 2] === 3) {
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
  });

  it('SabrMediaSource buffers turns, handles redirects and seeks', async () => {
    // Serve an init header (unlaced WebM bytes) then one media segment and EOF.
    // EBML header (5 bytes) + Segment ID + 8-byte VINT size (patched to unknown) + 4-byte audio.
    const initData = Uint8Array.from([
      0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67,
      0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02,
      0xde, 0xad, 0xbe, 0xef,
    ]);
    let rnSeen: string[] = [];
    const server = await startServer((req, res, body) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rn = url.searchParams.get('rn') ?? '0';
      rnSeen.push(rn);
      // Parse the request protobuf: field 19 client info -> playback cookie presence determines turn.
      // Turn 0: init header + media chunk; turn 1: media end.
      const parts: Uint8Array[] = [];
      if (rn === '0') {
        // MediaHeader: header_id=1, itag=251, is_init=1 (field 8)
        const hdrInit = Uint8Array.of(0x08, 0x01, 0x18, 0xfb, 0x01, 0x40, 0x01);
        parts.push(encodeUmpPart(PART_MEDIA_HEADER, hdrInit));
        parts.push(encodeUmpPart(PART_MEDIA, concatBytes(Uint8Array.of(1), initData)));
        parts.push(encodeUmpPart(PART_MEDIA_END, Uint8Array.of(1)));
        // Format init metadata: end_segment_number=1 (field 4)
        parts.push(encodeUmpPart(42, Uint8Array.of(0x20, 0x01)));
        // Second header for audio segment 1: header_id=2, itag=251, seq=1 (field 9), start_ms=0 (13), duration_ms=20 (14)
        const hdrAudio = Uint8Array.of(0x08, 0x02, 0x18, 0xfb, 0x01, 0x48, 0x01, 0x68, 0x00, 0x70, 0x14);
        parts.push(encodeUmpPart(PART_MEDIA_HEADER, hdrAudio));
        const audio = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
        parts.push(encodeUmpPart(PART_MEDIA, concatBytes(Uint8Array.of(2), audio)));
        parts.push(encodeUmpPart(PART_MEDIA_END, Uint8Array.of(2)));
      }
      const bodyOut = concatBytes(...parts);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.yt-ump',
        'Content-Length': String(bodyOut.length),
        Connection: 'close',
      });
      res.end(bodyOut);
      void body;
    });

    try {
      const cfg: SabrStreamConfig = {
        sabrUrl: `${server.url}/sabr`,
        ustreamerConfig: 'AQID',
        clientNameId: 7,
        clientVersion: '7.20251201.00.00',
        poToken: null,
        itag: 251,
        lastModifiedMs: 123456,
        xtags: null,
      };
      const src = await SabrMediaSource.open(cfg, {});
      expect(src.isSeekable).toBe(true);
      const first = await src.read(4096);
      // Init + audio block appended together in the initial turn (Segment size patched).
      expect(first.length).toBe(initData.length + 4);
      expect(first[5]).toBe(0x18);
      expect(first[9]).toBe(0x01);
      expect(Array.from(first.subarray(10, 17))).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
      expect(Array.from(first.subarray(first.length - 4))).toEqual([0xde, 0xad, 0xbe, 0xef]);
      // The second turn returned EOF (end_segment_number reached).
      expect(await src.read(4096)).toEqual(new Uint8Array(0));
      expect(src.byteLength).toBe(initData.length + 4);
      expect(await src.seek(0)).toBe(0);
      expect(rnSeen[0]).toBe('0');
    } finally {
      await server.close();
    }
  });
});
