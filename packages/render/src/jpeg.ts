import jpeg from "jpeg-js";
import type { Rgba } from "./color.js";

/** Encodes a picture as a JPEG. */
export function encodeJpeg(image: Rgba, quality: number): Buffer {
  return Buffer.from(jpeg.encode({ data: image.data, width: image.width, height: image.height }, quality).data);
}