import type { EditRecipe, RecipeAdjustments } from "../recipe/editRecipe.js";
import type { ImageStats } from "./imageStats.js";
import type { StyleProfile } from "./styleProfile.js";

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const round = (v: number, digits = 0): number => Number(v.toFixed(digits));

/** How strongly a photo is pulled toward the targets; 1 would try to match them exactly, which over-corrects unusual frames. */
const PULL = 0.7;
/** The colour temperature a preview takes the camera to have balanced to when nothing better is known (daylight). */
export const AS_SHOT_K = 5500;

/**
 * The recipe for one photo: the style's base adjustments, plus corrections that move this frame's own tones and colours
 * toward the look's targets. Exposure matches the mid-tones, contrast the spread, shadows and highlights the two ends,
 * white balance the colour cast, and saturation the colourfulness. Each correction is damped and clamped so a frame that is
 * very different from the references (a dark dance floor, a white dress in the sun) is nudged, not forced. The white
 * balance comes out as a shift from the camera's own balance: in Kelvin, only Lightroom knows where that balance is.
 */
export function recipeFor(stats: ImageStats, profile: StyleProfile): EditRecipe {
  const t = profile.targets;
  const base = profile.baseAdjustments;
  if (!t) return { version: "1.0", assetType: "photo", sourceStyleProfileId: profile.id, adjustments: base };

  // Lightness in Lab is roughly perceptual; a stop of exposure moves the mid-tones by about 18 L* near the middle.
  const exposure = clamp(((t.p50L - stats.p50L) / 18) * PULL, -1.5, 1.5);
  // After the exposure change the whole histogram has shifted; the ends are compared relative to the moved middle.
  const shift = exposure * 18;
  const shadowGap = t.p5L - (stats.p5L + shift);
  const highlightGap = t.p95L - (stats.p95L + shift);
  const shadows = clamp(shadowGap * 2.5 * PULL, -60, 60);
  const highlights = clamp(highlightGap * 2.5 * PULL, -60, 60);
  const contrast = clamp(((t.stdL - stats.stdL) / Math.max(8, stats.stdL)) * 100 * PULL, -40, 40);
  const saturation = clamp(((t.meanChroma - stats.meanChroma) / Math.max(6, stats.meanChroma)) * 100 * PULL, -35, 35);
  // b* is the blue–yellow axis: warming raises it. About 6 b* per 500 K near daylight; tint follows a* at about 1 unit per 1.5 a*.
  const shiftK = clamp(((t.meanB - stats.meanB) / 6) * 500 * PULL, -2500, 2500);
  const shiftTint = clamp((t.meanA - stats.meanA) * 1.5 * PULL, -40, 40);

  const whiteBalance: NonNullable<RecipeAdjustments["whiteBalance"]> = { ...base.whiteBalance };
  whiteBalance.shiftK = round(clamp((base.whiteBalance?.shiftK ?? 0) + shiftK, -3000, 3000));
  whiteBalance.shiftTint = round(clamp((base.whiteBalance?.shiftTint ?? 0) + shiftTint, -150, 150));
  for (const key of Object.keys(whiteBalance) as (keyof typeof whiteBalance)[]) if (!whiteBalance[key]) delete whiteBalance[key];

  const corrected: RecipeAdjustments = {
    ...base,
    exposure: round((base.exposure ?? 0) + exposure, 2),
    contrast: round(clamp((base.contrast ?? 0) + contrast, -100, 100)),
    shadows: round(clamp((base.shadows ?? 0) + shadows, -100, 100)),
    highlights: round(clamp((base.highlights ?? 0) + highlights, -100, 100)),
    saturation: round(clamp((base.saturation ?? 0) + saturation, -100, 100)),
    whiteBalance,
  };
  for (const key of Object.keys(corrected) as (keyof RecipeAdjustments)[]) {
    const v = corrected[key];
    if (v === 0 || v === undefined || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0)) delete corrected[key];
  }
  return { version: "1.0", assetType: "photo", sourceStyleProfileId: profile.id, adjustments: corrected };
}

export interface QualityCheck {
  ok: boolean;
  /** Short reasons for a human to look, empty when the frame passed. */
  flags: string[];
  /** 0–100, how close the finished frame is to the look. */
  styleMatch: number;
}

/**
 * Checks a finished frame: close enough to the look, not blown out or crushed, and faces (when their lightness is given)
 * neither too dark nor too bright for skin. A failed check does not stop delivery; it flags the frame for a look.
 */
export function qualityCheck(after: ImageStats, profile: StyleProfile, faceL?: number): QualityCheck {
  const flags: string[] = [];
  const t = profile.targets;
  let styleMatch = 100;
  if (t) {
    const distance = Math.abs(after.p50L - t.p50L) / 20 + Math.abs(after.meanB - t.meanB) / 10 + Math.abs(after.meanA - t.meanA) / 10 + Math.abs(after.stdL - t.stdL) / 15;
    styleMatch = Math.round(clamp(100 - distance * 30, 0, 100));
    if (styleMatch < 55) flags.push("style match is weak");
  }
  if (after.clippedHigh > 0.08) flags.push("highlights blown out");
  if (after.clippedLow > 0.12) flags.push("shadows crushed");
  if (faceL !== undefined) {
    if (faceL < 28) flags.push("faces too dark");
    else if (faceL > 88) flags.push("faces too bright");
  }
  return { ok: flags.length === 0, flags, styleMatch };
}
