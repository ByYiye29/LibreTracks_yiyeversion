import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_APP_SETTINGS, type AppSettings } from "@libretracks/shared/models";
import {
  readSeparatorPrefs,
  withKaggleAddress,
  withModalKey,
  withServer,
  writeSeparatorPrefs,
} from "../separator/separatorFlow";
import { VoiceGuidePopover } from "./VoiceGuidePopover";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}));

const createAiVoiceCue = vi.fn(async (text: string, _lang: string) => ({ name: "ia_todos_arriba", label: text, ai: true }));
const testAiCueConnection = vi.fn(async () => ({ state: "ok", device: "GPU Tesla T4" }));
const saveAiCueConnection = vi.fn((server: "modal" | "kaggle", value: string) => {
  // Como la de verdad: cada conexión guardada aparte (separatorFlow).
  const prefs = withServer(readSeparatorPrefs(), server);
  const next = server === "modal" ? withModalKey(prefs, value) : withKaggleAddress(prefs, value);
  writeSeparatorPrefs(next);
  return { url: next.url, token: next.token, server };
});
vi.mock("../voiceGuide/aiCues", () => ({
  AI_CUE_MAX_CHARS: 80,
  VOICE_AI_KAGGLE_URL: "https://www.kaggle.com/voz-ia",
  AiCueError: class extends Error {},
  createAiVoiceCue: (text: string, lang: string) => createAiVoiceCue(text, lang),
  testAiCueConnection: () => testAiCueConnection(),
  saveAiCueConnection: (server: "modal" | "kaggle", value: string) => saveAiCueConnection(server, value),
}));
const openUrl = vi.fn(async (_url: string) => undefined);
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: (url: string) => openUrl(url) }));

vi.mock("./PopoverShell", () => ({
  PopoverShell: ({ children }: { children: React.ReactNode }) => children,
}));

function renderPopover(settings: Partial<AppSettings>, onChange = vi.fn()) {
  render(
    <VoiceGuidePopover
      open
      anchorRef={createRef<HTMLButtonElement>()}
      settings={{ ...DEFAULT_APP_SETTINGS, voiceGuideEnabled: true, ...settings }}
      routeOptions={[]}
      onClose={vi.fn()}
      onChange={onChange}
      onVolumeDraftChange={vi.fn()}
      onCommitVolume={vi.fn()}
    />,
  );
  return onChange;
}

const styleSelect = () =>
  screen.getByRole("combobox", {
    name: "transport.settingsModal.voiceGuideCountStyle",
  }) as HTMLSelectElement;

describe("VoiceGuidePopover count style", () => {
  it("defaults to the plain 1-2-3-4 count", () => {
    renderPopover({});
    expect(styleSelect().value).toBe("full");
    expect(
      Array.from(styleSelect().options).map((option) => option.value),
    ).toEqual(["full", "halfThenFull", "halfTime"]);
  });

  it("sends the chosen style as a settings patch", () => {
    const onChange = renderPopover({});
    fireEvent.change(styleSelect(), { target: { value: "halfThenFull" } });
    expect(onChange).toHaveBeenCalledWith({ voiceGuideCountStyle: "halfThenFull" });
  });

  it("is disabled while the count-in is off (the style would change nothing)", () => {
    renderPopover({ voiceGuideCountInEnabled: false });
    expect(styleSelect().disabled).toBe(true);
  });
});

describe("VoiceGuidePopover only on jumps", () => {
  it("sends the toggle as a settings patch", () => {
    const onChange = renderPopover({});
    fireEvent.click(screen.getByLabelText("transport.settingsModal.voiceGuideJumpsOnly"));
    expect(onChange).toHaveBeenCalledWith({ voiceGuideJumpsOnly: true });
  });

  it("counts the songs without a guide track and reopens the prompt", async () => {
    const { useSongStore } = await import("../songStore");
    const { useGuideTrackPromptStore } = await import("../voiceGuide/guideTrackPrompt");
    useSongStore.setState({
      song: {
        regions: [
          { id: "r1", hasGuideTrack: false },
          { id: "r2", hasGuideTrack: true },
        ],
      } as never,
    });
    useGuideTrackPromptStore.setState({ dismissed: ["r1"], forced: false });
    renderPopover({ voiceGuideJumpsOnly: true });
    expect(screen.getByText("transport.settingsModal.voiceGuideMissingGuide")).toBeTruthy();
    fireEvent.click(screen.getByText("transport.settingsModal.voiceGuideMissingGuideChoose"));
    expect(useGuideTrackPromptStore.getState()).toMatchObject({ dismissed: [], forced: true });
    useSongStore.setState({ song: null });
  });
});

describe("VoiceGuidePopover anuncio personalizado IA", () => {
  it("el botón ＋ abre el cuadro, crea el anuncio en el idioma de la voz guía y avisa que se guardó", async () => {
    renderPopover({ voiceGuideLanguage: "es" });
    expect(screen.queryByLabelText("transport.aiCues.prompt")).toBeNull();
    fireEvent.click(screen.getByText("transport.aiCues.create"));
    const input = screen.getByLabelText("transport.aiCues.prompt");
    expect((screen.getByText("transport.aiCues.submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "Todos arriba" } });
    fireEvent.click(screen.getByText("transport.aiCues.submit"));
    await waitFor(() => expect(screen.getByText("transport.aiCues.saved")).toBeTruthy());
    expect(createAiVoiceCue).toHaveBeenCalledWith("Todos arriba", "es");
    expect((input as HTMLInputElement).value).toBe("");
  });
});

describe("VoiceGuidePopover conexión con el notebook de voz IA", () => {
  it("Modal ya viene puesto: sin clave la pide (sin encender nada) y con clave conecta", async () => {
    localStorage.clear();
    testAiCueConnection.mockClear();
    renderPopover({});
    fireEvent.click(screen.getByText("transport.aiCues.create"));
    expect(screen.queryByLabelText("transport.separator.kaggleLink")).toBeNull();
    expect(testAiCueConnection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("transport.aiCues.test"));
    await waitFor(() => expect(screen.getByText("transport.separator.needKey")).toBeTruthy());
    expect(testAiCueConnection).not.toHaveBeenCalled();
    const key = screen.getByLabelText("transport.separator.token") as HTMLInputElement;
    fireEvent.change(key, { target: { value: "cedro-gozo-luz-41" } });
    fireEvent.keyDown(key, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("transport.aiCues.connectedOk")).toBeTruthy());
    expect(saveAiCueConnection).toHaveBeenLastCalledWith("modal", "cedro-gozo-luz-41");
    expect(readSeparatorPrefs()).toMatchObject({ server: "modal", url: expect.stringMatching(/\.modal\.run$/) });
  });

  it("Kaggle va aparte: su botón y su enlace, sin tocar la clave de Modal", async () => {
    localStorage.clear();
    writeSeparatorPrefs(withModalKey(readSeparatorPrefs(), "cedro-gozo-luz-41"));
    testAiCueConnection.mockClear();
    renderPopover({});
    fireEvent.click(screen.getByText("transport.aiCues.create"));
    fireEvent.click(screen.getByText("transport.separator.serverKaggle"));
    fireEvent.click(screen.getByText("transport.aiCues.openKaggle"));
    expect(openUrl).toHaveBeenCalledWith("https://www.kaggle.com/voz-ia");
    const link = screen.getByLabelText("transport.separator.kaggleLink") as HTMLInputElement;
    fireEvent.paste(link, { clipboardData: { getData: () => "https://abc.trycloudflare.com/?token=s3" } });
    await waitFor(() => expect(saveAiCueConnection).toHaveBeenLastCalledWith("kaggle", "https://abc.trycloudflare.com/?token=s3"));
    expect(readSeparatorPrefs()).toMatchObject({
      server: "kaggle",
      url: "https://abc.trycloudflare.com",
      token: "s3",
      modalToken: "cedro-gozo-luz-41",
    });
  });
});
