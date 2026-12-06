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

/**
 * A copy of the JPEG carrying `xmp` as its XMP packet (replacing any it had). Lightroom reads develop settings from a
 * JPEG's own XMP, not from a sidecar file beside it, so this is how settings travel with a JPEG original.
 */
export function insertXmpPacket(jpeg: Uint8Array, xmp: string): Uint8Array {
  const body = xmp.includes("<?xpacket") ? xmp : `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n${xmp.trim()}\n<?xpacket end="w"?>`;
  const payload = Buffer.concat([Buffer.from(XMP_HEADER, "latin1"), Buffer.from(body, "utf8")]);
  if (payload.length + 2 > 0xffff) throw new Error("The XMP packet is too large for one JPEG segment");
  const segment = Buffer.alloc(4 + payload.length);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  segment.writeUInt16BE(payload.length + 2, 2);
  payload.copy(segment, 4);

  // Walk the header segments: drop an existing XMP segment, and insert ours after the EXIF segment (or right after SOI).
  const parts: Uint8Array[] = [jpeg.subarray(0, 2)];
  let i = 2;
  let insertAt = -1;
  while (i + 4 <= jpeg.length && jpeg[i] === 0xff) {
    const marker = jpeg[i + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const length = (jpeg[i + 2]! << 8) | jpeg[i + 3]!;
    const end = Math.min(jpeg.length, i + 2 + length);
    const isXmp = marker === 0xe1 && String.fromCharCode(...jpeg.subarray(i + 4, i + 4 + XMP_HEADER.length)) === XMP_HEADER;
    const isExif = marker === 0xe1 && String.fromCharCode(...jpeg.subarray(i + 4, i + 8)) === "Exif";
    if (!isXmp) parts.push(jpeg.subarray(i, end));
    if (isExif) insertAt = parts.length;
    i = end;
  }
  if (insertAt === -1) insertAt = 1;
  parts.splice(insertAt, 0, segment);
  parts.push(jpeg.subarray(i));
  return Buffer.concat(parts);
}
