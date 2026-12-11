/**
 * Separaciones en segundo plano.
 *
 * Al pulsar «Separar», la ventana se cierra y la separación sigue aquí, fuera
 * de React: se sube la canción, se sigue el trabajo cada 2 s y, al terminar,
 * se avisa (aviso en la app y notificación del sistema). Mientras, LibreTracks
 * se usa con normalidad. Las separaciones en curso se guardan, así que si se
 * cierra la app se retoman al volver a abrirla.
 */
import { create } from "zustand";

import { SeparatorClient, SeparatorError, type SeparatorJob, type SeparatorSelection } from "./separatorClient";
import {
  errorMessage,
  separatorErrorKind,
  titleFromFileName,
  type SeparatorFileChoice,
  type SeparatorPrefs,
} from "./separatorFlow";

export type SeparationPhase =
  | "uploading"
  | "processing"
  | "ready"
  | "importing"
  | "saving"
  | "imported"
  | "error"
  | "canceled";

export type BackgroundSeparation = {
  localId: string;
  /** Id del trabajo en el separador (cuando ya se subió). */
  jobId: string | null;
  title: string;
  url: string;
  token: string;
  phase: SeparationPhase;
  job: SeparatorJob | null;
  error: string | null;
  /** Clave del mensaje de error para traducir (network, auth…). */
  errorKind: string | null;
  /** Carpeta donde se guardaron las pistas como archivos. */
  savedTo?: string | null;
  /** 0..100 de la subida mientras `phase` es "uploading". */
  uploadPercent?: number;
  createdAt: number;
};

export type SeparatorNotice = { localId: string; title: string; kind: "ready" | "error" };

type SeparatorJobsState = {
  items: BackgroundSeparation[];
  /** Separación abierta en la vista previa. */
  previewId: string | null;
  /** Aviso en pantalla (separación lista o fallida). */
  notice: SeparatorNotice | null;
  /** Panel de abajo a la derecha recogido en una píldora. */
  minimized: boolean;
  setMinimized: (minimized: boolean) => void;
  /** `chosen`: pistas elegidas tras un análisis (la canción ya está en el separador). */
  start: (
    file: Blob,
    fileName: string,
    title: string,
    prefs: SeparatorPrefs,
    chosen?: { analysisId: string; selection: SeparatorSelection },
    /** FLAC y mono automático, como se respondió al separar (sin él: WAV, estéreo). */
    files?: SeparatorFileChoice,
  ) => string;
  cancel: (localId: string) => Promise<void>;
  dismiss: (localId: string) => void;
  openPreview: (localId: string) => void;
  closePreview: () => void;
  clearNotice: () => void;
  setPhase: (localId: string, phase: SeparationPhase, error?: string | null) => void;
  setSavedTo: (localId: string, savedTo: string) => void;
};

const STORAGE_KEY = "libretracks.separator.jobs";
const POLL_MS = 2000;
/** Sondeos seguidos sin respuesta antes de dar el servidor por caído (~2 min). */
const MAX_POLL_FAILURES = 60;

function persist(items: BackgroundSeparation[]) {
  try {
    const keep = items
      .filter((item) => item.jobId && (item.phase === "processing" || item.phase === "ready"))
      .map(({ localId, jobId, title, url, token, phase, createdAt }) => ({
        localId,
        jobId,
        title,
        url,
        token,
        phase,
        createdAt,
      }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(keep));
  } catch {
    // sin almacenamiento: dura esta sesión
  }
}

function restore(): BackgroundSeparation[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is BackgroundSeparation => Boolean(item && typeof item === "object" && item.jobId))
      .map((item) => ({ ...item, job: null, error: null, errorKind: null }));
  } catch {
    return [];
  }
}

/** Lo que está en vuelo de cada separación (subida y sondeo): «Detener» lo
 * corta al momento. */
const controllers = new Map<string, AbortController>();

function abortLocal(localId: string) {
  controllers.get(localId)?.abort();
  controllers.delete(localId);
}

/** Pide al separador que pare el trabajo; reintenta si la red falla. */
async function cancelOnServer(url: string, token: string, jobId: string) {
  const client = new SeparatorClient(url, token || undefined);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await client.cancelJob(jobId);
      return;
    } catch (error) {
      // 404/409: el trabajo ya no existe o ya terminó; nada que parar.
      if (error instanceof SeparatorError && error.status >= 400) return;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
}

const isCanceled = (get: Get, localId: string) =>
  get().items.find((candidate) => candidate.localId === localId)?.phase === "canceled";

let counter = 0;
const newLocalId = () => `sep-${Date.now().toString(36)}-${(counter += 1)}`;

export const useSeparatorJobs = create<SeparatorJobsState>((set, get) => {
  const patch = (localId: string, change: Partial<BackgroundSeparation>) => {
    set((state) => {
      const items = state.items.map((item) => (item.localId === localId ? { ...item, ...change } : item));
      persist(items);
      return { items };
    });
  };

  return {
    items: [],
    previewId: null,
    notice: null,
    minimized: false,
    setMinimized: (minimized) => set({ minimized }),

    start: (file, fileName, title, prefs, chosen, files) => {
      const localId = newLocalId();
      const item: BackgroundSeparation = {
        localId,
        jobId: null,
        title: title.trim() || titleFromFileName(fileName),
        url: prefs.url,
        token: prefs.token,
        phase: "uploading",
        job: null,
        error: null,
        errorKind: null,
        createdAt: Date.now(),
      };
      set((state) => ({ items: [...state.items, item] }));
      requestNotificationPermission();
      void upload(localId, file, fileName, prefs, patch, get, chosen, files);
      return localId;
    },

    // «Detener» para todo de verdad y al momento: corta la subida en curso,
    // deja de seguir el trabajo y le pide al separador que lo pare (si la
    // subida ya había llegado, ese trabajo también se cancela al crearse).
    cancel: async (localId) => {
      const item = get().items.find((candidate) => candidate.localId === localId);
      if (!item) return;
      abortLocal(localId);
      patch(localId, { phase: "canceled" });
      if (get().previewId === localId) set({ previewId: null });
      if (item.jobId) await cancelOnServer(item.url, item.token, item.jobId);
    },

    dismiss: (localId) => {
      set((state) => {
        const items = state.items.filter((item) => item.localId !== localId);
        persist(items);
        return {
          items,
          previewId: state.previewId === localId ? null : state.previewId,
          notice: state.notice?.localId === localId ? null : state.notice,
        };
      });
    },

    openPreview: (localId) => set({ previewId: localId, notice: null }),
    closePreview: () => set({ previewId: null }),
    clearNotice: () => set({ notice: null }),
    setPhase: (localId, phase, error = null) => patch(localId, { phase, error }),
    setSavedTo: (localId, savedTo) => patch(localId, { savedTo }),
  };
});

type Patch = (localId: string, change: Partial<BackgroundSeparation>) => void;
type Get = () => SeparatorJobsState;

async function upload(
  localId: string,
  file: Blob,
  fileName: string,
  prefs: SeparatorPrefs,
  patch: Patch,
  get: Get,
  chosen?: { analysisId: string; selection: SeparatorSelection },
  files?: SeparatorFileChoice,
) {
  const item = get().items.find((candidate) => candidate.localId === localId);
  if (!item) return;
  const client = new SeparatorClient(prefs.url, prefs.token || undefined);
  const controller = new AbortController();
  controllers.set(localId, controller);
  try {
    const options = {
      mode: prefs.mode,
      names: prefs.names,
      title: item.title,
      ...(files?.flac ? { format: "flac" as const } : {}),
      ...(files?.mono ? { auto_mono: true } : {}),
    };
    // Con pistas elegidas, el preset LibreTracks solo pone el formato y los nombres.
    const created = chosen
      ? await client.createJobFromAnalysis(
          chosen.analysisId,
          "libretracks",
          { ...options, ...chosen.selection },
          controller.signal,
        )
      : await client.createJob(file, fileName, prefs.preset, options, controller.signal, (sent, total) => {
          // Solo al cambiar el número entero: no repintar ni guardar en cada trozo.
          const percent = total ? Math.floor((sent / total) * 100) : 0;
          const current = get().items.find((candidate) => candidate.localId === localId);
          if (current?.phase === "uploading" && current.uploadPercent !== percent) patch(localId, { uploadPercent: percent });
        });
    if (isCanceled(get, localId) || controller.signal.aborted) {
      // Se detuvo justo cuando el servidor ya lo tenía: pararlo allí también.
      void cancelOnServer(prefs.url, prefs.token, created.id);
      return;
    }
    patch(localId, { jobId: created.id, phase: "processing" });
  } catch (error) {
    if (isCanceled(get, localId) || controller.signal.aborted) return;
    controllers.delete(localId);
    fail(localId, error, patch, get);
    return;
  }
  void follow(localId, patch, get);
}

/** Sigue un trabajo hasta que termina, aunque no haya ninguna ventana abierta. */
async function follow(localId: string, patch: Patch, get: Get) {
  let failures = 0;
  const controller = controllers.get(localId) ?? new AbortController();
  controllers.set(localId, controller);
  const stillFollowing = () => {
    const current = get().items.find((candidate) => candidate.localId === localId);
    return Boolean(current && current.phase === "processing" && !controller.signal.aborted);
  };
  for (;;) {
    const item = get().items.find((candidate) => candidate.localId === localId);
    if (!item || !item.jobId || !stillFollowing()) return;
    const client = new SeparatorClient(item.url, item.token || undefined);
    try {
      const job = await client.getJob(item.jobId, controller.signal);
      // Detenida mientras llegaba la respuesta: no la revive.
      if (!stillFollowing()) return;
      failures = 0;
      if (job.status === "done") {
        controllers.delete(localId);
        patch(localId, { job, phase: "ready" });
        notify(localId, item.title, "ready");
        return;
      }
      if (job.status === "error") {
        patch(localId, { job, phase: "error", error: job.error ?? "", errorKind: "other" });
        notify(localId, item.title, "error");
        return;
      }
      if (job.status === "canceled") {
        patch(localId, { job, phase: "canceled" });
        return;
      }
      patch(localId, { job });
    } catch (error) {
      if (!stillFollowing()) return;
      // Un corte puntual (Colab, wifi) no tira la separación: se reintenta,
      // pero no para siempre.
      failures += 1;
      if (separatorErrorKind(error) !== "network" || failures >= MAX_POLL_FAILURES) {
        fail(localId, error, patch, get);
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function fail(localId: string, error: unknown, patch: Patch, get: Get) {
  const item = get().items.find((candidate) => candidate.localId === localId);
  patch(localId, { phase: "error", error: errorMessage(error), errorKind: separatorErrorKind(error) });
  if (item) notify(localId, item.title, "error");
}

/** Aviso en la app y, si se puede, notificación del sistema. */
function notify(localId: string, title: string, kind: "ready" | "error") {
  useSeparatorJobs.setState({ notice: { localId, title, kind } });
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const body =
        kind === "ready" ? `«${title}» ya está separada en pistas.` : `La separación de «${title}» no pudo terminar.`;
      new Notification("LibreTracks", { body });
    }
  } catch {
    // sin notificaciones del sistema: queda el aviso en la app
  }
}

function requestNotificationPermission() {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => undefined);
    }
  } catch {
    // sin notificaciones del sistema
  }
}

/** Retoma las separaciones que seguían en marcha al cerrar la app. */
export function resumeSeparations() {
  const restored = restore();
  if (restored.length === 0) return;
  useSeparatorJobs.setState((state) => ({
    items: [
      ...state.items,
      ...restored.filter((item) => !state.items.some((existing) => existing.localId === item.localId)),
    ],
  }));
  const patch: Patch = (localId, change) =>
    useSeparatorJobs.setState((state) => {
      const items = state.items.map((item) => (item.localId === localId ? { ...item, ...change } : item));
      persist(items);
      return { items };
    });
  for (const item of restored) {
    if (item.phase === "processing") void follow(item.localId, patch, useSeparatorJobs.getState);
    if (item.phase === "ready" && item.jobId) {
      // Recargar el resultado para la vista previa.
      void new SeparatorClient(item.url, item.token || undefined)
        .getJob(item.jobId)
        .then((job) => patch(item.localId, { job }))
        .catch(() => patch(item.localId, { phase: "error", error: "", errorKind: "notFound" }));
    }
  }
}
