// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  isMobileApp: false,
  youtubeToolsStatus: vi.fn(async () => ({ ready: false, ytDlp: false, deno: false })),
  youtubePrepareTools: vi.fn(async () => ({ ready: true, ytDlp: true, deno: true })),
  youtubeDownloadAudio: vi.fn(async () => ({
    path: "/cache/youtube/Grande es tu fidelidad [abc].wav",
    fileName: "Grande es tu fidelidad [abc].wav",
    title: "Grande es tu fidelidad",
    converted: true,
  })),
  youtubeReadFile: vi.fn(async () => new ArrayBuffer(4)),
  youtubeSaveTo: vi.fn(async (_path: string, dir: string) => `${dir}/Grande es tu fidelidad [abc].wav`),
  listenToYoutubeProgress: vi.fn(async () => () => undefined),
  importAudioFilesFromPaths: vi.fn(async () => ({ assets: [{ filePath: "audio/x.wav" }], skipped: [] })),
  youtubeDownloadVideo: vi.fn(async () => ({
    path: "/cache/youtube/Grande es tu fidelidad [abc].mp4",
    fileName: "Grande es tu fidelidad [abc].mp4",
    title: "Grande es tu fidelidad",
    converted: false,
  })),
  importVideoFiles: vi.fn(async () => ({ assets: [] })),
}));
vi.mock("../desktopApi", () => api);
const dialog = vi.hoisted(() => ({ open: vi.fn(async (_options?: unknown): Promise<string | null> => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { looksLikeYoutubeUrl, openYoutubeDownload, useYoutubeStore, YoutubeModal } from "./YoutubeModal";
import { useSeparatorJobs } from "../separator/separatorJobs";
import { useSeparatorStore } from "../separator/separatorStore";

afterEach(() => {
  cleanup();
  act(() =>
    useYoutubeStore.setState({
      open: false,
      url: "",
      wav: true,
      video: false,
      height: 1080,
      toolsReady: null,
      videoReady: null,
      phase: { kind: "idle" },
    }),
  );
  vi.clearAllMocks();
});

describe("descargar audio de YouTube", () => {
  it("reconoce los enlaces de YouTube", () => {
    expect(looksLikeYoutubeUrl("https://www.youtube.com/watch?v=abc")).toBe(true);
    expect(looksLikeYoutubeUrl("https://youtu.be/abc")).toBe(true);
    expect(looksLikeYoutubeUrl("https://vimeo.com/123")).toBe(false);
    expect(looksLikeYoutubeUrl("no es un enlace")).toBe(false);
  });

  it("la primera vez prepara las herramientas, descarga en WAV y la añade a la biblioteca", async () => {
    const library = { mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn(async () => undefined) };
    render(<YoutubeModal library={library} />);
    act(() => openYoutubeDownload());
    await waitFor(() => expect(api.youtubeToolsStatus).toHaveBeenCalled());

    fireEvent.change(screen.getByPlaceholderText("https://www.youtube.com/watch?v=…"), {
      target: { value: "https://youtu.be/abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.done");
    expect(api.youtubePrepareTools).toHaveBeenCalled();
    expect(api.youtubeDownloadAudio).toHaveBeenCalledWith("https://youtu.be/abc", true);

    fireEvent.click(screen.getByText("youtube.addToLibrary"));
    await screen.findByText("youtube.added");
    expect(api.importAudioFilesFromPaths).toHaveBeenCalledWith([
      { fileName: "Grande es tu fidelidad [abc].wav", sourcePath: "/cache/youtube/Grande es tu fidelidad [abc].wav" },
    ]);
    expect(library.mergeLibraryAssets).toHaveBeenCalled();
  });

  it("«Separar en pistas» abre la ventana del separador con la canción, sin mandarla aún", async () => {
    const start = vi.fn((_file: Blob, _fileName: string, _title: string, _prefs: unknown) => "sep-1");
    useSeparatorJobs.setState({ start } as never);
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    fireEvent.change(screen.getByPlaceholderText("https://www.youtube.com/watch?v=…"), {
      target: { value: "https://www.youtube.com/watch?v=abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.done");
    fireEvent.click(screen.getByText("youtube.separate"));
    await waitFor(() => expect(useSeparatorStore.getState().open).toBe(true));
    expect(useSeparatorStore.getState().pending?.title).toBe("Grande es tu fidelidad");
    // Primero se prueba la conexión allí: todavía no se ha subido nada.
    expect(start).not.toHaveBeenCalled();
    expect(useYoutubeStore.getState().open).toBe(false);
    act(() => useSeparatorStore.getState().close());
  });

  it("al terminar pregunta en qué carpeta guardarla y la copia allí", async () => {
    dialog.open.mockResolvedValueOnce("/Users/yo/Música");
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    fireEvent.change(screen.getByPlaceholderText("https://www.youtube.com/watch?v=…"), {
      target: { value: "https://youtu.be/abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.savedTo");
    expect(dialog.open).toHaveBeenCalledWith({ directory: true, multiple: false });
    expect(api.youtubeSaveTo).toHaveBeenCalledWith(
      "/cache/youtube/Grande es tu fidelidad [abc].wav",
      "/Users/yo/Música",
    );
  });

  it("se puede minimizar: la descarga sigue y queda lista sin la ventana", async () => {
    let finish: () => void = () => undefined;
    api.youtubeDownloadAudio.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              path: "/cache/youtube/a.wav",
              fileName: "a.wav",
              title: "A",
              converted: true,
            });
        }),
    );
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    fireEvent.change(screen.getByPlaceholderText("https://www.youtube.com/watch?v=…"), {
      target: { value: "https://youtu.be/abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await waitFor(() => expect(api.youtubeDownloadAudio).toHaveBeenCalled());
    fireEvent.click(screen.getAllByLabelText("youtube.minimize")[0]);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => finish());
    await waitFor(() => expect(useYoutubeStore.getState().phase.kind).toBe("done"));
    // Minimizada no salta el selector de carpeta; se pregunta al volver a abrirla.
    expect(dialog.open).not.toHaveBeenCalled();
    act(() => openYoutubeDownload());
    await waitFor(() => expect(dialog.open).toHaveBeenCalledTimes(1));
    expect(screen.getByText("youtube.saveTo")).toBeTruthy();
    // Solo una vez.
    act(() => useYoutubeStore.getState().close());
    act(() => openYoutubeDownload());
    expect(dialog.open).toHaveBeenCalledTimes(1);
  });
});

describe("descargar video de YouTube", () => {
  it("con «Video (MP4)» prepara también ffmpeg, baja el MP4 en la calidad elegida y lo añade a los videos", async () => {
    api.youtubeToolsStatus.mockResolvedValueOnce({ ready: true, ytDlp: true, deno: true, ffmpeg: false } as never);
    api.youtubePrepareTools.mockResolvedValueOnce({ ready: true, ytDlp: true, deno: true, ffmpeg: true } as never);
    const library = { mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn(async () => undefined) };
    render(<YoutubeModal library={library} />);
    act(() => openYoutubeDownload());
    await waitFor(() => expect(api.youtubeToolsStatus).toHaveBeenCalled());
    fireEvent.click(screen.getByText("youtube.videoMp4"));
    await screen.findByText("youtube.firstTimeVideo");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "720" } });
    fireEvent.change(screen.getByPlaceholderText("https://www.youtube.com/watch?v=…"), {
      target: { value: "https://youtu.be/abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.doneVideo");
    expect(api.youtubePrepareTools).toHaveBeenCalledWith(true);
    expect(api.youtubeDownloadVideo).toHaveBeenCalledWith("https://youtu.be/abc", 720);
    expect(api.youtubeDownloadAudio).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("youtube.addToVideos"));
    await screen.findByText("youtube.addedVideo");
    expect(api.importVideoFiles).toHaveBeenCalledWith(["/cache/youtube/Grande es tu fidelidad [abc].mp4"]);
  });
});
