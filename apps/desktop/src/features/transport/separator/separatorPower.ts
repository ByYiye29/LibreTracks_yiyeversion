/**
 * Encender y apagar el separador cuando corre bajo demanda (Modal): la GPU se
 * enciende sola con la primera petición (1–2 min) y LibreTracks la apaga en cuanto
 * termina de descargar, para no pagar GPU encendida sin uso.
 *
 * - `wakeSeparator`: espera a que encienda, avisando cuánto lleva, en vez de dar
 *   «no responde» mientras arranca.
 * - Mantener encendido: mientras haya separaciones sin importar (sus pistas siguen
 *   en el separador: se escuchan en la vista previa) o un análisis esperando que se
 *   elijan pistas, se le pregunta cada 45 s si sigue ahí; si no, se apagaría solo a
 *   los 2 min y se perdería.
 * - `releaseSeparator`: al terminar de descargar una canción o un anuncio, si ya no
 *   queda nada pendiente con ese separador, se pregunta si apagarlo (aviso con
 *   «Apagar» y «Mantener encendido»); sin respuesta, se apaga solo a los 2 min sin
 *   uso. También hay botones manuales (`wakeSeparator`, `stopSeparator`). En Kaggle
 *   o en casa no hace nada: allí no se paga por minuto.
 */
import { create } from "zustand";

import { SeparatorClient, type SeparatorInfo } from "./separatorClient";
import { useSeparatorJobs, type SeparationPhase } from "./separatorJobs";

const KEEPALIVE_MS = 45_000;
/** Lo que tarda Modal en apagarse solo sin peticiones (modal_app.py). */
export const AUTO_OFF_MS = 120_000;
/** «Mantener encendido»: cuánto más. */
export const KEEP_ON_MINUTES = 15;
const WAKE_LIMIT_MS = 5 * 60_000;
const WAKE_RETRY_MS = 3_000;
const REQUEST_LIMIT_MS = 160_000;

/** Fases en las que el trabajo aún vive en el separador. */
const PENDING: ReadonlySet<SeparationPhase> = new Set(["uploading", "processing", "ready", "importing", "saving"]);

export function isModalAddress(url: string): boolean {
  return /\.modal\.run(?:[:/]|$)/i.test(url.trim());
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    });
  });
}

/**
 * Comprueba el separador; si es de Modal y está apagado, espera a que encienda
 * (hasta 5 min), llamando `onWaiting(segundos)` mientras tanto.
 */
export async function wakeSeparator(
  url: string,
  token: string | undefined,
  onWaiting: (seconds: number) => void = () => undefined,
  signal?: AbortSignal,
  retryMs = WAKE_RETRY_MS,
): Promise<SeparatorInfo> {
  const client = new SeparatorClient(url.replace(/\/+$/, ""), token || undefined);
  const started = Date.now();
  const modal = isModalAddress(url);
  for (;;) {
    const attempt = new AbortController();
    const timer = setTimeout(() => attempt.abort(), REQUEST_LIMIT_MS);
    const onAbort = () => attempt.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      const waiting = modal ? setInterval(() => onWaiting(Math.round((Date.now() - started) / 1000)), 1000) : null;
      try {
        return await client.info(attempt.signal);
      } finally {
        if (waiting) clearInterval(waiting);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      const status = (error as { status?: number }).status ?? 0;
      // Encendiendo: sin respuesta, o la pasarela de Modal aún sin la máquina (5xx).
      const booting = status === 0 || status >= 500;
      if (!modal || !booting || Date.now() - started > WAKE_LIMIT_MS) throw error;
      onWaiting(Math.round((Date.now() - started) / 1000));
      await sleep(retryMs, signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

/** Análisis esperando que se elijan pistas: separador → cuántos. */
const holds = new Map<string, { url: string; token: string; count: number }>();

function key(url: string) {
  return url.replace(/\/+$/, "").toLowerCase();
}

/** Mantener encendido el separador mientras dura algo que no son peticiones (elegir pistas). */
export function holdSeparator(url: string, token: string): () => void {
  const k = key(url);
  const current = holds.get(k) ?? { url, token, count: 0 };
  current.count += 1;
  holds.set(k, current);
  ensureTimer();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = holds.get(k);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count <= 0) holds.delete(k);
  };
}

/** Separadores que tienen algo pendiente para LibreTracks. */
function pendingServers(): Map<string, { url: string; token: string }> {
  const out = new Map<string, { url: string; token: string }>();
  for (const item of useSeparatorJobs.getState().items) {
    if (item.jobId && PENDING.has(item.phase)) out.set(key(item.url), { url: item.url, token: item.token });
  }
  for (const [k, entry] of holds) out.set(k, { url: entry.url, token: entry.token });
  return out;
}

let timer: ReturnType<typeof setInterval> | null = null;

function ensureTimer() {
  if (timer) return;
  timer = setInterval(() => {
    const servers = [...pendingServers().values()].filter((server) => isModalAddress(server.url));
    if (servers.length === 0) {
      if (timer) clearInterval(timer);
      timer = null;
      return;
    }
    for (const server of servers) {
      void new SeparatorClient(server.url.replace(/\/+$/, ""), server.token || undefined).info().catch(() => undefined);
    }
  }, KEEPALIVE_MS);
}

/** Cuando el panel de separaciones cambia: si hay pendientes en Modal, mantenerlo encendido. */
useSeparatorJobs.subscribe(() => {
  if ([...pendingServers().values()].some((server) => isModalAddress(server.url))) ensureTimer();
});

/** Separador libre esperando respuesta («¿Apagarlo?»). */
export type IdleSeparator = { url: string; token: string; since: number };

type PowerState = {
  idle: IdleSeparator | null;
};

export const useSeparatorPower = create<PowerState>(() => ({ idle: null }));

let idleTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Terminó de descargar algo de este separador: si ya no queda nada pendiente con
 * él, se pregunta si apagarlo. `exceptLocalId`: la separación que acaba de bajar
 * (aún figura como «importando»).
 */
export function releaseSeparator(url: string, token: string | undefined, exceptLocalId?: string): void {
  if (!isModalAddress(url)) return;
  const k = key(url);
  if (holds.has(k)) return;
  const others = useSeparatorJobs
    .getState()
    .items.some((item) => item.localId !== exceptLocalId && item.jobId && PENDING.has(item.phase) && key(item.url) === k);
  if (others) return;
  useSeparatorPower.setState({ idle: { url, token: token ?? "", since: Date.now() } });
  // Sin respuesta, Modal lo apaga solo: el aviso ya no tiene sentido.
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => useSeparatorPower.setState({ idle: null }), AUTO_OFF_MS);
}

/** «Apagar»: pide al separador que se apague (no lo hace si tiene algo en marcha). */
export async function stopSeparator(url: string, token: string | undefined): Promise<"stopping" | "busy" | "always_on" | "fail"> {
  useSeparatorPower.setState({ idle: null });
  try {
    const result = await new SeparatorClient(url.replace(/\/+$/, ""), token || undefined).shutdown();
    if (result.stopping) return "stopping";
    return result.reason === "busy" ? "busy" : "always_on";
  } catch {
    return "fail";
  }
}

/** «Mantener encendido»: 15 minutos más (para separar otra canción enseguida). */
export function keepSeparatorOn(url: string, token: string | undefined, minutes = KEEP_ON_MINUTES): void {
  useSeparatorPower.setState({ idle: null });
  const release = holdSeparator(url, token ?? "");
  setTimeout(release, minutes * 60_000);
  void new SeparatorClient(url.replace(/\/+$/, ""), token || undefined).info().catch(() => undefined);
}

/** Solo para pruebas. */
export function resetSeparatorPower() {
  holds.clear();
  useSeparatorPower.setState({ idle: null });
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (timer) clearInterval(timer);
  timer = null;
}
