import { HSL_COLORS, type EditRecipe, type HslColor, type RecipeAdjustments, type ReferenceLightroom } from "@vivahlens/core";

// Camera Raw (crs:) develop settings: how a recipe is written for Lightroom, and how a finished Lightroom photo's settings
// are read back to learn a style from the photographer's own numbers.

const NS = "http://ns.adobe.com/camera-raw-settings/1.0/";

/** Fields whose Camera Raw names Adobe documents or Lightroom has long written. */
export const BASIC_FIELDS = [
  "exposure",
  "contrast",
  "whiteBalance",
  "highlights",
  "shadows",
  "whites",
  "blacks",
  "vibrance",
  "saturation",
  "hsl",
  "splitToning",
  "noiseReduction",
  "sharpening",
] as const;

/** Fields whose names come from ExifTool's table rather than Adobe's documentation; Lightroom reads them like any other. */
export const EXTENDED_FIELDS = ["clarity", "texture", "dehaze", "toneCurve", "crop", "vignette", "grain"] as const;

/** Recipe fields translated to Camera Raw settings. */
export const SUPPORTED_FIELDS = [...BASIC_FIELDS, ...EXTENDED_FIELDS] as const;

const signed = (n: number, digits = 0): string => {
  const s = n.toFixed(digits);
  return n > 0 ? `+${s}` : s;
};
const int = (n: number) => String(Math.round(n));
const sint = (n: number) => signed(Math.round(n));
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export interface CrsOutput {
  /** `crs:` attributes, by name without the prefix. */
  attributes: Record<string, string>;
  /** Settings that are lists, written as child elements (`<crs:Name><rdf:Seq><rdf:li>â€¦`): the tone curve. */
  sequences: Record<string, string[]>;
  /** What in the recipe could not be written, and why, for the photographer to see. */
  warnings: string[];
}

/** The tone curve as Camera Raw stores it: integer "x, y" points on 0â€“255, from the first to the last, ending at the corners. */
function toneCurvePoints(curve: readonly { input: number; output: number }[]): string[] | undefined {
  const byInput = new Map<number, number>();
  for (const p of curve) byInput.set(clamp(Math.round(p.input), 0, 255), clamp(Math.round(p.output), 0, 255));
  const points = [...byInput].sort(([a], [b]) => a - b);
  if (points.length < 2 && !(points.length === 1 && points[0]![0] !== 0 && points[0]![0] !== 255)) return undefined;
  if (points[0]![0] !== 0) points.unshift([0, 0]);
  if (points.at(-1)![0] !== 255) points.push([255, 255]);
  if (points.every(([x, y]) => x === y)) return undefined; // a straight line changes nothing
  return points.map(([x, y]) => `${x}, ${y}`);
}

const fraction = (n: number) => String(Number(n.toFixed(6)));

/** What the sidecar is for, beyond the recipe: the file's kind and the photographer's Lightroom habits. */
export interface CrsContext {
  /** A camera RAW (default): absolute white balance, camera profiles and lens profiles apply. A JPEG takes relative balance only. */
  raw?: boolean;
  /** Lightroom's as-shot temperature and tint for this frame, when known from the photographer's own "As Shot" edits of the same camera. */
  asShot?: { tempK: number; tint: number };
  /** "Adobe Standard", "Adobe Color", "Camera Faithful"… (RAW only). */
  cameraProfile?: string;
  /** Lightroom's process version to write ("15.4"); the default, "11.0", is read by every Lightroom since 7.3. */
  processVersion?: string;
  /** Lens profile corrections and chromatic-aberration removal; on by default for RAW, as photographers leave them. */
  lensCorrections?: boolean;
}

/** Kelvin per unit of Lightroom's relative temperature slider for JPEGs (−100…100). Approximate; Adobe does not publish it. */
const JPEG_K_PER_UNIT = 30;
/** Shifts smaller than these are invisible; the camera's own balance is kept. */
const MIN_SHIFT_K = 100;
const MIN_SHIFT_TINT = 3;

const describeShift = (shiftK: number, shiftTint: number): string => {
  const parts: string[] = [];
  if (Math.abs(shiftK) >= MIN_SHIFT_K) parts.push(`${Math.abs(Math.round(shiftK))} K ${shiftK > 0 ? "warmer" : "cooler"}`);
  if (Math.abs(shiftTint) >= MIN_SHIFT_TINT) parts.push(`tint ${signed(Math.round(shiftTint))}`);
  return parts.join(", ");
};

/**
 * The white-balance attributes for a recipe. Lightroom stores a RAW file's balance as absolute Kelvin and tint, which only
 * Lightroom can read off the camera; so a shift from the camera's balance is written as "Custom" only when the as-shot
 * values are known (`ctx.asShot`), written relatively for a JPEG, and otherwise left at "As Shot" with a warning.
 */
export function whiteBalanceAttrs(wb: RecipeAdjustments["whiteBalance"], ctx: CrsContext, warnings: string[]): Record<string, string> {
  const raw = ctx.raw ?? true;
  const shiftK = wb?.shiftK ?? 0;
  if (wb?.tempK !== undefined) {
    const tint = (wb.tint ?? ctx.asShot?.tint ?? 0) + (wb.shiftTint ?? 0);
    if (!raw) {
      // A JPEG has no Kelvin: the photographer's fixed balance becomes a move from daylight.
      return { WhiteBalance: "Custom", IncrementalTemperature: sint(clamp((wb.tempK - 5500 + shiftK) / JPEG_K_PER_UNIT, -100, 100)), IncrementalTint: sint(clamp(tint, -100, 100)) };
    }
    return { WhiteBalance: "Custom", Temperature: int(clamp(wb.tempK + shiftK, 2000, 50000)), Tint: sint(clamp(tint, -150, 150)) };
  }
  const shiftTint = (wb?.tint ?? 0) + (wb?.shiftTint ?? 0);
  const wanted = describeShift(shiftK, shiftTint);
  if (!wanted) return { WhiteBalance: "As Shot" };
  if (!raw) return { WhiteBalance: "Custom", IncrementalTemperature: sint(clamp(shiftK / JPEG_K_PER_UNIT, -100, 100)), IncrementalTint: sint(clamp(shiftTint, -100, 100)) };
  if (ctx.asShot) return { WhiteBalance: "Custom", Temperature: int(clamp(ctx.asShot.tempK + shiftK, 2000, 50000)), Tint: sint(clamp(ctx.asShot.tint + shiftTint, -150, 150)) };
  warnings.push(`White balance ${wanted} than the camera's was wanted, but a RAW file's balance in Kelvin is known only to Lightroom, so the camera's own is kept: nudge it by hand.`);
  return { WhiteBalance: "As Shot" };
}

/**
 * The recipe as Lightroom will actually apply it from the sidecar: a white-balance shift that cannot be written for this
 * file is dropped, and said, so previews and notes agree with the render.
 */
export function asLightroomApplies(recipe: EditRecipe, ctx: CrsContext): { recipe: EditRecipe; dropped?: string } {
  const warnings: string[] = [];
  whiteBalanceAttrs(recipe.adjustments.whiteBalance, ctx, warnings);
  if (warnings.length === 0) return { recipe };
  const { whiteBalance, ...rest } = recipe.adjustments;
  void whiteBalance;
  return { recipe: { ...recipe, adjustments: rest }, dropped: warnings[0] };
}

/**
 * Maps an EditRecipe to Camera Raw (crs:) develop settings, as read by Lightroom, ACR and Bridge. Only fields listed in
 * `fields` are translated (the default is everything this adapter supports).
 */
export function compileToCrs(recipe: EditRecipe, fields: readonly string[] = SUPPORTED_FIELDS, ctx: CrsContext = {}): CrsOutput {
  const a = recipe.adjustments;
  const use = (name: string) => fields.includes(name);
  const raw = ctx.raw ?? true;
  const out: CrsOutput = { attributes: { Version: "15.0", ProcessVersion: ctx.processVersion ?? "11.0", HasSettings: "True" }, sequences: {}, warnings: [] };
  const attrs = out.attributes;
  if (raw && ctx.cameraProfile) attrs.CameraProfile = ctx.cameraProfile;
  if (raw && (ctx.lensCorrections ?? true)) {
    attrs.LensProfileEnable = "1";
    attrs.LensProfileSetup = "LensDefaults";
    attrs.AutoLateralCA = "1";
  }

  if (a.exposure !== undefined && use("exposure")) attrs.Exposure2012 = signed(a.exposure, 2);
  if (a.contrast !== undefined && use("contrast")) attrs.Contrast2012 = sint(a.contrast);
  if (a.highlights !== undefined && use("highlights")) attrs.Highlights2012 = sint(a.highlights);
  if (a.shadows !== undefined && use("shadows")) attrs.Shadows2012 = sint(a.shadows);
  if (a.whites !== undefined && use("whites")) attrs.Whites2012 = sint(a.whites);
  if (a.blacks !== undefined && use("blacks")) attrs.Blacks2012 = sint(a.blacks);
  if (a.vibrance !== undefined && use("vibrance")) attrs.Vibrance = sint(a.vibrance);
  if (a.saturation !== undefined && use("saturation")) attrs.Saturation = sint(a.saturation);
  if (a.clarity !== undefined && use("clarity")) attrs.Clarity2012 = sint(a.clarity);
  if (a.texture !== undefined && use("texture")) attrs.Texture = sint(a.texture);
  if (a.dehaze !== undefined && use("dehaze")) attrs.Dehaze = sint(a.dehaze);

  if (use("whiteBalance")) Object.assign(attrs, whiteBalanceAttrs(a.whiteBalance, ctx, out.warnings));

  if (use("hsl")) {
    for (const color of HSL_COLORS) {
      const band = a.hsl?.[color];
      if (!band) continue;
      const name = color[0]!.toUpperCase() + color.slice(1);
      if (band.hue !== undefined) attrs[`HueAdjustment${name}`] = sint(band.hue);
      if (band.saturation !== undefined) attrs[`SaturationAdjustment${name}`] = sint(band.saturation);
      if (band.luminance !== undefined) attrs[`LuminanceAdjustment${name}`] = sint(band.luminance);
    }
  }

  const st = a.splitToning;
  if (st && use("splitToning")) {
    if (st.highlightHue !== undefined) attrs.SplitToningHighlightHue = int(st.highlightHue);
    if (st.highlightSaturation !== undefined) attrs.SplitToningHighlightSaturation = int(st.highlightSaturation);
    if (st.shadowHue !== undefined) attrs.SplitToningShadowHue = int(st.shadowHue);
    if (st.shadowSaturation !== undefined) attrs.SplitToningShadowSaturation = int(st.shadowSaturation);
    if (st.balance !== undefined) attrs.SplitToningBalance = sint(st.balance);
  }

  if (use("noiseReduction")) {
    if (a.noiseReduction?.luminance !== undefined) attrs.LuminanceSmoothing = int(a.noiseReduction.luminance);
    if (a.noiseReduction?.color !== undefined) attrs.ColorNoiseReduction = int(a.noiseReduction.color);
  }
  if (use("sharpening")) {
    if (a.sharpening?.amount !== undefined) attrs.Sharpness = int(a.sharpening.amount);
    if (a.sharpening?.radius !== undefined) attrs.SharpenRadius = signed(a.sharpening.radius, 1);
  }

  const v = a.vignette;
  if (v && use("vignette")) {
    if (v.amount !== undefined) attrs.PostCropVignetteAmount = sint(v.amount);
    if (v.midpoint !== undefined) attrs.PostCropVignetteMidpoint = int(v.midpoint);
    if (v.feather !== undefined) attrs.PostCropVignetteFeather = int(v.feather);
    if (v.roundness !== undefined) attrs.PostCropVignetteRoundness = sint(v.roundness);
    if (Object.values(v).some((x) => x !== undefined)) attrs.PostCropVignetteStyle = "1"; // highlight priority
  }

  const g = a.grain;
  if (g && use("grain")) {
    if (g.amount !== undefined) attrs.GrainAmount = int(g.amount);
    if (g.size !== undefined) attrs.GrainSize = int(g.size);
    if (g.roughness !== undefined) attrs.GrainFrequency = int(g.roughness);
  }

  if (a.toneCurve && use("toneCurve")) {
    const points = toneCurvePoints(a.toneCurve);
    if (points) {
      out.sequences.ToneCurvePV2012 = points;
      attrs.ToneCurveName2012 = "Custom";
    } else if (a.toneCurve.length > 0) {
      out.warnings.push("The tone curve has fewer than two distinct points or changes nothing, so it was not written.");
    }
  }

  const c = a.crop;
  if (c && use("crop")) {
    const hasRectangle = c.x !== undefined && c.y !== undefined && c.width !== undefined && c.height !== undefined;
    if (!hasRectangle) {
      // The sidecar has no aspect-ratio setting: the rectangle itself is the crop, and it depends on the photo's size.
      out.warnings.push("A crop needs a rectangle (x, y, width, height as fractions of the photo); an aspect ratio or angle alone was not applied.");
    } else {
      const left = clamp(c.x!, 0, 1);
      const top = clamp(c.y!, 0, 1);
      const right = clamp(c.x! + c.width!, 0, 1);
      const bottom = clamp(c.y! + c.height!, 0, 1);
      if (right - left <= 0 || bottom - top <= 0) {
        out.warnings.push("The crop rectangle is empty or outside the photo, so it was not applied.");
      } else {
        attrs.HasCrop = "True";
        attrs.CropLeft = fraction(left);
        attrs.CropTop = fraction(top);
        attrs.CropRight = fraction(right);
        attrs.CropBottom = fraction(bottom);
        attrs.CropAngle = fraction(c.rotationDeg ?? 0);
        attrs.CropConstrainToWarp = "0";
        if (c.rotationDeg) out.warnings.push("The direction of the crop angle has not been verified in Lightroom; check straightened photos.");
      }
    }
  }

  return out;
}

/** Just the attributes: the settings that fit on the `rdf:Description` element. */
export function compileToCrsSettings(recipe: EditRecipe, fields?: readonly string[], ctx?: CrsContext): Record<string, string> {
  return compileToCrs(recipe, fields, ctx).attributes;
}

const escapeText = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const escapeAttr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

const sequenceXml = (name: string, items: readonly string[], indent: string) =>
  `${indent}<crs:${name}>\n${indent} <rdf:Seq>\n${items.map((i) => `${indent}  <rdf:li>${escapeText(i)}</rdf:li>`).join("\n")}\n${indent} </rdf:Seq>\n${indent}</crs:${name}>`;

/** An XMP packet holding the given Camera Raw settings, as Lightroom's cloud API and sidecar files take it. */
export function buildXmp(settings: Record<string, string>, sequences: Record<string, readonly string[]> = {}): string {
  const body = Object.entries(settings)
    .map(([k, v]) => `   crs:${k}="${escapeAttr(v)}"`)
    .join("\n");
  const children = Object.entries(sequences).map(([name, items]) => sequenceXml(name, items, "  "));
  const description = children.length ? `${body}>\n${children.join("\n")}\n  </rdf:Description>` : `${body}/>`;
  return `<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
   xmlns:crs="${NS}"
${description}
 </rdf:RDF>
</x:xmpmeta>
`;
}

/** The XMP develop packet for a recipe. */
export function recipeToXmp(recipe: EditRecipe, ctx: CrsContext = {}): { xmp: string; warnings: string[] } {
  const { attributes, sequences, warnings } = compileToCrs(recipe, SUPPORTED_FIELDS, ctx);
  return { xmp: buildXmp(attributes, sequences), warnings };
}

/**
 * Lightroom's own bookkeeping in a finished photo's XMP: how the photographer's Lightroom was set up when they made it.
 * Undefined when the packet carries no Camera Raw settings at all.
 */
export function readLightroomSetup(xmp: string): ReferenceLightroom | undefined {
  const s = readCrsSettings(xmp);
  if (Object.keys(s).length === 0) return undefined;
  const num = (key: string): number | undefined => {
    const n = Number(s[key]);
    return s[key] !== undefined && s[key] !== "" && Number.isFinite(n) ? n : undefined;
  };
  const flag = (key: string): boolean | undefined => (s[key] === undefined ? undefined : s[key] === "1" || s[key] === "True");
  const setup: ReferenceLightroom = {
    ...(s.WhiteBalance && { whiteBalance: s.WhiteBalance }),
    ...(num("Temperature") !== undefined && { temperature: num("Temperature") }),
    ...(num("Tint") !== undefined && { tint: num("Tint") }),
    ...(s.CameraProfile && { cameraProfile: s.CameraProfile }),
    ...(s.ProcessVersion && { processVersion: s.ProcessVersion }),
    ...(flag("LensProfileEnable") !== undefined && { lensProfile: flag("LensProfileEnable") }),
    ...(s.HasCrop !== undefined && { cropped: s.HasCrop === "True" }),
  };
  // Mask-based corrections live in child elements, not attributes: their names say what kind of retouching was done.
  const masks = [...xmp.matchAll(/crs:CorrectionName="([^"]*)"/g)].map((m) => m[1]!).filter(Boolean);
  if (masks.length) setup.masks = masks;
  return Object.keys(setup).length ? setup : undefined;
}


/** The text items of a list setting stored as `<crs:Name><rdf:Seq><rdf:li>â€¦</rdf:li>â€¦</rdf:Seq></crs:Name>`, such as the tone curve. */
export function readCrsSequence(xmp: string, name: string): string[] {
  const element = new RegExp(`<crs:${name}\\b[^>]*>([\\s\\S]*?)</crs:${name}>`).exec(xmp);
  if (!element) return [];
  return [...element[1]!.matchAll(/<rdf:li>([^<]*)<\/rdf:li>/g)].map((m) => m[1]!.trim());
}

/** Camera Raw settings from an XMP packet: attribute form (`crs:Key="v"`) and simple element form (`<crs:Key>v</crs:Key>`). */
export function readCrsSettings(xmp: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of xmp.matchAll(/\bcrs:([A-Za-z0-9]+)="([^"]*)"/g)) out[m[1]!] = m[2]!;
  for (const m of xmp.matchAll(/<crs:([A-Za-z0-9]+)>([^<]*)<\/crs:\1>/g)) out[m[1]!] ??= m[2]!.trim();
  return out;
}

/**
 * Reverse of `compileToCrsSettings`: turns a finished Lightroom/Camera Raw edit into an EditRecipe, so a style
 * can be learned from the photographer's own numbers instead of an LLM's guess. Values are clamped to the recipe
 * ranges. As-shot white balance is skipped because it describes the scene, not the photographer's style.
 */
export function parseCrsToRecipe(xmp: string): EditRecipe | undefined {
  const s = readCrsSettings(xmp);
  if (s.HasSettings === undefined && !Object.keys(s).some((k) => k.endsWith("2012"))) return undefined;

  const num = (key: string): number | undefined => {
    const raw = s[key];
    if (raw === undefined || raw.trim() === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const adj: RecipeAdjustments = {};
  const set = <K extends keyof RecipeAdjustments>(k: K, v: RecipeAdjustments[K] | undefined) => {
    if (v !== undefined) adj[k] = v;
  };
  const slider = (key: string) => {
    const n = num(key);
    return n === undefined ? undefined : clamp(n, -100, 100);
  };
  const percent = (key: string) => {
    const n = num(key);
    return n === undefined ? undefined : clamp(n, 0, 100);
  };

  const exposure = num("Exposure2012");
  set("exposure", exposure === undefined ? undefined : clamp(exposure, -5, 5));
  set("contrast", slider("Contrast2012"));
  set("highlights", slider("Highlights2012"));
  set("shadows", slider("Shadows2012"));
  set("whites", slider("Whites2012"));
  set("blacks", slider("Blacks2012"));
  set("vibrance", slider("Vibrance"));
  set("saturation", slider("Saturation"));
  set("clarity", slider("Clarity2012"));
  set("texture", slider("Texture"));
  set("dehaze", slider("Dehaze"));

  if (s.WhiteBalance === "Custom") {
    const temp = num("Temperature");
    const tint = num("Tint");
    const wb: NonNullable<RecipeAdjustments["whiteBalance"]> = {};
    if (temp !== undefined) wb.tempK = clamp(temp, 2000, 50000);
    if (tint !== undefined) wb.tint = clamp(tint, -150, 150);
    if (Object.keys(wb).length) adj.whiteBalance = wb;
  }

  const hsl: Partial<Record<HslColor, { hue?: number; saturation?: number; luminance?: number }>> = {};
  for (const color of HSL_COLORS) {
    const name = color[0]!.toUpperCase() + color.slice(1);
    const hue = slider(`HueAdjustment${name}`);
    const sat = slider(`SaturationAdjustment${name}`);
    const lum = slider(`LuminanceAdjustment${name}`);
    if (hue !== undefined || sat !== undefined || lum !== undefined) {
      hsl[color] = { ...(hue !== undefined && { hue }), ...(sat !== undefined && { saturation: sat }), ...(lum !== undefined && { luminance: lum }) };
    }
  }
  if (Object.keys(hsl).length) adj.hsl = hsl;

  const st: NonNullable<RecipeAdjustments["splitToning"]> = {};
  const hh = num("SplitToningHighlightHue");
  const hs = num("SplitToningHighlightSaturation");
  const sh = num("SplitToningShadowHue");
  const ss = num("SplitToningShadowSaturation");
  const bal = num("SplitToningBalance");
  if (hh !== undefined) st.highlightHue = clamp(hh, 0, 360);
  if (hs !== undefined) st.highlightSaturation = clamp(hs, 0, 100);
  if (sh !== undefined) st.shadowHue = clamp(sh, 0, 360);
  if (ss !== undefined) st.shadowSaturation = clamp(ss, 0, 100);
  if (bal !== undefined) st.balance = clamp(bal, -100, 100);
  if (Object.keys(st).length) adj.splitToning = st;

  const nrL = num("LuminanceSmoothing");
  const nrC = num("ColorNoiseReduction");
  if (nrL !== undefined || nrC !== undefined) {
    adj.noiseReduction = { ...(nrL !== undefined && { luminance: clamp(nrL, 0, 100) }), ...(nrC !== undefined && { color: clamp(nrC, 0, 100) }) };
  }
  const amount = num("Sharpness");
  const radius = num("SharpenRadius");
  if (amount !== undefined || radius !== undefined) {
    adj.sharpening = { ...(amount !== undefined && { amount: clamp(amount, 0, 150) }), ...(radius !== undefined && { radius: clamp(radius, 0.5, 3) }) };
  }

  const vignette = { amount: slider("PostCropVignetteAmount"), midpoint: percent("PostCropVignetteMidpoint"), feather: percent("PostCropVignetteFeather"), roundness: slider("PostCropVignetteRoundness") };
  if (Object.values(vignette).some((v) => v !== undefined)) adj.vignette = Object.fromEntries(Object.entries(vignette).filter(([, v]) => v !== undefined));
  const grain = { amount: percent("GrainAmount"), size: percent("GrainSize"), roughness: percent("GrainFrequency") };
  if (Object.values(grain).some((v) => v !== undefined)) adj.grain = Object.fromEntries(Object.entries(grain).filter(([, v]) => v !== undefined));

  const curve = readCrsSequence(xmp, "ToneCurvePV2012")
    .map((item) => /^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$/.exec(item))
    .flatMap((m) => (m ? [{ input: clamp(Number(m[1]), 0, 255), output: clamp(Number(m[2]), 0, 255) }] : []));
  // A curve that is the straight line from corner to corner is Lightroom's way of saying "no curve".
  if (curve.length >= 2 && curve.some((p) => p.input !== p.output)) adj.toneCurve = curve;

  if (s.HasCrop === "True") {
    const [left, top, right, bottom] = ["CropLeft", "CropTop", "CropRight", "CropBottom"].map((k) => num(k));
    if (left !== undefined && top !== undefined && right !== undefined && bottom !== undefined && right > left && bottom > top) {
      const angle = num("CropAngle");
      const round6 = (n: number) => Number(n.toFixed(6));
      const l = clamp(left, 0, 1);
      const t = clamp(top, 0, 1);
      adj.crop = { x: l, y: t, width: round6(clamp(right, 0, 1) - l), height: round6(clamp(bottom, 0, 1) - t), ...(angle !== undefined && angle !== 0 && { rotationDeg: angle }) };
    }
  }

  return { version: "1.0", assetType: "photo", adjustments: adj };
}

