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

  it("si el separador no responde al subir, queda en error con aviso", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const id = useSeparatorJobs.getState().start(new Blob(["x"]), "a.mp3", "A", DEFAULT_SEPARATOR_PREFS);
    await vi.advanceTimersByTimeAsync(0);
    const item = useSeparatorJobs.getState().items.find((candidate) => candidate.localId === id)!;
    expect(item.phase).toBe("error");
    expect(item.errorKind).toBe("network");
    expect(useSeparatorJobs.getState().notice?.kind).toBe("error");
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
