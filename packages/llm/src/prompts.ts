import { z } from "zod";
import { FRAME_SUBJECTS, HSL_COLORS, RecipeAdjustmentsSchema, type FrameSubject, type RecipeAdjustments } from "@vivahlens/core";
import type { GeminiClient, ImagePart, JsonSchema } from "./gemini.js";

// The judgement calls the pipeline makes, each as one schema-bound request. Thumbnails only; originals never go anywhere.
// Whole-number fields are asked for as INTEGER: a NUMBER that happens to be whole ("10") is where the model's JSON
// decoding has been seen to spiral into endless decimals, so only exposure (two decimal places in Lightroom) stays NUMBER.

const num = (description?: string): JsonSchema => ({ type: "NUMBER", ...(description && { description }) });
const int = (description?: string): JsonSchema => ({ type: "INTEGER", ...(description && { description }) });
const str = (description?: string): JsonSchema => ({ type: "STRING", ...(description && { description }) });

// ---------- Culling ----------

export interface FrameJudgement {
  id: string;
  /** 0 (soft) to 1 (crisp) on the main subject, not the background. */
  sharpSubject: number;
  /** 0 (shut) to 1 (open) for the main people; 1 when nobody's eyes are visible. */
  eyesOpen: number;
  /** 0 (awkward, mid-blink, mid-word) to 1 (flattering). */
  expression: number;
  /** 0 to 1. */
  composition: number;
  /** A short technical problem, when there is one. */
  technicalIssue?: string;
  /** The frame is clearly unusable for a client: badly blurred subject, severely under/over exposed, accidental shot. */
  unusable: boolean;
  /** What the frame is of: people, or one of the kinds of frame an album needs that has nobody in it. */
  subject: FrameSubject;
}

// The model scores 0–100 in whole numbers; the pipeline works in 0–1.
const score = z.number().min(0).max(100).transform((v) => v / 100);
const FrameJudgementSchema = z.object({
  id: z.string(),
  sharpSubject: score,
  eyesOpen: score,
  expression: score,
  composition: score,
  technicalIssue: z.string().nullable().optional(),
  unusable: z.boolean(),
  subject: z.enum(FRAME_SUBJECTS).optional().default("people"),
});
const JudgeReplySchema = z.object({ frames: z.array(FrameJudgementSchema), keep: z.array(z.object({ group: z.string(), frame: z.string() })) });

const JUDGE_SCHEMA: JsonSchema = {
  type: "OBJECT",
  properties: {
    frames: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: str("The frame id exactly as given"),
          subject: { type: "STRING", enum: [...FRAME_SUBJECTS], description: "people: anyone is the subject; detail: rings, jewellery, outfits, food, décor close-ups; venue: rooms, stage, mandap, wide scenes with nobody as the subject; document: invitations, signs, menus; other" },
          sharpSubject: int("0 soft to 100 crisp, judged on the main subject (faces first), not the background"),
          eyesOpen: int("0 shut to 100 open for the main people; 100 if no eyes are visible"),
          expression: int("0 awkward (mid-blink, mid-word, grimace) to 100 flattering; 100 when there are no people"),
          composition: int("0 to 100"),
          technicalIssue: { type: "STRING", nullable: true, description: "Short technical problem if any (motion blur, missed focus, badly under/over exposed, obstructed, accidental), else null" },
          unusable: { type: "BOOLEAN", description: "true only when the frame is clearly unusable for a paying client" },
        },
        required: ["id", "subject", "sharpSubject", "eyesOpen", "expression", "composition", "unusable"],
      },
    },
    keep: {
      type: "ARRAY",
      description: "For every group listed, the single frame to keep",
      items: { type: "OBJECT", properties: { group: str(), frame: str() }, required: ["group", "frame"] },
    },
  },
  required: ["frames", "keep"],
};

/**
 * Judges a batch of frames (≤ 8). Frames that belong to a burst are listed as a group, and the model picks the one to
 * keep from each group as a photographer would: open eyes, best expression, sharpest subject, then composition.
 */
export async function judgeFrames(llm: GeminiClient, args: { eventType: string; frames: { id: string; image: ImagePart }[]; groups: { id: string; frames: string[] }[] }): Promise<{ frames: FrameJudgement[]; keep: Map<string, string> }> {
  const parts: (string | ImagePart)[] = [
    `You are a professional ${args.eventType} photographer culling a shoot. Judge each frame below. A frame is "unusable" only when a client could not be given it at all. Prefer open eyes, flattering expressions and a sharp main subject; shallow depth of field with a soft background is normal and NOT a problem. Say what each frame is of: an album needs its details, venue and documents as much as its people, so judge those on sharpness and composition alone.`,
  ];
  for (const f of args.frames) parts.push(`Frame ${f.id}:`, f.image);
  if (args.groups.length) {
    parts.push(`Groups of frames shot within seconds of each other as a burst of the same moment. For each group choose exactly one frame to keep:\n${args.groups.map((g) => `Group ${g.id}: ${g.frames.join(", ")}`).join("\n")}`);
  } else {
    parts.push("There are no burst groups in this batch; return an empty keep list.");
  }
  const reply = await llm.json({ parts, schema: JUDGE_SCHEMA, validate: (v) => JudgeReplySchema.parse(v), maxOutputTokens: 2048 });
  const ids = new Set(args.frames.map((f) => f.id));
  const frames: FrameJudgement[] = reply.frames
    .filter((f) => ids.has(f.id))
    .map(({ technicalIssue, ...f }) => ({ ...f, ...(technicalIssue ? { technicalIssue } : {}) }));
  const keep = new Map<string, string>();
  for (const k of reply.keep) {
    const group = args.groups.find((g) => g.id === k.group);
    if (group && group.frames.includes(k.frame)) keep.set(k.group, k.frame);
  }
  return { frames, keep };
}

// ---------- Parts of the day ----------

/**
 * Labels the parts of the day already found from gaps in the timeline. A few sample thumbnails per part are enough.
 * `labels` are the event's usual parts; "Other" is always allowed.
 */
export async function labelSegments(llm: GeminiClient, args: { eventType: string; labels: string[]; segments: { index: number; when: string; samples: ImagePart[] }[] }): Promise<Map<number, string>> {
  const allowed = [...new Set([...args.labels, "Other"])];
  const parts: (string | ImagePart)[] = [`These are sample photos from consecutive parts of a ${args.eventType}, in time order. Name each part with one of: ${allowed.join(", ")}. Use the same label again when two parts are the same event; use Other when unsure.`];
  for (const s of args.segments) {
    parts.push(`Part ${s.index} (${s.when}):`);
    parts.push(...s.samples);
  }
  const schema: JsonSchema = { type: "OBJECT", properties: { parts: { type: "ARRAY", items: { type: "OBJECT", properties: { index: { type: "INTEGER" }, label: { type: "STRING", enum: allowed } }, required: ["index", "label"] } } }, required: ["parts"] };
  const reply = await llm.json({ parts, schema, validate: (v) => z.object({ parts: z.array(z.object({ index: z.number().int(), label: z.string() })) }).parse(v) });
  return new Map(reply.parts.filter((p) => allowed.includes(p.label)).map((p) => [p.index, p.label]));
}

// ---------- Style ----------

const SLIDER_KEYS = ["contrast", "highlights", "shadows", "whites", "blacks", "vibrance", "saturation", "clarity", "texture", "dehaze"] as const;

const SETTINGS_SCHEMA: JsonSchema = {
  type: "OBJECT",
  description: "Lightroom develop settings. Omit anything left at its default.",
  properties: {
    exposure: num("stops, -5.00 to 5.00"),
    ...Object.fromEntries(SLIDER_KEYS.map((k) => [k, int("-100 to 100")])),
    whiteBalance: { type: "OBJECT", properties: { tempK: int("Kelvin, 2000 to 50000; omit to keep as shot"), tint: int("-150 to 150") } },
    hsl: {
      type: "OBJECT",
      properties: Object.fromEntries(HSL_COLORS.map((c) => [c, { type: "OBJECT", properties: { hue: int("-100 to 100"), saturation: int("-100 to 100"), luminance: int("-100 to 100") } } as JsonSchema])),
    },
    splitToning: { type: "OBJECT", properties: { highlightHue: int("0 to 360"), highlightSaturation: int("0 to 100"), shadowHue: int("0 to 360"), shadowSaturation: int("0 to 100"), balance: int("-100 to 100") } },
    grain: { type: "OBJECT", properties: { amount: int("0 to 100"), size: int("0 to 100"), roughness: int("0 to 100") } },
    vignette: { type: "OBJECT", properties: { amount: int("-100 to 100"), midpoint: int("0 to 100"), feather: int("0 to 100"), roundness: int("-100 to 100") } },
  },
};

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const round = (v: number, digits = 0): number => Number(v.toFixed(digits));
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Clamps a model's settings into the recipe's ranges and drops anything it should not have said. */
export function sanitizeAdjustments(raw: unknown): RecipeAdjustments {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (isNum(r.exposure) && r.exposure !== 0) out.exposure = round(clamp(r.exposure, -5, 5), 2);
  for (const k of SLIDER_KEYS) if (isNum(r[k]) && r[k] !== 0) out[k] = round(clamp(r[k] as number, -100, 100));
  const wb = r.whiteBalance as Record<string, unknown> | undefined;
  if (wb && typeof wb === "object") {
    const o: Record<string, number> = {};
    if (isNum(wb.tempK) && wb.tempK >= 2000) o.tempK = round(clamp(wb.tempK, 2000, 50000));
    if (isNum(wb.tint) && wb.tint !== 0) o.tint = round(clamp(wb.tint, -150, 150));
    if (isNum(wb.shiftK) && wb.shiftK !== 0) o.shiftK = round(clamp(wb.shiftK, -3000, 3000));
    if (isNum(wb.shiftTint) && wb.shiftTint !== 0) o.shiftTint = round(clamp(wb.shiftTint, -150, 150));
    if (Object.keys(o).length) out.whiteBalance = o;
  }
  const hsl = r.hsl as Record<string, Record<string, unknown>> | undefined;
  if (hsl && typeof hsl === "object") {
    const o: Record<string, Record<string, number>> = {};
    for (const c of HSL_COLORS) {
      const band = hsl[c];
      if (!band || typeof band !== "object") continue;
      const b: Record<string, number> = {};
      for (const ch of ["hue", "saturation", "luminance"] as const) if (isNum(band[ch]) && band[ch] !== 0) b[ch] = round(clamp(band[ch] as number, -100, 100));
      if (Object.keys(b).length) o[c] = b;
    }
    if (Object.keys(o).length) out.hsl = o;
  }
  const nested = (key: string, ranges: Record<string, [number, number]>) => {
    const src = r[key] as Record<string, unknown> | undefined;
    if (!src || typeof src !== "object") return;
    const o: Record<string, number> = {};
    for (const [k, [lo, hi]] of Object.entries(ranges)) if (isNum(src[k])) o[k] = round(clamp(src[k] as number, lo, hi));
    if (Object.keys(o).length && Object.values(o).some((v) => v !== 0)) out[key] = o;
  };
  nested("splitToning", { highlightHue: [0, 360], highlightSaturation: [0, 100], shadowHue: [0, 360], shadowSaturation: [0, 100], balance: [-100, 100] });
  nested("grain", { amount: [0, 100], size: [0, 100], roughness: [0, 100] });
  nested("vignette", { amount: [-100, 100], midpoint: [0, 100], feather: [0, 100], roundness: [-100, 100] });
  return RecipeAdjustmentsSchema.parse(out);
}

export interface ProposedStyle {
  description: string;
  adjustments: RecipeAdjustments;
}

/** The look of a photographer's finished photos as Lightroom settings: a base every frame starts from, and words for the page. */
export async function proposeStyle(llm: GeminiClient, args: { references: ImagePart[] }): Promise<ProposedStyle> {
  const parts: (string | ImagePart)[] = [
    "You are a Lightroom colourist. These are finished photos by one photographer. Describe their consistent look (tone, contrast, colour grading, skin, grain) in two sentences, then give the Lightroom develop settings that would recreate the LOOK on a neutrally exposed, correctly white-balanced photo. Do not set exposure or white balance for a particular frame; those vary per photo. Leave out anything you would keep at its default.",
    ...args.references,
  ];
  const schema: JsonSchema = { type: "OBJECT", properties: { description: str(), settings: SETTINGS_SCHEMA }, required: ["description", "settings"] };
  const reply = await llm.json({ parts, schema, validate: (v) => z.object({ description: z.string().min(1), settings: z.unknown() }).parse(v), maxOutputTokens: 2048 });
  const adjustments = sanitizeAdjustments(reply.settings);
  delete adjustments.exposure;
  delete adjustments.whiteBalance;
  return { description: reply.description.trim(), adjustments };
}

const FRAME_KEYS = ["exposure", "contrast", "highlights", "shadows", "whites", "blacks"] as const;

/**
 * The settings for one frame: starting from the style's base, the exposure and tone values that make this particular
 * frame match the references, and how far to move the white balance from the camera's own (a shift, because the camera's
 * balance in Kelvin is known only to Lightroom; photographers mostly leave it). Everything else in the base stays.
 * With `crop`, the model may also propose a crop in the photographer's usual ratio; the caller fits it to faces and ratio.
 */
export async function proposeFrameSettings(
  llm: GeminiClient,
  args: { frame: ImagePart; references: ImagePart[]; base: RecipeAdjustments; description: string; crop?: { name: string } },
): Promise<RecipeAdjustments & { cropWanted?: { x: number; y: number; width: number; height: number } }> {
  const parts: (string | ImagePart)[] = [
    `You are finishing one photo in a photographer's style. The style: ${args.description}\nBase develop settings already applied to every photo: ${JSON.stringify(args.base)}\nReference photos in the finished style:`,
    ...args.references,
    "Photo to finish (as shot, unedited, shown with the camera's own white balance):",
    args.frame,
    `Give the FINAL values of exposure (stops), highlights, shadows, whites, blacks and contrast for this photo so that, with the base settings, it matches the references' brightness and tonal feel; correct this photo's own exposure. For colour, say how far the white balance should move from the camera's own to match the references' warmth: most frames need no move at all. Do not restate the base's other settings.${args.crop ? ` This photographer usually crops to ${args.crop.name}: if a tighter crop in that ratio improves the composition without cutting anyone, give it as fractions of the frame (left, top, width, height between 0 and 1); otherwise set crop to null.` : ""}`,
  ];
  const schema: JsonSchema = {
    type: "OBJECT",
    properties: {
      exposure: num("stops, two decimal places"),
      whiteBalanceShift: {
        type: "OBJECT",
        properties: { kelvin: int("0 keeps the camera's balance; negative is cooler (bluer), positive warmer; rarely beyond ±500"), tint: int("0 keeps it; negative is greener, positive more magenta; rarely beyond ±15") },
        required: ["kelvin", "tint"],
      },
      highlights: int(),
      shadows: int(),
      whites: int(),
      blacks: int(),
      contrast: int(),
      ...(args.crop && { crop: { type: "OBJECT", nullable: true, properties: { left: num("0 to 1"), top: num("0 to 1"), width: num("0 to 1"), height: num("0 to 1") }, required: ["left", "top", "width", "height"] } as JsonSchema }),
      notes: str("one short line"),
    },
    required: ["exposure", "whiteBalanceShift", ...(args.crop ? ["crop"] : [])],
    // Numbers first, prose last: a runaway tail can only eat the notes.
    propertyOrdering: ["exposure", "whiteBalanceShift", "highlights", "shadows", "whites", "blacks", "contrast", ...(args.crop ? ["crop"] : []), "notes"],
  };
  const reply = await llm.json({ parts, schema, validate: (v) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {}), maxOutputTokens: 1024 });
  const shift = (reply.whiteBalanceShift ?? {}) as Record<string, unknown>;
  const picked = sanitizeAdjustments({
    ...Object.fromEntries(Object.entries(reply).filter(([k]) => (FRAME_KEYS as readonly string[]).includes(k))),
    whiteBalance: { shiftK: shift.kelvin, shiftTint: shift.tint },
  });
  const whiteBalance = { ...args.base.whiteBalance, ...picked.whiteBalance };
  const adjustments = RecipeAdjustmentsSchema.parse({ ...args.base, ...picked, ...(Object.keys(whiteBalance).length && { whiteBalance }) });
  const c = reply.crop as Record<string, unknown> | null | undefined;
  const cropWanted = c && typeof c === "object" && [c.left, c.top, c.width, c.height].every(isNum) && (c.width as number) > 0.1 && (c.height as number) > 0.1 ? { x: clamp(c.left as number, 0, 1), y: clamp(c.top as number, 0, 1), width: clamp(c.width as number, 0, 1), height: clamp(c.height as number, 0, 1) } : undefined;
  return { ...adjustments, ...(cropWanted && { cropWanted }) };
}

// ---------- Quality check ----------

export const QC_ISSUES = ["skin", "exposure", "colour cast", "blown highlights", "crushed shadows", "soft focus", "other"] as const;

export interface QualityVerdict {
  /** 0–100, how close the finished frame is to the references. */
  styleMatch: number;
  issues: string[];
  /** Worth a retoucher's look. */
  retouch: boolean;
  note?: string;
}

export async function qualityVerdict(llm: GeminiClient, args: { after: ImagePart; references: ImagePart[] }): Promise<QualityVerdict> {
  const parts: (string | ImagePart)[] = ["Reference photos in the intended finished style:", ...args.references, "A photo that was just finished to match them:", args.after, "Score how well it matches the references' look (0 to 100) and list any problems a retoucher should fix. Flag retouch when skin, exposure or colour needs a human hand; an ordinary good frame needs none."];
  const schema: JsonSchema = {
    type: "OBJECT",
    properties: { styleMatch: int("0 to 100"), issues: { type: "ARRAY", items: { type: "STRING", enum: [...QC_ISSUES] } }, retouch: { type: "BOOLEAN" }, note: str("one short line") },
    required: ["styleMatch", "issues", "retouch"],
  };
  const reply = await llm.json({ parts, schema, validate: (v) => z.object({ styleMatch: z.number(), issues: z.array(z.string()), retouch: z.boolean(), note: z.string().optional() }).parse(v), maxOutputTokens: 1024 });
  return { styleMatch: Math.round(clamp(reply.styleMatch, 0, 100)), issues: reply.issues.filter((i) => (QC_ISSUES as readonly string[]).includes(i)), retouch: reply.retouch, ...(reply.note && { note: reply.note }) };
}
