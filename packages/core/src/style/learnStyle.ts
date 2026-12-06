import type { EditRecipe } from "../recipe/editRecipe.js";
import { medianStats, type ImageStats } from "./imageStats.js";
import { profileFromRecipes } from "./profileFromRecipes.js";
import type { StyleProfile, StyleTargets } from "./styleProfile.js";

/** One of the photographer's finished reference photos, measured, with the Lightroom settings it carried if it had any. */
export interface Reference {
  stats: ImageStats;
  /** Camera Raw develop settings found in the file's XMP, when it was exported by Lightroom/Camera Raw with metadata. */
  recipe?: EditRecipe;
}

/** At least this share of references must carry Lightroom settings for those settings (rather than the pixels) to define the look. */
const XMP_SHARE = 0.5;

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
  const withXmp = references.flatMap((r) => (r.recipe && Object.keys(r.recipe.adjustments).length > 0 ? [r.recipe] : []));
  if (withXmp.length >= Math.max(1, Math.ceil(XMP_SHARE * references.length))) {
    const fromXmp = profileFromRecipes(withXmp, { id: opts.id, name: opts.name });
    return {
      ...fromXmp,
      summary: `Lightroom settings read from ${withXmp.length} of ${references.length} reference photos; ${describe(targets)}.`,
      targets,
      references: references.length,
      source: "xmp",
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
