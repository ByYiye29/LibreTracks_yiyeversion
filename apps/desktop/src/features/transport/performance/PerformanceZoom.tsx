import { useContext, useEffect } from "react";
import { useTranslation } from "react-i18next";

import { OVERVIEW_MAX_ZOOM, ZoomWindowContext, followOffset, type ZoomWindow } from "../setlist/OverviewZoom";
import { useSetlistStore } from "../setlist/setlistStore";

/** Each − / + step multiplies or divides the zoom by this. */
export const PERFORMANCE_ZOOM_STEP = 1.5;
const MAX_LOG = Math.log2(OVERVIEW_MAX_ZOOM);

/** Hands the waveform's zoom window to whoever needs it outside the band
 * (the lanes, the zoom buttons). Rendered inside OverviewZoom. */
export function ZoomWindowBridge({ target }: { target: { current: ZoomWindow | null } }) {
  const zoomWindow = useContext(ZoomWindowContext);
  useEffect(() => {
    target.current = zoomWindow;
    return () => {
      if (target.current === zoomWindow) target.current = null;
    };
  }, [target, zoomWindow]);
  return null;
}

/**
 * The zoom of the song: − / + and a bar between them (1× = the whole song,
 * up to 32×). The same zoom as pinching or Ctrl+wheel over the waveform; the
 * tempo and pitch lanes follow it. A button zoom keeps the playhead in view.
 */
export function PerformanceZoom({
  zoomWindowRef,
  getFocusFraction,
  compact = false,
}: {
  zoomWindowRef: { readonly current: ZoomWindow | null };
  /** Where in the song (0..1) to keep in view: the playhead. */
  getFocusFraction: () => number;
  /** Phone rail: only the buttons. */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const zoom = useSetlistStore((state) => state.overviewZoom);
  const setZoom = useSetlistStore((state) => state.setOverviewZoom);

  const apply = (next: number) => {
    const clamped = Math.max(1, Math.min(OVERVIEW_MAX_ZOOM, next));
    setZoom(clamped);
    // Once the band has the new width, bring the playhead into view.
    requestAnimationFrame(() => {
      const zoomWindow = zoomWindowRef.current;
      if (!zoomWindow?.panBy || !(zoomWindow.width > 0)) return;
      const fraction = Math.max(0, Math.min(1, getFocusFraction()));
      const target = followOffset(fraction, zoomWindow.width, clamped);
      zoomWindow.panBy(target - zoomWindow.offset);
    });
  };

  return (
    <div className={`lt-performance-zoom${compact ? " is-compact" : ""}`} role="group" aria-label={t("performanceView.zoom.label")}>
      <button
        type="button"
        className="lt-performance-zoom-button"
        aria-label={t("performanceView.zoom.out")}
        title={t("performanceView.zoom.out")}
        disabled={zoom <= 1}
        onClick={() => apply(zoom / PERFORMANCE_ZOOM_STEP)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">zoom_out</span>
      </button>
      {compact ? null : (
        <input
          type="range"
          className="lt-performance-zoom-bar"
          min={0}
          max={MAX_LOG}
          step={0.05}
          value={Math.log2(zoom)}
          aria-label={t("performanceView.zoom.bar")}
          aria-valuetext={`${zoom.toFixed(1)}×`}
          title={`${t("performanceView.zoom.bar")} · ${zoom.toFixed(1)}×`}
          onChange={(event) => apply(2 ** Number(event.target.value))}
        />
      )}
      <button
        type="button"
        className="lt-performance-zoom-button"
        aria-label={t("performanceView.zoom.in")}
        title={t("performanceView.zoom.in")}
        disabled={zoom >= OVERVIEW_MAX_ZOOM}
        onClick={() => apply(zoom * PERFORMANCE_ZOOM_STEP)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">zoom_in</span>
      </button>
    </div>
  );
}
