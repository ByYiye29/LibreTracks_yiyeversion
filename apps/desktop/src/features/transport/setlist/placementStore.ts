import { create } from "zustand";

/** What the grid placement inserts: sections, cues, or either (asked on tap). */
export type PlacementKind = "section" | "cue" | "any";

/**
 * Insert sections and cues by tapping the song's grid (Performance and
 * Setlist, computer and phone), as in the remote. Each tap creates the marker
 * at once (one undo step); «Cancelar» undoes what this round added.
 */
type PlacementState = {
  kind: PlacementKind | null;
  /** Markers the song had when the round started (null: not counted yet;
   * the bar counts them when it appears). */
  baseMarkers: number | null;
  start: (kind: PlacementKind, baseMarkers?: number | null) => void;
  setBaseMarkers: (count: number) => void;
  stop: () => void;
};

export const usePlacementStore = create<PlacementState>((set) => ({
  kind: null,
  baseMarkers: null,
  start: (kind, baseMarkers = null) => set({ kind, baseMarkers }),
  setBaseMarkers: (count) => set({ baseMarkers: count }),
  stop: () => set({ kind: null }),
}));
