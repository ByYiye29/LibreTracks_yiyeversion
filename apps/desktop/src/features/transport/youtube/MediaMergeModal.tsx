import { useState } from "react";
import { useTranslation } from "react-i18next";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { create } from "zustand";

import { listenToMergeProgress, mediaMergeVideoAudio, youtubePrepareTools, youtubeToolsStatus } from "../desktopApi";

/**
 * Herramientas › «Unir video y audio…»: un video (por ejemplo bajado de YouTube) con
 * el audio que se editó aparte en un DAW, en un solo MP4. La imagen no se recomprime;
 * el audio nuevo reemplaza al del video o se suma a él, y se puede correr unos
 * milisegundos para que coincida con la imagen.
 */
type MergeState = { open: boolean; show: () => void; close: () => void };
export const useMediaMergeStore = create<MergeState>()((set) => ({
  open: false,
  show: () => set({ open: true }),
  close: () => set({ open: false }),
}));
export const openMediaMerge = () => useMediaMergeStore.getState().show();

const VIDEO_EXTENSIONS = ["mp4", "mov", "m4v", "mkv", "webm"];
const AUDIO_EXTENSIONS = ["wav", "aif", "aiff", "flac", "mp3", "m4a", "aac", "ogg", "opus"];

type Phase =
  | { kind: "idle" }
  | { kind: "working"; percent: number | null; tools: boolean }
  | { kind: "done"; path: string }
  | { kind: "error"; message: string };

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function MediaMergeModal() {
  const open = useMediaMergeStore((state) => state.open);
  if (!open) return null;
  return <MediaMergeDialog />;
}

function MediaMergeDialog() {
  const { t } = useTranslation();
  const close = useMediaMergeStore((state) => state.close);
  const [video, setVideo] = useState<string | null>(null);
  const [audio, setAudio] = useState<string | null>(null);
  const [mode, setMode] = useState<"replace" | "mix">("replace");
  const [offsetMs, setOffsetMs] = useState(0);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const working = phase.kind === "working";

  const pick = async (kind: "video" | "audio") => {
    const chosen = await openDialog({
      multiple: false,
      filters: [
        kind === "video"
          ? { name: t("mediaMerge.videoFilter"), extensions: VIDEO_EXTENSIONS }
          : { name: t("mediaMerge.audioFilter"), extensions: AUDIO_EXTENSIONS },
      ],
    }).catch(() => null);
    if (typeof chosen !== "string" || !chosen) return;
    if (kind === "video") setVideo(chosen);
    else setAudio(chosen);
    if (phase.kind !== "working") setPhase({ kind: "idle" });
  };

  const merge = async () => {
    if (!video || !audio || working) return;
    const dir = await openDialog({ directory: true, multiple: false }).catch(() => null);
    if (typeof dir !== "string" || !dir) return;
    let stop: (() => void) | null = null;
    try {
      const status = await youtubeToolsStatus().catch(() => null);
      if (!status?.ffmpeg) {
        setPhase({ kind: "working", percent: null, tools: true });
        await youtubePrepareTools(true);
      }
      setPhase({ kind: "working", percent: 0, tools: false });
      stop = await listenToMergeProgress((percent) =>
        setPhase({ kind: "working", percent: percent >= 0 ? Math.round(percent) : null, tools: false }),
      ).catch(() => null);
      const path = await mediaMergeVideoAudio({ video, audio, dir, offsetSeconds: offsetMs / 1000, mode });
      setPhase({ kind: "done", path });
    } catch (cause) {
      setPhase({ kind: "error", message: String(cause) });
    } finally {
      stop?.();
    }
  };

  const percent = phase.kind === "working" ? phase.percent : null;

  return (
    <div className="lt-modal-backdrop" onClick={working ? undefined : close}>
      <section
        className="lt-settings-modal lt-export-modal lt-render-modal lt-youtube-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lt-media-merge-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="lt-settings-modal-header">
          <div>
            <span className="lt-settings-modal-eyebrow">{t("youtube.eyebrow")}</span>
            <h2 id="lt-media-merge-title">{t("mediaMerge.title")}</h2>
            <p>{t("mediaMerge.intro")}</p>
          </div>
        </header>

        <div className="lt-settings-modal-body lt-render-modal-body">
          <div className="lt-settings-field">
            <span className="lt-settings-field-label">{t("mediaMerge.video")}</span>
            <div className="lt-render-track-tools">
              <button type="button" className="lt-secondary-button" disabled={working} onClick={() => void pick("video")}>
                {t("mediaMerge.chooseVideo")}
              </button>
              <span className="lt-render-hint">{video ? fileName(video) : t("mediaMerge.none")}</span>
            </div>
          </div>
          <div className="lt-settings-field">
            <span className="lt-settings-field-label">{t("mediaMerge.audio")}</span>
            <div className="lt-render-track-tools">
              <button type="button" className="lt-secondary-button" disabled={working} onClick={() => void pick("audio")}>
                {t("mediaMerge.chooseAudio")}
              </button>
              <span className="lt-render-hint">{audio ? fileName(audio) : t("mediaMerge.none")}</span>
            </div>
          </div>

          <fieldset className="lt-render-section">
            <legend className="lt-settings-field-label">{t("mediaMerge.how")}</legend>
            <label className="lt-youtube-option">
              <input type="radio" checked={mode === "replace"} disabled={working} onChange={() => setMode("replace")} />
              <span>
                <strong>{t("mediaMerge.replace")}</strong>
                <small>{t("mediaMerge.replaceHint")}</small>
              </span>
            </label>
            <label className="lt-youtube-option">
              <input type="radio" checked={mode === "mix"} disabled={working} onChange={() => setMode("mix")} />
              <span>
                <strong>{t("mediaMerge.mix")}</strong>
                <small>{t("mediaMerge.mixHint")}</small>
              </span>
            </label>
          </fieldset>

          <label className="lt-settings-field">
            <span className="lt-settings-field-label">{t("mediaMerge.offset")}</span>
            <input
              type="number"
              step={10}
              value={offsetMs}
              disabled={working}
              onChange={(event) => setOffsetMs(Number(event.target.value) || 0)}
            />
            <small className="lt-render-hint">{t("mediaMerge.offsetHint")}</small>
          </label>

          {working ? (
            <div aria-live="polite">
              <p className="lt-render-status">
                {phase.kind === "working" && phase.tools ? t("mediaMerge.preparing") : t("mediaMerge.working")}
              </p>
              <div className="lt-render-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? 0}>
                <div
                  className={`lt-render-progress-fill ${percent === null ? "is-indeterminate" : ""}`}
                  style={{ width: `${percent === null ? 35 : Math.max(3, percent)}%` }}
                />
              </div>
            </div>
          ) : null}
          {phase.kind === "done" ? (
            <p className="lt-render-status" aria-live="polite">
              {t("mediaMerge.done", { path: phase.path })}
            </p>
          ) : null}
          {phase.kind === "error" ? (
            <p className="lt-render-warning">{t("mediaMerge.error", { error: phase.message })}</p>
          ) : null}
        </div>

        <div className="lt-inline-actions lt-export-modal-actions">
          <button type="button" className="lt-secondary-button" disabled={working} onClick={close}>
            {t("youtube.close")}
          </button>
          <button type="button" className="is-primary" disabled={!video || !audio || working} onClick={() => void merge()}>
            {t("mediaMerge.mergeAndSave")}
          </button>
        </div>
      </section>
    </div>
  );
}
