import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import {
  formatTransposeSemitones,
  transposeKey,
  type AppSettings,
  type MarkerKind,
  type SectionMarkerSummary,
  type SongRegionSummary,
} from "@libretracks/shared/models";

import {
  CloseIcon,
  EyeIcon,
  FadeIcon,
  GearIcon,
  LoopIcon,
  NextIcon,
  PadsIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PrevIcon,
  SetlistIcon,
  SparkleIcon,
  StopIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "./performanceIcons";
import {
  formatClock,
  songOverviewColumns,
  songSections,
  type PerformanceSection,
  type SongOverview,
} from "./performanceModel";
import { performanceStrings } from "./performanceStrings";
import {
  ADAPTIVE_GRID_WIDTHS,
  FIXED_GRID_VALUES,
  readStoredGridSetting,
  storeGridSetting,
  type GridSetting,
} from "@libretracks/shared/gridMode";
import {
  drawPlacementGrid,
  placementGridLines,
  snapToPlacementGrid,
  type SongGridLines,
} from "@libretracks/shared/placementGrid";

/**
 * The remote's Performance screen: the computer's Performance on a phone, as
 * the sample the user drew it from. Transport along the top (song back,
 * play, stop, song forward; vamp, fade, the song's time, BPM and key, the
 * pencil and the settings), the song's overview with its sections (a tap
 * picks the next one), and the mixer with the song's master and a strip per
 * track, beside Guide / Setlist / Pads. Fixed, not a grid of widgets.
 */

type JumpMode = AppSettings["globalJumpMode"];
type SongJumpTrigger = AppSettings["songJumpTrigger"];
type SongTransitionMode = AppSettings["songTransitionMode"];
type VampMode = AppSettings["vampMode"];

export type PerformanceJumpSettings = {
  mode: JumpMode;
  songTrigger: SongJumpTrigger;
  songTransition: SongTransitionMode;
  vampMode: VampMode;
  setMode: (mode: JumpMode) => void;
  setSongTrigger: (trigger: SongJumpTrigger) => void;
  setSongTransition: (transition: SongTransitionMode) => void;
  setVampMode: (mode: VampMode) => void;
};

export type PerformanceActions = {
  play: () => void;
  pause: () => void;
  stop: () => void;
  fade: () => void;
  toggleVamp: () => void;
  goToSong: (region: SongRegionSummary) => void;
  /** A tap on a section: jump to it (playing) or go there (stopped); on the
   * pending one, cancel the jump. */
  tapSection: (section: PerformanceSection) => void;
  setTempo: (region: SongRegionSummary, bpm: number) => void;
  transpose: (region: SongRegionSummary, semitones: number) => void;
  /** The pencil's inserts, at the grid point the user tapped. */
  createSection: (kind: MarkerKind, name: string, seconds: number) => void;
  tempoAt: (bpm: number, seconds: number) => void;
  signatureAt: (signature: string, seconds: number) => void;
};

export type CueKind = "click" | "guide";
export type SongGrid = SongGridLines;
/** What the pencil edits: sections, cues, time signature or tempo. */
type EditKind = "section" | "cue" | "signature" | "tempo";
/** Something added in the edit mode, sent to the computer on «Guardar». */
type Draft = { id: number; seconds: number; label: string; apply: () => void };
/** The edit mode's grid: the computer's «Grid» menu (adaptive widths, fixed
 * values, triplets, Off), kept on this phone. */
function gridSettingLabel(setting: GridSetting): string {
  const S = performanceStrings();
  const base =
    setting.mode === "off"
      ? S.gridOff
      : setting.mode === "adaptive"
        ? S.gridWidths[setting.width]
        : setting.value in S.gridBars
          ? S.gridBars[setting.value as keyof typeof S.gridBars]
          : setting.value;
  return setting.triplet ? `${base} · T` : base;
}

export type PerformanceView = "performance" | "setlist";

export type PerformanceScreenProps = {
  regions: readonly SongRegionSummary[];
  /** The song on screen: the one playing, or the one picked. */
  region: SongRegionSummary | null;
  sectionMarkers: readonly SectionMarkerSummary[];
  overview: SongOverview | null;
  playing: boolean;
  /** The live playhead (seconds), read every frame. */
  readPosition: () => number;
  bpm: number | null;
  songKey: string | null;
  pendingMarkerId: string | null;
  vampActive: boolean;
  jump: PerformanceJumpSettings;
  tabs: ReadonlyArray<{ id: string; name: string }>;
  activeTabId: string;
  onSelectTab: (tabId: string) => void;
  actions: PerformanceActions;
  /** The computer's mixer (master at one end), from the host. */
  renderMixer: (options: { masterSide: "start" | "end"; onCueSettings: (kind: CueKind) => void }) => ReactNode;
  /** «Only this song's tracks», shown in the Setlist view's tab row. */
  mixerFilter: ReactNode;
  /** A song's BPM and key for its card in the Setlist view. */
  songMeta: (region: SongRegionSummary) => { bpm: number | null; key: string | null };
  /** Bars between two times, for the Setlist view's section headers. */
  barsBetween?: (startSeconds: number, endSeconds: number) => number | null;
  /** The song's grid between two times: bar and beat lines (seconds). */
  gridBetween: (startSeconds: number, endSeconds: number) => SongGrid;
  /** «Compás 12 · 3» for a time. */
  describePosition: (seconds: number) => string;
  clickSplit: { enabled: boolean; available: boolean; set: (enabled: boolean) => void };
  /** The rail's sheets and the click/guide strips' gear, from the host. */
  sheets: { guide: ReactNode; setlist: ReactNode; pads: ReactNode; cueSource: (kind: CueKind) => ReactNode };
  /** Replaces the right half of the transport while editing. */
  editBar?: ReactNode;
};

type SheetKey = "bpm" | "key" | "edit" | "settings" | "guide" | "setlist" | "pads" | "click" | "grid";

const ZOOMS = [1, 2, 4, 8];
/** The edit mode zooms deeper: the grid subdivides down to eighths of a beat. */
const EDIT_ZOOMS = [1, 2, 4, 8, 16, 32];
const VIEW_STORAGE_KEY = "libretracks.remote.performanceView";

function readStoredView(): PerformanceView {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === "setlist" ? "setlist" : "performance";
  } catch {
    return "performance";
  }
}

function storeView(view: PerformanceView) {
  try {
    window.localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // Storage blocked: the choice lasts this visit only.
  }
}

export function PerformanceScreen(props: PerformanceScreenProps) {
  const S = performanceStrings();
  const { region, regions, actions } = props;
  const [sheet, setSheet] = useState<SheetKey | null>(null);
  const [showNames, setShowNames] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [view, setViewState] = useState<PerformanceView>(readStoredView);
  const [setlistTab, setSetlistTab] = useState<"tracks" | "pads">("tracks");
  const [editKind, setEditKind] = useState<EditKind | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [placeAt, setPlaceAt] = useState<number | null>(null);
  const [grid, setGridState] = useState<GridSetting>(readStoredGridSetting);
  // With Off the lines of the last grid with snap stay on screen.
  const [drawnGrid, setDrawnGrid] = useState<GridSetting>(grid);
  const setGrid = (next: GridSetting) => {
    setGridState(next);
    if (next.mode !== "off") setDrawnGrid(next);
    storeGridSetting(next);
  };
  const startEditing = (kind: EditKind) => {
    setSheet(null);
    setDrafts([]);
    setPlaceAt(null);
    setEditKind(kind);
    // The grid needs room: zoom in a page around the playhead.
    setZoom((value) => (value < 4 ? 4 : value));
  };
  const stopEditing = () => {
    setEditKind(null);
    setDrafts([]);
    setPlaceAt(null);
    setZoom((value) => (ZOOMS.includes(value) ? value : ZOOMS[ZOOMS.length - 1]));
  };
  const saveEditing = () => {
    for (const draft of [...drafts].sort((a, b) => a.seconds - b.seconds)) draft.apply();
    stopEditing();
  };
  const addDraft = (label: string, apply: (seconds: number) => void) => {
    if (placeAt === null) return;
    const at = placeAt;
    setDrafts((list) => [...list, { id: Date.now() + Math.random(), seconds: at, label, apply: () => apply(at) }]);
    setPlaceAt(null);
  };
  const index = region ? regions.findIndex((candidate) => candidate.id === region.id) : -1;
  const close = () => setSheet(null);
  const setView = (next: PerformanceView) => {
    setViewState(next);
    storeView(next);
  };
  const onCueSettings = (_kind: CueKind) => setSheet("click");

  const overviewBand = region ? (
    <SongOverviewBand
      region={region}
      markers={props.sectionMarkers}
      overview={props.overview}
      readPosition={props.readPosition}
      pendingMarkerId={props.pendingMarkerId}
      showNames={view === "setlist" || showNames}
      zoom={zoom}
      variant={view}
      barsBetween={props.barsBetween}
      editing={editKind !== null}
      gridBetween={props.gridBetween}
      gridSetting={grid}
      drawnGrid={drawnGrid}
      drafts={drafts}
      placeAt={placeAt}
      onPlaceAt={setPlaceAt}
      onTapSection={actions.tapSection}
    />
  ) : (
    <div className="perf-overview is-empty">{S.noSong}</div>
  );

  const overviewSide = (
    <div className="perf-overview-side">
      <button
        type="button"
        className={`perf-icon-button${showNames ? " is-active" : ""}`}
        aria-pressed={showNames}
        aria-label={S.showNames}
        title={S.showNames}
        onClick={() => setShowNames((value) => !value)}
      >
        <EyeIcon />
      </button>
      <button
        type="button"
        className="perf-icon-button"
        aria-label={zoom >= ZOOMS[ZOOMS.length - 1] ? S.zoomOut : S.zoomIn}
        title={zoom >= ZOOMS[ZOOMS.length - 1] ? S.zoomOut : S.zoomIn}
        onClick={() => setZoom((value) => ZOOMS[(ZOOMS.indexOf(value) + 1) % ZOOMS.length])}
      >
        {zoom >= ZOOMS[ZOOMS.length - 1] ? <ZoomOutIcon /> : <ZoomInIcon />}
      </button>
    </div>
  );
  const editTitle =
    editKind === "section"
      ? S.editModeSections
      : editKind === "cue"
        ? S.editModeCues
        : editKind === "signature"
          ? S.editModeSignature
          : S.editModeTempo;
  const editZoomIndex = EDIT_ZOOMS.indexOf(zoom);
  const editBar = editKind ? (
    <div className="perf-transport-side is-editing" role="toolbar" aria-label={editTitle}>
      <span className="perf-edit-title">
        <strong>{editTitle}</strong>
        <small>{drafts.length > 0 ? `${drafts.length} ${S.pendingCount}` : S.editModeHint}</small>
      </span>
      <button
        type="button"
        className="perf-edit-button"
        aria-label={S.zoomOut}
        disabled={editZoomIndex <= 0}
        onClick={() => setZoom(EDIT_ZOOMS[Math.max(0, editZoomIndex - 1)])}
      >
        <ZoomOutIcon />
      </button>
      <span className="perf-edit-zoom">{zoom}x</span>
      <button
        type="button"
        className="perf-edit-button"
        aria-label={S.zoomIn}
        disabled={editZoomIndex >= EDIT_ZOOMS.length - 1}
        onClick={() => setZoom(EDIT_ZOOMS[Math.min(EDIT_ZOOMS.length - 1, editZoomIndex + 1)])}
      >
        <ZoomInIcon />
      </button>
      <button
        type="button"
        className={`perf-edit-button is-text${grid.mode === "off" ? " is-off" : ""}`}
        onClick={() => setSheet("grid")}
      >
        {S.gridLabel}: {gridSettingLabel(grid)}
      </button>
      <button type="button" className="perf-edit-button is-text" onClick={stopEditing}>
        {S.cancel}
      </button>
      <button type="button" className="perf-edit-button is-text" disabled={drafts.length === 0} onClick={() => setDrafts([])}>
        {S.clear}
      </button>
      <button type="button" className="perf-edit-button is-save" onClick={saveEditing}>
        {S.save}
      </button>
    </div>
  ) : null;

  return (
    <section className={`perf-screen is-${view}${editKind ? " is-placing" : ""}`} aria-label={S.label}>
      <TransportBar {...props} index={index} onOpen={setSheet} editBar={editBar} />
      {view === "setlist" ? (
        <>
          <SongCards regions={regions} current={region} meta={props.songMeta} onPick={actions.goToSong} />
          <div className="perf-overview-row is-setlist">
            {overviewBand}
            {overviewSide}
          </div>
          <div className="perf-setlist-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={setlistTab === "tracks"}
              className={`perf-setlist-tab${setlistTab === "tracks" ? " is-active" : ""}`}
              onClick={() => setSetlistTab("tracks")}
            >
              {S.tracks}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={setlistTab === "pads"}
              className={`perf-setlist-tab${setlistTab === "pads" ? " is-active" : ""}`}
              onClick={() => setSetlistTab("pads")}
            >
              {S.pads}
            </button>
            <span className="perf-setlist-tabs-spacer" />
            {setlistTab === "tracks" ? props.mixerFilter : null}
            <button type="button" className="perf-setlist-tab is-view" onClick={() => setView("performance")}>
              {S.viewPerformance}
            </button>
          </div>
          <div className="perf-setlist-body">
            {setlistTab === "tracks"
              ? props.renderMixer({ masterSide: "end", onCueSettings })
              : <div className="perf-setlist-pads">{props.sheets.pads}</div>}
          </div>
        </>
      ) : (
        <>
          <div className="perf-overview-row">
            {overviewBand}
            {overviewSide}
          </div>
          <div className="perf-mixer-row">
            <div className="perf-mixer">{props.renderMixer({ masterSide: "start", onCueSettings })}</div>
            <aside className="perf-rail">
              <button type="button" className="perf-rail-button" onClick={() => setSheet("guide")}>
                <SparkleIcon />
                <span>{S.guide}</span>
              </button>
              <button type="button" className="perf-rail-button" onClick={() => setSheet("setlist")}>
                <SetlistIcon />
                <span>{S.setlist}</span>
              </button>
              <button type="button" className="perf-rail-button" onClick={() => setSheet("pads")}>
                <PadsIcon />
                <span>{S.pads}</span>
              </button>
            </aside>
          </div>
        </>
      )}

      {sheet === "bpm" && region ? (
        <Sheet title={S.bpmTitle} onClose={close}>
          <BpmEditor bpm={props.bpm} onApply={(bpm) => { actions.setTempo(region, bpm); close(); }} />
        </Sheet>
      ) : null}
      {sheet === "key" && region ? (
        <Sheet title={S.keyTitle} onClose={close}>
          <KeyEditor region={region} onTranspose={(semitones) => actions.transpose(region, semitones)} />
        </Sheet>
      ) : null}
      {sheet === "edit" ? (
        <Sheet title={S.editTitle} onClose={close}>
          <EditMenu onEdit={startEditing} />
        </Sheet>
      ) : null}
      {editKind && placeAt !== null ? (
        <Sheet title={`${S.addAt} ${props.describePosition(placeAt)}`} onClose={() => setPlaceAt(null)}>
          <PlacePicker kind={editKind} actions={actions} bpm={props.bpm} onPick={addDraft} />
        </Sheet>
      ) : null}
      {sheet === "grid" ? (
        <Sheet title={S.gridLabel} onClose={close}>
          <GridMenu setting={grid} onChoose={(next) => { setGrid(next); close(); }} onTriplet={() => setGrid({ ...grid, triplet: !grid.triplet })} />
        </Sheet>
      ) : null}
      {sheet === "settings" ? (
        <Sheet title={S.settings} onClose={close}>
          <SettingsMenu
            jump={props.jump}
            view={view}
            onView={(next) => { setView(next); close(); }}
            clickSplit={props.clickSplit}
            tabs={props.tabs}
            activeTabId={props.activeTabId}
            onSelectTab={(id) => { close(); props.onSelectTab(id); }}
          />
        </Sheet>
      ) : null}
      {sheet === "guide" ? <Sheet title={S.guide} onClose={close} wide>{props.sheets.guide}</Sheet> : null}
      {sheet === "setlist" ? <Sheet title={S.setlist} onClose={close} wide>{props.sheets.setlist}</Sheet> : null}
      {sheet === "pads" ? <Sheet title={S.pads} onClose={close} wide>{props.sheets.pads}</Sheet> : null}
      {sheet === "click" ? <Sheet title={S.cueSettings} onClose={close}>{props.sheets.cueSource("click")}</Sheet> : null}
    </section>
  );
}

/** The Setlist view's songs as cards, as on the computer: number, name,
 * key, BPM and length; the one on screen underlined. A tap goes to it. */
function SongCards({
  regions,
  current,
  meta,
  onPick,
}: {
  regions: readonly SongRegionSummary[];
  current: SongRegionSummary | null;
  meta: PerformanceScreenProps["songMeta"];
  onPick: (region: SongRegionSummary) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(".perf-song-card.is-current");
    node?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current?.id]);
  return (
    <div className="perf-song-cards" ref={listRef}>
      {regions.map((region, index) => {
        const { bpm, key } = meta(region);
        const isCurrent = region.id === current?.id;
        return (
          <button
            key={region.id}
            type="button"
            className={`perf-song-card${isCurrent ? " is-current" : ""}`}
            aria-current={isCurrent ? "true" : undefined}
            onClick={() => onPick(region)}
          >
            <span className="perf-song-card-index">{index + 1}</span>
            <strong className="perf-song-card-name">{region.name}</strong>
            <span className="perf-song-card-meta">
              {key ? <b>{key}</b> : null}
              {bpm !== null && Number.isFinite(bpm) ? <span>{formatBpmValue(bpm)} BPM</span> : null}
              <span>{formatClock(region.endSeconds - region.startSeconds)}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function TransportBar({
  region,
  regions,
  index,
  playing,
  readPosition,
  bpm,
  songKey,
  vampActive,
  actions,
  onOpen,
  editBar,
}: PerformanceScreenProps & { index: number; onOpen: (sheet: SheetKey) => void }) {
  const S = performanceStrings();
  const timeRef = useRef<HTMLSpanElement | null>(null);

  // The song's own clock (from its start), outside React.
  useEffect(() => {
    let frame = 0;
    let last = "";
    const tick = () => {
      const node = timeRef.current;
      if (node) {
        const text = region
          ? formatClock(Math.min(region.endSeconds, Math.max(region.startSeconds, readPosition())) - region.startSeconds)
          : "00:00";
        if (text !== last) {
          node.textContent = text;
          last = text;
        }
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [region, readPosition]);

  const total = formatClock(region ? region.endSeconds - region.startSeconds : 0);
  return (
    <header className="perf-transport" role="toolbar" aria-label={S.label}>
      <div className="perf-transport-main">
        <button
          type="button"
          className="perf-tbutton is-wide is-dark"
          aria-label={S.previous}
          disabled={index <= 0}
          onClick={() => regions[index - 1] && actions.goToSong(regions[index - 1])}
        >
          <PrevIcon />
        </button>
        <button
          type="button"
          className="perf-tbutton is-wide is-play"
          aria-label={playing ? S.pause : S.play}
          onClick={playing ? actions.pause : actions.play}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <button type="button" className="perf-tbutton is-wide" aria-label={S.stop} onClick={actions.stop}>
          <StopIcon />
        </button>
        <button
          type="button"
          className="perf-tbutton is-wide is-dark"
          aria-label={S.next}
          disabled={index < 0 || index >= regions.length - 1}
          onClick={() => regions[index + 1] && actions.goToSong(regions[index + 1])}
        >
          <NextIcon />
        </button>
      </div>
      {editBar ?? (
      <div className="perf-transport-side">
        <button
          type="button"
          className={`perf-tbutton is-square${vampActive ? " is-active" : ""}`}
          aria-label={S.vamp}
          aria-pressed={vampActive}
          onClick={actions.toggleVamp}
        >
          <LoopIcon />
        </button>
        <button type="button" className="perf-tbutton is-square" aria-label={S.fade} disabled={!playing} onClick={actions.fade}>
          <FadeIcon />
        </button>
        <span className="perf-tbutton is-readout is-time" aria-label={S.time}>
          <span className="perf-time-now" ref={timeRef}>00:00</span>
          <span className="perf-time-total"> / {total}</span>
        </span>
        <button
          type="button"
          className="perf-tbutton is-readout"
          aria-label={S.bpm}
          disabled={!region}
          onClick={() => onOpen("bpm")}
        >
          {bpm !== null && Number.isFinite(bpm) ? formatBpmValue(bpm) : "--"}
        </button>
        <button
          type="button"
          className="perf-tbutton is-readout is-key"
          aria-label={S.key}
          disabled={!region}
          onClick={() => onOpen("key")}
        >
          {songKey ?? "--"}
        </button>
        <button type="button" className="perf-tbutton is-square" aria-label={S.edit} disabled={!region} onClick={() => onOpen("edit")}>
          <PencilIcon />
        </button>
        <button type="button" className="perf-tbutton is-square" aria-label={S.settings} onClick={() => onOpen("settings")}>
          <GearIcon />
        </button>
      </div>
      )}
    </header>
  );
}

function formatBpmValue(bpm: number): string {
  return Math.abs(bpm - Math.round(bpm)) < 0.005 ? String(Math.round(bpm)) : bpm.toFixed(1);
}

/** The song's overview: its sections as coloured blocks with the waveform
 * the computer sends, a label per section and the red playhead. Zoomed in,
 * it shows a page of the song and turns the page as the song plays. */
function SongOverviewBand({
  region,
  markers,
  overview,
  readPosition,
  pendingMarkerId,
  showNames,
  zoom,
  variant = "performance",
  barsBetween,
  editing = false,
  gridBetween,
  gridSetting,
  drawnGrid,
  drafts = [],
  placeAt = null,
  onPlaceAt,
  onTapSection,
}: {
  region: SongRegionSummary;
  markers: readonly SectionMarkerSummary[];
  overview: SongOverview | null;
  readPosition: () => number;
  pendingMarkerId: string | null;
  showNames: boolean;
  zoom: number;
  /** «setlist»: the computer's Setlist strip, a coloured header per section
   * (name and bars) over the waveform. */
  variant?: PerformanceView;
  barsBetween?: (startSeconds: number, endSeconds: number) => number | null;
  /** The edit mode: the grid is drawn, a tap picks a grid point (a drag
   * slides the zoomed song) and the page follows the playhead. */
  editing?: boolean;
  gridBetween?: (startSeconds: number, endSeconds: number) => SongGrid;
  /** The «Grid» menu's choice. Off: the lines (of `drawnGrid`) stay,
   * fainter, and the point lands exactly where tapped. */
  gridSetting?: GridSetting;
  drawnGrid?: GridSetting;
  drafts?: readonly Draft[];
  placeAt?: number | null;
  onPlaceAt?: (seconds: number) => void;
  onTapSection: (section: PerformanceSection) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const elapsedRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const sections = useMemo(() => songSections(region, markers), [region, markers]);
  const duration = Math.max(0.001, region.endSeconds - region.startSeconds);
  const span = duration / zoom;
  const [pageStart, setPageStart] = useState(region.startSeconds);
  const clampPage = (start: number) => Math.min(region.endSeconds - span, Math.max(region.startSeconds, start));
  const viewStart = zoom === 1 ? region.startSeconds : clampPage(pageStart);
  const viewEnd = viewStart + span;
  const pageStartRef = useRef(viewStart);
  pageStartRef.current = viewStart;
  // A drag by hand stops the page following the playhead for a moment.
  const holdFollowUntilRef = useRef(0);
  const dragRef = useRef<{ x: number; start: number; moved: boolean } | null>(null);
  const placement = useMemo(() => {
    if (!editing || !gridBetween || width <= 0) return null;
    const margin = span * 0.1;
    return placementGridLines(gridBetween(viewStart - margin, viewEnd + margin), width / span, gridSetting, {
      drawnSetting: drawnGrid,
    });
  }, [editing, gridBetween, width, span, viewStart, viewEnd, gridSetting, drawnGrid]);
  const gridOff = gridSetting?.mode === "off";

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setWidth(host.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // The whole song's columns once per size; a zoomed page is a slice of them.
  const columns = useMemo(
    () => songOverviewColumns(overview, region, Math.max(1, Math.round(width * zoom))),
    [overview, region, width, zoom],
  );

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host || width <= 0) return;
    const height = host.clientHeight;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    const toX = (seconds: number) => ((seconds - viewStart) / span) * width;
    const firstColumn = Math.round(((viewStart - region.startSeconds) / duration) * columns.length);
    const header = variant === "setlist" ? Math.min(30, height * 0.3) : 0;
    const middle = header + (height - header) * 0.54;
    const reach = (height - header) * 0.42;
    for (const section of sections) {
      const x0 = Math.max(0, toX(section.startSeconds));
      const x1 = Math.min(width, toX(section.endSeconds));
      if (x1 <= x0) continue;
      context.fillStyle = withAlpha(section.color, 0.2);
      context.fillRect(x0, header, x1 - x0, height - header);
      context.fillStyle =
        editing ? "rgba(238, 244, 242, 0.9)" : variant === "setlist" ? "rgba(186, 202, 197, 0.78)" : withAlpha(section.color, 0.92);
      for (let x = Math.floor(x0); x < x1; x += 1) {
        const level = columns[firstColumn + x] ?? 0;
        const half = Math.max(0.5, level * reach);
        context.fillRect(x, middle - half, 1, half * 2);
      }
      // A dark seam between sections.
      if (x0 > 0) {
        context.fillStyle = withAlpha(section.color, 0.95);
        context.fillRect(Math.round(x0), 0, 2, height);
      }
    }
    if (placement) drawPlacementGrid(context, placement.lines, toX, header, height, width, gridOff);
  }, [sections, columns, width, viewStart, span, duration, region.startSeconds, variant, placement, gridOff, editing]);

  // The red playhead, outside React. Zoomed, the page turns with it; while
  // editing it slides along with the song (the playhead near the left edge).
  useEffect(() => {
    let frame = 0;
    let last = readPosition();
    const tick = () => {
      const position = readPosition();
      const moving = Math.abs(position - last) > 1e-4;
      last = position;
      const inside = position >= region.startSeconds && position <= region.endSeconds;
      if (zoom > 1 && inside) {
        const start = pageStartRef.current;
        if (editing) {
          if (moving && performance.now() > holdFollowUntilRef.current) {
            const target = clampPage(position - span * 0.15);
            if (Math.abs(target - start) > span * 0.004) {
              pageStartRef.current = target;
              setPageStart(target);
            }
          }
        } else if (position < start || position > start + span) {
          const next = clampPage(position - span * 0.1);
          pageStartRef.current = next;
          setPageStart(next);
        }
      }
      const fraction = (Math.min(region.endSeconds, Math.max(region.startSeconds, position)) - pageStartRef.current) / span;
      const node = playheadRef.current;
      if (node) {
        node.style.left = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
        node.style.visibility = fraction < -0.001 || fraction > 1.001 ? "hidden" : "visible";
      }
      const elapsed = elapsedRef.current;
      if (elapsed) elapsed.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
    // clampPage only depends on the region and the span, listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readPosition, region.startSeconds, region.endSeconds, zoom, span, editing]);

  useEffect(() => {
    if (zoom === 1) setPageStart(region.startSeconds);
  }, [zoom, region.startSeconds]);

  // Editing starts (or zooms) on the page around the playhead.
  useEffect(() => {
    if (!editing || zoom <= 1) return;
    const position = Math.min(region.endSeconds, Math.max(region.startSeconds, readPosition()));
    setPageStart(clampPage(position - span * 0.3));
    // Only when editing begins or the zoom changes while editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, zoom]);

  const secondsAt = (clientX: number, layer: HTMLElement) => {
    const box = layer.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - box.left) / Math.max(1, box.width)));
    return viewStart + fraction * span;
  };
  const pick = (clientX: number, layer: HTMLElement) => {
    if (!onPlaceAt) return;
    const raw = secondsAt(clientX, layer);
    const lines = (placement?.snap ?? []).filter(
      (t) => t >= region.startSeconds - 1e-6 && t <= region.endSeconds + 1e-6,
    );
    const snapped = gridOff ? raw : snapToPlacementGrid(raw, lines);
    onPlaceAt(Math.min(region.endSeconds, Math.max(region.startSeconds, snapped)));
  };
  const xOf = (seconds: number) => `${((seconds - viewStart) / span) * 100}%`;
  const inView = (seconds: number) => seconds >= viewStart - 1e-6 && seconds <= viewEnd + 1e-6;

  return (
    <div className={`perf-overview is-${variant}${editing ? " is-editing" : ""}`} ref={hostRef}>
      <canvas ref={canvasRef} className="perf-overview-canvas" aria-hidden="true" />
      <div className="perf-elapsed" ref={elapsedRef} aria-hidden="true" />
      {sections
        .filter((section) => section.endSeconds > viewStart && section.startSeconds < viewEnd)
        .map((section) => {
          const left = Math.max(0, (section.startSeconds - viewStart) / span);
          const right = Math.min(1, (section.endSeconds - viewStart) / span);
          const style: CSSProperties = { left: `${left * 100}%`, width: `${(right - left) * 100}%` };
          const pending = section.id === pendingMarkerId;
          const sectionStyle = { ...style, "--section-color": section.color } as CSSProperties;
          const bars = variant === "setlist" && barsBetween ? barsBetween(section.startSeconds, section.endSeconds) : null;
          return (
            <button
              key={section.id}
              type="button"
              className={`perf-section${pending ? " is-pending" : ""}`}
              style={sectionStyle}
              aria-label={section.name || section.label || "·"}
              onClick={() => onTapSection(section)}
            >
              {variant === "setlist" ? (
                <span className="perf-section-head">
                  <b>{section.name || section.label}</b>
                  {bars ? <small>{bars} {performanceStrings().barsShort}</small> : null}
                </span>
              ) : section.label ? (
                <span className="perf-section-chip">{showNames && section.name ? section.name : section.label}</span>
              ) : null}
            </button>
          );
        })}
      {editing ? (
        <div
          className="perf-place-layer"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            dragRef.current = { x: event.clientX, start: viewStart, moved: false };
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const dx = event.clientX - drag.x;
            if (Math.abs(dx) > 8) drag.moved = true;
            if (drag.moved && zoom > 1) {
              holdFollowUntilRef.current = performance.now() + 2500;
              const next = clampPage(drag.start - (dx / Math.max(1, width)) * span);
              pageStartRef.current = next;
              setPageStart(next);
            }
          }}
          onPointerUp={(event) => {
            const drag = dragRef.current;
            dragRef.current = null;
            if (drag && !drag.moved) pick(event.clientX, event.currentTarget);
          }}
          onPointerCancel={() => {
            dragRef.current = null;
          }}
        >
          {drafts.filter((draft) => inView(draft.seconds)).map((draft) => (
            <div key={draft.id} className="perf-draft-pin" style={{ left: xOf(draft.seconds) }}>
              <span>{draft.label}</span>
            </div>
          ))}
          {placeAt !== null && inView(placeAt) ? <div className="perf-place-pin" style={{ left: xOf(placeAt) }} /> : null}
          {zoom > 1 ? (
            <>
              <button
                type="button"
                className="perf-page-button is-prev"
                aria-label={performanceStrings().pagePrev}
                disabled={viewStart <= region.startSeconds + 1e-6}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                onClick={() => {
                  holdFollowUntilRef.current = performance.now() + 2500;
                  setPageStart(clampPage(viewStart - span * 0.8));
                }}
              >
                ‹
              </button>
              <button
                type="button"
                className="perf-page-button is-next"
                aria-label={performanceStrings().pageNext}
                disabled={viewEnd >= region.endSeconds - 1e-6}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                onClick={() => {
                  holdFollowUntilRef.current = performance.now() + 2500;
                  setPageStart(clampPage(viewStart + span * 0.8));
                }}
              >
                ›
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      <div className="perf-playhead" ref={playheadRef} aria-hidden="true">
        <span className="perf-playhead-handle" />
      </div>
    </div>
  );
}

function withAlpha(color: string, alpha: number): string {
  const hex = color.trim().replace("#", "");
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    const value = Number.parseInt(hex, 16);
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
  }
  return color;
}

function Sheet({ title, onClose, wide = false, children }: { title: string; onClose: () => void; wide?: boolean; children: ReactNode }) {
  const S = performanceStrings();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="perf-sheet-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={`perf-sheet${wide ? " is-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="perf-sheet-head">
          <strong>{title}</strong>
          <button type="button" className="perf-icon-button" aria-label={S.close} onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <div className="perf-sheet-body">{children}</div>
      </div>
    </div>
  );
}

function BpmEditor({ bpm, onApply }: { bpm: number | null; onApply: (bpm: number) => void }) {
  const S = performanceStrings();
  const [draft, setDraft] = useState(() => (bpm !== null && Number.isFinite(bpm) ? formatBpmValue(bpm) : "120"));
  const value = Number(draft.replace(",", "."));
  const valid = Number.isFinite(value) && value >= 20 && value <= 400;
  const step = (delta: number) => setDraft(formatBpmValue(Math.max(20, Math.min(400, (valid ? value : 120) + delta))));
  const taps = useRef<number[]>([]);
  const [tapCount, setTapCount] = useState(0);
  const tap = () => {
    const now = performance.now();
    const previous = taps.current;
    // A pause of two seconds starts a new count.
    const kept = previous.length && now - previous[previous.length - 1] > 2000 ? [] : previous;
    const next = [...kept, now].slice(-8);
    taps.current = next;
    setTapCount(next.length);
    const bpmFromTaps = tapTempoBpm(next);
    if (bpmFromTaps !== null) setDraft(formatBpmValue(bpmFromTaps));
  };
  return (
    <div className="perf-bpm-editor">
      <div className="perf-stepper">
        <button type="button" className="perf-tbutton is-square" onClick={() => step(-1)}>−</button>
        <input
          className="perf-bpm-input"
          inputMode="decimal"
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          aria-label={S.bpmTitle}
        />
        <button type="button" className="perf-tbutton is-square" onClick={() => step(1)}>+</button>
      </div>
      <button
        type="button"
        className={`perf-tap${tapCount > 0 ? " is-counting" : ""}`}
        onPointerDown={(event) => { event.preventDefault(); tap(); }}
        onKeyDown={(event) => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); tap(); } }}
      >
        <strong>{S.tap}</strong>
        <small>{tapCount > 1 ? `${tapCount}×` : S.tapHint}</small>
      </button>
      <p className="perf-hint">{S.bpmHint}</p>
      <button type="button" className="perf-primary" disabled={!valid} onClick={() => onApply(value)}>
        {S.apply}
      </button>
    </div>
  );
}

/** The grid line nearest to a time (the song's start when there is none). */
export function snapToLines(seconds: number, lines: readonly number[], fallback: number): number {
  let best = fallback;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    const gap = Math.abs(line - seconds);
    if (gap < bestGap) {
      best = line;
      bestGap = gap;
    }
  }
  return best;
}

/** BPM from tap times (ms): the mean gap of the taps, one decimal. Null
 * until there are two taps. */
export function tapTempoBpm(times: readonly number[]): number | null {
  if (times.length < 2) return null;
  const span = times[times.length - 1] - times[0];
  if (span <= 0) return null;
  const bpm = (60000 * (times.length - 1)) / span;
  return Math.round(Math.max(20, Math.min(400, bpm)) * 10) / 10;
}

function KeyEditor({ region, onTranspose }: { region: SongRegionSummary; onTranspose: (semitones: number) => void }) {
  const S = performanceStrings();
  const current = region.transposeSemitones;
  const offsets = Array.from({ length: 12 }, (_, i) => i - 5);
  const name = (offset: number) => transposeKey(region.key, offset) ?? formatTransposeSemitones(offset);
  return (
    <div className="perf-key-editor">
      <div className="perf-stepper">
        <button type="button" className="perf-tbutton is-square" disabled={current <= -12} onClick={() => onTranspose(current - 1)}>−</button>
        <span className="perf-key-current">
          <strong>{name(current)}</strong>
          <small>{formatTransposeSemitones(current)}</small>
        </span>
        <button type="button" className="perf-tbutton is-square" disabled={current >= 12} onClick={() => onTranspose(current + 1)}>+</button>
      </div>
      <div className="perf-key-grid">
        {offsets.map((offset) => (
          <button
            key={offset}
            type="button"
            className={`perf-key${offset === current ? " is-active" : ""}`}
            onClick={() => onTranspose(offset)}
          >
            <strong>{name(offset)}</strong>
            <small>{formatTransposeSemitones(offset)}</small>
          </button>
        ))}
      </div>
      <button type="button" className="perf-secondary" disabled={current === 0} onClick={() => onTranspose(0)}>
        {S.keyOriginal}
      </button>
    </div>
  );
}

const SECTION_KINDS: MarkerKind[] = [
  "intro", "verse", "pre_chorus", "chorus", "bridge", "breakdown",
  "interlude", "instrumental", "tag", "vamp", "outro", "ending",
];
const SIGNATURES = ["2/4", "3/4", "4/4", "5/4", "6/8", "7/8", "12/8"];

const CUE_KINDS = [
  "all_in", "build", "break", "drums_in", "hits", "hold", "softly", "swell",
  "ease_down", "last_time", "key_change_up", "key_change_down", "big_ending",
  "worship_freely", "next_song",
] as const satisfies readonly MarkerKind[];

/** The pencil: what to edit. The edit mode then shows the grid on the song
 * bar; a tap on it picks the point and asks what goes there. */
function EditMenu({ onEdit }: { onEdit: (kind: EditKind) => void }) {
  const S = performanceStrings();
  const modes: Array<[EditKind, string]> = [
    ["section", S.editModeSections],
    ["cue", S.editModeCues],
    ["signature", S.editModeSignature],
    ["tempo", S.editModeTempo],
  ];
  return (
    <div className="perf-menu perf-edit-menu">
      {modes.map(([kind, label]) => (
        <button key={kind} type="button" className="perf-edit-mode" onClick={() => onEdit(kind)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** What goes at the tapped grid point, for the current edit mode. */
function PlacePicker({
  kind,
  actions,
  bpm,
  onPick,
}: {
  kind: EditKind;
  actions: PerformanceActions;
  bpm: number | null;
  onPick: (label: string, apply: (seconds: number) => void) => void;
}) {
  const S = performanceStrings();
  if (kind === "tempo") {
    return (
      <div>
        <p className="perf-menu-title">{S.tempoPrompt}</p>
        <BpmEditor bpm={bpm} onApply={(value) => onPick(`${formatBpmValue(value)} BPM`, (at) => actions.tempoAt(value, at))} />
      </div>
    );
  }
  if (kind === "signature") {
    return (
      <div className="perf-chip-grid">
        {SIGNATURES.map((signature) => (
          <button
            key={signature}
            type="button"
            className="perf-chip-button"
            onClick={() => onPick(signature, (at) => actions.signatureAt(signature, at))}
          >
            {signature}
          </button>
        ))}
      </div>
    );
  }
  const kinds: readonly MarkerKind[] = kind === "section" ? SECTION_KINDS : CUE_KINDS;
  return (
    <div className="perf-chip-grid">
      {kinds.map((markerKind) => {
        const name =
          kind === "section"
            ? S.sectionNames[markerKind as keyof typeof S.sectionNames]
            : S.cueNames[markerKind as (typeof CUE_KINDS)[number]];
        return (
          <button
            key={markerKind}
            type="button"
            className={`perf-chip-button${kind === "cue" ? " is-cue" : ""}`}
            onClick={() => onPick(name, (at) => actions.createSection(markerKind, name, at))}
          >
            {name}
          </button>
        );
      })}
    </div>
  );
}

/** The computer's «Grid» menu: adaptive (follows the zoom), fixed, triplets
 * and Off (free placement). */
function GridMenu({
  setting,
  onChoose,
  onTriplet,
}: {
  setting: GridSetting;
  onChoose: (setting: GridSetting) => void;
  onTriplet: () => void;
}) {
  const S = performanceStrings();
  const triplet = setting.triplet;
  return (
    <div className="perf-menu perf-grid-menu">
      <p className="perf-menu-title">{S.gridAdaptiveHeading}</p>
      <div className="perf-chip-grid">
        {ADAPTIVE_GRID_WIDTHS.map((width) => (
          <button
            key={width}
            type="button"
            className={`perf-chip-button${setting.mode === "adaptive" && setting.width === width ? " is-active" : ""}`}
            onClick={() => onChoose({ mode: "adaptive", width, triplet })}
          >
            {S.gridWidths[width]}
          </button>
        ))}
      </div>
      <p className="perf-menu-title">{S.gridFixedHeading}</p>
      <div className="perf-chip-grid">
        {FIXED_GRID_VALUES.map((value) => (
          <button
            key={value}
            type="button"
            className={`perf-chip-button${setting.mode === "fixed" && setting.value === value ? " is-active" : ""}`}
            onClick={() => onChoose({ mode: "fixed", value, triplet })}
          >
            {value in S.gridBars ? S.gridBars[value as keyof typeof S.gridBars] : value}
          </button>
        ))}
      </div>
      <div className="perf-chip-grid">
        <button
          type="button"
          className={`perf-chip-button${triplet ? " is-active" : ""}`}
          aria-pressed={triplet}
          onClick={onTriplet}
        >
          {S.gridTriplet}
        </button>
        <button
          type="button"
          className={`perf-chip-button${setting.mode === "off" ? " is-active" : ""}`}
          onClick={() => onChoose({ mode: "off", triplet })}
        >
          {S.gridOff}
        </button>
      </div>
      <p className="perf-menu-hint">{S.gridHint}</p>
    </div>
  );
}

function SettingsMenu({
  jump,
  view,
  onView,
  clickSplit,
  tabs,
  activeTabId,
  onSelectTab,
}: {
  jump: PerformanceJumpSettings;
  view: PerformanceView;
  onView: (view: PerformanceView) => void;
  clickSplit: PerformanceScreenProps["clickSplit"];
  tabs: ReadonlyArray<{ id: string; name: string }>;
  activeTabId: string;
  onSelectTab: (id: string) => void;
}) {
  const S = performanceStrings();
  const group = <T extends string>(title: string, options: Array<[T, string]>, current: T, pick: (value: T) => void) => (
    <div className="perf-menu-group">
      <p className="perf-menu-title">{title}</p>
      <div className="perf-chip-grid">
        {options.map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`perf-chip-button${value === current ? " is-active" : ""}`}
            aria-pressed={value === current}
            onClick={() => pick(value)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
  return (
    <div className="perf-menu">
      {group<PerformanceView>(S.view, [["performance", S.viewPerformance], ["setlist", S.viewSetlist]], view, onView)}
      <div className="perf-menu-group">
        <p className="perf-menu-title">{S.clickSplit}</p>
        <div className="perf-chip-grid">
          <button
            type="button"
            className={`perf-chip-button${clickSplit.enabled ? " is-active" : ""}`}
            aria-pressed={clickSplit.enabled}
            disabled={!clickSplit.available}
            onClick={() => clickSplit.set(!clickSplit.enabled)}
          >
            {clickSplit.enabled ? S.on : S.off}
          </button>
        </div>
        <p className="perf-hint is-left">{S.clickSplitHint}</p>
      </div>
      {group<JumpMode>(
        S.markerJump,
        [["next_section", S.nextSection], ["next_cue", S.nextCue], ["immediate", S.immediate], ["next_marker", S.nextMarker], ["after_bars", S.afterBars]],
        jump.mode,
        jump.setMode,
      )}
      {group<SongJumpTrigger>(
        S.songJump,
        [["next_section", S.nextSection], ["immediate", S.immediate], ["region_end", S.songEnd], ["next_marker", S.nextMarker], ["after_bars", S.afterBars]],
        jump.songTrigger,
        jump.setSongTrigger,
      )}
      {group<SongTransitionMode>(
        S.songTransition,
        [["instant", S.cleanCut], ["fade_out", S.fadeOut]],
        jump.songTransition,
        jump.setSongTransition,
      )}
      {group<VampMode>(
        S.vampType,
        [["section", S.anyMarker], ["section_marker", S.sectionMarker], ["cue", S.cueMarker], ["bars", S.bars]],
        jump.vampMode,
        jump.setVampMode,
      )}
      {tabs.length > 1
        ? group<string>(S.tabs, tabs.map((tab) => [tab.id, tab.name] as [string, string]), activeTabId, onSelectTab)
        : null}
    </div>
  );
}
