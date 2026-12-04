import type { CustomVoiceCue } from "@libretracks/shared/models";

import { separatorSaveAiVoiceCue } from "../desktopApi";
import { SeparatorClient, SeparatorError, type SeparatorVoiceCue } from "../separator/separatorClient";
import { readSeparatorPrefs } from "../separator/separatorFlow";

/**
 * «Crear anuncio personalizado IA»: el separador (cuaderno «Separador_Voz_IA» en
 * Kaggle o Colab) clona la voz guía de LibreTracks y crea el anuncio con el mismo
 * tono y volumen que los de fábrica; aquí se pide, se sigue y se guarda en la
 * carpeta de anuncios personalizados (`ia_<texto>.wav`). Usa la misma conexión
 * que «Separar canción en pistas».
 */

export const AI_CUE_MAX_CHARS = 80;

/** Por qué no se pudo crear: para un mensaje que diga qué hacer. */
export type AiCueErrorKind = "offline" | "unsupported" | "failed";

export class AiCueError extends Error {
  constructor(
    message: string,
    readonly kind: AiCueErrorKind,
  ) {
    super(message);
    this.name = "AiCueError";
  }
}

export type AiCueProgress = { progress: number; stage: string };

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
    const info = await client.info();
    if (!info.voice_cues?.enabled) throw new AiCueError("unsupported", "unsupported");
  } catch (error) {
    if (error instanceof AiCueError) throw error;
    throw new AiCueError(error instanceof Error ? error.message : String(error), "offline");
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
  return separatorSaveAiVoiceCue(
    client.url(cue.audio_url ?? `/voice-cues/${encodeURIComponent(created.id)}/audio.wav`),
    clean,
    prefs.token || undefined,
  );
}
