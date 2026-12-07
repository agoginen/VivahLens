import type { GrayImage } from "../types.js";
import { clippedShare, differenceHash, hammingDistance, laplacianVariance } from "./metrics.js";

export interface CullInput {
  id: string;
  image: GrayImage;
  /** Capture time in ms. When given, only frames taken within `burstWindowMs` of each other can be near-duplicates. */
  time?: number;
}

/** Why a frame was set aside. `cullBatch` produces the first two; the pipeline adds the others from face and VIP checks. */
export type CullReason = "blurry" | "duplicate" | "closed-eyes" | "not-selected" | "quality" | "rejected";

/** What a frame is of. An album needs its details, venue and documents as much as its people; those have no faces to rank by. */
export const FRAME_SUBJECTS = ["people", "detail", "venue", "document", "other"] as const;
export type FrameSubject = (typeof FRAME_SUBJECTS)[number];

export interface CullResult {
  kept: string[];
  rejected: { id: string; reason: CullReason; /** For duplicates, the frame that was kept instead. */ keptInstead?: string }[];
  scores: Record<string, number>;
}

export interface CullOptions {
  /** Laplacian variance below this is rejected as blurry. */
  blurThreshold?: number;
  /** Hamming distance at or below this groups frames as near-duplicates. */
  duplicateDistance?: number;
  /** Frames with capture times further apart than this are never grouped (default 4 s). */
  burstWindowMs?: number;
}

/**
 * Frames at least this fraction as sharp as the sharpest of their burst count as equally sharp: a difference that small is
 * noise in the measure, not in the photograph, so exposure decides between them. A starting point, not tuned on real bursts.
 */
const NEAR_TIE = 0.85;

type Frame = { id: string; score: number; hash: bigint; clipped: number; time?: number; camera?: string };

/** The numbers culling needs from a frame, so a job can be culled again later without decoding its pictures again. */
export interface CullMetrics {
  id: string;
  /** Laplacian variance of the 512 px grey picture. */
  sharpness: number;
  /** 64-bit difference hash as 16 hex digits. */
  hash: string;
  /** Share of blown-out or crushed pixels. */
  clipped: number;
  time?: number;
  /** The body that took the frame (make, model, serial). A burst is one camera's; two bodies' clocks need not agree. */
  camera?: string;
}

/** Measures one frame for culling. */
export function cullMetrics(id: string, image: GrayImage, time?: number, camera?: string): CullMetrics {
  return { id, sharpness: laplacianVariance(image), hash: differenceHash(image).toString(16).padStart(16, "0"), clipped: clippedShare(image), ...(time !== undefined && { time }), ...(camera && { camera }) };
}

/** Two frames can be of the same burst only when they come from the same body (or the body of one is unknown). */
const sameCamera = (a: { camera?: string }, b: { camera?: string }): boolean => a.camera === undefined || b.camera === undefined || a.camera === b.camera;

/** The sharpest frame of a burst; among near-equals, the one with the least blown-out or crushed picture; then the sharper. */
function bestOfBurst(group: readonly Frame[]): Frame {
  const sharpest = Math.max(...group.map((f) => f.score));
  return group.filter((f) => f.score >= sharpest * NEAR_TIE).reduce((a, b) => (b.clipped < a.clipped || (b.clipped === a.clipped && b.score > a.score) ? b : a));
}

/** Rejects blurry frames and keeps only the best frame of each near-duplicate group. Order is preserved. */
export function cullBatch(items: readonly CullInput[], opts: CullOptions = {}): CullResult {
  return cullFromMetrics(
    items.map((item) => cullMetrics(item.id, item.image, item.time)),
    opts,
  );
}

/**
 * Frames that look alike and were taken within moments of each other: the bursts a photographer fires at one moment.
 * Each group is in input order; singletons are included. Blurry frames are grouped too (someone else decides their fate).
 */
export function groupBursts(items: readonly CullMetrics[], opts: Pick<CullOptions, "duplicateDistance" | "burstWindowMs"> = {}): CullMetrics[][] {
  const dupDistance = opts.duplicateDistance ?? 6;
  const window = opts.burstWindowMs ?? 4000;
  const hashes = items.map((i) => BigInt(`0x${i.hash}`));
  const near = (a: number, b: number): boolean => {
    const ta = items[a]!.time;
    const tb = items[b]!.time;
    return sameCamera(items[a]!, items[b]!) && (ta === undefined || tb === undefined || Math.abs(ta - tb) <= window) && hammingDistance(hashes[a]!, hashes[b]!) <= dupDistance;
  };
  const groups: number[][] = [];
  items.forEach((_, index) => {
    const group = groups.find((g) => g.some((m) => near(m, index)));
    if (group) group.push(index);
    else groups.push([index]);
  });
  return groups.map((g) => g.map((i) => items[i]!));
}

/** `cullBatch` on frames that were measured earlier. */
export function cullFromMetrics(items: readonly CullMetrics[], opts: CullOptions = {}): CullResult {
  const blurThreshold = opts.blurThreshold ?? 100;
  const dupDistance = opts.duplicateDistance ?? 6;
  const window = opts.burstWindowMs ?? 4000;

  const scores: Record<string, number> = {};
  const rejected: CullResult["rejected"] = [];
  const sharp: Frame[] = [];

  for (const item of items) {
    scores[item.id] = item.sharpness;
    if (item.sharpness < blurThreshold) rejected.push({ id: item.id, reason: "blurry" });
    else sharp.push({ id: item.id, score: item.sharpness, hash: BigInt(`0x${item.hash}`), clipped: item.clipped, ...(item.time !== undefined && { time: item.time }), ...(item.camera && { camera: item.camera }) });
  }

  const near = (a: Frame, b: Frame): boolean => sameCamera(a, b) && (a.time === undefined || b.time === undefined || Math.abs(a.time - b.time) <= window) && hammingDistance(a.hash, b.hash) <= dupDistance;
  const groups: Frame[][] = [];
  for (const frame of sharp) {
    const group = groups.find((g) => g.some((m) => near(m, frame)));
    if (group) group.push(frame);
    else groups.push([frame]);
  }

  const keptIds = new Set<string>();
  for (const group of groups) {
    const best = bestOfBurst(group);
    keptIds.add(best.id);
    for (const frame of group) {
      if (frame !== best) rejected.push({ id: frame.id, reason: "duplicate", keptInstead: best.id });
    }
  }

  return { kept: items.map((i) => i.id).filter((id) => keptIds.has(id)), rejected, scores };
}
