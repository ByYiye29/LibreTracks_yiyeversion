import { useContext, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { drawnGridSetting } from "@libretracks/shared/gridMode";
import { getSongBaseTimeSignature, type SongRegionSummary, type SongView } from "@libretracks/shared/models";
import {
  drawPlacementGrid,
  placementGridLines,
  snapToPlacementGrid,
  songGridBetween,
} from "@libretracks/shared/placementGrid";
import type { TransportSnapshot } from "@libretracks/shared/models";

import { undoAction } from "../desktopApi";
import { GridMenuButton } from "../grid/GridMenuButton";
import { useGridSettingStore } from "../grid/gridSettingStore";
import type { TimelineMenus } from "../menus/timelineMenus";
import { ZoomWindowContext } from "./OverviewZoom";
import { usePlacementStore, type PlacementKind } from "./placementStore";

/**
 * The grid over the song band while placing: inside the zoomed layer, so it
 * slides and zooms with the waveform. It draws only the stretch on screen and
 * gets finer as the zoom goes in (every mode of the «Grid» menu; with Off the
 * lines stay and the point lands where tapped). A tap opens the section or
 * cue list at that grid point; a drag still slides the song.
 */
export function PlacementGridLayer({
  song,
  region,
  menus,
}: {
  song: SongView;
  region: SongRegionSummary;
  menus: TimelineMenus;
}) {
  const kind = usePlacementStore((state) => state.kind);
  const setting = useGridSettingStore((state) => state.setting);
  const zoomWindow = useContext(ZoomWindowContext);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapRef = useRef<number[]>([]);
  const [pin, setPin] = useState<number | null>(null);

  useEffect(() => {
    if (!kind) return;
    let frame = 0;
    let lastKey = "";
    const beatUnit = Number(getSongBaseTimeSignature(song).split("/")[1]) || 4;
    const draw = () => {
      const host = hostRef.current;
      const canvas = canvasRef.current;
      if (host && canvas) {
        const layerWidth = host.clientWidth;
        const height = host.clientHeight;
        const offset = zoomWindow?.offset ?? 0;
        const viewWidth = Math.min(layerWidth, zoomWindow?.width || layerWidth);
        const key = `${offset.toFixed(1)}|${layerWidth}|${viewWidth}|${height}`;
        if (key !== lastKey && layerWidth > 0 && viewWidth > 0) {
          lastKey = key;
          const duration = Math.max(0.001, region.endSeconds - region.startSeconds);
          const pps = layerWidth / duration;
          const viewStart = region.startSeconds + offset / pps;
          const viewEnd = viewStart + viewWidth / pps;
          const margin = (viewEnd - viewStart) * 0.1;
          const grid = placementGridLines(songGridBetween(song, viewStart - margin, viewEnd + margin), pps, setting, {
            drawnSetting: drawnGridSetting(),
            beatUnit,
          });
          snapRef.current = grid.snap.filter(
            (t) => t >= region.startSeconds - 1e-6 && t <= region.endSeconds + 1e-6,
          );
          const ratio = Math.min(3, window.devicePixelRatio || 1);
          canvas.width = Math.round(viewWidth * ratio);
          canvas.height = Math.round(height * ratio);
          canvas.style.left = `${offset}px`;
          canvas.style.width = `${viewWidth}px`;
          canvas.style.height = `${height}px`;
          const context = canvas.getContext("2d");
          if (context) {
            context.setTransform(ratio, 0, 0, ratio, 0, 0);
            context.clearRect(0, 0, viewWidth, height);
            drawPlacementGrid(
              context,
              grid.lines,
              (seconds) => (seconds - viewStart) * pps,
              0,
              height,
              viewWidth,
              setting.mode === "off",
            );
          }
        }
      }
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(frame);
  }, [kind, song, region.startSeconds, region.endSeconds, setting, zoomWindow]);

  useEffect(() => {
    if (!kind) setPin(null);
  }, [kind]);

  if (!kind) return null;

  const pick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const fraction = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
    const raw = region.startSeconds + fraction * (region.endSeconds - region.startSeconds);
    const at = setting.mode === "off" ? raw : snapToPlacementGrid(raw, snapRef.current);
    setPin(at);
    // The list opens where the finger is.
    menus.openMenu(event, "", []);
    if (kind === "section") menus.openCreateSectionKindMenu(at);
    else if (kind === "cue") menus.openCreateCueKindMenu(at);
    else menus.openCreateMarkerKindMenu(at);
  };
  const duration = Math.max(0.001, region.endSeconds - region.startSeconds);

  return (
    <div className="lt-placement-layer" ref={hostRef} onClick={pick} data-testid="placement-layer">
      <canvas ref={canvasRef} className="lt-placement-canvas" aria-hidden="true" />
      {pin !== null ? (
        <div
          className="lt-placement-pin"
          style={{ left: `${((pin - region.startSeconds) / duration) * 100}%` }}
          aria-hidden="true"
        />
      ) : null}
    </div>
  );
}

/** Start (or, pressed again, end) a round of placing on the grid. */
export function startPlacement(kind: PlacementKind, song: SongView) {
  const store = usePlacementStore.getState();
  if (store.kind === kind) store.stop();
  else store.start(kind, song.sectionMarkers.length);
}

/**
 * The bar over the song while placing: what is being inserted, the «Grid»
 * menu (all its modes), the zoom when the view has one, and Deshacer /
 * Cancelar / Guardar.
 */
export function PlacementBar({
  song,
  zoom,
  runAction,
  onSnapshotApplied,
}: {
  song: SongView;
  zoom?: ReactNode;
  runAction: (action: () => Promise<void>) => Promise<void>;
  onSnapshotApplied: (snapshot: TransportSnapshot) => void;
}) {
  const { t } = useTranslation();
  const kind = usePlacementStore((state) => state.kind);
  const baseMarkers = usePlacementStore((state) => state.baseMarkers);
  const stop = usePlacementStore((state) => state.stop);
  const setBaseMarkers = usePlacementStore((state) => state.setBaseMarkers);
  useEffect(() => {
    if (kind && baseMarkers === null) setBaseMarkers(song.sectionMarkers.length);
  }, [kind, baseMarkers, setBaseMarkers, song.sectionMarkers.length]);
  if (!kind) return null;
  const added = Math.max(0, song.sectionMarkers.length - (baseMarkers ?? song.sectionMarkers.length));
  const undo = (times: number) =>
    runAction(async () => {
      for (let i = 0; i < times; i += 1) onSnapshotApplied(await undoAction());
    });
  return (
    <div className="lt-placement-bar" role="toolbar" aria-label={t(`performanceView.placement.${kind}`)}>
      <span className="lt-placement-title">
        <strong>{t(`performanceView.placement.${kind}`)}</strong>
        <small>{added > 0 ? t("performanceView.placement.added", { count: added }) : t("performanceView.placement.hint")}</small>
      </span>
      {zoom}
      <GridMenuButton />
      <button type="button" className="lt-placement-button" disabled={added === 0} onClick={() => void undo(1)}>
        {t("performanceView.placement.undo")}
      </button>
      <button
        type="button"
        className="lt-placement-button"
        onClick={() => {
          stop();
          if (added > 0) void undo(added);
        }}
      >
        {t("performanceView.placement.cancel")}
      </button>
      <button type="button" className="lt-placement-button is-save" onClick={stop}>
        {t("performanceView.placement.save")}
      </button>
    </div>
  );
}
