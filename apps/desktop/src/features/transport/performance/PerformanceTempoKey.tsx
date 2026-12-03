import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  formatBpm,
  formatTransposeSemitones,
  transposeKey,
  type SongRegionSummary,
} from "@libretracks/shared/models";

import { PendingPitchApplyBar } from "../tempo/PendingPitchApplyBar";
import { RegionTempoControl } from "../timeline/RegionTempoControl";

export type PerformanceTempoKeyActions = {
  /** Tempo general de la canción: sus puntos de tempo cambian en proporción. */
  onTempoChange: (region: SongRegionSummary, bpm: number) => void;
  /** Tono general (semitonos desde el original) de la canción. */
  onTransposeChange: (region: SongRegionSummary, semitones: number) => void;
};

const TRANSPOSE_LIMIT = 12;

function Popover({
  label,
  readout,
  disabled,
  children,
}: {
  label: string;
  readout: ReactNode;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <span className="lt-performance-popover-anchor" ref={rootRef}>
      <button
        type="button"
        className={`lt-performance-transport-readout is-editable${open ? " is-active" : ""}`}
        aria-label={label}
        title={label}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        {readout}
      </button>
      {open ? (
        <div className="lt-performance-popover" role="dialog" aria-label={label}>
          {children}
        </div>
      ) : null}
    </span>
  );
}

/**
 * El BPM y el tono de la barra de Performance: se tocan para subir o bajar el
 * tempo general de la canción (sus puntos de tempo cambian en la misma
 * proporción) y su tono general.
 */
export function PerformanceTempoKey({
  region,
  bpm,
  songKey,
  actions,
  disabled,
}: {
  region: SongRegionSummary | null;
  bpm: number | undefined;
  songKey: string | null;
  actions?: PerformanceTempoKeyActions;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const bpmText = Number.isFinite(bpm) ? formatBpm(bpm as number) : "—";
  if (!region || !actions) {
    return (
      <>
        <span className="lt-performance-transport-readout" title={t("performanceView.transport.bpm")}>
          {bpmText}
        </span>
        <span className="lt-performance-transport-readout" title={t("performanceView.transport.key")}>
          {songKey ?? "—"}
        </span>
      </>
    );
  }
  const current = Number.isFinite(bpm) ? (bpm as number) : 120;
  const original = region.warpEnabled && region.warpSourceBpm ? region.warpSourceBpm : current;
  const transpose = region.transposeSemitones;
  const setTranspose = (next: number) => {
    const clamped = Math.max(-TRANSPOSE_LIMIT, Math.min(TRANSPOSE_LIMIT, Math.round(next)));
    if (clamped !== transpose) actions.onTransposeChange(region, clamped);
  };
  const originalKey = transposeKey(region.key, 0);
  const keys = originalKey
    ? Array.from({ length: 12 }, (_, step) => {
        const offset = step - 5; // −5 … +6
        return { offset, name: transposeKey(region.key, offset) ?? "" };
      })
    : [];

  return (
    <>
      <Popover label={t("performanceView.transport.bpmEdit")} readout={bpmText} disabled={disabled}>
        <RegionTempoControl
          key={region.id}
          currentBpm={current}
          originalBpm={original}
          disabled={Boolean(disabled)}
          onChange={(next) => actions.onTempoChange(region, next)}
        />
        <small className="lt-performance-popover-hint">{t("performanceView.transport.bpmHint")}</small>
        <PendingPitchApplyBar regionId={region.id} />
      </Popover>
      <Popover label={t("performanceView.transport.keyEdit")} readout={songKey ?? "—"} disabled={disabled}>
        <div className="lt-performance-key-stepper">
          <button
            type="button"
            aria-label={t("performanceView.transport.keyDown")}
            disabled={transpose <= -TRANSPOSE_LIMIT}
            onClick={() => setTranspose(transpose - 1)}
          >
            −
          </button>
          <span className="lt-performance-key-value">
            {songKey ?? "—"} <small>({formatTransposeSemitones(transpose)})</small>
          </span>
          <button
            type="button"
            aria-label={t("performanceView.transport.keyUp")}
            disabled={transpose >= TRANSPOSE_LIMIT}
            onClick={() => setTranspose(transpose + 1)}
          >
            +
          </button>
        </div>
        {keys.length ? (
          <div className="lt-performance-key-grid" role="group" aria-label={t("performanceView.transport.key")}>
            {keys.map(({ offset, name }) => (
              <button
                key={offset}
                type="button"
                className={(((offset - transpose) % 12) + 12) % 12 === 0 ? "is-active" : undefined}
                onClick={() => setTranspose(offset)}
              >
                {name}
              </button>
            ))}
          </div>
        ) : null}
        <button
          type="button"
          className="lt-performance-key-reset"
          disabled={transpose === 0}
          onClick={() => setTranspose(0)}
        >
          {t("performanceView.transport.keyOriginal", { key: originalKey ?? "" })}
        </button>
        <PendingPitchApplyBar regionId={region.id} />
      </Popover>
    </>
  );
}
