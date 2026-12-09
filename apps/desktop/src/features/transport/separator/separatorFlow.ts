/**
 * Lógica pura de "Separar canción en pistas": ajustes guardados, dirección del
 * servidor, progreso y mensajes de error. Sin React, para probarla sola.
 */
import type {
  SeparatorChoiceGroup,
  SeparatorJob,
  SeparatorMode,
  SeparatorPreset,
  SeparatorSelection,
} from "./separatorClient";
import { SeparatorError } from "./separatorClient";

/** El separador propio en Modal (modal_app.py del separador): viene puesto en la app y
 * cada persona solo escribe su clave. Sin clave válida no sirve de nada. */
export const DEFAULT_SEPARATOR_URL = "https://gabrielderas29--separador-web.us-east.modal.run";
/** Lo que había antes por defecto: quien lo tenga guardado pasa al de Modal. */
const LEGACY_DEFAULT_URL = "http://localhost:8000";
const STORAGE_KEY = "libretracks.separator";

/** Qué separador se usa: el propio en Modal (dirección fija en la app, solo clave) o
 * un cuaderno de Kaggle (enlace que cambia en cada sesión). Se guardan por separado. */
export type SeparatorServer = "modal" | "kaggle";

export type SeparatorPrefs = {
  /** Dirección y clave EN USO (las del servidor elegido): lo que leen el resto de partes. */
  url: string;
  token: string;
  server: SeparatorServer;
  /** Clave del separador de Modal. */
  modalToken: string;
  /** Un separador de Modal propio (el de un amigo, instalado en su cuenta): su dirección.
   * "" = el que viene en la app. */
  modalUrl: string;
  /** Enlace del cuaderno de Kaggle y su clave (vienen juntos al pegar el enlace). */
  kaggleUrl: string;
  kaggleToken: string;
  mode: SeparatorMode;
  preset: SeparatorPreset;
  names: "es" | "en";
  /** Analizar la canción y elegir las pistas antes de separar. */
  choose: boolean;
  /** Pistas en FLAC (misma calidad, ~la mitad de peso) en vez de WAV. "ask": se pregunta al separar. */
  flac: SeparatorChoicePref;
  /** Guardar en mono las pistas que ya son mono (bajo, bombo, voz…). "ask": se pregunta al separar. */
  mono: SeparatorChoicePref;
};

export type SeparatorChoicePref = "ask" | "yes" | "no";
const CHOICE_PREFS: SeparatorChoicePref[] = ["ask", "yes", "no"];

/** Lo que se respondió al separar (FLAC y mono), para el trabajo. */
export type SeparatorFileChoice = { flac: boolean; mono: boolean };

/** Dirección y clave en uso según el servidor elegido. */
export function resolveSeparatorPrefs(prefs: Omit<SeparatorPrefs, "url" | "token">): SeparatorPrefs {
  return prefs.server === "kaggle"
    ? { ...prefs, url: prefs.kaggleUrl, token: prefs.kaggleToken }
    : { ...prefs, url: prefs.modalUrl || DEFAULT_SEPARATOR_URL, token: prefs.modalToken };
}

export const DEFAULT_SEPARATOR_PREFS: SeparatorPrefs = resolveSeparatorPrefs({
  server: "modal",
  modalToken: "",
  modalUrl: "",
  kaggleUrl: "",
  kaggleToken: "",
  mode: "max",
  preset: "libretracks",
  names: "es",
  choose: true,
  flac: "ask",
  mono: "ask",
});

export const SEPARATOR_PRESETS: SeparatorPreset[] = ["libretracks", "secuencias", "karaoke", "todo"];
export const SEPARATOR_MODES: SeparatorMode[] = ["max", "fast"];

const str = (value: unknown) => (typeof value === "string" ? value : "");

export function readSeparatorPrefs(storage: Pick<Storage, "getItem"> | null = safeStorage()): SeparatorPrefs {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SEPARATOR_PREFS };
    const parsed = JSON.parse(raw) as Partial<SeparatorPrefs>;
    let modalToken = str(parsed.modalToken);
    const modalUrl = isOwnModalUrl(str(parsed.modalUrl)) ? str(parsed.modalUrl) : "";
    let kaggleUrl = str(parsed.kaggleUrl);
    let kaggleToken = str(parsed.kaggleToken);
    let server: SeparatorServer = parsed.server === "kaggle" ? "kaggle" : "modal";
    // Versiones anteriores guardaban una sola dirección: la de Modal pasa a su clave y
    // cualquier otra (un enlace de Kaggle o Colab) a la de Kaggle.
    if (!("server" in parsed)) {
      const oldUrl = str(parsed.url);
      // (El antiguo «localhost» por defecto también pasa a Modal, con su clave.)
      if (!oldUrl || oldUrl === LEGACY_DEFAULT_URL || /\.modal\.run(?:[:/]|$)/i.test(oldUrl)) {
        modalToken = str(parsed.token);
      } else {
        kaggleUrl = oldUrl;
        kaggleToken = str(parsed.token);
        server = "kaggle"; // seguía usando ese enlace
      }
    }
    return resolveSeparatorPrefs({
      // Modal por defecto (los enlaces de Kaggle caducan en cada sesión).
      server,
      modalToken,
      modalUrl,
      kaggleUrl,
      kaggleToken,
      mode: SEPARATOR_MODES.includes(parsed.mode as SeparatorMode) ? (parsed.mode as SeparatorMode) : "max",
      preset: SEPARATOR_PRESETS.includes(parsed.preset as SeparatorPreset)
        ? (parsed.preset as SeparatorPreset)
        : "libretracks",
      names: parsed.names === "en" ? "en" : "es",
      choose: parsed.choose !== false,
      flac: CHOICE_PREFS.includes(parsed.flac as SeparatorChoicePref) ? (parsed.flac as SeparatorChoicePref) : "ask",
      mono: CHOICE_PREFS.includes(parsed.mono as SeparatorChoicePref) ? (parsed.mono as SeparatorChoicePref) : "ask",
    });
  } catch {
    return { ...DEFAULT_SEPARATOR_PREFS };
  }
}

export function writeSeparatorPrefs(
  prefs: SeparatorPrefs,
  storage: Pick<Storage, "setItem"> | null = safeStorage(),
): void {
  try {
    // url y token se recalculan al leer: se guardan solo las dos conexiones.
    const { url: _url, token: _token, ...stored } = resolveSeparatorPrefs(prefs);
    storage?.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // almacenamiento no disponible: se usan los valores de esta sesión
  }
}

/** Cambios de conexión que mantienen url/token al día. */
export function withServer(prefs: SeparatorPrefs, server: SeparatorServer): SeparatorPrefs {
  return resolveSeparatorPrefs({ ...prefs, server });
}

/** La clave de Modal. Si lo que se pega es un enlace completo de un separador de Modal
 * (`https://<cuenta>--separador-web….modal.run/?token=<clave>`, el que da el instalador),
 * se usan su dirección y su clave: así se conecta el separador propio de cada uno. */
export function withModalKey(prefs: SeparatorPrefs, key: string): SeparatorPrefs {
  const value = key.trim();
  if (/^https?:\/\//i.test(value) && /\.modal\.run(?:[:/?]|$)/i.test(value)) {
    const parsed = parseSeparatorAddress(value);
    return resolveSeparatorPrefs({
      ...prefs,
      modalUrl: parsed.url === DEFAULT_SEPARATOR_URL || !isOwnModalUrl(parsed.url) ? "" : parsed.url,
      modalToken: parsed.token ?? prefs.modalToken,
    });
  }
  return resolveSeparatorPrefs({ ...prefs, modalToken: value });
}

/** Volver al separador de Modal que viene en la app (o usar uno propio). */
export function withModalUrl(prefs: SeparatorPrefs, url: string): SeparatorPrefs {
  const clean = url.trim().replace(/\/+$/, "");
  return resolveSeparatorPrefs({ ...prefs, modalUrl: isOwnModalUrl(clean) && clean !== DEFAULT_SEPARATOR_URL ? clean : "" });
}

function isOwnModalUrl(url: string): boolean {
  return /^https:\/\/[a-z0-9-]+--separador-web[a-z0-9.-]*\.modal\.run$/i.test(url);
}

/** El enlace para conectar otro dispositivo (el celular) al mismo separador. */
export function separatorShareLink(url: string, token: string): string {
  return token ? `${url.replace(/\/+$/, "")}/?token=${encodeURIComponent(token)}` : url;
}

/** El enlace de Kaggle pegado (con su `?token=`), guardado aparte del de Modal. */
export function withKaggleAddress(prefs: SeparatorPrefs, raw: string, token?: string): SeparatorPrefs {
  const parsed = parseSeparatorAddress(raw);
  return resolveSeparatorPrefs({
    ...prefs,
    kaggleUrl: raw.trim() ? parsed.url : "",
    kaggleToken: parsed.token ?? (token !== undefined ? token.trim() : prefs.kaggleToken),
  });
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Limpia lo que el usuario pega como dirección del separador. Acepta el enlace
 * completo que imprime el cuaderno de Colab (`https://….trycloudflare.com/?token=…`):
 * separa el token, quita barras finales, `/api/v1` y la ruta de la web.
 */
export function parseSeparatorAddress(raw: string): { url: string; token: string | null } {
  let text = raw.trim();
  if (!text) return { url: DEFAULT_SEPARATOR_URL, token: null };
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`;
  try {
    const parsed = new URL(text);
    const token = parsed.searchParams.get("token");
    return { url: `${parsed.protocol}//${parsed.host}`, token: token || null };
  } catch {
    return { url: text.replace(/\/+$/, ""), token: null };
  }
}

/**
 * Dominios de los túneles que abre el cuaderno de Colab: Cloudflare y, si este
 * falla, localhost.run o Pinggy (cambian en cada sesión y se apagan solos).
 */
const COLAB_TUNNEL_SUFFIXES = [
  ".trycloudflare.com",
  ".lhr.life",
  ".lhr.pro",
  ".a.free.pinggy.link",
  ".a.free.pinggy.online",
  ".a.free.pinggy.io",
];

/** Dirección de un túnel de Colab (cambia en cada sesión y se apaga sola). */
export function isColabAddress(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return COLAB_TUNNEL_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

/** Progreso global 0..100 de un trabajo. */
export function jobPercent(job: Pick<SeparatorJob, "progress" | "status">): number {
  if (job.status === "done") return 100;
  return Math.max(0, Math.min(100, Math.round((job.progress ?? 0) * 100)));
}

/** La etapa en curso, si hay alguna. */
export function runningStage(job: Pick<SeparatorJob, "stages">) {
  return job.stages.find((stage) => stage.status === "running") ?? null;
}

/** Segundos que faltan para terminar la etapa en curso (null si aún no se sabe). */
export function stageSecondsLeft(job: Pick<SeparatorJob, "stages">, nowSeconds: number): number | null {
  const stage = runningStage(job);
  if (!stage || !stage.started_at || !stage.progress || stage.progress < 0.03 || stage.progress >= 1) {
    return null;
  }
  const spent = Math.max(0, nowSeconds - stage.started_at);
  return Math.round((spent / stage.progress) * (1 - stage.progress));
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export type SeparatorErrorKind = "network" | "auth" | "tooLarge" | "notFound" | "other";

/** Qué tipo de error mostrar al usuario. */
export function separatorErrorKind(error: unknown): SeparatorErrorKind {
  if (error instanceof SeparatorError) {
    if (error.status === 0) return "network";
    if (error.status === 401 || error.status === 403) return "auth";
    if (error.status === 413) return "tooLarge";
    if (error.status === 404) return "notFound";
  }
  return "other";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Nombre de la canción a partir del archivo (sin extensión). */
export function titleFromFileName(name: string): string {
  return name.replace(/\.[^./\\]+$/, "").trim() || name;
}

/** Las casillas que el análisis sugiere marcar (lo que suena y suele usarse). */
export function suggestedChecks(groups: SeparatorChoiceGroup[]): Record<string, boolean> {
  const checks: Record<string, boolean> = {};
  for (const group of groups) {
    if (group.whole) checks[group.whole.key] = group.whole.suggested;
    for (const item of group.items) checks[item.key] = item.suggested;
  }
  return checks;
}

/** De las casillas marcadas a lo que se pide al separador. */
export function selectionFromChecks(
  groups: SeparatorChoiceGroup[],
  checks: Record<string, boolean>,
): SeparatorSelection {
  const selection: SeparatorSelection = { stems: [], combined: [], extras_list: [] };
  for (const group of groups) {
    for (const item of group.whole ? [group.whole, ...group.items] : group.items) {
      if (!checks[item.key]) continue;
      const list = item.kind === "combined" ? selection.combined : item.kind === "extra" ? selection.extras_list : selection.stems;
      if (!list.includes(item.key)) list.push(item.key);
    }
  }
  return selection;
}

export function selectionCount(selection: SeparatorSelection): number {
  return selection.stems.length + selection.combined.length + selection.extras_list.length;
}

/** Nivel del análisis («fuerte», «casi nada»…) -> clave para traducir. */
export function levelKey(level: string): "strong" | "medium" | "low" | "none" | "unknown" {
  switch (level) {
    case "fuerte":
      return "strong";
    case "medio":
      return "medium";
    case "poco":
      return "low";
    case "casi nada":
      return "none";
    default:
      return "unknown";
  }
}
