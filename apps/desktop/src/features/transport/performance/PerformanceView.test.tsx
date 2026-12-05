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
    // El botón de las herramientas (el lápiz de la barra hace lo mismo).
    fireEvent.click(screen.getAllByRole("button", { name: /performanceView.tempoPitch/ })[0]);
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

  it("móvil: solo los botones, junto a la onda", () => {
    const { container } = render(<PerformanceView {...props()} layoutClass="short" />);
    expect(container.querySelector(".lt-performance-overview-side .lt-performance-zoom")).not.toBeNull();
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

  it("cada canción lleva su «Al terminar»: lo heredado, lo elegido y el medley", () => {
    const openMenu = vi.fn();
    const base = props();
    const regions = [
      testRegion("song-1", { name: "Primera" }),
      testRegion("song-2", { name: "Segunda", startSeconds: 60, endSeconds: 120, endAction: "stop" }),
      testRegion("song-3", { name: "Tercera", startSeconds: 120, endSeconds: 180, flowsIntoNext: true }),
    ];
    const { container } = render(
      <PerformanceView
        {...base}
        regions={regions}
        menus={{ ...(base.menus as object), openMenu } as never}
        layoutClass="wide"
      />,
    );
    const buttons = [...container.querySelectorAll<HTMLElement>(".lt-performance-end-action")];
    expect(buttons.map((button) => button.dataset.endAction)).toEqual(["continue", "stop", "medley"]);
    expect(buttons[0].classList.contains("is-default")).toBe(true);
    expect(buttons[1].classList.contains("is-default")).toBe(false);
    fireEvent.click(buttons[1]);
    const [, title, actions] = openMenu.mock.calls[0];
    expect(title).toBe("performanceView.endAction.title");
    expect(actions.map((action: { label: string }) => action.label)).toEqual([
      "performanceView.endAction.continue",
      "performanceView.endAction.stop ✓",
      "performanceView.endAction.vamp",
      "performanceView.endAction.default",
    ]);
  });

  it("«Añadir canción» ofrece el paquete (.ltpkg/.zip) y el proyecto de Ableton", () => {
    const openMenu = vi.fn();
    const onImportSongPackageFromDialog = vi.fn();
    const onImportExternalProject = vi.fn();
    const base = props();
    render(
      <PerformanceView
        {...base}
        menus={{ ...(base.menus as object), openMenu } as never}
        onImportSongPackageFromDialog={onImportSongPackageFromDialog}
        onImportExternalProject={onImportExternalProject}
        layoutClass="wide"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /performanceView.setlist.addSong/ }));
    const [, , actions] = openMenu.mock.calls[0];
    actions[0].onSelect();
    actions[1].onSelect();
    expect(onImportSongPackageFromDialog).toHaveBeenCalled();
    expect(onImportExternalProject).toHaveBeenCalled();
  });

  it("el setlist se guarda para otra ocasión o se comparte como .ltset", () => {
    const openMenu = vi.fn();
    const setlistFile = { save: vi.fn(), saveAs: vi.fn(), share: vi.fn(), open: vi.fn() };
    const base = props();
    render(
      <PerformanceView
        {...base}
        menus={{ ...(base.menus as object), openMenu } as never}
        setlistFile={setlistFile}
        layoutClass="wide"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /performanceView.setlist.file/ }));
    const [, title, actions] = openMenu.mock.calls[0];
    expect(title).toBe("performanceView.setlist.file");
    actions.forEach((action: { onSelect: () => void }) => action.onSelect());
    expect(setlistFile.save).toHaveBeenCalled();
    expect(setlistFile.saveAs).toHaveBeenCalled();
    expect(setlistFile.share).toHaveBeenCalled();
    expect(setlistFile.open).toHaveBeenCalled();
  });

  it("el botón de marcador pone sección o aviso en el cabezal, en la rejilla", () => {
    const openMenu = vi.fn();
    const openCreateSectionKindMenu = vi.fn();
    const openCreateCueKindMenu = vi.fn();
    const base = props();
    const performance = { ...base.performance, positionSecondsRef: { current: 10.1 } };
    render(
      <PerformanceView
        {...base}
        performance={performance}
        menus={{ ...(base.menus as object), openMenu, openCreateSectionKindMenu, openCreateCueKindMenu } as never}
        layoutClass="wide"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /performanceView.marker.add/ }));
    const [, , actions] = openMenu.mock.calls[0];
    // The first two draw the grid on the song; the next two use the playhead.
    actions[2].onSelect();
    actions[3].onSelect();
    const expected = snapPerformanceSeconds(base.performance.song, 10.1, (600 * 1) / 60);
    expect(openCreateSectionKindMenu).toHaveBeenCalledWith(expected);
    expect(openCreateCueKindMenu).toHaveBeenCalledWith(expected);
    expect(expected).not.toBe(10.1);
  });

  it("la barra de abajo: anterior/siguiente, vamp, tiempo, BPM y tono de la canción", () => {
    const onCueSong = vi.fn();
    const onToggleVamp = vi.fn();
    const base = props();
    const performance = { ...base.performance, onToggleVamp };
    render(
      <PerformanceView {...base} performance={performance} onCueSong={onCueSong} selectedRegionId="song-1" layoutClass="wide" />,
    );
    const bar = screen.getByRole("toolbar", { name: "performanceView.transport.label" });
    expect(bar.textContent).toContain("120");
    expect(bar.textContent).toContain("G");
    expect(bar.textContent).toContain("/ 01:00");
    // Primera canción: no hay anterior; «siguiente» la prepara (parado).
    expect((screen.getByRole("button", { name: "performanceView.transport.previous" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "performanceView.transport.next" }));
    expect(onCueSong).toHaveBeenCalledWith("song-2");
    fireEvent.click(screen.getByRole("button", { name: "performanceView.transport.vamp" }));
    expect(onToggleVamp).toHaveBeenCalled();
  });
});

describe("Performance en el móvil y BPM/tono editables", () => {
  it("móvil: transporte, onda con ojo y zoom, mixer con rejilla, setlist y pads al lado", () => {
    const { container } = render(<PerformanceView {...props()} layoutClass="short" />);
    expect(container.querySelector(".lt-performance-overview-row [data-setlist-zone='overview']")).not.toBeNull();
    expect(container.querySelector(".lt-performance-mixer-row [data-setlist-zone='mixer']")).not.toBeNull();
    const rail = container.querySelector(".lt-performance-mixer-row .lt-performance-rail");
    expect(rail?.querySelector(".lt-performance-rail-button.is-grid button")).not.toBeNull();
    expect(rail?.textContent).toContain("performanceView.setlist.title");
    expect(rail?.textContent).toContain("performanceView.pads");
    fireEvent.click(screen.getByRole("button", { name: "performanceView.tempoPitch" }));
    expect(usePerformanceStore.getState().editing).toBe(true);
  });

  it("el BPM sube el tempo general de la canción que se ve", () => {
    const onSelectedRegionTempoChange = vi.fn();
    render(<PerformanceView {...props({ onSelectedRegionTempoChange, selectedRegionId: "song-1" })} layoutClass="wide" />);
    fireEvent.click(screen.getByRole("button", { name: "performanceView.transport.bpmEdit" }));
    fireEvent.click(screen.getByRole("button", { name: "timelineToolbar.regionTempoUpAria" }));
    expect(onSelectedRegionTempoChange).toHaveBeenCalledWith(expect.objectContaining({ id: "song-1" }), 121);
  });

  it("el tono cambia el tono general (seleccionando antes la canción si hace falta)", () => {
    const onSelectedRegionTransposeChange = vi.fn();
    const onSelectRegion = vi.fn();
    const view = render(
      <PerformanceView
        {...props({ onSelectedRegionTransposeChange, onSelectRegion, selectedRegionId: null, activeRegionId: "song-1" })}
        layoutClass="wide"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "performanceView.transport.keyEdit" }));
    fireEvent.click(screen.getByRole("button", { name: "A" }));
    expect(onSelectRegion).toHaveBeenCalledWith("song-1");
    expect(onSelectedRegionTransposeChange).not.toHaveBeenCalled();
    view.rerender(
      <PerformanceView
        {...props({ onSelectedRegionTransposeChange, onSelectRegion, selectedRegionId: "song-1", activeRegionId: "song-1" })}
        layoutClass="wide"
      />,
    );
    expect(onSelectedRegionTransposeChange).toHaveBeenCalledWith(2);
  });

  it("el lápiz abre el menú de edición en el cabezal", () => {
    const openMenu = vi.fn();
    const rulerContextMenu = vi.fn(() => [{ label: "crear", onSelect: noop }]);
    const base = props();
    render(
      <PerformanceView
        {...base}
        menus={{ ...(base.menus as object), openMenu, rulerContextMenu } as never}
        selectedRegionId="song-1"
        layoutClass="wide"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "performanceView.edit.title" }));
    expect(rulerContextMenu).toHaveBeenCalled();
    const items = openMenu.mock.calls[0][2] as Array<{ label: string }>;
    expect(items.map((item) => item.label)).toEqual([
      "performanceView.tempoPitch",
      "performanceView.placement.section",
      "performanceView.placement.cue",
      "crear",
    ]);
  });
});
