// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Unir un video con el audio editado aparte: elegir los dos, la carpeta, y listo. */
const api = vi.hoisted(() => ({
  youtubeToolsStatus: vi.fn(async () => ({ ready: true, ytDlp: true, deno: true, ffmpeg: false })),
  youtubePrepareTools: vi.fn(async () => ({ ready: true, ytDlp: true, deno: true, ffmpeg: true })),
  mediaMergeVideoAudio: vi.fn(async () => "/Videos/Canción (audio nuevo).mp4"),
  listenToMergeProgress: vi.fn(async () => () => undefined),
}));
vi.mock("../desktopApi", () => api);
const dialog = vi.hoisted(() => ({ open: vi.fn(async (_options?: unknown): Promise<string | null> => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { MediaMergeModal, openMediaMerge, useMediaMergeStore } from "./MediaMergeModal";

afterEach(() => {
  cleanup();
  act(() => useMediaMergeStore.setState({ open: false }));
  vi.clearAllMocks();
});

describe("unir video y audio", () => {
  it("elige video y audio, prepara ffmpeg si falta y guarda el MP4 en la carpeta elegida", async () => {
    render(<MediaMergeModal />);
    act(() => openMediaMerge());
    const merge = screen.getByText("mediaMerge.mergeAndSave") as HTMLButtonElement;
    expect(merge.disabled).toBe(true);
    dialog.open.mockResolvedValueOnce("/Videos/Canción.mp4");
    fireEvent.click(screen.getByText("mediaMerge.chooseVideo"));
    await screen.findByText("Canción.mp4");
    dialog.open.mockResolvedValueOnce("/Audio/Canción master.wav");
    fireEvent.click(screen.getByText("mediaMerge.chooseAudio"));
    await screen.findByText("Canción master.wav");
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "-120" } });
    dialog.open.mockResolvedValueOnce("/Videos");
    fireEvent.click(merge);
    await screen.findByText("mediaMerge.done");
    expect(api.youtubePrepareTools).toHaveBeenCalledWith(true);
    expect(api.mediaMergeVideoAudio).toHaveBeenCalledWith({
      video: "/Videos/Canción.mp4",
      audio: "/Audio/Canción master.wav",
      dir: "/Videos",
      offsetSeconds: -0.12,
      mode: "replace",
    });
  });
});
