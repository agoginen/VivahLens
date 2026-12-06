const XMP_HEADER = "http://ns.adobe.com/xap/1.0/\0";

/**
 * The XMP packet a JPEG carries in its APP1 segment, as text, or undefined when it has none. Lightroom and Camera Raw
 * write their develop settings here when a photo is exported with metadata, which is how a finished reference photo can
 * tell us the exact sliders behind its look.
 */
export function findXmpPacket(jpeg: Uint8Array): string | undefined {
  let i = 2;
  while (i + 4 <= jpeg.length && jpeg[i] === 0xff) {
    const marker = jpeg[i + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const length = (jpeg[i + 2]! << 8) | jpeg[i + 3]!;
    if (marker === 0xe1 && length > XMP_HEADER.length + 2) {
      const start = i + 4;
      const header = String.fromCharCode(...jpeg.subarray(start, start + XMP_HEADER.length));
      if (header === XMP_HEADER) return new TextDecoder("utf-8").decode(jpeg.subarray(start + XMP_HEADER.length, Math.min(jpeg.length, i + 2 + length)));
    }
    i += 2 + length;
  }
  return undefined;
}
