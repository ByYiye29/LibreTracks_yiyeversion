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
  createSection: (kind: MarkerKind, name: string) => void;
  tempoAt: (bpm: number) => void;
  signatureAt: (signature: string) => void;
};

export type CueKind = "click" | "guide";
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
  clickSplit: { enabled: boolean; available: boolean; set: (enabled: boolean) => void };
  /** The rail's sheets and the click/guide strips' gear, from the host. */
  sheets: { guide: ReactNode; setlist: ReactNode; pads: ReactNode; cueSource: (kind: CueKind) => ReactNode };
};

type SheetKey = "bpm" | "key" | "edit" | "settings" | "guide" | "setlist" | "pads" | "click" | "cueGuide";

const ZOOMS = [1, 2, 4, 8];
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
  const index = region ? regions.findIndex((candidate) => candidate.id === region.id) : -1;
  const close = () => setSheet(null);
  const setView = (next: PerformanceView) => {
    setViewState(next);
    storeView(next);
  };
  const onCueSettings = (kind: CueKind) => setSheet(kind === "click" ? "click" : "cueGuide");

  const overviewBand = region ? (
    <SongOverviewBand
      region={region}
      markers={props.sectionMarkers}
      overview={props.overview}
      readPosition={props.readPosition}
      pendingMarkerId={props.pendingMarkerId}
      showNames={view === "setlist" || showNames}
      zoom={view === "setlist" ? 1 : zoom}
      variant={view}
      barsBetween={props.barsBetween}
      onTapSection={actions.tapSection}
    />
  ) : (
    <div className="perf-overview is-empty">{S.noSong}</div>
  );

  return (
    <section className={`perf-screen is-${view}`} aria-label={S.label}>
      <TransportBar {...props} index={index} onOpen={setSheet} />
      {view === "setlist" ? (
        <>
          <SongCards regions={regions} current={region} meta={props.songMeta} onPick={actions.goToSong} />
          <div className="perf-overview-row is-setlist">{overviewBand}</div>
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
          <EditMenu actions={actions} bpm={props.bpm} onDone={close} />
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
      {sheet === "click" ? <Sheet title={S.cueSettings} onClose={close} wide>{props.sheets.cueSource("click")}</Sheet> : null}
      {sheet === "cueGuide" ? <Sheet title={S.cueSettings} onClose={close} wide>{props.sheets.cueSource("guide")}</Sheet> : null}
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
  const viewStart = zoom === 1 ? region.startSeconds : pageStart;
  const viewEnd = viewStart + span;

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
      context.fillStyle = variant === "setlist" ? "rgba(186, 202, 197, 0.78)" : withAlpha(section.color, 0.92);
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
  }, [sections, columns, width, viewStart, span, duration, region.startSeconds, variant]);

  // The red playhead, outside React; zoomed, the page turns with it.
  useEffect(() => {
    let frame = 0;
    const tick = () => {
      const position = readPosition();
      if (zoom > 1) {
        const inside = position >= region.startSeconds && position <= region.endSeconds;
        if (inside && (position < pageStart || position > pageStart + span)) {
          const next = Math.min(region.endSeconds - span, Math.max(region.startSeconds, position - span * 0.1));
          setPageStart(next);
        }
      }
      const node = playheadRef.current;
      if (node) {
        const fraction = (Math.min(region.endSeconds, Math.max(region.startSeconds, position)) - viewStart) / span;
        node.style.left = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
        node.style.visibility = fraction < -0.001 || fraction > 1.001 ? "hidden" : "visible";
      }
      const elapsed = elapsedRef.current;
      if (elapsed) {
        const fraction = (Math.min(region.endSeconds, Math.max(region.startSeconds, position)) - viewStart) / span;
        elapsed.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [readPosition, region.startSeconds, region.endSeconds, zoom, pageStart, span, viewStart]);

  useEffect(() => {
    if (zoom === 1) setPageStart(region.startSeconds);
  }, [zoom, region.startSeconds]);

  return (
    <div className={`perf-overview is-${variant}`} ref={hostRef}>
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

function EditMenu({ actions, bpm, onDone }: { actions: PerformanceActions; bpm: number | null; onDone: () => void }) {
  const S = performanceStrings();
  const [tempo, setTempo] = useState(false);
  if (tempo) {
    return (
      <div>
        <p className="perf-menu-title">{S.tempoPrompt}</p>
        <BpmEditor bpm={bpm} onApply={(value) => { actions.tempoAt(value); onDone(); }} />
      </div>
    );
  }
  return (
    <div className="perf-menu">
      <p className="perf-menu-title">{S.editSection}</p>
      <div className="perf-chip-grid">
        {SECTION_KINDS.map((kind) => {
          const name = S.sectionNames[kind as keyof typeof S.sectionNames];
          return (
            <button key={kind} type="button" className="perf-chip-button" onClick={() => { actions.createSection(kind, name); onDone(); }}>
              {name}
            </button>
          );
        })}
      </div>
      <p className="perf-menu-title">{S.editSignature}</p>
      <div className="perf-chip-grid">
        {SIGNATURES.map((signature) => (
          <button key={signature} type="button" className="perf-chip-button" onClick={() => { actions.signatureAt(signature); onDone(); }}>
            {signature}
          </button>
        ))}
      </div>
      <button type="button" className="perf-secondary" onClick={() => setTempo(true)}>
        {S.editTempo}
      </button>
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
