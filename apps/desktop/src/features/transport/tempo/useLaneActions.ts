import { useMemo, useRef } from "react";

import type { TimelineMenus } from "../menus/timelineMenus";
import type { ChangesFromHereActions } from "./ChangesFromHere";
import type { PitchLaneActions } from "./PitchLaneOverlay";
import type { TempoLaneActions } from "./TempoLaneOverlay";
import { formatSemitoneLabel } from "./pitchEnvelope";
import { formatTempoBpm } from "./tempoEnvelope";

/**
 * Las acciones de los carriles de tempo y tono y del panel «Desde aquí»: son
 * las de los menús (un paso de deshacer cada una), estables entre renders.
 * Fuera de TransportPanelContent, que tiene un presupuesto de tamaño.
 */
export function useLaneActions(
  timelineMenus: TimelineMenus,
  t: (key: string) => string,
  /** La rejilla elegida (`normalizeTimelineSeekSeconds`): los puntos caen en
   * sus líneas; con «Off», donde se suelten. */
  snapSeconds?: (seconds: number) => number,
) {
  const snapRef = useRef(snapSeconds);
  snapRef.current = snapSeconds;
  const snap = useMemo(
    () => (seconds: number) => (snapRef.current ? snapRef.current(seconds) : seconds),
    [],
  );
  const tempoLaneActions = useMemo<TempoLaneActions>(
    () => ({
      setPointBpm: timelineMenus.tempoLaneSetBpm,
      movePoint: timelineMenus.tempoLaneMovePoint,
      insertPoint: timelineMenus.tempoLaneInsertPoint,
      insertClickPoint: timelineMenus.tempoLaneInsertClickPoint,
      openPointMenu: (event, point, mode = "both") =>
        timelineMenus.openMenu(
          event,
          `${t(mode === "speed" ? "transport.speedLane.trackName" : "transport.tempoLane.trackName")} · ${formatTempoBpm(
            mode === "speed" ? point.trackBpm : point.bpm,
          )} BPM`,
          timelineMenus.tempoLanePointMenu(point, mode),
        ),
      openLaneMenu: (event, seconds, mode = "both") =>
        timelineMenus.openMenu(
          event,
          t(mode === "speed" ? "transport.speedLane.trackName" : "transport.tempoLane.trackName"),
          timelineMenus.tempoLaneEmptyMenu(seconds, mode),
        ),
      snapSeconds: snap,
    }),
    [snap, t, timelineMenus],
  );
  const pitchLaneActions = useMemo<PitchLaneActions>(
    () => ({
      setPointSemitones: timelineMenus.pitchLaneSetSemitones,
      movePoint: timelineMenus.pitchLaneMovePoint,
      insertPoint: timelineMenus.pitchLaneInsertPoint,
      openPointMenu: (event, point) =>
        timelineMenus.openMenu(
          event,
          `${t("transport.pitchLane.trackName")} · ${formatSemitoneLabel(point.semitones)}`,
          timelineMenus.pitchLanePointMenu(point),
        ),
      openLaneMenu: (event, seconds) =>
        timelineMenus.openMenu(event, t("transport.pitchLane.trackName"), timelineMenus.pitchLaneEmptyMenu(seconds)),
      snapSeconds: snap,
    }),
    [snap, t, timelineMenus],
  );
  const changesFromHereActions = useMemo<ChangesFromHereActions>(
    () => ({
      apply: timelineMenus.applyChangesAtCursor,
      deletePitchChange: timelineMenus.deletePitchChange,
    }),
    [timelineMenus],
  );
  return { tempoLaneActions, pitchLaneActions, changesFromHereActions };
}
