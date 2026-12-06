import { promises as fs } from "node:fs";
import path from "node:path";
import {
  clusterFaces,
  cullFromMetrics,
  defaultRole,
  frameLevel,
  learnStyle,
  levelOrder,
  qualityCheck,
  recipeFor,
  SAMPLE_STYLE,
  selectForLevel,
  VivahError,
  type AssetRef,
  type FaceObservation,
  type StyleProfile,
  type VipLevel,
} from "@vivahlens/core";
import { parseCrsToRecipe, recipeToXmp, type LightroomClient } from "@vivahlens/adobe";
import { faceAvailability } from "@vivahlens/faces";
import { RAW_EXTENSIONS, scanFolder } from "@vivahlens/ingest";
import { writeGallery } from "./gallery.js";
import { afterThumbFile, counts, editedDir, faceFile, log, saveJob, STAGES, thumbFile, type Job, type Photo, type PhotoFace, type StageId } from "./job.js";
import type { FaceWorker, WorkerPool } from "./workers/pool.js";

export interface PipelineDeps {
  pool: WorkerPool;
  faces: FaceWorker;
  /** The Lightroom client when Adobe is signed in; the built-in renderer finishes photos otherwise. */
  lightroom?(): Promise<LightroomClient | undefined>;
}

/** How many photos go through Lightroom at once. */
const ADOBE_CONCURRENCY = 3;
/** People with fewer photos than this are not offered as cards. */
const MIN_PERSON_PHOTOS = 2;
const MAX_PEOPLE = 16;
/** A gap this long between frames starts a new part of the day. */
const SEGMENT_GAP_MS = 40 * 60_000;
const SAVE_EVERY = 25;
/** Eyes-open score below which a face counts as shut. */
const EYES_SHUT = 0.25;

const isAbort = (err: unknown): boolean => (err instanceof VivahError && err.code === "CANCELLED") || (err instanceof Error && err.name === "AbortError");
const stopped = (signal: AbortSignal): never => {
  throw new VivahError("CANCELLED", "Stopped.");
};

/** Runs `work` over `items` with at most `limit` in flight, stopping early when the signal aborts. */
async function parallel<T>(items: readonly T[], limit: number, signal: AbortSignal, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      if (signal.aborted) return;
      const index = next++;
      await work(items[index]!, index);
    }
  });
  await Promise.all(lanes);
  if (signal.aborted) stopped(signal);
}

const asset = (p: Photo): AssetRef => ({ id: p.id, kind: "photo", path: p.path });
const contentTypeOf = (file: string): string => ((RAW_EXTENSIONS as readonly string[]).includes(path.extname(file).toLowerCase()) ? "application/octet-stream" : "image/jpeg");
const stamp = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "");
const hhmm = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);

/** Everything that happens to one job, from reading the dump to the gallery. One thing runs at a time per job. */
export class Pipeline {
  private abort = new AbortController();
  private busy = false;
  /** Face vectors from the scan, kept for this session only; the saved job keeps who each face belongs to. */
  private observations: FaceObservation[] = [];

  constructor(
    readonly job: Job,
    private readonly deps: PipelineDeps,
  ) {}

  get running(): boolean {
    return this.busy;
  }

  cancel(): void {
    this.abort.abort();
  }

  private begin(): AbortSignal {
    if (this.busy) throw new VivahError("CANCELLED", "The job is busy.");
    this.busy = true;
    this.abort = new AbortController();
    return this.abort.signal;
  }

  private progress(stage: Job["progress"]["stage"], done: number, total: number): void {
    const p = this.job.progress;
    p.stage = stage;
    p.done = done;
    p.total = total;
  }

  /** Step 1: reads every photo in the dump (thumbnails, measurements, metadata) and finds the people in it. */
  async scan(): Promise<void> {
    const signal = this.begin();
    const job = this.job;
    try {
      job.phase = "scanning";
      job.stages.ingest = "running";
      job.progress.startedAt = Date.now();
      log(job, `Reading ${job.input}`);
      const assets = await scanFolder(job.input, { recursive: true });
      if (assets.length === 0) throw new VivahError("ASSET_UNREADABLE", "No photos (JPEG or camera RAW) were found in that folder or its sub-folders.");
      const width = String(assets.length).length;
      job.photos = assets.map((a, i) => ({ id: `p${String(i + 1).padStart(width, "0")}`, name: a.id, path: a.path, state: "pending" as const }));
      this.progress("scan", 0, job.photos.length);
      await saveJob(job);

      const facesOn = await this.startFaces();
      let done = 0;
      await parallel(job.photos, this.deps.pool.size * 2, signal, async (photo) => {
        try {
          const a = await this.deps.pool.analyze({ id: photo.id, kind: "photo", path: photo.path }, thumbFile(job.output, photo.id));
          photo.width = a.width;
          photo.height = a.height;
          photo.stats = a.stats;
          photo.cull = { ...a.cull, id: photo.id };
          photo.camera = [a.exif.make, a.exif.model].filter(Boolean).join(" ").trim() || undefined;
          photo.capturedAt = a.cull.time ?? (await fs.stat(photo.path).then((s) => s.mtimeMs).catch(() => undefined));
          if (photo.cull) photo.cull.time = photo.capturedAt;
          if (facesOn) {
            try {
              const faces = await this.deps.faces.detect(a.thumb);
              photo.faces = faces.map((f) => ({ box: f.box, score: f.score, ...(f.eyesOpen !== undefined && { eyesOpen: f.eyesOpen }) }));
              for (const f of faces) this.observations.push({ photoId: photo.id, embedding: f.embedding, box: f.box, score: f.score, ...(f.eyesOpen !== undefined && { eyesOpen: f.eyesOpen }) });
              job.faces.detected += faces.length;
            } catch (err) {
              if (isAbort(err)) throw err;
              log(job, `Faces skipped for ${photo.name}: ${(err as Error).message}`);
            }
          }
        } catch (err) {
          if (isAbort(err)) throw err;
          photo.state = "failed";
          photo.error = err instanceof Error ? err.message : String(err);
          log(job, `Could not read ${photo.name}: ${photo.error}`);
        }
        done++;
        this.progress("scan", done, job.photos.length);
        if (done % SAVE_EVERY === 0) await saveJob(job);
      });

      this.progress("faces", 0, 1);
      await this.groupPeople();
      this.progress("faces", 1, 1);
      job.stages.ingest = "done";
      job.phase = "scanned";
      const cameras = new Set(job.photos.map((p) => p.camera).filter(Boolean));
      log(job, `${job.photos.length} files from ${cameras.size || 1} camera(s); ${job.people.length} people found.`);
    } catch (err) {
      this.failed(err, "ingest");
    } finally {
      job.progress.finishedAt = Date.now();
      this.busy = false;
      await saveJob(job);
    }
  }

  private async startFaces(): Promise<boolean> {
    const job = this.job;
    const available = faceAvailability();
    if (!available.ok) {
      job.faces = { available: false, ...(available.reason && { reason: available.reason }), detected: 0 };
      log(job, "Face grouping is off: the optional face library is not installed.");
      return false;
    }
    try {
      const { backend } = await this.deps.faces.start();
      job.faces = { available: true, backend, detected: 0 };
      log(job, `Face detector ready (${backend}).`);
      return true;
    } catch (err) {
      job.faces = { available: false, reason: err instanceof Error ? err.message : String(err), detected: 0 };
      log(job, `Face grouping is off: ${job.faces.reason}`);
      return false;
    }
  }

  /** Turns the faces seen during the scan into people cards, most photographed first, with the event's usual roles. */
  private async groupPeople(): Promise<void> {
    const job = this.job;
    const clusters = clusterFaces(this.observations);
    const byPhoto = new Map(job.photos.map((p) => [p.id, p]));
    job.people = [];
    let rank = 0;
    for (const cluster of clusters) {
      const photoIds = new Set(cluster.members.map((m) => this.observations[m]!.photoId));
      if (photoIds.size < MIN_PERSON_PHOTOS || rank >= MAX_PEOPLE) break;
      const id = `person${rank + 1}`;
      const role = defaultRole(job.eventType, rank);
      // The clearest face of this person: the biggest, breaking ties by detector confidence.
      const best = cluster.members.map((m) => this.observations[m]!).sort((a, b) => b.box[2] * b.score - a.box[2] * a.score)[0]!;
      const thumb = faceFile(job.output, id);
      try {
        await this.deps.pool.crop(thumbFile(job.output, best.photoId), thumb, best.box);
      } catch {
        // No card picture; the card still works.
      }
      for (const m of cluster.members) {
        const o = this.observations[m]!;
        const face = byPhoto.get(o.photoId)?.faces?.find((f: PhotoFace) => f.box[0] === o.box[0] && f.box[1] === o.box[1]);
        if (face) face.personId = id;
      }
      job.people.push({ id, label: role.label, level: role.level, count: photoIds.size, thumb });
      rank++;
    }
  }

  /** Step 2: the person's names and levels. */
  setPeople(people: readonly { id: string; label: string; level: VipLevel }[]): void {
    for (const update of people) {
      const person = this.job.people.find((p) => p.id === update.id);
      if (!person) continue;
      person.label = update.label.trim().slice(0, 60) || person.label;
      person.level = update.level;
    }
  }

  /** Step 3: learns the look from a folder of finished photos. */
  async learnFromFolder(folder: string, name: string): Promise<StyleProfile> {
    const signal = this.begin();
    const job = this.job;
    try {
      const refs = (await scanFolder(folder, { recursive: false })).filter((a) => /\.jpe?g$/i.test(a.path)).slice(0, 80);
      if (refs.length === 0) throw new VivahError("ASSET_UNREADABLE", "No finished JPEGs were found in that folder.");
      this.progress("idle", 0, refs.length);
      log(job, `Learning the look from ${refs.length} reference photo(s) in ${folder}`);
      const measured: { stats: Awaited<ReturnType<WorkerPool["reference"]>>["stats"]; recipe?: ReturnType<typeof parseCrsToRecipe> }[] = [];
      let done = 0;
      await parallel(refs, this.deps.pool.size, signal, async (ref) => {
        try {
          const r = await this.deps.pool.reference(ref);
          const recipe = r.xmp ? parseCrsToRecipe(r.xmp) : undefined;
          measured.push({ stats: r.stats, ...(recipe && { recipe }) });
        } catch (err) {
          if (isAbort(err)) throw err;
          log(job, `Reference skipped: ${path.basename(ref.path)} (${(err as Error).message})`);
        }
        this.progress("idle", ++done, refs.length);
      });
      if (measured.length === 0) throw new VivahError("ASSET_UNREADABLE", "None of the reference photos could be read.");
      const profile = learnStyle(measured, { id: `style-${Date.now().toString(36)}`, name });
      job.style = profile;
      log(job, `Style learned: ${profile.summary}`);
      return profile;
    } finally {
      this.busy = false;
      await saveJob(job);
    }
  }

  useStyle(profile: StyleProfile): void {
    this.job.style = profile;
    log(this.job, `Style: ${profile.name}`);
  }

  useSampleStyle(): StyleProfile {
    this.useStyle(SAMPLE_STYLE);
    return SAMPLE_STYLE;
  }

  /** Step 4: cull, rank, edit, check and deliver. Resumable: photos already finished are kept. */
  async run(): Promise<void> {
    const signal = this.begin();
    const job = this.job;
    try {
      if (!job.style) throw new VivahError("EXPORT_FAILED", "Choose a style first.");
      job.phase = "running";
      job.failure = undefined;
      job.progress.startedAt = Date.now();
      job.progress.finishedAt = undefined;
      const lightroom = job.engine === "adobe" ? await this.deps.lightroom?.() : undefined;
      if (job.engine === "adobe" && !lightroom) throw new VivahError("ADOBE_NOT_SIGNED_IN", "Sign in to Adobe, or choose the built-in editor.");

      await this.stage("cull", signal, () => this.cull());
      await this.stage("rank", signal, () => this.rank());
      const queue = job.photos.filter((p) => p.state === "selected").sort((a, b) => levelOrder(a.level ?? "guest") - levelOrder(b.level ?? "guest") || (a.capturedAt ?? 0) - (b.capturedAt ?? 0));
      job.stages.qc = "running";
      await this.stage("edit", signal, () => this.edit(queue, lightroom, signal));
      job.stages.qc = "done";
      await this.stage("deliver", signal, () => this.deliver());
      job.phase = "done";
      job.deliveredAt = Date.now();
      const c = counts(job);
      log(job, `Delivered ${c.edited} of ${c.raw} photos.`);
    } catch (err) {
      this.failed(err);
    } finally {
      job.progress.finishedAt = Date.now();
      this.busy = false;
      await saveJob(job);
    }
  }

  private async stage(id: StageId, signal: AbortSignal, work: () => Promise<void> | void): Promise<void> {
    if (signal.aborted) stopped(signal);
    this.job.stages[id] = "running";
    this.progress(id, 0, 0);
    await work();
    this.job.stages[id] = "done";
    await saveJob(this.job);
  }

  private cull(): void {
    const job = this.job;
    const candidates = job.photos.filter((p) => p.cull && p.state !== "failed" && p.state !== "edited" && !p.restored);
    const result = cullFromMetrics(candidates.map((p) => p.cull!));
    const byId = new Map(job.photos.map((p) => [p.id, p]));
    for (const p of candidates) {
      p.state = "selected";
      p.cutReason = undefined;
      p.keptInstead = undefined;
    }
    for (const r of result.rejected) {
      const p = byId.get(r.id)!;
      p.state = "cut";
      p.cutReason = r.reason;
      if (r.keptInstead) p.keptInstead = r.keptInstead;
    }
    const known = new Set(job.people.filter((person) => person.level !== "guest").map((person) => person.id));
    let eyes = 0;
    for (const p of candidates) {
      if (p.state !== "selected" || !p.faces?.length) continue;
      const important = p.faces.filter((f) => f.personId && known.has(f.personId) && f.eyesOpen !== undefined);
      if (important.length && important.every((f) => f.eyesOpen! < EYES_SHUT)) {
        p.state = "cut";
        p.cutReason = "closed-eyes";
        eyes++;
      }
    }
    const blurry = result.rejected.filter((r) => r.reason === "blurry").length;
    const dupes = result.rejected.filter((r) => r.reason === "duplicate").length;
    log(job, `Cull: ${blurry} blurry, ${dupes} duplicate bursts, ${eyes} with eyes shut.`);
  }

  private rank(): void {
    const job = this.job;
    const levelOf = new Map(job.people.map((p) => [p.id, p.level]));
    const kept = job.photos.filter((p) => p.state === "selected" || p.state === "edited");
    const sorted = [...kept].sort((a, b) => (a.cull?.sharpness ?? 0) - (b.cull?.sharpness ?? 0));
    const rankOf = new Map(sorted.map((p, i) => [p.id, sorted.length > 1 ? i / (sorted.length - 1) : 1]));
    let notSelected = 0;
    for (const p of kept) {
      const levels = (p.faces ?? []).flatMap((f) => (f.personId ? [levelOf.get(f.personId) ?? "guest"] : []));
      p.level = job.people.length ? frameLevel(levels) : "L1";
      if (p.state === "selected" && !p.restored && !selectForLevel(p.level, rankOf.get(p.id) ?? 1)) {
        p.state = "cut";
        p.cutReason = "not-selected";
        notSelected++;
      }
    }
    const timeline = job.photos.filter((p) => p.state === "selected" || p.state === "edited").filter((p) => p.capturedAt).sort((a, b) => a.capturedAt! - b.capturedAt!);
    job.segments = [];
    for (const p of timeline) {
      const last = job.segments.at(-1);
      if (!last || p.capturedAt! - last.to > SEGMENT_GAP_MS) job.segments.push({ index: job.segments.length, label: `Part ${job.segments.length + 1}`, from: p.capturedAt!, to: p.capturedAt! });
      else last.to = p.capturedAt!;
      p.segment = job.segments.length - 1;
    }
    for (const s of job.segments) s.label = `Part ${s.index + 1} · ${hhmm(s.from)}–${hhmm(s.to)}`;
    log(job, `Rank: ${kept.length - notSelected} frames selected by VIP level (${notSelected} set aside, recoverable); ${job.segments.length} part(s) of the day.`);
  }

  private async edit(queue: Photo[], lightroom: LightroomClient | undefined, signal: AbortSignal): Promise<void> {
    const job = this.job;
    const style = job.style!;
    const total = queue.length;
    let done = 0;
    this.progress("edit", 0, total);
    await fs.mkdir(editedDir(job.output), { recursive: true });
    log(job, `Editing ${total} photo(s) with ${lightroom ? "Adobe Lightroom" : "the built-in editor"}.`);
    await parallel(queue, lightroom ? ADOBE_CONCURRENCY : this.deps.pool.size, signal, async (photo) => {
      photo.state = "editing";
      try {
        await this.editOne(photo, style, lightroom, signal);
        photo.state = "edited";
      } catch (err) {
        if (isAbort(err)) {
          photo.state = "selected";
          throw err;
        }
        if (err instanceof VivahError && (err.code === "ADOBE_NOT_SIGNED_IN" || err.code === "ADOBE_AUTH")) {
          photo.state = "selected";
          throw err;
        }
        photo.state = "failed";
        photo.error = err instanceof Error ? err.message : String(err);
        log(job, `Failed ${photo.name}: ${photo.error}`);
      }
      this.progress("edit", ++done, total);
      if (done % SAVE_EVERY === 0) await saveJob(job);
    });
  }

  private async editOne(photo: Photo, style: StyleProfile, lightroom: LightroomClient | undefined, signal: AbortSignal): Promise<void> {
    const job = this.job;
    const recipe = photo.stats ? recipeFor(photo.stats, style) : { version: "1.0" as const, assetType: "photo" as const, adjustments: style.baseAdjustments };
    photo.recipe = recipe;
    const outFile = path.join(editedDir(job.output), `${photo.id}-${path.parse(photo.name).name}.jpg`);
    const after = afterThumbFile(job.output, photo.id);
    const faceBoxes = photo.faces?.filter((f) => f.personId).map((f) => f.box);
    let finished;
    if (lightroom) {
      const bytes = await fs.readFile(photo.path);
      const { xmp } = recipeToXmp(recipe);
      const jpeg = await lightroom.editPhoto({ bytes, fileName: path.basename(photo.path), contentType: contentTypeOf(photo.path), xmp, ...(photo.capturedAt && { captureDate: stamp(photo.capturedAt) }), signal }, "fullsize");
      await fs.writeFile(outFile, jpeg);
      finished = await this.deps.pool.finish(outFile, after, faceBoxes);
    } else {
      finished = await this.deps.pool.render(asset(photo), recipe, outFile, after, faceBoxes);
    }
    photo.edited = { file: outFile, width: finished.width, height: finished.height, engine: lightroom ? "adobe" : "local", thumb: after };
    photo.qc = qualityCheck(finished.stats, style, finished.faceL);
    if (!photo.qc.ok) photo.retouch = true;
  }

  private async deliver(): Promise<void> {
    await writeGallery(this.job);
    log(this.job, `Gallery written to ${path.join(this.job.output, "gallery")}`);
  }

  /** Brings cut frames back and edits them. */
  async restore(ids: readonly string[]): Promise<void> {
    const job = this.job;
    const photos = job.photos.filter((p) => ids.includes(p.id) && p.state === "cut");
    if (photos.length === 0) return;
    for (const p of photos) {
      p.state = "selected";
      p.restored = true;
      p.cutReason = undefined;
      p.keptInstead = undefined;
    }
    if (job.phase !== "done") {
      await saveJob(job);
      return;
    }
    const signal = this.begin();
    try {
      job.phase = "running";
      const lightroom = job.engine === "adobe" ? await this.deps.lightroom?.() : undefined;
      await this.edit(photos, lightroom, signal);
      await writeGallery(job);
      job.phase = "done";
    } catch (err) {
      this.failed(err);
    } finally {
      this.busy = false;
      await saveJob(job);
    }
  }

  async approve(ids: readonly string[] | "all", on = true): Promise<void> {
    for (const p of this.job.photos) if (p.state === "edited" && (ids === "all" || ids.includes(p.id))) p.approved = on;
    await saveJob(this.job);
  }

  async flag(ids: readonly string[], on: boolean, note?: string): Promise<void> {
    for (const p of this.job.photos) {
      if (!ids.includes(p.id)) continue;
      p.retouch = on;
      if (on && note) p.retouchNote = note;
      if (!on) p.retouchNote = undefined;
    }
    await saveJob(this.job);
  }

  private failed(err: unknown, stage?: StageId): void {
    const job = this.job;
    if (isAbort(err)) {
      job.phase = job.photos.length && job.stages.ingest === "done" ? "scanned" : "failed";
      if (job.phase === "failed") job.failure = "Stopped before the dump was read.";
      log(job, "Stopped.");
    } else {
      job.phase = job.stages.ingest === "done" ? "scanned" : "failed";
      job.failure = err instanceof Error ? err.message : String(err);
      log(job, `Failed: ${job.failure}`);
    }
    for (const s of STAGES) if (job.stages[s] === "running") job.stages[s] = stage === s || !isAbort(err) ? "failed" : "pending";
    for (const p of job.photos) if (p.state === "editing") p.state = "selected";
  }
}
