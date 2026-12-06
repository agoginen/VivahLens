import { describe, expect, it } from "vitest";
import { eyesOpenFromMesh } from "./detector.js";

const mesh = (gap: number): [number, number, number][] => {
  const points: [number, number, number][] = Array.from({ length: 468 }, () => [0, 0, 0]);
  // Left eye 30 px wide, right eye 30 px wide, lids `gap` px apart.
  points[33] = [0, 0, 0];
  points[133] = [30, 0, 0];
  points[159] = [15, -gap / 2, 0];
  points[145] = [15, gap / 2, 0];
  points[263] = [100, 0, 0];
  points[362] = [70, 0, 0];
  points[386] = [85, -gap / 2, 0];
  points[374] = [85, gap / 2, 0];
  return points;
};

describe("eyesOpenFromMesh", () => {
  it("reads shut, half and open eyes from the lid gap", () => {
    expect(eyesOpenFromMesh(mesh(1))).toBe(0);
    expect(eyesOpenFromMesh(mesh(10))!).toBeGreaterThanOrEqual(1);
    const half = eyesOpenFromMesh(mesh(6))!;
    expect(half).toBeGreaterThan(0.3);
    expect(half).toBeLessThan(0.7);
  });

  it("gives nothing without a full mesh", () => {
    expect(eyesOpenFromMesh(undefined)).toBeUndefined();
    expect(eyesOpenFromMesh([[0, 0, 0]])).toBeUndefined();
  });
});
