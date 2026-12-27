/** Re-export of the 15-band graphic equalizer (mirrors Rust's `dsp_filters::eq` module). */
export {
  EQ_BAND_FREQUENCIES,
  EQ_BAND_COUNT,
  EQ_Q_FACTOR,
} from '../core-types/filters.js';
export { GraphicEqualizer, StereoBiquad } from './biquad.js';
