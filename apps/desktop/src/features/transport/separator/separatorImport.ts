/**
 * Meter una separación terminada en el setlist: bajar el `.ltpkg`, dejar solo
 * las pistas elegidas en la vista previa (con su volumen y su silencio) e
 * importarlo con el flujo de siempre. Guardar las pistas como archivos en una
 * carpeta es otro botón («Guardar en carpeta»): importar no pide carpeta, así
 * las pistas no quedan dos veces en la computadora.
 */
import { open as openDialog } from "@tauri-apps/plugin-dialog";

import {
  discardStagedPackage,
  isMobileApp,
  separatorDownloadPackage,
  separatorExtractStems,
  separatorFilterPackage,
  type SeparatorTrackChoice,
} from "../desktopApi";
import { SeparatorClient } from "./separatorClient";
import { errorMessage } from "./separatorFlow";
import { useSeparatorJobs } from "./separatorJobs";
import { useSeparatorStore } from "./separatorStore";
import { releaseSeparator } from "./separatorPower";

/** Pregunta la carpeta donde guardar las pistas; null si se cancela. */
export async function chooseStemsFolder(title: string): Promise<string | null> {
  // En el teléfono no hay selector de carpetas: se importa sin guardar las pistas aparte.
  if (isMobileApp) return null;
  try {
    const folder = await openDialog({ directory: true, multiple: false, title });
    return typeof folder === "string" && folder ? folder : null;
  } catch {
    return null;
  }
}

type SeparationOptions = {
  /** Carpeta elegida para guardar las pistas como archivos. */
  saveTo?: string | null;
  /** Meterla en el setlist (si no, solo se guardan las pistas). */
  importToSetlist?: boolean;
};

/** Resultado: la carpeta donde quedaron guardadas las pistas, si se pidió. */
export async function importSeparation(
  localId: string,
  choices: SeparatorTrackChoice[] | null,
  { saveTo = null, importToSetlist = true }: SeparationOptions = {},
): Promise<string | null> {
  const jobs = useSeparatorJobs.getState();
  const item = jobs.items.find((candidate) => candidate.localId === localId);
  const importer = useSeparatorStore.getState().importer;
  if (!item?.jobId || (importToSetlist && !importer)) return null;
  const previous = item.phase;
  jobs.setPhase(localId, importToSetlist ? "importing" : "saving");
  const client = new SeparatorClient(item.url, item.token || undefined);
  let localPath: string | null = null;
  let savedTo: string | null = null;
  try {
    localPath = await separatorDownloadPackage(
      client.packageUrl({ id: item.jobId, ltpkg_url: item.job?.ltpkg_url }),
      `${item.title}.ltpkg`,
      item.token || undefined,
    );
    if (choices) await separatorFilterPackage(localPath, choices);
    if (saveTo) {
      savedTo = await separatorExtractStems(localPath, saveTo, item.title);
      useSeparatorJobs.getState().setSavedTo(localId, savedTo);
    }
    if (importToSetlist && importer) {
      await importer(localPath);
      useSeparatorJobs.getState().setPhase(localId, "imported");
    } else {
      useSeparatorJobs.getState().setPhase(localId, previous);
    }
    // Ya está todo en la computadora: si no queda nada pendiente, se pregunta si apagarlo (Modal).
    if (importToSetlist) releaseSeparator(item.url, item.token || undefined, localId);
    return savedTo;
  } catch (error) {
    if (importToSetlist) useSeparatorJobs.getState().setPhase(localId, "error", errorMessage(error));
    else useSeparatorJobs.getState().setPhase(localId, previous);
    throw error;
  } finally {
    if (localPath) void discardStagedPackage(localPath).catch(() => undefined);
  }
}
