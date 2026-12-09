// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * En el teléfono yt-dlp no corre: la descarga la hace el separador (Modal) y el
 * teléfono recibe el archivo, que luego va a la biblioteca o a los videos igual.
 */
const api = vi.hoisted(() => ({
  isMobileApp: true,
  youtubeToolsStatus: vi.fn(),
  youtubePrepareTools: vi.fn(),
  youtubeDownloadAudio: vi.fn(),
  youtubeDownloadVideo: vi.fn(),
  youtubeDownloadFromSeparator: vi.fn(async (_url: string, fileName: string) => `/data/youtube/${fileName}`),
  youtubeReadFile: vi.fn(),
  youtubeSaveTo: vi.fn(),
  listenToYoutubeProgress: vi.fn(async () => () => undefined),
  importAudioFilesFromPaths: vi.fn(async () => ({ assets: [], skipped: [] })),
  importVideoFiles: vi.fn(async () => ({ assets: [] })),
}));
vi.mock("../desktopApi", () => api);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { openYoutubeDownload, useYoutubeStore, YoutubeModal } from "./YoutubeModal";

const MODAL = "https://gabrielderas29--separador-web.us-east.modal.run";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  localStorage.setItem("libretracks.separator", JSON.stringify({ url: MODAL, token: "cedro-gozo-luz-41" }));
  vi.stubGlobal("fetch", fetchMock);
  let polls = 0;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/v1/info")) return json({ device: "GPU H100", youtube: { enabled: true } });
    if (url.endsWith("/api/v1/youtube") && init?.method === "POST") {
      const form = init.body as FormData;
      expect(form.get("kind")).toBe("video");
      expect(form.get("height")).toBe("1080");
      return json({ id: "y1", status: "queued" });
    }
    if (url.endsWith("/api/v1/youtube/y1")) {
      polls += 1;
      return polls < 2
        ? json({ id: "y1", status: "running", progress: 0.5, title: "Grande es tu fidelidad", error: null })
        : json({ id: "y1", status: "done", progress: 1, title: "Grande es tu fidelidad",
            file_name: "Grande es tu fidelidad.mp4", file_url: "/api/v1/youtube/y1/file", error: null });
    }
    return new Response("{}", { status: 404 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  act(() => useYoutubeStore.setState({ open: false, url: "", video: false, phase: { kind: "idle" } }));
  vi.clearAllMocks();
});

describe("YouTube en el móvil", () => {
  it("lo descarga el separador y el teléfono recibe el video, sin herramientas locales", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    expect(screen.getByText("youtube.mobileHint")).toBeTruthy();
    expect(screen.queryByText("youtube.firstTime")).toBeNull();
    fireEvent.click(screen.getByText("youtube.videoMp4"));
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://youtu.be/abc" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.doneVideo", undefined, { timeout: 5000 });
    vi.useRealTimers();
    expect(api.youtubePrepareTools).not.toHaveBeenCalled();
    expect(api.youtubeDownloadVideo).not.toHaveBeenCalled();
    expect(api.youtubeDownloadFromSeparator).toHaveBeenCalledWith(
      `${MODAL}/api/v1/youtube/y1/file`,
      "Grande es tu fidelidad.mp4",
      "cedro-gozo-luz-41",
    );
    expect(screen.queryByText("youtube.saveTo")).toBeNull();
    fireEvent.click(screen.getByText("youtube.addToVideos"));
    await screen.findByText("youtube.addedVideo");
    expect(api.importVideoFiles).toHaveBeenCalledWith(["/data/youtube/Grande es tu fidelidad.mp4"]);
  });

  it("con un separador viejo (solo YouTube) un enlace de TikTok pide actualizarlo", async () => {
    render(<YoutubeModal library={{ mergeLibraryAssets: vi.fn(), refreshLibraryState: vi.fn() }} />);
    act(() => openYoutubeDownload());
    fireEvent.change(screen.getByPlaceholderText("https://… (YouTube, TikTok, Instagram…)"), {
      target: { value: "https://www.tiktok.com/@iglesia/video/7300000000000000000" },
    });
    fireEvent.click(screen.getByText("youtube.download"));
    await screen.findByText("youtube.onlyYoutube");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/api/v1/youtube"))).toBe(false);
  });
});
