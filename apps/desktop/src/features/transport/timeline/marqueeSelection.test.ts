// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { ClipSummary } from "@libretracks/shared/models";

import { clipsInMarquee, MARQUEE_HOLD_MS } from "./marqueeSelection";
import { armClipHoldMarquee, createTimelineBackgroundSeek } from "./timelineBackgroundSeek";
import type { TimelineBackgroundSeekDeps } from "./timelineBackgroundSeek";
import { useTimelineUIStore } from "../uiStore";

vi.mock("../desktopApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../desktopApi")>()),
  isMobileApp: false,
}));

const clip = (id: string, trackId: string, start: number, duration: number) =>
  ({ id, trackId, timelineStartSeconds: start, durationSeconds: duration }) as ClipSummary;

const CLIPS = [
  clip("a1", "a", 0, 4),
  clip("a2", "a", 10, 4),
  clip("b1", "b", 2, 4),
  clip("c1", "c", 2, 4),
];

describe("clipsInMarquee", () => {
  it("coge los clips de las pistas cruzadas que roza el tramo", () => {
    expect(
      clipsInMarquee(CLIPS, { startSeconds: 5, endSeconds: 3, trackIds: new Set(["a", "b"]) }),
    ).toEqual(["a1", "b1"]);
  });

  it("no coge lo que solo toca el borde", () => {
    expect(
      clipsInMarquee(CLIPS, { startSeconds: 4, endSeconds: 10, trackIds: new Set(["a"]) }),
    ).toEqual([]);
  });
});

/** Tres filas de 100 px (a, b, c); se pulsa en el carril de la fila «a». */
function setup() {
  const calls = { commitSeek: [] as number[], updateCameraX: 0, clearSelection: 0 };
  const deps: TimelineBackgroundSeekDeps = {
    getSeekLimitSeconds: () => 600,
    getCameraX: () => 0,
    livePixelsPerSecondRef: { current: 40 },
    clientXToSeconds: (clientX) => clientX / 40,
    normalizeSeconds: (seconds) => seconds,
    panRef: { current: null },
    closeContextMenu: () => {},
    previewSeek: () => {},
    restoreConfirmedTransportVisual: () => {},
    updateCameraX: (cameraX) => {
      calls.updateCameraX += 1;
      return cameraX;
    },
    commitSeek: (seconds) => calls.commitSeek.push(seconds),
    clearSelection: () => {
      calls.clearSelection += 1;
    },
    getClips: () => CLIPS,
  };

  const lanes = document.createElement("div");
  let lane: HTMLElement | null = null;
  ["a", "b", "c"].forEach((trackId, index) => {
    const row = document.createElement("div");
    row.className = "lt-track-lane-row";
    row.dataset.trackId = trackId;
    row.getBoundingClientRect = () =>
      ({ top: index * 100, bottom: index * 100 + 100, left: 0, right: 800 }) as DOMRect;
    const inner = document.createElement("div");
    Object.defineProperty(inner, "offsetWidth", { value: 800 });
    inner.getBoundingClientRect = row.getBoundingClientRect;
    row.append(inner);
    lanes.append(row);
    lane ??= inner;
  });
  document.body.append(lanes);

  return {
    calls,
    deps,
    begin: createTimelineBackgroundSeek(() => deps),
    press: (clientX: number, clientY: number) =>
      ({
        clientX,
        clientY,
        currentTarget: lane,
        preventDefault: () => {},
      }) as unknown as ReactMouseEvent<HTMLElement>,
  };
}

const mouse = (type: "mousemove" | "mouseup", clientX: number, clientY: number) =>
  new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  useTimelineUIStore.getState().setSelectedClipIds([]);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("mantener pulsado y arrastrar en el fondo", () => {
  it("dibuja el rectángulo y selecciona los clips de varias pistas", () => {
    const { begin, calls, press } = setup();

    begin(press(200, 50)); // 5 s, fila «a»
    vi.advanceTimersByTime(MARQUEE_HOLD_MS);
    window.dispatchEvent(mouse("mousemove", 120, 150)); // 3 s, fila «b»

    const box = document.querySelector<HTMLElement>(".lt-marquee-selection");
    expect(box?.style.display).toBe("");
    expect(box?.style.width).toBe("80px");
    expect(useTimelineUIStore.getState().selectedClipIds).toEqual(["a1", "b1"]);

    window.dispatchEvent(mouse("mouseup", 120, 150));
    expect(document.querySelector(".lt-marquee-selection")).toBeNull();
    expect(useTimelineUIStore.getState().selectedClipIds).toEqual(["a1", "b1"]);
    // Ni salta, ni deselecciona, ni mueve la vista.
    expect(calls.commitSeek).toEqual([]);
    expect(calls.clearSelection).toBe(0);
    expect(calls.updateCameraX).toBe(0);
  });

  it("arrastrar sin esperar sigue desplazando la vista", () => {
    const { begin, calls, press } = setup();

    begin(press(400, 50));
    window.dispatchEvent(mouse("mousemove", 200, 150));
    vi.advanceTimersByTime(MARQUEE_HOLD_MS);
    window.dispatchEvent(mouse("mousemove", 100, 250));
    window.dispatchEvent(mouse("mouseup", 100, 250));

    expect(calls.updateCameraX).toBeGreaterThan(0);
    expect(document.querySelector(".lt-marquee-selection")).toBeNull();
    expect(useTimelineUIStore.getState().selectedClipIds).toEqual([]);
  });

  it("mantener pulsado y soltar sin moverse es un clic", () => {
    const { begin, calls, press } = setup();

    begin(press(400, 50));
    vi.advanceTimersByTime(MARQUEE_HOLD_MS);
    window.dispatchEvent(mouse("mouseup", 400, 50));

    expect(calls.commitSeek).toEqual([10]);
    expect(calls.clearSelection).toBe(1);
    expect(document.querySelector(".lt-marquee-selection")).toBeNull();
  });
});

describe("mantener pulsado sobre un clip y arrastrar", () => {
  it("cancela el arrastre del clip y selecciona con el rectángulo", () => {
    const { deps, press } = setup();
    let clipDrag: { hasMoved: boolean } | null = { hasMoved: false };

    armClipHoldMarquee(deps, press(80, 50), () => clipDrag !== null && !clipDrag.hasMoved, () => {
      clipDrag = null;
    });
    vi.advanceTimersByTime(MARQUEE_HOLD_MS);
    expect(clipDrag).toBeNull();

    window.dispatchEvent(mouse("mousemove", 240, 250)); // hasta 6 s, fila «c»
    expect(useTimelineUIStore.getState().selectedClipIds).toEqual(["a1", "b1", "c1"]);
    window.dispatchEvent(mouse("mouseup", 240, 250));
    expect(document.querySelector(".lt-marquee-selection")).toBeNull();
  });

  it("si el clip ya se está moviendo, no hace nada", () => {
    const { deps, press } = setup();
    const clipDrag = { hasMoved: false };
    const cancel = vi.fn();

    armClipHoldMarquee(deps, press(80, 50), () => !clipDrag.hasMoved, cancel);
    clipDrag.hasMoved = true;
    vi.advanceTimersByTime(MARQUEE_HOLD_MS);
    window.dispatchEvent(mouse("mousemove", 240, 250));

    expect(cancel).not.toHaveBeenCalled();
    expect(document.querySelector(".lt-marquee-selection")).toBeNull();
    expect(useTimelineUIStore.getState().selectedClipIds).toEqual([]);
  });
});

describe("cerca del borde, la vista baja sola", () => {
  it("desplaza las pistas y sigue seleccionando las que aparecen", () => {
    const { begin, press } = setup();
    // Una vista de 200 px de alto con las tres filas (300 px): «c» queda
    // fuera hasta desplazar.
    const lanes = document.body.firstElementChild as HTMLElement;
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    Object.defineProperty(scroller, "scrollHeight", { value: 300 });
    Object.defineProperty(scroller, "clientHeight", { value: 200 });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 200, left: 0, right: 800 }) as DOMRect;
    document.body.append(scroller);
    scroller.append(lanes);
    lanes.querySelectorAll<HTMLElement>(".lt-track-lane-row").forEach((row, index) => {
      const rect = () =>
        ({ top: index * 100 - scroller.scrollTop, bottom: index * 100 + 100 - scroller.scrollTop, left: 0, right: 800 }) as DOMRect;
      row.getBoundingClientRect = rect;
      (row.firstElementChild as HTMLElement).getBoundingClientRect = rect;
    });

    begin(press(200, 50)); // 5 s, fila «a»
    vi.advanceTimersByTime(MARQUEE_HOLD_MS);
    window.dispatchEvent(mouse("mousemove", 120, 195)); // pegado al borde de abajo
    vi.advanceTimersByTime(500);

    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(useTimelineUIStore.getState().selectedClipIds).toEqual(["a1", "b1", "c1"]);
    window.dispatchEvent(mouse("mouseup", 120, 195));
  });
});
