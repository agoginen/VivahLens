import { parentPort } from "node:worker_threads";
import { promises as fs } from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";
import { cullMetrics, imageStats, srgbToLab, VivahError, type AssetRef, type CullMetrics, type EditRecipe, type ImageStats, type Rgba } from "@vivahlens/core";
import { analyzePhoto, applyOrientation, downscale, loadExifSegment, loadRgba, readOrientation, type ExifInfo } from "@vivahlens/ingest";
import { encodeJpeg, renderRecipe } from "@vivahlens/render";

type Box = [number, number, number, number];

/** What a worker is asked to do. Everything that decodes or draws pixels runs here, off the server's thread. */
export type WorkerRequest =
  | { id: number; op: "analyze"; asset: AssetRef; thumbFile: string; thumbEdge?: number }
  | { id: number; op: "render"; asset: AssetRef; recipe: EditRecipe; outFile: string; thumbFile: string; faceBoxes?: Box[]; quality?: number; thumbEdge?: number }
  | { id: number; op: "finish"; jpegFile: string; thumbFile: string; faceBoxes?: Box[]; thumbEdge?: number }
  | { id: number; op: "crop"; jpegFile: string; outFile: string; box: Box; size: number }
  | { id: number; op: "reference"; asset: AssetRef };

/** One photo read: its thumbnail is on disk, and the pixels of the thumbnail come back for face detection. */
export interface Analyzed {
  width: number;
  height: number;
  stats: ImageStats;
  exif: ExifInfo;
  cull: CullMetrics;
  /** The thumbnail's pixels, RGBA, for the face detector (transferred, not copied). */
  thumb: { width: number; height: number; data: Uint8Array };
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

async function finished(image: Rgba, thumbFile: string, thumbEdge: number, faceBoxes?: Box[]): Promise<Finished> {
  const thumb = downscale(image, thumbEdge);
  await writeFile(thumbFile, encodeJpeg(thumb, 82));
  const faceL = faceBoxes?.length ? faceLightness(thumb, faceBoxes) : undefined;
  return { width: image.width, height: image.height, stats: imageStats(downscale(thumb, 512)), ...(faceL !== undefined && { faceL }) };
}

async function analyze(req: Extract<WorkerRequest, { op: "analyze" }>): Promise<{ result: Analyzed; transfer: ArrayBuffer[] }> {
  const a = await analyzePhoto(req.asset, { thumbEdge: req.thumbEdge ?? 1024 });
  const thumbBytes = Buffer.from(a.thumb.dataBase64, "base64");
  await writeFile(req.thumbFile, thumbBytes);
  const thumb = decodeJpeg(thumbBytes);
  const time = a.exif.capturedAt ? Date.parse(a.exif.capturedAt) : undefined;
  const result: Analyzed = {
    width: a.width,
    height: a.height,
    stats: a.stats,
    exif: a.exif,
    cull: cullMetrics(req.asset.id, a.gray, time !== undefined && Number.isFinite(time) ? time : undefined),
    thumb: { width: thumb.width, height: thumb.height, data: thumb.data },
  };
  return { result, transfer: [thumb.data.buffer as ArrayBuffer] };
}

async function render(req: Extract<WorkerRequest, { op: "render" }>): Promise<Finished> {
  const source = await loadRgba(req.asset);
  const exif = await loadExifSegment(req.asset).catch(() => undefined);
  const out = renderRecipe(source, req.recipe);
  await writeFile(req.outFile, encodeJpeg(out, req.quality ?? 92, exif));
  return finished(out, req.thumbFile, req.thumbEdge ?? 1024, req.faceBoxes);
}

async function finish(req: Extract<WorkerRequest, { op: "finish" }>): Promise<Finished> {
  return finished(decodeJpeg(await fs.readFile(req.jpegFile)), req.thumbFile, req.thumbEdge ?? 1024, req.faceBoxes);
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

/** A reference photo for style learning: its measurements and any Lightroom settings it carries. */
async function reference(req: Extract<WorkerRequest, { op: "reference" }>): Promise<{ stats: ImageStats; xmp?: string }> {
  const a = await analyzePhoto(req.asset, { thumbEdge: 512 });
  return { stats: a.stats, ...(a.xmp && { xmp: a.xmp }) };
}

async function handle(req: WorkerRequest): Promise<{ result: unknown; transfer?: ArrayBuffer[] }> {
  switch (req.op) {
    case "analyze":
      return analyze(req);
    case "render":
      return { result: await render(req) };
    case "finish":
      return { result: await finish(req) };
    case "crop":
      return { result: await crop(req) };
    case "reference":
      return { result: await reference(req) };
  }
}

parentPort?.on("message", async (request: WorkerRequest) => {
  try {
    const { result, transfer } = await handle(request);
    parentPort!.postMessage({ id: request.id, ok: true, result } satisfies WorkerReply, transfer ?? []);
  } catch (err) {
    const code = err instanceof VivahError ? err.code : "ASSET_UNREADABLE";
    parentPort!.postMessage({ id: request.id, ok: false, code, message: err instanceof Error ? err.message : String(err) } satisfies WorkerReply);
  }
});
