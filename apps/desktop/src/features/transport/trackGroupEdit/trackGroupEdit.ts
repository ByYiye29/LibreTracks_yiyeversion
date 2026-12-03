/**
 * Editar a la vez las pistas seleccionadas: con varias pistas elegidas en las
 * cabeceras, cortar (S) y mover (flechas o arrastre) actúan sobre los clips de
 * TODAS esas pistas, no solo sobre la que se toca.
 */

type GroupTrack = { id: string; parentTrackId?: string | null };
type GroupClip = {
  id: string;
  trackId: string;
  timelineStartSeconds: number;
  durationSeconds: number;
};
type GroupSong<C extends GroupClip> = { tracks: readonly GroupTrack[]; clips: readonly C[] };

/** Las pistas elegidas más las que cuelgan de una carpeta elegida. */
export function expandSelectedTracks(
  tracks: readonly GroupTrack[],
  selectedTrackIds: readonly string[],
): Set<string> {
  const selected = new Set(selectedTrackIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const track of tracks) {
      if (!selected.has(track.id) && track.parentTrackId && selected.has(track.parentTrackId)) {
        selected.add(track.id);
        grew = true;
      }
    }
  }
  return selected;
}

/** Todos los clips de las pistas seleccionadas. */
export function clipsOfSelectedTracks<C extends GroupClip>(
  song: GroupSong<C>,
  selectedTrackIds: readonly string[],
): C[] {
  if (selectedTrackIds.length === 0) return [];
  const tracks = expandSelectedTracks(song.tracks, selectedTrackIds);
  return song.clips.filter((clip) => tracks.has(clip.trackId));
}

/**
 * Al pinchar un clip con varias pistas seleccionadas (y la suya entre ellas):
 * el grupo que se mueve junto, los clips de esas pistas que coinciden en el
 * tiempo con el pinchado. Tras cortar, la parte derecha arrastra las partes
 * derechas de las demás pistas, no las izquierdas. `null` = sin grupo.
 */
export function clipGroupAcrossSelectedTracks<C extends GroupClip>(
  song: GroupSong<C>,
  hitClip: GroupClip,
  selectedTrackIds: readonly string[],
): string[] | null {
  if (selectedTrackIds.length < 2) return null;
  const tracks = expandSelectedTracks(song.tracks, selectedTrackIds);
  if (!tracks.has(hitClip.trackId)) return null;
  const start = hitClip.timelineStartSeconds;
  const end = start + hitClip.durationSeconds;
  const group = song.clips
    .filter((clip) => {
      if (!tracks.has(clip.trackId)) return false;
      if (clip.id === hitClip.id) return true;
      const clipStart = clip.timelineStartSeconds;
      const clipEnd = clipStart + clip.durationSeconds;
      return clipEnd > start + 1e-6 && clipStart < end - 1e-6;
    })
    .map((clip) => clip.id);
  return group.length > 1 ? group : null;
}

/** Los clips a cortar o mover: los elegidos y, sin ninguno, los de las pistas
 * seleccionadas. */
export function clipsForGroupEdit<C extends GroupClip>(
  selectedClips: C[],
  song: GroupSong<C> | null | undefined,
  selectedTrackIds: readonly string[],
): C[] {
  if (selectedClips.length > 0 || !song) return selectedClips;
  return clipsOfSelectedTracks(song, selectedTrackIds);
}
