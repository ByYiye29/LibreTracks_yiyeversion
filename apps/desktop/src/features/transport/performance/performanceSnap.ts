import {
  buildSongTempoRegions,
  getSongBaseBpm,
  getSongBaseTimeSignature,
  type SongView,
} from "@libretracks/shared/models";

import { snapToTimelineGrid } from "../timeline/timelineMath";
import { useTimelineUIStore } from "../uiStore";

/**
 * Donde cae un punto (tempo, tono…) en los carriles de Performance: en las
 * líneas de la rejilla elegida, como en la DAW; con «Off», donde se suelte.
 * `pixelsPerSecond` es el zoom del carril (la rejilla adaptable depende de él).
 */
export function snapPerformanceSeconds(song: SongView, seconds: number, pixelsPerSecond: number): number {
  if (!useTimelineUIStore.getState().snapEnabled) return seconds;
  return snapToTimelineGrid(
    seconds,
    getSongBaseBpm(song),
    getSongBaseTimeSignature(song),
    1,
    pixelsPerSecond,
    buildSongTempoRegions(song),
  );
}
