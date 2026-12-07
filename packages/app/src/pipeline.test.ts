import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { exportKeys, exportStem, imagenEditOptions, placeOriginal, sameVolume } from "./pipeline.js";

const root = mkdtempSync(path.join(tmpdir(), "vivah-pipe-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("matching Lightroom exports back to photos", () => {
  it("reduces the names Lightroom gives exports to the original's stem", () => {
    expect(exportStem("IMG_6022.jpg.jpeg")).toBe("img_6022");
    expect(exportStem("IMG_6022-2.jpg")).toBe("img_6022");
    expect(exportStem("p11-IMG_6022.JPG")).toBe("p11-img_6022");
    expect(exportStem("DSC04147.jpeg")).toBe("dsc04147");
  });

  it("knows a RAW original by its stem as well as by the working name", () => {
    expect(exportKeys({ id: "p11", name: "IMG_6022.cr3" })).toEqual(["p11-img_6022", "img_6022"]);
    expect(exportKeys({ id: "p02", name: "CAM-B/b1-burst.jpg" })).toEqual(["p02-b1-burst", "b1-burst"]);
    expect(exportKeys({ id: "p11", name: "IMG_6022.cr3" })).toContain(exportStem("IMG_6022.jpg.jpeg"));
  });
});

describe("the Lightroom hand-off folder", () => {
  it("hard-links an original on the same volume and copies when linking is refused", async () => {
    const source = path.join(root, "IMG_0001.cr3");
    writeFileSync(source, "raw bytes");
    const linked = path.join(root, "for-lightroom", "p1-IMG_0001.cr3");
    const copied = path.join(root, "for-lightroom", "p2-IMG_0001.cr3");
    const { promises: fs } = await import("node:fs");
    await fs.mkdir(path.dirname(linked), { recursive: true });
    expect(await placeOriginal(source, linked)).toBe("linked");
    expect(statSync(source).nlink).toBeGreaterThanOrEqual(2);
    expect(readFileSync(linked, "utf8")).toBe("raw bytes");
    expect(await placeOriginal(source, copied, async () => { throw Object.assign(new Error("cross-device"), { code: "EXDEV" }); })).toBe("copied");
    expect(existsSync(copied)).toBe(true);
    expect(sameVolume(source, linked)).toBe(true);
  });
});

describe("Imagen's own retouching", () => {
  it("defaults smooth skin on for portrait and wedding profiles and honours the job's choices", () => {
    expect(imagenEditOptions({ imagen: { profileType: "WEDDING" } })).toEqual({ crop: false, straighten: true, smoothSkin: true, subjectMask: false });
    expect(imagenEditOptions({ imagen: { profileType: "LANDSCAPE" } }).smoothSkin).toBe(false);
    expect(imagenEditOptions({ imagen: { profileType: "WEDDING" }, options: { imagen: { smoothSkin: false, crop: true } } })).toEqual({ crop: true, straighten: true, smoothSkin: false, subjectMask: false });
  });
});
