import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { testRegion, testSetlistProps } from "../setlist/testBindings";
import type { PitchLaneActions } from "../tempo/PitchLaneOverlay";
import type { TempoLaneActions } from "../tempo/TempoLaneOverlay";
import { useTimelineUIStore } from "../uiStore";
import { PerformanceView } from "./PerformanceView";
import { snapPerformanceSeconds } from "./performanceSnap";
import { usePerformanceStore } from "./performanceStore";
import { useSetlistStore } from "../setlist/setlistStore";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("../panels/PadsPopover", () => ({
  PadsControls: () => <div data-testid="pads-controls" />,
  usePadsCatalog: () => ({ catalog: [], loadingCatalog: false, refreshCatalog: async () => {} }),
}));

const noop = () => {};
const laneActions = {
  tempo: {
    setPointBpm: noop,
    movePoint: noop,
    insertPoint: noop,
    openPointMenu: noop,
    openLaneMenu: noop,
  } as TempoLaneActions,
  pitch: {
    setPointSemitones: noop,
    movePoint: noop,
    insertPoint: noop,
    openPointMenu: noop,
    openLaneMenu: noop,
  } as PitchLaneActions,
};

function props(overrides: Record<string, unknown> = {}) {
  const base = testSetlistProps({
    regions: [
      testRegion("song-1", { name: "Primera", key: "G" }),
      testRegion("song-2", { name: "Segunda", startSeconds: 60, endSeconds: 120 }),
    ],
  } as never);
  const menus = {
    toggleMidiTrackEnabled: noop,
    openMidiRouteEditor: noop,
    openMenu: noop,
    rulerContextMenu: () => [],
  } as never;
  return {
    ...base,
    menus,
    bpmByRegion: { "song-1": 120, "song-2": 98 },
    tempoLaneActions: laneActions.tempo,
    pitchLaneActions: laneActions.pitch,
    ...overrides,
  };
}

afterEach(() => {
  usePerformanceStore.setState({ editing: false, sheet: null });
  useSetlistStore.getState().setOverviewZoom(1);
  useTimelineUIStore.getState().setSnapEnabled(true);
});

describe("Vista Performance", () => {
  it("ordenador: la canción, el mixer, el setlist y los pads a la vez", () => {
    const { container } = render(<PerformanceView {...props()} layoutClass="wide" />);
    expect(container.querySelector("[data-lt-view='performance']")).not.toBeNull();
    expect(container.querySelector("[data-setlist-zone='overview']")).not.toBeNull();
    expect(container.querySelector("[data-setlist-zone='mixer']")).not.toBeNull();
    expect(screen.getByText("Primera", { selector: ".lt-performance-song-name" })).toBeTruthy();
    expect(screen.getByText("Segunda", { selector: ".lt-performance-song-name" })).toBeTruthy();
    expect(screen.getByText("G • 120 BPM", { selector: ".lt-performance-song-details" })).toBeTruthy();
    expect(screen.getByTestId("pads-controls")).toBeTruthy();
    // La rejilla está donde Playback pone Prime MD.
    expect(container.querySelector(".lt-performance-grid button")).not.toBeNull();
  });

  it("«Tempo y tono» baja el mixer y muestra los carriles de tempo y tono", () => {
    const { container } = render(<PerformanceView {...props()} layoutClass="wide" />);
    expect(screen.queryByTestId("performance-lane-tempo")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /performanceView.tempoPitch/ }));
    expect(container.querySelector(".lt-performance-view.is-editing")).not.toBeNull();
    expect(screen.getByTestId("performance-lane-tempo")).toBeTruthy();
    expect(screen.getByTestId("performance-lane-pitch")).toBeTruthy();
    // El mixer sigue ahí, debajo de los carriles.
    const stage = container.querySelector(".lt-performance-stage")!;
    expect(stage.lastElementChild?.getAttribute("data-setlist-zone")).toBe("mixer");
  });

  it("móvil: el setlist y los pads se abren desde el rail", () => {
    const { container } = render(<PerformanceView {...props()} layoutClass="short" />);
    expect(container.querySelector(".lt-performance-side")).toBeNull();
    expect(container.querySelector(".lt-performance-rail")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /performanceView.setlist.title/ }));
    expect(screen.getByRole("dialog", { name: "performanceView.setlist.title" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /performanceView.pads/ }));
    expect(screen.getByTestId("pads-controls")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "performanceView.close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("tocar una canción del setlist la selecciona; ▶ la toca", () => {
    const onSelectRegion = vi.fn();
    const onPlaySong = vi.fn();
    render(<PerformanceView {...props({ onSelectRegion, onPlaySong })} layoutClass="wide" />);
    fireEvent.click(screen.getByText("Segunda", { selector: ".lt-performance-song-name" }));
    expect(onSelectRegion).toHaveBeenCalledWith("song-2");
    fireEvent.click(screen.getAllByRole("button", { name: "performanceView.setlist.play" })[1]);
    expect(onPlaySong).toHaveBeenCalledWith("song-2", "Segunda");
  });
});

describe("zoom de Performance", () => {
  it("− y + cambian el zoom de la canción y la barra lo sigue", () => {
    render(<PerformanceView {...props()} layoutClass="wide" />);
    const zoomOut = screen.getByRole("button", { name: "performanceView.zoom.out" }) as HTMLButtonElement;
    const zoomIn = screen.getByRole("button", { name: "performanceView.zoom.in" });
    const bar = screen.getByRole("slider", { name: "performanceView.zoom.bar" }) as HTMLInputElement;
    expect(zoomOut.disabled).toBe(true);
    fireEvent.click(zoomIn);
    expect(useSetlistStore.getState().overviewZoom).toBeCloseTo(1.5);
    fireEvent.click(zoomIn);
    expect(useSetlistStore.getState().overviewZoom).toBeCloseTo(2.25);
    expect(Number(bar.value)).toBeCloseTo(Math.log2(2.25));
    fireEvent.click(zoomOut);
    expect(useSetlistStore.getState().overviewZoom).toBeCloseTo(1.5);
    fireEvent.change(bar, { target: { value: "3" } });
    expect(useSetlistStore.getState().overviewZoom).toBeCloseTo(8);
  });

  it("móvil: solo los botones, en el rail", () => {
    const { container } = render(<PerformanceView {...props()} layoutClass="short" />);
    expect(container.querySelector(".lt-performance-rail .lt-performance-zoom")).not.toBeNull();
    expect(screen.queryByRole("slider", { name: "performanceView.zoom.bar" })).toBeNull();
  });
});

describe("rejilla de los carriles de Performance", () => {
  const song = testSetlistProps().performance.song;

  it("con rejilla, un punto cae en su línea; con «Off», donde se suelta", () => {
    // 120 BPM: un tiempo = 0,5 s. Con zoom amplio la rejilla llega al tiempo.
    act(() => useTimelineUIStore.getState().setSnapEnabled(true));
    const snapped = snapPerformanceSeconds(song, 10.23, 200);
    expect(snapped).not.toBeCloseTo(10.23, 3);
    expect(Math.abs(snapped - 10.23)).toBeLessThan(0.5);
    act(() => useTimelineUIStore.getState().setSnapEnabled(false));
    expect(snapPerformanceSeconds(song, 10.23, 200)).toBe(10.23);
  });
});
