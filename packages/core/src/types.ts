/** One photo file in a job. `id` is stable for the life of the job and safe to use in URLs and file names. */
export interface AssetRef {
  id: string;
  kind: "photo";
  path: string;
}

/** A JPEG small enough to show or analyse, as base64. */
export interface Preview {
  mediaType: string;
  dataBase64: string;
}

/** 8-bit RGBA pixels, row-major. */
export interface Rgba {
  width: number;
  height: number;
  data: Uint8Array;
}

/** 8-bit luminance, row-major, width * height bytes. */
export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}
