import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { VivahError } from "@vivahlens/core";

/**
 * Imagen AI's API (api-beta.imagen-ai.com/v1, OpenAPI read 2026-12): upload originals to a project, edit them with one of
 * the account's profiles (Personal = learned from the photographer's own Lightroom edits; Talent = a named look), download
 * the resulting XMP develop settings and, optionally, Imagen's exported JPEGs.
 */
export interface ImagenOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?(ms: number): Promise<void>;
  /** How long to wait for an edit or export (default 2 hours: Imagen queues whole projects). */
  timeoutMs?: number;
}

export interface ImagenProfile {
  key: number;
  name: string;
  type: "Personal" | "Talent" | "Shared";
  /** Which originals the profile is for. */
  imageType: "RAW" | "JPG";
}

export type ImagenPhotographyType = "NO_TYPE" | "OTHER" | "PORTRAITS" | "WEDDING" | "REAL_ESTATE" | "LANDSCAPE_NATURE" | "EVENTS" | "FAMILY_NEWBORN" | "BOUDOIR" | "SPORTS" | "SCHOOL";

export interface ImagenEditOptions {
  profileKey: number;
  photographyType?: ImagenPhotographyType;
  crop?: boolean;
  straighten?: boolean;
  smoothSkin?: boolean;
  subjectMask?: boolean;
}

export interface ImagenFile {
  /** Name inside the project; must be unique. */
  name: string;
  path: string;
}

export interface ImagenProgress {
  (update: { stage: "upload" | "edit" | "download" | "export"; done: number; total: number }): void;
}

const BASE = "https://api-beta.imagen-ai.com/v1";
const UPLOAD_CONCURRENCY = 3;
const POLL_MS = 15_000;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ImagenClient {
  private readonly fetchImpl: typeof fetch;
  private readonly base: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: ImagenOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.base = (opts.baseUrl ?? BASE).replace(/\/$/, "");
    this.sleep = opts.sleep ?? wait;
  }

  static fromEnv(env: NodeJS.ProcessEnv, extra: Partial<ImagenOptions> = {}): ImagenClient | undefined {
    const apiKey = env.IMAGEN_API_KEY?.trim();
    if (!apiKey) return undefined;
    return new ImagenClient({ apiKey, ...(env.IMAGEN_BASE_URL?.trim() && { baseUrl: env.IMAGEN_BASE_URL.trim() }), ...extra });
  }

  /** The account's profiles; also the cheapest way to check the key. */
  async profiles(): Promise<ImagenProfile[]> {
    const list = (await this.json("GET", "/profiles")) as { profile_key: number; profile_name: string; profile_type: ImagenProfile["type"]; image_type: ImagenProfile["imageType"] }[];
    return (Array.isArray(list) ? list : []).map((p) => ({ key: p.profile_key, name: p.profile_name, type: p.profile_type, imageType: p.image_type }));
  }

  async createProject(name: string): Promise<string> {
    const reply = (await this.json("POST", "/projects/", { name })) as { project_uuid?: string };
    if (!reply.project_uuid) throw new VivahError("IMAGEN_REQUEST_FAILED", "Imagen did not return a project id.");
    return reply.project_uuid;
  }

  /** Uploads the originals through Imagen's temporary links. */
  async upload(projectUuid: string, files: readonly ImagenFile[], progress?: ImagenProgress, signal?: AbortSignal): Promise<void> {
    const reply = (await this.json("POST", `/projects/${projectUuid}/get_temporary_upload_links`, { files_list: files.map((f) => ({ file_name: f.name })) })) as { files_list?: { file_name: string; upload_link: string }[] };
    const links = new Map((reply.files_list ?? []).map((f) => [f.file_name, f.upload_link]));
    let done = 0;
    let next = 0;
    const lane = async () => {
      while (next < files.length) {
        if (signal?.aborted) throw new VivahError("CANCELLED", "Stopped.");
        const file = files[next++]!;
        const link = links.get(file.name);
        if (!link) throw new VivahError("IMAGEN_REQUEST_FAILED", `Imagen gave no upload link for ${file.name}.`);
        const bytes = await fs.readFile(file.path);
        const res = await this.fetchImpl(link, { method: "PUT", body: bytes, headers: { "content-type": "application/octet-stream", "content-md5": createHash("md5").update(bytes).digest("base64") }, ...(signal && { signal }) });
        if (!res.ok) throw new VivahError("IMAGEN_REQUEST_FAILED", `Uploading ${file.name} to Imagen failed (${res.status}).`, res.status >= 500);
        await res.arrayBuffer().catch(() => undefined);
        progress?.({ stage: "upload", done: ++done, total: files.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, lane));
  }

  /** Starts the edit and waits for it; returns the XMP develop settings per file name. */
  async edit(projectUuid: string, options: ImagenEditOptions, progress?: ImagenProgress, signal?: AbortSignal): Promise<Map<string, string>> {
    await this.json("POST", `/projects/${projectUuid}/edit`, {
      profile_key: options.profileKey,
      photography_type: options.photographyType ?? "NO_TYPE",
      crop: options.crop ?? false,
      straighten: options.straighten ?? false,
      smooth_skin: options.smoothSkin ?? false,
      subject_mask: options.subjectMask ?? false,
    });
    await this.waitFor(`/projects/${projectUuid}/edit/status`, "edit", progress, signal);
    const links = (await this.json("GET", `/projects/${projectUuid}/edit/get_temporary_download_links`)) as { files_list?: { file_name: string; download_link: string }[] };
    const out = new Map<string, string>();
    const list = links.files_list ?? [];
    let done = 0;
    for (const f of list) {
      if (signal?.aborted) throw new VivahError("CANCELLED", "Stopped.");
      const res = await this.fetchImpl(f.download_link, { ...(signal && { signal }) });
      if (!res.ok) throw new VivahError("IMAGEN_REQUEST_FAILED", `Downloading ${f.file_name} from Imagen failed (${res.status}).`, res.status >= 500);
      out.set(f.file_name, await res.text());
      progress?.({ stage: "download", done: ++done, total: list.length });
    }
    return out;
  }

  /** Asks Imagen to export finished JPEGs and downloads them into `dir`; returns the files written, by name. */
  async export(projectUuid: string, dir: string, progress?: ImagenProgress, signal?: AbortSignal): Promise<Map<string, string>> {
    await this.json("POST", `/projects/${projectUuid}/export`);
    await this.waitFor(`/projects/${projectUuid}/export/status`, "export", progress, signal);
    const links = (await this.json("GET", `/projects/${projectUuid}/export/get_temporary_download_links`)) as { files_list?: { file_name: string; download_link: string }[] };
    await fs.mkdir(dir, { recursive: true });
    const out = new Map<string, string>();
    const list = links.files_list ?? [];
    let done = 0;
    for (const f of list) {
      if (signal?.aborted) throw new VivahError("CANCELLED", "Stopped.");
      const res = await this.fetchImpl(f.download_link, { ...(signal && { signal }) });
      if (!res.ok) throw new VivahError("IMAGEN_REQUEST_FAILED", `Downloading ${f.file_name} from Imagen failed (${res.status}).`, res.status >= 500);
      const file = path.join(dir, path.basename(f.file_name));
      await fs.writeFile(file, Buffer.from(await res.arrayBuffer()));
      out.set(f.file_name, file);
      progress?.({ stage: "download", done: ++done, total: list.length });
    }
    return out;
  }

  private async waitFor(statusPath: string, stage: "edit" | "export", progress?: ImagenProgress, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + (this.opts.timeoutMs ?? 2 * 60 * 60_000);
    let polls = 0;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new VivahError("CANCELLED", "Stopped.");
      const reply = (await this.json("GET", statusPath)) as { status?: string };
      progress?.({ stage, done: ++polls, total: 0 });
      if (reply.status === "Completed") return;
      if (reply.status === "Failed") throw new VivahError("IMAGEN_REQUEST_FAILED", `Imagen reported the ${stage} as failed.`);
      await this.sleep(POLL_MS);
    }
    throw new VivahError("IMAGEN_REQUEST_FAILED", `Imagen did not finish the ${stage} in time.`, true);
  }

  private async json(method: string, route: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${route}`, { method, headers: { "x-api-key": this.opts.apiKey, accept: "application/json", ...(body !== undefined && { "content-type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    } catch (err) {
      throw new VivahError("IMAGEN_REQUEST_FAILED", `Could not reach Imagen: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new VivahError("IMAGEN_AUTH", `Imagen refused the API key (${res.status}). Check IMAGEN_API_KEY.`);
    if (!res.ok) throw new VivahError("IMAGEN_REQUEST_FAILED", `Imagen ${method} ${route} failed (${res.status}): ${text.slice(0, 300)}`, res.status >= 500);
    return text ? JSON.parse(text) : {};
  }
}
