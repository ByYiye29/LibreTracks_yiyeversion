import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { create } from "zustand";
import type { LibraryAssetSummary } from "@libretracks/shared/models";

import {
  importAudioFilesFromPaths,
  listenToYoutubeProgress,
  youtubeDownloadAudio,
  youtubePrepareTools,
  youtubeReadFile,
  youtubeSaveTo,
  youtubeToolsStatus,
  type YoutubeDownloadResult,
  type YoutubeProgress,
} from "../desktopApi";
import { openSeparatorWith } from "../separator/separatorStore";

export type YoutubePhase =
  | { kind: "idle" }
  | { kind: "working"; progress: YoutubeProgress | null }
  | {
      kind: "done";
      result: YoutubeDownloadResult;
      added: boolean;
      savedTo: string | null;
      /** Ya se preguntó dónde guardarla (al terminar o al volver a abrir). */
      asked: boolean;
    }
  | { kind: "error"; message: string };

type YoutubeState = {
  /** La ventana se ve (minimizada, la descarga sigue igual). */
  open: boolean;
  url: string;
  wav: boolean;
  toolsReady: boolean | null;
  phase: YoutubePhase;
  show: () => void;
  /** Cierra o minimiza la ventana; lo que esté en marcha sigue. */
  close: () => void;
  setUrl: (url: string) => void;
  setWav: (wav: boolean) => void;
  setPhase: (phase: YoutubePhase) => void;
};

/**
 * La descarga vive aquí y no en la ventana: se puede minimizar y seguir
 * usando LibreTracks mientras baja. El panel de abajo a la derecha la muestra
 * y la vuelve a abrir.
 */
export const useYoutubeStore = create<YoutubeState>()((set) => ({
  open: false,
  url: "",
  wav: true,
  toolsReady: null,
  phase: { kind: "idle" },
  show: () => set({ open: true }),
  close: () => set({ open: false }),
  setUrl: (url) => set({ url }),
  setWav: (wav) => set({ wav }),
  setPhase: (phase) => set({ phase }),
}));

export const openYoutubeDownload = () => useYoutubeStore.getState().show();

/** Un enlace de YouTube (watch, youtu.be, shorts, music). */
export function looksLikeYoutubeUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return ["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host);
  } catch {
    return false;
  }
}

let progressListening = false;
async function listenProgressOnce() {
  if (progressListening) return;
  progressListening = true;
  try {
    await listenToYoutubeProgress((progress) => {
      const { phase, setPhase } = useYoutubeStore.getState();
      if (phase.kind === "working") setPhase({ kind: "working", progress });
    });
  } catch {
    progressListening = false;
  }
}

/** Pregunta en qué carpeta guardar el audio descargado y lo copia allí. */
export async function askWhereToSave(result: YoutubeDownloadResult): Promise<string | null> {
  const folder = await openDialog({ directory: true, multiple: false });
  if (typeof folder !== "string" || !folder) return null;
  return youtubeSaveTo(result.path, folder);
}

async function promptSave(result: YoutubeDownloadResult) {
  const savedTo = await askWhereToSave(result).catch(() => null);
  const phase = useYoutubeStore.getState().phase;
  if (savedTo && phase.kind === "done") useYoutubeStore.getState().setPhase({ ...phase, savedTo });
}

/** La descarga entera, fuera de React: sigue aunque se minimice la ventana. */
export async function startYoutubeDownload(): Promise<void> {
  const store = useYoutubeStore.getState();
  if (!looksLikeYoutubeUrl(store.url) || store.phase.kind === "working") return;
  store.setPhase({ kind: "working", progress: null });
  void listenProgressOnce();
  try {
    if (!useYoutubeStore.getState().toolsReady) {
      await youtubePrepareTools();
      useYoutubeStore.setState({ toolsReady: true });
    }
    const result = await youtubeDownloadAudio(store.url.trim(), store.wav);
    const open = useYoutubeStore.getState().open;
    useYoutubeStore.getState().setPhase({ kind: "done", result, added: false, savedTo: null, asked: open });
    // Al terminar, si la ventana está a la vista, preguntar dónde guardarla
    // (minimizada, se pregunta al volver a abrirla).
    if (open) await promptSave(result);
  } catch (cause) {
    useYoutubeStore.getState().setPhase({ kind: "error", message: String(cause) });
  }
}

type LibraryDeps = {
  mergeLibraryAssets: (assets: LibraryAssetSummary[]) => void;
  refreshLibraryState: (options?: { preserveAssets?: LibraryAssetSummary[] }) => Promise<unknown> | unknown;
};

/**
 * Herramientas › «Descargar audio de YouTube…»: pegar un enlace y bajar el
 * audio a la mejor calidad que da YouTube, como WAV de 24 bits listo para la
 * biblioteca o para separarlo en pistas.
 */
export function YoutubeModal({ library }: { library: LibraryDeps }) {
  const open = useYoutubeStore((state) => state.open);
  if (!open) return null;
  return <YoutubeDialog library={library} />;
}

function YoutubeDialog({ library }: { library: LibraryDeps }) {
  const { t } = useTranslation();
  const { url, wav, toolsReady, phase, close, setUrl, setWav, setPhase } = useYoutubeStore();

  useEffect(() => {
    if (useYoutubeStore.getState().toolsReady !== null) return;
    void youtubeToolsStatus()
      .then((status) => useYoutubeStore.setState({ toolsReady: status.ready }))
      .catch(() => useYoutubeStore.setState({ toolsReady: false }));
  }, []);

  // Terminó con la ventana minimizada: al volver a abrirla, preguntar dónde
  // guardarla (una sola vez; después queda el botón «Guardar en…»).
  useEffect(() => {
    const current = useYoutubeStore.getState().phase;
    if (current.kind !== "done" || current.asked) return;
    useYoutubeStore.getState().setPhase({ ...current, asked: true });
    void promptSave(current.result);
  }, []);

  const valid = looksLikeYoutubeUrl(url);
  const working = phase.kind === "working";

  const addToLibrary = async (result: YoutubeDownloadResult) => {
    try {
      const { assets } = await importAudioFilesFromPaths([{ fileName: result.fileName, sourcePath: result.path }]);
      library.mergeLibraryAssets(assets);
      await library.refreshLibraryState({ preserveAssets: assets });
      const current = useYoutubeStore.getState().phase;
      if (current.kind === "done") setPhase({ ...current, added: true });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const save = async (result: YoutubeDownloadResult) => {
    try {
      const savedTo = await askWhereToSave(result);
      const current = useYoutubeStore.getState().phase;
      if (savedTo && current.kind === "done") setPhase({ ...current, savedTo });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const separate = async (result: YoutubeDownloadResult) => {
    try {
      const bytes = await youtubeReadFile(result.path);
      setPhase({ kind: "idle" });
      close();
      // A la ventana del separador, con la canción ya elegida: ahí se prueba
      // la conexión (Colab o Kaggle) y se eligen las opciones.
      openSeparatorWith({ file: new Blob([bytes]), fileName: result.fileName, title: result.title });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const progress = phase.kind === "working" ? phase.progress : null;
  const percent = progress && progress.percent >= 0 ? Math.round(progress.percent) : null;
  const status = !progress
    ? t(toolsReady ? "youtube.starting" : "youtube.preparingTools")
    : progress.stage === "tools"
      ? t("youtube.downloadingTools", { name: progress.detail })
      : progress.stage === "convert"
        ? t("youtube.converting")
        : progress.detail
          ? t("youtube.downloadingTitle", { title: progress.detail })
          : t("youtube.downloading");

  return (
    <div className="lt-modal-backdrop" onClick={working ? undefined : close}>
      <section
        className="lt-settings-modal lt-export-modal lt-render-modal lt-youtube-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lt-youtube-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="lt-settings-modal-header lt-minimizable-header">
          <div>
            <span className="lt-settings-modal-eyebrow">{t("youtube.eyebrow")}</span>
            <h2 id="lt-youtube-title">{t("youtube.title")}</h2>
            <p>{t("youtube.intro")}</p>
          </div>
          <button
            type="button"
            className="lt-minimize-button"
            title={t("youtube.minimize")}
            aria-label={t("youtube.minimize")}
            onClick={close}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              minimize
            </span>
          </button>
        </header>

        <div className="lt-settings-modal-body lt-render-modal-body">
          <label className="lt-settings-field">
            <span className="lt-settings-field-label">{t("youtube.link")}</span>
            <input
              type="url"
              value={url}
              spellCheck={false}
              placeholder="https://www.youtube.com/watch?v=…"
              disabled={working}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void startYoutubeDownload();
              }}
            />
          </label>
          {url && !valid ? <p className="lt-render-warning">{t("youtube.invalidLink")}</p> : null}

          <fieldset className="lt-render-section">
            <legend className="lt-settings-field-label">{t("youtube.quality")}</legend>
            <label className="lt-youtube-option">
              <input type="radio" checked={wav} disabled={working} onChange={() => setWav(true)} />
              <span>
                <strong>{t("youtube.wav")}</strong>
                <small>{t("youtube.wavHint")}</small>
              </span>
            </label>
            <label className="lt-youtube-option">
              <input type="radio" checked={!wav} disabled={working} onChange={() => setWav(false)} />
              <span>
                <strong>{t("youtube.original")}</strong>
                <small>{t("youtube.originalHint")}</small>
              </span>
            </label>
          </fieldset>

          {toolsReady === false && phase.kind === "idle" ? (
            <p className="lt-render-hint">{t("youtube.firstTime")}</p>
          ) : null}

          {working ? (
            <div aria-live="polite">
              <p className="lt-render-status">{status}</p>
              <div className="lt-render-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? 0}>
                <div
                  className={`lt-render-progress-fill ${percent === null ? "is-indeterminate" : ""}`}
                  style={{ width: `${percent === null ? 35 : Math.max(3, percent)}%` }}
                />
              </div>
              <p className="lt-render-hint">
                {percent !== null ? `${percent}% · ` : ""}
                {t("youtube.minimizeHint")}
              </p>
            </div>
          ) : null}

          {phase.kind === "done" ? (
            <div aria-live="polite">
              <p className="lt-render-status">{t("youtube.done", { title: phase.result.title })}</p>
              <p className="lt-render-hint">
                {phase.result.converted ? t("youtube.doneWav") : t("youtube.doneOriginal")}
              </p>
              {phase.savedTo ? <p className="lt-render-hint">{t("youtube.savedTo", { path: phase.savedTo })}</p> : null}
              {phase.added ? <p className="lt-render-hint">{t("youtube.added")}</p> : null}
            </div>
          ) : null}

          {phase.kind === "error" ? <p className="lt-render-warning">{t("youtube.error", { error: phase.message })}</p> : null}

          <p className="lt-render-hint lt-youtube-legal">{t("youtube.legal")}</p>
        </div>

        <div className="lt-inline-actions lt-export-modal-actions">
          {phase.kind === "done" ? (
            <>
              <button type="button" className="lt-secondary-button" onClick={() => setPhase({ kind: "idle" })}>
                {t("youtube.another")}
              </button>
              <button type="button" className="lt-secondary-button" onClick={() => void save(phase.result)}>
                {t("youtube.saveTo")}
              </button>
              {!phase.added ? (
                <button type="button" className="lt-secondary-button" onClick={() => void addToLibrary(phase.result)}>
                  {t("youtube.addToLibrary")}
                </button>
              ) : null}
              <button type="button" className="is-primary" onClick={() => void separate(phase.result)}>
                {t("youtube.separate")}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="lt-secondary-button" onClick={close}>
                {t(working ? "youtube.minimize" : "youtube.close")}
              </button>
              <button
                type="button"
                className="is-primary"
                disabled={!valid || working}
                onClick={() => void startYoutubeDownload()}
              >
                {t("youtube.download")}
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
