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
}: PerformanceLanesProps & { kind: LaneKind; width: number }) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const gridKey = useGridSettingStore((state) => state.key);
  const themeId = useThemeId();

  const duration = Math.max(0.001, region.endSeconds - region.startSeconds);
  const pixelsPerSecond = width > 0 ? width / duration : 1;
  const cameraX = region.startSeconds * pixelsPerSecond;
  // La cámara viva, para la capa de puntos (lee al vuelo, no en el render).
  const viewRef = useRef({ cameraX, pixelsPerSecond });
  viewRef.current = { cameraX, pixelsPerSecond };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;
    const ratio = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(LANE_HEIGHT * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${LANE_HEIGHT}px`;
    const context = canvas.getContext?.("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, LANE_HEIGHT);
    const grid = buildVisibleTimelineGrid({
      durationSeconds: Math.max(song.durationSeconds, region.endSeconds),
      bpm: getSongBaseBpm(song),
      timeSignature: getSongBaseTimeSignature(song),
      regions: buildSongTempoRegions(song),
      zoomLevel: 1,
      pixelsPerSecond,
      viewportStartSeconds: region.startSeconds,
      viewportEndSeconds: region.endSeconds,
    });
    drawGridLines(context, grid, width, LANE_HEIGHT, cameraX, pixelsPerSecond);
    const view = { song, cameraX, zoomLevel: pixelsPerSecond, width };
    if (kind === "tempo") drawTempoLane(context, view, 0, LANE_HEIGHT);
    else drawPitchLane(context, view, 0, LANE_HEIGHT);
  }, [cameraX, gridKey, kind, pixelsPerSecond, region.endSeconds, region.startSeconds, song, themeId, width]);

  // El cabezal, fuera de React (como en el resto de vistas).
  useEffect(() => {
    let frame = 0;
    const tick = () => {
      const playhead = playheadRef.current;
      if (playhead) {
        const seconds = positionSecondsRef.current;
        const inside = seconds >= region.startSeconds && seconds <= region.endSeconds;
        playhead.style.opacity = inside ? "1" : "0";
        playhead.style.transform = `translateX(${(seconds - region.startSeconds) * viewRef.current.pixelsPerSecond}px)`;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [positionSecondsRef, region.endSeconds, region.startSeconds]);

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
      <div className="lt-performance-lane-body" style={{ height: LANE_HEIGHT }}>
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
