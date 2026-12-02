import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";

import { discardStagedPackage, separatorDownloadPackage } from "../desktopApi";
import {
  SeparatorClient,
  type SeparatorInfo,
  type SeparatorJob,
} from "./separatorClient";
import {
  DEFAULT_SEPARATOR_URL,
  SEPARATOR_MODES,
  SEPARATOR_PRESETS,
  errorMessage,
  formatDuration,
  isColabAddress,
  jobPercent,
  parseSeparatorAddress,
  readSeparatorPrefs,
  runningStage,
  separatorErrorKind,
  stageSecondsLeft,
  titleFromFileName,
  writeSeparatorPrefs,
  type SeparatorPrefs,
} from "./separatorFlow";
import { useSeparatorStore } from "./separatorStore";

/** Cuaderno de Google Colab que arranca el separador gratis, con GPU. */
export const SEPARATOR_COLAB_URL =
  "https://colab.research.google.com/github/ByYiye29/separador_secuencias_xyiye/blob/main/colab/Separador_Colab.ipynb";

/** Sondeos seguidos sin respuesta (cada 2 s) antes de dar el servidor por caído. */
const MAX_POLL_FAILURES = 60;

type Phase =
  | { kind: "setup"; notice: string | null }
  | { kind: "uploading" }
  | { kind: "processing"; job: SeparatorJob }
  | { kind: "importing" }
  | { kind: "done"; title: string }
  | { kind: "error"; message: string };

type Connection =
  | { state: "idle" }
  | { state: "testing" }
  | { state: "ok"; info: SeparatorInfo }
  | { state: "fail"; message: string };

type Props = {
  /**
   * Importa el `.ltpkg` descargado con el flujo normal de "Importar canción"
   * (`handleImportSongClick`), que lo añade al setlist de la sesión abierta.
   */
  onImportPackage: (packagePath: string) => Promise<void> | void;
};

/**
 * "Separar canción en pistas": manda una canción al separador de secuencias
 * (servicio aparte, en este equipo, en la red o gratis en Google Colab), espera
 * a que la divida en pistas y mete el multitrack en el setlist.
 */
export function SeparatorModal({ onImportPackage }: Props) {
  const open = useSeparatorStore((state) => state.open);
  const close = useSeparatorStore((state) => state.close);
  if (!open) return null;
  return <SeparatorDialog onClose={close} onImportPackage={onImportPackage} />;
}

function SeparatorDialog({ onClose, onImportPackage }: Props & { onClose: () => void }) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<SeparatorPrefs>(() => readSeparatorPrefs());
  const [address, setAddress] = useState(prefs.url);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "setup", notice: null });
  const [connection, setConnection] = useState<Connection>({ state: "idle" });
  const [now, setNow] = useState(() => Date.now() / 1000);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const jobIdRef = useRef<string | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const client = useMemo(() => new SeparatorClient(prefs.url, prefs.token || undefined), [prefs.url, prefs.token]);

  function update(patch: Partial<SeparatorPrefs>) {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      writeSeparatorPrefs(next);
      return next;
    });
  }

  /** Guarda la dirección escrita o pegada y devuelve a dónde conectarse. */
  function commitAddress(raw: string = address): { url: string; token: string } {
    const parsed = parseSeparatorAddress(raw);
    const token = parsed.token ?? prefs.token;
    setAddress(parsed.url);
    update({ url: parsed.url, token });
    return { url: parsed.url, token };
  }

  function describeError(error: unknown, url: string = prefs.url): string {
    const kind = separatorErrorKind(error);
    // Colab cambia de dirección cada vez que se arranca y se apaga solo: decirlo
    // claro en vez de un "no se pudo conectar" genérico.
    if (kind === "network" && isColabAddress(url)) return t("transport.separator.errors.colabGone");
    if (kind === "other") return t("transport.separator.errors.other", { error: errorMessage(error) });
    return t(`transport.separator.errors.${kind}`, { url });
  }

  async function testConnection(target: { url: string; token: string } = prefs) {
    setConnection({ state: "testing" });
    try {
      const info = await new SeparatorClient(target.url, target.token || undefined).info();
      if (alive.current) setConnection({ state: "ok", info });
    } catch (error) {
      if (alive.current) setConnection({ state: "fail", message: describeError(error, target.url) });
    }
  }

  // Si ya había un separador guardado, comprobarlo al abrir: así se ve al
  // momento si sigue encendido (o si la sesión de Colab terminó).
  useEffect(() => {
    if (prefs.url !== DEFAULT_SEPARATOR_URL || prefs.token) void testConnection();
    // solo al abrir la ventana
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function start() {
    if (!file) return;
    const songTitle = title.trim() || titleFromFileName(file.name);
    setPhase({ kind: "uploading" });
    let job: SeparatorJob;
    try {
      const created = await client.createJob(file, file.name, prefs.preset, {
        mode: prefs.mode,
        names: prefs.names,
        title: songTitle,
      });
      jobIdRef.current = created.id;
      job = await client.getJob(created.id);
    } catch (error) {
      if (alive.current) setPhase({ kind: "error", message: describeError(error) });
      return;
    }
    // Seguir el trabajo hasta que termine.
    let failures = 0;
    while (alive.current) {
      setPhase({ kind: "processing", job });
      setNow(Date.now() / 1000);
      if (job.status === "done") break;
      if (job.status === "error") {
        setPhase({ kind: "error", message: t("transport.separator.errors.other", { error: job.error ?? "" }) });
        return;
      }
      if (job.status === "canceled") {
        setPhase({ kind: "setup", notice: t("transport.separator.canceled") });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (!alive.current) return;
      try {
        job = await client.getJob(job.id);
        failures = 0;
      } catch (error) {
        // Un corte puntual (Colab, wifi) no debe tirar la separación: se
        // reintenta, pero no para siempre (unos 2 minutos sin respuesta).
        failures += 1;
        if (separatorErrorKind(error) !== "network" || failures >= MAX_POLL_FAILURES) {
          setPhase({ kind: "error", message: describeError(error) });
          return;
        }
      }
    }
    if (!alive.current) return;

    // Bajar el paquete y meterlo en el setlist con el importador de siempre.
    setPhase({ kind: "importing" });
    let localPath: string | null = null;
    try {
      localPath = await separatorDownloadPackage(client.packageUrl(job), `${songTitle}.ltpkg`, prefs.token || undefined);
      await onImportPackage(localPath);
      if (alive.current) setPhase({ kind: "done", title: songTitle });
    } catch (error) {
      if (alive.current) setPhase({ kind: "error", message: describeError(error) });
    } finally {
      if (localPath) void discardStagedPackage(localPath).catch(() => undefined);
    }
  }

  async function cancel() {
    const id = jobIdRef.current;
    if (id) {
      try {
        await client.cancelJob(id);
      } catch {
        // el sondeo mostrará el estado real
      }
    }
  }

  const busy = phase.kind === "uploading" || phase.kind === "processing" || phase.kind === "importing";
  const processing = phase.kind === "processing" ? phase.job : null;
  const percent = processing ? jobPercent(processing) : 0;
  const stage = processing ? runningStage(processing) : null;
  const secondsLeft = processing ? stageSecondsLeft(processing, now) : null;

  return (
    <div className="lt-modal-backdrop" onClick={busy ? undefined : onClose}>
      <section
        className="lt-settings-modal lt-export-modal lt-render-modal lt-separator-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lt-separator-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="lt-settings-modal-header">
          <div>
            <span className="lt-settings-modal-eyebrow">{t("transport.separator.eyebrow")}</span>
            <h2 id="lt-separator-title">{t("transport.separator.title")}</h2>
            <p>{t("transport.separator.intro")}</p>
          </div>
        </header>

        {phase.kind === "setup" ? (
          <div className="lt-settings-modal-body lt-render-modal-body">
            {phase.notice ? <p className="lt-render-notice">{phase.notice}</p> : null}

            <fieldset className="lt-render-section">
              <legend className="lt-settings-field-label">{t("transport.separator.server")}</legend>
              <p className="lt-render-hint">
                {t("transport.separator.colabHint")}{" "}
                <button
                  type="button"
                  className="lt-secondary-button"
                  onClick={() => void openUrl(SEPARATOR_COLAB_URL).catch(() => undefined)}
                >
                  {t("transport.separator.openColab")}
                </button>
              </p>
              <div className="lt-render-grid">
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.address")}</span>
                  <input
                    type="text"
                    value={address}
                    spellCheck={false}
                    placeholder="http://localhost:8000"
                    onChange={(event) => setAddress(event.target.value)}
                    onPaste={(event) => {
                      // Pegar el enlace de Colab basta: se guarda y se conecta solo.
                      const pasted = event.clipboardData.getData("text").trim();
                      if (!pasted) return;
                      event.preventDefault();
                      void testConnection(commitAddress(pasted));
                    }}
                    onBlur={() => {
                      const target = commitAddress();
                      if (target.url !== prefs.url) void testConnection(target);
                    }}
                  />
                </label>
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.token")}</span>
                  <input
                    type="password"
                    value={prefs.token}
                    spellCheck={false}
                    placeholder={t("transport.separator.tokenPlaceholder")}
                    onChange={(event) => update({ token: event.target.value.trim() })}
                    onBlur={() => void testConnection()}
                  />
                </label>
              </div>
              <div className="lt-render-track-tools">
                <button
                  type="button"
                  className="lt-secondary-button"
                  disabled={connection.state === "testing"}
                  onClick={() => void testConnection()}
                >
                  {t(connection.state === "testing" ? "transport.separator.testing" : "transport.separator.test")}
                </button>
                {connection.state === "ok" ? (
                  <span className="lt-render-hint">
                    {t("transport.separator.connected", {
                      device: connection.info.device,
                      version: connection.info.version,
                    })}
                  </span>
                ) : null}
              </div>
              {connection.state === "fail" ? <p className="lt-render-warning">{connection.message}</p> : null}
            </fieldset>

            <fieldset className="lt-render-section">
              <legend className="lt-settings-field-label">{t("transport.separator.song")}</legend>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.wav,.mp3,.flac,.m4a,.aac,.ogg,.aiff,.aif,.opus"
                hidden
                onChange={(event) => {
                  const picked = event.target.files?.[0] ?? null;
                  setFile(picked);
                  if (picked) setTitle(titleFromFileName(picked.name));
                }}
              />
              <div className="lt-render-track-tools">
                <button type="button" className="lt-secondary-button" onClick={() => fileInputRef.current?.click()}>
                  {t("transport.separator.chooseFile")}
                </button>
                <span className="lt-render-hint">
                  {file
                    ? `${file.name} · ${(file.size / 1048576).toFixed(1)} MB`
                    : t("transport.separator.noFile")}
                </span>
              </div>
              <label className="lt-settings-field">
                <span className="lt-settings-field-label">{t("transport.separator.songTitle")}</span>
                <input type="text" value={title} onChange={(event) => setTitle(event.target.value)} />
              </label>
            </fieldset>

            <fieldset className="lt-render-section">
              <legend className="lt-settings-field-label">{t("transport.separator.options")}</legend>
              <div className="lt-render-grid">
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.mode")}</span>
                  <select
                    value={prefs.mode}
                    onChange={(event) => update({ mode: event.target.value as SeparatorPrefs["mode"] })}
                  >
                    {SEPARATOR_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {t(`transport.separator.modes.${mode}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.preset")}</span>
                  <select
                    value={prefs.preset}
                    onChange={(event) => update({ preset: event.target.value as SeparatorPrefs["preset"] })}
                  >
                    {SEPARATOR_PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {t(`transport.separator.presets.${preset}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.names")}</span>
                  <select
                    value={prefs.names}
                    onChange={(event) => update({ names: event.target.value === "en" ? "en" : "es" })}
                  >
                    <option value="es">{t("transport.separator.namesEs")}</option>
                    <option value="en">{t("transport.separator.namesEn")}</option>
                  </select>
                </label>
              </div>
              <p className="lt-render-hint">{t(`transport.separator.presetHints.${prefs.preset}`)}</p>
            </fieldset>
          </div>
        ) : null}

        {phase.kind === "uploading" ? (
          <div className="lt-settings-modal-body lt-render-modal-body" aria-live="polite">
            <p className="lt-render-status">{t("transport.separator.uploading")}</p>
          </div>
        ) : null}

        {processing ? (
          <div className="lt-settings-modal-body lt-render-modal-body" aria-live="polite">
            <p className="lt-render-status">
              {processing.status === "queued"
                ? t("transport.separator.queued", { position: processing.queue_position || 1 })
                : stage
                  ? stage.label
                  : t("transport.separator.processing")}
            </p>
            <div
              className="lt-render-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
            >
              <div className="lt-render-progress-fill" style={{ width: `${Math.max(3, percent)}%` }} />
            </div>
            <p className="lt-render-hint">
              {`${percent}%`}
              {secondsLeft !== null
                ? ` · ${t("transport.separator.stageLeft", { time: formatDuration(secondsLeft) })}`
                : ""}
              {processing.device ? ` · ${processing.device}` : ""}
            </p>
            <ol className="lt-separator-stages">
              {processing.stages.map((item) => (
                <li key={item.key} className={`is-${item.status}`}>
                  <span aria-hidden="true">
                    {item.status === "done" ? "✓" : item.status === "running" ? "◐" : item.status === "error" ? "✕" : "○"}
                  </span>{" "}
                  {item.label}
                </li>
              ))}
            </ol>
          </div>
        ) : null}

        {phase.kind === "importing" ? (
          <div className="lt-settings-modal-body lt-render-modal-body" aria-live="polite">
            <p className="lt-render-status">{t("transport.separator.importing")}</p>
          </div>
        ) : null}

        {phase.kind === "done" ? (
          <div className="lt-settings-modal-body lt-render-modal-body" aria-live="polite">
            <p className="lt-render-status">{t("transport.separator.done", { title: phase.title })}</p>
          </div>
        ) : null}

        {phase.kind === "error" ? (
          <div className="lt-settings-modal-body lt-render-modal-body" aria-live="polite">
            <p className="lt-render-warning">{phase.message}</p>
          </div>
        ) : null}

        <div className="lt-inline-actions lt-export-modal-actions">
          {phase.kind === "setup" ? (
            <>
              <button type="button" className="lt-secondary-button" onClick={onClose}>
                {t("transport.separator.cancel")}
              </button>
              <button type="button" className="is-primary" disabled={!file} onClick={() => void start()}>
                {t("transport.separator.start")}
              </button>
            </>
          ) : null}
          {phase.kind === "processing" ? (
            <button type="button" className="lt-secondary-button" onClick={() => void cancel()}>
              {t("transport.separator.stop")}
            </button>
          ) : null}
          {phase.kind === "done" || phase.kind === "error" ? (
            <>
              {phase.kind === "error" ? (
                <button
                  type="button"
                  className="lt-secondary-button"
                  onClick={() => setPhase({ kind: "setup", notice: null })}
                >
                  {t("transport.separator.back")}
                </button>
              ) : null}
              <button type="button" className="is-primary" onClick={onClose}>
                {t("transport.separator.close")}
              </button>
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
