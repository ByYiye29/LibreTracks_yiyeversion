import { promptDialog } from "../../../shared/dialog/dialogService";
import type { TransportSnapshot } from "@libretracks/shared/models";
import {
  applySongChangesAt,
  deleteSongPitchChange,
  deleteSongTempoMarker,
  insertSongSpeedPoint,
  moveSongSpeedPoint,
  setSongSpeedBpm,
  setSongTempoMarkerSpeed,
} from "../desktopApi";
import { parseBpmDraft } from "../tempo/tempoFieldInput";
import { formatTempoBpm, type TempoEnvelopePoint } from "../tempo/tempoEnvelope";
import { tempoRampAction } from "../tempo/tempoRampAction";
import type { ContextMenuAction } from "../types";
import { useTimelineUIStore } from "../uiStore";
import type { TimelineMenuDeps } from "./timelineMenus";

/**
 * El carril de automatización de tempo (tempo/TempoLaneOverlay): cambiar el
 * tempo de un punto, moverlo, añadirlo y sus menús. Aparte de timelineMenus.ts
 * (que tiene un presupuesto de tamaño), como automationMenus.
 */
export function createTempoLaneMenus(
  getDeps: () => TimelineMenuDeps,
  createTimeSignatureMarkerAt: (positionSeconds: number) => Promise<void> | void,
) {
  // ── Carril de automatización de tempo (tempo/TempoLaneOverlay) ─────────
  // Cada edición es un paso de deshacer y se publica como cualquier cambio de
  // tempo: refresca la vista (el timeline se estira) y aplica el snapshot.
  async function applyTempoLaneEdit(
    call: () => Promise<TransportSnapshot>,
    bpm: number | null,
  ) {
    const d = getDeps();
    await d.runAction(async () => {
      const nextSnapshot = await call();
      d.optimisticallyAppliedRevisionsRef.current.add(nextSnapshot.projectRevision);
      await d.refreshSongView({ sync: true });
      d.applyPlaybackSnapshot(nextSnapshot);
      if (bpm != null) {
        d.setStatus(d.t("transport.tempoLane.statusChanged", { bpm: formatTempoBpm(bpm) }));
      }
    });
  }

  /** Pone el tempo que suena desde un punto: el audio cambia de velocidad.
   * Una marca que solo describía la grabación pasa a ser punto de velocidad. */
  async function tempoLaneSetBpm(point: TempoEnvelopePoint, bpm: number) {
    await applyTempoLaneEdit(() => {
      if (point.kind === "regionStart") {
        return setSongSpeedBpm({ regionId: point.regionId }, bpm);
      }
      if (point.kind === "speed" && point.marker) {
        return setSongSpeedBpm({ markerId: point.marker.id }, bpm);
      }
      return insertSongSpeedPoint(point.seconds, bpm);
    }, bpm);
  }

  async function tempoLaneMovePoint(
    point: TempoEnvelopePoint,
    seconds: number,
    bpm: number | null,
  ) {
    if (!point.marker) return;
    const markerId = point.marker.id;
    await applyTempoLaneEdit(() => moveSongSpeedPoint(markerId, seconds, bpm), bpm);
  }

  async function tempoLaneInsertPoint(seconds: number, bpm?: number) {
    await applyTempoLaneEdit(() => insertSongSpeedPoint(seconds, bpm), bpm ?? null);
  }

  function tempoLanePointMenu(point: TempoEnvelopePoint): ContextMenuAction[] {
    const d = getDeps();
    const { t } = d;
    const marker = point.marker;
    const actions: ContextMenuAction[] = [];
    if (marker?.sourceBpm) {
      actions.push({
        label: t("transport.tempoLane.speedPercent", {
          percent: Math.round((marker.bpm / marker.sourceBpm) * 100),
        }),
        disabled: true,
        onSelect: () => undefined,
      });
    } else if (point.kind === "describe") {
      actions.push({
        label: t("transport.tempoLane.describesRecording"),
        disabled: true,
        onSelect: () => undefined,
      });
    }
    actions.push({
      label: t("transport.tempoLane.setBpm"),
      onSelect: async () => {
        const nextBpm = parseBpmDraft(
          (await promptDialog(t("transport.tempoLane.bpmPrompt"), formatTempoBpm(point.bpm))) ?? "",
        );
        if (nextBpm === null) return;
        await tempoLaneSetBpm(point, nextBpm);
      },
    });
    if (marker) {
      actions.push(tempoRampAction(marker, { ...d, song: d.songRef.current }));
      actions.push({
        label: t(marker.sourceBpm ? "transport.tempoLane.clearSpeed" : "transport.tempoLane.makeSpeed"),
        onSelect: () =>
          applyTempoLaneEdit(() => setSongTempoMarkerSpeed(marker.id, !marker.sourceBpm), null),
      });
      actions.push({
        label: t("transport.tempoLane.deletePoint"),
        onSelect: () => applyTempoLaneEdit(() => deleteSongTempoMarker(marker.id), null),
      });
    }
    return actions;
  }

  function tempoLaneEmptyMenu(seconds: number): ContextMenuAction[] {
    const d = getDeps();
    const { t } = d;
    const insideSong = (d.songRef.current?.regions ?? []).some(
      (region) => seconds >= region.startSeconds && seconds < region.endSeconds,
    );
    return [
      {
        label: insideSong ? t("transport.tempoLane.addPoint") : t("transport.tempoLane.outsideSong"),
        disabled: !insideSong,
        onSelect: () => tempoLaneInsertPoint(seconds),
      },
      {
        label: t("transport.tempoLane.createMeter"),
        disabled: !d.songRef.current,
        onSelect: () => createTimeSignatureMarkerAt(seconds),
      },
      {
        label: t("transport.tempoLane.hide"),
        onSelect: () => useTimelineUIStore.getState().setTempoLaneVisible(false),
      },
    ];
  }

  /** «Desde aquí» (barra superior): tempo y/o tono que suenan desde el
   * cabezal. Un solo paso de deshacer. */
  async function applyChangesAtCursor(changes: { bpm?: number | null; semitones?: number | null }) {
    const d = getDeps();
    const at = d.displayPositionSecondsRef.current;
    await applyTempoLaneEdit(() => applySongChangesAt(at, changes), changes.bpm ?? null);
    if (changes.semitones != null) {
      d.setStatus(d.t("transport.changesFromHere.pitchApplied", { semitones: formatSemitones(changes.semitones) }));
    }
  }

  async function deletePitchChange(changeId: string) {
    await applyTempoLaneEdit(() => deleteSongPitchChange(changeId), null);
  }

  return {
    applyChangesAtCursor,
    deletePitchChange,
    tempoLaneSetBpm,
    tempoLaneMovePoint,
    tempoLaneInsertPoint,
    tempoLanePointMenu,
    tempoLaneEmptyMenu,
  };
}

/** «+2», «-3», «0». */
export function formatSemitones(semitones: number): string {
  return semitones > 0 ? `+${semitones}` : String(semitones);
}
