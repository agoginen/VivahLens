import { HSL_COLORS, type EditRecipe, type HslColor, type RecipeAdjustments } from "@vivahlens/core";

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

/**
 * Maps an EditRecipe to Camera Raw (crs:) develop settings, as read by Lightroom, ACR and Bridge. Only fields listed in
 * `fields` are translated (the default is everything this adapter supports).
 */
export function compileToCrs(recipe: EditRecipe, fields: readonly string[] = SUPPORTED_FIELDS): CrsOutput {
  const a = recipe.adjustments;
  const use = (name: string) => fields.includes(name);
  const out: CrsOutput = { attributes: { Version: "15.0", ProcessVersion: "11.0", HasSettings: "True" }, sequences: {}, warnings: [] };
  const attrs = out.attributes;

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

  const wb = a.whiteBalance;
  if (use("whiteBalance")) {
    if (wb && (wb.tempK !== undefined || wb.tint !== undefined)) attrs.WhiteBalance = "Custom";
    if (wb?.tempK !== undefined) attrs.Temperature = int(wb.tempK);
    if (wb?.tint !== undefined) attrs.Tint = sint(wb.tint);
  }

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
export function compileToCrsSettings(recipe: EditRecipe, fields?: readonly string[]): Record<string, string> {
  return compileToCrs(recipe, fields).attributes;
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
export function recipeToXmp(recipe: EditRecipe): { xmp: string; warnings: string[] } {
  const { attributes, sequences, warnings } = compileToCrs(recipe);
  return { xmp: buildXmp(attributes, sequences), warnings };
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

