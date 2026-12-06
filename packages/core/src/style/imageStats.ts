import type { Rgba } from "../types.js";

/**
 * What a finished photo looks like in numbers: where its tones sit and how its colours lean. The same measures are taken
 * of the photographer's reference photos (to learn the look) and of each photo to edit (to steer it toward that look).
 * L*, a*, b* are CIE Lab (D65); L* runs 0–100, a* is green–magenta, b* is blue–yellow.
 */
export interface ImageStats {
  /** Mean lightness. */
  meanL: number;
  /** Spread of lightness: a measure of global contrast. */
  stdL: number;
  /** Lightness percentiles: the deep shadows, the middle and the highlights. */
  p5L: number;
  p50L: number;
  p95L: number;
  /** Colour cast: mean a* and b*. */
  meanA: number;
  meanB: number;
  /** Mean chroma (how colourful). */
  meanChroma: number;
  /** Share of pixels that are blown out or crushed (either end clipped). */
  clippedHigh: number;
  clippedLow: number;
}

const EPSILON = 216 / 24389;
const KAPPA = 24389 / 27;
const LINEAR = Float32Array.from({ length: 256 }, (_, v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const f = (t: number): number => (t > EPSILON ? Math.cbrt(t) : (KAPPA * t + 16) / 116);

/** CIE L*a*b* (D65) of one sRGB pixel. */
export function srgbToLab(r: number, g: number, b: number): [number, number, number] {
  const lr = LINEAR[r]!;
  const lg = LINEAR[g]!;
  const lb = LINEAR[b]!;
  const fx = f((0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047);
  const fy = f(0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb);
  const fz = f((0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** Measures a picture. Every `step`-th pixel is sampled (default: enough for about 60k samples), which is plenty for these statistics. */
export function imageStats(img: Rgba, opts: { step?: number } = {}): ImageStats {
  const pixels = img.width * img.height;
  const step = Math.max(1, opts.step ?? Math.floor(pixels / 60_000));
  const hist = new Uint32Array(101);
  let n = 0;
  let sumL = 0;
  let sumL2 = 0;
  let sumA = 0;
  let sumB = 0;
  let sumC = 0;
  let high = 0;
  let low = 0;
  for (let p = 0; p < pixels; p += step) {
    const r = img.data[p * 4]!;
    const g = img.data[p * 4 + 1]!;
    const b = img.data[p * 4 + 2]!;
    const [L, a, bb] = srgbToLab(r, g, b);
    n++;
    sumL += L;
    sumL2 += L * L;
    sumA += a;
    sumB += bb;
    sumC += Math.hypot(a, bb);
    const bin = Math.max(0, Math.min(100, Math.round(L)));
    hist[bin] = (hist[bin] ?? 0) + 1;
    if (r >= 250 && g >= 250 && b >= 250) high++;
    else if (r <= 5 && g <= 5 && b <= 5) low++;
  }
  const percentile = (q: number): number => {
    const target = q * n;
    let seen = 0;
    for (let i = 0; i <= 100; i++) {
      seen += hist[i]!;
      if (seen >= target) return i;
    }
    return 100;
  };
  const meanL = sumL / Math.max(1, n);
  return {
    meanL,
    stdL: Math.sqrt(Math.max(0, sumL2 / Math.max(1, n) - meanL * meanL)),
    p5L: percentile(0.05),
    p50L: percentile(0.5),
    p95L: percentile(0.95),
    meanA: sumA / Math.max(1, n),
    meanB: sumB / Math.max(1, n),
    meanChroma: sumC / Math.max(1, n),
    clippedHigh: high / Math.max(1, n),
    clippedLow: low / Math.max(1, n),
  };
}

export const STAT_KEYS = ["meanL", "stdL", "p5L", "p50L", "p95L", "meanA", "meanB", "meanChroma", "clippedHigh", "clippedLow"] as const satisfies readonly (keyof ImageStats)[];

/** The element-wise median of several measurements: what the typical reference photo looks like, unmoved by one odd frame. */
export function medianStats(all: readonly ImageStats[]): ImageStats {
  if (all.length === 0) throw new Error("No measurements to combine");
  const median = (values: number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  };
  return Object.fromEntries(STAT_KEYS.map((k) => [k, median(all.map((s) => s[k]))])) as unknown as ImageStats;
}
