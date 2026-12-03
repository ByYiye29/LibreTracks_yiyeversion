import { describe, expect, it, vi } from "vitest";

const lanes = vi.hoisted(() => [] as Array<{ kind: string; top: number; height: number }>);

vi.mock("./drawTempoLane", () => ({
  drawTempoLane: (_c: unknown, _s: unknown, top: number, height: number) =>
    lanes.push({ kind: "tempo", top, height }),
}));
vi.mock("./drawPitchLane", () => ({
  drawPitchLane: (_c: unknown, _s: unknown, top: number, height: number) =>
    lanes.push({ kind: "pitch", top, height }),
}));

import { drawPinnedLanes } from "./drawTracks";
import { buildTrackRowLayout } from "../tracks/trackLayout";
import type { TrackSceneSnapshot } from "./TimelineRenderer";

function context() {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    translate: vi.fn(),
    fillRect: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
  } as unknown as CanvasRenderingContext2D;
}

function snapshot(): TrackSceneSnapshot {
  const visibleTracks = [
    { id: "__tempo__", isTempo: true },
    { id: "__pitch__", isPitch: true },
    { id: "drums" },
    { id: "bass" },
  ];
  return {
    width: 400,
    visibleTracks,
    trackLayout: buildTrackRowLayout(visibleTracks as never, 60),
    timelineGrid: null,
    cameraX: 0,
    zoomLevel: 100,
  } as unknown as TrackSceneSnapshot;
}

describe("drawPinnedLanes", () => {
  it("sin desplazar no repinta nada: los carriles ya están en su sitio", () => {
    lanes.length = 0;
    const ctx = context();
    drawPinnedLanes(ctx, snapshot(), 0);
    expect(lanes).toEqual([]);
    expect(ctx.fillRect).not.toHaveBeenCalled();
  });

  it("al desplazar, tempo y tono se pintan fijos bajo la regla y tapan las pistas", () => {
    lanes.length = 0;
    const ctx = context();
    drawPinnedLanes(ctx, snapshot(), 150);
    expect(lanes).toEqual([
      { kind: "tempo", top: 150, height: 60 },
      { kind: "pitch", top: 210, height: 60 },
    ]);
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 150, 400, 60);
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 210, 400, 60);
  });
});
