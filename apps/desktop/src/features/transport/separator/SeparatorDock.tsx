import { useEffect, useState } from "react";
import { isMobileApp } from "../desktopApi";
import { useTranslation } from "react-i18next";

import type { SeparatorJob } from "./separatorClient";
import { formatDuration, jobPercent, runningStage, stageSecondsLeft } from "./separatorFlow";
import { useYoutubeStore } from "../youtube/YoutubeModal";
import { chooseStemsFolder, importSeparation } from "./separatorImport";
import { useSeparatorJobs, type BackgroundSeparation } from "./separatorJobs";
import { openSeparator } from "./separatorStore";
import { SeparatorIdlePrompt } from "./SeparatorPowerControls";
import { useSeparatorPower } from "./separatorPower";

/**
 * Por qué falló una separación, en palabras del usuario. Sin motivo (el
 * separador no lo dio), indica cómo recuperarla desde el cuaderno.
 */
export function separationErrorText(
  t: (key: string, options?: Record<string, unknown>) => string,
  item: Pick<BackgroundSeparation, "error" | "errorKind" | "url">,
): string {
  if (item.errorKind && item.errorKind !== "other") return t(`transport.separator.errors.${item.errorKind}`, { url: item.url });
  if (!item.error) return t("transport.separator.errors.unknown");
  return t("transport.separator.errors.other", { error: item.error });
}

/** Barra, etapa en curso, tiempo y lista de etapas de un trabajo. */
export function SeparationProgress({ job, compact = false }: { job: SeparatorJob; compact?: boolean }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const percent = jobPercent(job);
  const stage = runningStage(job);
  const secondsLeft = stageSecondsLeft(job, now);
  return (
    <div className="lt-separator-progress">
      <p className="lt-render-status">
        {job.status === "queued"
          ? t("transport.separator.queued", { position: job.queue_position || 1 })
          : stage
            ? stage.label
            : t("transport.separator.processing")}
      </p>
      <div className="lt-render-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <div className="lt-render-progress-fill" style={{ width: `${Math.max(3, percent)}%` }} />
      </div>
      <p className="lt-render-hint">
        {`${percent}%`}
        {secondsLeft !== null ? ` · ${t("transport.separator.stageLeft", { time: formatDuration(secondsLeft) })}` : ""}
        {job.device ? ` · ${job.device}` : ""}
      </p>
      {compact ? null : (
        <ol className="lt-separator-stages">
          {job.stages.map((item) => (
            <li key={item.key} className={`is-${item.status}`}>
              <span aria-hidden="true">
                {item.status === "done" ? "✓" : item.status === "running" ? "◐" : item.status === "error" ? "✕" : "○"}
              </span>{" "}
              {item.label}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * Las tareas en segundo plano, abajo a la derecha: separaciones (progreso y,
 * al terminar, «Ver pistas», «Importar todo» o «Guardar pistas…») y la descarga
 * de YouTube cuando su ventana está minimizada. El panel se recoge en una
 * píldora con «—» para no tapar nada; la píldora avisa cuando algo termina.
 */
export function SeparatorDock() {
  const { t } = useTranslation();
  const items = useSeparatorJobs((state) => state.items);
  const notice = useSeparatorJobs((state) => state.notice);
  const clearNotice = useSeparatorJobs((state) => state.clearNotice);
  const openPreview = useSeparatorJobs((state) => state.openPreview);
  const minimized = useSeparatorJobs((state) => state.minimized);
  const setMinimized = useSeparatorJobs((state) => state.setMinimized);
  const youtubeOpen = useYoutubeStore((state) => state.open);
  const youtubePhase = useYoutubeStore((state) => state.phase);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Separador de Modal libre: «¿Apagarlo?»
  const idle = useSeparatorPower((state) => state.idle);

  // El aviso de «lista» se va solo a los 12 s (la separación sigue en el panel).
  // El de error se queda hasta cerrarlo, con su tarea abierta para ver el motivo.
  useEffect(() => {
    if (!notice || minimized) return;
    if (notice.kind === "error") {
      setExpanded(notice.localId);
      return;
    }
    const timer = window.setTimeout(() => clearNotice(), 12000);
    return () => window.clearTimeout(timer);
  }, [notice, minimized, clearNotice]);
  const noticeItem = notice ? items.find((item) => item.localId === notice.localId) : undefined;

  const visible = items.filter((item) => item.phase !== "imported" && item.phase !== "canceled");
  const showYoutube = !youtubeOpen && (youtubePhase.kind === "working" || youtubePhase.kind === "done");
  const taskCount = visible.length + (showYoutube ? 1 : 0);
  if (taskCount === 0 && !notice && !idle) return null;

  if (minimized) {
    const busy = visible.filter((item) => item.phase === "uploading" || item.phase === "processing");
    const percents = busy.filter((item) => item.job).map((item) => jobPercent(item.job!));
    const ytPercent =
      showYoutube && youtubePhase.kind === "working" && youtubePhase.progress && youtubePhase.progress.percent >= 0
        ? Math.round(youtubePhase.progress.percent)
        : null;
    if (ytPercent !== null) percents.push(ytPercent);
    const ready =
      visible.some((item) => item.phase === "ready") || (showYoutube && youtubePhase.kind === "done");
    const percent = percents.length ? Math.round(percents.reduce((a, b) => a + b, 0) / percents.length) : null;
    const label = notice
      ? t(notice.kind === "ready" ? "transport.separator.dock.pillReady" : "transport.separator.dock.pillError")
      : busy.length > 0 || (showYoutube && youtubePhase.kind === "working")
        ? percent !== null
          ? t("transport.separator.dock.pillWorking", { count: taskCount, percent })
          : t("transport.separator.dock.pillCount", { count: taskCount })
        : ready
          ? t("transport.separator.dock.pillReady")
          : t("transport.separator.dock.pillCount", { count: taskCount });
    return (
      <div className="lt-separator-dock is-minimized" aria-live="polite">
        <SeparatorIdlePrompt />
        <button
          type="button"
          className={`lt-separator-dock-pill ${notice || ready ? "is-attention" : ""} ${notice?.kind === "error" ? "is-error" : ""}`}
          title={t("transport.separator.dock.restore")}
          onClick={() => setMinimized(false)}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            {notice?.kind === "error" ? "error" : ready || notice ? "check_circle" : "graphic_eq"}
          </span>
          <span>{label}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="lt-separator-dock" aria-live="polite">
      <div className="lt-separator-dock-bar-head">
        <span>{t("transport.separator.dock.heading")}</span>
        <button
          type="button"
          className="lt-minimize-button"
          title={t("transport.separator.dock.minimize")}
          aria-label={t("transport.separator.dock.minimize")}
          onClick={() => setMinimized(true)}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            minimize
          </span>
        </button>
      </div>
      <SeparatorIdlePrompt />
      {notice ? (
        <div className={`lt-separator-notice is-${notice.kind}`} role="status">
          <span>
            {t(notice.kind === "ready" ? "transport.separator.dock.readyNotice" : "transport.separator.dock.errorNotice", {
              title: notice.title,
            })}
            {notice.kind === "error" && noticeItem ? (
              <span className="lt-separator-notice-reason">{separationErrorText(t, noticeItem)}</span>
            ) : null}
          </span>
          {notice.kind === "ready" ? (
            <button type="button" className="lt-secondary-button is-primary" onClick={() => openPreview(notice.localId)}>
              {t("transport.separator.dock.viewTracks")}
            </button>
          ) : null}
          <button
            type="button"
            className="lt-separator-dock-close"
            aria-label={t("transport.separator.close")}
            onClick={() => clearNotice()}
          >
            ✕
          </button>
        </div>
      ) : null}
      {showYoutube ? <YoutubeDockItem /> : null}
      {visible.map((item) => (
        <DockItem
          key={item.localId}
          item={item}
          expanded={expanded === item.localId}
          onToggle={() => setExpanded((current) => (current === item.localId ? null : item.localId))}
        />
      ))}
      {visible.length > 0 ? (
        <button type="button" className="lt-separator-dock-new" onClick={() => openSeparator()}>
          {t("transport.separator.dock.newSeparation")}
        </button>
      ) : null}
    </div>
  );
}

/** La descarga de YouTube con la ventana minimizada. */
function YoutubeDockItem() {
  const { t } = useTranslation();
  const phase = useYoutubeStore((state) => state.phase);
  const show = useYoutubeStore((state) => state.show);
  const setPhase = useYoutubeStore((state) => state.setPhase);
  const percent =
    phase.kind === "working" && phase.progress && phase.progress.percent >= 0 ? Math.round(phase.progress.percent) : null;
  const title =
    phase.kind === "done"
      ? phase.result.title
      : phase.kind === "working" && phase.progress?.detail && phase.progress.stage === "download"
        ? phase.progress.detail
        : t("youtube.title");
  return (
    <div className={`lt-separator-dock-item ${phase.kind === "done" ? "is-ready" : "is-processing"}`}>
      <button type="button" className="lt-separator-dock-head" onClick={show}>
        <span className="material-symbols-outlined" aria-hidden="true">
          {phase.kind === "done" ? "check_circle" : "download"}
        </span>
        <span className="lt-separator-dock-title">{title}</span>
        <span className="lt-separator-dock-status">
          {phase.kind === "done" ? t("youtube.dockReady") : percent !== null ? `${percent}%` : t("youtube.downloading")}
        </span>
      </button>
      {phase.kind === "working" ? (
        <div className="lt-separator-dock-bar" aria-hidden="true">
          <div style={{ width: `${Math.max(3, percent ?? 3)}%` }} />
        </div>
      ) : null}
      <div className="lt-separator-dock-actions">
        <button type="button" className="lt-secondary-button is-primary" onClick={show}>
          {t("youtube.dockOpen")}
        </button>
        {phase.kind === "done" ? (
          <button type="button" className="lt-secondary-button" onClick={() => setPhase({ kind: "idle" })}>
            {t("transport.separator.dock.discard")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function DockItem({
  item,
  expanded,
  onToggle,
}: {
  item: BackgroundSeparation;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const cancel = useSeparatorJobs((state) => state.cancel);
  const dismiss = useSeparatorJobs((state) => state.dismiss);
  const openPreview = useSeparatorJobs((state) => state.openPreview);
  const percent = item.job ? jobPercent(item.job) : 0;

  const status =
    item.phase === "uploading"
      ? item.uploadPercent !== undefined
        ? t("transport.separator.uploadingPercent", { percent: item.uploadPercent })
        : t("transport.separator.uploading")
      : item.phase === "processing"
        ? `${percent}%`
        : item.phase === "ready"
          ? t("transport.separator.dock.ready")
          : item.phase === "importing"
            ? t("transport.separator.importing")
            : item.phase === "saving"
              ? t("transport.separator.dock.saving")
              : t("transport.separator.dock.failed");

  // Importar no pide carpeta (las pistas quedan una sola vez, en la sesión);
  // «Guardar en carpeta» las deja como archivos aparte.
  const importAll = async () => {
    await importSeparation(item.localId, null).catch(() => undefined);
  };

  const saveOnly = async () => {
    const folder = await chooseStemsFolder(t("transport.separator.dock.saveDialogTitle", { title: item.title }));
    if (!folder) return;
    await importSeparation(item.localId, null, { saveTo: folder, importToSetlist: false }).catch(() => undefined);
  };

  return (
    <div className={`lt-separator-dock-item is-${item.phase}`}>
      <button type="button" className="lt-separator-dock-head" aria-expanded={expanded} onClick={onToggle}>
        <span className="material-symbols-outlined" aria-hidden="true">
          {item.phase === "ready" ? "check_circle" : item.phase === "error" ? "error" : "graphic_eq"}
        </span>
        <span className="lt-separator-dock-title">{item.title}</span>
        <span className="lt-separator-dock-status">{status}</span>
      </button>
      {item.phase === "processing" && item.job ? (
        <div className="lt-separator-dock-bar" aria-hidden="true">
          <div style={{ width: `${Math.max(3, percent)}%` }} />
        </div>
      ) : null}
      {item.savedTo ? (
        <p className="lt-render-hint lt-separator-dock-saved">
          {t("transport.separator.dock.savedTo", { path: item.savedTo })}
        </p>
      ) : null}
      {expanded ? (
        <div className="lt-separator-dock-body">
          {item.phase === "processing" && item.job ? <SeparationProgress job={item.job} /> : null}
          {item.phase === "error" ? (
            <p className="lt-render-warning">{separationErrorText(t, item)}</p>
          ) : null}
        </div>
      ) : null}
      <div className="lt-separator-dock-actions">
        {item.phase === "processing" || item.phase === "uploading" ? (
          <button type="button" className="lt-secondary-button" onClick={() => void cancel(item.localId)}>
            {t("transport.separator.stop")}
          </button>
        ) : null}
        {item.phase === "ready" ? (
          <>
            <button type="button" className="lt-secondary-button is-primary" onClick={() => openPreview(item.localId)}>
              {t("transport.separator.dock.viewTracks")}
            </button>
            <button type="button" className="lt-secondary-button" onClick={() => void importAll()}>
              {t("transport.separator.dock.importAll")}
            </button>
            {!isMobileApp ? (
              <button type="button" className="lt-secondary-button" onClick={() => void saveOnly()}>
                {t("transport.separator.dock.saveStems")}
              </button>
            ) : null}
          </>
        ) : null}
        {item.phase === "ready" || item.phase === "error" ? (
          <button type="button" className="lt-secondary-button" onClick={() => dismiss(item.localId)}>
            {t("transport.separator.dock.discard")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
