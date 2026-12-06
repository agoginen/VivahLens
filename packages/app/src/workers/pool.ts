import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, type ResourceLimits } from "node:worker_threads";
import { VivahError, type AssetRef, type EditRecipe, type ErrorCode, type ImageStats, type Rgba } from "@vivahlens/core";
import type { DetectedFace } from "@vivahlens/faces";
import type { FacesReply, FacesRequest } from "./facesWorker.js";
import type { Analyzed, Finished, WorkerReply, WorkerRequest } from "./worker.js";

const WORKER_FILE = workerPath("worker.js");
const FACES_FILE = workerPath("facesWorker.js");
const DEFAULT_LIMITS: ResourceLimits = { maxOldGenerationSizeMb: 2048 };

/** The compiled worker next to this module; when running from TypeScript source (tests), the one in `dist`. */
function workerPath(name: string): string {
  const beside = fileURLToPath(new URL(`./${name}`, import.meta.url));
  if (existsSync(beside)) return beside;
  return fileURLToPath(new URL(`../../dist/workers/${name}`, import.meta.url));
}

type Box = [number, number, number, number];
/** Omit over each member of a union, not over their intersection. */
type WithoutId<T> = T extends { id: number } ? Omit<T, "id"> : never;
type Request = WithoutId<WorkerRequest>;

interface Task {
  id: number;
  request: Request;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface Slot {
  worker: Worker;
  task?: Task;
}

/** Workers for this computer: leave a core for the server, the browser and the face detector. */
export function defaultWorkers(): number {
  return Math.max(1, Math.min(6, os.availableParallelism() - 2));
}

/**
 * Runs decoding and rendering on worker threads. A camera preview takes about a second to decode in JavaScript, so spreading
 * the work over cores is what makes a 2,000-photo dump finish in minutes. A worker that dies on a damaged file fails that
 * one photo and is replaced.
 */
export class WorkerPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private nextId = 1;
  private closed = false;

  constructor(
    readonly size = defaultWorkers(),
    private readonly workerFile = WORKER_FILE,
  ) {}

  analyze(asset: AssetRef, thumbFile: string): Promise<Analyzed> {
    return this.submit({ op: "analyze", asset, thumbFile }) as Promise<Analyzed>;
  }

  render(asset: AssetRef, recipe: EditRecipe, outFile: string, thumbFile: string, faceBoxes?: Box[]): Promise<Finished> {
    return this.submit({ op: "render", asset, recipe, outFile, thumbFile, ...(faceBoxes && { faceBoxes }) }) as Promise<Finished>;
  }

  finish(jpegFile: string, thumbFile: string, faceBoxes?: Box[]): Promise<Finished> {
    return this.submit({ op: "finish", jpegFile, thumbFile, ...(faceBoxes && { faceBoxes }) }) as Promise<Finished>;
  }

  crop(jpegFile: string, outFile: string, box: Box, size = 256): Promise<void> {
    return this.submit({ op: "crop", jpegFile, outFile, box, size }) as Promise<void>;
  }

  reference(asset: AssetRef): Promise<{ stats: ImageStats; xmp?: string }> {
    return this.submit({ op: "reference", asset }) as Promise<{ stats: ImageStats; xmp?: string }>;
  }

  private submit(request: Request): Promise<unknown> {
    if (this.closed) return Promise.reject(new VivahError("CANCELLED", "The worker pool has been closed"));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, request, resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    while (this.queue.length > 0) {
      let slot = this.slots.find((s) => s.task === undefined);
      if (!slot && this.slots.length < this.size) slot = this.start();
      if (!slot) return;
      const task = this.queue.shift()!;
      slot.task = task;
      slot.worker.postMessage({ ...task.request, id: task.id });
    }
  }

  private start(): Slot {
    const worker = new Worker(this.workerFile, { resourceLimits: DEFAULT_LIMITS });
    const slot: Slot = { worker };
    this.slots.push(slot);
    worker.on("message", (reply: WorkerReply) => {
      const task = slot.task;
      if (!task || task.id !== reply.id) return;
      slot.task = undefined;
      if (reply.ok) task.resolve(reply.result);
      else task.reject(new VivahError(reply.code as ErrorCode, reply.message));
      this.pump();
    });
    const died = (why: string) => {
      const index = this.slots.indexOf(slot);
      if (index === -1) return;
      this.slots.splice(index, 1);
      const task = slot.task;
      slot.task = undefined;
      const file = task && "asset" in task.request ? path.basename(task.request.asset.path) : "a file";
      task?.reject(new VivahError("ASSET_UNREADABLE", `The image worker stopped while handling ${file} (${why}); the file may be damaged`));
      if (!this.closed) this.pump();
    };
    worker.on("error", (err) => died(err.message));
    worker.on("exit", (code) => died(`exit code ${code}`));
    return slot;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const task of this.queue.splice(0)) task.reject(new VivahError("CANCELLED", "The worker pool has been closed"));
    await Promise.all(
      this.slots.splice(0).map(async (slot) => {
        slot.task?.reject(new VivahError("CANCELLED", "The worker pool has been closed"));
        slot.task = undefined;
        await slot.worker.terminate();
      }),
    );
  }
}

/** The face detector on its own thread. One picture at a time; the model is loaded on the first call. */
export class FaceWorker {
  private worker: Worker | undefined;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  backend: string | undefined;

  constructor(private readonly workerFile = FACES_FILE) {}

  /** Loads the models. Rejects with an installation hint when the optional face library is missing. */
  async start(): Promise<{ backend: string }> {
    const result = (await this.call({ op: "start" })) as { backend: string };
    this.backend = result.backend;
    return result;
  }

  detect(image: Rgba): Promise<DetectedFace[]> {
    const next = this.chain.then(() => this.call({ op: "detect", width: image.width, height: image.height, data: image.data }, [image.data.buffer as ArrayBuffer]));
    this.chain = next.catch(() => undefined);
    return next as Promise<DetectedFace[]>;
  }

  private call(request: WithoutId<FacesRequest>, transfer: ArrayBuffer[] = []): Promise<unknown> {
    const worker = this.ensure();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...request, id }, transfer);
    });
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.workerFile, { resourceLimits: { maxOldGenerationSizeMb: 3072 } });
    worker.on("message", (reply: FacesReply) => {
      const p = this.pending.get(reply.id);
      if (!p) return;
      this.pending.delete(reply.id);
      if (reply.ok) p.resolve(reply.result);
      else p.reject(new VivahError("FACES_UNAVAILABLE", reply.message));
    });
    const died = (why: string) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const p of this.pending.values()) p.reject(new VivahError("FACES_UNAVAILABLE", `The face detector stopped (${why})`));
      this.pending.clear();
    };
    worker.on("error", (err) => died(err.message));
    worker.on("exit", (code) => died(`exit code ${code}`));
    this.worker = worker;
    return worker;
  }

  async close(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    await worker?.terminate();
  }
}
