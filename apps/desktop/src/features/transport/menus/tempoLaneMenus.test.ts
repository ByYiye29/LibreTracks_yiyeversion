import { describe, expect, it, vi } from "vitest";

import type { TempoEnvelopePoint } from "../tempo/tempoEnvelope";

const snapshot = { projectRevision: 5 } as never;
const api = vi.hoisted(() => ({
  setSongClickTempoAt: vi.fn(),
  setSongSpeedBpm: vi.fn(),
  insertSongSpeedPoint: vi.fn(),
  applySongChangesAt: vi.fn(),
}));
vi.mock("../desktopApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../desktopApi")>()),
  setSongClickTempoAt: api.setSongClickTempoAt,
  setSongSpeedBpm: api.setSongSpeedBpm,
  insertSongSpeedPoint: api.insertSongSpeedPoint,
  applySongChangesAt: api.applySongChangesAt,
}));

const { createTempoLaneMenus } = await import("./tempoLaneMenus");

function menus(song: unknown = null) {
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue(snapshot);
  const deps = {
    t: (key: string) => key,
    runAction: async (work: () => Promise<void>) => work(),
    optimisticallyAppliedRevisionsRef: { current: new Set<number>() },
    refreshSongView: vi.fn(),
    applyPlaybackSnapshot: vi.fn(),
    setStatus: vi.fn(),
    songRef: { current: song },
  };
  return createTempoLaneMenus(() => deps as never, () => undefined);
}

const point = (kind: TempoEnvelopePoint["kind"], marker: TempoEnvelopePoint["marker"]) =>
  ({
    key: marker?.id ?? "start:r",
    kind,
    seconds: 20,
    bpm: 120,
    trackBpm: 120 * (marker?.trackRatio ?? 1),
    greenVisible: true,
    ramp: false,
    regionId: "r",
    regionStartSeconds: 0,
    regionEndSeconds: 60,
    marker,
  }) as TempoEnvelopePoint;

describe("carril de tempo: verde = velocidad de las pistas, azul = solo clic", () => {
  it("mover un punto azul cambia solo el clic", async () => {
    await menus().tempoLaneSetBpm(point("describe", { id: "m", startSeconds: 20, bpm: 120 } as never), 130, "blue");
    expect(api.setSongClickTempoAt).toHaveBeenCalledWith(20, 130);
    expect(api.setSongSpeedBpm).not.toHaveBeenCalled();
    expect(api.insertSongSpeedPoint).not.toHaveBeenCalled();
  });

  it("mover un punto verde cambia la velocidad de las pistas", async () => {
    await menus().tempoLaneSetBpm(
      point("speed", { id: "v", startSeconds: 20, bpm: 120, sourceBpm: 120 } as never),
      130,
    );
    expect(api.setSongSpeedBpm).toHaveBeenCalledWith({ markerId: "v" }, 130);
    expect(api.setSongClickTempoAt).not.toHaveBeenCalled();
  });

  it("el azul de un punto verde también cambia solo el clic", async () => {
    await menus().tempoLaneSetBpm(
      point("speed", { id: "v", startSeconds: 20, bpm: 120, sourceBpm: 120 } as never),
      110,
      "blue",
    );
    expect(api.setSongClickTempoAt).toHaveBeenCalledWith(20, 110);
    expect(api.setSongSpeedBpm).not.toHaveBeenCalled();
  });

  it("mover el verde de un punto azul lo vuelve de velocidad y conserva la diferencia con el clic", async () => {
    // Clic a 120, pistas a 96 (se corrigió el clic): pistas a 108 → clic a 135.
    await menus().tempoLaneSetBpm(
      point("describe", { id: "m", startSeconds: 20, bpm: 120, trackRatio: 0.8 } as never),
      108,
    );
    expect(api.insertSongSpeedPoint).toHaveBeenCalledWith(20, 135);
    expect(api.setSongClickTempoAt).not.toHaveBeenCalled();
  });

  it("el arranque de la canción es verde", async () => {
    await menus().tempoLaneSetBpm(point("regionStart", null), 110);
    expect(api.setSongSpeedBpm).toHaveBeenCalledWith({ regionId: "r" }, 110);
  });
});

describe("tono solo en un fragmento", () => {
  it("cambia el tono en la sección y al acabarla vuelve el de antes", async () => {
    const song = {
      regions: [{ id: "r", startSeconds: 0, endSeconds: 100, transposeSemitones: 0, pitchChanges: [] }],
      sectionMarkers: [
        { id: "a", name: "Verso", startSeconds: 10 },
        { id: "b", name: "Coro", startSeconds: 30 },
      ],
    };
    const actions = menus(song).sectionPitchActions(song.sectionMarkers[0] as never);
    const plusTwo = actions.find(
      (action) => action.section === "transport.pitchLane.onlySection" && action.label.startsWith("+2"),
    );
    expect(plusTwo).toBeDefined();
    plusTwo!.onSelect();
    await vi.waitFor(() => expect(api.applySongChangesAt).toHaveBeenCalledTimes(2));
    expect(api.applySongChangesAt).toHaveBeenNthCalledWith(1, 30, { semitones: 0 });
    expect(api.applySongChangesAt).toHaveBeenNthCalledWith(2, 10, { semitones: 2 });
  });
});

describe("carriles aparte: tempo (azul) y velocidad (verde)", () => {
  const speedPoint = point("speed", { id: "s", startSeconds: 20, bpm: 120, sourceBpm: 100 } as never);
  const labels = (items: { label: string }[]) => items.map((item) => item.label);

  it("el menú del punto en el carril de tempo solo trae lo del clic", () => {
    const items = labels(menus().tempoLanePointMenu(speedPoint, "click"));
    expect(items).toContain("transport.tempoLane.setBlueBpm");
    expect(items).not.toContain("transport.tempoLane.setGreenBpm");
    expect(items).not.toContain("transport.tempoLane.makeBlue");
  });

  it("y en el de velocidad solo lo de las pistas", () => {
    const items = labels(menus().tempoLanePointMenu(speedPoint, "speed"));
    expect(items).toContain("transport.tempoLane.setGreenBpm");
    expect(items).toContain("transport.tempoLane.makeBlue");
    expect(items).not.toContain("transport.tempoLane.setBlueBpm");
  });

  it("un punto nuevo en el carril de tempo es azul (solo el clic)", async () => {
    await menus().tempoLaneInsertClickPoint(30, 128);
    expect(api.setSongClickTempoAt).toHaveBeenCalledWith(30, 128);
    expect(api.insertSongSpeedPoint).not.toHaveBeenCalled();
  });

  it("el menú vacío de cada carril ofrece su punto", () => {
    const song = { regions: [{ startSeconds: 0, endSeconds: 60 }] };
    expect(labels(menus(song).tempoLaneEmptyMenu(10, "speed"))).toEqual([
      "transport.tempoLane.addGreenPoint",
      "transport.speedLane.hide",
    ]);
    expect(labels(menus(song).tempoLaneEmptyMenu(10, "click"))).toEqual([
      "transport.tempoLane.addBluePoint",
      "transport.tempoLane.createMeter",
      "transport.tempoLane.hide",
    ]);
  });
});
