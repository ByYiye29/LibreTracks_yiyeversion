import {
  customOutputEngineDeviceId,
  type AppSettings,
} from "@libretracks/shared/models";

/**
 * How many hardware outputs the Settings grid offers: the open device's count,
 * or — with «Salida personalizada» — the combined output's (every member's
 * outputs back to back, as the engine reports them once it has it open).
 */
export function selectedOutputChannelCountFor(
  settings: AppSettings,
  counts: Record<string, number>,
  previewStableId: string | null,
  defaultDevice: string | null,
  fallback: number,
): number {
  const custom =
    settings.audioOutputMode === "custom"
      ? customOutputEngineDeviceId(settings.customAudioOutput)
      : null;
  const count =
    (custom ? counts[custom] : undefined) ??
    (previewStableId ? counts[previewStableId] : undefined) ??
    counts[settings.selectedOutputDevice ?? ""] ??
    (defaultDevice ? counts[defaultDevice] : undefined) ??
    fallback;
  return Math.max(1, Math.min(64, count));
}
