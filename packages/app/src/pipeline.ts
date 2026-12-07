import { promises as fs } from "node:fs";
import path from "node:path";
import {
  cameraKey,
  cameraName,
  clusterMatches,
  cullFromMetrics,
  defaultRole,
  EVENT_PARTS,
  frameLevel,
  groupBursts,
  learnStyle,
  levelOrder,
  qualityCheck,
  recipeFor,
  SAMPLE_STYLE,
  selectForLevel,
  VivahError,
  type AssetRef,
  type EditRecipe,
  type FaceMatchEdge,
  type FaceObservation,
  type ImageStats,
  type Reference as StyleReference,
  type StyleProfile,
  type VipLevel,
} from "@vivahlens/core";
import { asLightroomApplies, parseCrsToRecipe, readLightroomSetup, recipeToXmp, type CrsContext } from "@vivahlens/adobe";
import type { ImagePart } from "@vivahlens/llm";
import { judgeFrames, labelSegments, proposeFrameSettings, proposeStyle, qualityVerdict } from "@vivahlens/llm";
import { insertXmpPacket, RAW_EXTENSIONS, scanFolder } from "@vivahlens/ingest";
import { writeGallery, type GalleryOptions } from "./gallery.js";
import { afterThumbFile, counts, delivered, editedDir, faceFile, forLightroomDir, JobSaver, log, previewFile, referenceFile, smallFile, STAGES, thumbFile, workingName, type Job, type Photo, type PhotoKind, type StageId } from "./job.js";
import { COLLECTION_PREFIX, type Services } from "./services.js";
import type { WorkerPool } from "./workers/pool.js";

export interface PipelineDeps {
  pool: WorkerPool;
  services: Services;
  /** The studio's gallery settings (name, watermark, web size), read when the gallery is written. */
  gallery?: () => Promise<GalleryOptions | undefined>;
}

/** How many cloud calls go out at once, per service. */
const CLOUD_CONCURRENCY = 10;
const ADOBE_CONCURRENCY = 3;
/** Frames per culling request. */
const JUDGE_BATCH = 8;
/** People with fewer photos than this are not offered as cards. */
const MIN_PERSON_PHOTOS = 2;
const MAX_PEOPLE = 16;
/** A gap this long between frames starts a new part of the day. */
const SEGMENT_GAP_MS = 40 * 60_000;
/** Thumbnails sent when labelling the parts of the day. */
const SEGMENT_SAMPLES = 40;
/** Rekognition's confidence that eyes are shut, below which the frame is not called "eyes shut". */
const EYES_SHUT_CONFIDENCE = 90;
/** References shown to the model next to a frame. */
const NEAREST_REFERENCES = 2;
/** Reference photos read for a style; a bigger folder is sampled evenly across its files. */
const MAX_REFERENCES = 200;

const isAbort = (err: unknown): boolean => (err instanceof VivahError && err.code === "CANCELLED") || (err instanceof Error && err.name === "AbortError");
const stopped = (): never => {
  throw new VivahError("CANCELLED", "Stopped.");
};
const fatal = (err: unknown): boolean => err instanceof VivahError && ["AWS_AUTH", "LLM_AUTH", "IMAGEN_AUTH", "ADOBE_NOT_SIGNED_IN", "ADOBE_AUTH", "ADOBE_NOT_CONFIGURED"].includes(err.code);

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
  if (signal.aborted) stopped();
}

const asset = (p: Photo): AssetRef => ({ id: p.id, kind: "photo", path: p.path });
const contentTypeOf = (file: string): string => ((RAW_EXTENSIONS as readonly string[]).includes(path.extname(file).toLowerCase()) ? "application/octet-stream" : "image/jpeg");
const stamp = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "");
const hhmm = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);
const image = async (file: string): Promise<ImagePart> => ({ mimeType: "image/jpeg", dataBase64: (await fs.readFile(file)).toString("base64") });
const exists = (file: string): Promise<boolean> => fs.stat(file).then(() => true, () => false);

/** How far apart two measured looks are, for picking the references that resemble a frame. */
const distance = (a: ImageStats, b: ImageStats): number => Math.hypot((a.meanL - b.meanL) / 20, (a.stdL - b.stdL) / 15, (a.meanA - b.meanA) / 10, (a.meanB - b.meanB) / 10);

/**
 * What a Lightroom export is called, reduced to something that can be matched: no extension (nor a doubled one,
 * `IMG_1.jpg.jpeg`), no `-2` that Lightroom adds for a name clash, lower case.
 */
export const exportStem = (name: string): string => path.parse(name).name.toLowerCase().replace(/(\.jpe?g)+$/i, "").replace(/-\d+$/, "");

/** The names an export of this photo may come back under: our working name or the photographer's original. */
export const exportKeys = (photo: Pick<Photo, "id" | "name">): string[] => [exportStem(workingName(photo)), exportStem(photo.name)];

/** Everything that happens to one job, from reading the dump to the gallery. One thing runs at a time per job. */
export class Pipeline {
  private abort = new AbortController();
  private busy = false;
  readonly saver: JobSaver;
  /** The service counters when this pipeline took the job, and the job's spend at that moment: spend grows by the difference. */
  private readonly ledger: { base: Job["costs"]; rekognition: number; llm: { calls: number; inputTokens: number; outputTokens: number; cutOffs: number } };

  constructor(
    readonly job: Job,
    private readonly deps: PipelineDeps,
  ) {
    this.saver = new JobSaver(job);
    this.ledger = { base: { ...job.costs }, rekognition: this.rekognitionCalls(), llm: { ...this.llmUsage() } };
  }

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
    this.saver.touch();
  }

  private rekognitionCalls(): number {
    const r = this.deps.services.rekognition;
    return r ? Object.values(r.usage.calls).reduce((s, n) => s + n, 0) : 0;
  }

  private llmUsage(): { calls: number; inputTokens: number; outputTokens: number; cutOffs: number } {
    const u = this.deps.services.llm?.usage;
    return { calls: u?.calls ?? 0, inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cutOffs: u?.cutOffs ?? 0 };
  }

  /** The job's spend: what it had when this pipeline took it, plus what the services have counted since. Survives restarts and other jobs. */
  private spend(): void {
    const c = this.job.costs;
    const { base, rekognition, llm } = this.ledger;
    const now = this.llmUsage();
    c.rekognitionCalls = base.rekognitionCalls + (this.rekognitionCalls() - rekognition);
    c.llmCalls = base.llmCalls + (now.calls - llm.calls);
    c.llmInputTokens = base.llmInputTokens + (now.inputTokens - llm.inputTokens);
    c.llmOutputTokens = base.llmOutputTokens + (now.outputTokens - llm.outputTokens);
  }

  /** How often the model ran into its output limit since this pipeline took the job. */
  private cutOffs(): number {
    return this.llmUsage().cutOffs - this.ledger.llm.cutOffs;
  }

  // ---------- Step 1: read the dump, find the people ----------

  async scan(): Promise<void> {
    const signal = this.begin();
    const job = this.job;
    const { pool, services } = this.deps;
    const faces: FaceObservation[] = [];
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
      await this.saver.flush();

      const rekognition = services.rekognition;
      if (rekognition) {
        job.faces = { available: true, detected: 0, collectionId: `${COLLECTION_PREFIX}${job.id}` };
        await rekognition.createCollection(job.faces.collectionId!);
        log(job, "Faces: Amazon Rekognition (thumbnails only).");
      } else {
        job.faces = { available: false, reason: "AWS is not configured, so faces are not grouped and every frame counts as L1.", detected: 0 };
        log(job, job.faces.reason!);
      }

      let done = 0;
      await parallel(job.photos, Math.max(pool.size, CLOUD_CONCURRENCY), signal, async (photo) => {
        try {
          const a = await pool.analyze(asset(photo), thumbFile(job.output, photo.id), smallFile(job.output, photo.id));
          photo.width = a.width;
          photo.height = a.height;
          photo.stats = a.stats;
          photo.camera = cameraName(a.exif.make, a.exif.model);
          photo.whiteBalance = a.exif.whiteBalance;
          photo.capturedAt = a.cull.time ?? (await fs.stat(photo.path).then((s) => s.mtimeMs).catch(() => undefined));
          photo.cull = { ...a.cull, id: photo.id, ...(photo.capturedAt !== undefined && { time: photo.capturedAt }) };
          if (rekognition) {
            const found = await rekognition.indexFaces({ collectionId: job.faces.collectionId!, bytes: await fs.readFile(thumbFile(job.output, photo.id)), externalImageId: photo.id });
            photo.faces = found.map((f) => {
              const d = f.detail;
              const box: [number, number, number, number] = [d.BoundingBox.Left, d.BoundingBox.Top, d.BoundingBox.Width, d.BoundingBox.Height];
              faces.push({ faceId: f.faceId, photoId: photo.id, box, confidence: d.Confidence ?? 0 });
              return {
                faceId: f.faceId,
                box,
                confidence: d.Confidence ?? 0,
                ...(d.EyesOpen && { eyesOpen: d.EyesOpen.Value, eyesOpenConfidence: d.EyesOpen.Confidence }),
                ...(d.Quality?.Sharpness !== undefined && { sharpness: d.Quality.Sharpness }),
                ...(d.Quality?.Brightness !== undefined && { brightness: d.Quality.Brightness }),
                ...(d.Smile && { smile: d.Smile.Value }),
                ...(d.Pose?.Yaw !== undefined && { yaw: d.Pose.Yaw }),
              };
            });
            job.faces.detected += found.length;
          }
        } catch (err) {
          if (isAbort(err) || fatal(err)) throw err;
          photo.state = "failed";
          photo.error = err instanceof Error ? err.message : String(err);
          log(job, `Could not read ${photo.name}: ${photo.error}`);
        }
        this.progress("scan", ++done, job.photos.length);
        this.spend();
      });

      if (rekognition && faces.length) {
        this.progress("faces", 0, faces.length);
        await this.groupPeople(faces, signal);
      }
      job.stages.ingest = "done";
      job.phase = "scanned";
      const cameras = new Set(job.photos.map((p) => p.camera).filter(Boolean));
      log(job, `${job.photos.length} files from ${cameras.size || 1} camera(s); ${job.faces.detected} faces, ${job.people.length} people.`);
    } catch (err) {
      this.failed(err, "ingest");
    } finally {
      job.progress.finishedAt = Date.now();
      this.spend();
      this.busy = false;
      await this.saver.flush();
    }
  }

  /** Turns the faces seen during the scan into people cards: match every usable face against the collection, join the matches. */
  private async groupPeople(faces: FaceObservation[], signal: AbortSignal): Promise<void> {
    const job = this.job;
    const rekognition = this.deps.services.rekognition!;
    const collectionId = job.faces.collectionId!;
    const usable = faces.filter((f) => f.confidence >= 90 && f.box[2] >= 0.03);
    const edges: FaceMatchEdge[] = [];
    let done = 0;
    await parallel(usable, CLOUD_CONCURRENCY, signal, async (face) => {
      try {
        for (const m of await rekognition.searchFaces({ collectionId, faceId: face.faceId })) edges.push({ a: face.faceId, b: m.faceId, similarity: m.similarity });
      } catch (err) {
        if (isAbort(err) || fatal(err)) throw err;
        log(job, `Face search skipped: ${(err as Error).message}`);
      }
      this.progress("faces", ++done, usable.length);
    });
    const clusters = clusterMatches(faces, edges);
    const byFace = new Map(faces.map((f) => [f.faceId, f]));
    job.people = [];
    let rank = 0;
    for (const cluster of clusters) {
      if (cluster.photoIds.length < MIN_PERSON_PHOTOS || rank >= MAX_PEOPLE) break;
      const id = `person${rank + 1}`;
      const role = defaultRole(job.eventType, rank);
      // The clearest face of this person: the biggest, then the most confident.
      const best = cluster.faceIds.map((f) => byFace.get(f)!).sort((a, b) => b.box[2] * b.confidence - a.box[2] * a.confidence)[0]!;
      const thumb = faceFile(job.output, id);
      await this.deps.pool.crop(thumbFile(job.output, best.photoId), thumb, best.box).catch(() => undefined);
      const members = new Set(cluster.faceIds);
      for (const photo of job.photos) for (const face of photo.faces ?? []) if (face.faceId && members.has(face.faceId)) face.personId = id;
      job.people.push({ id, label: role.label, level: role.level, count: cluster.photoIds.length, thumb });
      rank++;
    }
  }

  // ---------- Step 2: who matters ----------

  setPeople(people: readonly { id: string; label: string; level: VipLevel }[]): void {
    for (const update of people) {
      const person = this.job.people.find((p) => p.id === update.id);
      if (!person) continue;
      person.label = update.label.trim().slice(0, 60) || person.label;
      person.level = update.level;
    }
    this.saver.touch();
  }

  // ---------- Step 3: the look ----------

  /**
   * Learns the look from a folder of finished photos. Lightroom's own settings inside the files win when most carry them;
   * otherwise the model reads the look from the pictures; without a model, their pixel statistics do.
   */
  async learnFromFolder(folder: string, name: string): Promise<StyleProfile> {
    const signal = this.begin();
    const job = this.job;
    try {
      const found = (await scanFolder(folder, { recursive: true })).filter((a) => /\.jpe?g$/i.test(a.path));
      // Sub-folders too (a studio's finished work is filed by client), sampled evenly when there is more than enough.
      const step = Math.max(1, found.length / MAX_REFERENCES);
      const refs = found.length > MAX_REFERENCES ? Array.from({ length: MAX_REFERENCES }, (_, i) => found[Math.floor(i * step)]!) : found;
      if (refs.length === 0) throw new VivahError("ASSET_UNREADABLE", "No finished JPEGs were found in that folder or its sub-folders.");
      this.progress("style", 0, refs.length);
      log(job, `Learning the look from ${refs.length} reference photo(s) in ${folder}`);
      await fs.rm(path.join(job.output, ".vivahlens", "refs"), { recursive: true, force: true });
      const measured: (StyleReference & { file: string })[] = [];
      let done = 0;
      await parallel(refs, this.deps.pool.size, signal, async (ref, index) => {
        const file = referenceFile(job.output, index);
        try {
          const r = await this.deps.pool.reference(ref, file);
          const recipe = r.xmp ? parseCrsToRecipe(r.xmp) : undefined;
          const setup = r.xmp ? readLightroomSetup(r.xmp) : undefined;
          measured.push({ stats: r.stats, file, ...(recipe && { recipe }), ...(setup && { lightroom: { ...setup, ...(r.camera && { camera: r.camera }) } }) });
        } catch (err) {
          if (isAbort(err)) throw err;
          log(job, `Reference skipped: ${path.basename(ref.path)} (${(err as Error).message})`);
        }
        this.progress("style", ++done, refs.length);
      });
      if (measured.length === 0) throw new VivahError("ASSET_UNREADABLE", "None of the reference photos could be read.");
      job.references = measured.map((m) => ({ file: m.file, stats: m.stats }));

      let profile = learnStyle(measured, { id: `style-${Date.now().toString(36)}`, name });
      const llm = this.deps.services.llm;
      if (profile.source !== "xmp" && llm) {
        const sample = measured.filter((_, i) => i % Math.max(1, Math.ceil(measured.length / 12)) === 0).slice(0, 12);
        const proposed = await proposeStyle(llm, { references: await Promise.all(sample.map((m) => image(m.file))) });
        profile = { ...profile, baseAdjustments: proposed.adjustments, summary: proposed.description, source: "llm" };
        this.spend();
      }
      job.style = profile;
      log(job, `Style learned (${profile.source}): ${profile.summary}`);
      for (const [camera, anchor] of Object.entries(profile.lightroom?.asShot ?? {})) log(job, `Lightroom reads ${camera}'s as-shot balance as ${anchor.tempK} K / tint ${anchor.tint > 0 ? "+" : ""}${anchor.tint} (${anchor.frames} references): white-balance shifts on its RAW files can be written exactly.`);
      return profile;
    } finally {
      this.busy = false;
      await this.saver.flush();
    }
  }

  useStyle(profile: StyleProfile): void {
    this.job.style = profile;
    if (profile.source !== "imagen" && this.job.engine === "imagen") this.job.engine = this.defaultEngine();
    log(this.job, `Style: ${profile.name}`);
    this.saver.touch();
  }

  useSampleStyle(): StyleProfile {
    this.useStyle(SAMPLE_STYLE);
    return SAMPLE_STYLE;
  }

  /** An Imagen profile is the style and the engine at once. */
  useImagenProfile(profile: { key: number; name: string; type: string }): StyleProfile {
    const style: StyleProfile = { id: `imagen-${profile.key}`, name: profile.name, version: 1, summary: `Imagen ${profile.type} profile "${profile.name}": Imagen edits every selected photo with it.`, baseAdjustments: {}, source: "imagen", imagenProfile: String(profile.key) };
    this.job.style = style;
    this.job.imagen = { ...this.job.imagen, profileKey: profile.key, profileName: profile.name };
    this.job.engine = "imagen";
    log(this.job, `Style: Imagen profile ${profile.name}`);
    this.saver.touch();
    return style;
  }

  /** The engine a job starts with: Imagen when its profile is the style, Adobe when signed in, else Lightroom sidecars. */
  defaultEngine(): Job["engine"] {
    if (this.job.style?.source === "imagen" && this.deps.services.imagen) return "imagen";
    return "sidecar";
  }

  // ---------- Step 4: cull, rank, edit, check, deliver ----------

  async run(): Promise<void> {
    const signal = this.begin();
    const job = this.job;
    try {
      if (!job.style) throw new VivahError("EXPORT_FAILED", "Choose a style first.");
      if (job.engine === "imagen" && !this.deps.services.imagen) throw new VivahError("IMAGEN_AUTH", "Imagen is not configured. Set IMAGEN_API_KEY in .env, or choose another engine.");
      if (job.engine === "imagen" && job.style.source !== "imagen") throw new VivahError("EXPORT_FAILED", "The Imagen engine edits with an Imagen profile: choose one in step 3, or choose another engine.");
      if (job.engine === "adobe") {
        const adobe = this.deps.services.adobe;
        if (!adobe || !(await adobe.auth.status()).signedIn) throw new VivahError("ADOBE_NOT_SIGNED_IN", "Sign in to Adobe from the page header, or choose another engine.");
      }
      job.phase = "running";
      job.failure = undefined;
      job.progress.startedAt = Date.now();
      job.progress.finishedAt = undefined;

      await this.stage("cull", signal, () => this.cull(signal));
      await this.stage("rank", signal, () => this.rank(signal));
      const queue = job.photos.filter((p) => p.state === "selected").sort((a, b) => levelOrder(a.level ?? "guest") - levelOrder(b.level ?? "guest") || (a.capturedAt ?? 0) - (b.capturedAt ?? 0));
      job.stages.qc = "running";
      await this.stage("edit", signal, () => this.edit(queue, signal));
      job.stages.qc = "done";
      await this.tidyForLightroom();
      await this.stage("deliver", signal, () => this.deliver());
      job.phase = "done";
      job.deliveredAt = Date.now();
      const c = counts(job);
      const cutOffs = this.cutOffs();
      if (cutOffs) log(job, `The model ran into its output limit ${cutOffs} time(s) and was retried or swapped; no frame was lost to it.`);
      log(job, c.awaiting ? `${c.awaiting} photo(s) are ready for Lightroom in ${forLightroomDir(job.output)}.` : `Finished ${c.edited} of ${c.raw} photos; approve them in step 5 to put them in the client gallery.`);
    } catch (err) {
      this.failed(err);
    } finally {
      job.progress.finishedAt = Date.now();
      this.spend();
      this.busy = false;
      await this.saver.flush();
    }
  }

  private async stage(id: StageId, signal: AbortSignal, work: () => Promise<void> | void): Promise<void> {
    if (signal.aborted) stopped();
    this.job.stages[id] = "running";
    this.progress(id, 0, 0);
    await work();
    this.job.stages[id] = "done";
    await this.saver.flush();
  }

  /**
   * Culling. Bursts are found locally (look-alike frames within seconds); the model judges every frame and picks the keeper
   * of each burst; Rekognition's eyes-open reading on the people who matter confirms "eyes shut". Without a model the
   * sharpness-and-duplicates rules do the work alone.
   */
  private async cull(signal: AbortSignal): Promise<void> {
    const job = this.job;
    // Frames that failed while editing (a service hiccup) go back in; frames the scan could not read have no cull metrics and stay out.
    const candidates = job.photos.filter((p) => p.cull && p.state !== "edited" && p.state !== "awaiting-export" && !p.restored);
    for (const p of candidates) {
      p.state = "selected";
      p.error = undefined;
      p.cutReason = undefined;
      p.cutNote = undefined;
      p.keptInstead = undefined;
    }
    const byId = new Map(job.photos.map((p) => [p.id, p]));
    const important = new Set(job.people.filter((person) => person.level === "L1" || person.level === "L2").map((person) => person.id));
    const eyesShutByFaces = (p: Photo): boolean => {
      const faces = (p.faces ?? []).filter((f) => f.personId && important.has(f.personId) && f.eyesOpen !== undefined);
      return faces.length > 0 && faces.every((f) => f.eyesOpen === false && (f.eyesOpenConfidence ?? 0) >= EYES_SHUT_CONFIDENCE);
    };
    const cut = (p: Photo, reason: NonNullable<Photo["cutReason"]>, note?: string, keptInstead?: string) => {
      p.state = "cut";
      p.cutReason = reason;
      if (note) p.cutNote = note;
      if (keptInstead) p.keptInstead = keptInstead;
    };

    const groups = groupBursts(candidates.map((p) => p.cull!));
    const tally = { duplicate: 0, quality: 0, eyes: 0, blurry: 0 };
    const llm = this.deps.services.llm;

    if (!llm) {
      const result = cullFromMetrics(candidates.map((p) => p.cull!));
      for (const r of result.rejected) {
        cut(byId.get(r.id)!, r.reason, undefined, r.keptInstead);
        if (r.reason === "blurry") tally.blurry++;
        else tally.duplicate++;
      }
      for (const p of candidates) {
        if (p.state === "selected" && eyesShutByFaces(p)) {
          cut(p, "closed-eyes", "Eyes shut on the people who matter");
          tally.eyes++;
        }
      }
      log(job, `Cull (no model): ${tally.blurry} blurry, ${tally.duplicate} duplicate bursts, ${tally.eyes} with eyes shut.`);
      return;
    }

    // Batches of up to 8 frames, whole bursts kept together; a burst longer than a batch is split into chunks.
    type Batch = { frames: Photo[]; groups: { id: string; frames: string[] }[] };
    const batches: Batch[] = [];
    let current: Batch = { frames: [], groups: [] };
    let groupNo = 0;
    for (const group of groups) {
      for (let i = 0; i < group.length; i += JUDGE_BATCH) {
        const chunk = group.slice(i, i + JUDGE_BATCH).map((m) => byId.get(m.id)!);
        if (current.frames.length + chunk.length > JUDGE_BATCH && current.frames.length) {
          batches.push(current);
          current = { frames: [], groups: [] };
        }
        current.frames.push(...chunk);
        if (chunk.length > 1) current.groups.push({ id: `g${++groupNo}`, frames: chunk.map((p) => p.id) });
      }
    }
    if (current.frames.length) batches.push(current);

    // Frames judged on an earlier run are not sent again.
    const pending = batches.filter((b) => b.frames.some((p) => !p.judge));
    const keepOf = new Map<string, string>();
    let done = 0;
    this.progress("cull", 0, pending.length);
    await parallel(pending, CLOUD_CONCURRENCY, signal, async (batch) => {
      try {
        const frames = await Promise.all(batch.frames.map(async (p) => ({ id: p.id, image: await image((await exists(smallFile(job.output, p.id))) ? smallFile(job.output, p.id) : thumbFile(job.output, p.id)) })));
        const verdict = await judgeFrames(llm, { eventType: job.eventType, frames, groups: batch.groups });
        for (const f of verdict.frames) {
          const p = byId.get(f.id);
          if (p) p.judge = { sharpSubject: f.sharpSubject, eyesOpen: f.eyesOpen, expression: f.expression, composition: f.composition, unusable: f.unusable, subject: f.subject, ...(f.technicalIssue && { technicalIssue: f.technicalIssue }) };
        }
        for (const [g, frame] of verdict.keep) keepOf.set(g, frame);
      } catch (err) {
        if (isAbort(err) || fatal(err)) throw err;
        log(job, `Culling judgement skipped for ${batch.frames.length} frame(s): ${(err as Error).message}`);
      }
      this.progress("cull", ++done, pending.length);
      this.spend();
      this.saver.touch();
    });

    /** The keeper of a burst: the model's pick, else the frame it scored highest, else the sharpest by measurement. */
    const score = (p: Photo): number => (p.judge ? p.judge.eyesOpen * 2 + p.judge.sharpSubject * 2 + p.judge.expression + p.judge.composition * 0.5 : (p.cull?.sharpness ?? 0) / 1000);
    // Unusable frames go first, so they never stand in for a burst's keeper and their reason stays the informative one.
    for (const p of candidates) {
      if (p.judge?.unusable) {
        cut(p, "quality", p.judge.technicalIssue ?? "Unusable frame");
        tally.quality++;
      }
    }
    for (const batch of batches) {
      for (const g of batch.groups) {
        const members = g.frames.map((id) => byId.get(id)!).filter((p) => p.state === "selected");
        if (members.length < 2) continue;
        const keeper = members.find((p) => p.id === keepOf.get(g.id)) ?? [...members].sort((a, b) => score(b) - score(a))[0]!;
        for (const p of members) {
          if (p !== keeper) {
            cut(p, "duplicate", "Burst: another frame of this moment was kept", keeper.id);
            tally.duplicate++;
          }
        }
      }
    }
    for (const p of candidates) {
      if (p.state !== "selected") continue;
      const j = p.judge;
      if (eyesShutByFaces(p) && (j === undefined || j.eyesOpen < 0.4)) {
        cut(p, "closed-eyes", "Eyes shut on the people who matter");
        tally.eyes++;
      } else if (j === undefined && (p.cull?.sharpness ?? 1000) < 40) {
        cut(p, "blurry", "Very soft frame");
        tally.blurry++;
      }
    }
    log(job, `Cull: ${tally.duplicate} burst duplicates, ${tally.quality} unusable, ${tally.eyes} with eyes shut${tally.blurry ? `, ${tally.blurry} very soft` : ""}.`);
  }

  private async rank(signal: AbortSignal): Promise<void> {
    const job = this.job;
    const levelOf = new Map(job.people.map((p) => [p.id, p.level]));
    const kept = job.photos.filter((p) => p.state === "selected" || p.state === "edited" || p.state === "awaiting-export");
    // How strong a frame is: the model's judgement when it gave one, else measured sharpness.
    const strength = (p: Photo): number => (p.judge ? p.judge.sharpSubject * 2 + p.judge.eyesOpen * 2 + p.judge.expression + p.judge.composition * 0.5 : (p.cull?.sharpness ?? 0) / 1000);
    const sorted = [...kept].sort((a, b) => strength(a) - strength(b));
    const rankOf = new Map(sorted.map((p, i) => [p.id, sorted.length > 1 ? i / (sorted.length - 1) : 1]));
    /**
     * What a frame is ranked as. Someone from a card → people. Faces but nobody from a card → strangers (the guest rule).
     * No face at all → details (rings, décor, venue, documents), unless the model saw people the face service missed.
     */
    const kindOf = (p: Photo): PhotoKind => {
      const faces = p.faces ?? [];
      if (faces.some((f) => f.personId && levelOf.has(f.personId))) return "people";
      if (faces.length) return job.people.length ? "strangers" : "people";
      if (p.judge?.subject === "people") return job.faces.available && job.people.length ? "strangers" : "people";
      return "details";
    };
    let notSelected = 0;
    for (const p of kept) {
      const levels = (p.faces ?? []).flatMap((f) => (f.personId ? [levelOf.get(f.personId) ?? "guest"] : []));
      p.kind = kindOf(p);
      p.level = job.people.length ? frameLevel(levels) : "L1";
      if (p.kind === "details") continue;
      if (p.state === "selected" && !p.restored && !selectForLevel(p.level, rankOf.get(p.id) ?? 1)) {
        p.state = "cut";
        p.cutReason = "not-selected";
        p.cutNote = p.kind === "strangers" ? "Nobody you marked is in this frame; only the strongest such frames are kept" : `${p.level === "guest" ? "Guests" : p.level} keep only their stronger frames`;
        notSelected++;
      }
    }
    const timeline = job.photos.filter((p) => p.state === "selected" || p.state === "edited" || p.state === "awaiting-export").filter((p) => p.capturedAt).sort((a, b) => a.capturedAt! - b.capturedAt!);
    job.segments = [];
    for (const p of timeline) {
      const last = job.segments.at(-1);
      if (!last || p.capturedAt! - last.to > SEGMENT_GAP_MS) job.segments.push({ index: job.segments.length, label: "", from: p.capturedAt!, to: p.capturedAt! });
      else last.to = p.capturedAt!;
      p.segment = job.segments.length - 1;
    }
    for (const s of job.segments) s.label = `Part ${s.index + 1} · ${hhmm(s.from)}–${hhmm(s.to)}`;
    log(job, `Rank: ${kept.length - notSelected} frames selected by VIP level (${notSelected} set aside, recoverable); ${job.segments.length} part(s) of the day.`);

    const llm = this.deps.services.llm;
    if (llm && job.segments.length) {
      try {
        const per = Math.max(1, Math.min(3, Math.floor(SEGMENT_SAMPLES / job.segments.length)));
        const samples = await Promise.all(
          job.segments.map(async (s) => {
            const members = timeline.filter((p) => p.segment === s.index);
            const picks = Array.from({ length: Math.min(per, members.length) }, (_, i) => members[Math.floor(((i + 0.5) * members.length) / Math.min(per, members.length))]!);
            return { index: s.index, when: `${hhmm(s.from)}–${hhmm(s.to)}`, samples: await Promise.all(picks.map((p) => image(smallFile(job.output, p.id)))) };
          }),
        );
        if (signal.aborted) stopped();
        const labels = await labelSegments(llm, { eventType: job.eventType, labels: EVENT_PARTS[job.eventType], segments: samples });
        for (const s of job.segments) {
          const label = labels.get(s.index);
          if (label && label !== "Other") s.label = `${label} · ${hhmm(s.from)}–${hhmm(s.to)}`;
        }
        this.spend();
      } catch (err) {
        if (isAbort(err) || fatal(err)) throw err;
        log(job, `Parts of the day not labelled: ${(err as Error).message}`);
      }
    }
  }

  private async edit(queue: Photo[], signal: AbortSignal): Promise<void> {
    const job = this.job;
    if (queue.length === 0) return;
    if (job.engine === "imagen") return this.editWithImagen(queue, signal);
    const style = job.style!;
    const total = queue.length;
    let done = 0;
    this.progress("edit", 0, total);
    log(job, `Editing ${total} photo(s) with ${job.engine === "adobe" ? "Adobe Lightroom (cloud)" : "Lightroom sidecars"}${this.deps.services.llm ? ", settings per frame from the model" : ""}.`);
    await parallel(queue, job.engine === "adobe" ? ADOBE_CONCURRENCY : CLOUD_CONCURRENCY, signal, async (photo) => {
      photo.state = "editing";
      try {
        await this.settingsFor(photo, style);
        if (job.engine === "adobe") await this.editWithAdobe(photo, signal);
        else await this.editWithSidecar(photo);
      } catch (err) {
        if (isAbort(err) || fatal(err)) {
          photo.state = "selected";
          throw err;
        }
        photo.state = "failed";
        photo.error = err instanceof Error ? err.message : String(err);
        log(job, `Failed ${photo.name}: ${photo.error}`);
      }
      this.progress("edit", ++done, total);
      this.spend();
      this.saver.touch();
    });
  }

  /** The develop settings for one frame: the model's reading of the frame against the references, else the measured steer. */
  private async settingsFor(photo: Photo, style: StyleProfile): Promise<void> {
    const llm = this.deps.services.llm;
    if (photo.recipe && photo.recipeSource === (llm ? "llm" : "stats")) return;
    const job = this.job;
    if (llm && photo.stats) {
      try {
        const refs = [...job.references].sort((a, b) => distance(a.stats, photo.stats!) - distance(b.stats, photo.stats!)).slice(0, NEAREST_REFERENCES);
        const references = (await Promise.all(refs.map((r) => image(r.file).catch(() => undefined)))).filter((r): r is ImagePart => r !== undefined);
        const frame = await image((await exists(smallFile(job.output, photo.id))) ? smallFile(job.output, photo.id) : thumbFile(job.output, photo.id));
        const adjustments = await proposeFrameSettings(llm, { frame, references, base: style.baseAdjustments, description: style.summary });
        photo.recipe = { version: "1.0", assetType: "photo", sourceStyleProfileId: style.id, adjustments };
        photo.recipeSource = "llm";
        return;
      } catch (err) {
        // A model hiccup must not lose the frame: the measured steer toward the look stands in, and the log says so.
        if (isAbort(err) || fatal(err)) throw err;
        log(job, `Settings for ${photo.name} from measurements (model: ${(err as Error).message})`);
      }
    }
    photo.recipe = photo.stats ? recipeFor(photo.stats, style) : { version: "1.0", assetType: "photo", sourceStyleProfileId: style.id, adjustments: style.baseAdjustments };
    photo.recipeSource = "stats";
  }

  /**
   * What the sidecar for a frame needs to know besides its recipe: the file's kind, the photographer's Lightroom habits,
   * and, for a RAW whose camera was on a fixed balance Lightroom has been seen reading, that reading.
   */
  private crsContext(photo: Photo): CrsContext {
    const habits = this.job.style?.lightroom;
    const raw = (RAW_EXTENSIONS as readonly string[]).includes(path.extname(photo.path).toLowerCase());
    const key = cameraKey(photo.camera);
    const anchor = raw && photo.whiteBalance === "manual" && key ? habits?.asShot?.[key] : undefined;
    return {
      raw,
      ...(anchor && { asShot: { tempK: anchor.tempK, tint: anchor.tint } }),
      ...(habits?.cameraProfile && { cameraProfile: habits.cameraProfile }),
      ...(habits?.processVersion && { processVersion: habits.processVersion }),
      ...(habits?.lensCorrections !== undefined && { lensCorrections: habits.lensCorrections }),
    };
  }

  /** The recipe as Lightroom will apply it from this frame's sidecar; a white-balance shift that cannot be written is dropped and noted. */
  private settle(photo: Photo): { recipe: EditRecipe; ctx: CrsContext } {
    const ctx = this.crsContext(photo);
    const applied = asLightroomApplies(photo.recipe!, ctx);
    if (applied.dropped) {
      photo.recipe = { ...applied.recipe, notes: applied.dropped };
      log(this.job, `${photo.name}: ${applied.dropped}`);
    }
    return { recipe: photo.recipe!, ctx };
  }

  private async editWithAdobe(photo: Photo, signal: AbortSignal): Promise<void> {
    const job = this.job;
    const lightroom = this.deps.services.adobe!.lightroom;
    const outFile = path.join(editedDir(job.output), `${workingName(photo)}.jpg`);
    await fs.mkdir(editedDir(job.output), { recursive: true });
    const { recipe, ctx } = this.settle(photo);
    const { xmp } = recipeToXmp(recipe, ctx);
    const bytes = await fs.readFile(photo.path);
    const jpegBytes = await lightroom.editPhoto({ bytes, fileName: path.basename(photo.path), contentType: contentTypeOf(photo.path), xmp, ...(photo.capturedAt && { captureDate: stamp(photo.capturedAt) }), signal }, "fullsize");
    await fs.writeFile(outFile, jpegBytes);
    job.costs.adobePhotos++;
    await this.finishEdited(photo, outFile, "adobe");
  }

  /**
   * A frame this run set aside must not sit in the Lightroom hand-off from an earlier run (of this job, or of an
   * earlier job that used the same folder): the photographer would import and edit what was cut.
   */
  private async tidyForLightroom(): Promise<void> {
    const dir = forLightroomDir(this.job.output);
    for (const p of this.job.photos) {
      if (p.state === "awaiting-export" || p.state === "edited" || p.state === "editing") continue;
      const base = path.join(dir, workingName(p));
      await Promise.all([`${base}${path.extname(p.path).toLowerCase()}`, `${base}.xmp`].map((f) => fs.rm(f, { force: true })));
      p.sidecar = undefined;
    }
  }

  /** Copies the original beside an XMP with the settings; Lightroom on this computer does the rendering. */
  private async editWithSidecar(photo: Photo): Promise<void> {
    const job = this.job;
    const dir = forLightroomDir(job.output);
    await fs.mkdir(dir, { recursive: true });
    const base = workingName(photo);
    const ext = path.extname(photo.path).toLowerCase();
    const copy = path.join(dir, `${base}${ext}`);
    const xmpFile = path.join(dir, `${base}.xmp`);
    const { recipe, ctx } = this.settle(photo);
    const { xmp } = recipeToXmp(recipe, ctx);
    // Lightroom reads a sidecar beside a RAW file, but for a JPEG only the packet inside the file itself.
    if (ext === ".jpg" || ext === ".jpeg") await fs.writeFile(copy, insertXmpPacket(await fs.readFile(photo.path), xmp));
    else if (!(await exists(copy))) await fs.copyFile(photo.path, copy);
    await fs.writeFile(xmpFile, xmp);
    photo.sidecar = { copy, xmp: xmpFile };
    const preview = previewFile(job.output, photo.id);
    await this.deps.pool.preview(thumbFile(job.output, photo.id), recipe, preview).catch(() => undefined);
    if (await exists(preview)) photo.preview = preview;
    photo.state = "awaiting-export";
  }

  /** Imagen edits the whole selection as one project: upload, edit with the profile, export, download. */
  private async editWithImagen(queue: Photo[], signal: AbortSignal): Promise<void> {
    const job = this.job;
    const imagen = this.deps.services.imagen!;
    const profileKey = Number(job.style!.imagenProfile);
    this.progress("edit", 0, queue.length);
    log(job, `Imagen: uploading ${queue.length} photo(s) to a new project.`);
    for (const p of queue) p.state = "editing";
    try {
      const uuid = await imagen.createProject(`VivahLens ${job.id} ${new Date().toISOString().slice(0, 16)}`);
      job.imagen = { ...job.imagen, projectUuid: uuid, profileKey };
      const files = queue.map((p) => ({ name: `${workingName(p)}${path.extname(p.path).toLowerCase()}`, path: p.path }));
      const onProgress = (u: { stage: string; done: number; total: number }) => {
        this.progress("edit", u.done, u.total || queue.length);
        if (u.stage === "edit" && u.done === 1) log(job, "Imagen: editing…");
        if (u.stage === "export" && u.done === 1) log(job, "Imagen: exporting finished JPEGs…");
      };
      await imagen.upload(uuid, files, onProgress, signal);
      const xmps = await imagen.edit(uuid, { profileKey, photographyType: job.eventType === "wedding" ? "WEDDING" : "EVENTS" }, onProgress, signal);
      await fs.mkdir(forLightroomDir(job.output), { recursive: true });
      for (const [name, xmp] of xmps) await fs.writeFile(path.join(forLightroomDir(job.output), path.basename(name)), xmp);
      const exported = await imagen.export(uuid, editedDir(job.output), onProgress, signal);
      job.costs.imagenPhotos += queue.length;
      let done = 0;
      for (const p of queue) {
        const base = workingName(p);
        const file = [...exported.entries()].find(([name]) => path.parse(name).name === base)?.[1];
        const xmpName = [...xmps.keys()].find((name) => path.parse(name).name === base);
        if (xmpName) {
          const recipe = parseCrsToRecipe(xmps.get(xmpName)!);
          if (recipe) {
            p.recipe = recipe;
            p.recipeSource = "imagen";
          }
        }
        if (file) await this.finishEdited(p, file, "imagen").catch((err) => ((p.state = "failed"), (p.error = (err as Error).message)));
        else {
          p.state = "failed";
          p.error = "Imagen returned no export for this photo";
        }
        this.progress("edit", ++done, queue.length);
        this.saver.touch();
      }
    } catch (err) {
      for (const p of queue) if (p.state === "editing") p.state = "selected";
      throw err;
    }
  }

  /** A finished JPEG exists: measure it, make its thumbnail, check its quality. */
  private async finishEdited(photo: Photo, file: string, engine: Job["engine"]): Promise<void> {
    const job = this.job;
    const after = afterThumbFile(job.output, photo.id);
    const faceBoxes = photo.faces?.filter((f) => f.personId).map((f) => f.box);
    const finished = await this.deps.pool.finish(file, after, faceBoxes);
    photo.edited = { file, width: finished.width, height: finished.height, engine, thumb: after };
    photo.preview = undefined;
    photo.state = "edited";
    await this.check(photo, finished.stats, finished.faceL);
  }

  /** Quality check: the model compares the finished frame with the references; without a model, measured distance to the look. */
  private async check(photo: Photo, stats: ImageStats, faceL?: number): Promise<void> {
    const job = this.job;
    const style = job.style!;
    const llm = this.deps.services.llm;
    if (llm && photo.edited) {
      try {
        const refs = [...job.references].sort((a, b) => distance(a.stats, stats) - distance(b.stats, stats)).slice(0, NEAREST_REFERENCES);
        const references = (await Promise.all(refs.map((r) => image(r.file).catch(() => undefined)))).filter((r): r is ImagePart => r !== undefined);
        const verdict = await qualityVerdict(llm, { after: await image(photo.edited.thumb), references });
        const flags = [...verdict.issues];
        if (faceL !== undefined && faceL < 28 && !flags.includes("exposure")) flags.push("faces too dark");
        photo.qc = { ok: !verdict.retouch && verdict.styleMatch >= 55 && flags.length === 0, flags, styleMatch: verdict.styleMatch, ...(verdict.note && { note: verdict.note }) };
        if (verdict.retouch) {
          photo.retouch = true;
          photo.retouchNote = verdict.note ?? flags.join(", ");
        }
        this.spend();
        return;
      } catch (err) {
        if (isAbort(err) || fatal(err)) throw err;
        log(job, `Quality check by the model skipped for ${photo.name}: ${(err as Error).message}`);
      }
    }
    const qc = qualityCheck(stats, style, faceL);
    photo.qc = qc;
    if (!qc.ok) photo.retouch = true;
  }

  private async deliver(): Promise<void> {
    await this.refreshGallery();
    const c = counts(this.job);
    log(this.job, c.delivered ? `Client gallery written with ${c.delivered} approved photo(s): ${path.join(this.job.output, "gallery", "index.html")}` : `Client gallery prepared (empty until photos are approved): ${path.join(this.job.output, "gallery", "index.html")}`);
  }

  /** Brings the client gallery in line with what is delivered: approved, not flagged. Cheap when nothing changed. */
  private async refreshGallery(): Promise<void> {
    await writeGallery(this.job, { pool: this.deps.pool, options: await this.deps.gallery?.() });
  }

  /** The gallery settings changed: every copy is made again with them. */
  async rewriteGallery(): Promise<void> {
    await writeGallery(this.job, { pool: this.deps.pool, options: await this.deps.gallery?.() }, { remake: true });
    await this.saver.flush();
  }

  /** The photographer has exported from Lightroom: take the JPEGs in `edited` into the job. */
  async scanEdited(): Promise<{ matched: number; unmatched: string[] }> {
    const signal = this.begin();
    const job = this.job;
    try {
      const dir = editedDir(job.output);
      const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => /\.jpe?g$/i.test(n));
      const waiting = job.photos.filter((p) => p.state === "awaiting-export" || (p.state === "edited" && p.edited?.engine === "sidecar"));
      const byBase = new Map<string, Photo>();
      for (const p of waiting) for (const key of exportKeys(p)) byBase.set(key, p);
      let matched = 0;
      const unmatched: string[] = [];
      this.progress("edit", 0, names.length);
      let done = 0;
      await parallel(names, this.deps.pool.size, signal, async (name) => {
        const file = path.join(dir, name);
        const photo = byBase.get(exportStem(name));
        if (!photo) unmatched.push(name);
        else if (photo.edited?.file !== file || (await fs.stat(file)).mtimeMs > (job.deliveredAt ?? 0)) {
          try {
            await this.finishEdited(photo, file, "sidecar");
            matched++;
          } catch (err) {
            if (isAbort(err) || fatal(err)) throw err;
            log(job, `Could not read ${name}: ${(err as Error).message}`);
          }
        }
        this.progress("edit", ++done, names.length);
      });
      if (matched) {
        await this.refreshGallery();
        job.deliveredAt = Date.now();
      }
      log(job, `Lightroom export: ${matched} photo(s) taken in${unmatched.length ? `, ${unmatched.length} file(s) not recognised` : ""}.`);
      return { matched, unmatched };
    } finally {
      this.spend();
      this.busy = false;
      await this.saver.flush();
    }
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
      p.cutNote = undefined;
      p.keptInstead = undefined;
    }
    if (job.phase !== "done") {
      await this.saver.flush();
      return;
    }
    const signal = this.begin();
    try {
      job.phase = "running";
      await this.edit(photos, signal);
      await this.refreshGallery();
      job.phase = "done";
    } catch (err) {
      this.failed(err);
    } finally {
      this.busy = false;
      await this.saver.flush();
    }
  }

  /** Approves frames for delivery: finished ones, or proposals waiting for Lightroom ("send this one on"). */
  async approve(ids: readonly string[] | "all" | "unflagged", on = true): Promise<void> {
    for (const p of this.job.photos) {
      if (p.state !== "edited" && p.state !== "awaiting-export") continue;
      if (ids === "all" || (ids === "unflagged" && !p.retouch) || (ids !== "unflagged" && ids.includes(p.id))) p.approved = on;
    }
    if (this.job.phase === "done") await this.refreshGallery();
    await this.saver.flush();
  }

  /** Sets frames aside in review. Recoverable like any cut; their Lightroom hand-off files go. */
  async reject(ids: readonly string[]): Promise<void> {
    const dir = forLightroomDir(this.job.output);
    for (const p of this.job.photos) {
      if (!ids.includes(p.id) || p.state === "cut" || p.state === "editing") continue;
      p.state = "cut";
      p.cutReason = "rejected";
      p.cutNote = "Rejected in review";
      p.approved = false;
      p.restored = false;
      const base = path.join(dir, workingName(p));
      await Promise.all([`${base}${path.extname(p.path).toLowerCase()}`, `${base}.xmp`].map((f) => fs.rm(f, { force: true })));
      p.sidecar = undefined;
    }
    if (this.job.phase === "done") await this.refreshGallery();
    await this.saver.flush();
  }

  async flag(ids: readonly string[], on: boolean, note?: string): Promise<void> {
    for (const p of this.job.photos) {
      if (!ids.includes(p.id)) continue;
      p.retouch = on;
      if (on && note) p.retouchNote = note;
      if (!on) p.retouchNote = undefined;
    }
    if (this.job.phase === "done") await this.refreshGallery();
    await this.saver.flush();
  }

  /** Frees what the job holds elsewhere: its face collection. */
  async dispose(): Promise<void> {
    const { rekognition } = this.deps.services;
    const collectionId = this.job.faces.collectionId;
    if (rekognition && collectionId) await rekognition.deleteCollection(collectionId).catch(() => undefined);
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
