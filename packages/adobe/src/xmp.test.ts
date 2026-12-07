import { describe, expect, it } from "vitest";
import type { EditRecipe } from "@vivahlens/core";
import { asLightroomApplies, buildXmp, compileToCrs, compileToCrsSettings, parseCrsToRecipe, readLightroomSetup, whiteBalanceAttrs } from "./xmp.js";

const recipe: EditRecipe = {
  version: "1.0",
  assetType: "photo",
  adjustments: {
    exposure: 0.35,
    contrast: -12,
    highlights: -40,
    shadows: 25,
    vibrance: 10,
    whiteBalance: { tempK: 5200, tint: 4 },
    hsl: { orange: { hue: 5, luminance: -8 } },
    splitToning: { highlightHue: 40, highlightSaturation: 20, balance: -10 },
    noiseReduction: { luminance: 20 },
    sharpening: { amount: 40, radius: 1.2 },
  },
};

describe("parseCrsToRecipe", () => {
  it("round-trips what the adapter writes", () => {
    const xmp = buildXmp(compileToCrsSettings(recipe));
    expect(parseCrsToRecipe(xmp)).toEqual(recipe);
  });

  it("round-trips the extended settings: clarity, texture, dehaze, vignette, grain, tone curve and crop", () => {
    const extended: EditRecipe = {
      version: "1.0",
      assetType: "photo",
      adjustments: {
        exposure: 0.2,
        clarity: 12,
        texture: -8,
        dehaze: 15,
        vignette: { amount: -20, midpoint: 40, feather: 60, roundness: 5 },
        grain: { amount: 18, size: 25, roughness: 50 },
        toneCurve: [{ input: 0, output: 0 }, { input: 64, output: 57 }, { input: 192, output: 200 }, { input: 255, output: 255 }],
        crop: { x: 0.05, y: 0.1, width: 0.8, height: 0.7, rotationDeg: 1.5 },
      },
    };
    const { attributes, sequences } = compileToCrs(extended);
    expect(parseCrsToRecipe(buildXmp(attributes, sequences))).toEqual(extended);
  });

  it("reads a curve Lightroom wrote, ignores a straight one, and a crop that is not turned on", () => {
    const lightroomCurve = `<rdf:Description xmlns:crs="x" crs:HasSettings="True" crs:HasCrop="False" crs:CropLeft="0.1" crs:CropTop="0.1" crs:CropRight="0.9" crs:CropBottom="0.9">
  <crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>71, 60</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012></rdf:Description>`;
    const parsed = parseCrsToRecipe(lightroomCurve)!;
    expect(parsed.adjustments.toneCurve).toEqual([{ input: 0, output: 0 }, { input: 71, output: 60 }, { input: 255, output: 255 }]);
    expect(parsed.adjustments.crop).toBeUndefined();

    const straight = `<rdf:Description xmlns:crs="x" crs:HasSettings="True"><crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012></rdf:Description>`;
    expect(parseCrsToRecipe(straight)!.adjustments.toneCurve).toBeUndefined();
  });

  it("ignores as-shot white balance and clamps out-of-range values", () => {
    const xmp = `<rdf:Description xmlns:crs="x" crs:HasSettings="True" crs:WhiteBalance="As Shot" crs:Temperature="6500" crs:Exposure2012="+9.00" crs:Contrast2012="-250"/>`;
    expect(parseCrsToRecipe(xmp)!.adjustments).toEqual({ exposure: 5, contrast: -100 });
  });

  it("reads element-form settings and returns undefined for files without develop settings", () => {
    const withElements = `<rdf:Description xmlns:crs="x" crs:HasSettings="True"><crs:Exposure2012>+0.50</crs:Exposure2012></rdf:Description>`;
    expect(parseCrsToRecipe(withElements)!.adjustments.exposure).toBe(0.5);
    expect(parseCrsToRecipe(`<rdf:Description xmp:Rating="4"/>`)).toBeUndefined();
  });

  it("reads how the photographer's Lightroom was set up", () => {
    const xmp = `<rdf:Description xmlns:crs="x" crs:ProcessVersion="15.4" crs:WhiteBalance="As Shot" crs:Temperature="5050" crs:Tint="+15" crs:CameraProfile="Adobe Standard" crs:LensProfileEnable="1" crs:AutoLateralCA="1"/>`;
    expect(readLightroomSetup(xmp)).toEqual({ whiteBalance: "As Shot", temperature: 5050, tint: 15, cameraProfile: "Adobe Standard", processVersion: "15.4", lensProfile: true });
    expect(readLightroomSetup(`<rdf:Description xmlns:crs="x" crs:HasCrop="True"/>`)).toEqual({ cropped: true });
    expect(readLightroomSetup(`<rdf:Description xmp:Rating="4"/>`)).toBeUndefined();
  });
});

describe("white balance in a sidecar", () => {
  const recipeWith = (whiteBalance: EditRecipe["adjustments"]["whiteBalance"]): EditRecipe => ({ version: "1.0", assetType: "photo", adjustments: { exposure: 0.1, ...(whiteBalance && { whiteBalance }) } });
  const attrs = (wb: EditRecipe["adjustments"]["whiteBalance"], ctx = {}) => {
    const warnings: string[] = [];
    return { ...whiteBalanceAttrs(wb, ctx, warnings), ...(warnings.length && { warnings }) };
  };

  it("keeps the camera's balance unless a visible shift is wanted", () => {
    expect(attrs(undefined)).toEqual({ WhiteBalance: "As Shot" });
    expect(attrs({ shiftK: 60, shiftTint: 2 })).toEqual({ WhiteBalance: "As Shot" });
  });

  it("writes a shift as absolute values only when Lightroom's as-shot reading of that camera is known", () => {
    expect(attrs({ shiftK: -200, shiftTint: -3 }, { asShot: { tempK: 5050, tint: 15 } })).toEqual({ WhiteBalance: "Custom", Temperature: "4850", Tint: "+12" });
    const unknown = attrs({ shiftK: -200 });
    expect(unknown).toMatchObject({ WhiteBalance: "As Shot" });
    expect(unknown.warnings![0]).toMatch(/200 K cooler .* nudge it by hand/);
  });

  it("writes a JPEG's balance relatively, since a JPEG has no Kelvin", () => {
    expect(attrs({ shiftK: 300, shiftTint: 4 }, { raw: false })).toEqual({ WhiteBalance: "Custom", IncrementalTemperature: "+10", IncrementalTint: "+4" });
    expect(attrs({ tempK: 6400, tint: 5 }, { raw: false })).toEqual({ WhiteBalance: "Custom", IncrementalTemperature: "+30", IncrementalTint: "+5" });
  });

  it("adds a frame's shift to a photographer's fixed custom balance", () => {
    expect(attrs({ tempK: 5200, tint: 10, shiftK: 150, shiftTint: -2 })).toEqual({ WhiteBalance: "Custom", Temperature: "5350", Tint: "+8" });
  });

  it("drops an unwritable shift from the recipe the preview is drawn from, and says so", () => {
    const applied = asLightroomApplies(recipeWith({ shiftK: -400 }), { raw: true });
    expect(applied.recipe.adjustments).toEqual({ exposure: 0.1 });
    expect(applied.dropped).toMatch(/400 K cooler/);
    expect(asLightroomApplies(recipeWith({ shiftK: -400 }), { raw: true, asShot: { tempK: 5050, tint: 15 } })).toEqual({ recipe: recipeWith({ shiftK: -400 }) });
  });

  it("writes the photographer's profile, process version and lens corrections for a RAW, not for a JPEG", () => {
    const raw = compileToCrsSettings(recipeWith(undefined), undefined, { cameraProfile: "Adobe Standard", processVersion: "15.4" });
    expect(raw).toMatchObject({ ProcessVersion: "15.4", CameraProfile: "Adobe Standard", LensProfileEnable: "1", LensProfileSetup: "LensDefaults", AutoLateralCA: "1", WhiteBalance: "As Shot" });
    const noLens = compileToCrsSettings(recipeWith(undefined), undefined, { lensCorrections: false });
    expect(noLens.LensProfileEnable).toBeUndefined();
    expect(noLens.ProcessVersion).toBe("11.0");
    const jpeg = compileToCrsSettings(recipeWith(undefined), undefined, { raw: false, cameraProfile: "Adobe Standard" });
    expect(jpeg.CameraProfile).toBeUndefined();
    expect(jpeg.LensProfileEnable).toBeUndefined();
  });
});
