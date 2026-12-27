/**
 * Lightweight metrics: counters, gauges and histograms with exact percentiles
 * (bounded sample reservoir) plus Prometheus-style cumulative buckets.
 */

export interface HistogramBucket {
  le: number;
  count: number;
}

export interface HistogramSnapshot {
  count: number;
  sum: number;
  min: number;
  max: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  buckets: HistogramBucket[];
}

const DEFAULT_BUCKETS_MS = [
  1, 2, 5, 10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000,
];
const MAX_SAMPLES = 200_000;

export class Histogram {
  readonly name: string;
  private samples: number[] = [];
  private sampleWrite = 0;
  private count = 0;
  private sum = 0;
  private min = Number.POSITIVE_INFINITY;
  private max = Number.NEGATIVE_INFINITY;
  private readonly bounds: number[];
  private readonly bucketCounts: number[];
  private sortedCache: Float64Array | null = null;

  constructor(name: string, buckets: readonly number[] = DEFAULT_BUCKETS_MS) {
    this.name = name;
    this.bounds = [...buckets].sort((a, b) => a - b);
    this.bucketCounts = new Array<number>(this.bounds.length).fill(0);
  }

  observe(value: number): void {
    if (!Number.isFinite(value) || value < 0) value = 0;
    this.count++;
    this.sum += value;
    if (value < this.min) this.min = value;
    if (value > this.max) this.max = value;
    if (this.samples.length < MAX_SAMPLES) {
      this.samples.push(value);
    } else {
      this.samples[this.sampleWrite] = value;
      this.sampleWrite = (this.sampleWrite + 1) % MAX_SAMPLES;
    }
    for (let i = 0; i < this.bounds.length; i++) {
      if (value <= this.bounds[i]!) this.bucketCounts[i] = this.bucketCounts[i]! + 1;
    }
    this.sortedCache = null;
  }

  reset(): void {
    this.samples = [];
    this.sampleWrite = 0;
    this.count = 0;
    this.sum = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.max = Number.NEGATIVE_INFINITY;
    this.bucketCounts.fill(0);
    this.sortedCache = null;
  }

  private sorted(): Float64Array {
    if (!this.sortedCache) {
      const arr = Float64Array.from(this.samples);
      arr.sort();
      this.sortedCache = arr;
    }
    return this.sortedCache;
  }

  percentile(q: number): number {
    const arr = this.sorted();
    if (arr.length === 0) return 0;
    const rank = Math.min(1, Math.max(0, q));
    const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(rank * arr.length) - 1));
    return arr[idx]!;
  }

  snapshot(): HistogramSnapshot {
    return {
      count: this.count,
      sum: this.sum,
      min: this.count === 0 ? 0 : this.min,
      max: this.count === 0 ? 0 : this.max,
      mean: this.count === 0 ? 0 : this.sum / this.count,
      p50: this.percentile(0.5),
      p95: this.percentile(0.95),
      p99: this.percentile(0.99),
      buckets: this.bounds.map((le, i) => ({ le, count: this.bucketCounts[i]! })),
    };
  }
}

export class MetricsRegistry {
  private readonly histograms = new Map<string, Histogram>();
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();

  histogram(name: string, buckets?: readonly number[]): Histogram {
    let h = this.histograms.get(name);
    if (!h) {
      h = new Histogram(name, buckets);
      this.histograms.set(name, h);
    }
    return h;
  }

  increment(name: string, delta = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + delta);
  }

  gauge(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  /** Starts a timer returning a function that observes elapsed ms on call. */
  startTimer(name: string): () => number {
    const start = performance.now();
    return () => {
      const elapsed = performance.now() - start;
      this.histogram(name).observe(elapsed);
      return elapsed;
    };
  }

  snapshot(): {
    histograms: Record<string, HistogramSnapshot>;
    counters: Record<string, number>;
    gauges: Record<string, number>;
  } {
    const histograms: Record<string, HistogramSnapshot> = {};
    for (const [name, h] of this.histograms) histograms[name] = h.snapshot();
    return {
      histograms,
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
    };
  }

  /** Formats a one-line summary suitable for logs. */
  formatHistogramLine(name: string): string {
    const s = this.histogram(name).snapshot();
    return `${name}: count=${s.count} p50=${s.p50.toFixed(2)}ms p95=${s.p95.toFixed(2)}ms p99=${s.p99.toFixed(2)}ms max=${s.max.toFixed(2)}ms`;
  }
}

/** Metric names mandated by the NodeLink performance contract. */
export const METRIC_NAMES = {
  resolveMs: 'resolve_ms',
  urlExtractMs: 'url_extract_ms',
  demuxFirstFrameMs: 'demux_first_frame_ms',
  voiceReadyMs: 'voice_ready_ms',
  ttfaMs: 'ttfa_ms',
} as const;
