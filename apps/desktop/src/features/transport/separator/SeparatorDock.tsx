import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { SeparatorJob } from "./separatorClient";
import { formatDuration, jobPercent, runningStage, stageSecondsLeft } from "./separatorFlow";
import { importSeparation } from "./separatorImport";
import { useSeparatorJobs, type BackgroundSeparation } from "./separatorJobs";
import { openSeparator } from "./separatorStore";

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
 * Las separaciones en segundo plano, abajo a la derecha: progreso mientras se
 * separan y, al terminar, «Ver pistas» (vista previa) o «Importar todo». Se ve
 * en todas las vistas; la ventana del separador no hace falta tenerla abierta.
 */
export function SeparatorDock() {
  const { t } = useTranslation();
  const items = useSeparatorJobs((state) => state.items);
  const notice = useSeparatorJobs((state) => state.notice);
  const clearNotice = useSeparatorJobs((state) => state.clearNotice);
  const openPreview = useSeparatorJobs((state) => state.openPreview);
  const [expanded, setExpanded] = useState<string | null>(null);

  // El aviso de fin se va solo a los 12 s (la separación sigue en el panel).
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => clearNotice(), 12000);
    return () => window.clearTimeout(timer);
  }, [notice, clearNotice]);

  const visible = items.filter((item) => item.phase !== "imported" && item.phase !== "canceled");
  if (visible.length === 0 && !notice) return null;

  return (
    <div className="lt-separator-dock" aria-live="polite">
      {notice ? (
        <div className={`lt-separator-notice is-${notice.kind}`} role="status">
          <span>
            {t(notice.kind === "ready" ? "transport.separator.dock.readyNotice" : "transport.separator.dock.errorNotice", {
              title: notice.title,
            })}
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
      ? t("transport.separator.uploading")
      : item.phase === "processing"
        ? `${percent}%`
        : item.phase === "ready"
          ? t("transport.separator.dock.ready")
          : item.phase === "importing"
            ? t("transport.separator.importing")
            : t("transport.separator.dock.failed");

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
      {expanded ? (
        <div className="lt-separator-dock-body">
          {item.phase === "processing" && item.job ? <SeparationProgress job={item.job} /> : null}
          {item.phase === "error" ? (
            <p className="lt-render-warning">
              {item.errorKind && item.errorKind !== "other"
                ? t(`transport.separator.errors.${item.errorKind}`, { url: item.url })
                : t("transport.separator.errors.other", { error: item.error ?? "" })}
            </p>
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
            <button
              type="button"
              className="lt-secondary-button"
              onClick={() => void importSeparation(item.localId, null).catch(() => undefined)}
            >
              {t("transport.separator.dock.importAll")}
            </button>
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
