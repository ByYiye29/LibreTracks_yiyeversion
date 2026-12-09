import { describe, expect, it } from "vitest";

import { SeparatorClient, SeparatorError } from "./separatorClient";
import {
  DEFAULT_SEPARATOR_PREFS,
  DEFAULT_SEPARATOR_URL,
  formatDuration,
  isColabAddress,
  jobPercent,
  parseSeparatorAddress,
  readSeparatorPrefs,
  separatorErrorKind,
  stageSecondsLeft,
  titleFromFileName,
  withKaggleAddress,
  separatorShareLink,
  withModalKey,
  withModalUrl,
  withServer,
  writeSeparatorPrefs,
} from "./separatorFlow";

describe("separator address", () => {
  it("takes the token out of the link Colab prints", () => {
    expect(parseSeparatorAddress("https://abc-def.trycloudflare.com/?token=s3cret")).toEqual({
      url: "https://abc-def.trycloudflare.com",
      token: "s3cret",
    });
  });

  it("recognises a Colab tunnel", () => {
    expect(isColabAddress("https://abc-def.trycloudflare.com")).toBe(true);
    expect(isColabAddress("http://localhost:8000")).toBe(false);
    expect(isColabAddress("not a url")).toBe(false);
  });

  it("drops paths, trailing slashes and fills in the scheme", () => {
    expect(parseSeparatorAddress("192.168.1.20:8000/api/v1/")).toEqual({ url: "http://192.168.1.20:8000", token: null });
    expect(parseSeparatorAddress("  ")).toEqual({ url: DEFAULT_SEPARATOR_URL, token: null });
  });
});

describe("separator prefs", () => {
  it("round-trips and falls back on bad values", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(readSeparatorPrefs(storage)).toEqual(DEFAULT_SEPARATOR_PREFS);
    expect(DEFAULT_SEPARATOR_PREFS).toMatchObject({ server: "modal", url: DEFAULT_SEPARATOR_URL, token: "" });
    let prefs = withModalKey(DEFAULT_SEPARATOR_PREFS, " cedro-gozo-luz-41 ");
    prefs = withKaggleAddress(prefs, "https://x.trycloudflare.com/?token=t");
    prefs = { ...withServer(prefs, "kaggle"), mode: "fast", preset: "karaoke", names: "en", choose: false };
    writeSeparatorPrefs(prefs, storage);
    expect(readSeparatorPrefs(storage)).toEqual({
      server: "kaggle",
      url: "https://x.trycloudflare.com",
      token: "t",
      modalToken: "cedro-gozo-luz-41",
      modalUrl: "",
      kaggleUrl: "https://x.trycloudflare.com",
      kaggleToken: "t",
      mode: "fast",
      preset: "karaoke",
      names: "en",
      choose: false,
      flac: "ask",
      mono: "ask",
    });
    // Las dos conexiones son independientes: volver a Modal no pierde el enlace de Kaggle.
    expect(withServer(prefs, "modal")).toMatchObject({
      url: DEFAULT_SEPARATOR_URL,
      token: "cedro-gozo-luz-41",
      kaggleUrl: "https://x.trycloudflare.com",
    });
    store.set("libretracks.separator", JSON.stringify({ mode: "ultra", preset: "nope" }));
    expect(readSeparatorPrefs(storage)).toEqual(DEFAULT_SEPARATOR_PREFS);
    store.set("libretracks.separator", "{not json");
    expect(readSeparatorPrefs(storage)).toEqual(DEFAULT_SEPARATOR_PREFS);
  });

  it("moves an old single address to the right connection", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    store.set("libretracks.separator", JSON.stringify({ url: "http://localhost:8000", token: "k" }));
    expect(readSeparatorPrefs(storage)).toMatchObject({ server: "modal", url: DEFAULT_SEPARATOR_URL, token: "k" });
    store.set("libretracks.separator", JSON.stringify({ url: DEFAULT_SEPARATOR_URL, token: "m" }));
    expect(readSeparatorPrefs(storage)).toMatchObject({ server: "modal", modalToken: "m", kaggleUrl: "" });
    store.set("libretracks.separator", JSON.stringify({ url: "https://y.trycloudflare.com", token: "z" }));
    expect(readSeparatorPrefs(storage)).toMatchObject({
      server: "kaggle",
      token: "z",
      modalToken: "",
      kaggleUrl: "https://y.trycloudflare.com",
      kaggleToken: "z",
    });
  });
});

describe("separador de Modal propio", () => {
  it("pegar el enlace del instalador pone su dirección y su clave", () => {
    const own = withModalKey(DEFAULT_SEPARATOR_PREFS, "https://ana--separador-web.us-east.modal.run/?token=arpa-sol-vid-07");
    expect(own).toMatchObject({ url: "https://ana--separador-web.us-east.modal.run", token: "arpa-sol-vid-07" });
    // Una clave suelta no cambia la dirección; el de la app sigue disponible.
    expect(withModalKey(own, "otra-clave")).toMatchObject({ url: "https://ana--separador-web.us-east.modal.run", token: "otra-clave" });
    expect(withModalUrl(own, "")).toMatchObject({ url: DEFAULT_SEPARATOR_URL });
    expect(separatorShareLink("https://ana--separador-web.us-east.modal.run", "a b")).toBe(
      "https://ana--separador-web.us-east.modal.run/?token=a%20b",
    );
  });
});

describe("separator progress", () => {
  it("reports percent and time left in the running stage", () => {
    expect(jobPercent({ status: "running", progress: 0.456 })).toBe(46);
    expect(jobPercent({ status: "done", progress: 0.9 })).toBe(100);
    const stages = [
      { key: "a", label: "A", status: "done" as const },
      { key: "b", label: "B", status: "running" as const, progress: 0.25, started_at: 100 },
    ];
    expect(stageSecondsLeft({ stages }, 130)).toBe(90);
    expect(stageSecondsLeft({ stages: [{ ...stages[1], progress: 0.01 }] }, 130)).toBeNull();
    expect(formatDuration(42)).toBe("42 s");
    expect(formatDuration(125)).toBe("2 min 5 s");
    expect(formatDuration(3720)).toBe("1 h 2 min");
  });
});

describe("separator errors and names", () => {
  it("classifies errors", () => {
    expect(separatorErrorKind(new SeparatorError("x", 0))).toBe("network");
    expect(separatorErrorKind(new SeparatorError("x", 401))).toBe("auth");
    expect(separatorErrorKind(new SeparatorError("x", 413))).toBe("tooLarge");
    expect(separatorErrorKind(new SeparatorError("x", 404))).toBe("notFound");
    expect(separatorErrorKind(new Error("boom"))).toBe("other");
  });

  it("derives a title and builds API URLs", () => {
    expect(titleFromFileName("Mi canción.final.mp3")).toBe("Mi canción.final");
    const client = new SeparatorClient("https://x.trycloudflare.com", "t");
    expect(client.url("/info")).toBe("https://x.trycloudflare.com/api/v1/info");
    expect(client.packageUrl({ id: "abc" })).toBe("https://x.trycloudflare.com/api/v1/jobs/abc/libretracks.ltpkg");
    expect(client.packageUrl({ id: "abc", ltpkg_url: "/api/v1/jobs/abc/libretracks.ltpkg" })).toBe(
      "https://x.trycloudflare.com/api/v1/jobs/abc/libretracks.ltpkg",
    );
  });
});

describe("túneles de Colab", () => {
  it("reconoce Cloudflare, localhost.run y Pinggy", () => {
    expect(isColabAddress("https://abc-def.trycloudflare.com")).toBe(true);
    expect(isColabAddress("https://1a2b3c.lhr.life")).toBe(true);
    expect(isColabAddress("https://xyz.a.free.pinggy.link")).toBe(true);
    expect(isColabAddress("http://localhost:8000")).toBe(false);
  });
});
