import type { RecipeAdjustments } from "../recipe/editRecipe.js";
import type { ReferenceLightroom } from "./learnStyle.js";
import { learnFromOverrides, type Override, type ScalarPath, type StyleProfile } from "./styleProfile.js";

/**
 * What the photographer changed after a proposal: the exported JPEG carries Lightroom's final settings, and the
 * difference from what was proposed is the lesson. Consistent lessons over enough frames nudge the style.
 */
export interface Correction {
  exposure?: number;
  contrast?: number;
  highlights?: number;
  shadows?: number;
  whites?: number;
  blacks?: number;
  /** Kelvin moved beyond the proposed shift (needs the camera's As Shot anchor). */
  shiftK?: number;
  shiftTint?: number;
  /** The export is cropped. */
  cropped?: boolean;
}

const TONE: readonly ("contrast" | "highlights" | "shadows" | "whites" | "blacks")[] = ["contrast", "highlights", "shadows", "whites", "blacks"];
/** Moves smaller than these are rounding, not decisions. */
const TOLERANCE = { exposure: 0.05, slider: 2, kelvin: 100, tint: 3 };

/**
 * The correction a finished frame shows against its proposal. Undefined when nothing meaningful differs. White balance
 * is compared only when the export is Custom and the camera's As Shot reading is known, or when the export is As Shot
 * and a shift had been proposed (the photographer undid it).
 */
export function correctionFrom(proposal: RecipeAdjustments, final: RecipeAdjustments, setup?: ReferenceLightroom, anchor?: { tempK: number; tint: number }): Correction | undefined {
  const out: Correction = {};
  if (final.exposure !== undefined) {
    const d = final.exposure - (proposal.exposure ?? 0);
    if (Math.abs(d) >= TOLERANCE.exposure) out.exposure = round(d, 2);
  }
  for (const k of TONE) {
    if (final[k] === undefined) continue;
    const d = final[k]! - (proposal[k] ?? 0);
    if (Math.abs(d) >= TOLERANCE.slider) out[k] = Math.round(d);
  }
  const proposedK = proposal.whiteBalance?.shiftK ?? 0;
  const proposedTint = proposal.whiteBalance?.shiftTint ?? 0;
  if (setup?.whiteBalance === "Custom" && anchor && setup.temperature !== undefined && setup.tint !== undefined) {
    const dK = setup.temperature - anchor.tempK - proposedK;
    const dT = setup.tint - anchor.tint - proposedTint;
    if (Math.abs(dK) >= TOLERANCE.kelvin) out.shiftK = Math.round(dK);
    if (Math.abs(dT) >= TOLERANCE.tint) out.shiftTint = Math.round(dT);
  } else if (setup?.whiteBalance === "As Shot") {
    if (Math.abs(proposedK) >= TOLERANCE.kelvin) out.shiftK = -proposedK;
    if (Math.abs(proposedTint) >= TOLERANCE.tint) out.shiftTint = -proposedTint;
  }
  if (final.crop) out.cropped = true;
  return Object.keys(out).length ? out : undefined;
}

export interface Lesson {
  path: ScalarPath;
  /** Frames that moved this setting. */
  frames: number;
  /** The typical move. */
  median: number;
  /** How much the style's base moved as a result. */
  nudgedBy: number;
}

export interface NudgeResult {
  style: StyleProfile;
  lessons: Lesson[];
}

/** Lessons need this many frames before they count. */
export const MIN_LESSON_FRAMES = 10;
/** And this share of them moving the same way. */
const AGREEMENT = 0.7;

/**
 * Nudges a style's base toward the moves the photographer makes consistently (same direction on most of enough frames),
 * by `rate` of the typical move: a photographer who adds a tenth of a stop to nine frames in ten moves the base by a
 * fiftieth. The style's version goes up; the previous profile is the caller's to keep for an undo.
 */
export function nudgeStyle(style: StyleProfile, corrections: readonly Correction[], opts: { rate?: number; minFrames?: number } = {}): NudgeResult {
  const minFrames = opts.minFrames ?? MIN_LESSON_FRAMES;
  const rate = opts.rate ?? 0.2;
  const lessons: Lesson[] = [];
  const overrides: Override[] = [];
  for (const path of ["exposure", ...TONE] as const) {
    const moves = corrections.flatMap((c) => (c[path] !== undefined ? [c[path]!] : []));
    if (moves.length < minFrames) continue;
    const positive = moves.filter((m) => m > 0).length;
    if (Math.max(positive, moves.length - positive) / moves.length < AGREEMENT) continue;
    const sorted = [...moves].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1]!;
    const current = style.baseAdjustments[path] ?? 0;
    overrides.push({ path, value: current + median });
    lessons.push({ path, frames: moves.length, median: round(median, 2), nudgedBy: round(rate * median, path === "exposure" ? 3 : 1) });
  }
  if (lessons.length === 0) return { style, lessons };
  return { style: learnFromOverrides(style, overrides, rate), lessons };
}

const round = (v: number, digits: number): number => Number(v.toFixed(digits));
