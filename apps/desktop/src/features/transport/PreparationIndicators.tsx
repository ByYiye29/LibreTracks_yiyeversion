import { memo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import {
  selectAudioPreparationUiState,
  usePreparationStatusStore,
} from "./preparationStatusStore";
import { usePendingPitchStore } from "./tempo/pendingPitchStore";

/**
 * «Preparando audio…» y la línea de estado (aviso de audio transpuesto o
 * `status`). Se suscribe sola al store para que el progreso, que cambia cada
 * pocos cientos de ms durante minutos, no re-renderice TransportPanelContent.
 */
export const PreparationIndicators = memo(function PreparationIndicators({
  status,
}: {
  status: string;
}) {
  const { t } = useTranslation();
  const audioPreparationUiState = usePreparationStatusStore(
    selectAudioPreparationUiState,
  );
  const pitchPrepareUiState = usePreparationStatusStore((state) => state.pitch);
  const canRevertPitch = usePendingPitchStore(
    (state) => state.undo !== null && state.revert !== null,
  );
  // Con porcentaje (y sin error) el aviso de tono es una tarjeta con barra,
  // como «Preparando audio…»; sin él sigue siendo la línea de estado.
  const pitchCard =
    pitchPrepareUiState.active &&
    !pitchPrepareUiState.error &&
    pitchPrepareUiState.percent !== undefined;
  const pitchPercent = Math.max(0, Math.min(100, pitchPrepareUiState.percent ?? 0));
  const statusLine =
    pitchPrepareUiState.active && !pitchCard
      ? `${pitchPrepareUiState.message}${
          pitchPrepareUiState.error ? `: ${pitchPrepareUiState.error}` : ""
        }`
      : status;
  // La X oculta ese aviso; uno distinto vuelve a salir. El cierre
  // automático (~5 s, en TransportPanelContent) sigue igual: al vaciarse la
  // línea se olvida lo descartado, y el mismo aviso puede volver más tarde.
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (statusLine === "" && dismissed !== null) setDismissed(null);

  return (
    <>
      {audioPreparationUiState.active ? (
        <div
          className="lt-source-prep-indicator"
          aria-live="polite"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(audioPreparationUiState.percent)}
        >
          <div className="lt-source-prep-line">
            <span className="lt-source-prep-label">
              {t("transport.status.preparingAudio")}
            </span>
            <span className="lt-source-prep-detail">
              {t("transport.status.tracksReady", {
                ready: audioPreparationUiState.readyCount,
                total: audioPreparationUiState.total,
              })}{" "}
              {Math.round(audioPreparationUiState.percent)}%
            </span>
          </div>
          <div className="lt-source-prep-bar">
            <span
              style={{
                width: `${Math.max(0, Math.min(100, audioPreparationUiState.percent))}%`,
              }}
            />
          </div>
          {audioPreparationUiState.failedCount > 0 ? (
            <span className="lt-source-prep-failed">
              {t("transport.status.sourcesFailed", {
                count: audioPreparationUiState.failedCount,
              })}
            </span>
          ) : null}
        </div>
      ) : null}

      {pitchCard ? (
        <div
          className={`lt-source-prep-indicator lt-pitch-prep-indicator${
            audioPreparationUiState.active ? " is-stacked" : ""
          }`}
          aria-live="polite"
        >
          <div className="lt-source-prep-line">
            <span className="lt-source-prep-label">
              {t("transport.status.preparingTransposedAudio")}
            </span>
            <span className="lt-source-prep-detail">{Math.round(pitchPercent)}%</span>
          </div>
          <div
            className="lt-source-prep-bar"
            role="progressbar"
            aria-label={t("transport.status.preparingTransposedAudio")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pitchPercent)}
          >
            <span style={{ width: `${pitchPercent}%` }} />
          </div>
          {pitchPrepareUiState.prerender && canRevertPitch ? (
            <button
              type="button"
              className="lt-pitch-prep-cancel"
              title={t("transport.status.cancelTransposedAudioHint")}
              onClick={() => usePendingPitchStore.getState().revert?.()}
            >
              {t("transport.status.cancelTransposedAudio")}
            </button>
          ) : null}
        </div>
      ) : null}

      {statusLine !== "" && statusLine !== dismissed
        ? // Por portal y fijo: por encima de modales y editores (el editor de
          // arreglos tapaba el error que él mismo provocaba).
          createPortal(
            <div className="lt-status-overlay" aria-live="polite">
              <span>{statusLine}</span>
              <button
                type="button"
                className="lt-status-overlay-close"
                aria-label={t("common.close")}
                title={t("common.close")}
                onClick={() => setDismissed(statusLine)}
              >
                <span className="material-symbols-outlined" aria-hidden="true">
                  close
                </span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  );
});
