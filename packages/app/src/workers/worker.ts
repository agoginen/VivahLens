import { parentPort } from "node:worker_threads";
import { promises as fs } from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";
import { cullMetrics, cameraKey, imageStats, srgbToLab, VivahError, type AssetRef, type CullMetrics, type EditRecipe, type ImageStats, type Rgba } from "@vivahlens/core";
import { finishFile, loadWatermark, type Watermark, type WatermarkPosition } from "@vivahlens/delivery";
import { analyzePhoto, applyOrientation, downscale, readOrientation, type ExifInfo } from "@vivahlens/ingest";
import { encodeJpeg, renderRecipe } from "@vivahlens/render";

type Box = [number, number, number, number];

/** What a worker is asked to do. Everything that decodes or draws pixels runs here, off the server's thread. */
export type WorkerRequest =
  | { id: number; op: "analyze"; asset: AssetRef; thumbFile: string; smallFile: string }
  | { id: number; op: "finish"; jpegFile: string; thumbFile: string; faceBoxes?: Box[] }
  | { id: number; op: "preview"; thumbFile: string; recipe: EditRecipe; outFile: string }
  | { id: number; op: "crop"; jpegFile: string; outFile: string; box: Box; size: number }
  | { id: number; op: "reference"; asset: AssetRef; outFile: string }
  | { id: number; op: "deliver"; source: string; dest: string; maxEdgePx: number; watermark?: { file: string; position?: WatermarkPosition; opacity?: number } };

/** One photo read: thumbnails on disk, measurements and metadata back. */
export interface Analyzed {
  width: number;
  height: number;
  stats: ImageStats;
  exif: ExifInfo;
  cull: CullMetrics;
}

/** A finished photo: how it looks, with its small copy written to `thumbFile`. */
export interface Finished {
  width: number;
  height: number;
  stats: ImageStats;
  /** Mean lightness (L*) inside the face boxes, when any were given. */
  faceL?: number;
}

export type WorkerReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; code: string; message: string };

const THUMB_EDGE = 1024;
const SMALL_EDGE = 512;

const decodeJpeg = (bytes: Uint8Array): Rgba => {
  const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 2048 });
  return applyOrientation({ width: img.width, height: img.height, data: img.data }, readOrientation(bytes));
};

/** Mean L* over the given boxes (fractions of the picture). */
function faceLightness(img: Rgba, boxes: readonly Box[]): number | undefined {
  let sum = 0;
  let n = 0;
  for (const [bx, by, bw, bh] of boxes) {
    const x0 = Math.max(0, Math.floor(bx * img.width));
    const y0 = Math.max(0, Math.floor(by * img.height));
    const x1 = Math.min(img.width, Math.ceil((bx + bw) * img.width));
    const y1 = Math.min(img.height, Math.ceil((by + bh) * img.height));
    const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 2000)));
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const i = (y * img.width + x) * 4;
        sum += srgbToLab(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!)[0];
        n++;
      }
    }
  }
  return n ? sum / n : undefined;
}

async function writeFile(file: string, bytes: Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
}

async function analyze(req: Extract<WorkerRequest, { op: "analyze" }>): Promise<Analyzed> {
  const a = await analyzePhoto(req.asset, { thumbEdge: THUMB_EDGE });
  const thumbBytes = Buffer.from(a.thumb.dataBase64, "base64");
  await writeFile(req.thumbFile, thumbBytes);
  const small = downscale(decodeJpeg(thumbBytes), SMALL_EDGE);
  await writeFile(req.smallFile, encodeJpeg(small, 80));
  const time = a.exif.capturedAt ? Date.parse(a.exif.capturedAt) : undefined;
  // The body, not just the model: two of the same model at one wedding are two cameras.
  const body = cameraKey(a.exif.make, a.exif.model, a.exif.bodySerial);
  return { width: a.width, height: a.height, stats: a.stats, exif: a.exif, cull: cullMetrics(req.asset.id, a.gray, time !== undefined && Number.isFinite(time) ? time : undefined, body) };
}

async function finish(req: Extract<WorkerRequest, { op: "finish" }>): Promise<Finished> {
  const image = decodeJpeg(await fs.readFile(req.jpegFile));
  const thumb = downscale(image, THUMB_EDGE);
  await writeFile(req.thumbFile, encodeJpeg(thumb, 82));
  const faceL = req.faceBoxes?.length ? faceLightness(thumb, req.faceBoxes) : undefined;
  return { width: image.width, height: image.height, stats: imageStats(downscale(thumb, SMALL_EDGE)), ...(faceL !== undefined && { faceL }) };
}

/** Draws the proposed settings onto the thumbnail: a preview of the look while Lightroom's own render is awaited. */
async function preview(req: Extract<WorkerRequest, { op: "preview" }>): Promise<void> {
  const thumb = decodeJpeg(await fs.readFile(req.thumbFile));
  await writeFile(req.outFile, encodeJpeg(renderRecipe(thumb, req.recipe), 82));
}

/** A square crop around a face box (fractions of the picture), padded, written as a small JPEG. */
async function crop(req: Extract<WorkerRequest, { op: "crop" }>): Promise<void> {
  const img = decodeJpeg(await fs.readFile(req.jpegFile));
  const [bx, by, bw, bh] = req.box;
  const cx = (bx + bw / 2) * img.width;
  const cy = (by + bh / 2) * img.height;
  const side = Math.min(Math.max(bw * img.width, bh * img.height) * 1.8, img.width, img.height);
  const x0 = Math.round(Math.max(0, Math.min(img.width - side, cx - side / 2)));
  const y0 = Math.round(Math.max(0, Math.min(img.height - side, cy - side / 2)));
  const w = Math.max(1, Math.round(Math.min(side, img.width - x0)));
  const h = Math.max(1, Math.round(Math.min(side, img.height - y0)));
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) data.set(img.data.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4), y * w * 4);
  await writeFile(req.outFile, encodeJpeg(downscale({ width: w, height: h, data }, req.size), 85));
}

/** A reference photo for style learning: a small copy on disk, its measurements, any Lightroom settings it carries, the camera that took it and its size. */
async function reference(req: Extract<WorkerRequest, { op: "reference" }>): Promise<{ stats: ImageStats; xmp?: string; camera?: string; width: number; height: number }> {
  const a = await analyzePhoto(req.asset, { thumbEdge: SMALL_EDGE });
  await writeFile(req.outFile, Buffer.from(a.thumb.dataBase64, "base64"));
  const camera = cameraKey(a.exif.make, a.exif.model);
  return { stats: a.stats, width: a.width, height: a.height, ...(a.xmp && { xmp: a.xmp }), ...(camera && { camera }) };
}

async function handle(req: WorkerRequest): Promise<unknown> {
  switch (req.op) {
    case "analyze":
      return analyze(req);
    case "finish":
      return finish(req);
    case "preview":
      return preview(req);
    case "crop":
      return crop(req);
    case "reference":
      return reference(req);
    case "deliver":
      return deliver(req);
  }
}

const watermarks = new Map<string, Promise<Watermark>>();

/** A web-size, optionally watermarked copy of a finished photo for the client gallery; location data never travels with it. */
async function deliver(req: Extract<WorkerRequest, { op: "deliver" }>): Promise<void> {
  await fs.mkdir(path.dirname(req.dest), { recursive: true });
  let watermark: Watermark | undefined;
  if (req.watermark) {
    const key = `${req.watermark.file}|${req.watermark.position ?? ""}|${req.watermark.opacity ?? ""}`;
    if (!watermarks.has(key)) watermarks.set(key, loadWatermark(req.watermark.file, { ...(req.watermark.position && { position: req.watermark.position }), ...(req.watermark.opacity !== undefined && { opacity: req.watermark.opacity }) }));
    watermark = await watermarks.get(key)!;
  }
  await finishFile(req.source, req.dest, { maxEdgePx: req.maxEdgePx, scrubGps: true, ...(watermark && { watermark }) });
}

parentPort?.on("message", async (request: WorkerRequest) => {
  try {
    parentPort!.postMessage({ id: request.id, ok: true, result: await handle(request) } satisfies WorkerReply);
  } catch (err) {
    const code = err instanceof VivahError ? err.code : "ASSET_UNREADABLE";
    parentPort!.postMessage({ id: request.id, ok: false, code, message: err instanceof Error ? err.message : String(err) } satisfies WorkerReply);
  }
});
