import type { EditRecipe } from "../recipe/editRecipe.js";
import { COMMON_RATIOS, nameRatio } from "./crop.js";
import { medianStats, type ImageStats } from "./imageStats.js";
import { profileFromRecipes } from "./profileFromRecipes.js";
import type { LightroomHabits, StyleProfile, StyleTargets } from "./styleProfile.js";

/** Lightroom's own bookkeeping in a finished photo's XMP, beyond the sliders: how the photographer's Lightroom is set up. */
export interface ReferenceLightroom {
  /** "As Shot", "Custom", "Auto"… */
  whiteBalance?: string;
  /** Kelvin, absolute (a RAW edit's value; for an "As Shot" edit it is Lightroom's reading of the camera's balance). */
  temperature?: number;
  tint?: number;
  cameraProfile?: string;
  processVersion?: string;
  lensProfile?: boolean;
  /** The export is cropped; `aspect` is its short side over its long side (the crop's ratio, since an export is the cropped picture). */
  cropped?: boolean;
  aspect?: number;
  /** Names of the mask-based corrections in the export ("Person 1 - Clothes", "Mask 1"), when there are any. */
  masks?: string[];
  /** The camera that took the reference (see `cameraKey`), so as-shot readings are kept per camera. */
  camera?: string;
}

/** One of the photographer's finished reference photos, measured, with the Lightroom settings it carried if it had any. */
export interface Reference {
  stats: ImageStats;
  /** Camera Raw develop settings found in the file's XMP, when it was exported by Lightroom/Camera Raw with metadata. */
  recipe?: EditRecipe;
  lightroom?: ReferenceLightroom;
}

/** At least this share of references must carry Lightroom settings for those settings (rather than the pixels) to define the look. */
const XMP_SHARE = 0.5;
/** As-shot readings of one camera must agree this closely to count as its fixed balance (a camera on auto balance will not). */
const AS_SHOT_SPREAD_K = 150;
const AS_SHOT_SPREAD_TINT = 6;

/** "Canon EOS R3", not "Canon Canon EOS R3": the make is dropped when the model already starts with it. */
export const cameraName = (...parts: (string | undefined)[]): string | undefined =>
  parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim().replace(/^(\S+) \1\b/i, "$1") || undefined;

/** One string for a camera, the same whichever side (dump or references) it is built from. */
export const cameraKey = (...parts: (string | undefined)[]): string | undefined => cameraName(...parts)?.toLowerCase();

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const mode = (values: (string | undefined)[]): string | undefined => {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
};

/**
 * The photographer's Lightroom habits from their finished photos: the profile and process version they work in, whether
 * lens corrections are on, and, per camera, what Lightroom calls that camera's as-shot balance when they leave it alone.
 */
export function lightroomHabits(references: readonly Reference[]): LightroomHabits | undefined {
  const setups = references.flatMap((r) => (r.lightroom ? [r.lightroom] : []));
  if (setups.length === 0) return undefined;
  const habits: LightroomHabits = {};
  const profile = mode(setups.map((s) => s.cameraProfile));
  if (profile) habits.cameraProfile = profile;
  const processVersion = mode(setups.map((s) => s.processVersion));
  if (processVersion) habits.processVersion = processVersion;
  const lens = setups.filter((s) => s.lensProfile !== undefined);
  if (lens.length) habits.lensCorrections = lens.filter((s) => s.lensProfile).length * 2 >= lens.length;

  const byCamera = new Map<string, { tempK: number; tint: number }[]>();
  for (const s of setups) {
    if (s.whiteBalance !== "As Shot" || !s.camera || s.temperature === undefined || s.tint === undefined) continue;
    byCamera.set(s.camera, [...(byCamera.get(s.camera) ?? []), { tempK: s.temperature, tint: s.tint }]);
  }
  const asShot: NonNullable<LightroomHabits["asShot"]> = {};
  for (const [camera, readings] of byCamera) {
    if (readings.length < 2) continue;
    const temps = readings.map((r) => r.tempK);
    const tints = readings.map((r) => r.tint);
    if (Math.max(...temps) - Math.min(...temps) > AS_SHOT_SPREAD_K || Math.max(...tints) - Math.min(...tints) > AS_SHOT_SPREAD_TINT) continue;
    asShot[camera] = { tempK: Math.round(median(temps)), tint: Math.round(median(tints)), frames: readings.length };
  }
  if (Object.keys(asShot).length) habits.asShot = asShot;

  // Cropping: how often, and to which ratio (snapped to the common ones when close).
  const withCrop = setups.filter((s) => s.cropped !== undefined);
  if (withCrop.length) {
    const ratios = withCrop.flatMap((s) => (s.cropped && s.aspect && s.aspect > 0 ? [Math.min(1, s.aspect)] : [])).sort((a, b) => a - b);
    const share = withCrop.filter((s) => s.cropped).length / withCrop.length;
    if (ratios.length) {
      const counts = new Map<string, number[]>();
      for (const r of ratios) {
        const name = nameRatio(r);
        counts.set(name, [...(counts.get(name) ?? []), r]);
      }
      const [name, list] = [...counts.entries()].sort((a, b) => b[1].length - a[1].length)[0]!;
      habits.crop = { share: Math.round(share * 100) / 100, ratio: Math.round((COMMON_RATIOS[name] ?? median(list)) * 1000) / 1000, name };
    } else {
      habits.crop = { share: 0, ratio: 1, name: "none" };
    }
  }
  // Local, mask-based corrections cannot travel in a sidecar (they are drawn on each frame); knowing how often they appear says what stays hand work.
  const withMasks = setups.filter((s) => s.masks && s.masks.length > 0);
  if (withMasks.length) {
    const names = [...new Set(withMasks.flatMap((s) => s.masks!.map((m) => m.replace(/\s*\d+\s*/g, " ").trim())))].slice(0, 6);
    habits.masks = { share: Math.round((withMasks.length / setups.length) * 100) / 100, names };
  }
  return Object.keys(habits).length ? habits : undefined;
}

/** A few words on the habits, for the page. */
export function describeLightroom(habits: LightroomHabits): string {
  const parts: string[] = [];
  if (habits.cameraProfile) parts.push(`${habits.cameraProfile} profile`);
  if (habits.lensCorrections !== undefined) parts.push(habits.lensCorrections ? "lens corrections on" : "lens corrections off");
  const anchors = Object.keys(habits.asShot ?? {}).length;
  if (anchors) parts.push(`as-shot white balance known for ${anchors} camera${anchors === 1 ? "" : "s"}`);
  if (habits.crop && habits.crop.share >= 0.5) parts.push(`crops to ${habits.crop.name} on ${Math.round(habits.crop.share * 100)}% of frames`);
  return parts.join(", ");
}

const describe = (t: StyleTargets): string => {
  const parts: string[] = [];
  parts.push(t.meanL >= 62 ? "bright and airy" : t.meanL <= 42 ? "dark and moody" : "balanced exposure");
  parts.push(t.stdL >= 24 ? "punchy contrast" : t.stdL <= 16 ? "soft, low contrast" : "medium contrast");
  if (t.p5L >= 12) parts.push("lifted shadows");
  else if (t.p5L <= 4) parts.push("deep blacks");
  if (t.meanB >= 8) parts.push("warm tones");
  else if (t.meanB <= -2) parts.push("cool tones");
  if (t.meanA >= 8) parts.push("magenta lean");
  else if (t.meanA <= 0) parts.push("green lean");
  parts.push(t.meanChroma >= 26 ? "rich colour" : t.meanChroma <= 14 ? "muted, filmic colour" : "natural colour");
  return parts.join(", ");
};

/**
 * Learns a style from finished reference photos. Preferred: the develop settings Lightroom wrote into them, which are the
 * photographer's exact numbers. Otherwise the pixels: the typical tone and colour of the references becomes the target that
 * each new photo is steered toward (see `recipeFor`). No sliders, no presets, no model.
 */
export function learnStyle(references: readonly Reference[], opts: { id: string; name: string }): StyleProfile {
  if (references.length === 0) throw new Error("Add at least one finished photo to learn a style from.");
  const targets = medianStats(references.map((r) => r.stats));
  const habits = lightroomHabits(references);
  const withXmp = references.flatMap((r) => (r.recipe && Object.keys(r.recipe.adjustments).length > 0 ? [r.recipe] : []));
  if (withXmp.length >= Math.max(1, Math.ceil(XMP_SHARE * references.length))) {
    const fromXmp = profileFromRecipes(withXmp, { id: opts.id, name: opts.name });
    const setup = habits ? describeLightroom(habits) : "";
    return {
      ...fromXmp,
      summary: `Lightroom settings read from ${withXmp.length} of ${references.length} reference photos; ${describe(targets)}${setup ? `; ${setup}` : ""}.`,
      targets,
      references: references.length,
      source: "xmp",
      ...(habits && { lightroom: habits }),
    };
  }
  return {
    id: opts.id,
    name: opts.name,
    version: 1,
    summary: `Learned from the pixels of ${references.length} reference photo(s): ${describe(targets)}.`,
    baseAdjustments: {},
    targets,
    references: references.length,
    source: "pixels",
    ...(habits && { lightroom: habits }),
  };
}

/** A built-in look to try the workflow with: warm, gently lifted shadows, natural colour. */
export const SAMPLE_STYLE: StyleProfile = {
  id: "sample-warm-film",
  name: "Sample style — warm film",
  version: 1,
  summary: "Built-in sample: bright and airy, soft contrast, lifted shadows, warm tones, natural colour.",
  baseAdjustments: { contrast: -8, highlights: -20, shadows: 18, blacks: 6, vibrance: 10, saturation: -4, whiteBalance: { tint: 4 } },
  targets: { meanL: 60, stdL: 20, p5L: 14, p50L: 61, p95L: 94, meanA: 6, meanB: 10, meanChroma: 20, clippedHigh: 0.004, clippedLow: 0.001 },
  references: 0,
  source: "sample",
};
