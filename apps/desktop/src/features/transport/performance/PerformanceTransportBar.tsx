import { useEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  formatBpm,
  type AppSettings,
  type SongRegionSummary,
  type TransportSnapshot,
} from "@libretracks/shared/models";

import { fadeOutAndStop, pauseTransport, playTransport, stopTransport } from "../desktopApi";
import type { TimelineMenus } from "../menus/timelineMenus";
import { useNetworkPermissions } from "../../network/useNetworkPermissions";
import type { PerformanceBindings } from "../songs/songViewBindings";
import { useTransportStore } from "../store";

export type PerformanceTransportBarProps = {
  regions: SongRegionSummary[];
  /** The song the view shows (selected or playing). */
  region: SongRegionSummary | null;
  bpm: number | undefined;
  songKey: string | null;
  performance: PerformanceBindings;
  menus: TimelineMenus;
  editing: boolean;
  onToggleEditing: () => void;
  onCueSong: (regionId: string) => void;
  runAction: (action: () => Promise<void>, options?: { busy?: boolean }) => Promise<void>;
  onSnapshotApplied: (snapshot: TransportSnapshot) => void;
  compact?: boolean;
};

const clock = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

/**
 * La barra de abajo de Performance, como la de Playback: canción anterior,
 * tocar / pausa, parar y siguiente; vamp, fundido y parar; el tiempo de la
 * canción, su BPM y su tono; editar tempo y tono, y los ajustes de salto.
 */
export function PerformanceTransportBar({
  regions,
  region,
  bpm,
  songKey,
  performance,
  menus,
  editing,
  onToggleEditing,
  onCueSong,
  runAction,
  onSnapshotApplied,
  compact = false,
}: PerformanceTransportBarProps) {
  const { t } = useTranslation();
  const { canControl } = useNetworkPermissions();
  const playbackState = useTransportStore((state) => state.playback?.playbackState ?? "stopped");
  const playing = playbackState === "playing";
  const timeRef = useRef<HTMLSpanElement | null>(null);
  const { settings } = performance;

  // The song's own clock (from its start), outside React.
  useEffect(() => {
    let frame = 0;
    let last = "";
    const tick = () => {
      const node = timeRef.current;
      if (node && region) {
        const text = clock(
          Math.min(region.endSeconds, Math.max(region.startSeconds, performance.positionSecondsRef.current)) -
            region.startSeconds,
        );
        if (text !== last) {
          last = text;
          node.textContent = text;
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [performance.positionSecondsRef, region]);

  const transport = (call: () => Promise<TransportSnapshot>) =>
    void runAction(async () => onSnapshotApplied(await call()));

  const index = region ? regions.findIndex((candidate) => candidate.id === region.id) : -1;
  const goTo = (target: SongRegionSummary | undefined) => {
    if (!target) return;
    // Playing: the song jump with its trigger and transition; stopped: cue it.
    if (playing) performance.onSongAction(target);
    else onCueSong(target.id);
  };

  const openSettings = (event: ReactMouseEvent<HTMLElement>) => {
    const mark = (on: boolean) => (on ? " ✓" : "");
    const section = (
      title: string,
      options: Array<[string, string]>,
      current: string,
      onPick: (value: string) => void,
    ) =>
      options.map(([value, label]) => ({
        section: title,
        label: `${label}${mark(current === value)}`,
        onSelect: () => onPick(value),
      }));
    menus.openMenu(event, t("liveView.performanceSettings"), [
      ...section(
        t("liveView.markerJump"),
        [
          ["next_section", t("transport.jumpMode.sectionMarker")],
          ["next_cue", t("transport.jumpMode.cueMarker")],
          ["immediate", t("liveView.immediate")],
          ["next_marker", t("liveView.nextMarker")],
          ["after_bars", t("liveView.afterBars")],
        ],
        settings.globalJumpMode,
        (value) => performance.onGlobalJumpModeChange(value as AppSettings["globalJumpMode"]),
      ),
      ...section(
        t("liveView.songJump"),
        [
          ["next_section", t("transport.jumpMode.sectionMarker")],
          ["immediate", t("liveView.immediate")],
          ["region_end", t("liveView.regionEnd")],
          ["next_marker", t("liveView.nextMarker")],
          ["after_bars", t("liveView.afterBars")],
        ],
        settings.songJumpTrigger,
        (value) => performance.onSongJumpTriggerChange(value as AppSettings["songJumpTrigger"]),
      ),
      ...section(
        t("liveView.songTransition"),
        [
          ["instant", t("liveView.cleanCut")],
          ["fade_out", t("liveView.fadeOut")],
        ],
        settings.songTransitionMode,
        (value) => performance.onSongTransitionModeChange(value as AppSettings["songTransitionMode"]),
      ),
      ...section(
        t("liveView.vampType"),
        [
          ["section", t("transport.jumpMode.anyMarker")],
          ["section_marker", t("transport.jumpMode.sectionMarker")],
          ["cue", t("transport.jumpMode.cueMarker")],
          ["bars", t("liveView.bars")],
        ],
        settings.vampMode,
        (value) => performance.onVampModeChange(value as AppSettings["vampMode"]),
      ),
    ]);
  };

  const button = (
    key: string,
    icon: string,
    label: string,
    onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void,
    options: { active?: boolean; disabled?: boolean; className?: string } = {},
  ) => (
    <button
      key={key}
      type="button"
      className={`lt-performance-transport-button${options.className ? ` ${options.className}` : ""}${options.active ? " is-active" : ""}`}
      aria-label={label}
      title={label}
      aria-pressed={options.active === undefined ? undefined : options.active}
      disabled={options.disabled}
      onClick={onClick}
    >
      <span className="material-symbols-outlined" aria-hidden="true">{icon}</span>
    </button>
  );

  return (
    <footer
      className={`lt-performance-transport${compact ? " is-compact" : ""}`}
      role="toolbar"
      aria-label={t("performanceView.transport.label")}
    >
      <div className="lt-performance-transport-main">
        {button("previous", "skip_previous", t("performanceView.transport.previous"), () => goTo(regions[index - 1]), {
          disabled: !canControl || index <= 0,
          className: "is-wide",
        })}
        {button(
          "play",
          playing ? "pause" : "play_arrow",
          t(playing ? "performanceView.transport.pause" : "performanceView.transport.play"),
          () => transport(playing ? pauseTransport : playTransport),
          { disabled: !canControl, className: "is-wide is-play" },
        )}
        {button("stop", "stop", t("performanceView.transport.stop"), () => transport(stopTransport), {
          disabled: !canControl,
          className: "is-wide is-stop",
        })}
        {button("next", "skip_next", t("performanceView.transport.next"), () => goTo(regions[index + 1]), {
          disabled: !canControl || index < 0 || index >= regions.length - 1,
          className: "is-wide",
        })}
      </div>
      <div className="lt-performance-transport-side">
        {button("vamp", "repeat", t("performanceView.transport.vamp"), () => performance.onToggleVamp(), {
          active: performance.activeVamp !== null,
          disabled: !canControl,
        })}
        {button("fade", "signal_cellular_0_bar", t("performanceView.transport.fade"), () => transport(fadeOutAndStop), {
          disabled: !canControl || !playing,
        })}
        <span className="lt-performance-transport-readout is-time" aria-label={t("performanceView.transport.time")}>
          <span ref={timeRef}>00:00</span>
          <span className="lt-performance-transport-total">
            / {clock(region ? region.endSeconds - region.startSeconds : 0)}
          </span>
        </span>
        <span className="lt-performance-transport-readout" title={t("performanceView.transport.bpm")}>
          {Number.isFinite(bpm) ? formatBpm(bpm as number) : "—"}
        </span>
        <span className="lt-performance-transport-readout" title={t("performanceView.transport.key")}>
          {songKey ?? "—"}
        </span>
        {button("edit", "edit", t("performanceView.tempoPitch"), onToggleEditing, { active: editing })}
        {button("settings", "settings", t("liveView.performanceSettings"), openSettings, { disabled: !canControl })}
      </div>
    </footer>
  );
}
