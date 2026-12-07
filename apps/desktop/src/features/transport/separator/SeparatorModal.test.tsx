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

function addressInput() {
  return screen.getByPlaceholderText(flowDefaultUrl) as HTMLInputElement;
}

describe("SeparatorModal", () => {
  it("connects by itself when the Colab link is pasted", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ version: "2.1", device: "cuda", precision: "fp16", auth_required: true }), {
        status: 200,
      }),
    );
    render(<SeparatorModal onImportPackage={() => {}} />);
    // Nothing saved yet: no automatic check against localhost on open.
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.paste(addressInput(), {
      clipboardData: { getData: () => " https://abc-def.trycloudflare.com/?token=s3cret " },
    });

    await waitFor(() => expect(screen.getByText(/transport\.separator\.connected/)).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://abc-def.trycloudflare.com/api/v1/info");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer s3cret");
    expect(addressInput().value).toBe("https://abc-def.trycloudflare.com");
    expect(readSeparatorPrefs()).toMatchObject({ url: "https://abc-def.trycloudflare.com", token: "s3cret" });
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
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(useSeparatorStore.getState().pending).toBeNull();
  });

  it("ofrece Modal y Kaggle", () => {
    render(<SeparatorModal onImportPackage={() => {}} />);
    expect(screen.getByText("transport.separator.openModal")).toBeTruthy();
    expect(screen.getByText("transport.separator.openKaggle")).toBeTruthy();
  });
});
