import type { ClipSummary } from "@libretracks/shared/models";

import { trackDragAutoScrollVelocity } from "../tracks/trackDragAutoScroll";
import { useTimelineUIStore } from "../uiStore";

/**
 * Selección con rectángulo: mantener pulsado el clic en el fondo del timeline
 * (un hueco de un carril, o bajo las pistas) y arrastrar dibuja un rectángulo;
 * quedan seleccionados los clips que toca, de todas las pistas que cruza.
 * Ctrl/Cmd o Mayúsculas lo suman a lo que ya había seleccionado.
 *
 * El clic rápido y el arrastre rápido siguen como siempre (saltar y desplazar
 * la vista): solo se entra aquí tras mantener el botón quieto un momento.
 */

/** Cuánto hay que mantener pulsado (sin moverse) para empezar a seleccionar. */
export const MARQUEE_HOLD_MS = 350;

export type MarqueeRange = {
  startSeconds: number;
  endSeconds: number;
  trackIds: ReadonlySet<string>;
};

/** Los clips que toca el rectángulo: de esas pistas y que se solapan con el
 * tramo de tiempo (basta con rozarlo, como al seleccionar con Mayúsculas). */
export function clipsInMarquee(clips: readonly ClipSummary[], range: MarqueeRange): string[] {
  const from = Math.min(range.startSeconds, range.endSeconds);
  const to = Math.max(range.startSeconds, range.endSeconds);
  return clips
    .filter((clip) => {
      if (!range.trackIds.has(clip.trackId)) return false;
      const start = clip.timelineStartSeconds;
      const end = start + clip.durationSeconds;
      return end > from && start < to;
    })
    .map((clip) => clip.id);
}

/** Las pistas cuyas filas cruza la franja vertical `[top, bottom]` (píxeles de
 * pantalla), dentro del contenedor de los carriles. */
export function trackIdsInBand(container: Element, top: number, bottom: number): Set<string> {
  const from = Math.min(top, bottom);
  const to = Math.max(top, bottom);
  const ids = new Set<string>();
  container.querySelectorAll<HTMLElement>(".lt-track-lane-row[data-track-id]").forEach((row) => {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > from && rect.top < to && row.dataset.trackId) ids.add(row.dataset.trackId);
  });
  return ids;
}

/** El contenedor con todas las filas de pistas, subiendo desde el elemento
 * pulsado (un carril o el hueco de debajo). */
function lanesContainer(from: HTMLElement): Element | null {
  let node: HTMLElement | null = from.parentElement;
  while (node) {
    if (node.querySelector(".lt-track-lane-row[data-track-id]")) return node;
    node = node.parentElement;
  }
  return null;
}

/** El primer antepasado que desplaza las pistas en vertical (la barra de
 * desplazamiento de la vista DAW). */
function verticalScroller(from: Element): HTMLElement | null {
  let node: HTMLElement | null = from instanceof HTMLElement ? from : from.parentElement;
  while (node) {
    const overflow = window.getComputedStyle(node).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

export type MarqueeSession = {
  /** Dibuja el rectángulo hasta ese punto y selecciona lo que toca. */
  update: (clientX: number, clientY: number) => void;
  finish: () => void;
};

/**
 * Empieza la selección con rectángulo desde donde se pulsó. `toSeconds` pasa
 * una X de pantalla a segundos de la línea de tiempo (la misma que el clic).
 */
export function beginMarquee(options: {
  element: HTMLElement;
  startClientX: number;
  startClientY: number;
  additive: boolean;
  toSeconds: (clientX: number) => number;
  getClips: () => readonly ClipSummary[];
}): MarqueeSession | null {
  const container = lanesContainer(options.element);
  if (!container) return null;
  const store = useTimelineUIStore.getState();
  const base = options.additive ? [...store.selectedClipIds] : [];
  const startSeconds = options.toSeconds(options.startClientX);
  // Cerca del borde de arriba o de abajo la vista se desplaza sola (como al
  // arrastrar una pista), y el rectángulo sigue anclado a donde empezó.
  const scroller = verticalScroller(container);
  const startScrollTop = scroller?.scrollTop ?? 0;
  const anchorClientY = () => options.startClientY - ((scroller?.scrollTop ?? 0) - startScrollTop);
  let last: { x: number; y: number } | null = null;
  let frame = 0;

  const box = document.createElement("div");
  box.className = "lt-marquee-selection";
  box.setAttribute("aria-hidden", "true");
  Object.assign(box.style, {
    position: "fixed",
    zIndex: "60",
    pointerEvents: "none",
    border: "1px solid rgb(var(--lt-accent-rgb))",
    background: "rgb(var(--lt-accent-rgb) / 0.14)",
    borderRadius: "2px",
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(box);
  const previousCursor = document.body.style.cursor;
  document.body.style.cursor = "crosshair";

  const update = (clientX: number, clientY: number) => {
    const startY = anchorClientY();
    const left = Math.min(options.startClientX, clientX);
    const top = Math.min(startY, clientY);
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${Math.abs(clientX - options.startClientX)}px`;
    box.style.height = `${Math.abs(clientY - startY)}px`;
    const picked = clipsInMarquee(options.getClips(), {
      startSeconds,
      endSeconds: options.toSeconds(clientX),
      trackIds: trackIdsInBand(container, startY, clientY),
    });
    const next = options.additive ? [...new Set([...base, ...picked])] : picked;
    const current = useTimelineUIStore.getState().selectedClipIds;
    if (next.length !== current.length || next.some((id, index) => id !== current[index])) {
      useTimelineUIStore.getState().setSelectedClipIds(next);
    }
  };

  // El rectángulo aparece al arrastrar: mantener pulsado y soltar sin
  // moverse sigue siendo un clic (salta ahí).
  box.style.display = "none";
  const autoScroll = () => {
    frame = 0;
    if (!scroller || !last) return;
    const bounds = scroller.getBoundingClientRect();
    const rulerBottom = scroller.querySelector<HTMLElement>(".lt-ruler-header")?.getBoundingClientRect().bottom;
    const velocity = trackDragAutoScrollVelocity(last.y, rulerBottom ?? bounds.top, bounds.bottom);
    if (velocity === 0) return;
    const before = scroller.scrollTop;
    scroller.scrollTop += velocity;
    if (scroller.scrollTop === before) return;
    update(last.x, last.y);
    frame = window.requestAnimationFrame(autoScroll);
  };
  const show = (clientX: number, clientY: number) => {
    box.style.display = "";
    last = { x: clientX, y: clientY };
    update(clientX, clientY);
    if (frame === 0) frame = window.requestAnimationFrame(autoScroll);
  };
  return {
    update: show,
    finish: () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      frame = 0;
      last = null;
      box.remove();
      document.body.style.cursor = previousCursor;
    },
  };
}
