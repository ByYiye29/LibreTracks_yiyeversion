import { promptDialog } from "../../../shared/dialog/dialogService";
import type { TransportSnapshot } from "@libretracks/shared/models";
import {
  applySongChangesAt,
  deleteSongPitchChange,
  updateSongPitchChange,
  deleteSongTempoMarker,
  insertSongSpeedPoint,
  moveSongSpeedPoint,
  setSongSpeedBpm,
  setSongClickTempoAt,
  setSongTempoMarkerSpeed,
} from "../desktopApi";
import { parseBpmDraft } from "../tempo/tempoFieldInput";
import {
  formatTempoBpm,
  tempoEnvelopeBpmAt,
  tempoEnvelopePoints,
  type TempoEnvelopePoint,
  type TempoLaneLayer,
  type TempoLaneMode,
} from "../tempo/tempoEnvelope";
import { formatSemitoneLabel, type PitchEnvelopePoint } from "../tempo/pitchEnvelope";
import { transposeKey, type SectionMarkerSummary } from "@libretracks/shared/models";
import { songStartRampAction, tempoRampAction } from "../tempo/tempoRampAction";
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

  /** Cambia el tempo de un punto. VERDE: el tempo de las pistas (su audio
   * cambia de velocidad) y el clic con él, en la misma proporción. AZUL: solo
   * el clic y la cuadrícula; las pistas no cambian. */
  async function tempoLaneSetBpm(point: TempoEnvelopePoint, bpm: number, layer: TempoLaneLayer = "green") {
    if (layer === "blue") {
      const d = getDeps();
      await applyTempoLaneEdit(() => setSongClickTempoAt(point.seconds, bpm), null);
      d.setStatus(d.t("transport.tempoLane.clickTempoStatus", { bpm: formatTempoBpm(bpm) }));
      return;
    }
    // El backend guarda el tempo del CLIC del punto; el verde es ese por la
    // diferencia que haya entre las dos líneas, que se conserva.
    const clickBpm =
      point.trackBpm > 0 ? Math.min(300, Math.max(20, (bpm * point.bpm) / point.trackBpm)) : bpm;
    await applyTempoLaneEdit(() => {
      if (point.kind === "regionStart") {
        return setSongSpeedBpm({ regionId: point.regionId }, clickBpm);
      }
      if (point.kind === "speed" && point.marker) {
        return setSongSpeedBpm({ markerId: point.marker.id }, clickBpm);
      }
      return insertSongSpeedPoint(point.seconds, clickBpm);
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

  /** Un punto AZUL: el clic y la cuadrícula desde ahí; las pistas no cambian. */
  async function tempoLaneInsertClickPoint(seconds: number, bpm: number) {
    const d = getDeps();
    await applyTempoLaneEdit(() => setSongClickTempoAt(seconds, bpm), null);
    d.setStatus(d.t("transport.tempoLane.clickTempoStatus", { bpm: formatTempoBpm(bpm) }));
  }

  /** Menú de la regla: las dos formas de tempo, separadas. «Ajustar el clic»
   * solo mueve la cuadrícula, el clic y la voz guía; «Cambiar la velocidad»
   * acelera o frena el audio (un punto del carril de tempo). */
  function rulerTempoItems(seconds: number, currentBpm: number): ContextMenuAction[] {
    const d = getDeps();
    const ask = async (label: string) =>
      parseBpmDraft((await promptDialog(label, formatTempoBpm(currentBpm))) ?? "");
    return [
      {
        label: d.t("transport.tempoLane.clickTempoHere"),
        disabled: !d.song,
        onSelect: async () => {
          const bpm = await ask(d.t("transport.tempoLane.clickTempoPrompt"));
          if (bpm === null) return;
          await applyTempoLaneEdit(() => setSongClickTempoAt(seconds, bpm), null);
          d.setStatus(d.t("transport.tempoLane.clickTempoStatus", { bpm: formatTempoBpm(bpm) }));
        },
      },
      {
        label: d.t("transport.tempoLane.speedFromHere"),
        disabled: !d.song,
        onSelect: async () => {
          const bpm = await ask(d.t("transport.tempoLane.bpmPrompt"));
          if (bpm === null) return;
          await applyTempoLaneEdit(() => insertSongSpeedPoint(seconds, bpm), bpm);
        },
      },
    ];
  }

  /** El menú de un punto. En el carril de tempo («click») solo lo del clic
   * (azul); en el de velocidad («speed») solo lo de las pistas (verde); con
   * las dos líneas juntas (Performance), todo. */
  function tempoLanePointMenu(point: TempoEnvelopePoint, mode: TempoLaneMode = "both"): ContextMenuAction[] {
    const d = getDeps();
    const { t } = d;
    const marker = point.marker;
    const green = mode !== "click";
    const blue = mode !== "speed";
    const actions: ContextMenuAction[] = [];
    actions.push({
      label: t("transport.tempoLane.pointInfo", {
        green: formatTempoBpm(point.trackBpm),
        blue: formatTempoBpm(point.bpm),
      }),
      disabled: true,
      onSelect: () => undefined,
    });
    if (green && marker?.sourceBpm) {
      actions.push({
        label: t("transport.tempoLane.speedPercent", {
          percent: Math.round((marker.bpm / marker.sourceBpm) * 100),
        }),
        disabled: true,
        onSelect: () => undefined,
      });
    }
    const ask = async (label: string, current: number) =>
      parseBpmDraft((await promptDialog(label, formatTempoBpm(current))) ?? "");
    if (green) actions.push({
      label: t("transport.tempoLane.setGreenBpm"),
      onSelect: async () => {
        const nextBpm = await ask(t("transport.tempoLane.bpmPrompt"), point.trackBpm);
        if (nextBpm === null) return;
        await tempoLaneSetBpm(point, nextBpm, "green");
      },
    });
    if (blue) actions.push({
      label: t("transport.tempoLane.setBlueBpm"),
      onSelect: async () => {
        const nextBpm = await ask(t("transport.tempoLane.clickTempoPrompt"), point.bpm);
        if (nextBpm === null) return;
        await tempoLaneSetBpm(point, nextBpm, "blue");
      },
    });
    if (green && point.kind === "regionStart") {
      // El arranque de la canción también puede subir (o bajar) poco a poco
      // la velocidad hasta el siguiente punto, como cualquier punto.
      actions.push(
        songStartRampAction(
          { id: point.regionId, startSeconds: point.regionStartSeconds, endSeconds: point.regionEndSeconds },
          point.bpm,
          point.ramp,
          { ...d, song: d.songRef.current },
        ),
      );
    }
    if (marker) {
      // Un punto verde es de su carril; uno solo azul, del de tempo.
      const ownLane = point.kind === "speed" ? green : blue;
      if (point.kind !== "regionStart" && ownLane) {
        // Verde: rampa de velocidad hasta el siguiente verde. Azul: rampa
        // solo del clic hasta la siguiente marca.
        actions.push(tempoRampAction(marker, { ...d, song: d.songRef.current }, point.kind === "speed" ? "lane" : "ruler"));
      }
      if (green && marker.sourceBpm) {
        // Deja de cambiar la velocidad de las pistas aquí (queda el clic).
        actions.push({
          label: t("transport.tempoLane.makeBlue"),
          onSelect: () => applyTempoLaneEdit(() => setSongTempoMarkerSpeed(marker.id, false), null),
        });
      }
      if (ownLane) actions.push({
        label: t("transport.tempoLane.deletePoint"),
        onSelect: () => applyTempoLaneEdit(() => deleteSongTempoMarker(marker.id), null),
      });
    }
    return actions;
  }

  function tempoLaneEmptyMenu(seconds: number, mode: TempoLaneMode = "both"): ContextMenuAction[] {
    const d = getDeps();
    const { t } = d;
    const insideSong = (d.songRef.current?.regions ?? []).some(
      (region) => seconds >= region.startSeconds && seconds < region.endSeconds,
    );
    const items: ContextMenuAction[] = [];
    if (!insideSong) {
      items.push({ label: t("transport.tempoLane.outsideSong"), disabled: true, onSelect: () => undefined });
    }
    if (insideSong && mode !== "click") items.push({
      label: t("transport.tempoLane.addGreenPoint"),
      onSelect: () => tempoLaneInsertPoint(seconds),
    });
    if (insideSong && mode !== "speed") items.push({
      label: t("transport.tempoLane.addBluePoint"),
      onSelect: async () => {
        const current = tempoEnvelopeBpmAt(tempoEnvelopePoints(d.songRef.current!), seconds) ?? 120;
        const bpm = parseBpmDraft(
          (await promptDialog(t("transport.tempoLane.clickTempoPrompt"), formatTempoBpm(current))) ?? "",
        );
        if (bpm === null) return;
        await tempoLaneInsertClickPoint(seconds, bpm);
      },
    });
    if (mode !== "speed") items.push({
      label: t("transport.tempoLane.createMeter"),
      disabled: !d.songRef.current,
      onSelect: () => createTimeSignatureMarkerAt(seconds),
    });
    items.push(
      mode === "speed"
        ? {
            label: t("transport.speedLane.hide"),
            onSelect: () => useTimelineUIStore.getState().setSpeedLaneVisible(false),
          }
        : {
            label: t("transport.tempoLane.hide"),
            onSelect: () => useTimelineUIStore.getState().setTempoLaneVisible(false),
          },
    );
    return items;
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

  // ── Carril de tono (tempo/PitchLaneOverlay) ──────────────────────────
  // Cada cambio es audible (transpone sin cambiar la velocidad), rige hasta
  // el siguiente punto, se oye en todas las vistas y se deshace en un paso.
  function pitchStatus(semitones: number) {
    const d = getDeps();
    d.setStatus(d.t("transport.changesFromHere.pitchApplied", { semitones: formatSemitoneLabel(semitones) }));
  }

  async function pitchLaneSetSemitones(point: PitchEnvelopePoint, semitones: number) {
    await applyTempoLaneEdit(
      () =>
        point.changeId
          ? updateSongPitchChange(point.changeId, { semitones })
          : applySongChangesAt(point.regionStartSeconds, { semitones }),
      null,
    );
    pitchStatus(semitones);
  }

  async function pitchLaneMovePoint(point: PitchEnvelopePoint, seconds: number, semitones: number | null) {
    if (!point.changeId) return;
    const changeId = point.changeId;
    await applyTempoLaneEdit(() => updateSongPitchChange(changeId, { semitones, startSeconds: seconds }), null);
  }

  async function pitchLaneInsertPoint(seconds: number, semitones: number) {
    await applyTempoLaneEdit(() => applySongChangesAt(seconds, { semitones }), null);
    pitchStatus(semitones);
  }

  /** «−2 … +2» y «Otro…»: los saltos de tono habituales en un clic. */
  function semitoneChoices(
    current: number,
    regionKey: string | null,
    apply: (semitones: number) => void,
  ): ContextMenuAction[] {
    const d = getDeps();
    const choices = [-2, -1, 1, 2].map((step) => current + step).filter((value) => value >= -12 && value <= 12);
    return [
      ...choices.map((value) => ({
        label: `${formatSemitoneLabel(value)}${regionKey ? ` (${transposeKey(regionKey, value)})` : ""}`,
        onSelect: () => apply(value),
      })),
      {
        label: d.t("transport.pitchLane.other"),
        onSelect: async () => {
          const raw = (await promptDialog(d.t("transport.pitchLane.prompt"), formatSemitoneLabel(current))) ?? "";
          const value = Number.parseInt(raw.replace("+", ""), 10);
          if (Number.isFinite(value) && value >= -12 && value <= 12) apply(value);
        },
      },
    ];
  }

  function pitchLanePointMenu(point: PitchEnvelopePoint): ContextMenuAction[] {
    const d = getDeps();
    const actions = semitoneChoices(point.semitones, point.regionKey, (value) =>
      void pitchLaneSetSemitones(point, value),
    );
    if (point.changeId) {
      const changeId = point.changeId;
      actions.push({
        label: d.t("transport.pitchLane.deletePoint"),
        onSelect: () => applyTempoLaneEdit(() => deleteSongPitchChange(changeId), null),
      });
    }
    return actions;
  }

  function pitchLaneEmptyMenu(seconds: number): ContextMenuAction[] {
    const d = getDeps();
    const region = (d.songRef.current?.regions ?? []).find(
      (candidate) => seconds >= candidate.startSeconds && seconds < candidate.endSeconds,
    );
    if (!region) {
      return [{ label: d.t("transport.tempoLane.outsideSong"), disabled: true, onSelect: () => undefined }];
    }
    const current = regionTransposeAtView(region, seconds);
    return [
      ...semitoneChoices(current, region.key ?? null, (value) => void pitchLaneInsertPoint(seconds, value)).map(
        (action) => ({ ...action, section: d.t("transport.pitchLane.addFromHere") }),
      ),
      {
        label: d.t("transport.pitchLane.hide"),
        onSelect: () => useTimelineUIStore.getState().setPitchLaneVisible(false),
      },
    ];
  }

  /** Menú de una sección: subir o bajar el tono desde ella (el coro, p. ej.). */
  function sectionPitchActions(section: SectionMarkerSummary): ContextMenuAction[] {
    const d = getDeps();
    const region = (d.songRef.current?.regions ?? []).find(
      (candidate) => section.startSeconds >= candidate.startSeconds && section.startSeconds < candidate.endSeconds,
    );
    if (!region) return [];
    const current = regionTransposeAtView(region, section.startSeconds);
    const fromHere = semitoneChoices(current, region.key ?? null, (value) =>
      void pitchLaneInsertPoint(section.startSeconds, value),
    ).map((action) => ({ ...action, section: d.t("transport.pitchLane.fromSection") }));
    // Solo este fragmento: al acabar la sección vuelve el tono que había.
    const end = sectionEndSeconds(d.songRef.current?.sectionMarkers ?? [], section, region.endSeconds);
    const onlyHere = semitoneChoices(current, region.key ?? null, (value) =>
      void pitchOnlyBetween(section.startSeconds, end, region, value),
    ).map((action) => ({ ...action, section: d.t("transport.pitchLane.onlySection") }));
    return [...onlyHere, ...fromHere];
  }

  /** Cambia el tono solo entre `from` y `to`: en `to` vuelve el tono que
   * sonaba ahí antes (si `to` es el final de la canción, no hace falta). */
  async function pitchOnlyBetween(
    from: number,
    to: number,
    region: { endSeconds: number; transposeSemitones: number; pitchChanges?: { startSeconds: number; semitones: number }[] },
    semitones: number,
  ) {
    const restore = regionTransposeAtView(region, to);
    if (to < region.endSeconds - 1e-3) {
      await applyTempoLaneEdit(() => applySongChangesAt(to, { semitones: restore }), null);
    }
    await pitchLaneInsertPoint(from, semitones);
  }

  return {
    pitchLaneSetSemitones,
    pitchLaneMovePoint,
    pitchLaneInsertPoint,
    pitchLanePointMenu,
    pitchLaneEmptyMenu,
    sectionPitchActions,
    applyChangesAtCursor,
    deletePitchChange,
    tempoLaneSetBpm,
    tempoLaneMovePoint,
    tempoLaneInsertPoint,
    tempoLaneInsertClickPoint,
    rulerTempoItems,
    tempoLanePointMenu,
    tempoLaneEmptyMenu,
  };
}

/** Dónde acaba una sección: en la siguiente marca de sección o al final de su
 * canción. */
function sectionEndSeconds(
  sections: readonly SectionMarkerSummary[],
  section: SectionMarkerSummary,
  regionEnd: number,
): number {
  const next = sections
    .filter((other) => other.startSeconds > section.startSeconds + 1e-3 && other.startSeconds < regionEnd)
    .reduce((best, other) => Math.min(best, other.startSeconds), regionEnd);
  return next;
}

/** La transposición que suena en un instante (segundos de vista). */
function regionTransposeAtView(
  region: { transposeSemitones: number; pitchChanges?: { startSeconds: number; semitones: number }[] },
  seconds: number,
): number {
  let semitones = region.transposeSemitones;
  for (const change of [...(region.pitchChanges ?? [])].sort((a, b) => a.startSeconds - b.startSeconds)) {
    if (change.startSeconds > seconds + 1e-6) break;
    semitones = change.semitones;
  }
  return semitones;
}

/** «+2», «-3», «0». */
export function formatSemitones(semitones: number): string {
  return semitones > 0 ? `+${semitones}` : String(semitones);
}
