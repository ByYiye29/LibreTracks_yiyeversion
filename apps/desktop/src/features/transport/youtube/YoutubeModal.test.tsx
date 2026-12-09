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
  youtubeDownloadVerified: vi.fn(async () => ({
    path: "/cache/youtube/Alabanza [7300].wav",
    fileName: "Alabanza [7300].wav",
    title: "Alabanza",
    converted: true,
  })),
}));
vi.mock("../desktopApi", () => api);
const dialog = vi.hoisted(() => ({ open: vi.fn(async (_options?: unknown): Promise<string | null> => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { looksLikeMediaUrl, looksLikeYoutubeUrl, openYoutubeDownload, useYoutubeStore, YoutubeModal } from "./YoutubeModal";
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
      browser: "",
      toolsChecked: false,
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
    expect(looksLikeMediaUrl("https://www.tiktok.com/@iglesia/video/7300000000000000000")).toBe(true);
    expect(looksLikeMediaUrl("https://www.instagram.com/reel/Cabc123/")).toBe(true);
    expect(looksLikeMediaUrl("https://vimeo.com/123")).toBe(true);
    expect(looksLikeMediaUrl("https://youtu.be/abc")).toBe(true);
    expect(looksLikeMediaUrl("http://localhost:3000/a")).toBe(false);
    expect(looksLikeMediaUrl("http://192.168.1.5/a")).toBe(false);
    expect(looksLikeMediaUrl("file:///etc/passwd")).toBe(false);
    expect(looksLikeMediaUrl("no es un enlace")).toBe(false);
  });

  it("la primera vez prepara las herramientas, descarga en WAV y la añade a la biblioteca", async () => {
    const library = { mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn(async () => undefined) };
    render(<YoutubeModal library={library} />);
    act(() => openYoutubeDownload());
    await waitFor(() => expect(api.youtubeToolsStatus).toHaveBeenCalled());

    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://youtu.be/abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.done");
    expect(api.youtubePrepareTools).toHaveBeenCalled();
    expect(api.youtubeDownloadAudio).toHaveBeenCalledWith("https://youtu.be/abc", true, null);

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
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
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
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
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

  it("baja de Instagram con la sesión del navegador elegido; si pide sesión, lo explica", async () => {
    api.youtubeDownloadAudio.mockRejectedValueOnce(new Error("login required: ERROR: [Instagram] x: login required"));
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://www.instagram.com/reel/Cabc123/" },
    });
    fireEvent.change(screen.getByDisplayValue("youtube.browsers.none"), { target: { value: "firefox" } });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.loginRequired");
    expect(api.youtubeDownloadAudio).toHaveBeenCalledWith("https://www.instagram.com/reel/Cabc123/", true, "firefox");
  });

  it("si la red bloquea la descarga (403), lo explica", async () => {
    api.youtubeDownloadAudio.mockRejectedValueOnce(
      new Error("yt-dlp failed: ERROR: [TikTok] 1: Unable to download webpage: HTTP Error 403: Forbidden"),
    );
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://www.tiktok.com/@x/video/1" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.blocked");
    expect(screen.getByText("youtube.verifyHint")).toBeTruthy();
  });

  it("TikTok: «Abrir en ventana y verificar» descarga con la sesión de esa ventana", async () => {
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    expect(screen.queryByText("youtube.verifyButton")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://www.tiktok.com/@iglesia/video/7300" },
    });
    fireEvent.click(screen.getByText("youtube.verifyButton"));
    await screen.findByText("youtube.separate");
    expect(api.youtubeDownloadVerified).toHaveBeenCalledWith("https://www.tiktok.com/@iglesia/video/7300", false, true, 1080);
    expect(api.youtubeDownloadAudio).not.toHaveBeenCalled();
  });

  it("si se cierra la ventana sin verificar, lo dice", async () => {
    api.youtubeDownloadVerified.mockRejectedValueOnce(new Error("verification cancelled"));
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://vm.tiktok.com/ZMabc/" },
    });
    fireEvent.click(screen.getByText("youtube.verifyButton"));
    await screen.findByText("youtube.verifyCancelled");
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
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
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
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "720" } });
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://youtu.be/abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.doneVideo");
    expect(api.youtubePrepareTools).toHaveBeenCalledWith(true);
    expect(api.youtubeDownloadVideo).toHaveBeenCalledWith("https://youtu.be/abc", 720, null);
    expect(api.youtubeDownloadAudio).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("youtube.addToVideos"));
    await screen.findByText("youtube.addedVideo");
    expect(api.importVideoFiles).toHaveBeenCalledWith(["/cache/youtube/Grande es tu fidelidad [abc].mp4"]);
  });
});
