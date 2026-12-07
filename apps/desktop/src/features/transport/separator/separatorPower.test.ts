import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Modal se enciende con la primera petición y se apaga a pedido: LibreTracks espera
 * mientras enciende (avisando los segundos), y al terminar pregunta si apagarlo,
 * pero no si aún queda algo pendiente con ese separador.
 */
const { wakeSeparator, releaseSeparator, stopSeparator, keepSeparatorOn, useSeparatorPower, resetSeparatorPower, isModalAddress } =
  await import("./separatorPower");
const { useSeparatorJobs } = await import("./separatorJobs");

const MODAL = "https://yo--separador-web.modal.run";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  resetSeparatorPower();
  useSeparatorJobs.setState({ items: [] });
});
afterEach(() => vi.unstubAllGlobals());

const item = (phase: string, url = MODAL) =>
  ({ localId: `l-${phase}`, jobId: "j", title: "T", url, token: "t", phase, job: null, error: null, errorKind: null, createdAt: 0 }) as never;

describe("encender", () => {
  it("con Modal apagado reintenta mientras enciende y avisa los segundos", async () => {
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      return calls < 3 ? json({ detail: "booting" }, 503) : json({ device: "GPU H100", version: "2" });
    });
    const waiting = vi.fn();
    const info = await wakeSeparator(MODAL, "t", waiting, undefined, 1);
    expect(info.device).toBe("GPU H100");
    expect(calls).toBe(3);
    expect(waiting).toHaveBeenCalled();
  });

  it("Kaggle o una dirección local no se reintenta: el error se ve enseguida", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(wakeSeparator("https://abc.trycloudflare.com", "t", undefined, undefined, 1)).rejects.toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isModalAddress("http://localhost:8000")).toBe(false);
  });
});

describe("apagar al quedar libre", () => {
  it("pregunta solo si no queda nada pendiente con ese separador", () => {
    useSeparatorJobs.setState({ items: [item("importing"), item("ready")] });
    releaseSeparator(MODAL, "t", "l-importing");
    expect(useSeparatorPower.getState().idle).toBeNull();
    useSeparatorJobs.setState({ items: [item("importing"), item("imported")] });
    releaseSeparator(MODAL, "t", "l-importing");
    expect(useSeparatorPower.getState().idle?.url).toBe(MODAL);
  });

  it("Kaggle no pregunta (allí no se paga por minuto)", () => {
    releaseSeparator("https://abc.trycloudflare.com", "t");
    expect(useSeparatorPower.getState().idle).toBeNull();
  });

  it("«Apagar» se lo pide al separador; «Mantener encendido» quita el aviso y lo despierta", async () => {
    fetchMock.mockImplementation(async (input, init) =>
      String(input).endsWith("/api/v1/shutdown") && init?.method === "POST" ? json({ stopping: true }) : json({}),
    );
    releaseSeparator(MODAL, "t");
    expect(await stopSeparator(MODAL, "t")).toBe("stopping");
    expect(useSeparatorPower.getState().idle).toBeNull();
    releaseSeparator(MODAL, "t");
    keepSeparatorOn(MODAL, "t");
    expect(useSeparatorPower.getState().idle).toBeNull();
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toMatch(/\/api\/v1\/info$/);
  });

  it("si tiene algo en marcha no se apaga", async () => {
    fetchMock.mockResolvedValue(json({ stopping: false, reason: "busy" }));
    expect(await stopSeparator(MODAL, "t")).toBe("busy");
  });
});
