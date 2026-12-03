import type { MouseEvent as ReactMouseEvent } from "react";

import type { TimelineMenus } from "../menus/timelineMenus";

/** Guardar el setlist (la sesión) para tocarlo otro día, o exportarlo como
 * .ltset para otro músico que tenga LibreTracks, y abrir uno recibido. */
export type SetlistFileActions = {
  save: () => void;
  saveAs: () => void;
  share: () => void;
  open: () => void;
};

type Translate = (key: string) => string;

export function openSetlistFileMenu(
  event: ReactMouseEvent<HTMLElement>,
  menus: Pick<TimelineMenus, "openMenu">,
  t: Translate,
  actions: SetlistFileActions,
) {
  menus.openMenu(event, t("performanceView.setlist.file"), [
    { label: t("performanceView.setlist.save"), onSelect: actions.save },
    { label: t("performanceView.setlist.saveAs"), onSelect: actions.saveAs },
    { label: t("performanceView.setlist.share"), onSelect: actions.share },
    { label: t("performanceView.setlist.open"), onSelect: actions.open },
  ]);
}
