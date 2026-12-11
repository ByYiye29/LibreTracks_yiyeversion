import { afterEach, describe, expect, it, vi } from "vitest";

import { postWithProgress, SeparatorClient, SeparatorError } from "./separatorClient";

/** XMLHttpRequest de mentira: sube en dos trozos y responde lo que se le diga. */
function fakeXhr(reply: { status: number; body: string } | "network") {
  const sent: { url: string; headers: Record<string, string> }[] = [];
  class FakeXhr {
    status = 0;
    responseText = "";
    upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    private url = "";
    private headers: Record<string, string> = {};
    open(_method: string, url: string) {
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    abort() {
      this.onabort?.();
    }
    send() {
      sent.push({ url: this.url, headers: this.headers });
      this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 } as ProgressEvent);
      this.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 } as ProgressEvent);
      if (reply === "network") {
        this.onerror?.();
        return;
      }
      this.status = reply.status;
      this.responseText = reply.body;
      this.onload?.();
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  return sent;
}

/** El error con que falla una promesa (y falla la prueba si no falla). */
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("se esperaba un error");
    },
    (error: unknown) => error as SeparatorError,
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("postWithProgress", () => {
  it("reports how much of the song has been uploaded and returns the answer", async () => {
    const sent = fakeXhr({ status: 200, body: JSON.stringify({ id: "a1" }) });
    const progress: number[] = [];
    const result = await postWithProgress<{ id: string }>(
      "https://sep.example/api/v1/analyses",
      new FormData(),
      "clave",
      (loaded, total) => progress.push(loaded / total),
    );
    expect(result).toEqual({ id: "a1" });
    expect(progress).toEqual([0.5, 1]);
    expect(sent[0].headers.Authorization).toBe("Bearer clave");
  });

  it("turns an error answer into a SeparatorError with the server's detail", async () => {
    fakeXhr({ status: 413, body: JSON.stringify({ detail: "El archivo supera el límite de 300 MB" }) });
    const error = await failure(postWithProgress("https://sep.example/x", new FormData(), undefined, () => {}));
    expect(error).toBeInstanceOf(SeparatorError);
    expect(error.status).toBe(413);
    expect(error.message).toBe("El archivo supera el límite de 300 MB");
  });

  it("reports a cut connection as a network error", async () => {
    fakeXhr("network");
    const error = await failure(postWithProgress("https://sep.example/x", new FormData(), undefined, () => {}));
    expect(error).toBeInstanceOf(SeparatorError);
    expect(error.status).toBe(0);
  });
});

describe("uploading a song", () => {
  it("retries an upload that was cut off and tells which attempt is running", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "There was an error parsing the body" }), { status: 400 }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "a1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const attempts: number[] = [];
    const pending = new SeparatorClient("https://sep.example").createAnalysis(
      new Blob(["x"]),
      "song.wav",
      "max",
      undefined,
      () => {},
      (attempt) => attempts.push(attempt),
    );
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ id: "a1" });
    expect(attempts).toEqual([2, 3]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry when the separator refuses the song", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ detail: "Clave no válida" }), { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const error = await failure(
      new SeparatorClient("https://sep.example").createAnalysis(new Blob(["x"]), "song.wav", "max", undefined, () => {}),
    );
    expect(error.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
