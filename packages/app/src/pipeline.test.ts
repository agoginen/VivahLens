import { describe, expect, it } from "vitest";
import { exportKeys, exportStem } from "./pipeline.js";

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
