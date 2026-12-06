import { promises as fs } from "node:fs";
import path from "node:path";
import type { CullMetrics, CullReason, EditRecipe, EventType, ImageStats, QualityCheck, StyleProfile, VipLevel } from "@vivahlens/core";

export const JOB_VERSION = 1;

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
  /** Delivered. */
  | "done"
  | "failed";

export type PhotoState = "pending" | "cut" | "selected" | "editing" | "edited" | "failed";

export interface PhotoFace {
  personId?: string;
  /** Fractions of the photo: left, top, width, height. */
  box: [number, number, number, number];
  score: number;
  eyesOpen?: number;
}

export interface Photo {
  /** Short stable id, safe in URLs and file names. */
  id: string;
  /** Path relative to the dump folder. */
  name: string;
  path: string;
  width?: number;
  height?: number;
  camera?: string;
  /** Capture time, epoch ms (camera clock), else the file's modified time. */
  capturedAt?: number;
  cull?: CullMetrics;
  stats?: ImageStats;
  faces?: PhotoFace[];
  level?: VipLevel;
  segment?: number;
  state: PhotoState;
  cutReason?: CullReason;
  /** For a duplicate, the frame that was kept instead. */
  keptInstead?: string;
  recipe?: EditRecipe;
  edited?: { file: string; width: number; height: number; engine: Engine; thumb: string };
  qc?: QualityCheck;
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
}

export interface Segment {
  index: number;
  label: string;
  from: number;
  to: number;
}

export type Engine = "adobe" | "local";

export interface Progress {
  stage: StageId | "scan" | "faces" | "idle";
  done: number;
  total: number;
  startedAt?: number;
  finishedAt?: number;
  log: string[];
}

export interface Job {
  version: typeof JOB_VERSION;
  id: string;
  createdAt: number;
  eventType: EventType;
  /** The dump. */
  input: string;
  /** Where everything this job makes goes. */
  output: string;
  phase: Phase;
  engine: Engine;
  photos: Photo[];
  people: Person[];
  segments: Segment[];
  style?: StyleProfile;
  stages: Record<StageId, StageState>;
  progress: Progress;
  faces: { available: boolean; reason?: string; backend?: string; detected: number };
  failure?: string;
  deliveredAt?: number;
  /** Delivery archives, once made. */
  zip?: string[];
}

const LOG_LINES = 60;

export const jobDir = (output: string): string => path.join(output, ".vivahlens");
export const jobFile = (output: string): string => path.join(jobDir(output), "job.json");
export const thumbFile = (output: string, id: string): string => path.join(jobDir(output), "thumbs", `${id}.jpg`);
export const afterThumbFile = (output: string, id: string): string => path.join(jobDir(output), "after", `${id}.jpg`);
export const faceFile = (output: string, personId: string): string => path.join(jobDir(output), "faces", `${personId}.jpg`);
export const editedDir = (output: string): string => path.join(output, "edited");
export const galleryDir = (output: string): string => path.join(output, "gallery");

export function newJob(opts: { eventType: EventType; input: string; output: string; engine: Engine }): Job {
  return {
    version: JOB_VERSION,
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    eventType: opts.eventType,
    input: opts.input,
    output: opts.output,
    phase: "scanning",
    engine: opts.engine,
    photos: [],
    people: [],
    segments: [],
    stages: { ingest: "pending", cull: "pending", rank: "pending", edit: "pending", qc: "pending", deliver: "pending" },
    progress: { stage: "scan", done: 0, total: 0, log: [] },
    faces: { available: false, detected: 0 },
  };
}

export function log(job: Job, line: string): void {
  job.progress.log.push(`${new Date().toLocaleTimeString()}  ${line}`);
  if (job.progress.log.length > LOG_LINES) job.progress.log.shift();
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
    const parsed = JSON.parse(await fs.readFile(jobFile(output), "utf8")) as Job;
    if (parsed.version !== JOB_VERSION || !Array.isArray(parsed.photos)) return undefined;
    // A job saved mid-run comes back as stopped: what it finished is kept, the rest can be started again.
    if (parsed.phase === "scanning") parsed.phase = parsed.photos.length ? "scanned" : "failed";
    if (parsed.phase === "running") {
      parsed.phase = "scanned";
      for (const p of parsed.photos) if (p.state === "editing") p.state = "selected";
      for (const s of STAGES) if (parsed.stages[s] === "running") parsed.stages[s] = "pending";
    }
    parsed.output = output;
    return parsed;
  } catch {
    return undefined;
  }
}

/** Counts the page shows: raw files, cut automatically, edited and delivering, and by VIP level. */
export function counts(job: Job) {
  const byLevel: Record<VipLevel, number> = { L1: 0, L2: 0, L3: 0, guest: 0 };
  let cut = 0;
  let edited = 0;
  let selected = 0;
  let failed = 0;
  let flagged = 0;
  let approved = 0;
  for (const p of job.photos) {
    if (p.state === "cut") cut++;
    else if (p.state === "edited") {
      edited++;
      byLevel[p.level ?? "guest"]++;
      if (p.retouch) flagged++;
      if (p.approved) approved++;
    } else if (p.state === "failed") failed++;
    if (p.state === "selected" || p.state === "editing" || p.state === "edited") selected++;
  }
  return { raw: job.photos.length, cut, edited, selected, failed, flagged, approved, byLevel };
}
