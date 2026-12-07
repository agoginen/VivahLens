import { promises as fs } from "node:fs";
import path from "node:path";
import type { Correction, CullMetrics, CullReason, EditRecipe, EventType, FrameSubject, ImageStats, Lesson, ReferenceLightroom, StyleProfile, VipLevel } from "@vivahlens/core";

/** 3: frame kinds, face age and gender, cameras with clock offsets, keep ratios, corrections learned from exports. */
export const JOB_VERSION = 3;

/** The stages of a run, in order. */
export const STAGES = ["ingest", "cull", "rank", "edit", "qc", "deliver"] as const;
export type StageId = (typeof STAGES)[number];
export type StageState = "pending" | "running" | "done" | "failed";

export type Phase =
  /** Reading the dump. */
  | "scanning"
  /** The dump is read; people, style and the run can be chosen. */
  | "scanned"
  /** Culling, editing and delivering. */
  | "running"
  /** Delivered (or, with the sidecar engine, waiting for Lightroom to export). */
  | "done"
  | "failed";

export type PhotoState = "pending" | "cut" | "selected" | "editing" | "awaiting-export" | "edited" | "failed";

/** Who finishes the photos: Imagen's cloud edit + export, Adobe's Lightroom cloud API, or Lightroom on this computer through XMP sidecars. */
export type Engine = "imagen" | "adobe" | "sidecar";
export const ENGINES: readonly Engine[] = ["imagen", "adobe", "sidecar"];

export interface PhotoFace {
  /** The face service's id, while the job's collection exists. */
  faceId?: string;
  personId?: string;
  /** Fractions of the photo: left, top, width, height. */
  box: [number, number, number, number];
  /** Detector confidence, 0–100. */
  confidence: number;
  /** Eyes open, with how sure the service was (0–100). */
  eyesOpen?: boolean;
  eyesOpenConfidence?: number;
  /** 0–100 as Rekognition reports them. */
  sharpness?: number;
  brightness?: number;
  smile?: boolean;
  /** Degrees; large values mean the face is turned away. */
  yaw?: number;
  /** The face service's age estimate. */
  ageLow?: number;
  ageHigh?: number;
  gender?: "male" | "female";
}

/** What the model said about a frame when culling. */
export interface Judgement {
  sharpSubject: number;
  eyesOpen: number;
  expression: number;
  composition: number;
  technicalIssue?: string;
  unusable: boolean;
  subject?: FrameSubject;
}

/**
 * How a frame is ranked: `people` has someone from a card in it (VIP levels apply), `strangers` has faces but nobody
 * from a card (the guest rule applies), `details` has nobody — rings, décor, venue, documents — and is never cut by ratio.
 */
export type PhotoKind = "people" | "strangers" | "details";

export interface Photo {
  /** Short stable id, safe in URLs and file names. */
  id: string;
  /** Path relative to the dump folder. */
  name: string;
  path: string;
  width?: number;
  height?: number;
  camera?: string;
  /** Whether the camera's white balance was set by hand (a fixed balance Lightroom reads the same for every frame) or automatic. */
  whiteBalance?: "auto" | "manual";
  /** Capture time, epoch ms (camera clock), else the file's modified time. */
  capturedAt?: number;
  cull?: CullMetrics;
  stats?: ImageStats;
  faces?: PhotoFace[];
  judge?: Judgement;
  kind?: PhotoKind;
  level?: VipLevel;
  segment?: number;
  state: PhotoState;
  cutReason?: CullReason;
  /** A few words on why it was cut, for the page. */
  cutNote?: string;
  /** For a duplicate, the frame that was kept instead. */
  keptInstead?: string;
  recipe?: EditRecipe;
  /** Where the recipe came from. */
  recipeSource?: "llm" | "stats" | "imagen";
  /** With the sidecar engine: a local rendering of the proposed settings, until Lightroom's own export arrives. */
  preview?: string;
  /** With the sidecar engine: the copy of the original that carries the XMP. */
  sidecar?: { copy: string; xmp: string };
  edited?: { file: string; width: number; height: number; engine: Engine; thumb: string };
  qc?: { ok: boolean; flags: string[]; styleMatch: number; note?: string };
  /** What the photographer changed in Lightroom against the proposal, read from the export. */
  correction?: Correction;
  /** Lightroom's bookkeeping in the export (white balance mode and values, crop), for anchors and lessons. */
  exportSetup?: ReferenceLightroom;
  approved?: boolean;
  retouch?: boolean;
  retouchNote?: string;
  /** Brought back by hand after the cull set it aside. */
  restored?: boolean;
  error?: string;
}

export interface Person {
  id: string;
  label: string;
  level: VipLevel;
  /** Photos this person appears in. */
  count: number;
  /** Face crop, as a file under the job folder. */
  thumb: string;
  /** More face crops from other photos, so the identity can be checked: `{ file, photoId, faceId }`. */
  samples?: { file: string; photoId: string; faceId?: string }[];
  /** Median of the faces' age estimates and their majority gender, when the face service gave them. */
  age?: number;
  gender?: "male" | "female";
  /** The role the faces and the counts suggest; the photographer accepts it or types a name. */
  suggestion?: { label: string; level: VipLevel };
  /** Added by hand from a photo of the person, not found by clustering. */
  fromPhoto?: boolean;
}

export interface Segment {
  index: number;
  label: string;
  from: number;
  to: number;
}

/** A camera body seen in the dump, with the clock offset that brings it in line with the main body. */
export interface Camera {
  /** The body (make, model, serial), as `CullMetrics.camera` carries it. */
  key: string;
  name: string;
  frames: number;
  /** Capture times by the body's own clock. */
  from?: number;
  to?: number;
  /** Added to this body's capture times. */
  offsetMs: number;
  /** What the appearances of the same people on this body and the main one suggest the offset is. */
  suggestion?: { offsetMs: number; persons: number; agreement: number };
}

/** How much of each level is kept, as the share of frames (by strength rank) that survives. L1 and details always do. */
export interface KeepRules {
  /** Roughly how many photos to deliver; when set, the shares were scaled to meet it. */
  target?: number;
  share: { L2: number; L3: number; guest: number };
}

export const DEFAULT_KEEP: KeepRules["share"] = { L2: 0.75, L3: 0.5, guest: 0.25 };

/** Choices for a run beyond the engine. */
export interface RunOptions {
  /** Ask the model for a crop in the photographer's usual ratio (default: when the references crop). */
  proposeCrops?: boolean;
  /** Write `.xmp` sidecars beside the RAW originals in the dump instead of copying them (opt-in: it writes into the dump). */
  sidecarsInDump?: boolean;
  /** Imagen's own retouch options. */
  imagen?: { crop?: boolean; straighten?: boolean; smoothSkin?: boolean; subjectMask?: boolean };
}

export interface Progress {
  stage: StageId | "scan" | "faces" | "style" | "idle";
  done: number;
  total: number;
  startedAt?: number;
  finishedAt?: number;
  log: string[];
}

/** What the job has spent on services so far (counts; the page turns them into money). */
export interface Costs {
  rekognitionCalls: number;
  llmCalls: number;
  llmInputTokens: number;
  llmOutputTokens: number;
  imagenPhotos: number;
  adobePhotos: number;
}

export interface Reference {
  /** 512 px thumbnail under the job folder. */
  file: string;
  stats: ImageStats;
}

export interface Job {
  version: typeof JOB_VERSION;
  id: string;
  createdAt: number;
  eventType: EventType;
  /** The parts of the day this event has, when the photographer named them (an "other" event); else the event type's usual ones. */
  parts?: string[];
  /** The dump. */
  input: string;
  /** Where everything this job makes goes. */
  output: string;
  phase: Phase;
  engine: Engine;
  photos: Photo[];
  people: Person[];
  segments: Segment[];
  cameras?: Camera[];
  keep?: KeepRules;
  options?: RunOptions;
  /** What the last Lightroom export taught: moves seen, lessons taken into the style, and the style before them. */
  learning?: { frames: number; corrected: number; lessons: Lesson[]; summary: string[]; previousStyle?: StyleProfile };
  style?: StyleProfile;
  /** The reference photos the style was learned from, for per-frame comparisons. */
  references: Reference[];
  stages: Record<StageId, StageState>;
  progress: Progress;
  faces: { available: boolean; reason?: string; detected: number; collectionId?: string };
  imagen?: { projectUuid?: string; profileKey?: number; profileName?: string; profileType?: string };
  costs: Costs;
  failure?: string;
  deliveredAt?: number;
  /** Delivery archives, once made. */
  zip?: string[];
}

const LOG_LINES = 80;

export const jobDir = (output: string): string => path.join(output, ".vivahlens");
export const jobFile = (output: string): string => path.join(jobDir(output), "job.json");
export const thumbFile = (output: string, id: string): string => path.join(jobDir(output), "thumbs", `${id}.jpg`);
export const smallFile = (output: string, id: string): string => path.join(jobDir(output), "small", `${id}.jpg`);
export const afterThumbFile = (output: string, id: string): string => path.join(jobDir(output), "after", `${id}.jpg`);
export const previewFile = (output: string, id: string): string => path.join(jobDir(output), "preview", `${id}.jpg`);
export const faceFile = (output: string, personId: string): string => path.join(jobDir(output), "faces", `${personId}.jpg`);
export const referenceFile = (output: string, index: number): string => path.join(jobDir(output), "refs", `ref${String(index + 1).padStart(3, "0")}.jpg`);
export const editedDir = (output: string): string => path.join(output, "edited");
export const forLightroomDir = (output: string): string => path.join(output, "for-lightroom");
export const galleryDir = (output: string): string => path.join(output, "gallery");

/** The file name a selected original gets in `for-lightroom` and in an Imagen project: unique across cameras, still recognisable. */
export const workingName = (photo: Pick<Photo, "id" | "name">): string => `${photo.id}-${path.parse(photo.name).name}`;

export function newJob(opts: { eventType: EventType; input: string; output: string; engine: Engine; parts?: string[] }): Job {
  return {
    version: JOB_VERSION,
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    eventType: opts.eventType,
    ...(opts.parts && { parts: opts.parts }),
    input: opts.input,
    output: opts.output,
    phase: "scanning",
    engine: opts.engine,
    photos: [],
    people: [],
    segments: [],
    references: [],
    stages: { ingest: "pending", cull: "pending", rank: "pending", edit: "pending", qc: "pending", deliver: "pending" },
    progress: { stage: "scan", done: 0, total: 0, log: [] },
    faces: { available: false, detected: 0 },
    costs: { rekognitionCalls: 0, llmCalls: 0, llmInputTokens: 0, llmOutputTokens: 0, imagenPhotos: 0, adobePhotos: 0 },
  };
}

export function log(job: Job, line: string): void {
  job.progress.log.push(`${new Date().toLocaleTimeString()}  ${line}`);
  if (job.progress.log.length > LOG_LINES) job.progress.log.shift();
}

/** Writes a job to disk at most every couple of seconds, so a 2,000-photo scan does not rewrite a large file per photo. */
export class JobSaver {
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(
    private readonly job: Job,
    private readonly intervalMs = 2000,
  ) {}

  /** Marks the job changed; it is written soon. */
  touch(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => void this.flush(), this.intervalMs);
    this.timer.unref?.();
  }

  /** Marks the job changed and writes it now. */
  async save(): Promise<void> {
    this.touch();
    return this.flush();
  }

  /** Writes now, waiting for any write in progress. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.dirty) return this.writing;
    this.dirty = false;
    this.writing = this.writing.then(() => saveJob(this.job)).catch(() => undefined);
    return this.writing;
  }
}

export async function saveJob(job: Job): Promise<void> {
  const file = jobFile(job.output);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(job));
  await fs.rename(tmp, file);
}

export async function loadJob(output: string): Promise<Job | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(jobFile(output), "utf8")) as Omit<Job, "engine"> & { engine: string };
    if (!Array.isArray(parsed.photos)) return undefined;
    if (parsed.version !== JOB_VERSION) {
      // Older jobs: the built-in editor is gone (v1) and the new fields have defaults (v2 → v3).
      if (![1, 2].includes(parsed.version as number)) return undefined;
      parsed.version = JOB_VERSION;
      parsed.references ??= [];
      parsed.costs ??= { rekognitionCalls: 0, llmCalls: 0, llmInputTokens: 0, llmOutputTokens: 0, imagenPhotos: 0, adobePhotos: 0 };
    }
    if (!(ENGINES as readonly string[]).includes(parsed.engine)) parsed.engine = "sidecar";
    // A job saved mid-run comes back as stopped: what it finished is kept, the rest can be started again.
    if (parsed.phase === "scanning") parsed.phase = parsed.photos.length ? "scanned" : "failed";
    if (parsed.phase === "running") {
      parsed.phase = "scanned";
      for (const s of STAGES) if (parsed.stages[s] === "running") parsed.stages[s] = "pending";
    }
    for (const p of parsed.photos) if (p.state === "editing") p.state = "selected";
    parsed.output = output;
    return parsed as Job;
  } catch {
    return undefined;
  }
}

/** A frame the client gets: finished, approved by the photographer, and not waiting for a retoucher. */
export const delivered = (p: Photo): boolean => p.state === "edited" && p.approved === true && !p.retouch;

/** The frame's capture time with its camera's clock offset applied (see `Job.cameras`). */
export const timeOf = (p: Photo, job?: Pick<Job, "cameras">): number => (p.capturedAt ?? 0) + (job?.cameras?.find((c) => c.key === p.cull?.camera)?.offsetMs ?? 0);

/** Counts the page shows. */
export function counts(job: Job) {
  const byLevel: Record<VipLevel, number> = { L1: 0, L2: 0, L3: 0, guest: 0 };
  let cut = 0;
  let edited = 0;
  let awaiting = 0;
  let selected = 0;
  let failed = 0;
  let flagged = 0;
  let approved = 0;
  let details = 0;
  let deliveredCount = 0;
  for (const p of job.photos) {
    if (p.state === "cut") cut++;
    else if (p.state === "edited") {
      edited++;
      if (p.kind === "details") details++;
      else byLevel[p.level ?? "guest"]++;
      if (p.retouch) flagged++;
      if (p.approved) approved++;
      if (delivered(p)) deliveredCount++;
    } else if (p.state === "awaiting-export") awaiting++;
    else if (p.state === "failed") failed++;
    if (p.state === "selected" || p.state === "editing" || p.state === "awaiting-export" || p.state === "edited") selected++;
  }
  return { raw: job.photos.length, cut, edited, awaiting, selected, failed, flagged, approved, details, delivered: deliveredCount, byLevel };
}
