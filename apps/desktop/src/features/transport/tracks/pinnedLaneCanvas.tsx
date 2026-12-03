import { useCallback } from "react";

/**
 * Los carriles fijos (tempo y tono) se pintan en su propio lienzo, dentro de la
 * fila pegada bajo la regla. Así la fila es opaca y queda por encima de todo lo
 * que pasa por debajo al desplazar (clips, puntos, notas MIDI, vídeo), igual
 * que la barra TRACKS; antes se pintaban en el lienzo común, que va debajo de
 * las filas DOM, y las cosas de las pistas se entrelazaban con ellos.
 */
const canvases = new Map<string, HTMLCanvasElement>();
let repaintRequested = false;

export function registerPinnedLaneCanvas(trackId: string, canvas: HTMLCanvasElement | null) {
  if (canvas) {
    canvases.set(trackId, canvas);
  } else {
    canvases.delete(trackId);
  }
  repaintRequested = true;
}

export function pinnedLaneCanvas(trackId: string): HTMLCanvasElement | undefined {
  return canvases.get(trackId);
}

/** True una vez por repintado pedido (al montar o desmontar un lienzo). */
export function consumePinnedLaneRepaint(): boolean {
  const requested = repaintRequested;
  repaintRequested = false;
  return requested;
}

export function PinnedLaneCanvas({ trackId }: { trackId: string }) {
  const ref = useCallback(
    (canvas: HTMLCanvasElement | null) => registerPinnedLaneCanvas(trackId, canvas),
    [trackId],
  );
  return <canvas className="lt-pinned-lane-canvas" ref={ref} aria-hidden="true" />;
}
