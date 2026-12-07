import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, type ResourceLimits } from "node:worker_threads";
import { VivahError, type AssetRef, type EditRecipe, type ErrorCode, type ImageStats } from "@vivahlens/core";
import type { Analyzed, Finished, WorkerRequest } from "./worker.js";

type Box = [number, number, number, number];
/** `Omit` over each member of a union, not over their intersection. */
type WithoutId<T> = T extends { id: number } ? Omit<T, "id"> : never;
type Request = WithoutId<WorkerRequest>;

const WORKER_FILE = workerPath("worker.js");
const DEFAULT_LIMITS: ResourceLimits = { maxOldGenerationSizeMb: 2048 };

/** The compiled worker next to this module; when running from TypeScript source (tests), the one in `dist`. */
function workerPath(name: string): string {
  const beside = fileURLToPath(new URL(`./${name}`, import.meta.url));
  if (existsSync(beside)) return beside;
  return fileURLToPath(new URL(`../../dist/workers/${name}`, import.meta.url));
}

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

/** Workers for this computer: leave a core for the server and the browser. */
export function defaultWorkers(): number {
  return Math.max(1, Math.min(6, os.availableParallelism() - 1));
}

/**
 * Runs decoding and drawing on worker threads. A camera preview takes about a second to decode in JavaScript, so spreading
 * the work over cores is what makes a 2,000-photo dump read in minutes. A worker that dies on a damaged file fails that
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

  analyze(asset: AssetRef, thumbFile: string, smallFile: string): Promise<Analyzed> {
    return this.submit({ op: "analyze", asset, thumbFile, smallFile }) as Promise<Analyzed>;
  }

  finish(jpegFile: string, thumbFile: string, faceBoxes?: Box[]): Promise<Finished> {
    return this.submit({ op: "finish", jpegFile, thumbFile, ...(faceBoxes && { faceBoxes }) }) as Promise<Finished>;
  }

  preview(thumbFile: string, recipe: EditRecipe, outFile: string): Promise<void> {
    return this.submit({ op: "preview", thumbFile, recipe, outFile }) as Promise<void>;
  }

  crop(jpegFile: string, outFile: string, box: Box, size = 256): Promise<void> {
    return this.submit({ op: "crop", jpegFile, outFile, box, size }) as Promise<void>;
  }

  reference(asset: AssetRef, outFile: string): Promise<{ stats: ImageStats; xmp?: string; camera?: string; width: number; height: number }> {
    return this.submit({ op: "reference", asset, outFile }) as Promise<{ stats: ImageStats; xmp?: string; camera?: string; width: number; height: number }>;
  }

  deliver(req: Omit<Extract<WorkerRequest, { op: "deliver" }>, "id" | "op">): Promise<void> {
    return this.submit({ op: "deliver", ...req }) as Promise<void>;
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
    worker.on("message", (reply: { id: number; ok: boolean; result?: unknown; code?: string; message?: string }) => {
      const task = slot.task;
      if (!task || task.id !== reply.id) return;
      slot.task = undefined;
      if (reply.ok) task.resolve(reply.result);
      else task.reject(new VivahError(reply.code as ErrorCode, reply.message ?? "worker failed"));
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
