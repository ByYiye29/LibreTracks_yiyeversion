import {
  formatBpm,
  type SongView,
  type TempoMarkerSummary,
  type TransportSnapshot,
} from "@libretracks/shared/models";

import { setSongStartRamp, setSongTempoMarkerRamp, setSongTempoMarkerSpeed } from "../desktopApi";
import { formatClock } from "../helpers";
import type { ContextMenuAction } from "../types";

export type TempoRampActionDeps = {
  t: (key: string, options?: Record<string, unknown>) => string;
  song: SongView | null;
  runAction: (work: () => Promise<void>) => Promise<void>;
  applyPlaybackSnapshot: (snapshot: TransportSnapshot | null) => void;
  setStatus: (message: string) => void;
  /** Rehace la vista de la canción: una rampa de velocidad estira el audio
   * (los clips se mueven), no solo el clic. */
  refreshSongView?: (options: { sync: boolean }) => Promise<unknown> | unknown;
  optimisticallyAppliedRevisionsRef?: { current: Set<number> };
};

/** Un punto de velocidad: su rampa acelera o frena el audio (no solo el clic). */
function isSpeedPoint(marker: TempoMarkerSummary): boolean {
  return typeof marker.sourceBpm === "number" && marker.sourceBpm > 0;
}

/** El siguiente punto de velocidad: donde acaba la rampa de velocidad de
 * `marker` (las marcas del clic de por medio no la cortan). */
export function nextSpeedPoint(
  song: SongView | null,
  marker: TempoMarkerSummary,
): TempoMarkerSummary | null {
  return (
    (song?.tempoMarkers ?? [])
      .filter((other) => other.startSeconds > marker.startSeconds + 1e-6 && isSpeedPoint(other))
      .sort((a, b) => a.startSeconds - b.startSeconds)[0] ?? null
  );
}

/** The tempo marker right after `marker`, the one a ramp from it ends on. */
export function nextTempoMarker(
  song: SongView | null,
  marker: TempoMarkerSummary,
): TempoMarkerSummary | null {
  return (
    (song?.tempoMarkers ?? [])
      .filter((other) => other.startSeconds > marker.startSeconds + 1e-6)
      .sort((a, b) => a.startSeconds - b.startSeconds)[0] ?? null
  );
}

/**
 * The tempo marker's "ramp to the next marker" toggle, as Ableton's sloped
 * tempo-automation segment. With no marker after it there is nothing to ramp
 * to, so it is offered disabled (unless already on, to turn it off).
 */
export function tempoRampAction(
  marker: TempoMarkerSummary,
  deps: TempoRampActionDeps,
  /** Desde dónde se pide: los puntos del carril de velocidad ("lane") o los
   * marcadores de la regla ("ruler"). La rampa que cambia la velocidad de las
   * pistas solo se hace desde los puntos; la de la regla es solo del clic. */
  from: "lane" | "ruler" = "lane",
): ContextMenuAction {
  const { t } = deps;
  const speed = isSpeedPoint(marker);
  if (speed && from === "ruler") {
    return {
      label: t("transport.menu.speedRampFromLane"),
      swatch: marker.ramp ? "var(--lt-accent)" : undefined,
      disabled: true,
      onSelect: () => undefined,
    };
  }
  if (from === "lane" && (!speed || !nextSpeedPoint(deps.song, marker))) {
    return laneSpeedRampAction(marker, deps);
  }
  const next = speed ? nextSpeedPoint(deps.song, marker) : nextTempoMarker(deps.song, marker);
  const ramp = marker.ramp === true;
  const label = speed
    ? next
      ? t("transport.menu.speedRamp", { from: formatBpm(marker.bpm), to: formatBpm(next.bpm) })
      : t("transport.menu.speedRampNoNext")
    : next
      ? t("transport.menu.tempoRamp", { from: formatBpm(marker.bpm), to: formatBpm(next.bpm) })
      : t("transport.menu.tempoRampNoNext");
  return {
    label,
    swatch: ramp ? "var(--lt-accent)" : undefined,
    disabled: !next && !ramp,
    onSelect: async () => {
      await deps.runAction(async () => {
        const snapshot = await setSongTempoMarkerRamp(marker.id, !ramp);
        if (speed && deps.refreshSongView) {
          deps.optimisticallyAppliedRevisionsRef?.current.add(snapshot.projectRevision);
          await deps.refreshSongView({ sync: true });
        }
        deps.applyPlaybackSnapshot(snapshot);
        deps.setStatus(
          t(ramp ? "transport.status.tempoRampOff" : "transport.status.tempoRampOn", {
            time: formatClock(marker.startSeconds),
          }),
        );
      });
    },
  };
}

/**
 * Rampa de VELOCIDAD desde un punto del carril que todavía no la puede hacer
 * sola: una marca que solo describe la grabación (su rampa movería solo el
 * clic) o un punto de velocidad sin otro de velocidad después. Los dos
 * extremos pasan a ser puntos de velocidad (sin cambiar lo que suena) y luego
 * se pone la rampa: las pistas aceleran o frenan poco a poco.
 */
function laneSpeedRampAction(marker: TempoMarkerSummary, deps: TempoRampActionDeps): ContextMenuAction {
  const { t } = deps;
  // Solo dentro de su canción: la rampa no cruza al arranque de la siguiente.
  const region = (deps.song?.regions ?? []).find(
    (candidate) => marker.startSeconds >= candidate.startSeconds - 1e-6 && marker.startSeconds < candidate.endSeconds,
  );
  const sameSong = (other: TempoMarkerSummary | null) =>
    other && (!region || other.startSeconds < region.endSeconds - 1e-3) ? other : null;
  const next = sameSong(nextSpeedPoint(deps.song, marker)) ?? sameSong(nextTempoMarker(deps.song, marker));
  return {
    label: next
      ? t("transport.menu.speedRamp", { from: formatBpm(marker.bpm), to: formatBpm(next.bpm) })
      : t("transport.menu.speedRampNoNext"),
    disabled: !next,
    onSelect: async () => {
      if (!next) return;
      await deps.runAction(async () => {
        if (!isSpeedPoint(marker)) await setSongTempoMarkerSpeed(marker.id, true);
        if (!isSpeedPoint(next)) await setSongTempoMarkerSpeed(next.id, true);
        // Una rampa del clic que ya tenía se rehace como rampa de velocidad.
        if (marker.ramp) await setSongTempoMarkerRamp(marker.id, false);
        const snapshot = await setSongTempoMarkerRamp(marker.id, true);
        if (deps.refreshSongView) {
          deps.optimisticallyAppliedRevisionsRef?.current.add(snapshot.projectRevision);
          await deps.refreshSongView({ sync: true });
        }
        deps.applyPlaybackSnapshot(snapshot);
        deps.setStatus(t("transport.status.tempoRampOn", { time: formatClock(marker.startSeconds) }));
      });
    },
  };
}

/**
 * «Rampa de velocidad» desde el ARRANQUE de una canción (su punto en el
 * carril de tempo): el audio pasa poco a poco del tempo con el que arranca al
 * del siguiente punto de la canción. Si ese punto solo describe la grabación,
 * primero pasa a ser de velocidad (si no, la rampa solo movería el clic).
 */
export function songStartRampAction(
  region: { id: string; startSeconds: number; endSeconds: number },
  startBpm: number,
  ramp: boolean,
  deps: TempoRampActionDeps,
): ContextMenuAction {
  const { t } = deps;
  const inside = (deps.song?.tempoMarkers ?? [])
    .filter(
      (marker) =>
        marker.startSeconds > region.startSeconds + 1e-3 &&
        marker.startSeconds < region.endSeconds - 1e-3,
    )
    .sort((a, b) => a.startSeconds - b.startSeconds);
  const next = inside.find(isSpeedPoint) ?? inside[0] ?? null;
  return {
    label: next
      ? t("transport.menu.speedRamp", { from: formatBpm(startBpm), to: formatBpm(next.bpm) })
      : t("transport.menu.speedRampNoNext"),
    swatch: ramp ? "var(--lt-accent)" : undefined,
    disabled: !next && !ramp,
    onSelect: async () => {
      await deps.runAction(async () => {
        if (!ramp && next && !isSpeedPoint(next)) {
          await setSongTempoMarkerSpeed(next.id, true);
        }
        const snapshot = await setSongStartRamp(region.id, !ramp);
        if (deps.refreshSongView) {
          deps.optimisticallyAppliedRevisionsRef?.current.add(snapshot.projectRevision);
          await deps.refreshSongView({ sync: true });
        }
        deps.applyPlaybackSnapshot(snapshot);
        deps.setStatus(
          t(ramp ? "transport.status.tempoRampOff" : "transport.status.tempoRampOn", {
            time: formatClock(region.startSeconds),
          }),
        );
      });
    },
  };
}
