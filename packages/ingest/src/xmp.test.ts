import jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import { makeExifSegment } from "./exifFixture.js";
import { insertExif } from "./exifSegment.js";
import { findXmpPacket, insertXmpPacket } from "./xmp.js";

const plain = (): Uint8Array => Buffer.from(jpeg.encode({ data: Buffer.alloc(8 * 8 * 4, 128), width: 8, height: 8 }, 80).data);
const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:Exposure2012="+0.50"/></rdf:RDF></x:xmpmeta>`;

describe("XMP packets in JPEGs", () => {
  it("inserts a packet that reads back, after the EXIF block when there is one, and still decodes", () => {
    const withExif = insertExif(plain(), makeExifSegment({ orientation: 6 }));
    const out = insertXmpPacket(withExif, XMP);
    expect(findXmpPacket(out)).toContain('crs:Exposure2012="+0.50"');
    expect(findXmpPacket(out)).toContain("<?xpacket end=");
    // The APP1 segments come EXIF first, XMP second, as Adobe writes them.
    const app1 = [];
    for (let i = 2; i + 4 <= out.length && out[i] === 0xff && out[i + 1] !== 0xda; i += 2 + ((out[i + 2]! << 8) | out[i + 3]!)) {
      if (out[i + 1] === 0xe1) app1.push(String.fromCharCode(...out.subarray(i + 4, i + 8)));
    }
    expect(app1).toEqual(["Exif", "http"]);
    expect(jpeg.decode(out).width).toBe(8);
  });

  it("replaces an existing packet instead of adding a second one", () => {
    const once = insertXmpPacket(plain(), XMP);
    const twice = insertXmpPacket(once, XMP.replace("+0.50", "-1.00"));
    expect(findXmpPacket(twice)).toContain('crs:Exposure2012="-1.00"');
    expect(twice.length).toBe(once.length);
    expect(findXmpPacket(plain())).toBeUndefined();
  });
});
