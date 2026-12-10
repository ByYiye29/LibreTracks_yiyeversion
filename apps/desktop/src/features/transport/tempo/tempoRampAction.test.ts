import { describe, expect, it, vi } from "vitest";

import type { SongView, TempoMarkerSummary } from "@libretracks/shared/models";

const setSongTempoMarkerRamp = vi.fn(async () => ({ projectRevision: 2 }) as never);
vi.mock("../desktopApi", () => ({ setSongTempoMarkerRamp }));

const { tempoRampAction } = await import("./tempoRampAction");

const marker = (id: string, startSeconds: number, bpm: number, ramp = false) =>
  ({ id, startSeconds, bpm, ramp }) as TempoMarkerSummary;

function deps(markers: TempoMarkerSummary[]) {
  return {
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
    song: { tempoMarkers: markers } as SongView,
    runAction: async (work: () => Promise<void>) => work(),
    applyPlaybackSnapshot: vi.fn(),
    setStatus: vi.fn(),
  };
}

describe("tempoRampAction", () => {
  it("offers a ramp to the next marker and turns it on", async () => {
    const first = marker("a", 10, 60);
    const d = deps([marker("b", 20, 120), first]);
    const action = tempoRampAction(first, d);
    expect(action.label).toContain('"from":"60","to":"120"');
    expect(action.disabled).toBe(false);
    expect(action.swatch).toBeUndefined();
    await action.onSelect();
    expect(setSongTempoMarkerRamp).toHaveBeenCalledWith("a", true);
    expect(d.applyPlaybackSnapshot).toHaveBeenCalled();
  });

  it("is ticked when on, and turns it off", async () => {
    const on = marker("a", 10, 60, true);
    const action = tempoRampAction(on, deps([on, marker("b", 20, 120)]));
    expect(action.swatch).toBeDefined();
    await action.onSelect();
    expect(setSongTempoMarkerRamp).toHaveBeenLastCalledWith("a", false);
  });

  it("has nothing to ramp to from the last marker", () => {
    const last = marker("b", 20, 120);
    const action = tempoRampAction(last, deps([marker("a", 10, 60), last]));
    expect(action.label).toBe("transport.menu.tempoRampNoNext");
    expect(action.disabled).toBe(true);
  });

  it("en un punto de velocidad, la rampa llega al siguiente punto de velocidad y estira el audio", async () => {
    const speed = (id: string, at: number, bpm: number) =>
      ({ id, startSeconds: at, bpm, sourceBpm: 100 }) as TempoMarkerSummary;
    const first = speed("a", 10, 100);
    const d = {
      ...deps([first, marker("click", 15, 100), speed("b", 20, 120)]),
      refreshSongView: vi.fn(async () => undefined),
      optimisticallyAppliedRevisionsRef: { current: new Set<number>() },
    };
    const action = tempoRampAction(first, d);
    // Salta la marca del clic de por medio: hasta el punto de 120.
    expect(action.label).toContain("transport.menu.speedRamp");
    expect(action.label).toContain('"from":"100","to":"120"');
    await action.onSelect();
    expect(setSongTempoMarkerRamp).toHaveBeenLastCalledWith("a", true);
    expect(d.refreshSongView).toHaveBeenCalledWith({ sync: true });
    expect(d.optimisticallyAppliedRevisionsRef.current.has(2)).toBe(true);

    const last = speed("b", 20, 120);
    const alone = tempoRampAction(last, deps([first, marker("click", 25, 120), last]));
    expect(alone.label).toBe("transport.menu.speedRampNoNext");
    expect(alone.disabled).toBe(true);
  });

  it("desde la regla, un punto de velocidad no hace rampa: eso es desde los puntos del carril", async () => {
    const point = { id: "a", startSeconds: 10, bpm: 100, sourceBpm: 100 } as TempoMarkerSummary;
    const next = { id: "b", startSeconds: 20, bpm: 120, sourceBpm: 100 } as TempoMarkerSummary;
    const fromRuler = tempoRampAction(point, deps([point, next]), "ruler");
    expect(fromRuler.label).toBe("transport.menu.speedRampFromLane");
    expect(fromRuler.disabled).toBe(true);
    // Un marcador del clic en la regla sigue con su rampa de siempre.
    const click = marker("c", 10, 60);
    const clickRamp = tempoRampAction(click, deps([click, marker("d", 20, 120)]), "ruler");
    expect(clickRamp.label).toContain("transport.menu.tempoRamp");
    expect(clickRamp.disabled).toBe(false);
  });
});
