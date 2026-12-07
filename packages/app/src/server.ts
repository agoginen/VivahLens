import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { z } from "zod";
import { EVENT_TYPES, StyleProfileSchema, VivahError, VIP_LEVELS, type EventType, type StyleProfile } from "@vivahlens/core";
import { writeZip } from "@vivahlens/delivery";
import { BrowseError, checkFolder, createFolder, listFolder, places, startFolder, type BrowseCode } from "./browse.js";
import { counts, delivered, ENGINES, faceFile, forLightroomDir, loadJob, newJob, thumbFile, type Job, type Photo } from "./job.js";
import { Pipeline } from "./pipeline.js";
import { buildServices, configureProxy, estimateRun, ServiceMonitor, sweepCollections, type Services } from "./services.js";
import { envWithKeys, KEY_FIELDS, settingsView, Studio, studioDir } from "./studio.js";
import { page } from "./ui.js";
import { WorkerPool } from "./workers/pool.js";

export interface ServerOptions {
  /** Fixed port, so the Adobe redirect URI stays the same between runs (default 8787). */
  port?: number;
  env?: NodeJS.ProcessEnv;
  studioDir?: string;
  /** Opens this job's output folder on start. */
  resume?: string;
  /** Replaces the services built from the environment (tests). */
  services?: Services;
  /** Skip the live service checks at start (tests). */
  skipChecks?: boolean;
}

export interface RunningServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

const FolderPath = z.string().min(1).max(4096);
const Ids = z.array(z.string().min(1).max(40)).max(10_000);
const NewJob = z.object({ eventType: z.enum(EVENT_TYPES.map((e) => e.id) as [EventType, ...EventType[]]), input: FolderPath, output: FolderPath.optional(), parts: z.array(z.string().min(1).max(40)).max(20).optional() }).strict();
const OpenJob = z.object({ output: FolderPath }).strict();
const People = z.object({ people: z.array(z.object({ id: z.string(), label: z.string().max(60), level: z.enum(VIP_LEVELS as [string, ...string[]]) })).max(100) }).strict();
const MergePeople = z.object({ ids: z.array(z.string().min(1).max(40)).min(2).max(20) }).strict();
const SplitFace = z.object({ personId: z.string().min(1).max(40), photoId: z.string().min(1).max(40), faceId: z.string().max(80).optional() }).strict();
const FindPerson = z.object({ file: z.string().min(1).max(4096), label: z.string().max(60).optional() }).strict();
const CameraOffset = z.object({ key: z.string().min(1).max(200), offsetMs: z.number().int().min(-86_400_000 * 2).max(86_400_000 * 2) }).strict();
const Keep = z.object({ share: z.object({ L2: z.number().min(0).max(1), L3: z.number().min(0).max(1), guest: z.number().min(0).max(1) }).partial().optional(), target: z.number().int().min(1).max(100_000).optional() }).strict();
const Options = z
  .object({
    proposeCrops: z.boolean().optional(),
    sidecarsInDump: z.boolean().optional(),
    imagen: z.object({ crop: z.boolean().optional(), straighten: z.boolean().optional(), smoothSkin: z.boolean().optional(), subjectMask: z.boolean().optional() }).strict().optional(),
  })
  .strict();
const Style = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("folder"), folder: FolderPath, name: z.string().min(1).max(60), save: z.boolean().optional() }),
  z.object({ mode: z.literal("sample") }),
  z.object({ mode: z.literal("saved"), id: z.string().min(1).max(60) }),
  z.object({ mode: z.literal("profile"), profile: StyleProfileSchema }),
  z.object({ mode: z.literal("imagen"), key: z.number().int() }),
]);
const EngineBody = z.object({ engine: z.enum(ENGINES as [string, ...string[]]) }).strict();
const Approve = z.object({ ids: z.union([Ids, z.literal("all"), z.literal("unflagged")]), on: z.boolean().default(true) }).strict();
const Retouch = z.object({ ids: Ids, on: z.boolean(), note: z.string().max(500).optional() }).strict();
const Restore = z.object({ ids: Ids }).strict();
const Reject = z.object({ ids: Ids }).strict();
const NewFolder = z.object({ parent: FolderPath, name: z.string().min(1).max(200) }).strict();
const GallerySettings = z
  .object({
    studioName: z.string().max(80).optional(),
    watermark: z.object({ file: z.string().max(4096), position: z.enum(["bottom-right", "bottom-left", "top-right", "top-left", "center"]).optional(), opacity: z.number().min(0.05).max(1).optional() }).nullable().optional(),
    webEdgePx: z.number().int().min(800).max(6000).optional(),
    fullSizeLinks: z.boolean().optional(),
  })
  .strict();
const Reveal = z.object({ path: FolderPath }).strict();
const Keys = z.object({ keys: z.record(z.enum(KEY_FIELDS.map((f) => f.name) as [string, ...string[]]), z.string().max(4096)) }).strict();

const BROWSE_STATUS: Record<BrowseCode, number> = { RELATIVE: 400, MISSING: 404, NOT_A_FOLDER: 400, DENIED: 403, BAD_NAME: 400, EXISTS: 409, FAILED: 500 };
const MAX_BODY = 2_000_000;

const CLIENT_DIR = new URL("./client/", import.meta.url);
const ASSETS: Record<string, string> = {
  "/assets/app.js": "text/javascript; charset=utf-8",
  "/assets/dom.js": "text/javascript; charset=utf-8",
  "/assets/picker.js": "text/javascript; charset=utf-8",
  "/assets/app.css": "text/css; charset=utf-8",
};

class Busy extends Error {}

/** Opens a folder in the file manager. No shell: the path is one argument. Failing only means the person opens it themselves. */
async function revealFolder(folder: string): Promise<void> {
  const [command, args] = process.platform === "win32" ? ["explorer.exe", [folder]] : process.platform === "darwin" ? ["/usr/bin/open", [folder]] : ["xdg-open", [folder]];
  await new Promise<void>((resolve) => {
    execFile(command, args, { timeout: 10_000, windowsHide: true }, () => resolve());
  });
}

/** What the page shows about a photo: everything but the big numbers. */
const photoView = (p: Photo) => ({
  id: p.id,
  name: p.name,
  state: p.state,
  level: p.level,
  kind: p.kind,
  segment: p.segment,
  cutReason: p.cutReason,
  cutNote: p.cutNote,
  keptInstead: p.keptInstead,
  capturedAt: p.capturedAt,
  camera: p.camera,
  width: p.width,
  height: p.height,
  faces: p.faces?.length ?? 0,
  people: [...new Set((p.faces ?? []).flatMap((f) => (f.personId ? [f.personId] : [])))],
  eyesShut: (p.faces ?? []).some((f) => f.personId && f.eyesOpen === false && (f.eyesOpenConfidence ?? 0) >= 90),
  judge: p.judge,
  engine: p.edited?.engine,
  after: p.edited !== undefined,
  preview: p.preview !== undefined,
  sidecar: p.sidecar?.copy,
  recipeSource: p.recipeSource,
  qc: p.qc,
  approved: p.approved === true,
  retouch: p.retouch === true,
  retouchNote: p.retouchNote,
  delivered: delivered(p),
  restored: p.restored === true,
  error: p.error,
  recipe: p.recipe?.adjustments,
  recipeNote: p.recipe?.notes,
  correction: p.correction,
});

const jobView = (job: Job) => ({
  id: job.id,
  createdAt: job.createdAt,
  eventType: job.eventType,
  input: job.input,
  output: job.output,
  phase: job.phase,
  engine: job.engine,
  cameras: job.cameras ?? [],
  keep: job.keep,
  options: job.options ?? {},
  learning: job.learning && { frames: job.learning.frames, corrected: job.learning.corrected, lessons: job.learning.lessons, summary: job.learning.summary, canUndo: job.learning.previousStyle !== undefined },
  people: job.people,
  segments: job.segments,
  style: job.style && { id: job.style.id, name: job.style.name, summary: job.style.summary, source: job.style.source, references: job.style.references, imagenProfile: job.style.imagenProfile, lightroom: job.style.lightroom },
  referenceCount: job.references.length,
  stages: job.stages,
  progress: job.progress,
  faces: job.faces,
  imagen: job.imagen,
  costs: job.costs,
  failure: job.failure,
  deliveredAt: job.deliveredAt,
  zip: job.zip,
  counts: counts(job),
  galleryFile: path.join(job.output, "gallery", "index.html"),
  forLightroomDir: forLightroomDir(job.output),
  editedDir: path.join(job.output, "edited"),
});

/** Reads KEY=VALUE lines from `.env` in the working folder into the environment, for keys not already set. */
export async function loadDotEnv(file = path.join(process.cwd(), ".env"), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (env[key] === undefined) env[key] = value;
  }
}

/**
 * The local server behind the page: binds to 127.0.0.1, requires an unguessable token on the page and its API, checks the
 * Host header and requires JSON on writes. Only the Adobe sign-in redirect is reachable without the token, and it carries
 * nothing but the one-time code Adobe issues.
 */
export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const env = opts.env ?? process.env;
  const wantedPort = opts.port ?? Number(env.VIVAHLENS_PORT ?? 8787);
  const token = randomBytes(24).toString("base64url");
  const studio = new Studio(opts.studioDir ?? studioDir(env));
  const pool = new WorkerPool();
  /** The environment the services see: keys from the settings page under `.env` and the process. */
  const serviceEnv = async () => envWithKeys(env, (await studio.settings()).keys);
  if (!opts.services) configureProxy(await serviceEnv());
  // Set once the server is listening: the Adobe redirect URI carries the port.
  let port = wantedPort;
  let services: Services = opts.services ?? {};
  let monitor = new ServiceMonitor(services);
  let pipeline: Pipeline | undefined;

  const deps = () => ({ pool, services, gallery: async () => (await studio.settings()).gallery, saveStyle: (style: StyleProfile) => studio.saveStyle(style) });

  const state = async () => {
    const job = pipeline?.job;
    const c = job ? counts(job) : undefined;
    // What the keep rules would leave: cheap once the scan is in, and what the estimate and step 4 are based on.
    const keepPreview = pipeline && job && job.stages.ingest === "done" && !pipeline.running ? pipeline.keepPreview() : undefined;
    const selected = c ? (c.selected || keepPreview?.keep || Math.round(c.raw * 0.4)) : 0;
    return {
      job: job ? jobView(job) : null,
      busy: pipeline?.running ?? false,
      services: await monitor.snapshot(),
      estimate: job && c ? estimateRun({ raw: c.raw, selected, engine: job.engine, services, scanned: job.stages.ingest === "done" }) : undefined,
      keepPreview,
      styles: await studio.styles(),
      settings: settingsView(await studio.settings(), env),
      keyFields: KEY_FIELDS,
      sampleStyle: true,
    };
  };

  const need = (): Pipeline => {
    if (!pipeline) throw new VivahError("EXPORT_FAILED", "No job is open. Choose a dump folder first.");
    return pipeline;
  };
  const idle = (): Pipeline => {
    const p = need();
    if (p.running) throw new Busy("The job is busy; wait for it to finish or stop it.");
    return p;
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => fail(res, err));
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = req.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: "bad host" });
    const url = new URL(req.url ?? "/", `http://${host}`);
    const method = req.method ?? "GET";

    if (method === "GET" && ASSETS[url.pathname]) return sendAsset(res, url.pathname);

    // Adobe's redirect cannot carry the page token; the state value started on this server is what ties it to a sign-in.
    if (method === "GET" && url.pathname === "/adobe/callback") {
      const auth = services.adobe?.auth;
      if (!auth) return send(res, 404, { error: "Adobe is not configured" });
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");
      if (!code || !state) return html(res, 400, `<h1>Sign-in did not complete</h1><p>${escapeHtml(error ?? "Adobe sent no code.")}</p><p><a href="/?t=${token}">Back to VivahLens</a></p>`);
      try {
        await auth.complete(code, state);
      } catch (err) {
        return html(res, 400, `<h1>Sign-in failed</h1><p>${escapeHtml(err instanceof Error ? err.message : String(err))}</p><p><a href="/?t=${token}">Back to VivahLens</a></p>`);
      }
      res.writeHead(302, { location: `/?t=${token}#adobe-ok` });
      res.end();
      return;
    }

    if (!tokenOk(url.searchParams.get("t") ?? "", token)) return send(res, 401, { error: "unauthorized" });

    if (method === "GET" && url.pathname === "/") return html(res, 200, page(token), true);
    if (method === "GET" && url.pathname === "/api/state") return send(res, 200, await state());
    if (method === "GET" && url.pathname === "/api/photos") return send(res, 200, { photos: pipeline ? pipeline.job.photos.map(photoView) : [] });
    if (method === "GET" && url.pathname === "/api/imagen/profiles") {
      if (!services.imagen) return send(res, 400, { error: "Imagen is not configured. Set IMAGEN_API_KEY in .env and restart." });
      return send(res, 200, { profiles: await services.imagen.profiles() });
    }

    if (method === "GET" && url.pathname === "/adobe/signin") {
      const auth = services.adobe?.auth;
      if (!auth) return send(res, 400, { error: "Adobe is not configured. Put ADOBE_CLIENT_ID in .env and restart." });
      res.writeHead(302, { location: auth.beginSignIn().url, "cache-control": "no-store" });
      res.end();
      return;
    }

    if (method === "GET" && url.pathname === "/api/places") return send(res, 200, await places());
    if (method === "GET" && url.pathname === "/api/folder") {
      try {
        const folder = await checkFolder(url.searchParams.get("path") ?? "");
        return send(res, 200, { ok: true, path: folder });
      } catch (err) {
        if (err instanceof BrowseError) return send(res, 200, { ok: false, code: err.code, error: err.message });
        throw err;
      }
    }
    if (method === "GET" && url.pathname === "/api/browse") {
      const wanted = url.searchParams.get("path");
      return send(res, 200, await listFolder(wanted ? wanted : await startFolder()));
    }

    if (method === "GET" && url.pathname.startsWith("/api/thumb/")) return image(res, pipeline && thumbFile(pipeline.job.output, idOf(url.pathname, "/api/thumb/")));
    if (method === "GET" && url.pathname.startsWith("/api/after/")) {
      const photo = pipeline?.job.photos.find((p) => p.id === idOf(url.pathname, "/api/after/"));
      return image(res, photo?.edited?.thumb ?? photo?.preview);
    }
    if (method === "GET" && url.pathname.startsWith("/api/face/")) return image(res, pipeline && faceFile(pipeline.job.output, idOf(url.pathname, "/api/face/")));
    if (method === "GET" && url.pathname.startsWith("/api/file/")) {
      const photo = pipeline?.job.photos.find((p) => p.id === idOf(url.pathname, "/api/file/"));
      return image(res, photo?.edited?.file, photo && `${path.parse(photo.name).name}.jpg`);
    }

    if (method !== "POST") return send(res, 404, { error: "not found" });
    const body = await readJson(req, res);
    if (body === undefined) return;

    switch (url.pathname) {
      case "/api/folders": {
        const b = parse(NewFolder, body);
        return send(res, 201, await createFolder(b.parent, b.name));
      }
      case "/api/job": {
        const b = parse(NewJob, body);
        if (pipeline?.running) throw new Busy("Stop the running job first.");
        const input = await checkFolder(b.input);
        const output = b.output ? path.resolve(b.output) : defaultOutput(input);
        await fs.mkdir(output, { recursive: true });
        await pipeline?.dispose();
        pipeline = new Pipeline(newJob({ eventType: b.eventType, input, output, engine: "sidecar", ...(b.parts?.length && { parts: b.parts }) }), deps());
        await studio.rememberJob({ input, output, eventType: b.eventType });
        void pipeline.scan();
        return send(res, 202, await state());
      }
      case "/api/job/open": {
        const b = parse(OpenJob, body);
        if (pipeline?.running) throw new Busy("Stop the running job first.");
        const job = await loadJob(b.output);
        if (!job) return send(res, 404, { error: "No VivahLens job was found in that folder." });
        pipeline = new Pipeline(job, deps());
        await studio.rememberJob({ input: job.input, output: job.output, eventType: job.eventType });
        return send(res, 200, await state());
      }
      case "/api/rescan-failed": {
        const read = await idle().rescanFailed();
        return send(res, 200, { read, state: await state() });
      }
      case "/api/people": {
        const b = parse(People, body);
        idle().setPeople(b.people as { id: string; label: string; level: "L1" | "L2" | "L3" | "guest" }[]);
        return send(res, 200, await state());
      }
      case "/api/people/merge": {
        const b = parse(MergePeople, body);
        await idle().mergePeople(b.ids);
        return send(res, 200, await state());
      }
      case "/api/people/split": {
        const b = parse(SplitFace, body);
        await idle().splitFace(b.personId, b.photoId, b.faceId);
        return send(res, 200, await state());
      }
      case "/api/people/find": {
        const b = parse(FindPerson, body);
        const found = await idle().findPerson(path.resolve(b.file), b.label);
        return send(res, 200, { ...found, state: await state() });
      }
      case "/api/cameras": {
        const b = parse(CameraOffset, body);
        idle().setCameraOffset(b.key, b.offsetMs);
        return send(res, 200, await state());
      }
      case "/api/keep": {
        const b = parse(Keep, body);
        const preview = idle().setKeep(b);
        return send(res, 200, { preview, state: await state() });
      }
      case "/api/options": {
        const b = parse(Options, body);
        const p = idle();
        p.job.options = { ...p.job.options, ...b, ...(b.imagen && { imagen: { ...p.job.options?.imagen, ...b.imagen } }) };
        p.saver.touch();
        return send(res, 200, await state());
      }
      case "/api/learning/undo": {
        await idle().undoLearning();
        return send(res, 200, await state());
      }
      case "/api/style": {
        const b = parse(Style, body);
        const p = idle();
        if (b.mode === "sample") p.useSampleStyle();
        else if (b.mode === "saved") {
          const saved = await studio.style(b.id);
          if (!saved) return send(res, 404, { error: "That saved style was not found." });
          p.useStyle(saved);
          await studio.remember({ lastStyleId: saved.id });
        } else if (b.mode === "profile") p.useStyle(b.profile);
        else if (b.mode === "imagen") {
          if (!services.imagen) return send(res, 400, { error: "Imagen is not configured. Set IMAGEN_API_KEY in .env and restart." });
          const profile = (await services.imagen.profiles()).find((x) => x.key === b.key);
          if (!profile) return send(res, 404, { error: "That Imagen profile was not found on the account." });
          p.useImagenProfile(profile);
        } else {
          const folder = await checkFolder(b.folder);
          const learned = await p.learnFromFolder(folder, b.name);
          await studio.remember({ lastReferences: folder });
          if (b.save !== false) {
            const saved = await studio.saveStyle(learned);
            p.useStyle(saved);
            await studio.remember({ lastStyleId: saved.id });
          }
        }
        return send(res, 200, await state());
      }
      case "/api/engine": {
        const b = parse(EngineBody, body);
        idle().job.engine = b.engine as Job["engine"];
        return send(res, 200, await state());
      }
      case "/api/run": {
        const p = idle();
        if (p.job.phase !== "scanned" && p.job.phase !== "done") throw new VivahError("EXPORT_FAILED", "The dump has not been read yet.");
        void p.run();
        return send(res, 202, await state());
      }
      case "/api/scan-edited": {
        const result = await idle().scanEdited();
        return send(res, 200, { ...result, state: await state() });
      }
      case "/api/cancel":
        pipeline?.cancel();
        return send(res, 200, await state());
      case "/api/reset":
        if (pipeline?.running) throw new Busy("Stop the running job first.");
        await pipeline?.dispose();
        pipeline = undefined;
        return send(res, 200, await state());
      case "/api/approve": {
        const b = parse(Approve, body);
        await idle().approve(b.ids, b.on);
        return send(res, 200, { ok: true });
      }
      case "/api/reject": {
        const b = parse(Reject, body);
        await idle().reject(b.ids);
        return send(res, 200, { ok: true });
      }
      case "/api/retouch": {
        const b = parse(Retouch, body);
        await idle().flag(b.ids, b.on, b.note);
        return send(res, 200, { ok: true });
      }
      case "/api/restore": {
        const b = parse(Restore, body);
        const p = idle();
        void p.restore(b.ids);
        return send(res, 202, await state());
      }
      case "/api/zip": {
        const p = idle();
        // The archive is the delivery: approved frames that are not waiting for a retoucher.
        const files = p.job.photos.flatMap((ph) => (delivered(ph) && ph.edited ? [ph.edited.file] : []));
        if (files.length === 0) return send(res, 400, { error: counts(p.job).edited ? "Nothing is approved yet: approve the photos the client should get, then pack the archive." : "Nothing has been edited yet." });
        const result = await writeZip({ files, outBase: path.join(p.job.output, "VivahLens-delivery") });
        p.job.zip = result.archives;
        await p.saver.flush();
        return send(res, 200, { archives: result.archives, entries: result.entries });
      }
      case "/api/gallery/settings": {
        const b = parse(GallerySettings, body);
        const current = (await studio.settings()).gallery ?? {};
        const { watermark, ...rest } = b;
        const next = { ...current, ...rest, ...(watermark === null ? { watermark: undefined } : watermark ? { watermark } : {}) };
        if (next.watermark) await fs.access(next.watermark.file).catch(() => { throw new VivahError("ASSET_UNREADABLE", `The watermark file was not found: ${next.watermark!.file}`); });
        await studio.remember({ gallery: next });
        if (pipeline && !pipeline.running && pipeline.job.phase === "done") await pipeline.rewriteGallery();
        return send(res, 200, await state());
      }
      case "/api/reveal": {
        // Opens a folder of the job in the file manager; only folders under the job's output or the dump.
        const b = parse(Reveal, body);
        const p = idle();
        const target = path.resolve(b.path);
        const allowed = [p.job.output, p.job.input].some((root) => target === path.resolve(root) || target.startsWith(path.resolve(root) + path.sep));
        if (!allowed) return send(res, 403, { error: "Only the job's own folders can be opened from here." });
        await revealFolder(target);
        return send(res, 200, { ok: true });
      }
      case "/api/services/check":
        await monitor.check();
        return send(res, 200, await state());
      case "/api/settings/keys": {
        // Keys from the page go to the studio's settings file, never into a log or a reply; an empty value removes one.
        const b = parse(Keys, body);
        const current = (await studio.settings()).keys ?? {};
        for (const [name, value] of Object.entries(b.keys)) {
          if (value.trim()) current[name] = value.trim();
          else delete current[name];
        }
        await studio.remember({ keys: current });
        if (!opts.services) {
          const merged = await serviceEnv();
          configureProxy(merged);
          services = buildServices(merged, { redirectUri: `http://localhost:${port}/adobe/callback`, tokenFile: studio.tokenFile });
          monitor = new ServiceMonitor(services);
          if (!opts.skipChecks) await monitor.check();
        }
        return send(res, 200, await state());
      }
      case "/api/adobe/signout":
        await services.adobe?.auth.signOut();
        return send(res, 200, await state());
      default:
        return send(res, 404, { error: "not found" });
    }
  }

  /** The page's own files, read each time: they are small and local, and a change shows on the next reload. */
  function sendAsset(res: http.ServerResponse, name: string): void {
    fs.readFile(new URL(name.slice("/assets/".length), CLIENT_DIR))
      .then((bytes) => {
        res.writeHead(200, { "content-type": ASSETS[name]!, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
        res.end(bytes);
      })
      .catch(() => send(res, 500, { error: "asset unavailable" }));
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(wantedPort, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  if (!opts.services) {
    services = buildServices(await serviceEnv(), { redirectUri: `http://localhost:${port}/adobe/callback`, tokenFile: studio.tokenFile });
    monitor = new ServiceMonitor(services);
  }
  if (!opts.skipChecks) void monitor.check();
  if (opts.resume) {
    const job = await loadJob(opts.resume);
    if (job) pipeline = new Pipeline(job, deps());
  }
  // Collections left behind by a killed process cost a little every month; the resumed job's own is kept.
  if (!opts.skipChecks && services.rekognition) {
    void sweepCollections(services.rekognition, pipeline?.job.faces.collectionId).then((n) => n && console.log(`Removed ${n} stale face collection(s) from earlier runs.`));
  }
  return {
    url: `http://127.0.0.1:${port}/?t=${token}`,
    port,
    close: async () => {
      pipeline?.cancel();
      await new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())));
      await pipeline?.saver.flush();
      await pool.close();
    },
  };
}

/** Next to the dump: `<dump> - VivahLens`, so the card's own folder is never written into. */
export function defaultOutput(input: string): string {
  const parsed = path.parse(input);
  return path.join(parsed.dir || parsed.root, `${parsed.base || "Photos"} - VivahLens`);
}

const idOf = (pathname: string, prefix: string): string => decodeURIComponent(pathname.slice(prefix.length)).replace(/[^A-Za-z0-9_-]/g, "");

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new VivahError("EXPORT_FAILED", parsed.error.issues[0]?.message ?? "invalid request");
  return parsed.data;
}

function image(res: http.ServerResponse, file: string | undefined, downloadName?: string): void {
  if (!file) return send(res, 404, { error: "not found" });
  const stream = createReadStream(file);
  stream.once("error", () => send(res, 404, { error: "not found" }));
  stream.once("open", () => {
    res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "private, max-age=300", ...(downloadName && { "content-disposition": `attachment; filename="${downloadName.replace(/["\\]/g, "_")}"` }) });
    stream.pipe(res);
  });
}

function fail(res: http.ServerResponse, err: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (err instanceof Busy) return send(res, 409, { error: err.message, code: "BUSY" });
  if (err instanceof BrowseError) return send(res, BROWSE_STATUS[err.code], { error: err.message, code: err.code });
  if (err instanceof VivahError) return send(res, err.code === "ADOBE_NOT_SIGNED_IN" ? 401 : 400, { error: err.message, code: err.code });
  send(res, 500, { error: err instanceof Error ? err.message : "internal error" });
}

function tokenOk(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function html(res: http.ServerResponse, status: number, body: string, app = false): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...(app && { "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }),
  });
  res.end(app ? body : `<!doctype html><meta charset="utf-8"><title>VivahLens</title><body style="font-family:system-ui;padding:2rem">${body}</body>`);
}

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

async function readJson(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown | undefined> {
  if (!String(req.headers["content-type"]).startsWith("application/json")) {
    send(res, 415, { error: "json required" });
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) {
      send(res, 413, { error: "request too large" });
      return undefined;
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    send(res, 400, { error: "invalid JSON" });
    return undefined;
  }
}
