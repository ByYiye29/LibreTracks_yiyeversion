import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import type { LibraryAssetSummary } from "@libretracks/shared/models";

import {
  importAudioFilesFromPaths,
  listenToYoutubeProgress,
  youtubeDownloadAudio,
  youtubePrepareTools,
  youtubeReadFile,
  youtubeToolsStatus,
  type YoutubeDownloadResult,
  type YoutubeProgress,
} from "../desktopApi";
import { readSeparatorPrefs } from "../separator/separatorFlow";
import { useSeparatorJobs } from "../separator/separatorJobs";

/** Si la ventana «Descargar audio de YouTube» está abierta. */
export const useYoutubeStore = create<{ open: boolean; show: () => void; close: () => void }>()((set) => ({
  open: false,
  show: () => set({ open: true }),
  close: () => set({ open: false }),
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

type LibraryDeps = {
  mergeLibraryAssets: (assets: LibraryAssetSummary[]) => void;
  refreshLibraryState: (options?: { preserveAssets?: LibraryAssetSummary[] }) => Promise<unknown> | unknown;
};

type Phase =
  | { kind: "idle" }
  | { kind: "working"; progress: YoutubeProgress | null }
  | { kind: "done"; result: YoutubeDownloadResult; added: boolean }
  | { kind: "error"; message: string };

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
  const close = useYoutubeStore((state) => state.close);
  const [url, setUrl] = useState("");
  const [wav, setWav] = useState(true);
  const [toolsReady, setToolsReady] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });

  useEffect(() => {
    void youtubeToolsStatus()
      .then((status) => setToolsReady(status.ready))
      .catch(() => setToolsReady(false));
  }, []);

  useEffect(() => {
    let dispose: (() => void) | null = null;
    let active = true;
    void listenToYoutubeProgress((progress) => {
      setPhase((current) => (current.kind === "working" ? { kind: "working", progress } : current));
    }).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      dispose?.();
    };
  }, []);

  const valid = looksLikeYoutubeUrl(url);
  const working = phase.kind === "working";

  const download = async () => {
    if (!valid) return;
    setPhase({ kind: "working", progress: null });
    try {
      if (!toolsReady) {
        await youtubePrepareTools();
        setToolsReady(true);
      }
      const result = await youtubeDownloadAudio(url.trim(), wav);
      setPhase({ kind: "done", result, added: false });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const addToLibrary = async (result: YoutubeDownloadResult) => {
    try {
      const { assets } = await importAudioFilesFromPaths([{ fileName: result.fileName, sourcePath: result.path }]);
      library.mergeLibraryAssets(assets);
      await library.refreshLibraryState({ preserveAssets: assets });
      setPhase({ kind: "done", result, added: true });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    }
  };

  const separate = async (result: YoutubeDownloadResult) => {
    try {
      const bytes = await youtubeReadFile(result.path);
      useSeparatorJobs
        .getState()
        .start(new Blob([bytes]), result.fileName, result.title, readSeparatorPrefs());
      close();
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
        <header className="lt-settings-modal-header">
          <div>
            <span className="lt-settings-modal-eyebrow">{t("youtube.eyebrow")}</span>
            <h2 id="lt-youtube-title">{t("youtube.title")}</h2>
            <p>{t("youtube.intro")}</p>
          </div>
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
                if (event.key === "Enter") void download();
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
              {percent !== null ? <p className="lt-render-hint">{`${percent}%`}</p> : null}
            </div>
          ) : null}

          {phase.kind === "done" ? (
            <div aria-live="polite">
              <p className="lt-render-status">{t("youtube.done", { title: phase.result.title })}</p>
              <p className="lt-render-hint">
                {phase.result.converted ? t("youtube.doneWav") : t("youtube.doneOriginal")}
              </p>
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
              <button type="button" className="lt-secondary-button" disabled={working} onClick={close}>
                {t("youtube.close")}
              </button>
              <button type="button" className="is-primary" disabled={!valid || working} onClick={() => void download()}>
                {t("youtube.download")}
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
