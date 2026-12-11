// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Lo que tiene que cumplirse para el usuario: «Analizar canción» muestra cada
 * grupo (completo y por piezas) con lo que suena marcado; «Separar N pistas»
 * manda solo lo marcado y separa la canción ya subida para el análisis, sin
 * subirla otra vez.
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
const { useSeparatorJobs } = await import("./separatorJobs");
const flow = await import("./separatorFlow");

const groups = [
  {
    key: "bateria",
    label: "Batería",
    level: "fuerte",
    level_db: -8,
    whole: { key: "drums_all", kind: "combined", label: "Batería completa", level: "fuerte", level_db: -8, suggested: false },
    items: [
      { key: "kick", kind: "stem", label: "Bombo", level: "fuerte", level_db: -10, suggested: true },
      { key: "toms", kind: "stem", label: "Toms", level: "casi nada", level_db: -50, suggested: false },
      { key: "overhead_l", kind: "stem", label: "Overhead L", level: "medio", level_db: -20, suggested: false },
    ],
  },
  {
    key: "metales",
    label: "Metales",
    level: "medio",
    level_db: -20,
    whole: { key: "brass", kind: "stem", label: "Metales", level: "medio", level_db: -20, suggested: true },
    items: [{ key: "x_saxophone", kind: "extra", label: "Saxofón", level: "fuerte", level_db: -12, suggested: false }],
  },
];

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/v1/info")) return json({ version: "2.1", device: "GPU Tesla T4", precision: "fp16" });
    if (url.endsWith("/api/v1/analyses") && init?.method === "POST") return json({ id: "a1", status: "queued" });
    if (url.endsWith("/api/v1/analyses/a1")) return json({ id: "a1", status: "done", progress: 1, groups });
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem("libretracks.separator", JSON.stringify({ url: "https://abc.trycloudflare.com", token: "t" }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  act(() => useSeparatorStore.getState().close());
});

describe("elegir pistas antes de separar", () => {
  it("muestra en qué paso va el análisis: preparando y luego analizando con su porcentaje", async () => {
    const answers = [
      json({ id: "a1", status: "queued", progress: 0 }),
      json({ id: "a1", status: "running", progress: 0.4 }),
      json({ id: "a1", status: "done", progress: 1, groups }),
    ];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/v1/info")) return json({ version: "2.1", device: "GPU", precision: "fp16" });
      if (url.endsWith("/api/v1/analyses") && init?.method === "POST") return json({ id: "a1", status: "queued" });
      if (url.endsWith("/api/v1/analyses/a1")) return answers.shift() ?? json({ id: "a1", status: "done", progress: 1, groups });
      return new Response("{}", { status: 404 });
    });
    act(() =>
      useSeparatorStore.getState().showWith({ file: new Blob(["audio"]), fileName: "Justicia.wav", title: "Justicia" }),
    );
    render(<SeparatorModal onImportPackage={() => {}} />);
    await waitFor(() => expect(screen.getByText(/transport\.separator\.connected/)).toBeTruthy());
    fireEvent.click(screen.getByText("transport.separator.analyze"));

    await waitFor(() => expect(screen.getByText(/transport\.separator\.analysisSteps\.preparing$/)).toBeTruthy());
    expect(screen.getByRole("progressbar").className).toContain("is-indeterminate");
    await waitFor(() => expect(screen.getByText(/transport\.separator\.analyzing \{"percent":40\}/)).toBeTruthy(), {
      timeout: 4000,
    });
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
    await waitFor(() => expect(screen.getByText("Bombo")).toBeTruthy(), { timeout: 4000 });
  });

  it("analiza, muestra los grupos y separa solo lo marcado sin volver a subir la canción", async () => {
    const start = vi.fn(() => "sep-1");
    useSeparatorJobs.setState({ start });
    act(() =>
      useSeparatorStore.getState().showWith({ file: new Blob(["audio"]), fileName: "Justicia.mp3", title: "Justicia" }),
    );
    render(<SeparatorModal onImportPackage={() => {}} />);

    await waitFor(() => expect(screen.getByText(/transport\.separator\.connected/)).toBeTruthy());
    fireEvent.click(screen.getByText("transport.separator.analyze"));
    await waitFor(() => expect(screen.getByText("Bombo")).toBeTruthy());

    // Sugeridas: bombo y metales completos; el grupo «Batería completa», los toms y el saxo no.
    const box = (label: string) =>
      screen.getByText((text) => text === label || text.startsWith(`${label} `)).closest("label")!
        .querySelector("input") as HTMLInputElement;
    expect(box("Bombo").checked).toBe(true);
    expect(box("Toms").checked).toBe(false);
    expect(box("Saxofón").checked).toBe(false);

    // El usuario pide además la batería completa, los overheads y el saxo, y quita los metales completos.
    fireEvent.click(box("Batería completa"));
    fireEvent.click(box("Overhead L"));
    fireEvent.click(box("Saxofón"));
    // «Metales» es a la vez el nombre del grupo y su pista completa: la casilla es la de la etiqueta.
    fireEvent.click(
      screen.getAllByText("Metales").map((el) => el.closest("label")).find(Boolean)!.querySelector("input")!,
    );

    fireEvent.click(screen.getByText(/transport\.separator\.startSelected/));
    // Antes de separar, dos preguntas por separado: FLAC sí (marcado), y aquí también mono.
    await waitFor(() => expect(screen.getByText("transport.separator.files.flacQuestion")).toBeTruthy());
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("transport.separator.files.monoYes"));
    fireEvent.click(screen.getByText("transport.separator.start"));
    await waitFor(() => expect(start).toHaveBeenCalled());
    const [, fileName, title, , chosen, files] = start.mock.calls[0] as unknown as [Blob, string, string, unknown, { analysisId: string; selection: unknown }, unknown];
    expect(files).toEqual({ flac: true, mono: true });
    expect(fileName).toBe("Justicia.mp3");
    expect(title).toBe("Justicia");
    expect(chosen).toEqual({
      analysisId: "a1",
      selection: { stems: ["kick", "overhead_l"], combined: ["drums_all"], extras_list: ["x_saxophone"] },
    });
  });

  it("la separación elegida se pide con analysis_id y las pistas, sin el archivo", async () => {
    fetchMock.mockImplementation(async () => json({ id: "j1", status: "queued" }));
    const real = (await vi.importActual<typeof import("./separatorJobs")>("./separatorJobs")).useSeparatorJobs;
    const startReal = real.getInitialState?.().start ?? real.getState().start;
    useSeparatorJobs.setState({ start: startReal });
    useSeparatorJobs.getState().start(new Blob(["audio"]), "Justicia.mp3", "Justicia", flow.DEFAULT_SEPARATOR_PREFS, {
      analysisId: "a1",
      selection: { stems: ["kick"], combined: ["drums_all"], extras_list: [] },
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/v1\/jobs$/);
    const form = init?.body as FormData;
    expect(form.get("analysis_id")).toBe("a1");
    expect(form.get("file")).toBeNull();
    expect(form.get("preset")).toBe("libretracks");
    expect(JSON.parse(String(form.get("options")))).toMatchObject({ stems: ["kick"], combined: ["drums_all"], title: "Justicia" });
  });
});

describe("lógica de la selección", () => {
  it("separa lo marcado en pistas, grupos completos y extras", () => {
    const checks = flow.suggestedChecks(groups as never);
    expect(checks).toEqual({ drums_all: false, kick: true, toms: false, overhead_l: false, brass: true, x_saxophone: false });
    expect(flow.selectionFromChecks(groups as never, { ...checks, drums_all: true, x_saxophone: true })).toEqual({
      stems: ["kick", "brass"],
      combined: ["drums_all"],
      extras_list: ["x_saxophone"],
    });
    expect(flow.levelKey("casi nada")).toBe("none");
    expect(flow.readSeparatorPrefs().choose).toBe(true);
  });
});
