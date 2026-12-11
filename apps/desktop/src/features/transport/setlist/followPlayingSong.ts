import { useEffect, useRef } from "react";
import type { SongRegionSummary } from "@libretracks/shared/models";

import { resolveSetlistSongId } from "./songMapModel";

/**
 * La canción que la vista ha de pasar a enseñar cuando la reproducción entra
 * sola en otra (un medley, «Al terminar: continuar»): la nueva, si la vista
 * enseñaba la que sonaba hasta ahora. Si se eligió otra a mano mientras
 * sonaba, se respeta (null: no cambiar).
 *
 * `lastPlayingId` es la última canción que sonó (los huecos entre canciones,
 * sin ninguna, no cuentan).
 */
export function followedSongId(
  lastPlayingId: string | null,
  playingId: string | null,
  shownId: string | null,
): string | null {
  if (!playingId || !lastPlayingId || playingId === lastPlayingId) return null;
  return shownId === lastPlayingId ? playingId : null;
}

/** Performance y Setlist: la canción en pantalla sigue a la que suena. */
export function useFollowPlayingSong(
  activeRegionId: string | null,
  shownRegionId: string | null,
  onSelectRegion: (regionId: string) => void,
) {
  const lastPlayingRef = useRef<string | null>(activeRegionId || null);
  const shownRef = useRef(shownRegionId);
  shownRef.current = shownRegionId;
  useEffect(() => {
    const playing = activeRegionId || null;
    const next = followedSongId(lastPlayingRef.current, playing, shownRef.current);
    if (playing) lastPlayingRef.current = playing;
    if (next) onSelectRegion(next);
  }, [activeRegionId, onSelectRegion]);
}

/** La canción en pantalla de Performance y Setlist: la elegida (o la última
 * que se enseñó, o la que suena), que sigue sola a la que suena al pasar a la
 * siguiente. */
export function useShownSetlistSong(
  regions: readonly SongRegionSummary[],
  selectedRegionId: string | null,
  activeRegionId: string | null,
  onSelectRegion: (regionId: string) => void,
): string | null {
  const lastShownRef = useRef<string | null>(null);
  const shownRegionId = resolveSetlistSongId(regions, selectedRegionId, lastShownRef.current, activeRegionId);
  lastShownRef.current = shownRegionId;
  useFollowPlayingSong(activeRegionId, shownRegionId, onSelectRegion);
  return shownRegionId;
}
