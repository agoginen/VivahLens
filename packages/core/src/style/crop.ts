/**
 * Crops proposed by the model are rough rectangles; Lightroom wants an exact ratio and the photographer wants every
 * face inside. This fits one to the other: the ratio the photographer usually crops to, the frame's orientation, and
 * the faces as hard limits. When the faces cannot fit a crop of that ratio, there is no crop.
 */
export interface CropRect {
  /** Fractions of the frame, from its top-left corner. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CropFit {
  /** The model's rectangle. */
  wanted: CropRect;
  /** Short side over long side of the ratio to crop to (4:5 → 0.8); the crop takes the frame's orientation. */
  ratio: number;
  /** The frame's pixel size (as oriented). */
  frame: { width: number; height: number };
  /** Face boxes (fractions) that must stay inside, with a little room around them. */
  faces?: readonly CropRect[];
}

const FACE_MARGIN = 0.5;
/** A crop that leaves less than this of the frame is not what a portrait photographer does by hand. */
const MIN_SHARE = 0.3;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const round = (v: number): number => Math.round(v * 1e4) / 1e4;

/** The common ratios photographers crop to, short over long; a learned ratio snaps to the nearest within 2 %. */
export const COMMON_RATIOS: Record<string, number> = { "1:1": 1, "4:5": 0.8, "3:4": 0.75, "5:7": 5 / 7, "2:3": 2 / 3, "9:16": 9 / 16 };

export function nameRatio(ratio: number): string {
  const [name] = Object.entries(COMMON_RATIOS).sort((a, b) => Math.abs(a[1] - ratio) - Math.abs(b[1] - ratio))[0]!;
  return Math.abs(COMMON_RATIOS[name]! - ratio) <= 0.02 ? name : `${Math.round(ratio * 100)}:100`;
}

/**
 * Fits the wanted rectangle to the ratio (in the frame's orientation), keeps it inside the frame and grows it to hold
 * every face. Returns undefined when no such crop exists or when the crop would be too small to be a real crop.
 */
export function fitCrop(fit: CropFit): CropRect | undefined {
  const { width: W, height: H } = fit.frame;
  if (!(W > 0 && H > 0) || !(fit.ratio > 0 && fit.ratio <= 1)) return undefined;
  const landscape = W >= H;
  // The crop's width/height in fractions that gives the pixel ratio wanted, in the frame's orientation.
  const widthForHeight = (ch: number) => (landscape ? (ch * H) / (W * fit.ratio) : (ch * H * fit.ratio) / W);
  const heightForWidth = (cw: number) => (landscape ? (cw * W * fit.ratio) / H : (cw * W) / (H * fit.ratio));

  const w0 = clamp(fit.wanted.width, 0.05, 1);
  const h0 = clamp(fit.wanted.height, 0.05, 1);
  const cx = clamp(fit.wanted.x + w0 / 2, 0, 1);
  const cy = clamp(fit.wanted.y + h0 / 2, 0, 1);
  // Keep the wanted area, change the shape: the side that is too long gives way.
  let w = w0;
  let h = heightForWidth(w);
  if (h > h0) {
    h = h0;
    w = widthForHeight(h);
  }
  // Every face, with room, must be inside: grow around the faces' union when it is not.
  const faces = (fit.faces ?? []).map((f) => ({ x: f.x - f.width * FACE_MARGIN, y: f.y - f.height * FACE_MARGIN, width: f.width * (1 + 2 * FACE_MARGIN), height: f.height * (1 + 2 * FACE_MARGIN) }));
  let left = cx - w / 2;
  let top = cy - h / 2;
  if (faces.length) {
    const fx0 = clamp(Math.min(...faces.map((f) => f.x)), 0, 1);
    const fy0 = clamp(Math.min(...faces.map((f) => f.y)), 0, 1);
    const fx1 = clamp(Math.max(...faces.map((f) => f.x + f.width)), 0, 1);
    const fy1 = clamp(Math.max(...faces.map((f) => f.y + f.height)), 0, 1);
    const needW = Math.max(w, fx1 - fx0);
    const needH = Math.max(h, fy1 - fy0);
    w = Math.max(needW, widthForHeight(needH));
    h = heightForWidth(w);
    if (h > 1 || w > 1) {
      // The faces span more than a crop of this ratio can hold at full size.
      w = Math.min(1, w);
      h = heightForWidth(w);
      if (h > 1) {
        h = 1;
        w = widthForHeight(h);
      }
      if (fx1 - fx0 > w + 1e-6 || fy1 - fy0 > h + 1e-6) return undefined;
    }
    // Slide toward the wanted centre, but never past a face.
    left = clamp(cx - w / 2, fx1 - w, fx0);
    top = clamp(cy - h / 2, fy1 - h, fy0);
  }
  if (w > 1 || h > 1) return undefined;
  left = clamp(left, 0, 1 - w);
  top = clamp(top, 0, 1 - h);
  if (w * h < MIN_SHARE) return undefined;
  if (w > 0.995 && h > 0.995) return undefined;
  return { x: round(left), y: round(top), width: round(w), height: round(h) };
}
