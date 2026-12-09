// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What must hold from the user's side: pasting the link Colab prints is all it
 * takes — the window keeps the address and key and connects by itself; and a
 * Colab session that has ended says so instead of a generic network error.
 */
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

const { SeparatorModal } = await import("./SeparatorModal");
const { useSeparatorStore } = await import("./separatorStore");
const { readSeparatorPrefs, DEFAULT_SEPARATOR_URL: flowDefaultUrl } = await import("./separatorFlow");

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  useSeparatorStore.getState().show();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useSeparatorStore.getState().close();
});

const OK_INFO = { version: "2.1", device: "cuda", precision: "fp16", auth_required: true };

function addressInput() {
  return screen.getByPlaceholderText("https://….trycloudflare.com/?token=…") as HTMLInputElement;
}

describe("SeparatorModal", () => {
  it("Modal viene puesto: solo con la clave se conecta a la dirección fija", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(OK_INFO), { status: 200 }));
    render(<SeparatorModal onImportPackage={() => {}} />);
    // Sin clave no se enciende nada al abrir.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText("https://….trycloudflare.com/?token=…")).toBeNull();
    const key = screen.getByPlaceholderText("transport.separator.tokenPlaceholder") as HTMLInputElement;
    fireEvent.change(key, { target: { value: "cedro-gozo-luz-41" } });
    fireEvent.blur(key);
    await waitFor(() => expect(screen.getByText(/transport\.separator\.connected/)).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${flowDefaultUrl}/api/v1/info`);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer cedro-gozo-luz-41");
    expect(readSeparatorPrefs()).toMatchObject({ server: "modal", url: flowDefaultUrl, modalToken: "cedro-gozo-luz-41" });
  });

  it("connects by itself when the Kaggle link is pasted, keeping the Modal key apart", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(OK_INFO), { status: 200 }));
    localStorage.setItem("libretracks.separator", JSON.stringify({ server: "modal", modalToken: "" }));
    render(<SeparatorModal onImportPackage={() => {}} />);
    fireEvent.click(screen.getByText("transport.separator.serverKaggle"));
    // Kaggle sin enlace todavía: no se prueba nada.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("transport.separator.openKaggle")).toBeTruthy();

    fireEvent.paste(addressInput(), {
      clipboardData: { getData: () => " https://abc-def.trycloudflare.com/?token=s3cret " },
    });

    await waitFor(() => expect(screen.getByText(/transport\.separator\.connected/)).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://abc-def.trycloudflare.com/api/v1/info");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer s3cret");
    expect(addressInput().value).toBe("https://abc-def.trycloudflare.com");
    expect(readSeparatorPrefs()).toMatchObject({
      server: "kaggle",
      url: "https://abc-def.trycloudflare.com",
      token: "s3cret",
      modalToken: "",
    });
    // Volver a Modal: su dirección fija, sin perder el enlace de Kaggle.
    fireEvent.click(screen.getByText("transport.separator.serverModal"));
    expect(readSeparatorPrefs()).toMatchObject({ server: "modal", url: flowDefaultUrl, kaggleUrl: "https://abc-def.trycloudflare.com" });
  });

  it("checks a saved Colab link on open and says when the session has ended", async () => {
    localStorage.setItem(
      "libretracks.separator",
      JSON.stringify({ url: "https://old-one.trycloudflare.com", token: "t" }),
    );
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<SeparatorModal onImportPackage={() => {}} />);

    await waitFor(() => expect(screen.getByText("transport.separator.errors.colabGone")).toBeTruthy());
    expect(fetchMock.mock.calls[0][0]).toBe("https://old-one.trycloudflare.com/api/v1/info");
  });

  it("una canción que llega de YouTube abre ya elegida, prueba la conexión y solo se manda si conecta", async () => {
    const { useSeparatorJobs } = await import("./separatorJobs");
    const start = vi.fn(() => "sep-1");
    useSeparatorJobs.setState({ start } as never);
    // Sin elegir pistas: «Separar» manda la canción directamente con el preset.
    localStorage.setItem(
      "libretracks.separator",
      JSON.stringify({ url: "https://x.trycloudflare.com", token: "t", choose: false }),
    );
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    useSeparatorStore.getState().showWith({ file: new Blob(["abc"]), fileName: "Canción [x].wav", title: "Canción" });
    render(<SeparatorModal onImportPackage={() => {}} />);
    expect(screen.getByText(/Canción \[x\]\.wav/)).toBeTruthy();
    expect((screen.getByDisplayValue("Canción") as HTMLInputElement).value).toBe("Canción");
    // Al abrir se prueba la conexión: falla, y «Separar» vuelve a probar antes de subir.
    await waitFor(() => expect(screen.getByText("transport.separator.errors.colabGone")).toBeTruthy());
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.click(screen.getByText("transport.separator.start"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(start).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ version: "2.1", device: "cuda", precision: "fp16", auth_required: true }), {
        status: 200,
      }),
    );
    fireEvent.click(screen.getByText("transport.separator.start"));
    // Conecta: antes de mandar, las dos preguntas (FLAC sí y mono no, marcados de entrada).
    await waitFor(() => expect(screen.getByText("transport.separator.files.monoQuestion")).toBeTruthy());
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("transport.separator.files.remember"));
    fireEvent.click(screen.getByText("transport.separator.start"));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect((start.mock.calls[0] as unknown[])[5]).toEqual({ flac: true, mono: false });
    expect(useSeparatorStore.getState().pending).toBeNull();
    // «Recordar»: la próxima vez ya no pregunta.
    expect(readSeparatorPrefs()).toMatchObject({ flac: "yes", mono: "no" });
  });

  it("FLAC y mono se preguntan por separado: sin preguntar lo que ya está decidido", async () => {
    const { useSeparatorJobs } = await import("./separatorJobs");
    const start = vi.fn(() => "sep-2");
    useSeparatorJobs.setState({ start } as never);
    localStorage.setItem(
      "libretracks.separator",
      JSON.stringify({ server: "kaggle", kaggleUrl: "https://x.trycloudflare.com", kaggleToken: "t", choose: false, flac: "yes", mono: "ask" }),
    );
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ version: "2.1", device: "cuda" }), { status: 200 }));
    useSeparatorStore.getState().showWith({ file: new Blob(["abc"]), fileName: "a.wav", title: "A" });
    render(<SeparatorModal onImportPackage={() => {}} />);
    await waitFor(() => expect(screen.getByText(/transport\.separator\.connected/)).toBeTruthy());
    fireEvent.click(screen.getByText("transport.separator.start"));
    await waitFor(() => expect(screen.getByText("transport.separator.files.monoQuestion")).toBeTruthy());
    expect(screen.queryByText("transport.separator.files.flacQuestion")).toBeNull();
    fireEvent.click(screen.getByText("transport.separator.start"));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect((start.mock.calls[0] as unknown[])[5]).toEqual({ flac: true, mono: false });
  });

  it("ofrece Modal y Kaggle como conexiones aparte", () => {
    render(<SeparatorModal onImportPackage={() => {}} />);
    expect(screen.getByText("transport.separator.serverModal")).toBeTruthy();
    expect(screen.getByText("transport.separator.serverKaggle")).toBeTruthy();
  });
});
