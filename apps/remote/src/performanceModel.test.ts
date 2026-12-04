import { snapToLines, tapTempoBpm } from "./performanceScreen";
import { describe, expect, it } from "vitest";
import type { SectionMarkerSummary } from "@libretracks/shared/models";
import {
  decodeSongOverview,
  formatClock,
  isCueTrackName,
  sectionShortLabel,
  songOverviewColumns,
  songSections,
} from "./performanceModel";

const marker = (id: string, startSeconds: number, kind: SectionMarkerSummary["kind"], variant?: number) =>
  ({ id, name: id, startSeconds, kind, variant }) as unknown as SectionMarkerSummary;

describe("performanceModel", () => {
  it("decodes little-endian u16 levels", () => {
    const bytes = String.fromCharCode(0xff, 0xff, 0x00, 0x00);
    const overview = decodeSongOverview({ durationSeconds: 0.2, bucketSeconds: 0.1, levelsBase64: btoa(bytes) });
    expect(overview?.levels.length).toBe(2);
    expect(overview?.levels[0]).toBeCloseTo(1);
    expect(overview?.levels[1]).toBe(0);
    expect(decodeSongOverview(null)).toBeNull();
  });

  it("normalizes the song's columns to its own peak", () => {
    const overview = { bucketSeconds: 1, levels: new Float32Array([0.1, 0.2, 0.4, 0.2]) };
    const columns = songOverviewColumns(overview, { startSeconds: 0, endSeconds: 4 }, 4);
    expect(Array.from(columns)).toEqual([0.25, 0.5, 1, 0.5]);
  });

  it("builds sections with a lead-in block", () => {
    const sections = songSections({ startSeconds: 0, endSeconds: 60 }, [
      marker("c", 30, "chorus"),
      marker("v", 10, "verse", 1),
    ]);
    expect(sections.map((section) => [section.id, section.label, section.startSeconds, section.endSeconds])).toEqual([
      ["lead-in", "", 0, 10],
      ["v", "V1", 10, 30],
      ["c", "C", 30, 60],
    ]);
  });

  it("labels and helpers", () => {
    expect(sectionShortLabel({ kind: "pre_chorus", name: "x" } as never)).toBe("Pc");
    expect(isCueTrackName("Click")).toBe(true);
    expect(isCueTrackName("Bass")).toBe(false);
    expect(formatClock(125.7)).toBe("02:05");
  });
});


describe("tap tempo", () => {
  it("needs two taps and averages the gaps", () => {
    expect(tapTempoBpm([0])).toBeNull();
    expect(tapTempoBpm([0, 500])).toBe(120);
    expect(tapTempoBpm([0, 500, 1000, 1500])).toBe(120);
    expect(tapTempoBpm([0, 600, 1200])).toBe(100);
  });
});

describe("placing on the grid", () => {
  it("snaps to the nearest line, or the fallback without lines", () => {
    expect(snapToLines(2.4, [0, 2, 4], 0)).toBe(2);
    expect(snapToLines(3.1, [0, 2, 4], 0)).toBe(4);
    expect(snapToLines(3.1, [], 1)).toBe(1);
  });
});
