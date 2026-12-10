import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { isMobileApp } from "../desktopApi";
import { useTranslation } from "react-i18next";

import { SeparatorClient, type SeparatorStem } from "./separatorClient";
import { chooseStemsFolder, importSeparation } from "./separatorImport";
import { useSeparatorJobs } from "./separatorJobs";

type StemMix = { include: boolean; muted: boolean; solo: boolean; volume: number };

/** Mezcla inicial: las pistas combinadas y los instrumentos extra repiten
 * sonido de otras, así que empiezan silenciadas (como en el paquete); las que
 * salieron en silencio, fuera. */
export function initialMix(stem: SeparatorStem): StemMix {
  return {
    include: !stem.silent,
    muted: stem.kind === "combined" || stem.kind === "extra",
    solo: false,
    volume: 1,
  };
}

/** Lo que suena de cada pista con mute, solo y si entra o no. */
export function audibleGain(mix: StemMix, anySolo: boolean): number {
  if (!mix.include || mix.muted) return 0;
  if (anySolo && !mix.solo) return 0;
  return mix.volume;
}

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Monta la vista previa de la separación abierta (si hay una). */
export function SeparatorPreviewHost() {
  const previewId = useSeparatorJobs((state) => state.previewId);
  const item = useSeparatorJobs((state) => state.items.find((candidate) => candidate.localId === state.previewId));
  if (!previewId || !item?.job?.stems?.length) return null;
  return <SeparatorPreview key={previewId} localId={previewId} />;
}

/**
 * Vista previa de una separación, como una DAW pequeña: todas las pistas con
 * su forma de onda, un transporte común, mute/solo/volumen por pista y qué
 * pistas entran al setlist. Al importar, las elegidas llegan con ese volumen y
 * ese silencio.
 */
function SeparatorPreview({ localId }: { localId: string }) {
  const { t } = useTranslation();
  const item = useSeparatorJobs((state) => state.items.find((candidate) => candidate.localId === localId))!;
  const closePreview = useSeparatorJobs((state) => state.closePreview);
  const stems = useMemo(() => item.job?.stems ?? [], [item.job]);
  const client = useMemo(() => new SeparatorClient(item.url, item.token || undefined), [item.url, item.token]);
  const [mix, setMix] = useState<Record<string, StemMix>>(() =>
    Object.fromEntries(stems.map((stem) => [stem.key, initialMix(stem)])),
  );
  const [peaks, setPeaks] = useState<Record<string, number[]>>({});
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(item.job?.duration ?? 0);
  const [importing, setImporting] = useState(false);
  const [savedTo, setSavedTo] = useState<string | null>(item.savedTo ?? null);
  const [error, setError] = useState<string | null>(null);
  const audios = useRef<Record<string, HTMLAudioElement>>({});
  const frame = useRef<number | null>(null);

  // Un <audio> por pista con su MP3 ligero, y su forma de onda.
  useEffect(() => {
    const created: Record<string, HTMLAudioElement> = {};
    for (const stem of stems) {
      const audio = new Audio(client.mediaUrl(stem.preview_url));
      audio.preload = "auto";
      audio.addEventListener("loadedmetadata", () => {
        if (Number.isFinite(audio.duration)) setDuration((current) => Math.max(current, audio.duration));
      });
      created[stem.key] = audio;
      void client
        .peaks(stem)
        .then((values) => setPeaks((current) => ({ ...current, [stem.key]: values })))
        .catch(() => undefined);
    }
    audios.current = created;
    return () => {
      for (const audio of Object.values(created)) {
        audio.pause();
        audio.src = "";
      }
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [stems, client]);

  // Volumen de cada pista según la mezcla.
  const anySolo = Object.values(mix).some((entry) => entry.include && entry.solo);
  useEffect(() => {
    for (const [key, audio] of Object.entries(audios.current)) {
      const entry = mix[key];
      if (entry) audio.volume = Math.min(1, audibleGain(entry, anySolo));
    }
  }, [mix, anySolo]);

  const master = () => Object.values(audios.current)[0];

  const tick = () => {
    const lead = master();
    if (lead) {
      setPosition(lead.currentTime);
      // Mantener todas a la par con la primera.
      for (const audio of Object.values(audios.current)) {
        if (audio !== lead && Math.abs(audio.currentTime - lead.currentTime) > 0.08) {
          audio.currentTime = lead.currentTime;
        }
      }
      if (lead.ended) {
        setPlaying(false);
        return;
      }
    }
    frame.current = requestAnimationFrame(tick);
  };

  const play = async () => {
    const at = position >= duration - 0.05 ? 0 : position;
    for (const audio of Object.values(audios.current)) audio.currentTime = at;
    try {
      await Promise.all(Object.values(audios.current).map((audio) => audio.play()));
      setPlaying(true);
      frame.current = requestAnimationFrame(tick);
    } catch (cause) {
      setError(String(cause));
    }
  };

  const pause = () => {
    for (const audio of Object.values(audios.current)) audio.pause();
    setPlaying(false);
    if (frame.current !== null) cancelAnimationFrame(frame.current);
  };

  const seek = (seconds: number) => {
    const at = Math.max(0, Math.min(duration || 0, seconds));
    for (const audio of Object.values(audios.current)) audio.currentTime = at;
    setPosition(at);
  };

  const seekFromPointer = (event: ReactPointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || !duration) return;
    seek(((event.clientX - rect.left) / rect.width) * duration);
  };

  const update = (key: string, change: Partial<StemMix>) =>
    setMix((current) => ({ ...current, [key]: { ...current[key], ...change } }));

  const chosen = stems.filter((stem) => mix[stem.key]?.include);

  const choices = () =>
    chosen.map((stem) => ({ key: stem.key, volume: mix[stem.key].volume, muted: mix[stem.key].muted }));
  const folderTitle = () => t("transport.separator.dock.saveDialogTitle", { title: item.title });

  /** Importar al setlist directamente, sin pedir carpeta: las pistas quedan
   * una sola vez, dentro de la sesión. Para tenerlas también como archivos
   * está «Guardar en carpeta». */
  const runImport = async () => {
    pause();
    setImporting(true);
    setError(null);
    try {
      await importSeparation(localId, choices());
      closePreview();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setImporting(false);
    }
  };

  /** Solo guardar las pistas elegidas en una carpeta, sin importarlas. */
  const runSave = async () => {
    const folder = await chooseStemsFolder(folderTitle());
    if (!folder) return;
    setImporting(true);
    setError(null);
    try {
      setSavedTo(await importSeparation(localId, choices(), { saveTo: folder, importToSetlist: false }));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setImporting(false);
    }
  };

  /** Minimizar: se cierra la ventana y lo que esté en marcha sigue (el panel
   * de abajo a la derecha lo muestra y «Ver pistas» la vuelve a abrir). */
  const minimize = () => {
    pause();
    closePreview();
  };

  const playheadLeft = duration > 0 ? `${(position / duration) * 100}%` : "0%";

  return (
    <div className="lt-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="lt-separator-preview-title">
      <section className="lt-settings-modal lt-separator-preview" onClick={(event) => event.stopPropagation()}>
        <header className="lt-settings-modal-header lt-minimizable-header">
          <div>
            <span className="lt-settings-modal-eyebrow">{t("transport.separator.preview.eyebrow")}</span>
            <h2 id="lt-separator-preview-title">{item.title}</h2>
            <p>{t(importing ? "transport.separator.preview.importingHint" : "transport.separator.preview.intro")}</p>
          </div>
          <button
            type="button"
            className="lt-minimize-button"
            title={t("transport.separator.preview.minimize")}
            aria-label={t("transport.separator.preview.minimize")}
            onClick={minimize}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              minimize
            </span>
          </button>
        </header>

        <div className="lt-separator-preview-transport">
          <button
            type="button"
            className="lt-separator-preview-play"
            aria-label={t(playing ? "transport.separator.preview.pause" : "transport.separator.preview.play")}
            onClick={() => (playing ? pause() : void play())}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              {playing ? "pause" : "play_arrow"}
            </span>
          </button>
          <button
            type="button"
            className="lt-separator-preview-stop"
            aria-label={t("transport.separator.preview.stop")}
            onClick={() => {
              pause();
              seek(0);
            }}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              stop
            </span>
          </button>
          <span className="lt-separator-preview-clock">
            {formatClock(position)} / {formatClock(duration)}
          </span>
          <span className="lt-separator-preview-count">
            {t("transport.separator.preview.chosen", { count: chosen.length, total: stems.length })}
          </span>
        </div>

        <div className="lt-separator-preview-tracks">
          <div className="lt-separator-preview-ruler" onPointerDown={seekFromPointer}>
            {Array.from({ length: Math.max(1, Math.floor(duration / 30)) + 1 }, (_, index) => index * 30)
              .filter((seconds) => seconds <= duration)
              .map((seconds) => (
                <span key={seconds} style={{ left: `${(seconds / (duration || 1)) * 100}%` }}>
                  {formatClock(seconds)}
                </span>
              ))}
            <i className="lt-separator-preview-playhead" style={{ left: playheadLeft }} />
          </div>
          {stems.map((stem) => {
            const entry = mix[stem.key];
            const gain = audibleGain(entry, anySolo);
            return (
              <div
                key={stem.key}
                className={`lt-separator-preview-row ${entry.include ? "" : "is-excluded"}`}
                style={{ ["--lt-stem-color" as string]: stem.color ?? "rgb(var(--lt-accent-rgb))" }}
              >
                <div className="lt-separator-preview-head">
                  <input
                    type="checkbox"
                    checked={entry.include}
                    aria-label={t("transport.separator.preview.include", { name: stem.name ?? stem.label })}
                    onChange={(event) => update(stem.key, { include: event.target.checked })}
                  />
                  <span className="lt-separator-preview-swatch" aria-hidden="true" />
                  <span className="lt-separator-preview-name" title={stem.name ?? stem.label}>
                    {stem.name ?? stem.label}
                  </span>
                  <button
                    type="button"
                    className={`lt-separator-preview-toggle ${entry.muted ? "is-on" : ""}`}
                    aria-pressed={entry.muted}
                    title={t("transport.separator.preview.mute")}
                    onClick={() => update(stem.key, { muted: !entry.muted })}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    className={`lt-separator-preview-toggle is-solo ${entry.solo ? "is-on" : ""}`}
                    aria-pressed={entry.solo}
                    title={t("transport.separator.preview.solo")}
                    onClick={() => update(stem.key, { solo: !entry.solo })}
                  >
                    S
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1.5}
                    step={0.01}
                    value={entry.volume}
                    aria-label={t("transport.separator.preview.volume", { name: stem.name ?? stem.label })}
                    onChange={(event) => update(stem.key, { volume: Number(event.target.value) })}
                  />
                </div>
                <div
                  className={`lt-separator-preview-wave ${gain === 0 ? "is-silent" : ""}`}
                  onPointerDown={seekFromPointer}
                >
                  <Waveform peaks={peaks[stem.key]} />
                  <i className="lt-separator-preview-playhead" style={{ left: playheadLeft }} />
                </div>
              </div>
            );
          })}
        </div>

        {error ? <p className="lt-render-warning">{error}</p> : null}
        {savedTo ? <p className="lt-render-hint">{t("transport.separator.dock.savedTo", { path: savedTo })}</p> : null}

        <div className="lt-inline-actions lt-export-modal-actions">
          <button
            type="button"
            className="lt-secondary-button"
            disabled={importing}
            onClick={() => {
              pause();
              closePreview();
            }}
          >
            {t("transport.separator.preview.later")}
          </button>
          {/* En el teléfono no hay carpetas donde guardar: solo se importa. */}
          {!isMobileApp ? (
            <button
              type="button"
              className="lt-secondary-button"
              disabled={importing || chosen.length === 0}
              onClick={() => void runSave()}
            >
              {t("transport.separator.preview.save", { count: chosen.length })}
            </button>
          ) : null}
          <button
            type="button"
            className="is-primary"
            disabled={importing || chosen.length === 0}
            onClick={() => void runImport()}
          >
            {importing
              ? t("transport.separator.importing")
              : t("transport.separator.preview.import", { count: chosen.length })}
          </button>
        </div>
      </section>
    </div>
  );
}

/** Forma de onda simétrica a partir de los picos (0..1). */
function Waveform({ peaks }: { peaks?: number[] }) {
  if (!peaks || peaks.length === 0) return <div className="lt-separator-preview-wave-empty" />;
  const width = peaks.length;
  const top = peaks.map((value, index) => `${index},${50 - Math.min(1, value) * 48}`).join(" ");
  const bottom = peaks
    .map((value, index) => `${index},${50 + Math.min(1, value) * 48}`)
    .reverse()
    .join(" ");
  return (
    <svg viewBox={`0 0 ${width} 100`} preserveAspectRatio="none" aria-hidden="true">
      <polygon points={`${top} ${bottom}`} />
    </svg>
  );
}
