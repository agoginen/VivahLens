import { promises as fs } from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";
import { imageStats, VivahError, type AssetRef, type GrayImage, type ImageStats, type Preview } from "@vivahlens/core";
import { extractEmbeddedJpeg } from "./embeddedJpeg.js";
import { readExif, type ExifInfo } from "./exif.js";
import { findExifSegment } from "./exifSegment.js";
import { applyOrientation, readOrientation, type Rgba } from "./orientation.js";
import { findXmpPacket } from "./xmp.js";

export const RAW_EXTENSIONS = [".cr2", ".cr3", ".nef", ".arw", ".raf", ".orf", ".dng", ".rw2"] as const;
export const IMAGE_EXTENSIONS = [...RAW_EXTENSIONS, ".jpg", ".jpeg"] as const;

export const isImageFile = (name: string): boolean => (IMAGE_EXTENSIONS as readonly string[]).includes(path.extname(name).toLowerCase());

const hidden = (name: string): boolean => name.startsWith(".") || name.startsWith("$") || name === "System Volume Information";

/**
 * Photo assets in a folder, sorted by path for a stable job order. With `recursive`, sub-folders are walked too (a card
 * dump often has one folder per camera or per card), skipping hidden and system folders. Ids are the path relative to
 * `dir`, which stays unique across sub-folders.
 */
export async function scanFolder(dir: string, opts: { recursive?: boolean; maxFiles?: number } = {}): Promise<AssetRef[]> {
  const out: AssetRef[] = [];
  const limit = opts.maxFiles ?? 50_000;
  const walk = async (folder: string): Promise<void> => {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    for (const e of entries) {
      if (out.length >= limit) return;
      const full = path.join(folder, e.name);
      if (e.isFile() && isImageFile(e.name)) out.push({ id: path.relative(dir, full).split(path.sep).join("/"), kind: "photo", path: full });
      else if (opts.recursive && e.isDirectory() && !hidden(e.name)) await walk(full);
    }
  };
  await walk(dir);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Decodes the preview upright. Orientation comes from the preview's own EXIF when it has one; a RAW container that keeps
 * it only in its own metadata (CR3, TIFF-based RAWs) supplies it through `containerOrientation`.
 */
function decodeEmbedded(embedded: Uint8Array, name: string, containerOrientation?: number): Rgba {
  try {
    const img = jpeg.decode(embedded, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    const own = readOrientation(embedded);
    return applyOrientation({ width: img.width, height: img.height, data: img.data }, own !== 1 ? own : (containerOrientation ?? 1));
  } catch (err) {
    throw new VivahError("ASSET_UNREADABLE", `Cannot decode preview of ${name}: ${(err as Error).message}`);
  }
}

async function readAsset(file: string): Promise<{ bytes: Uint8Array; embedded: Uint8Array; exif: ExifInfo }> {
  const bytes = await fs.readFile(file);
  const embedded = extractEmbeddedJpeg(bytes);
  if (!embedded) throw new VivahError("ASSET_UNREADABLE", `No embedded JPEG preview found in ${path.basename(file)}`);
  return { bytes, embedded, exif: readExif(bytes, embedded) };
}

async function decodePreview(file: string): Promise<Rgba> {
  const { embedded, exif } = await readAsset(file);
  return decodeEmbedded(embedded, path.basename(file), exif.orientation);
}

/** Box-filter downscale so the long edge is at most `maxEdge`; never upscales. */
export function downscale(img: Rgba, maxEdge: number): Rgba {
  const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
  if (scale === 1) return img;
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * img.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * img.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / w));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * img.width + xx) * 4;
          r += img.data[i]!;
          g += img.data[i + 1]!;
          b += img.data[i + 2]!;
          n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * The picture to edit and show: a JPEG itself, or a RAW file's embedded preview (the part a camera makes, not a develop of
 * the raw data), turned upright, shrunk to `maxEdge` when given.
 */
export async function loadRgba(asset: AssetRef, opts: { maxEdge?: number } = {}): Promise<Rgba> {
  const full = await decodePreview(asset.path);
  return opts.maxEdge ? downscale(full, opts.maxEdge) : full;
}

/** The EXIF block (camera, lens, capture time) of an asset's picture, for carrying into a finished JPEG; undefined when there is none. */
export async function loadExifSegment(asset: AssetRef): Promise<Uint8Array | undefined> {
  const { embedded } = await readAsset(asset.path);
  return findExifSegment(embedded);
}

/** JPEG preview (default 2048px long edge) for the LLM. Originals never leave the machine. */
export async function loadPreview(asset: AssetRef, opts: { maxEdge?: number; quality?: number } = {}): Promise<Preview> {
  const small = downscale(await decodePreview(asset.path), opts.maxEdge ?? 2048);
  const encoded = jpeg.encode({ data: small.data, width: small.width, height: small.height }, opts.quality ?? 85);
  return { mediaType: "image/jpeg", dataBase64: Buffer.from(encoded.data).toString("base64") };
}

/** Small grayscale decode (default 512px) used for culling; thresholds are calibrated at this size. */
export async function loadGray(asset: AssetRef, opts: { maxEdge?: number } = {}): Promise<GrayImage> {
  const small = downscale(await decodePreview(asset.path), opts.maxEdge ?? 512);
  const gray = new Uint8Array(small.width * small.height);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = Math.round(0.299 * small.data[i * 4]! + 0.587 * small.data[i * 4 + 1]! + 0.114 * small.data[i * 4 + 2]!);
  }
  return { width: small.width, height: small.height, data: gray };
}

export interface SceneStats {
  /** Mean luminance, 0–255. */
  meanLuma: number;
  /** Rough colour temperature from the red/blue balance; good enough to group scenes, not to set white balance. */
  tempK: number;
}

export interface Analysis {
  gray: GrayImage;
  scene: SceneStats;
  exif: ExifInfo;
}

/** Luminance of an RGBA picture as 8-bit grey. */
export function toGray(img: Rgba): GrayImage {
  const gray = new Uint8Array(img.width * img.height);
  for (let i = 0; i < gray.length; i++) gray[i] = Math.round(0.299 * img.data[i * 4]! + 0.587 * img.data[i * 4 + 1]! + 0.114 * img.data[i * 4 + 2]!);
  return { width: img.width, height: img.height, data: gray };
}

/** Everything the pipeline learns from one decode of a photo. */
export interface PhotoAnalysis {
  /** Size of the picture that was decoded (the JPEG, or a RAW file's embedded preview), upright. */
  width: number;
  height: number;
  /** A JPEG at most `thumbEdge` on its long side, for the page and for face detection. */
  thumb: Preview;
  /** Small grey picture for sharpness and duplicate checks (thresholds are calibrated at 512 px). */
  gray: GrayImage;
  stats: ImageStats;
  exif: ExifInfo;
  /** Camera Raw develop settings carried in the file's XMP, when there are any (finished Lightroom exports). */
  xmp?: string;
}

/**
 * One decode that yields the thumbnail, the culling picture, the tone and colour measurements and the metadata. Decoding
 * is the slow part of a job, so everything that needs pixels is taken from the same decode.
 */
export async function analyzePhoto(asset: AssetRef, opts: { thumbEdge?: number; quality?: number } = {}): Promise<PhotoAnalysis> {
  const { embedded, exif } = await readAsset(asset.path);
  const full = decodeEmbedded(embedded, path.basename(asset.path), exif.orientation);
  const thumbEdge = opts.thumbEdge ?? 1024;
  const thumb = downscale(full, thumbEdge);
  const small = downscale(thumb, 512);
  const encoded = jpeg.encode({ data: thumb.data, width: thumb.width, height: thumb.height }, opts.quality ?? 82);
  const xmp = findXmpPacket(embedded);
  return {
    width: full.width,
    height: full.height,
    thumb: { mediaType: "image/jpeg", dataBase64: Buffer.from(encoded.data).toString("base64") },
    gray: toGray(small),
    stats: imageStats(small),
    exif,
    ...(xmp && { xmp }),
  };
}

/** One decode that yields everything the pipeline needs before any LLM call: culling image, scene signature, EXIF. */
export async function loadAnalysis(asset: AssetRef, opts: { maxEdge?: number } = {}): Promise<Analysis> {
  const { embedded, exif } = await readAsset(asset.path);
  const small = downscale(decodeEmbedded(embedded, path.basename(asset.path), exif.orientation), opts.maxEdge ?? 512);
  const gray = new Uint8Array(small.width * small.height);
  let r = 0;
  let b = 0;
  for (let i = 0; i < gray.length; i++) {
    const [pr, pg, pb] = [small.data[i * 4]!, small.data[i * 4 + 1]!, small.data[i * 4 + 2]!];
    gray[i] = Math.round(0.299 * pr + 0.587 * pg + 0.114 * pb);
    r += pr;
    b += pb;
  }
  const meanLuma = gray.reduce((s, v) => s + v, 0) / Math.max(1, gray.length);
  const ratio = Math.max(r, 1) / Math.max(b, 1);
  const tempK = Math.min(12000, Math.max(2000, 6500 * Math.pow(1 / ratio, 1.4)));
  return {
    gray: { width: small.width, height: small.height, data: gray },
    scene: { meanLuma, tempK },
    exif,
  };
}
