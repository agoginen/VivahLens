import { describe, expect, it } from "vitest";
import { clusterFaces, type FaceObservation } from "./cluster.js";
import { defaultRole, frameLevel, selectForLevel } from "./vip.js";

const face = (photoId: string, embedding: number[], extra: Partial<FaceObservation> = {}): FaceObservation => ({ photoId, embedding, box: [0.1, 0.1, 0.2, 0.3], score: 0.9, ...extra });

describe("clusterFaces", () => {
  it("groups similar faces into people, largest group first, and skips tiny or doubtful faces", () => {
    const a = [1, 0, 0, 0];
    const b = [0, 1, 0, 0];
    const clusters = clusterFaces([
      face("p1", a),
      face("p2", [0.95, 0.05, 0, 0]),
      face("p3", b),
      face("p4", [0.9, 0.1, 0.05, 0]),
      face("p5", [0, 0, 1, 0], { box: [0, 0, 0.01, 0.01] }), // too small
      face("p6", [0, 0, 0, 1], { score: 0.2 }), // not sure it is a face
    ]);
    expect(clusters.map((c) => c.members)).toEqual([[0, 1, 3], [2]]);
    expect(Math.hypot(...clusters[0]!.centroid)).toBeCloseTo(1, 5);
  });

  it("merges more with a lower threshold", () => {
    const faces = [face("p1", [1, 0]), face("p2", [0.6, 0.8])];
    expect(clusterFaces(faces, { threshold: 0.7 })).toHaveLength(2);
    expect(clusterFaces(faces, { threshold: 0.5 })).toHaveLength(1);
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
