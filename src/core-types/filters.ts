/** Number of equalizer bands supported by the DSP engine (25 Hz .. 16 kHz). */
export const EQ_BAND_COUNT = 15;

/** Center frequencies (Hz) of the 15 equalizer bands. */
export const EQ_BAND_FREQUENCIES: readonly number[] = [
  25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000,
];

/** Q factor shared by all equalizer biquads. */
export const EQ_Q_FACTOR = 2.1;

/** Timescale parameters (speed, pitch, playback rate). */
export interface TimescaleConfig {
  speed: number;
  pitch: number;
  rate: number;
}

export function defaultTimescaleConfig(): TimescaleConfig {
  return { speed: 1, pitch: 1, rate: 1 };
}

/** Vocal suppression (karaoke) filter parameters. */
export interface KaraokeConfig {
  level: number;
  monoLevel: number;
  filterBand: number;
  filterWidth: number;
}

export function defaultKaraokeConfig(): KaraokeConfig {
  return { level: 1, monoLevel: 1, filterBand: 220, filterWidth: 100 };
}

/** Amplitude modulation (tremolo) filter parameters. */
export interface TremoloConfig {
  frequency: number;
  depth: number;
}

export function defaultTremoloConfig(): TremoloConfig {
  return { frequency: 2, depth: 0.5 };
}

/** Frequency modulation (vibrato) filter parameters. */
export interface VibratoConfig {
  frequency: number;
  depth: number;
}

export function defaultVibratoConfig(): VibratoConfig {
  return { frequency: 2, depth: 0.5 };
}

/** Low-pass filter parameters. */
export interface LowPassConfig {
  smoothing: number;
}

export function defaultLowPassConfig(): LowPassConfig {
  return { smoothing: 20 };
}

/** Waveshaping distortion filter parameters. */
export interface DistortionConfig {
  sinOffset: number;
  sinScale: number;
  cosOffset: number;
  cosScale: number;
  tanOffset: number;
  tanScale: number;
  offset: number;
  scale: number;
}

export function defaultDistortionConfig(): DistortionConfig {
  return {
    sinOffset: 0,
    sinScale: 1,
    cosOffset: 0,
    cosScale: 1,
    tanOffset: 0,
    tanScale: 1,
    offset: 0,
    scale: 1,
  };
}

/** Stereo channel mixing matrix parameters. */
export interface ChannelMixConfig {
  leftToLeft: number;
  leftToRight: number;
  rightToLeft: number;
  rightToRight: number;
}

export function defaultChannelMixConfig(): ChannelMixConfig {
  return { leftToLeft: 1, leftToRight: 0, rightToLeft: 0, rightToRight: 1 };
}

/** Full per-guild DSP filter configuration. */
export interface FilterState {
  volume: number;
  equalizer: number[];
  timescale: TimescaleConfig;
  karaoke: KaraokeConfig | null;
  tremolo: TremoloConfig | null;
  vibrato: VibratoConfig | null;
  rotationHz: number;
  lowPass: LowPassConfig | null;
  distortion: DistortionConfig | null;
  channelMix: ChannelMixConfig | null;
}

const EPSILON = 1e-4;

export function defaultFilterState(): FilterState {
  return {
    volume: 1,
    equalizer: new Array<number>(EQ_BAND_COUNT).fill(0),
    timescale: defaultTimescaleConfig(),
    karaoke: null,
    tremolo: null,
    vibrato: null,
    rotationHz: 0,
    lowPass: null,
    distortion: null,
    channelMix: null,
  };
}

/** Deep-clones a FilterState (configs are closed over plain values). */
export function cloneFilterState(filters: FilterState): FilterState {
  return {
    volume: filters.volume,
    equalizer: [...filters.equalizer],
    timescale: { ...filters.timescale },
    karaoke: filters.karaoke ? { ...filters.karaoke } : null,
    tremolo: filters.tremolo ? { ...filters.tremolo } : null,
    vibrato: filters.vibrato ? { ...filters.vibrato } : null,
    rotationHz: filters.rotationHz,
    lowPass: filters.lowPass ? { ...filters.lowPass } : null,
    distortion: filters.distortion ? { ...filters.distortion } : null,
    channelMix: filters.channelMix ? { ...filters.channelMix } : null,
  };
}

/**
 * Returns `true` when all filters are at neutral defaults so zero-copy Opus passthrough
 * can be used without decoding to PCM.
 */
export function isPassthroughEligible(filters: FilterState): boolean {
  return (
    Math.abs(filters.volume - 1) < EPSILON &&
    filters.equalizer.every((g) => Math.abs(g) < EPSILON) &&
    Math.abs(filters.timescale.speed - 1) < EPSILON &&
    Math.abs(filters.timescale.pitch - 1) < EPSILON &&
    Math.abs(filters.timescale.rate - 1) < EPSILON &&
    filters.karaoke === null &&
    filters.tremolo === null &&
    filters.vibrato === null &&
    Math.abs(filters.rotationHz) < EPSILON &&
    filters.lowPass === null &&
    filters.distortion === null &&
    filters.channelMix === null
  );
}

/** Resets all filters back to neutral defaults. */
export function resetFilterState(filters: FilterState): void {
  Object.assign(filters, defaultFilterState());
}

/** Applies a bass-boost preset onto the lower EQ bands. */
export function applyBassboost(filters: FilterState, level: number): void {
  const clamped = Math.min(1, Math.max(0, level));
  filters.equalizer[0] = 0.25 * clamped;
  filters.equalizer[1] = 0.2 * clamped;
  filters.equalizer[2] = 0.15 * clamped;
  filters.equalizer[3] = 0.08 * clamped;
}

/** Applies a nightcore preset (faster speed and higher pitch). */
export function applyNightcore(filters: FilterState, enabled: boolean): void {
  filters.timescale = enabled ? { speed: 1.25, pitch: 1.25, rate: 1 } : defaultTimescaleConfig();
}

/** Structural equality used for filter-change detection. */
export function filterStatesEqual(a: FilterState, b: FilterState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
