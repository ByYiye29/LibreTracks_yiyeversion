import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  buildSongTempoRegions,
  getSongBaseBpm,
  getSongBaseTimeSignature,
  type SongRegionSummary,
  type SongView,
} from "@libretracks/shared/models";

import { useThemeId } from "../../../shared/theme";
import type { ZoomWindow } from "../setlist/OverviewZoom";
import { useSetlistStore } from "../setlist/setlistStore";
import { drawGridLines } from "../Renderer/drawBackground";
import { drawPitchLane } from "../Renderer/drawPitchLane";
import { drawTempoLane } from "../Renderer/drawTempoLane";
import { useGridSettingStore } from "../grid/gridSettingStore";
import { PitchLaneOverlay, type PitchLaneActions } from "../tempo/PitchLaneOverlay";
import { TempoLaneOverlay, type TempoLaneActions } from "../tempo/TempoLaneOverlay";
import { buildVisibleTimelineGrid, screenXToSeconds } from "../timeline/timelineMath";
import { snapPerformanceSeconds } from "./performanceSnap";

export type PerformanceLanesProps = {
  song: SongView;
  region: SongRegionSummary;
  tempoLaneActions: TempoLaneActions;
  pitchLaneActions: PitchLaneActions;
  positionSecondsRef: { readonly current: number };
  onSeek: (seconds: number) => void;
  /** The waveform's zoom window (offset and width, mutated per frame): the
   * lanes show the same stretch of the song as the waveform above. */
  zoomWindowRef?: { readonly current: ZoomWindow | null };
};

const LANE_HEIGHT = 96;

type LaneKind = "tempo" | "pitch";

/**
 * Los carriles de tempo y tono de la canción que se ve, a lo ancho del
 * espacio que deja el mixer al bajar. Son los mismos de la DAW (mismo dibujo,
 * misma capa de puntos, mismas acciones con deshacer); solo cambia la cámara:
 * aquí la canción entera cabe en el ancho. Los puntos caen en la rejilla
 * elegida (libres con «Off»).
 */
export function PerformanceLanes(props: PerformanceLanesProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const measure = () => setWidth(Math.max(0, Math.floor(element.clientWidth)));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={rootRef} className="lt-performance-lanes" aria-label={t("performanceView.lanes.label")}>
      <PerformanceLane kind="tempo" width={width} {...props} />
      <PerformanceLane kind="pitch" width={width} {...props} />
      <p className="lt-performance-lanes-hint">{t("performanceView.lanes.hint")}</p>
    </div>
  );
}

function PerformanceLane({
  kind,
  width,
  song,
  region,
  tempoLaneActions,
  pitchLaneActions,
  positionSecondsRef,
  onSeek,
  zoomWindowRef,
}: PerformanceLanesProps & { kind: LaneKind; width: number }) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const gridKey = useGridSettingStore((state) => state.key);
  const themeId = useThemeId();

  const zoom = useSetlistStore((state) => state.overviewZoom);
  const duration = Math.max(0.001, region.endSeconds - region.startSeconds);
  /** The lane's camera: the song at the waveform's zoom, slid as far as the
   * waveform is (its offset is in its own pixels; the widths can differ). */
  const computeView = () => {
    const zoomWindow = zoomWindowRef?.current ?? null;
    const pixelsPerSecond = width > 0 ? (width * zoom) / duration : 1;
    const viewportWidth = zoomWindow?.width || width;
    const offset = zoomWindow && zoom > 1 ? zoomWindow.offset * (viewportWidth > 0 ? width / viewportWidth : 1) : 0;
    return { cameraX: region.startSeconds * pixelsPerSecond + offset, pixelsPerSecond };
  };
  // La cámara viva, para la capa de puntos (lee al vuelo, no en el render).
  const viewRef = useRef(computeView());
  viewRef.current = computeView();

  const draw = (cameraX: number, pixelsPerSecond: number) => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;
    const ratio = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
    if (canvas.height !== Math.round(LANE_HEIGHT * ratio)) canvas.height = Math.round(LANE_HEIGHT * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${LANE_HEIGHT}px`;
    const context = canvas.getContext?.("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, LANE_HEIGHT);
    const viewportStartSeconds = cameraX / pixelsPerSecond;
    const grid = buildVisibleTimelineGrid({
      durationSeconds: Math.max(song.durationSeconds, region.endSeconds),
      bpm: getSongBaseBpm(song),
      timeSignature: getSongBaseTimeSignature(song),
      regions: buildSongTempoRegions(song),
      zoomLevel: 1,
      pixelsPerSecond,
      viewportStartSeconds,
      viewportEndSeconds: viewportStartSeconds + width / pixelsPerSecond,
    });
    drawGridLines(context, grid, width, LANE_HEIGHT, cameraX, pixelsPerSecond);
    const view = { song, cameraX, zoomLevel: pixelsPerSecond, width };
    if (kind === "tempo") drawTempoLane(context, view, 0, LANE_HEIGHT);
    else drawPitchLane(context, view, 0, LANE_HEIGHT);
  };
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const computeViewRef = useRef(computeView);
  computeViewRef.current = computeView;

  // Redraw when the camera moves (the waveform follows the playhead or is
  // dragged) and the playhead, by rAF, outside React.
  useEffect(() => {
    let frame = 0;
    let lastKey = "";
    const tick = () => {
      const view = computeViewRef.current();
      viewRef.current = view;
      const key = `${view.cameraX.toFixed(2)}:${view.pixelsPerSecond.toFixed(4)}`;
      if (key !== lastKey) {
        lastKey = key;
        drawRef.current(view.cameraX, view.pixelsPerSecond);
      }
      const playhead = playheadRef.current;
      if (playhead) {
        const x = positionSecondsRef.current * view.pixelsPerSecond - view.cameraX;
        playhead.style.opacity = x >= 0 && x <= width ? "1" : "0";
        playhead.style.transform = `translateX(${x}px)`;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
    // A new song, grid, theme, zoom or width redraws even at the same camera.
  }, [gridKey, kind, positionSecondsRef, region.endSeconds, region.startSeconds, song, themeId, width, zoom]);
  const snapSeconds = useMemo(
    () => (seconds: number) => snapPerformanceSeconds(song, seconds, viewRef.current.pixelsPerSecond),
    [song],
  );
  const tempoActions = useMemo(() => ({ ...tempoLaneActions, snapSeconds }), [snapSeconds, tempoLaneActions]);
  const pitchActions = useMemo(() => ({ ...pitchLaneActions, snapSeconds }), [pitchLaneActions, snapSeconds]);

  const seekAt = (event: ReactMouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const seconds = screenXToSeconds(x, viewRef.current.cameraX, viewRef.current.pixelsPerSecond);
    onSeek(Math.min(region.endSeconds, Math.max(region.startSeconds, seconds)));
  };
  const overlayProps = {
    song,
    laneHeight: LANE_HEIGHT,
    getCameraX: () => viewRef.current.cameraX,
    getPixelsPerSecond: () => viewRef.current.pixelsPerSecond,
    onEmptyMouseDown: seekAt,
  };

  return (
    <section className={`lt-performance-lane is-${kind}`} data-testid={`performance-lane-${kind}`}>
      <header className="lt-performance-lane-label">
        <span className="material-symbols-outlined" aria-hidden="true">
          {kind === "tempo" ? "speed" : "music_note"}
        </span>
        {t(kind === "tempo" ? "transport.tempoLane.trackName" : "transport.pitchLane.trackName")}
      </header>
      <div
        className="lt-performance-lane-body"
        style={{ height: LANE_HEIGHT }}
        onWheel={(event) => {
          // Zoomed in, the wheel slides the song (lanes and waveform together).
          const zoomWindow = zoomWindowRef?.current;
          if (!zoomWindow?.panBy || zoom <= 1) return;
          const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
          const viewportWidth = zoomWindow.width || width;
          zoomWindow.panBy(delta * (width > 0 ? viewportWidth / width : 1));
        }}
      >
        <canvas ref={canvasRef} className="lt-performance-lane-canvas" aria-hidden="true" />
        <div ref={playheadRef} className="lt-performance-lane-playhead" aria-hidden="true" />
        {width > 0 ? (
          kind === "tempo" ? (
            <TempoLaneOverlay {...overlayProps} actions={tempoActions} />
          ) : (
            <PitchLaneOverlay {...overlayProps} actions={pitchActions} />
          )
        ) : null}
      </div>
    </section>
  );
}
