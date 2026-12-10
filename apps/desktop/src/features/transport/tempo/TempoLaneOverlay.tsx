import {
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { SongView } from "@libretracks/shared/models";

import { screenXToSeconds, secondsToScreenX } from "../timeline/timelineMath";
import {
  bpmToLaneY,
  clampTempo,
  formatTempoBpm,
  hitTempoEnvelopeHandle,
  laneYToBpm,
  tempoEnvelopeBpmAt,
  tempoEnvelopePoints,
  tempoEnvelopeRange,
  tempoPointMoveBounds,
  type TempoEnvelopePoint,
  type TempoLaneLayer,
  type TempoLaneMode,
} from "./tempoEnvelope";

/** Lo que el carril pide al resto de la app (ver `timelineMenus`). */
export type TempoLaneActions = {
  /** Verde: el tempo de las pistas (y el clic con él). Azul: solo el clic. */
  setPointBpm: (point: TempoEnvelopePoint, bpm: number, layer: TempoLaneLayer) => Promise<void> | void;
  movePoint: (point: TempoEnvelopePoint, seconds: number, bpm: number | null) => Promise<void> | void;
  insertPoint: (seconds: number, bpm?: number) => Promise<void> | void;
  /** Un punto AZUL nuevo (solo el clic), con doble clic en el carril de tempo. */
  insertClickPoint?: (seconds: number, bpm: number) => Promise<void> | void;
  openPointMenu: (event: ReactMouseEvent, point: TempoEnvelopePoint, mode?: TempoLaneMode) => void;
  openLaneMenu: (event: ReactMouseEvent, seconds: number, mode?: TempoLaneMode) => void;
  /** Ajusta un instante a la rejilla elegida (en «Off», lo deja igual). */
  snapSeconds?: (seconds: number) => number;
};

type TempoLaneOverlayProps = {
  song: SongView;
  laneHeight: number;
  /** Cámara y zoom VIVOS (los mismos que pinta el canvas). */
  getCameraX: () => number;
  getPixelsPerSecond: () => number;
  actions: TempoLaneActions;
  /** Un clic en vacío se comporta como en cualquier carril (mueve el cabezal). */
  onEmptyMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
  /** «click»: el carril de tempo (la línea azul); «speed»: el de velocidad
   * (la verde); «both»: las dos juntas (Performance). */
  mode?: TempoLaneMode;
};

type Drag = {
  point: TempoEnvelopePoint;
  layer: TempoLaneLayer;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startY: number;
  moved: boolean;
  seconds: number;
  bpm: number;
};

/** Píxeles que el puntero ha de recorrer antes de que un clic sea arrastre. */
const DRAG_THRESHOLD_PX = 3;

/**
 * La capa que recibe el puntero sobre el carril de tempo. El canvas pinta la
 * curva (Renderer/drawTempoLane); aquí solo se cogen los puntos, se enseña el
 * arrastre en curso y se manda el cambio al soltar.
 *
 * - Arrastrar un punto VERDE arriba/abajo cambia el tempo de las pistas desde
 *   ahí, y el clic con él; uno AZUL, solo el clic (Mayúsculas = ajuste fino).
 *   Si están juntos se coge el verde; con Alt, el azul. A los lados se mueve
 *   un punto verde de velocidad.
 * - Doble clic en la curva añade un punto en ese instante y con ese tempo.
 * - Clic derecho: el menú del punto o del carril.
 */
export function TempoLaneOverlay({
  song,
  laneHeight,
  getCameraX,
  getPixelsPerSecond,
  actions,
  onEmptyMouseDown,
  mode = "both",
}: TempoLaneOverlayProps) {
  const { t } = useTranslation();
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);

  const points = tempoEnvelopePoints(song);
  const range = tempoEnvelopeRange(points, mode);
  const hitHandle = (x: number, y: number, preferBlue = false) =>
    hitTempoEnvelopeHandle(points, x, y, xOfSeconds, laneHeight, range, preferBlue, mode);

  /** Coordenadas del puntero dentro del carril, deshaciendo el zoom de la UI. */
  const localXY = (element: HTMLElement, clientX: number, clientY: number) => {
    const rect = element.getBoundingClientRect();
    const scaleX = rect.width > 0 ? element.offsetWidth / rect.width : 1;
    const scaleY = rect.height > 0 ? element.offsetHeight / rect.height : 1;
    return {
      x: (clientX - rect.left) * (scaleX || 1),
      y: (clientY - rect.top) * (scaleY || 1),
    };
  };
  const secondsAtX = (x: number) => screenXToSeconds(x, getCameraX(), getPixelsPerSecond());
  /** Donde cae un punto: en las líneas de la rejilla (libre con «Off»). */
  const snappedSecondsAtX = (x: number): number => {
    const seconds = secondsAtX(x);
    return actions.snapSeconds ? actions.snapSeconds(seconds) : seconds;
  };
  const xOfSeconds = (seconds: number) =>
    secondsToScreenX(seconds, getCameraX(), getPixelsPerSecond());

  const layerBpm = (point: TempoEnvelopePoint, layer: TempoLaneLayer) =>
    layer === "green" ? point.trackBpm : point.bpm;
  const movable = (current: Drag) => current.point.kind === "speed" && current.layer === "green";

  const finish = async (current: Drag) => {
    if (!current.moved) return;
    const { point, layer } = current;
    const original = layerBpm(point, layer);
    const bpmChanged = Math.abs(current.bpm - original) >= 0.005;
    const secondsChanged = movable(current) && Math.abs(current.seconds - point.seconds) >= 1e-3;
    if (secondsChanged) {
      // El tempo nuevo va al clic del punto; la diferencia con el verde se
      // conserva (`bpm × trackRatio`).
      const clickBpm = bpmChanged && original > 0 ? clampTempo((current.bpm * point.bpm) / original) : null;
      await actions.movePoint(point, current.seconds, clickBpm);
    } else if (bpmChanged) {
      await actions.setPointBpm(point, current.bpm, layer);
    }
  };

  return (
    <div
      className="lt-tempo-lane-overlay"
      data-lt-native-touch=""
      aria-label={t(mode === "speed" ? "transport.speedLane.laneAria" : "transport.tempoLane.laneAria")}
      style={{ position: "absolute", inset: 0, cursor: drag ? "grabbing" : undefined }}
      onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        const { x, y } = localXY(event.currentTarget, event.clientX, event.clientY);
        const handle = hitHandle(x, y, event.altKey);
        if (!handle) return;
        const hit = handle.point;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        const next: Drag = {
          point: hit,
          layer: handle.layer,
          pointerId: event.pointerId,
          startClientX: event.clientX,
          startClientY: event.clientY,
          startY: bpmToLaneY(layerBpm(hit, handle.layer), laneHeight, range),
          moved: false,
          seconds: hit.seconds,
          bpm: layerBpm(hit, handle.layer),
        };
        dragRef.current = next;
        setDrag(next);
      }}
      onPointerMove={(event) => {
        const current = dragRef.current;
        if (!current || current.pointerId !== event.pointerId) return;
        const dx = event.clientX - current.startClientX;
        const dy = event.clientY - current.startClientY;
        if (!current.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        const { x } = localXY(event.currentTarget, event.clientX, event.clientY);
        // Mayúsculas: una décima del recorrido, para afinar el tempo.
        const fine = event.shiftKey ? 0.1 : 1;
        const bpm = laneYToBpm(current.startY + dy * fine, laneHeight, range);
        let seconds = current.point.seconds;
        if (movable(current) && Math.abs(dx) >= DRAG_THRESHOLD_PX) {
          const bounds = tempoPointMoveBounds(points, current.point);
          seconds = Math.min(bounds.max, Math.max(bounds.min, snappedSecondsAtX(x)));
        }
        const next = { ...current, moved: true, seconds, bpm };
        dragRef.current = next;
        setDrag(next);
      }}
      onPointerUp={(event) => {
        const current = dragRef.current;
        if (!current || current.pointerId !== event.pointerId) return;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        dragRef.current = null;
        setDrag(null);
        void finish(current);
      }}
      onPointerCancel={() => {
        dragRef.current = null;
        setDrag(null);
      }}
      onMouseDown={(event) => {
        // Un punto ya lo ha cogido el pointerdown; el resto del carril busca.
        if (event.button !== 0 || dragRef.current) return;
        const { x, y } = localXY(event.currentTarget, event.clientX, event.clientY);
        if (hitHandle(x, y)) return;
        onEmptyMouseDown(event);
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const { x, y } = localXY(event.currentTarget, event.clientX, event.clientY);
        if (hitHandle(x, y)) return;
        const seconds = snappedSecondsAtX(x);
        const wanted = laneYToBpm(y, laneHeight, range);
        if (mode === "click") {
          // El carril de tempo: un punto azul (solo el clic y la cuadrícula).
          if (actions.insertClickPoint) void actions.insertClickPoint(seconds, clampTempo(wanted));
          return;
        }
        const click = tempoEnvelopeBpmAt(points, seconds);
        const track = tempoEnvelopeBpmAt(points, seconds, "green");
        if (click === null) return;
        // Un punto verde con el tempo de las pistas de esa altura; el clic
        // conserva su diferencia con él.
        const factor = track && click > 0 ? track / click : 1;
        void actions.insertPoint(seconds, clampTempo(wanted / factor));
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const { x, y } = localXY(event.currentTarget, event.clientX, event.clientY);
        const hit = hitHandle(x, y, event.altKey);
        if (hit) actions.openPointMenu(event, hit.point, mode);
        else actions.openLaneMenu(event, snappedSecondsAtX(x), mode);
      }}
    >
      {drag?.moved ? (
        <TempoDragGhost
          x={xOfSeconds(drag.seconds)}
          y={bpmToLaneY(drag.bpm, laneHeight, range)}
          bpm={drag.bpm}
          originalBpm={layerBpm(drag.point, drag.layer)}
          layer={drag.layer}
        />
      ) : null}
    </div>
  );
}

/** El punto que se arrastra, con su tempo nuevo, mientras no se suelta. */
function TempoDragGhost({
  x,
  y,
  bpm,
  originalBpm,
  layer,
}: {
  x: number;
  y: number;
  bpm: number;
  originalBpm: number;
  layer: TempoLaneLayer;
}) {
  const percent = Math.round((bpm / originalBpm) * 100);
  return (
    <div
      className={`lt-tempo-drag-ghost lt-tempo-drag-ghost-${layer}`}
      style={{ transform: `translate(${x}px, ${y}px)` }}
    >
      <span className="lt-tempo-drag-ghost-dot" />
      <span className="lt-tempo-drag-ghost-label">
        {formatTempoBpm(bpm)} BPM{percent !== 100 ? ` · ${percent}%` : ""}
      </span>
    </div>
  );
}
