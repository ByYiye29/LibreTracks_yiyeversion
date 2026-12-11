// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SEPARATOR_PREFS } from "./separatorFlow";
import { useSeparatorJobs } from "./separatorJobs";
import { audibleGain, initialMix } from "./SeparatorPreview";

const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

const job = (status: string, progress: number) => ({
  id: "j1",
  title: "Grande es tu fidelidad",
  status,
  progress,
  queue_position: 0,
  stages: [{ key: "vocals", label: "Extrayendo voces", status: status === "done" ? "done" : "running", progress }],
  error: null,
  stems: status === "done" ? [{ key: "vocals", label: "Voz", group: "vocals", preview_url: "/api/v1/jobs/j1/stems/vocals.mp3", peaks_url: "/api/v1/jobs/j1/stems/vocals.json" }] : [],
});

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  useSeparatorJobs.setState({ items: [], previewId: null, notice: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("separación en segundo plano", () => {
  it("sube, sigue el progreso sin ventana y avisa al terminar", async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: "j1", status: "queued" }))
      .mockResolvedValueOnce(json(job("running", 0.4)))
      .mockResolvedValueOnce(json(job("done", 1)));

    const id = useSeparatorJobs
      .getState()
      .start(new Blob(["x"]), "Grande es tu fidelidad.mp3", "", DEFAULT_SEPARATOR_PREFS);
    expect(useSeparatorJobs.getState().items[0].phase).toBe("uploading");

    await vi.advanceTimersByTimeAsync(0);
    let item = useSeparatorJobs.getState().items.find((candidate) => candidate.localId === id)!;
    expect(item.phase).toBe("processing");
    expect(item.job?.progress).toBe(0.4);
    // Se guarda para retomarla si se cierra la app.
    expect(localStorage.getItem("libretracks.separator.jobs")).toContain("j1");

    await vi.advanceTimersByTimeAsync(2000);
    item = useSeparatorJobs.getState().items.find((candidate) => candidate.localId === id)!;
    expect(item.phase).toBe("ready");
    expect(item.title).toBe("Grande es tu fidelidad");
    expect(useSeparatorJobs.getState().notice).toEqual({ localId: id, title: "Grande es tu fidelidad", kind: "ready" });
  });

  it("si el separador no responde al subir, lo reintenta y luego queda en error con aviso", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const id = useSeparatorJobs.getState().start(new Blob(["x"]), "a.mp3", "A", DEFAULT_SEPARATOR_PREFS);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSeparatorJobs.getState().items.find((candidate) => candidate.localId === id)!.phase).toBe("uploading");
    // 3 intentos: esperas de 2 s y 4 s entre ellos.
    await vi.advanceTimersByTimeAsync(6000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const item = useSeparatorJobs.getState().items.find((candidate) => candidate.localId === id)!;
    expect(item.phase).toBe("error");
    expect(item.errorKind).toBe("network");
    expect(useSeparatorJobs.getState().notice?.kind).toBe("error");
  });

  it("«Detener» durante la subida la corta y, si el servidor ya la tenía, la cancela allí", async () => {
    let resolveUpload: (response: Response) => void = () => {};
    let uploadSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url, init) => {
      uploadSignal = (init as RequestInit).signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveUpload = resolve;
      });
    });
    fetchMock.mockResolvedValue(json({ ok: true }));
    const id = useSeparatorJobs.getState().start(new Blob(["x"]), "a.mp3", "A", DEFAULT_SEPARATOR_PREFS);
    await useSeparatorJobs.getState().cancel(id);
    expect(uploadSignal?.aborted).toBe(true);
    expect(useSeparatorJobs.getState().items[0].phase).toBe("canceled");
    // El servidor contesta igual (la subida ya había llegado): se cancela allí
    // y no empieza a seguirse.
    resolveUpload(json({ id: "j9", status: "queued" }));
    await vi.advanceTimersByTimeAsync(5000);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.endsWith("/jobs/j9/cancel"))).toBe(true);
    expect(urls.some((url) => url.endsWith("/jobs/j9"))).toBe(false);
    expect(useSeparatorJobs.getState().items[0].phase).toBe("canceled");
    expect(useSeparatorJobs.getState().notice).toBeNull();
  });

  it("«Detener» mientras se separa deja de seguirla al momento y la cancela en el servidor", async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: "j1", status: "queued" }))
      .mockResolvedValueOnce(json(job("running", 0.4)))
      .mockResolvedValue(json(job("done", 1)));
    const id = useSeparatorJobs.getState().start(new Blob(["x"]), "a.mp3", "A", DEFAULT_SEPARATOR_PREFS);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSeparatorJobs.getState().items[0].phase).toBe("processing");
    await useSeparatorJobs.getState().cancel(id);
    expect(useSeparatorJobs.getState().items[0].phase).toBe("canceled");
    await vi.advanceTimersByTimeAsync(10000);
    // Aunque el servidor dijera «done», no revive ni avisa.
    expect(useSeparatorJobs.getState().items[0].phase).toBe("canceled");
    expect(useSeparatorJobs.getState().notice).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/jobs/j1/cancel"))).toBe(true);
    expect(localStorage.getItem("libretracks.separator.jobs")).not.toContain("j1");
  });
});

describe("mezcla de la vista previa", () => {
  it("las combinadas y los extras empiezan silenciados; las mudas, fuera", () => {
    const base = { label: "x", group: "g", preview_url: "", peaks_url: "" };
    expect(initialMix({ ...base, key: "vocals", kind: "stem" }).muted).toBe(false);
    expect(initialMix({ ...base, key: "drums", kind: "combined" }).muted).toBe(true);
    expect(initialMix({ ...base, key: "sax", kind: "extra", silent: true }).include).toBe(false);
  });

  it("solo y mute deciden lo que suena", () => {
    const on = { include: true, muted: false, solo: false, volume: 0.8 };
    expect(audibleGain(on, false)).toBe(0.8);
    expect(audibleGain(on, true)).toBe(0);
    expect(audibleGain({ ...on, solo: true }, true)).toBe(0.8);
    expect(audibleGain({ ...on, muted: true }, false)).toBe(0);
    expect(audibleGain({ ...on, include: false }, false)).toBe(0);
  });
});
