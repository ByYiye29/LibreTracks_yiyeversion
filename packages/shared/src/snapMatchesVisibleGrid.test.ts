import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_GRID_SETTING, setGridSetting } from "./gridMode";
import {
  BASE_PIXELS_PER_SECOND,
  buildVisibleTimelineGrid,
  snapToTimelineGrid,
  timelineGridResolution,
  timelineBarLineStep,
  MIN_BAR_GRID_PIXELS,
} from "./timelineMath";

/**
 * El sintoma que motiva estas pruebas: "dejas pulsado en un sitio y la marca
 * aparece en otro". No era deriva del dedo — era que el snap ajustaba SIEMPRE
 * al beat mas cercano mientras la rejilla, alejada, solo dibujaba compases. La
 * marca caia en una linea invisible. Aqui se fija la invariante: el snap nunca
 * puede usar una unidad que no se este dibujando.
 */
const BPM = 120;
const SIG = "4/4";
const BEAT = 60 / BPM; // 0.5 s
const BAR = BEAT * 4; // 2 s

function gridAt(pixelsPerSecond: number) {
  return buildVisibleTimelineGrid({
    durationSeconds: 240,
    bpm: BPM,
    timeSignature: SIG,
    pixelsPerSecond,
    zoomLevel: pixelsPerSecond / BASE_PIXELS_PER_SECOND,
    viewportStartSeconds: 0,
    viewportEndSeconds: 240,
    regions: [],
  });
}

describe("el snap respeta la rejilla visible", () => {
  it("ajusta al beat cuando las lineas de beat se dibujan", () => {
    const pixelsPerSecond = 126; // zoom por defecto: un beat mide 63 px
    expect(gridAt(pixelsPerSecond).showBeatGridLines).toBe(true);
    // 1.4 s cae entre beats; el mas cercano es 1.5 s.
    expect(
      snapToTimelineGrid(1.4, BPM, SIG, 7, pixelsPerSecond),
    ).toBeCloseTo(1.5, 6);
  });

  it("ajusta al compas cuando el beat es demasiado estrecho para dibujarse", () => {
    // Caso real en movil: la cancion entera cabe en pantalla. Un beat mide
    // 2,5 px, muy por debajo del minimo, asi que solo hay compases visibles.
    const pixelsPerSecond = 5;
    expect(gridAt(pixelsPerSecond).showBeatGridLines).toBe(false);
    // Antes esto devolvia 1.5 (un beat que NO estaba pintado).
    expect(snapToTimelineGrid(1.4, BPM, SIG, 0.28, pixelsPerSecond)).toBeCloseTo(
      2,
      6,
    );
  });

  it("nunca ajusta a una unidad que no se esta dibujando", () => {
    for (const pixelsPerSecond of [3, 5, 12, 31, 32, 60, 126, 400]) {
      const grid = gridAt(pixelsPerSecond);
      const unit = grid.showBeatGridLines ? BEAT : BAR;
      expect(timelineGridResolution(BEAT, pixelsPerSecond)).toBe(
        grid.showBeatGridLines ? "beat" : "bar",
      );
      for (const seconds of [0.3, 1.4, 7.9, 33.2]) {
        const snapped = snapToTimelineGrid(
          seconds,
          BPM,
          SIG,
          pixelsPerSecond / BASE_PIXELS_PER_SECOND,
          pixelsPerSecond,
        );
        // Cae exactamente sobre una linea de la unidad visible...
        expect(Math.abs(snapped / unit - Math.round(snapped / unit))).toBeLessThan(1e-6);
        // ...y nunca se va mas de media unidad del punto pedido.
        expect(Math.abs(snapped - seconds)).toBeLessThanOrEqual(unit / 2 + 1e-6);
      }
    }
  });

  it("mantiene el beat si no le pasan una escala utilizable", () => {
    // Llamadas antiguas sin pixeles por segundo fiables: comportamiento previo.
    expect(snapToTimelineGrid(1.4, BPM, SIG, 7, 0)).toBeCloseTo(1.5, 6);
    expect(snapToTimelineGrid(1.4, BPM, SIG, 7, Number.NaN)).toBeCloseTo(1.5, 6);
  });
});

describe("aclarado de lineas de compas al alejar", () => {
  it("dibuja cada compas mientras quedan separados", () => {
    // 2 s por compas a 126 px/s = 252 px.
    expect(gridAt(126).barLineStep).toBe(1);
  });

  it("salta compases cuando quedarian a menos de MIN_BAR_GRID_PIXELS", () => {
    // 2 s por compas a 2 px/s = 4 px: hace falta paso 4 para llegar a 12 px.
    expect(timelineBarLineStep(4)).toBe(4);
    expect(gridAt(2).barLineStep).toBe(4);
    expect(timelineBarLineStep(MIN_BAR_GRID_PIXELS)).toBe(1);
    expect(timelineBarLineStep(MIN_BAR_GRID_PIXELS - 0.1)).toBe(2);
  });

  it("da el numero de compas de cada linea para filtrar sin bailar al desplazar", () => {
    const grid = gridAt(126);
    expect(grid.barNumbers).toHaveLength(grid.bars.length);
    expect(grid.barNumbers?.slice(0, 3)).toEqual([1, 2, 3]);
  });
});

describe("con una rejilla fija del menú «Rejilla», el snap cae en una línea dibujada", () => {
  afterEach(() => setGridSetting(DEFAULT_GRID_SETTING));

  /** Todas las líneas que se pintan: divisiones, tiempos (si se ven) y compases
   * (saltando como al dibujar). */
  function drawnLines(pixelsPerSecond: number) {
    const grid = gridAt(pixelsPerSecond);
    const step = Math.max(1, grid.barLineStep ?? 1);
    const bars = grid.bars.filter((_, index) => ((grid.barNumbers?.[index] ?? 1) - 1) % step === 0);
    return [...bars, ...(grid.showBeatGridLines ? grid.beats : []), ...(grid.subdivisions ?? [])];
  }

  it("1/32 alejado: ajusta al tiempo visible, no a la división de 2 px que no se pinta", () => {
    setGridSetting({ mode: "fixed", value: "1/32", triplet: false });
    // Un tiempo de 0,5 s a 40 px/s mide 20 px: las divisiones de 1/32 (2,5 px)
    // no se dibujan, los tiempos sí.
    expect(gridAt(40).subdivisions ?? []).toHaveLength(0);
    expect(snapToTimelineGrid(1.43, BPM, SIG, 0, 40)).toBeCloseTo(1.5, 6);
  });

  it("a cualquier zoom y con cualquier figura, el punto ajustado es una línea pintada", () => {
    for (const value of ["1/32", "1/16", "1/8", "1/4", "1/2", "1bar", "2bars"] as const) {
      setGridSetting({ mode: "fixed", value, triplet: false });
      for (const pixelsPerSecond of [2, 5, 12, 40, 126, 400]) {
        const lines = drawnLines(pixelsPerSecond);
        for (const seconds of [0.37, 3.21, 17.9, 61.4]) {
          const snapped = snapToTimelineGrid(seconds, BPM, SIG, 0, pixelsPerSecond);
          const nearest = Math.min(...lines.map((line) => Math.abs(line - snapped)));
          expect(nearest, `${value} a ${pixelsPerSecond} px/s, ${seconds} s`).toBeLessThan(1e-6);
        }
      }
    }
  });
});
