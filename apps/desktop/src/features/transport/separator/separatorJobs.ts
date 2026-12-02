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

import { SeparatorClient, type SeparatorJob } from "./separatorClient";
import {
  errorMessage,
  separatorErrorKind,
  titleFromFileName,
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
  start: (file: Blob, fileName: string, title: string, prefs: SeparatorPrefs) => string;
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

    start: (file, fileName, title, prefs) => {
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
      void upload(localId, file, fileName, prefs, patch, get);
      return localId;
    },

    cancel: async (localId) => {
      const item = get().items.find((candidate) => candidate.localId === localId);
      if (!item) return;
      if (!item.jobId) {
        patch(localId, { phase: "canceled" });
        return;
      }
      try {
        await new SeparatorClient(item.url, item.token || undefined).cancelJob(item.jobId);
      } catch {
        // el sondeo mostrará el estado real
      }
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

async function upload(localId: string, file: Blob, fileName: string, prefs: SeparatorPrefs, patch: Patch, get: Get) {
  const item = get().items.find((candidate) => candidate.localId === localId);
  if (!item) return;
  const client = new SeparatorClient(prefs.url, prefs.token || undefined);
  try {
    const created = await client.createJob(file, fileName, prefs.preset, {
      mode: prefs.mode,
      names: prefs.names,
      title: item.title,
    });
    patch(localId, { jobId: created.id, phase: "processing" });
  } catch (error) {
    fail(localId, error, patch, get);
    return;
  }
  void follow(localId, patch, get);
}

/** Sigue un trabajo hasta que termina, aunque no haya ninguna ventana abierta. */
async function follow(localId: string, patch: Patch, get: Get) {
  let failures = 0;
  for (;;) {
    const item = get().items.find((candidate) => candidate.localId === localId);
    if (!item || !item.jobId || item.phase !== "processing") return;
    const client = new SeparatorClient(item.url, item.token || undefined);
    try {
      const job = await client.getJob(item.jobId);
      failures = 0;
      if (job.status === "done") {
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
