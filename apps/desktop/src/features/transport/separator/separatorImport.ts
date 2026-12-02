/**
 * Meter una separación terminada en el setlist: bajar el `.ltpkg`, dejar solo
 * las pistas elegidas en la vista previa (con su volumen y su silencio) e
 * importarlo con el flujo de siempre.
 */
import {
  discardStagedPackage,
  separatorDownloadPackage,
  separatorFilterPackage,
  type SeparatorTrackChoice,
} from "../desktopApi";
import { SeparatorClient } from "./separatorClient";
import { errorMessage } from "./separatorFlow";
import { useSeparatorJobs } from "./separatorJobs";
import { useSeparatorStore } from "./separatorStore";

/** `choices` = null: todas las pistas tal como vienen. */
export async function importSeparation(localId: string, choices: SeparatorTrackChoice[] | null): Promise<void> {
  const jobs = useSeparatorJobs.getState();
  const item = jobs.items.find((candidate) => candidate.localId === localId);
  const importer = useSeparatorStore.getState().importer;
  if (!item?.jobId || !importer) return;
  jobs.setPhase(localId, "importing");
  const client = new SeparatorClient(item.url, item.token || undefined);
  let localPath: string | null = null;
  try {
    localPath = await separatorDownloadPackage(
      client.packageUrl({ id: item.jobId, ltpkg_url: item.job?.ltpkg_url }),
      `${item.title}.ltpkg`,
      item.token || undefined,
    );
    if (choices) await separatorFilterPackage(localPath, choices);
    await importer(localPath);
    useSeparatorJobs.getState().setPhase(localId, "imported");
  } catch (error) {
    useSeparatorJobs.getState().setPhase(localId, "error", errorMessage(error));
    throw error;
  } finally {
    if (localPath) void discardStagedPackage(localPath).catch(() => undefined);
  }
}
