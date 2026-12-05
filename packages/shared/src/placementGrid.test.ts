import { describe, expect, it } from "vitest";

import { placementGridLines, snapToPlacementGrid } from "./placementGrid";
import type { GridSetting } from "./gridMode";

// 120 BPM, 4/4: a beat every 0.5 s, a bar every 2 s.
const beats = Array.from({ length: 33 }, (_, i) => i * 0.5);
const bars = beats.filter((_, i) => i % 4 === 0);
const grid = { bars, beats: beats.filter((_, i) => i % 4 !== 0), barNumbers: bars.map((_, i) => i + 1) };
const medium: GridSetting = { mode: "adaptive", width: "medium", triplet: false };

describe("placement grid", () => {
  it("adaptive: only bars when beats would be too close", () => {
    const { lines } = placementGridLines(grid, 10, medium); // a beat = 5 px
    expect(lines.every((line) => line.level === 0)).toBe(true);
  });

  it("adaptive gets finer as the zoom goes in", () => {
    const coarse = placementGridLines(grid, 40, medium); // a beat = 20 px
    const fine = placementGridLines(grid, 400, medium); // a beat = 200 px
    expect(coarse.lines.some((line) => line.level === 2)).toBe(false);
    expect(coarse.lines.some((line) => line.level === 1)).toBe(true);
    expect(fine.lines.filter((line) => line.level === 2 && line.seconds < 0.5).length).toBe(7);
  });

  it("the adaptive widths change the density", () => {
    const widest = placementGridLines(grid, 400, { mode: "adaptive", width: "widest", triplet: false });
    const narrowest = placementGridLines(grid, 400, { mode: "adaptive", width: "narrowest", triplet: false });
    expect(narrowest.lines.length).toBeGreaterThan(widest.lines.length);
  });

  it("a fixed value snaps there whatever the zoom", () => {
    const eighth = placementGridLines(grid, 400, { mode: "fixed", value: "1/8", triplet: false });
    expect(snapToPlacementGrid(0.3, eighth.snap)).toBeCloseTo(0.25);
    const twoBars = placementGridLines(grid, 400, { mode: "fixed", value: "2bars", triplet: false });
    expect(twoBars.lines.map((line) => line.seconds)).toEqual([0, 4, 8, 12, 16]);
  });

  it("triplets split the beat in three", () => {
    const triplets = placementGridLines(grid, 400, { mode: "fixed", value: "1/8", triplet: true });
    const inFirstBeat = triplets.lines.filter((line) => line.seconds < 0.5 - 1e-9);
    // 1/8 triplet = a third of a beat = 1/6 s at 120 BPM.
    expect(inFirstBeat.map((line) => line.seconds)).toEqual([0, expect.closeTo(1 / 6, 5), expect.closeTo(1 / 3, 5)]);
  });

  it("Off keeps the last grid's lines and places freely", () => {
    const off = placementGridLines(grid, 400, { mode: "off", triplet: false }, {
      drawnSetting: { mode: "fixed", value: "1/4", triplet: false },
    });
    expect(off.lines.length).toBe(33);
    expect(snapToPlacementGrid(0.3123, off.snap)).toBe(0.3123);
  });
});
