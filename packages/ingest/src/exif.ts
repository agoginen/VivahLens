export interface ExifInfo {
  make?: string;
  model?: string;
  lensModel?: string;
  iso?: number;
  fNumber?: number;
  /** Seconds, e.g. 0.004 for 1/250. */
  exposureTime?: number;
  focalLengthMm?: number;
  /** Local capture time as written by the camera ("YYYY-MM-DDTHH:MM:SS", no timezone). */
  capturedAt?: string;
  /** EXIF orientation (1–8) of the main image as stored in the file's own TIFF header. */
  orientation?: number;
  /** Whether the camera balanced colour by itself ("auto") or was set by hand ("manual": a preset or a Kelvin value). */
  whiteBalance?: "auto" | "manual";
  /** The body's serial number, which tells two cameras of the same model apart. */
  bodySerial?: string;
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

/** Bounds-checked TIFF reader; every read past the end yields undefined instead of throwing. */
class Tiff {
  private readonly little: boolean;
  constructor(private readonly b: Uint8Array, private readonly base: number, private readonly end: number) {
    this.little = b[base] === 0x49;
  }

  static open(b: Uint8Array, base: number, end = b.length): Tiff | undefined {
    if (base + 8 > end) return undefined;
    const order = b[base];
    if (!((order === 0x49 && b[base + 1] === 0x49) || (order === 0x4d && b[base + 1] === 0x4d))) return undefined;
    const t = new Tiff(b, base, end);
    // 42 is TIFF; Olympus (0x4F52, 0x5352) and Panasonic (0x55) RAW containers reuse the layout.
    const magic = t.u16(base + 2);
    return magic === 42 || magic === 0x4f52 || magic === 0x5352 || magic === 0x55 ? t : undefined;
  }

  u16(o: number): number | undefined {
    if (o < this.base || o + 2 > this.end) return undefined;
    return this.little ? this.b[o]! | (this.b[o + 1]! << 8) : (this.b[o]! << 8) | this.b[o + 1]!;
  }
  u32(o: number): number | undefined {
    const hi = this.u16(this.little ? o + 2 : o);
    const lo = this.u16(this.little ? o : o + 2);
    return hi === undefined || lo === undefined ? undefined : hi * 0x10000 + lo;
  }

  firstIfd(): number | undefined {
    const off = this.u32(this.base + 4);
    return off === undefined ? undefined : this.base + off;
  }

  /** Absolute position of an offset stored in the file, which is relative to the TIFF header. */
  abs(offset: number): number {
    return this.base + offset;
  }

  entries(ifd: number): Map<number, { type: number; count: number; valueAt: number }> {
    const out = new Map<number, { type: number; count: number; valueAt: number }>();
    const n = this.u16(ifd);
    if (n === undefined) return out;
    for (let i = 0; i < Math.min(n, 512); i++) {
      const e = ifd + 2 + i * 12;
      const tag = this.u16(e);
      const type = this.u16(e + 2);
      const count = this.u32(e + 4);
      if (tag === undefined || type === undefined || count === undefined) break;
      const size = (TYPE_SIZE[type] ?? 0) * count;
      const valueAt = size <= 4 ? e + 8 : this.base + (this.u32(e + 8) ?? Number.MAX_SAFE_INTEGER);
      out.set(tag, { type, count, valueAt });
    }
    return out;
  }

  number(entry: { type: number; count: number; valueAt: number } | undefined): number | undefined {
    if (!entry) return undefined;
    if (entry.type === 3) return this.u16(entry.valueAt);
    if (entry.type === 4) return this.u32(entry.valueAt);
    if (entry.type === 5) {
      const num = this.u32(entry.valueAt);
      const den = this.u32(entry.valueAt + 4);
      return num === undefined || !den ? undefined : num / den;
    }
    return undefined;
  }

  text(entry: { type: number; count: number; valueAt: number } | undefined): string | undefined {
    if (!entry || entry.type !== 2 || entry.valueAt + entry.count > this.end || entry.valueAt < this.base) return undefined;
    const bytes = this.b.subarray(entry.valueAt, entry.valueAt + entry.count);
    const nul = bytes.indexOf(0);
    const s = Buffer.from(nul >= 0 ? bytes.subarray(0, nul) : bytes).toString("latin1").trim();
    return s || undefined;
  }
}

type Entries = Map<number, { type: number; count: number; valueAt: number }>;

/** The camera fields of IFD0. */
function readIfd0(t: Tiff, e0: Entries, info: ExifInfo): void {
  info.make = t.text(e0.get(0x010f));
  info.model = t.text(e0.get(0x0110));
  const orientation = t.number(e0.get(0x0112));
  if (orientation !== undefined && orientation >= 1 && orientation <= 8) info.orientation = orientation;
}

/** The exposure and capture-time fields of the Exif IFD. */
function readExifIfd(t: Tiff, ex: Entries, info: ExifInfo): void {
  info.exposureTime = t.number(ex.get(0x829a));
  info.fNumber = t.number(ex.get(0x829d));
  info.iso = t.number(ex.get(0x8827));
  info.focalLengthMm = t.number(ex.get(0x920a));
  info.lensModel = t.text(ex.get(0xa434));
  info.bodySerial = t.text(ex.get(0xa431));
  const wb = t.number(ex.get(0xa403));
  if (wb === 0) info.whiteBalance = "auto";
  else if (wb === 1) info.whiteBalance = "manual";
  const taken = t.text(ex.get(0x9003));
  const m = taken && /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(taken);
  if (m) info.capturedAt = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
}

const defined = (info: ExifInfo): ExifInfo => Object.fromEntries(Object.entries(info).filter(([, v]) => v !== undefined)) as ExifInfo;

function fromTiff(t: Tiff): ExifInfo {
  const info: ExifInfo = {};
  const ifd0 = t.firstIfd();
  if (ifd0 === undefined) return info;
  const e0 = t.entries(ifd0);
  readIfd0(t, e0, info);
  const exifPtr = t.number(e0.get(0x8769));
  if (exifPtr !== undefined) readExifIfd(t, t.entries(t.abs(exifPtr)), info);
  return defined(info);
}

/**
 * Where a TIFF-based RAW (CR2, NEF, ARW, DNG, RW2, ORF) says its JPEG previews are: `JPEGInterchangeFormat`/`Length`
 * pairs and JPEG-compressed strips, in IFD0, its sub-IFDs and IFD1. Offsets are absolute in the file. Largest first.
 */
export function tiffJpegPointers(file: Uint8Array): { offset: number; length: number }[] {
  const t = Tiff.open(file, 0);
  if (!t) return [];
  const out: { offset: number; length: number }[] = [];
  const seen = new Set<number>();
  const visit = (ifd: number, depth: number): void => {
    if (depth > 8 || seen.has(ifd) || ifd < 8 || ifd >= file.length) return;
    seen.add(ifd);
    const e = t.entries(ifd);
    const jpegOffset = t.number(e.get(0x0201));
    const jpegLength = t.number(e.get(0x0202));
    if (jpegOffset !== undefined && jpegLength !== undefined && jpegLength > 0) out.push({ offset: t.abs(jpegOffset), length: jpegLength });
    const compression = t.number(e.get(0x0103));
    const strips = e.get(0x0111);
    const counts = e.get(0x0117);
    if ((compression === 6 || compression === 7) && strips?.count === 1 && counts?.count === 1) {
      const offset = t.number(strips);
      const length = t.number(counts);
      if (offset !== undefined && length !== undefined && length > 0) out.push({ offset: t.abs(offset), length });
    }
    const sub = e.get(0x014a);
    if (sub && (sub.type === 4 || sub.type === 13)) for (let i = 0; i < Math.min(sub.count, 8); i++) {
      const p = t.u32(sub.valueAt + i * 4);
      if (p !== undefined) visit(t.abs(p), depth + 1);
    }
    const next = t.u32(ifd + 2 + (t.u16(ifd) ?? 0) * 12);
    if (next) visit(t.abs(next), depth + 1);
  };
  const first = t.firstIfd();
  if (first !== undefined) visit(first, 0);
  return out.sort((a, b) => b.length - a.length);
}

const u32be = (b: Uint8Array, o: number): number => ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]!;
const ascii = (b: Uint8Array, o: number, n: number): string => String.fromCharCode(...b.subarray(o, o + n));

/** The boxes of an ISO base media file (the container Canon's CR3 uses) between `start` and `end`. */
function* boxes(b: Uint8Array, start: number, end: number): Generator<{ type: string; body: number; end: number }> {
  let i = start;
  while (i + 8 <= end) {
    let size = u32be(b, i);
    const type = ascii(b, i + 4, 4);
    let header = 8;
    if (size === 1) {
      if (i + 16 > end) return;
      size = u32be(b, i + 8) * 2 ** 32 + u32be(b, i + 12);
      header = 16;
    } else if (size === 0) size = end - i;
    if (size < header) return;
    yield { type, body: i + header, end: Math.min(end, i + size) };
    i += size;
  }
}

const CANON_UUID = [0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48];
/** The `uuid` box that holds a CR3's `PRVW` preview (a 1620 px JPEG). */
const CR3_PREVIEW_UUID = [0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16];
const isCr3 = (b: Uint8Array): boolean => b.length > 12 && ascii(b, 4, 4) === "ftyp" && ascii(b, 8, 4) === "crx ";

/** Where a CR3 keeps its JPEG pictures: the `PRVW` preview, and the full-size JPEG track (the first track's first chunk). */
export function cr3JpegPointers(head: Uint8Array): { offset: number; length: number }[] {
  if (!isCr3(head)) return [];
  const out: { offset: number; length: number }[] = [];
  for (const top of boxes(head, 0, head.length)) {
    if (top.type === "uuid" && CR3_PREVIEW_UUID.every((v, k) => head[top.body + k] === v)) {
      // After the uuid: 8 bytes, then the PRVW box: size, 'PRVW', 4 unknown, 2 unknown, width, height, 2 unknown, JPEG size, JPEG.
      for (const inner of boxes(head, top.body + 16 + 8, top.end)) {
        if (inner.type !== "PRVW" || inner.body + 16 > head.length) continue;
        const length = u32be(head, inner.body + 12);
        if (length > 0) out.push({ offset: inner.body + 16, length });
      }
    }
    if (top.type === "moov") {
      for (const trak of boxes(head, top.body, top.end)) {
        if (trak.type !== "trak") continue;
        const stbl = find(head, trak, ["mdia", "minf", "stbl"]);
        if (!stbl) continue;
        let offset: number | undefined;
        let length: number | undefined;
        for (const b of boxes(head, stbl.body, stbl.end)) {
          if (b.type === "stco" && b.body + 12 <= head.length) offset = u32be(head, b.body + 8);
          if (b.type === "co64" && b.body + 16 <= head.length) offset = u32be(head, b.body + 8) * 2 ** 32 + u32be(head, b.body + 12);
          if (b.type === "stsz" && b.body + 8 <= head.length) {
            const fixed = u32be(head, b.body + 4);
            length = fixed || (b.body + 16 <= head.length ? u32be(head, b.body + 12) : undefined);
          }
        }
        if (offset !== undefined && length) out.push({ offset, length });
        break; // the first track is the full-size JPEG
      }
    }
  }
  return out;
}

/** The box at the end of a path of nested box types, when every step exists. */
function find(b: Uint8Array, within: { body: number; end: number }, types: string[]): { body: number; end: number } | undefined {
  let current = within;
  for (const type of types) {
    let next: { body: number; end: number } | undefined;
    for (const box of boxes(b, current.body, current.end)) {
      if (box.type === type) {
        next = box;
        break;
      }
    }
    if (!next) return undefined;
    current = next;
  }
  return current;
}

/**
 * EXIF from a Canon CR3: inside `moov`, Canon's `uuid` box holds `CMT1` (a TIFF whose first IFD is IFD0) and `CMT2`
 * (a TIFF whose first IFD is the Exif IFD itself).
 */
function fromCr3(file: Uint8Array): ExifInfo {
  const info: ExifInfo = {};
  for (const top of boxes(file, 0, file.length)) {
    if (top.type !== "moov") continue;
    for (const box of boxes(file, top.body, top.end)) {
      if (box.type !== "uuid" || !CANON_UUID.every((v, k) => file[box.body + k] === v)) continue;
      for (const cmt of boxes(file, box.body + 16, box.end)) {
        if (cmt.type !== "CMT1" && cmt.type !== "CMT2") continue;
        const t = Tiff.open(file, cmt.body, cmt.end);
        const ifd = t?.firstIfd();
        if (!t || ifd === undefined) continue;
        if (cmt.type === "CMT1") readIfd0(t, t.entries(ifd), info);
        else readExifIfd(t, t.entries(ifd), info);
      }
    }
    break;
  }
  return defined(info);
}

/** EXIF from a JPEG's APP1 segment. */
function fromJpeg(jpeg: Uint8Array): ExifInfo {
  let i = 2;
  while (i + 4 < jpeg.length && jpeg[i] === 0xff) {
    const marker = jpeg[i + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const length = (jpeg[i + 2]! << 8) | jpeg[i + 3]!;
    const body = i + 4;
    if (marker === 0xe1 && length >= 14 && String.fromCharCode(...jpeg.subarray(body, body + 4)) === "Exif") {
      const t = Tiff.open(jpeg, body + 6, Math.min(jpeg.length, i + 2 + length));
      return t ? fromTiff(t) : {};
    }
    i += 2 + length;
  }
  return {};
}

/**
 * Camera, lens, exposure and capture time from a RAW (TIFF-based containers), a JPEG, or, as a fallback,
 * the JPEG preview embedded in the file. Never throws: unreadable metadata yields fewer fields.
 */
export function readExif(file: Uint8Array, embeddedPreview?: Uint8Array): ExifInfo {
  try {
    const isJpeg = file[0] === 0xff && file[1] === 0xd8;
    const direct = isJpeg
      ? fromJpeg(file)
      : isCr3(file)
        ? fromCr3(file)
        : (() => {
            const t = Tiff.open(file, 0);
            return t ? fromTiff(t) : {};
          })();
    if (direct.capturedAt || !embeddedPreview) return direct;
    return { ...fromJpeg(embeddedPreview), ...direct };
  } catch {
    return {};
  }
}
