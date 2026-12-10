import type { MouseEvent as ReactMouseEvent, MutableRefObject } from "react";

import { isMobileApp } from "../desktopApi";
import type { TimelinePanState } from "../types";
import { DRAG_THRESHOLD_PX } from "../constants";
import { getElementScaleX } from "./timelineMath";
import { armTouchBackgroundTap } from "./touchBackgroundTap";
import { beginMarquee, MARQUEE_HOLD_MS, type MarqueeSession } from "./marqueeSelection";
import type { ClipSummary } from "@libretracks/shared/models";

/**
 * Pulsación sobre el FONDO del timeline: el hueco vacío bajo las pistas y la
 * parte de un carril donde no hay clip.
 *
 * Escritorio y táctil se reparten esto de forma distinta, y esa es la razón de
 * que el bloque viva aquí y no en el panel:
 *
 * - Con ratón, pulsar salta ahí y arrastrar desplaza la cámara. Mantener el
 *   botón quieto un momento y luego arrastrar selecciona con un rectángulo
 *   (./marqueeSelection).
 * - Con el dedo, sólo queda el TOQUE. El recorrido vertical es del navegador
 *   (`touch-action: pan-y`) y el horizontal y el zoom son del gesto de dos
 *   dedos; dejar aquí un desplazamiento por eventos de ratón de compatibilidad
 *   hacía que ambos movieran la cámara a la vez. Ver ./touchBackgroundTap.
 */

export type TimelineBackgroundSeekDeps = {
  /** Fin del ESPACIO DE TRABAJO (canción + la cola vacía de una hora), no el
   * fin de la canción: pulsar más allá de la última región deja el cabezal
   * donde apunta el cursor en vez de devolverlo al final. */
  getSeekLimitSeconds: () => number;
  getCameraX: () => number;
  livePixelsPerSecondRef: MutableRefObject<number>;
  clientXToSeconds: (
    clientX: number,
    element: HTMLElement,
    cameraX: number,
    limitSeconds: number,
    pixelsPerSecond: number,
  ) => number;
  normalizeSeconds: (seconds: number, limitSeconds: number) => number;
  panRef: MutableRefObject<TimelinePanState>;
  closeContextMenu: () => void;
  previewSeek: (seconds: number) => void;
  restoreConfirmedTransportVisual: () => void;
  updateCameraX: (
    cameraX: number,
    options?: { commitToStore?: boolean; manualNavigation?: boolean },
  ) => unknown;
  commitSeek: (seconds: number) => void;
  /** Un clic/toque LIMPIO en el fondo también deselecciona pistas y clips, como
   * en Ableton. Va aquí y no en el `mousedown` a propósito: arrastrar el fondo
   * desplaza la cámara, y perder la selección por mover la vista sería peor que
   * el problema que esto arregla. Con el dedo es la única forma de
   * deseleccionar — no hay Escape. */
  clearSelection: () => void;
  /** Los clips de la canción, para la selección con rectángulo. Sin esto no
   * se ofrece (solo saltar y desplazar). */
  getClips?: () => readonly ClipSummary[];
};

export function createTimelineBackgroundSeek(
  getDeps: () => TimelineBackgroundSeekDeps,
) {
  return function beginTimelineSeekOrPan(event: ReactMouseEvent<HTMLElement>) {
    const deps = getDeps();
    event.preventDefault();
    deps.closeContextMenu();

    const seekLimitSeconds = deps.getSeekLimitSeconds();
    const previewSeconds = deps.normalizeSeconds(
      deps.clientXToSeconds(
        event.clientX,
        event.currentTarget,
        deps.getCameraX(),
        seekLimitSeconds,
        deps.livePixelsPerSecondRef.current,
      ),
      seekLimitSeconds,
    );

    if (isMobileApp) {
      armTouchBackgroundTap({
        startClientX: event.clientX,
        startClientY: event.clientY,
        thresholdPx: DRAG_THRESHOLD_PX,
        onTap: () => {
          deps.clearSelection();
          deps.commitSeek(previewSeconds);
        },
      });
      return;
    }

    deps.previewSeek(previewSeconds);

    const activePan: NonNullable<TimelinePanState> = {
      pointerId: 1,
      startClientX: event.clientX,
      pointerScaleX: getElementScaleX(
        event.currentTarget.getBoundingClientRect(),
        event.currentTarget.offsetWidth,
      ),
      originCameraX: deps.getCameraX(),
      previewSeconds,
      hasMoved: false,
    };
    deps.panRef.current = activePan;

    // Mantener pulsado sin moverse: selección con rectángulo en vez de
    // desplazar la vista.
    const element = event.currentTarget;
    const additive = event.ctrlKey || event.metaKey || event.shiftKey;
    let lastClient = { x: event.clientX, y: event.clientY };
    let marquee: MarqueeSession | null = null;
    let marqueeMoved = false;
    const marqueeDragged = () =>
      marqueeMoved ||
      (marqueeMoved =
        Math.hypot(lastClient.x - activePan.startClientX, lastClient.y - event.clientY) > DRAG_THRESHOLD_PX);
    const holdTimer = deps.getClips
      ? window.setTimeout(() => {
          if (activePan.hasMoved || !deps.getClips) return;
          marquee = beginMarquee({
            element,
            startClientX: activePan.startClientX,
            startClientY: event.clientY,
            additive,
            getClips: deps.getClips,
            toSeconds: (clientX) =>
              deps.clientXToSeconds(
                clientX,
                element,
                deps.getCameraX(),
                seekLimitSeconds,
                deps.livePixelsPerSecondRef.current,
              ),
          });
          if (marquee && marqueeDragged()) marquee.update(lastClient.x, lastClient.y);
        }, MARQUEE_HOLD_MS)
      : null;

    const onMouseMove = (windowEvent: MouseEvent) => {
      lastClient = { x: windowEvent.clientX, y: windowEvent.clientY };
      if (marquee) {
        if (marqueeDragged()) {
          // Ya no es un salto: el cabezal vuelve a donde estaba.
          deps.restoreConfirmedTransportVisual();
          marquee.update(windowEvent.clientX, windowEvent.clientY);
        }
        return;
      }
      const deltaX =
        (activePan.startClientX - windowEvent.clientX) /
        activePan.pointerScaleX;
      if (!activePan.hasMoved && Math.abs(deltaX) <= DRAG_THRESHOLD_PX) {
        return;
      }

      if (!activePan.hasMoved) {
        activePan.hasMoved = true;
        if (holdTimer !== null) window.clearTimeout(holdTimer);
        deps.restoreConfirmedTransportVisual();
      }

      deps.updateCameraX(activePan.originCameraX + deltaX, {
        commitToStore: false,
        manualNavigation: true,
      });
    };

    const onMouseUp = (windowEvent: MouseEvent) => {
      if (windowEvent.button !== 0) {
        return;
      }

      deps.panRef.current = null;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      if (holdTimer !== null) window.clearTimeout(holdTimer);

      if (marquee) {
        marquee.finish();
        // La selección ya quedó hecha al arrastrar: ni salto ni deselección.
        // Mantener pulsado y soltar sin moverse es un clic, como siempre.
        if (marqueeMoved) return;
      }
      if (!activePan.hasMoved) {
        deps.clearSelection();
        deps.commitSeek(activePan.previewSeconds);
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };
}

/**
 * Lo mismo empezando SOBRE un clip: en una canción con pistas llenas de punta
 * a punta casi no hay fondo vacío. Pulsar un clip arma su arrastre como
 * siempre; si el botón sigue quieto `MARQUEE_HOLD_MS`, el arrastre del clip se
 * cancela (`cancelClipDrag`) y arrastrar dibuja el rectángulo. Arrastrar
 * enseguida sigue moviendo el clip.
 */
export function armClipHoldMarquee(
  deps: TimelineBackgroundSeekDeps,
  event: ReactMouseEvent<HTMLElement>,
  clipDragPending: () => boolean,
  cancelClipDrag: () => void,
) {
  if (isMobileApp || !deps.getClips) return;
  const getClips = deps.getClips;
  const element = event.currentTarget;
  const start = { x: event.clientX, y: event.clientY };
  const additive = event.ctrlKey || event.metaKey || event.shiftKey;
  const seekLimitSeconds = deps.getSeekLimitSeconds();
  let marquee: MarqueeSession | null = null;
  let moved = false;

  const onMouseMove = (windowEvent: MouseEvent) => {
    if (!marquee) return;
    if (!moved && Math.hypot(windowEvent.clientX - start.x, windowEvent.clientY - start.y) <= DRAG_THRESHOLD_PX) return;
    if (!moved) deps.restoreConfirmedTransportVisual();
    moved = true;
    marquee.update(windowEvent.clientX, windowEvent.clientY);
  };
  const stop = () => {
    window.clearTimeout(timer);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", onMouseUp);
    marquee?.finish();
  };
  const onMouseUp = (windowEvent: MouseEvent) => {
    if (windowEvent.button !== 0) return;
    // Soltar sin moverse tras mantener: queda el clip pulsado seleccionado y
    // el cabezal donde estaba.
    if (marquee && !moved) deps.restoreConfirmedTransportVisual();
    stop();
  };
  const timer = window.setTimeout(() => {
    if (!clipDragPending()) {
      stop();
      return;
    }
    marquee = beginMarquee({
      element,
      startClientX: start.x,
      startClientY: start.y,
      additive,
      getClips,
      toSeconds: (clientX) =>
        deps.clientXToSeconds(clientX, element, deps.getCameraX(), seekLimitSeconds, deps.livePixelsPerSecondRef.current),
    });
    if (marquee) cancelClipDrag();
    else stop();
  }, MARQUEE_HOLD_MS);
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", onMouseUp);
}
