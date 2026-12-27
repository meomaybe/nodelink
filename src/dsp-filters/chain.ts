import { PcmFrame } from '../core-types/audio.js';
import type { FilterState } from '../core-types/filters.js';
import { GraphicEqualizer } from './eq.js';
import {
  ChannelMixProcessor,
  DistortionProcessor,
  KaraokeProcessor,
  LowPassProcessor,
  RotationProcessor,
  TremoloProcessor,
  VibratoProcessor,
  applyVolumeAndSoftLimiter,
} from './effects.js';
import { TimescaleProcessor } from './timescale.js';

/**
 * Real-time DSP filter chain operating on interleaved `f32` `PcmFrame`s.
 * Port of Rustlink's `DspChain` (order: EQ → karaoke → timescale → tremolo → vibrato →
 * rotation → low-pass → distortion → channel mix → volume/soft limiter).
 */
export class DspChain {
  readonly sampleRate: number;
  readonly channels: number;
  private volume = 1;
  private readonly eq: GraphicEqualizer;
  private readonly karaoke: KaraokeProcessor;
  private readonly timescale: TimescaleProcessor;
  private readonly tremolo: TremoloProcessor;
  private readonly vibrato: VibratoProcessor;
  private readonly rotation: RotationProcessor;
  private readonly lowPass: LowPassProcessor;
  private readonly distortion: DistortionProcessor;
  private readonly channelMix: ChannelMixProcessor;

  constructor(sampleRate: number, channels: number) {
    const ch = Math.max(1, channels);
    this.sampleRate = sampleRate;
    this.channels = ch;
    this.eq = new GraphicEqualizer(sampleRate);
    this.karaoke = new KaraokeProcessor(sampleRate);
    this.timescale = new TimescaleProcessor(ch);
    this.tremolo = new TremoloProcessor(sampleRate);
    this.vibrato = new VibratoProcessor(sampleRate);
    this.rotation = new RotationProcessor(sampleRate);
    this.lowPass = new LowPassProcessor();
    this.distortion = new DistortionProcessor();
    this.channelMix = new ChannelMixProcessor();
  }

  /** Updates all filter parameters smoothly without resetting continuous filter state unless disabled. */
  updateFilters(state: FilterState): void {
    this.volume = Math.max(0, state.volume);
    this.eq.update(state.equalizer);
    this.karaoke.update(state.karaoke);
    this.timescale.update(state.timescale);
    this.tremolo.update(state.tremolo);
    this.vibrato.update(state.vibrato);
    this.rotation.update(state.rotationHz);
    this.lowPass.update(state.lowPass);
    this.distortion.update(state.distortion);
    this.channelMix.update(state.channelMix);
  }

  /** Resets all stateful delay lines, biquads, LFO phases, and timescale buffers. */
  reset(): void {
    this.eq.reset();
    this.karaoke.reset();
    this.timescale.reset();
    this.tremolo.reset();
    this.vibrato.reset();
    this.rotation.reset();
    this.lowPass.reset();
  }

  /** Processes one input `PcmFrame` and returns zero, one, or multiple 20ms output frames. */
  process(frame: PcmFrame): PcmFrame[] {
    const samples = frame.samples;
    this.eq.process(samples, this.channels);
    this.karaoke.process(samples, this.channels);

    const chunks = this.timescale.process(samples);
    return chunks.map((chunk) => this.processPostTimescale(chunk));
  }

  /** Flushes any buffered samples (e.g. from timescale lookahead) at end-of-stream. */
  flush(): PcmFrame[] {
    return this.timescale.flush().map((chunk) => this.processPostTimescale(chunk));
  }

  private processPostTimescale(samples: Float32Array): PcmFrame {
    const ch = this.channels;
    this.tremolo.process(samples, ch);
    this.vibrato.process(samples, ch);
    this.rotation.process(samples, ch);
    this.lowPass.process(samples, ch);
    this.distortion.process(samples);
    this.channelMix.process(samples, ch);
    applyVolumeAndSoftLimiter(samples, this.volume);
    return new PcmFrame(samples, this.sampleRate, ch);
  }
}
