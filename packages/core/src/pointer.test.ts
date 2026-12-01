import { describe, expect, it } from "vitest";
import { humanPointerPath, pointerPath, pointerTravelMs, travelProgress } from "./pointer.js";

const speeds = (from: { x: number; y: number }, to: { x: number; y: number }) => {
  const path = [{ ...from, atMs: 0 }, ...humanPointerPath(from, to)];
  return path.slice(1).map((p, i) => Math.hypot(p.x - path[i].x, p.y - path[i].y) / (p.atMs - path[i].atMs));
};

describe("pointer motion", () => {
  it("instant jumps straight to the target", () => {
    expect(pointerPath("instant", { x: 0, y: 0 }, { x: 500, y: 300 })).toEqual([{ x: 500, y: 300, atMs: 0 }]);
  });

  it("human travel ends exactly on the target, after a distance-dependent time", () => {
    const path = humanPointerPath({ x: 10, y: 10 }, { x: 810, y: 410 });
    const last = path[path.length - 1];
    expect(last).toMatchObject({ x: 810, y: 410 });
    expect(last.atMs).toBe(pointerTravelMs(Math.hypot(800, 400)));
    expect(pointerTravelMs(30)).toBeLessThan(pointerTravelMs(900));
    expect(pointerTravelMs(100_000)).toBe(1_100);
  });

  it("accelerates, cruises at a steady speed, then slows down to arrive", () => {
    const v = speeds({ x: 0, y: 0 }, { x: 1200, y: 0 });
    const n = v.length;
    const cruise = v.slice(Math.round(n * 0.4), Math.round(n * 0.6));
    expect(v[0]).toBeLessThan(cruise[0] * 0.2);
    expect(v[n - 1]).toBeLessThan(cruise[0] * 0.2);
    expect(Math.max(...cruise) / Math.min(...cruise)).toBeLessThan(1.15);
    for (let i = 1; i < Math.round(n * 0.3); i++) expect(v[i]).toBeGreaterThanOrEqual(v[i - 1] - 1e-9);
  });

  it("covers the distance monotonically from 0 to 1", () => {
    let prev = 0;
    for (let i = 0; i <= 100; i++) {
      const s = travelProgress(i / 100);
      expect(s).toBeGreaterThanOrEqual(prev - 1e-12);
      prev = s;
    }
    expect(travelProgress(0)).toBe(0);
    expect(travelProgress(1)).toBeCloseTo(1, 12);
  });

  it("bows off the straight line, the same way on every run", () => {
    const a = humanPointerPath({ x: 0, y: 0 }, { x: 600, y: 0 });
    expect(Math.max(...a.map((p) => Math.abs(p.y)))).toBeGreaterThan(5);
    expect(humanPointerPath({ x: 0, y: 0 }, { x: 600, y: 0 })).toEqual(a);
  });
});
