import type { AppSettings, SongEndAction, SongRegionSummary, TransportSnapshot } from "@libretracks/shared/models";

import { setSongEndAction } from "../desktopApi";

type Translate = (key: string, options?: Record<string, unknown>) => string;

type MenuItem = { label: string; onSelect: () => void | Promise<void>; disabled?: boolean };

/** Lo que pasa de verdad al terminar una canción: el medley manda (pasa a la
 * siguiente sin cortar); si no, la elección de la canción y, sin ella, la de
 * Ajustes. */
export type EffectiveSongEnd = SongEndAction | "medley";

type EndSettings = Pick<AppSettings, "pauseAtSongEnd" | "vampBetweenSongs">;

export function globalSongEndAction(settings: EndSettings): SongEndAction {
  if (settings.vampBetweenSongs) return "vamp";
  if (settings.pauseAtSongEnd) return "stop";
  return "continue";
}

export function effectiveSongEnd(
  region: Pick<SongRegionSummary, "endAction" | "flowsIntoNext">,
  settings: EndSettings,
): { action: EffectiveSongEnd; isDefault: boolean } {
  if (region.flowsIntoNext) return { action: "medley", isDefault: false };
  if (region.endAction) return { action: region.endAction, isDefault: false };
  return { action: globalSongEndAction(settings), isDefault: true };
}

export const SONG_END_ICONS: Record<EffectiveSongEnd, string> = {
  continue: "skip_next",
  stop: "stop_circle",
  vamp: "all_inclusive",
  medley: "link",
};

export function songEndLabel(action: EffectiveSongEnd, t: Translate): string {
  return t(`performanceView.endAction.${action}`);
}

/**
 * Las opciones de «Al terminar la canción»: seguir, detenerse, vamp o lo de
 * Ajustes. En un medley no hay elección (pasa a la siguiente sin cortar).
 */
export function songEndActionMenuItems(
  region: SongRegionSummary,
  settings: EndSettings,
  t: Translate,
  apply: (snapshot: TransportSnapshot) => void,
): MenuItem[] {
  if (region.flowsIntoNext) {
    return [{ label: t("performanceView.endAction.medley"), disabled: true, onSelect: () => undefined }];
  }
  const current = region.endAction ?? null;
  const mark = (value: SongEndAction | null) => (current === value ? " ✓" : "");
  const set = (action: SongEndAction | null) => async () => {
    apply(await setSongEndAction(region.id, action));
  };
  return [
    ...(["continue", "stop", "vamp"] as const).map((action) => ({
      label: `${t(`performanceView.endAction.${action}`)}${mark(action)}`,
      onSelect: set(action),
    })),
    {
      label: `${t("performanceView.endAction.default", {
        action: songEndLabel(globalSongEndAction(settings), t),
      })}${mark(null)}`,
      onSelect: set(null),
    },
  ];
}
