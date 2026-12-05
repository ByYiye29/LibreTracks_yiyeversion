import { memo, useEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { formatBpm, regionEffectiveKey, type SongRegionSummary } from "@libretracks/shared/models";

import type { TimelineMenus } from "../menus/timelineMenus";
import { CompactMixer } from "../compact/CompactMixer";
import { GridMenuButton } from "../grid/GridMenuButton";
import { useMixerFilterStore } from "../mixerFilterStore";
import { OverviewZoom } from "../setlist/OverviewZoom";
import { SetlistMasterStrip, SetlistPadsPanel } from "../setlist/SetlistMixer";
import { Zone } from "../setlist/SetlistZone";
import { SongMap } from "../setlist/SongMap";
import { SongOverviewStrip } from "../setlist/SongOverviewStrip";
import { resolveSetlistSongId } from "../setlist/songMapModel";
import { computeSongTrackContent } from "../setlist/songTrackContent";
import { useSetlistLayout, type SetlistLayoutClass } from "../setlist/useSetlistLayout";
import type { PerformanceBindings, SongViewBindings } from "../songs/songViewBindings";
import type { PitchLaneActions } from "../tempo/PitchLaneOverlay";
import type { TempoLaneActions } from "../tempo/TempoLaneOverlay";
import { MarkerPositionEditor } from "../timeline/MarkerPositionEditor";
import { PerformanceLanes } from "./PerformanceLanes";
import { PerformanceSetlist } from "./PerformanceSetlist";
import { PerformanceTransportBar } from "./PerformanceTransportBar";
import { PerformanceZoom, ZoomWindowBridge } from "./PerformanceZoom";
import type { ZoomWindow } from "../setlist/OverviewZoom";
import { snapPerformanceSeconds } from "./performanceSnap";
import { songEndActionMenuItems } from "../songs/songEndAction";
import { useSetlistStore } from "../setlist/setlistStore";
import { usePerformanceStore } from "./performanceStore";
import { PlacementBar, PlacementGridLayer, startPlacement } from "../setlist/SongPlacement";
import "../setlist/setlist.css";
import "./performance.css";
import { openSetlistFileMenu, type SetlistFileActions } from "../setlist/setlistFileMenu";

export type PerformanceSetlistFile = SetlistFileActions;

export type PerformanceViewProps = SongViewBindings & {
  performance: PerformanceBindings;
  /** The DAW's context menus and modals (stable). */
  menus: TimelineMenus;
  /** The DAW's tempo and pitch lane actions (one undo step each). */
  tempoLaneActions: TempoLaneActions;
  pitchLaneActions: PitchLaneActions;
  /** «Añadir canción» → proyecto de Ableton/Reaper (el paquete va por
   * `onImportSongPackageFromDialog`, como en el Setlist). */
  onImportExternalProject?: () => void;
  /** Guardar el setlist (la sesión) para otra ocasión, o compartirlo como
   * .ltset con otro músico que tenga LibreTracks, y abrir uno recibido. */
  setlistFile?: PerformanceSetlistFile;
  /** Tests force the size class; otherwise it is measured. */
  layoutClass?: SetlistLayoutClass;
};

/**
 * Performance: everything to play a set, condensed in one screen. The song
 * with its sections on top, the faders (Master and tracks, with M/S) below
 * and, on a computer, the setlist and the pads on the right. On a phone the
 * setlist and the pads open as sheets from the rail.
 *
 * «Tempo y tono» slides the mixer down and shows the song's tempo and pitch
 * lanes to edit their points; the «Grid» button (where Playback has Prime MD)
 * decides where points, cues and cuts land, in every view.
 */
function PerformanceViewComponent({
  layoutClass,
  menus,
  tempoLaneActions,
  pitchLaneActions,
  performance,
  regions,
  tracks,
  activeRegionId,
  pendingRegionId,
  selectedRegionId,
  bpmByRegion,
  onSelectRegion,
  onCueSong,
  onPlaySong,
  onSongContextMenu,
  onSectionContextMenu,
  onCommitMarkerPosition,
  workspaceEndSeconds,
  waveformSummaries,
  audioRoutingOptions,
  mixerHandlers,
  onTrackContextMenu,
  selectedTrackIds,
  onTrackSelect,
  onTrackDragStart,
  collapsedFolders,
  onToggleFolder,
  onMasterGainChange,
  onMasterGainCommit,
  appSettings,
  auxHandlers,
  runAction,
  onSnapshotApplied,
  onImportSongPackageFromDialog,
  onImportExternalProject,
  setlistFile,
  onSelectedRegionTempoChange,
  onSelectedRegionTransposeChange,
}: PerformanceViewProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLElement | null>(null);
  const layout = useSetlistLayout(rootRef, layoutClass);
  const short = layout === "short";
  const editing = usePerformanceStore((state) => state.editing);
  const toggleEditing = usePerformanceStore((state) => state.toggleEditing);
  const sheet = usePerformanceStore((state) => (short ? state.sheet : null));
  const toggleSheet = usePerformanceStore((state) => state.toggleSheet);
  const setSheet = usePerformanceStore((state) => state.setSheet);
  const filterActiveSong = useMixerFilterStore((state) => state.filterActiveSong);

  const lastShownRegionIdRef = useRef<string | null>(null);
  const shownRegionId = resolveSetlistSongId(regions, selectedRegionId, lastShownRegionIdRef.current, activeRegionId);
  lastShownRegionIdRef.current = shownRegionId;
  const shownRegion = regions.find((region) => region.id === shownRegionId) ?? null;
  const song = performance.song;
  // The waveform's zoom window, shared with the lanes and the zoom buttons.
  const zoomWindowRef = useRef<ZoomWindow | null>(null);
  const playheadFraction = () => {
    if (!shownRegion) return 0;
    const duration = Math.max(0.001, shownRegion.endSeconds - shownRegion.startSeconds);
    return (performance.positionSecondsRef.current - shownRegion.startSeconds) / duration;
  };

  const songTrackIds = useMemo(
    () => (shownRegion ? computeSongTrackContent(song, shownRegion).trackIds : null),
    // The content only depends on the clip lists and the song's bounds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [song.clips, song.midiClips, song.videoClips, song.regions, shownRegion?.startSeconds, shownRegion?.endSeconds],
  );
  const midiStrip = useMemo(
    () => ({ onToggleEnabled: menus.toggleMidiTrackEnabled, onEditRoute: menus.openMidiRouteEditor }),
    [menus],
  );

  // Right click on the waveform: the DAW ruler's menu (cue, section, tempo,
  // key…) at the grid line under the pointer.
  const openWaveMenu = (event: ReactMouseEvent<HTMLElement>, seconds: number) => {
    if (!shownRegion) return;
    const width = event.currentTarget.clientWidth || 0;
    const duration = Math.max(0.001, shownRegion.endSeconds - shownRegion.startSeconds);
    const target = snapPerformanceSeconds(song, seconds, width > 0 ? width / duration : 1);
    menus.openMenu(event, t("transport.menu.createMarker"), menus.rulerContextMenu(target, null));
  };
  // «Al terminar» de una canción de la lista (también en el menú de la canción
  // de todas las vistas).
  const openEndActionMenu = (event: ReactMouseEvent<HTMLElement>, regionId: string) => {
    const region = regions.find((candidate) => candidate.id === regionId);
    if (!region) return;
    const items = songEndActionMenuItems(region, appSettings, t, onSnapshotApplied);
    menus.openMenu(
      event,
      t("performanceView.endAction.title"),
      items.map((item) => ({ ...item, onSelect: () => void runAction(async () => void (await item.onSelect())) })),
    );
  };
  const openAddSongMenu = (event: ReactMouseEvent<HTMLElement>) =>
    menus.openMenu(event, t("performanceView.setlist.addSong"), [
      { label: t("performanceView.setlist.addPackage"), onSelect: () => void onImportSongPackageFromDialog() },
      {
        label: t("performanceView.setlist.addExternal"),
        disabled: !onImportExternalProject,
        onSelect: () => onImportExternalProject?.(),
      },
    ]);
  // El cabezal en la línea de la rejilla (libre con «Off»), dentro de la canción.
  const playheadOnGrid = () => {
    if (!shownRegion) return 0;
    const duration = Math.max(0.001, shownRegion.endSeconds - shownRegion.startSeconds);
    const width = zoomWindowRef.current?.width || 600;
    const zoom = useSetlistStore.getState().overviewZoom;
    const position = snapPerformanceSeconds(song, performance.positionSecondsRef.current, (width * zoom) / duration);
    return Math.min(shownRegion.endSeconds, Math.max(shownRegion.startSeconds, position));
  };
  // El lápiz: los carriles de tempo y tono y todo lo que se inserta en el
  // cabezal (secciones, avisos, tempo, compás…), como el menú de la regla.
  const openEditMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (!shownRegion) return;
    menus.openMenu(event, t("performanceView.edit.title"), [
      {
        label: `${t("performanceView.tempoPitch")}${editing ? " ✓" : ""}`,
        onSelect: () => toggleEditing(),
      },
      { label: t("performanceView.placement.section"), onSelect: () => startPlacement("section", song) },
      { label: t("performanceView.placement.cue"), onSelect: () => startPlacement("cue", song) },
      ...menus.rulerContextMenu(playheadOnGrid(), null),
    ]);
  };
  // Marcador o aviso: se dibuja la rejilla sobre la canción y se toca el
  // punto (libre con «Off»); también en el cabezal, como antes.
  const openMarkerMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (!shownRegion) return;
    const at = playheadOnGrid();
    menus.openMenu(event, t("performanceView.marker.title"), [
      { label: t("performanceView.placement.section"), onSelect: () => startPlacement("section", song) },
      { label: t("performanceView.placement.cue"), onSelect: () => startPlacement("cue", song) },
      { label: t("performanceView.marker.section"), onSelect: () => menus.openCreateSectionKindMenu(at) },
      { label: t("performanceView.marker.cue"), onSelect: () => menus.openCreateCueKindMenu(at) },
    ]);
  };
  const openSongMenu = (event: ReactMouseEvent<HTMLElement>, regionId: string) => {
    onSelectRegion(regionId);
    onSongContextMenu(event, regionId);
  };

  // El tono general va por el de la canción SELECCIONADA: si la que se ve es
  // otra, se selecciona primero y el cambio se aplica al llegar la selección.
  const pendingTransposeRef = useRef<{ regionId: string; semitones: number } | null>(null);
  useEffect(() => {
    const pending = pendingTransposeRef.current;
    if (pending && pending.regionId === selectedRegionId) {
      pendingTransposeRef.current = null;
      onSelectedRegionTransposeChange(pending.semitones);
    }
  }, [selectedRegionId, onSelectedRegionTransposeChange]);
  const tempoKeyActions = useMemo(
    () => ({
      onTempoChange: (region: SongRegionSummary, bpm: number) => onSelectedRegionTempoChange(region, bpm),
      onTransposeChange: (region: SongRegionSummary, semitones: number) => {
        if (region.id === selectedRegionId) {
          onSelectedRegionTransposeChange(semitones);
        } else {
          pendingTransposeRef.current = { regionId: region.id, semitones };
          onSelectRegion(region.id);
        }
      },
    }),
    [onSelectedRegionTempoChange, onSelectedRegionTransposeChange, onSelectRegion, selectedRegionId],
  );

  const songKey = regionEffectiveKey(shownRegion);
  const songBpm = shownRegion ? bpmByRegion[shownRegion.id] : undefined;
  const songDetails = [songKey, Number.isFinite(songBpm) ? `${formatBpm(songBpm as number)} BPM` : null]
    .filter(Boolean)
    .join(" • ");

  const overview = (
    <Zone name="overview">
      {shownRegion ? (
        <OverviewZoom
          startSeconds={shownRegion.startSeconds}
          endSeconds={shownRegion.endSeconds}
          positionSecondsRef={performance.positionSecondsRef}
          onSeek={performance.onSeek}
          tapToSeek={false}
          overlay={
            <SongMap
              part="actions"
              song={song}
              region={shownRegion}
              layout={layout}
              positionSecondsRef={performance.positionSecondsRef}
              pendingMarkerId={performance.pendingMarkerId}
              activeVamp={performance.activeVamp}
              onMarkerAction={performance.onMarkerAction}
              onCancelPendingJump={performance.onCancelPendingJump}
              onCueSong={onCueSong}
              onPlaySong={onPlaySong}
              onSectionContextMenu={onSectionContextMenu}
              singleTapJump
            />
          }
        >
          <ZoomWindowBridge target={zoomWindowRef} />
          <SongOverviewStrip
            region={shownRegion}
            clips={song.clips}
            sectionMarkers={song.sectionMarkers}
            waveformSummaries={waveformSummaries}
            positionSecondsRef={performance.positionSecondsRef}
            layout={layout}
            onSeek={performance.onSeek}
            clickToSeek={false}
            onContextMenuAt={openWaveMenu}
            snapSeconds={(seconds, pixelsPerSecond) => snapPerformanceSeconds(song, seconds, pixelsPerSecond)}
          />
          <SongMap
            part="blocks"
            song={song}
            region={shownRegion}
            layout={layout}
            positionSecondsRef={performance.positionSecondsRef}
            pendingMarkerId={performance.pendingMarkerId}
            activeVamp={performance.activeVamp}
            onMarkerAction={performance.onMarkerAction}
            onCancelPendingJump={performance.onCancelPendingJump}
            onCueSong={onCueSong}
            onPlaySong={onPlaySong}
            onSectionContextMenu={onSectionContextMenu}
            singleTapJump
          />
          <PlacementGridLayer song={song} region={shownRegion} menus={menus} />
        </OverviewZoom>
      ) : (
        <p className="lt-performance-empty">{t("performanceView.noSong")}</p>
      )}
    </Zone>
  );

  const mixer = (
    <Zone name="mixer">
      <div className="lt-performance-console">
        <div className="lt-setlist-console-tracks">
          <CompactMixer
            tracks={tracks}
            audioRoutingOptions={audioRoutingOptions}
            handlers={mixerHandlers}
            onTrackContextMenu={onTrackContextMenu}
            selectedTrackIds={selectedTrackIds}
            onTrackSelect={onTrackSelect}
            onTrackDragStart={onTrackDragStart}
            activeSongTrackIds={songTrackIds}
            filterActiveSong={filterActiveSong}
            collapsedFolders={collapsedFolders}
            onToggleFolder={onToggleFolder}
            midiStrip={midiStrip}
          />
        </div>
        {shownRegion ? (
          <SetlistMasterStrip
            region={shownRegion}
            onMasterGainChange={onMasterGainChange}
            onMasterGainCommit={onMasterGainCommit}
          />
        ) : null}
      </div>
    </Zone>
  );

  const setlist = (
    <>
      <PerformanceSetlist
        regions={regions}
        activeRegionId={activeRegionId}
        pendingRegionId={pendingRegionId}
        bpmByRegion={bpmByRegion}
        onSelectRegion={(regionId) => {
          onSelectRegion(regionId);
          if (short) setSheet(null);
        }}
        onCueSong={onCueSong}
        onPlaySong={onPlaySong}
        shownRegionId={shownRegionId}
        onSongMenu={openSongMenu}
        onEndActionMenu={openEndActionMenu}
        appSettings={appSettings}
      />
      <div className="lt-performance-setlist-actions">
        <button type="button" className="lt-performance-add-song" onClick={openAddSongMenu}>
          <span className="material-symbols-outlined" aria-hidden="true">add</span>
          {t("performanceView.setlist.addSong")}
        </button>
        {setlistFile ? (
          <button type="button" className="lt-performance-add-song" onClick={(event) => openSetlistFileMenu(event, menus, t, setlistFile)}>
            <span className="material-symbols-outlined" aria-hidden="true">ios_share</span>
            {t("performanceView.setlist.file")}
          </button>
        ) : null}
      </div>
    </>
  );
  const pads = (
    <SetlistPadsPanel appSettings={appSettings} audioRoutingOptions={audioRoutingOptions} auxHandlers={auxHandlers} />
  );

  const toolButton = (
    key: string,
    icon: string,
    label: string,
    active: boolean,
    onClick: () => void,
  ) => (
    <button
      key={key}
      type="button"
      className={`lt-performance-tool${active ? " is-active" : ""}`}
      aria-pressed={active}
      title={label}
      onClick={onClick}
    >
      <span className="material-symbols-outlined" aria-hidden="true">{icon}</span>
      <span className="lt-performance-tool-label">{label}</span>
    </button>
  );
  const zoom = <PerformanceZoom zoomWindowRef={zoomWindowRef} getFocusFraction={playheadFraction} compact={short} />;
  const tools = (
    <div className="lt-performance-tools" role="toolbar" aria-label={t("performanceView.tools")}>
      {zoom}
      {toolButton("edit", "timeline", t("performanceView.tempoPitch"), editing, toggleEditing)}
      <button
        type="button"
        className="lt-performance-tool"
        title={t("performanceView.marker.title")}
        disabled={!shownRegion}
        onClick={openMarkerMenu}
      >
        <span className="material-symbols-outlined" aria-hidden="true">add_location_alt</span>
        <span className="lt-performance-tool-label">{t("performanceView.marker.add")}</span>
      </button>
      <div className="lt-performance-grid">
        <span className="lt-performance-tool-caption">{t("performanceView.grid")}</span>
        <GridMenuButton />
      </div>
    </div>
  );
  // Teléfono: junto a la onda, ver los carriles (ojo) y el zoom; junto al
  // mixer, botones grandes para la rejilla, el setlist y los pads.
  const overviewSide = (
    <div className="lt-performance-overview-side" role="toolbar" aria-label={t("performanceView.tools")}>
      <button
        type="button"
        className={`lt-performance-icon-button${editing ? " is-active" : ""}`}
        aria-pressed={editing}
        aria-label={t("performanceView.tempoPitch")}
        title={t("performanceView.tempoPitch")}
        onClick={toggleEditing}
      >
        <span className="material-symbols-outlined" aria-hidden="true">visibility</span>
      </button>
      {zoom}
    </div>
  );
  const rail = (
    <aside className="lt-performance-rail" role="toolbar" aria-label={t("performanceView.tools")}>
      <div className="lt-performance-rail-button is-grid">
        <GridMenuButton />
        <span className="lt-performance-tool-label">{t("performanceView.grid")}</span>
      </div>
      {toolButton("setlist", "queue_music", t("performanceView.setlist.title"), sheet === "setlist", () => toggleSheet("setlist"))}
      {toolButton("pads", "piano", t("performanceView.pads"), sheet === "pads", () => toggleSheet("pads"))}
    </aside>
  );

  return (
    <main
      ref={rootRef}
      data-lt-view="performance"
      className={`lt-performance-view is-${layout}${editing ? " is-editing" : ""}`}
      aria-label={t("performanceView.title")}
    >
      {/* The section menu's «Position…» opens this, as in the Setlist view. */}
      <MarkerPositionEditor song={song} workspaceEndSeconds={workspaceEndSeconds} onCommit={onCommitMarkerPosition} />
      <div className="lt-performance-main">
        <header className="lt-performance-song-head">
          <span className="lt-performance-song-title">{shownRegion?.name ?? t("performanceView.noSong")}</span>
          {songDetails ? <span className="lt-performance-song-meta">{songDetails}</span> : null}
          {short ? null : tools}
        </header>
        <PlacementBar
          song={song}
          zoom={short ? zoom : null}
          runAction={runAction}
          onSnapshotApplied={onSnapshotApplied}
        />
        {short ? (
          <div className="lt-performance-overview-row">
            {overview}
            {overviewSide}
          </div>
        ) : (
          overview
        )}
        <div className="lt-performance-stage">
          <div className="lt-performance-lanes-slot" aria-hidden={!editing}>
            {editing && shownRegion ? (
              <PerformanceLanes
                song={song}
                region={shownRegion}
                tempoLaneActions={tempoLaneActions}
                pitchLaneActions={pitchLaneActions}
                positionSecondsRef={performance.positionSecondsRef}
                onSeek={performance.onSeek}
                zoomWindowRef={zoomWindowRef}
              />
            ) : null}
          </div>
          {short ? (
            <div className="lt-performance-mixer-row">
              {mixer}
              {rail}
            </div>
          ) : (
            mixer
          )}
        </div>
      </div>
      {short ? null : (
        <aside className="lt-performance-side">
          <section className="lt-performance-panel is-setlist">
            <h2 className="lt-performance-panel-title">{t("performanceView.setlist.title")}</h2>
            {setlist}
          </section>
          <section className="lt-performance-panel is-pads">{pads}</section>
        </aside>
      )}
      <PerformanceTransportBar
        regions={regions}
        region={shownRegion}
        bpm={songBpm}
        songKey={songKey}
        performance={performance}
        menus={menus}
        editing={editing}
        onEditMenu={openEditMenu}
        tempoKeyActions={tempoKeyActions}
        onCueSong={onCueSong}
        runAction={runAction}
        onSnapshotApplied={onSnapshotApplied}
        compact={short}
      />
      {short && sheet ? (
        <div className="lt-performance-sheet" role="dialog" aria-label={sheet === "setlist" ? t("performanceView.setlist.title") : t("performanceView.pads")}>
          <header className="lt-performance-sheet-head">
            <span>{sheet === "setlist" ? t("performanceView.setlist.title") : t("performanceView.pads")}</span>
            <button
              type="button"
              className="lt-performance-icon-button"
              aria-label={t("performanceView.close")}
              onClick={() => setSheet(null)}
            >
              <span className="material-symbols-outlined" aria-hidden="true">close</span>
            </button>
          </header>
          <div className="lt-performance-sheet-body">{sheet === "setlist" ? setlist : pads}</div>
        </div>
      ) : null}
    </main>
  );
}

export const PerformanceView = memo(PerformanceViewComponent);
