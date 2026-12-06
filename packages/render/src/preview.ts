import jpeg from "jpeg-js";
import type { AssetRef, EditRecipe, Preview } from "@vivahlens/core";
import { insertExif, loadExifSegment, loadRgba, patchExif, type Rgba } from "@vivahlens/ingest";
import { renderRecipe, type RenderOptions } from "./render.js";

/** Encodes a picture as a JPEG, optionally carrying the source's EXIF block (upright, with the new pixel size). */
export function encodeJpeg(image: Rgba, quality: number, exif?: Uint8Array): Buffer {
  const encoded = jpeg.encode({ data: image.data, width: image.width, height: image.height }, quality).data;
  if (!exif) return Buffer.from(encoded);
  return Buffer.from(insertExif(encoded, patchExif(exif, { orientation: 1, width: image.width, height: image.height })));
}

/**
 * Draws a recipe onto a photo at full size (the JPEG, or a RAW file's embedded preview) and returns the finished JPEG with
 * the camera's EXIF carried over. The built-in way to finish a photo when Adobe is not connected.
 */
export async function renderToJpeg(asset: AssetRef, recipe: EditRecipe, opts: RenderOptions & { quality?: number } = {}): Promise<Buffer> {
  const source = await loadRgba(asset);
  const exif = await loadExifSegment(asset).catch(() => undefined);
  const { quality, ...render } = opts;
  return encodeJpeg(renderRecipe(source, recipe, render), quality ?? 92, exif);
}

export interface PreviewRendererOptions {
  /** Long edge of the pictures that are drawn; smaller is faster. */
  maxEdge?: number;
  quality?: number;
  /** How many decoded pictures to keep, so moving a slider does not decode the file again. */
  cacheSize?: number;
  /** Replaces how a picture is read (tests). */
  load?(asset: AssetRef): Promise<Rgba>;
}

/** Draws recipes onto pictures as JPEG previews, decoding each picture once while it stays in the cache. */
export function createPreviewRenderer(opts: PreviewRendererOptions = {}): (asset: AssetRef, recipe: EditRecipe) => Promise<Preview> {
  const maxEdge = opts.maxEdge ?? 1024;
  const limit = opts.cacheSize ?? 6;
  const load = opts.load ?? ((asset: AssetRef) => loadRgba(asset, { maxEdge }));
  const sources = new Map<string, Promise<Rgba>>();

  return async (asset, recipe) => {
    let source = sources.get(asset.id);
    if (source) {
      // Most recently used goes last, so the oldest is what the limit drops.
      sources.delete(asset.id);
    } else {
      source = load(asset);
      source.catch(() => sources.delete(asset.id));
    }
    sources.set(asset.id, source);
    while (sources.size > limit) sources.delete(sources.keys().next().value!);
    const picture = await source;
    return { mediaType: "image/jpeg", dataBase64: encodeJpeg(renderRecipe(picture, recipe), opts.quality ?? 82).toString("base64") };
  };
}
