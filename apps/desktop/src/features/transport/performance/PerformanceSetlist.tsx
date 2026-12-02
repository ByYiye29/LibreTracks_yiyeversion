import type { MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { formatBpm, regionEffectiveKey, type SongRegionSummary } from "@libretracks/shared/models";

import { useNetworkPermissions } from "../../network/useNetworkPermissions";
import { activateSetlistSong } from "../setlist/setlistActivation";
import { effectiveSongEnd, SONG_END_ICONS, songEndLabel } from "../songs/songEndAction";
import type { SongViewBindings } from "../songs/songViewBindings";

export type PerformanceSetlistProps = Pick<
  SongViewBindings,
  | "regions"
  | "activeRegionId"
  | "pendingRegionId"
  | "bpmByRegion"
  | "onSelectRegion"
  | "onCueSong"
  | "onPlaySong"
  | "appSettings"
> & {
  /** La canción que la vista muestra (seleccionada o sonando). */
  shownRegionId: string | null;
  onSongMenu: (event: ReactMouseEvent<HTMLElement>, regionId: string) => void;
  /** «Al terminar»: seguir, detenerse, vamp o lo de Ajustes (medley: sigue). */
  onEndActionMenu: (event: ReactMouseEvent<HTMLElement>, regionId: string) => void;
};

/**
 * La lista de canciones de Performance: número, título, «tono • BPM» y su
 * menú. Tocar una la prepara (como una tarjeta del Setlist); ▶ la toca con el
 * salto configurado.
 */
export function PerformanceSetlist({
  regions,
  activeRegionId,
  pendingRegionId,
  bpmByRegion,
  onSelectRegion,
  onCueSong,
  onPlaySong,
  shownRegionId,
  onSongMenu,
  onEndActionMenu,
  appSettings,
}: PerformanceSetlistProps) {
  const { t } = useTranslation();
  const { canControl } = useNetworkPermissions();

  if (regions.length === 0) {
    return <p className="lt-performance-setlist-empty">{t("performanceView.setlist.empty")}</p>;
  }

  return (
    <ol className="lt-performance-setlist" aria-label={t("performanceView.setlist.label")}>
      {regions.map((region: SongRegionSummary, index) => {
        const key = regionEffectiveKey(region);
        const bpm = bpmByRegion[region.id];
        const details = [key, Number.isFinite(bpm) ? `${formatBpm(bpm)} BPM` : null].filter(Boolean).join(" • ");
        const classes = [
          "lt-performance-song",
          region.id === shownRegionId ? "is-shown" : "",
          region.id === activeRegionId ? "is-playing" : "",
          region.id === pendingRegionId ? "is-pending" : "",
        ]
          .filter(Boolean)
          .join(" ");
        const end = effectiveSongEnd(region, appSettings);
        const endLabel = t("performanceView.endAction.button", {
          name: region.name,
          action: songEndLabel(end.action, t),
        });
        return (
          <li key={region.id} className={classes} onContextMenu={(event) => {
            event.preventDefault();
            onSongMenu(event, region.id);
          }}>
            <button
              type="button"
              className="lt-performance-song-main"
              aria-current={region.id === shownRegionId ? "true" : undefined}
              onClick={() => activateSetlistSong(region.id, { canControl, onSelectRegion, onCueSong })}
            >
              <span className="lt-performance-song-index">{index + 1}</span>
              <span className="lt-performance-song-text">
                <span className="lt-performance-song-name">{region.name}</span>
                {details ? <span className="lt-performance-song-details">{details}</span> : null}
              </span>
            </button>
            <button
              type="button"
              className={`lt-performance-icon-button lt-performance-end-action is-${end.action}${end.isDefault ? " is-default" : ""}`}
              aria-label={endLabel}
              title={endLabel}
              data-end-action={end.action}
              onClick={(event) => onEndActionMenu(event, region.id)}
            >
              <span className="material-symbols-outlined" aria-hidden="true">{SONG_END_ICONS[end.action]}</span>
            </button>
            <button
              type="button"
              className="lt-performance-icon-button"
              aria-label={t("performanceView.setlist.play", { name: region.name })}
              title={t("performanceView.setlist.play", { name: region.name })}
              disabled={!canControl}
              onClick={() => onPlaySong(region.id, region.name)}
            >
              <span className="material-symbols-outlined" aria-hidden="true">play_arrow</span>
            </button>
            <button
              type="button"
              className="lt-performance-icon-button"
              aria-label={t("performanceView.setlist.menu", { name: region.name })}
              title={t("performanceView.setlist.menu", { name: region.name })}
              onClick={(event) => onSongMenu(event, region.id)}
            >
              <span className="material-symbols-outlined" aria-hidden="true">more_vert</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
