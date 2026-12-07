import type { CustomVoiceCue } from "@libretracks/shared/models";

import { separatorSaveAiVoiceCue } from "../desktopApi";
import { SeparatorClient, SeparatorError, type SeparatorVoiceCue } from "../separator/separatorClient";
import {
  readSeparatorPrefs,
  withKaggleAddress,
  withModalKey,
  withServer,
  writeSeparatorPrefs,
  type SeparatorServer,
} from "../separator/separatorFlow";
import { releaseSeparator, wakeSeparator } from "../separator/separatorPower";

/**
 * «Crear anuncio personalizado IA»: el separador (cuaderno «Separador_Voz_IA» en
 * Kaggle o Colab) clona la voz guía de LibreTracks y crea el anuncio con el mismo
 * tono y volumen que los de fábrica; aquí se pide, se sigue y se guarda en la
 * carpeta de anuncios personalizados (`ia_<texto>.wav`). Usa la misma conexión
 * que «Separar canción en pistas».
 */

export const AI_CUE_MAX_CHARS = 80;

/** El cuaderno de Kaggle que crea los anuncios (y además separa y analiza canciones). */
export const VOICE_AI_KAGGLE_URL =
  "https://www.kaggle.com/kernels/welcome?src=https://github.com/ByYiye29/separador_secuencias_xyiye/blob/main/colab/Separador_Voz_IA.ipynb";

/** Cómo responde el enlace guardado: crea anuncios, es otro cuaderno, o no responde. */
export type AiCueConnection =
  | { state: "ok"; device: string }
  | { state: "noVoice"; device: string }
  | { state: "fail"; message: string };

/** Guarda la conexión del separador (la misma que «Separar canción en pistas»):
 * con Modal, su clave; con Kaggle, el enlace del cuaderno (trae su clave). */
export function saveAiCueConnection(
  server: SeparatorServer,
  value: string,
): { url: string; token: string; server: SeparatorServer } {
  let next = withServer(readSeparatorPrefs(), server);
  next = server === "modal" ? withModalKey(next, value) : withKaggleAddress(next, value);
  writeSeparatorPrefs(next);
  return { url: next.url, token: next.token, server };
}

/** Prueba el enlace guardado (si es Modal y está apagado, espera a que encienda). */
export async function testAiCueConnection(onWaiting?: (seconds: number) => void): Promise<AiCueConnection> {
  const prefs = readSeparatorPrefs();
  try {
    const info = await wakeSeparator(prefs.url, prefs.token || undefined, onWaiting);
    return info.voice_cues?.enabled
      ? { state: "ok", device: info.device }
      : { state: "noVoice", device: info.device };
  } catch (error) {
    return { state: "fail", message: error instanceof Error ? error.message : String(error) };
  }
}

/** Por qué no se pudo crear: para un mensaje que diga qué hacer. */
export type AiCueErrorKind = "offline" | "unsupported" | "failed" | "needKey";

export class AiCueError extends Error {
  constructor(
    message: string,
    readonly kind: AiCueErrorKind,
  ) {
    super(message);
    this.name = "AiCueError";
  }
}

export type AiCueProgress = {
  progress: number;
  stage: string;
  /** Segundos esperando a que encienda el separador (Modal apagado). */
  waking?: number;
};

const POLL_MS = 1500;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    });
  });
}

/** Crea el anuncio y lo guarda. Devuelve el anuncio tal como sale en los menús. */
export async function createAiVoiceCue(
  text: string,
  lang: string,
  onProgress: (progress: AiCueProgress) => void = () => undefined,
  signal?: AbortSignal,
  pollMs = POLL_MS,
): Promise<CustomVoiceCue> {
  const clean = text.trim().replace(/\s+/g, " ");
  if (!clean) throw new AiCueError("empty", "failed");
  const prefs = readSeparatorPrefs();
  const client = new SeparatorClient(prefs.url.replace(/\/+$/, ""), prefs.token || undefined);
  try {
    const info = await wakeSeparator(prefs.url, prefs.token || undefined, (seconds) =>
      onProgress({ progress: 0, stage: "", waking: seconds }),
    signal);
    if (!info.voice_cues?.enabled) throw new AiCueError("unsupported", "unsupported");
  } catch (error) {
    if (error instanceof AiCueError) throw error;
    const status = error instanceof SeparatorError ? error.status : 0;
    throw new AiCueError(error instanceof Error ? error.message : String(error), status === 401 ? "needKey" : "offline");
  }
  const language = lang === "en" ? "en" : "es";
  let created: { id: string };
  try {
    created = await client.createVoiceCue(clean.slice(0, AI_CUE_MAX_CHARS), language, signal);
  } catch (error) {
    const status = error instanceof SeparatorError ? error.status : 0;
    throw new AiCueError(error instanceof Error ? error.message : String(error), status === 404 ? "unsupported" : "failed");
  }
  let cue: SeparatorVoiceCue;
  for (;;) {
    cue = await client.getVoiceCue(created.id, signal);
    onProgress({ progress: cue.progress ?? 0, stage: cue.stage ?? "" });
    if (cue.status === "done") break;
    if (cue.status === "error") throw new AiCueError(cue.error || "error", "failed");
    await wait(pollMs, signal);
  }
  const saved = await separatorSaveAiVoiceCue(
    client.url(cue.audio_url ?? `/voice-cues/${encodeURIComponent(created.id)}/audio.wav`),
    clean,
    prefs.token || undefined,
  );
  // Ya está guardado: si no queda nada pendiente, se pregunta si apagar el separador (Modal).
  releaseSeparator(prefs.url, prefs.token || undefined);
  return saved;
}
