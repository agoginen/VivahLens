import { z } from "zod";
import { RecipeAdjustmentsSchema, type RecipeAdjustments } from "../recipe/editRecipe.js";

/** The look's measured targets: what the photographer's finished photos look like in numbers (see `ImageStats`). */
export const StyleTargetsSchema = z.object({
  meanL: z.number(),
  stdL: z.number(),
  p5L: z.number(),
  p50L: z.number(),
  p95L: z.number(),
  meanA: z.number(),
  meanB: z.number(),
  meanChroma: z.number(),
  clippedHigh: z.number(),
  clippedLow: z.number(),
});
export type StyleTargets = z.infer<typeof StyleTargetsSchema>;

/** How the photographer's Lightroom is set up, read from the develop settings inside their finished photos. */
export const LightroomHabitsSchema = z.object({
  /** The camera profile most of their edits use ("Adobe Standard", "Adobe Color", "Camera Faithful"…). */
  cameraProfile: z.string().optional(),
  /** The process version their Lightroom writes ("15.4"); a sidecar in the same version renders the same way. */
  processVersion: z.string().optional(),
  /** Whether lens profile corrections are on in most of their edits. */
  lensCorrections: z.boolean().optional(),
  /**
   * Lightroom's as-shot temperature and tint per camera, from edits left at "As Shot" that agree with each other: the
   * only trustworthy anchor for writing a per-frame white-balance shift as the absolute values a RAW sidecar needs.
   */
  asShot: z.record(z.string(), z.object({ tempK: z.number(), tint: z.number(), frames: z.number().int().min(1) })).optional(),
  /** How often the photographer crops, and to what ratio (short side over long, 4:5 → 0.8), from the exports' own sizes. */
  crop: z.object({ share: z.number().min(0).max(1), ratio: z.number().min(0.2).max(1), name: z.string() }).optional(),
  /** How often the edits carry mask-based (local) corrections, and what they are called: retouching that stays in Lightroom. */
  masks: z.object({ share: z.number().min(0).max(1), names: z.array(z.string()) }).optional(),
});
export type LightroomHabits = z.infer<typeof LightroomHabitsSchema>;

export const StyleProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().min(1),
  /** Short description of the look, shown in the page. */
  summary: z.string(),
  /** The photographer's typical adjustments; every photo's recipe starts from here. */
  baseAdjustments: RecipeAdjustmentsSchema,
  /** The measured look, when learned from reference photos; per-photo corrections steer toward it. */
  targets: StyleTargetsSchema.optional(),
  /** How many reference photos it was learned from. */
  references: z.number().int().min(0).optional(),
  /** Where the look came from: Lightroom settings inside the references, a model's reading of them, their pixel statistics, an Imagen profile, or the built-in sample. */
  source: z.enum(["xmp", "llm", "pixels", "imagen", "sample"]).optional(),
  /** For an Imagen profile: its key on the Imagen account. */
  imagenProfile: z.string().optional(),
  /** The photographer's Lightroom setup, when the references carried it. */
  lightroom: LightroomHabitsSchema.optional(),
});
export type StyleProfile = z.infer<typeof StyleProfileSchema>;

/** A scalar adjustment addressed by path, e.g. "exposure" or "whiteBalance.tempK". */
export type ScalarPath =
  | "exposure"
  | "contrast"
  | "highlights"
  | "shadows"
  | "whites"
  | "blacks"
  | "vibrance"
  | "saturation"
  | "clarity"
  | "texture"
  | "dehaze"
  | "whiteBalance.tempK"
  | "whiteBalance.tint";

export const SCALAR_PATHS: readonly ScalarPath[] = [
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "whites",
  "blacks",
  "vibrance",
  "saturation",
  "clarity",
  "texture",
  "dehaze",
  "whiteBalance.tempK",
  "whiteBalance.tint",
];

export function readScalar(adj: RecipeAdjustments, path: ScalarPath): number | undefined {
  if (path === "whiteBalance.tempK") return adj.whiteBalance?.tempK;
  if (path === "whiteBalance.tint") return adj.whiteBalance?.tint;
  return adj[path];
}

function withScalar(adj: RecipeAdjustments, path: ScalarPath, value: number): RecipeAdjustments {
  if (path === "whiteBalance.tempK") return { ...adj, whiteBalance: { ...adj.whiteBalance, tempK: value } };
  if (path === "whiteBalance.tint") return { ...adj, whiteBalance: { ...adj.whiteBalance, tint: value } };
  return { ...adj, [path]: value };
}

export interface Override {
  path: ScalarPath;
  /** Value the photographer chose in the review UI. */
  value: number;
}

/** The scalar changes a reviewer made between the proposed and the final recipe. */
export function diffOverrides(original: RecipeAdjustments, final: RecipeAdjustments): Override[] {
  const out: Override[] = [];
  for (const path of SCALAR_PATHS) {
    const was = readScalar(original, path);
    const now = readScalar(final, path);
    if (now !== undefined && now !== was) out.push({ path, value: now });
  }
  return out;
}

/**
 * Nudges the profile toward the photographer's corrections (weighted average, not fine-tuning).
 * Returns a new profile with a bumped version; the input is not modified.
 */
export function learnFromOverrides(profile: StyleProfile, overrides: readonly Override[], rate = 0.2): StyleProfile {
  if (overrides.length === 0) return profile;
  let base = profile.baseAdjustments;
  for (const o of overrides) {
    const current = readScalar(base, o.path);
    base = withScalar(base, o.path, current === undefined ? o.value : current + rate * (o.value - current));
  }
  return { ...profile, baseAdjustments: base, version: profile.version + 1 };
}
