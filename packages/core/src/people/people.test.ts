import { describe, expect, it } from "vitest";
import { clusterMatches, type FaceObservation } from "./cluster.js";
import { defaultRole, frameLevel, selectForLevel } from "./vip.js";

const face = (faceId: string, photoId: string, extra: Partial<FaceObservation> = {}): FaceObservation => ({ faceId, photoId, box: [0.1, 0.1, 0.2, 0.3], confidence: 99, ...extra });

describe("clusterMatches", () => {
  it("joins faces through chains of matches, counts distinct photos, and skips tiny or doubtful faces", () => {
    const faces = [face("f1", "p1"), face("f2", "p2"), face("f3", "p3"), face("f4", "p4"), face("f5", "p5", { box: [0, 0, 0.01, 0.01] }), face("f6", "p6", { confidence: 50 }), face("f7", "p1")];
    const clusters = clusterMatches(faces, [
      { a: "f1", b: "f2", similarity: 96 },
      { a: "f2", b: "f3", similarity: 90 }, // f3 never matched f1 directly, but is the same person through f2
      { a: "f3", b: "f4", similarity: 70 }, // below the threshold
      { a: "f5", b: "f1", similarity: 99 }, // f5 is too small to count
      { a: "f9", b: "f1", similarity: 99 }, // unknown face
    ]);
    expect(clusters.map((c) => c.faceIds)).toEqual([["f1", "f2", "f3"], ["f4"], ["f7"]]);
    expect(clusters[0]!.photoIds).toEqual(["p1", "p2", "p3"]);
  });

  it("is symmetric in the match direction and honours a custom threshold", () => {
    const faces = [face("a", "p1"), face("b", "p2")];
    expect(clusterMatches(faces, [{ a: "b", b: "a", similarity: 88 }])).toHaveLength(1);
    expect(clusterMatches(faces, [{ a: "b", b: "a", similarity: 88 }], { threshold: 90 })).toHaveLength(2);
  });
});

describe("VIP rules", () => {
  it("names people by how often they appear, per event", () => {
    expect(defaultRole("wedding", 0)).toEqual({ label: "Bride", level: "L1" });
    expect(defaultRole("birthday", 0)).toEqual({ label: "Birthday person", level: "L1" });
    expect(defaultRole("wedding", 40)).toEqual({ label: "Person 41", level: "guest" });
  });

  it("ranks a frame by its most important person", () => {
    expect(frameLevel([])).toBe("guest");
    expect(frameLevel(["L3", "guest", "L2"])).toBe("L2");
    expect(frameLevel(["L1", "L3"])).toBe("L1");
  });

  it("keeps everything for L1 and only the strongest frames for guests", () => {
    expect(selectForLevel("L1", 0)).toBe(true);
    expect(selectForLevel("L2", 0.2)).toBe(false);
    expect(selectForLevel("L2", 0.3)).toBe(true);
    expect(selectForLevel("L3", 0.4)).toBe(false);
    expect(selectForLevel("L3", 0.6)).toBe(true);
    expect(selectForLevel("guest", 0.7)).toBe(false);
    expect(selectForLevel("guest", 0.8)).toBe(true);
  });
});
