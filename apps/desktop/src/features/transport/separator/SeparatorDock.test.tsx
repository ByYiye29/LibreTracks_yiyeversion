// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  isMobileApp: false,
  separatorDownloadPackage: vi.fn(async () => "/cache/cloud-staging/Canción.ltpkg"),
  separatorFilterPackage: vi.fn(async () => undefined),
  separatorExtractStems: vi.fn(async (_path: string, dir: string, folder: string) => `${dir}/${folder}`),
  discardStagedPackage: vi.fn(async () => undefined),
  listenToYoutubeProgress: vi.fn(async () => () => undefined),
}));
vi.mock("../desktopApi", () => api);
const dialog = vi.hoisted(() => ({ open: vi.fn(async (_options?: unknown): Promise<string | null> => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { SeparatorDock } from "./SeparatorDock";
import { useSeparatorJobs, type BackgroundSeparation } from "./separatorJobs";
import { useSeparatorStore } from "./separatorStore";
import { useYoutubeStore } from "../youtube/YoutubeModal";

const ready: BackgroundSeparation = {
  localId: "sep-1",
  jobId: "job-1",
  title: "Canción",
  url: "https://separador.example",
  token: "",
  phase: "ready",
  job: null,
  error: null,
  errorKind: null,
  createdAt: 0,
};

afterEach(() => {
  cleanup();
  act(() => {
    useSeparatorJobs.setState({ items: [], notice: null, minimized: false, previewId: null });
    useYoutubeStore.setState({ open: false, phase: { kind: "idle" } });
  });
  vi.clearAllMocks();
});

describe("panel de tareas en segundo plano", () => {
  it("se minimiza a una píldora que avisa cuando algo termina y se vuelve a abrir", () => {
    act(() => useSeparatorJobs.setState({ items: [ready] }));
    render(<SeparatorDock />);
    fireEvent.click(screen.getByLabelText("transport.separator.dock.minimize"));
    expect(screen.queryByText("Canción")).toBeNull();
    const pill = screen.getByTitle("transport.separator.dock.restore");
    expect(pill.className).toContain("is-attention");
    fireEvent.click(pill);
    expect(screen.getByText("Canción")).toBeTruthy();
  });

  it("minimizado no tapa la pantalla con el aviso de fin", () => {
    act(() =>
      useSeparatorJobs.setState({
        items: [ready],
        minimized: true,
        notice: { localId: "sep-1", title: "Canción", kind: "ready" },
      }),
    );
    render(<SeparatorDock />);
    expect(screen.queryByText("transport.separator.dock.readyNotice")).toBeNull();
    expect(screen.getByText("transport.separator.dock.pillReady")).toBeTruthy();
  });

  it("muestra la descarga de YouTube cuando su ventana está minimizada", () => {
    act(() =>
      useYoutubeStore.setState({
        open: false,
        phase: { kind: "working", progress: { stage: "download", percent: 42, detail: "Himno" } },
      }),
    );
    render(<SeparatorDock />);
    expect(screen.getByText("Himno")).toBeTruthy();
    expect(screen.getByText("42%")).toBeTruthy();
    fireEvent.click(screen.getByText("youtube.dockOpen"));
    expect(useYoutubeStore.getState().open).toBe(true);
  });

  it("«Guardar pistas…» pregunta la carpeta y guarda ahí sin importar", async () => {
    const importer = vi.fn(async () => undefined);
    useSeparatorStore.setState({ importer } as never);
    dialog.open.mockResolvedValueOnce("/Users/yo/Stems");
    act(() => useSeparatorJobs.setState({ items: [ready] }));
    render(<SeparatorDock />);
    fireEvent.click(screen.getByText("transport.separator.dock.saveStems"));
    await waitFor(() =>
      expect(api.separatorExtractStems).toHaveBeenCalledWith("/cache/cloud-staging/Canción.ltpkg", "/Users/yo/Stems", "Canción"),
    );
    await waitFor(() => expect(useSeparatorJobs.getState().items[0].savedTo).toBe("/Users/yo/Stems/Canción"));
    expect(importer).not.toHaveBeenCalled();
    expect(useSeparatorJobs.getState().items[0].phase).toBe("ready");
  });

  it("«Importar todo» pregunta antes dónde guardar las pistas (cancelar = solo importar)", async () => {
    const importer = vi.fn(async () => undefined);
    useSeparatorStore.setState({ importer } as never);
    act(() => useSeparatorJobs.setState({ items: [ready] }));
    render(<SeparatorDock />);
    fireEvent.click(screen.getByText("transport.separator.dock.importAll"));
    await waitFor(() => expect(importer).toHaveBeenCalledWith("/cache/cloud-staging/Canción.ltpkg"));
    expect(dialog.open).toHaveBeenCalledTimes(1);
    expect(api.separatorExtractStems).not.toHaveBeenCalled();
    expect(useSeparatorJobs.getState().items[0].phase).toBe("imported");
  });

  it("el aviso de error dice el motivo y no se va solo", () => {
    vi.useFakeTimers();
    try {
      const failed: BackgroundSeparation = { ...ready, phase: "error", error: "OutOfMemoryError: CUDA out of memory", errorKind: "other" };
      act(() =>
        useSeparatorJobs.setState({ items: [failed], notice: { localId: "sep-1", title: "Canción", kind: "error" } }),
      );
      render(<SeparatorDock />);
      // motivo en el aviso y en la tarea, que se abre sola
      expect(screen.getAllByText("transport.separator.errors.other").length).toBeGreaterThanOrEqual(2);
      act(() => vi.advanceTimersByTime(20000));
      expect(screen.getByText("transport.separator.dock.errorNotice")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sin motivo del separador, explica cómo recuperar lo separado", () => {
    const failed: BackgroundSeparation = { ...ready, phase: "error", error: "", errorKind: "other" };
    act(() => useSeparatorJobs.setState({ items: [failed], notice: { localId: "sep-1", title: "Canción", kind: "error" } }));
    render(<SeparatorDock />);
    expect(screen.getAllByText("transport.separator.errors.unknown").length).toBeGreaterThanOrEqual(1);
  });
});
