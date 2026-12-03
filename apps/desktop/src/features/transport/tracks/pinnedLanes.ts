import type { CSSProperties } from "react";

import { TIMELINE_RULER_HEIGHT } from "../constants";

/**
 * Los carriles de tempo y de tono van siempre arriba y se quedan fijos bajo la
 * regla al desplazar la vista DAW en vertical: solo se mueven las pistas.
 */
export type PinnableLane = { isTempo?: boolean; isPitch?: boolean };

export function isPinnedLane(track: PinnableLane): boolean {
  return Boolean(track.isTempo || track.isPitch);
}

/** Por encima de las filas que pasan por debajo y bajo el cabezal (8) y la regla (10). */
export const PINNED_LANE_Z_INDEX = 7;

/** La fila pegada a la regla, a la altura que le toca (`top` en la escena). */
export function pinnedLaneStyle(top: number): CSSProperties {
  return {
    position: "sticky",
    top: TIMELINE_RULER_HEIGHT + top,
    zIndex: PINNED_LANE_Z_INDEX,
  };
}

/** Índices de los carriles fijos dentro de `tracks`. */
export function pinnedLaneIndices(tracks: readonly PinnableLane[]): number[] {
  const indices: number[] = [];
  tracks.forEach((track, index) => {
    if (isPinnedLane(track)) indices.push(index);
  });
  return indices;
}
