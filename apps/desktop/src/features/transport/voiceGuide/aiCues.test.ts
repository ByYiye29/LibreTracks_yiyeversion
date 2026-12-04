import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * «Crear anuncio personalizado IA»: se pide al separador con la conexión de
 * «Separar canción en pistas», se sigue hasta que termina y el WAV se guarda en
 * la carpeta de anuncios (lo hace el backend). Si el separador no está o no crea
 * anuncios, el error dice cuál de las dos cosas pasa.
 */
const separatorSaveAiVoiceCue = vi.fn(async (_url: string, text: string, _token?: string) => ({
  name: "ia_todos_arriba",
  label: text,
  ai: true,
}));
vi.mock("../desktopApi", () => ({
  separatorSaveAiVoiceCue: (url: string, text: string, token?: string) => separatorSaveAiVoiceCue(url, text, token),
}));

const { createAiVoiceCue, AiCueError } = await import("./aiCues");

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("libretracks.separator", JSON.stringify({ url: "https://abc.trycloudflare.com/", token: "t" }));
  fetchMock.mockReset();
  separatorSaveAiVoiceCue.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("anuncios IA", () => {
  it("pide el anuncio, sigue su avance y lo guarda con los demás", async () => {
    let polls = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/v1/info")) return json({ voice_cues: { enabled: true, languages: ["es", "en"], max_chars: 80 } });
      if (url.endsWith("/api/v1/voice-cues") && init?.method === "POST") {
        const form = init.body as FormData;
        expect(form.get("text")).toBe("Todos arriba");
        expect(form.get("lang")).toBe("es");
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer t");
        return json({ id: "v1", status: "queued" });
      }
      if (url.endsWith("/api/v1/voice-cues/v1")) {
        polls += 1;
        return polls < 2
          ? json({ id: "v1", status: "running", progress: 0.4, stage: "Generando toma 2 de 4", error: null })
          : json({ id: "v1", status: "done", progress: 1, error: null, audio_url: "/api/v1/voice-cues/v1/audio.wav" });
      }
      return new Response("{}", { status: 404 });
    });
    const progress = vi.fn();
    const cue = await createAiVoiceCue("  Todos   arriba ", "es", progress, undefined, 1);
    expect(progress).toHaveBeenCalledWith({ progress: 0.4, stage: "Generando toma 2 de 4" });
    expect(separatorSaveAiVoiceCue).toHaveBeenCalledWith(
      "https://abc.trycloudflare.com/api/v1/voice-cues/v1/audio.wav",
      "Todos arriba",
      "t",
    );
    expect(cue).toEqual({ name: "ia_todos_arriba", label: "Todos arriba", ai: true });
  });

  it("si el separador conectado no crea anuncios, lo dice", async () => {
    fetchMock.mockImplementation(async () => json({ version: "2.1" }));
    await expect(createAiVoiceCue("Coro", "es")).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("sin separador, error de conexión", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const error = await createAiVoiceCue("Coro", "es").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiCueError);
    expect((error as InstanceType<typeof AiCueError>).kind).toBe("offline");
    expect(separatorSaveAiVoiceCue).not.toHaveBeenCalled();
  });
});
