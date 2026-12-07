import { describe, expect, it } from "vitest";
import type { Rgba } from "../types.js";
import { correctionFrom, nudgeStyle } from "./corrections.js";
import { fitCrop, nameRatio } from "./crop.js";
import { imageStats, medianStats } from "./imageStats.js";
import { cameraKey, learnStyle, lightroomHabits, SAMPLE_STYLE } from "./learnStyle.js";
import { qualityCheck, recipeFor } from "./recipeFor.js";

/** A flat picture of one colour. */
const flat = (r: number, g: number, b: number, size = 32): Rgba => {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) data.set([r, g, b, 255], i * 4);
  return { width: size, height: size, data };
};

/** A left-to-right ramp from `lo` to `hi` grey. */
const ramp = (lo: number, hi: number, size = 64): Rgba => {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set([lo + ((hi - lo) * x) / (size - 1), lo + ((hi - lo) * x) / (size - 1), lo + ((hi - lo) * x) / (size - 1), 255], (y * size + x) * 4);
  return { width: size, height: size, data };
};

describe("imageStats", () => {
  it("measures lightness, spread, colour lean and clipping", () => {
    const grey = imageStats(flat(119, 119, 119));
    expect(grey.meanL).toBeCloseTo(50, 0);
    expect(grey.stdL).toBeCloseTo(0, 1);
    expect(Math.abs(grey.meanA)).toBeLessThan(1);
    expect(grey.meanChroma).toBeLessThan(1);

    const warm = imageStats(flat(200, 150, 90));
    expect(warm.meanB).toBeGreaterThan(20);
    expect(warm.meanChroma).toBeGreaterThan(20);

    const contrasty = imageStats(ramp(0, 255));
    expect(contrasty.stdL).toBeGreaterThan(20);
    expect(contrasty.p5L).toBeLessThan(15);
    expect(contrasty.p95L).toBeGreaterThan(90);
    expect(contrasty.clippedHigh).toBeGreaterThan(0);
    expect(contrasty.clippedLow).toBeGreaterThan(0);
  });

  it("combines measurements by the median, so one odd frame does not move the look", () => {
    const stats = [imageStats(flat(50, 50, 50)), imageStats(flat(120, 120, 120)), imageStats(flat(250, 250, 250))];
    expect(medianStats(stats).meanL).toBeCloseTo(stats[1]!.meanL, 5);
  });
});

describe("learnStyle", () => {
  const refs = [flat(210, 170, 120), flat(200, 160, 110), flat(220, 180, 130)].map((img) => ({ stats: imageStats(img) }));
  const lrRecipe = { version: "1.0" as const, assetType: "photo" as const, adjustments: { contrast: -10, shadows: 20 } };

  it("learns targets from the pixels when the references carry no Lightroom settings", () => {
    const profile = learnStyle(refs, { id: "x", name: "Warm" });
    expect(profile.source).toBe("pixels");
    expect(profile.targets!.meanB).toBeGreaterThan(15);
    expect(profile.baseAdjustments).toEqual({});
    expect(profile.summary).toMatch(/warm tones/);
  });

  it("prefers the photographer's own Lightroom numbers when most references carry them", () => {
    const profile = learnStyle(
      refs.map((r, i) => (i < 2 ? { ...r, recipe: lrRecipe } : r)),
      { id: "x", name: "Lr" },
    );
    expect(profile.source).toBe("xmp");
    expect(profile.baseAdjustments).toEqual({ contrast: -10, shadows: 20 });
    expect(profile.targets).toBeDefined();
  });

  it("refuses to learn from nothing", () => {
    expect(() => learnStyle([], { id: "x", name: "y" })).toThrow(/at least one/);
  });

  it("learns the photographer's Lightroom habits: profile, lens corrections and a camera's as-shot balance when their As Shot edits agree", () => {
    const lr = (whiteBalance: string, temperature: number, tint: number, camera = "canon eos r6") => ({ whiteBalance, temperature, tint, cameraProfile: "Adobe Standard", processVersion: "15.4", lensProfile: true, camera });
    const habits = lightroomHabits([
      { ...refs[0]!, lightroom: lr("As Shot", 5050, 15) },
      { ...refs[1]!, lightroom: lr("As Shot", 5050, 15) },
      { ...refs[2]!, lightroom: { ...lr("Custom", 4841, 12), cameraProfile: "Adobe Color", lensProfile: false } },
      // Another body on auto balance: its readings disagree, so there is no anchor for it.
      { ...refs[0]!, lightroom: lr("As Shot", 4300, 8, "sony ilce-7m4") },
      { ...refs[1]!, lightroom: lr("As Shot", 5600, 20, "sony ilce-7m4") },
    ])!;
    expect(habits).toEqual({ cameraProfile: "Adobe Standard", processVersion: "15.4", lensCorrections: true, asShot: { "canon eos r6": { tempK: 5050, tint: 15, frames: 2 } } });
    expect(lightroomHabits(refs)).toBeUndefined();
    expect(cameraKey("Canon", " Canon EOS R6 ")).toBe("canon eos r6");
    expect(cameraKey("SONY", "ILCE-7M4")).toBe("sony ilce-7m4");

    const profile = learnStyle(refs.map((r, i) => ({ ...r, recipe: lrRecipe, lightroom: lr("As Shot", 5050, 15 + (i % 2)) })), { id: "x", name: "Lr" });
    expect(profile.lightroom).toMatchObject({ cameraProfile: "Adobe Standard", asShot: { "canon eos r6": { frames: 3 } } });
    expect(profile.summary).toMatch(/Adobe Standard profile, lens corrections on, as-shot white balance known for 1 camera/);
  });
});

describe("recipeFor", () => {
  const warmBright = learnStyle([{ stats: imageStats(flat(220, 190, 150)) }], { id: "s", name: "s" });

  it("brightens and warms a dark, cool frame toward the look, and does the opposite to a bright, warm one", () => {
    const dark = recipeFor(imageStats(flat(60, 70, 90)), warmBright).adjustments;
    expect(dark.exposure).toBeGreaterThan(0.5);
    // Warmth is a shift from the camera's balance, never an invented absolute Kelvin.
    expect(dark.whiteBalance!.shiftK!).toBeGreaterThan(0);
    expect(dark.whiteBalance!.tempK).toBeUndefined();

    const bright = recipeFor(imageStats(flat(250, 240, 230)), warmBright).adjustments;
    expect(bright.exposure).toBeLessThan(0);
  });

  it("starts from the style's base adjustments and only corrects on top", () => {
    const recipe = recipeFor(warmBright.targets ? { ...warmBright.targets } : imageStats(flat(220, 190, 150)), { ...SAMPLE_STYLE, targets: warmBright.targets });
    // The frame already matches the targets, so the base stays as it is (within rounding).
    expect(recipe.adjustments.highlights).toBe(SAMPLE_STYLE.baseAdjustments.highlights);
    expect(recipe.adjustments.shadows).toBe(SAMPLE_STYLE.baseAdjustments.shadows);
    expect(Math.abs(recipe.adjustments.exposure ?? 0)).toBeLessThan(0.05);
    expect(recipe.sourceStyleProfileId).toBe(SAMPLE_STYLE.id);
  });

  it("falls back to the base adjustments alone when a style has no targets", () => {
    const recipe = recipeFor(imageStats(flat(60, 70, 90)), { ...SAMPLE_STYLE, targets: undefined });
    expect(recipe.adjustments).toEqual(SAMPLE_STYLE.baseAdjustments);
  });
});

describe("qualityCheck", () => {
  it("passes a frame near the look and flags clipping, weak match and badly lit faces", () => {
    const t = SAMPLE_STYLE.targets!;
    expect(qualityCheck({ ...t }, SAMPLE_STYLE, 60)).toEqual({ ok: true, flags: [], styleMatch: 100 });
    const bad = qualityCheck({ ...t, p50L: 15, meanB: -20, clippedHigh: 0.2, clippedLow: 0.3 }, SAMPLE_STYLE, 10);
    expect(bad.ok).toBe(false);
    expect(bad.flags).toEqual(expect.arrayContaining(["style match is weak", "highlights blown out", "shadows crushed", "faces too dark"]));
    expect(bad.styleMatch).toBeLessThan(55);
  });
});

describe("crop habit and crop fitting", () => {
  it("learns how often and to which ratio the photographer crops from the exports' own sizes", () => {
    const refs = [flat(210, 170, 120), flat(200, 160, 110), flat(220, 180, 130), flat(205, 165, 115)].map((img) => ({ stats: imageStats(img) }));
    const lr = (cropped: boolean, aspect?: number) => ({ cameraProfile: "Adobe Standard", cropped, ...(aspect && { aspect }) });
    const habits = lightroomHabits([
      { ...refs[0]!, lightroom: lr(true, 0.8) },
      { ...refs[1]!, lightroom: lr(true, 0.79) },
      { ...refs[2]!, lightroom: lr(true, 0.667) },
      { ...refs[3]!, lightroom: lr(false) },
    ])!;
    expect(habits.crop).toEqual({ share: 0.75, ratio: 0.8, name: "4:5" });
    expect(nameRatio(0.74)).toBe("3:4");
    expect(nameRatio(0.9)).toBe("90:100");
  });

  it("fits a wanted rectangle to the ratio in the frame's orientation, within one percent", () => {
    const portrait = fitCrop({ wanted: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }, ratio: 0.8, frame: { width: 4000, height: 6000 } })!;
    expect((portrait.width * 4000) / (portrait.height * 6000)).toBeCloseTo(0.8, 2);
    const landscape = fitCrop({ wanted: { x: 0, y: 0, width: 1, height: 1 }, ratio: 0.8, frame: { width: 6000, height: 4000 } })!;
    expect((landscape.height * 4000) / (landscape.width * 6000)).toBeCloseTo(0.8, 2);
    expect(landscape.x + landscape.width).toBeLessThanOrEqual(1);
  });

  it("grows a crop to hold every face and refuses one that cannot", () => {
    const faces = [{ x: 0.2, y: 0.3, width: 0.1, height: 0.15 }, { x: 0.6, y: 0.3, width: 0.1, height: 0.15 }];
    const kept = fitCrop({ wanted: { x: 0.4, y: 0.2, width: 0.3, height: 0.5 }, ratio: 0.8, frame: { width: 6000, height: 4000 }, faces })!;
    for (const f of faces) {
      expect(kept.x).toBeLessThanOrEqual(f.x);
      expect(kept.x + kept.width).toBeGreaterThanOrEqual(f.x + f.width);
      expect(kept.y).toBeLessThanOrEqual(f.y);
      expect(kept.y + kept.height).toBeGreaterThanOrEqual(f.y + f.height);
    }
    // Faces at both ends of a landscape frame cannot share a 1:1 crop.
    expect(fitCrop({ wanted: { x: 0.4, y: 0.2, width: 0.3, height: 0.5 }, ratio: 1, frame: { width: 6000, height: 3000 }, faces })).toBeUndefined();
    // A "crop" of the whole frame is no crop.
    expect(fitCrop({ wanted: { x: 0, y: 0, width: 1, height: 1 }, ratio: 2 / 3, frame: { width: 6000, height: 4000 } })).toBeUndefined();
  });
});

describe("learning from the photographer's corrections", () => {
  const proposal = { exposure: 0.3, highlights: -20, shadows: 25, whiteBalance: { shiftK: 300, shiftTint: 4 } };

  it("reads what changed against the proposal, including the white balance against the camera's anchor", () => {
    expect(correctionFrom(proposal, { exposure: 0.4, highlights: -21, shadows: 40, contrast: 5 }, { whiteBalance: "As Shot" }, { tempK: 5050, tint: 15 })).toEqual({ exposure: 0.1, shadows: 15, contrast: 5, shiftK: -300, shiftTint: -4 });
    expect(correctionFrom(proposal, { exposure: 0.3, highlights: -20, shadows: 25 }, { whiteBalance: "Custom", temperature: 5350, tint: 19 }, { tempK: 5050, tint: 15 })).toBeUndefined();
    expect(correctionFrom(proposal, { exposure: 0.3, highlights: -20, shadows: 25, crop: { x: 0.1, y: 0, width: 0.8, height: 1 } }, { whiteBalance: "Custom", temperature: 4850, tint: 19 }, { tempK: 5050, tint: 15 })).toEqual({ shiftK: -500, cropped: true });
  });

  it("nudges the base by a fifth of a consistent move over enough frames, and not for mixed or few moves", () => {
    const style = { ...SAMPLE_STYLE, baseAdjustments: { exposure: 0.1, shadows: 18 } };
    const consistent = Array.from({ length: 12 }, (_, i) => ({ exposure: i === 3 ? -0.05 : 0.1, shadows: i % 2 ? 10 : -10 }));
    const { style: nudged, lessons } = nudgeStyle(style, consistent);
    expect(lessons).toEqual([{ path: "exposure", frames: 12, median: 0.1, nudgedBy: 0.02 }]);
    expect(nudged.baseAdjustments.exposure).toBeCloseTo(0.12, 5);
    expect(nudged.baseAdjustments.shadows).toBe(18);
    expect(nudged.version).toBe(style.version + 1);
    const few = nudgeStyle(style, consistent.slice(0, 5));
    expect(few.lessons).toEqual([]);
    expect(few.style).toBe(style);
  });
});
