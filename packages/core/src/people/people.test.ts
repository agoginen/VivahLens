import { describe, expect, it } from "vitest";
import { suggestClockOffsets, type ClockFrame } from "../culling/clocks.js";
import { clusterMatches, type FaceObservation } from "./cluster.js";
import { defaultRole, EVENT_PARTS, EVENT_ROLES, EVENT_TYPES, frameLevel, selectForLevel, suggestRoles } from "./vip.js";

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

  it("keeps everything for L1 and only the strongest frames for guests, by the shares given", () => {
    expect(selectForLevel("L1", 0)).toBe(true);
    expect(selectForLevel("L2", 0.2)).toBe(false);
    expect(selectForLevel("L2", 0.3)).toBe(true);
    expect(selectForLevel("L3", 0.4)).toBe(false);
    expect(selectForLevel("L3", 0.6)).toBe(true);
    expect(selectForLevel("guest", 0.7)).toBe(false);
    expect(selectForLevel("guest", 0.8)).toBe(true);
    // The photographer's own shares: keep every guest frame, only the top tenth of L3.
    expect(selectForLevel("guest", 0, { L2: 1, L3: 0.1, guest: 1 })).toBe(true);
    expect(selectForLevel("L3", 0.85, { L2: 1, L3: 0.1, guest: 1 })).toBe(false);
    expect(selectForLevel("L3", 0.95, { L2: 1, L3: 0.1, guest: 1 })).toBe(true);
  });

  it("suggests roles that respect age and gender: no child is a parent, the couple are the most photographed adults", () => {
    const wedding = suggestRoles("wedding", [
      { id: "a", count: 40, age: 28, gender: "female" },
      { id: "b", count: 35, age: 30, gender: "male" },
      { id: "c", count: 20, age: 6 },
      { id: "d", count: 18, age: 58, gender: "female" },
      { id: "e", count: 15, age: 61, gender: "male" },
      { id: "f", count: 12, age: 27 },
    ]);
    expect(wedding.get("a")).toEqual({ label: "Bride", level: "L1" });
    expect(wedding.get("b")).toEqual({ label: "Groom", level: "L1" });
    expect(wedding.get("c")).toEqual({ label: "Child", level: "L3" });
    expect(wedding.get("d")).toEqual({ label: "Mother", level: "L2" });
    expect(wedding.get("e")).toEqual({ label: "Father", level: "L2" });
    expect(wedding.get("f")).toEqual({ label: "Family or friend", level: "L2" });

    // Without genders the couple get neutral names; without ages nobody is called a parent.
    const unknown = suggestRoles("wedding", [{ id: "a", count: 40 }, { id: "b", count: 35 }, { id: "c", count: 20 }]);
    expect(unknown.get("a")).toEqual({ label: "Partner 1", level: "L1" });
    expect(unknown.get("c")).toEqual({ label: "Family or friend", level: "L2" });

    // A birthday: the star may be a toddler, and the toddler's siblings are not its parents.
    const birthday = suggestRoles("birthday", [
      { id: "star", count: 30, age: 4 },
      { id: "sib", count: 22, age: 3 },
      { id: "mum", count: 12, age: 33, gender: "female" },
    ]);
    expect(birthday.get("star")).toEqual({ label: "Birthday person", level: "L1" });
    expect(birthday.get("sib")).toEqual({ label: "Child", level: "L3" });
    expect(birthday.get("mum")).toEqual({ label: "Mother", level: "L2" });

    // Every event type has roles and parts; corporate events have a host and attendees, anniversaries a wife and husband.
    for (const { id } of EVENT_TYPES) {
      expect(EVENT_ROLES[id].length).toBeGreaterThan(0);
      expect(EVENT_PARTS[id]).toContain("Details");
    }
    const corporate = suggestRoles("corporate", [{ id: "a", count: 30 }, { id: "b", count: 10 }, { id: "c", count: 9 }, { id: "d", count: 8 }, { id: "e", count: 2 }]);
    expect([corporate.get("a"), corporate.get("b"), corporate.get("e")]).toEqual([{ label: "Host", level: "L1" }, { label: "Key person", level: "L2" }, { label: "Attendee", level: "L3" }]);
    const anniversary = suggestRoles("anniversary", [{ id: "w", count: 20, age: 62, gender: "female" }, { id: "h", count: 18, age: 65, gender: "male" }, { id: "s", count: 9, age: 35, gender: "male" }, { id: "g", count: 5, age: 6 }]);
    expect([anniversary.get("w")!.label, anniversary.get("h")!.label, anniversary.get("s")!.label, anniversary.get("g")!.label]).toEqual(["Wife", "Husband", "Son or daughter", "Grandchild"]);
  });
});

describe("camera clocks", () => {
  it("finds the offset that lines up the same people's appearances on two bodies, and says how many agreed", () => {
    const skew = 58 * 60_000;
    const frames: ClockFrame[] = [];
    // The main body shoots the couple and a parent through the day; the second body shoots the same moments 58 minutes "late".
    for (let i = 0; i < 12; i++) {
      const t = Date.UTC(2026, 1, 14, 10, 0) + i * 7 * 60_000;
      frames.push({ camera: "A", time: t, persons: i % 3 === 0 ? ["bride", "mother"] : ["bride", "groom"] });
      if (i % 2 === 0) frames.push({ camera: "B", time: t + 20_000 - skew, persons: i % 3 === 0 ? ["mother", "bride"] : ["bride", "groom"] });
    }
    frames.push({ camera: "A", time: Date.UTC(2026, 1, 14, 12, 0), persons: [] });
    const [b] = suggestClockOffsets(frames);
    expect(b!.camera).toBe("B");
    expect(Math.abs(b!.offsetMs - (skew - 20_000))).toBeLessThanOrEqual(60_000);
    expect(b!.persons).toBeGreaterThanOrEqual(2);
    expect(b!.agreement).toBe(1);
  });

  it("suggests nothing without enough shared people", () => {
    const frames: ClockFrame[] = [
      { camera: "A", time: 1000, persons: ["x"] },
      { camera: "A", time: 2000, persons: ["x"] },
      { camera: "B", time: 1500, persons: ["x"] },
    ];
    expect(suggestClockOffsets(frames)).toEqual([]);
    expect(suggestClockOffsets(frames.filter((f) => f.camera === "A"))).toEqual([]);
  });
});
