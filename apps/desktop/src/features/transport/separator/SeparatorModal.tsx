import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";

import {
  SeparatorClient,
  type SeparatorAnalysis,
  type SeparatorInfo,
} from "./separatorClient";
import { SeparatorChoice } from "./SeparatorChoice";
import { ModalSetupDialog } from "./ModalSetupDialog";
import { isMobileApp } from "../desktopApi";
import {
  SEPARATOR_MODES,
  SEPARATOR_PRESETS,
  errorMessage,
  isColabAddress,
  readSeparatorPrefs,
  resolveSeparatorPrefs,
  selectionCount,
  selectionFromChecks,
  separatorErrorKind,
  suggestedChecks,
  titleFromFileName,
  withKaggleAddress,
  withModalKey,
  withModalUrl,
  withServer,
  writeSeparatorPrefs,
  type SeparatorChoicePref,
  type SeparatorFileChoice,
  type SeparatorPrefs,
} from "./separatorFlow";
import { resumeSeparations, useSeparatorJobs } from "./separatorJobs";
import { useSeparatorStore } from "./separatorStore";
import { SeparatorPowerButtons } from "./SeparatorPowerControls";
import { holdSeparator, isModalAddress, wakeSeparator } from "./separatorPower";

/** Modal (modal.com): el separador en GPU por segundos, sin cola ni pestañas, con un
 * enlace fijo. Se instala una vez desde la computadora (modal/instalar.sh); estas son
 * las instrucciones, y el panel de Modal muestra la app y el gasto. */
export const SEPARATOR_MODAL_GUIDE_URL =
  "https://github.com/ByYiye29/separador_secuencias_xyiye/blob/main/docs/MODAL.md";

/** El cuaderno completo en Kaggle (GPU gratis unas 30 h por semana): separa, analiza
 * tempo, compás y partes, y crea anuncios de la voz guía. */
export const SEPARATOR_KAGGLE_URL =
  "https://www.kaggle.com/kernels/welcome?src=https://github.com/ByYiye29/separador_secuencias_xyiye/blob/main/colab/Separador_Voz_IA.ipynb";


type Phase = { kind: "setup"; notice: string | null };

/** Análisis previo para elegir pistas. */
type Analysis =
  | { state: "idle" }
  | {
      state: "running";
      /** upload: subiendo la canción; prepare: el separador la prepara o espera la GPU; analyze: analizando. */
      step: "upload" | "prepare" | "analyze";
      /** 0..1 del paso en curso. */
      progress: number;
      sent?: number;
      total?: number;
      /** Intento de subida en curso (2 o 3) si la anterior se cortó. */
      retry?: number;
    }
  | { state: "done"; data: SeparatorAnalysis; checks: Record<string, boolean> }
  | { state: "fail"; message: string };

type Connection =
  | { state: "idle" }
  | { state: "testing"; waking?: number }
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
  const setImporter = useSeparatorStore((state) => state.setImporter);
  // La vista previa y el aviso de fin importan con este mismo flujo.
  useEffect(() => {
    setImporter(onImportPackage);
    return () => setImporter(null);
  }, [onImportPackage, setImporter]);
  // Las separaciones que seguían en marcha al cerrar la app.
  useEffect(() => {
    if (resumed) return;
    resumed = true;
    resumeSeparations();
  }, []);
  if (!open) return null;
  return <SeparatorDialog onClose={close} />;
}

let resumed = false;

function SeparatorDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<SeparatorPrefs>(() => readSeparatorPrefs());
  // Enlace de Kaggle que se está escribiendo (el de Modal va fijo en la app).
  const [address, setAddress] = useState(prefs.kaggleUrl);
  // La canción que llega de fuera (YouTube…) ya viene elegida.
  const [initialSong] = useState(() => useSeparatorStore.getState().takePending());
  const [file, setFile] = useState<{ blob: Blob; name: string } | null>(() =>
    initialSong ? { blob: initialSong.file, name: initialSong.fileName } : null,
  );
  const [title, setTitle] = useState(initialSong?.title ?? "");
  const [phase] = useState<Phase>({ kind: "setup", notice: null });
  const [connection, setConnection] = useState<Connection>({ state: "idle" });
  const [analysis, setAnalysis] = useState<Analysis>({ state: "idle" });
  // «Separar» con FLAC o mono en «preguntar»: dos preguntas (independientes) antes de empezar.
  const [setupOpen, setSetupOpen] = useState(false);
  const [askFiles, setAskFiles] = useState<(SeparatorFileChoice & { remember: boolean }) | null>(null);
  const analysisAbort = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      analysisAbort.current?.abort();
    };
  }, []);

  /** Otra canción u otro modo: el análisis anterior ya no vale. */
  function resetAnalysis() {
    analysisAbort.current?.abort();
    analysisAbort.current = null;
    setAnalysis({ state: "idle" });
  }

  const client = useMemo(() => new SeparatorClient(prefs.url, prefs.token || undefined), [prefs.url, prefs.token]);

  function update(patch: Partial<SeparatorPrefs>) {
    setPrefs((prev) => {
      const next = resolveSeparatorPrefs({ ...prev, ...patch });
      writeSeparatorPrefs(next);
      return next;
    });
  }

  function save(next: SeparatorPrefs): SeparatorPrefs {
    writeSeparatorPrefs(next);
    setPrefs(next);
    return next;
  }

  /** Guarda el enlace de Kaggle escrito o pegado y devuelve a dónde conectarse. */
  function commitAddress(raw: string = address): { url: string; token: string } {
    const next = save(withKaggleAddress(prefs, raw));
    setAddress(next.kaggleUrl);
    return { url: next.url, token: next.token };
  }

  function chooseServer(server: SeparatorPrefs["server"]) {
    if (server === prefs.server) return;
    const next = save(withServer(prefs, server));
    setConnection({ state: "idle" });
    resetAnalysis();
    if (next.token || (server === "kaggle" && next.url)) void testConnection(next);
  }

  function describeError(error: unknown, url: string = prefs.url): string {
    const kind = separatorErrorKind(error);
    // Colab cambia de dirección cada vez que se arranca y se apaga solo: decirlo
    // claro en vez de un "no se pudo conectar" genérico.
    if (kind === "network" && isColabAddress(url)) return t("transport.separator.errors.colabGone");
    if (kind === "other") return t("transport.separator.errors.other", { error: errorMessage(error) });
    return t(`transport.separator.errors.${kind}`, { url });
  }

  async function testConnection(target: { url: string; token: string } = prefs): Promise<boolean> {
    // El separador de Modal sin clave no responde a nada: se pide la clave en vez de
    // encender la GPU para nada.
    if (isModalAddress(target.url) && !target.token) {
      setConnection({ state: "fail", message: t("transport.separator.needKey") });
      return false;
    }
    if (!target.url) {
      setConnection({ state: "fail", message: t("transport.separator.needKaggleLink") });
      return false;
    }
    setConnection({ state: "testing" });
    try {
      // Modal apagado: se enciende con esta misma petición (1–2 min); se avisa mientras.
      const info = await wakeSeparator(target.url, target.token || undefined, (seconds) => {
        if (alive.current) setConnection({ state: "testing", waking: seconds });
      });
      if (alive.current) setConnection({ state: "ok", info });
      return true;
    } catch (error) {
      if (alive.current) setConnection({ state: "fail", message: describeError(error, target.url) });
      return false;
    }
  }

  // Probar la conexión al abrir: así se ve al momento si el separador sigue
  // encendido (o si la sesión de Colab o Kaggle terminó).
  useEffect(() => {
    // Modal con clave, o un enlace de Kaggle guardado: se prueba (y se enciende) al abrir.
    if (prefs.server === "modal" ? Boolean(prefs.token) : Boolean(prefs.url)) {
      void testConnection();
    }
    // solo al abrir la ventana
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Sube la canción y espera el análisis: qué suena y cuánto, por grupos. */
  async function analyze() {
    if (!file || analysis.state === "running") return;
    if (connection.state !== "ok" && !(await testConnection())) return;
    analysisAbort.current?.abort();
    const controller = new AbortController();
    analysisAbort.current = controller;
    setAnalysis({ state: "running", step: "upload", progress: 0, total: file.blob.size });
    let failures = 0;
    let retry: number | undefined;
    try {
      const { id } = await client.createAnalysis(
        file.blob,
        file.name,
        prefs.mode,
        controller.signal,
        (sent, total) => {
          if (alive.current && !controller.signal.aborted) {
            setAnalysis({ state: "running", step: "upload", progress: total ? sent / total : 0, sent, total, retry });
          }
        },
        (attempt) => {
          retry = attempt;
          if (alive.current) setAnalysis({ state: "running", step: "upload", progress: 0, total: file.blob.size, retry });
        },
      );
      if (alive.current && !controller.signal.aborted) setAnalysis({ state: "running", step: "prepare", progress: 0 });
      for (;;) {
        if (!alive.current || controller.signal.aborted) return;
        try {
          const result = await client.getAnalysis(id, controller.signal);
          failures = 0;
          if (!alive.current || controller.signal.aborted) return;
          if (result.status === "done" && result.groups) {
            setAnalysis({ state: "done", data: result, checks: suggestedChecks(result.groups) });
            return;
          }
          if (result.status === "error") {
            setAnalysis({
              state: "fail",
              message: t("transport.separator.choice.failed", { error: result.error ?? "" }),
            });
            return;
          }
          setAnalysis(
            result.status === "running"
              ? { state: "running", step: "analyze", progress: result.progress ?? 0 }
              : { state: "running", step: "prepare", progress: 0 },
          );
        } catch (error) {
          // Un corte puntual del enlace no tira el análisis.
          failures += 1;
          if (controller.signal.aborted || separatorErrorKind(error) !== "network" || failures >= 20) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    } catch (error) {
      if (alive.current && !controller.signal.aborted) setAnalysis({ state: "fail", message: describeError(error) });
    }
  }

  // Mientras se eligen las pistas, la canción ya subida vive en el separador: que no
  // se apague (Modal) por estar unos minutos sin peticiones.
  const choosing = analysis.state === "done";
  useEffect(() => {
    if (!choosing) return;
    return holdSeparator(prefs.url, prefs.token);
  }, [choosing, prefs.url, prefs.token]);

  const selection = analysis.state === "done" && analysis.data.groups
    ? selectionFromChecks(analysis.data.groups, analysis.checks)
    : null;
  const chosenCount = selection ? selectionCount(selection) : 0;

  /** La separación sigue en segundo plano: la ventana se cierra y se puede
   * seguir usando LibreTracks; un aviso dice cuándo está lista. Antes se
   * comprueba la conexión: sin separador no se sube nada. */
  async function start() {
    if (!file) return;
    if (connection.state !== "ok" && !(await testConnection())) return;
    if (prefs.choose && (analysis.state !== "done" || !selection || chosenCount === 0)) return;
    if (prefs.flac === "ask" || prefs.mono === "ask") {
      // Lo de la vez anterior ya marcado, para responder con un clic.
      setAskFiles({ flac: lastFileChoice().flac, mono: lastFileChoice().mono, remember: false });
      return;
    }
    launch({ flac: prefs.flac === "yes", mono: prefs.mono === "yes" });
  }

  function launch(files: SeparatorFileChoice) {
    if (!file) return;
    const songTitle = title.trim() || titleFromFileName(file.name);
    if (prefs.choose) {
      if (analysis.state !== "done" || !selection || chosenCount === 0) return;
      useSeparatorJobs.getState().start(
        file.blob,
        file.name,
        songTitle,
        prefs,
        { analysisId: analysis.data.id, selection },
        files,
      );
    } else {
      useSeparatorJobs.getState().start(file.blob, file.name, songTitle, prefs, undefined, files);
    }
    onClose();
  }

  function confirmFiles() {
    if (!askFiles) return;
    const files = { flac: prefs.flac === "ask" ? askFiles.flac : prefs.flac === "yes",
      mono: prefs.mono === "ask" ? askFiles.mono : prefs.mono === "yes" };
    rememberFileChoice(files);
    if (askFiles.remember) {
      // Se guarda ya (la ventana se cierra enseguida al empezar).
      save(
        resolveSeparatorPrefs({
          ...prefs,
          ...(prefs.flac === "ask" ? { flac: files.flac ? "yes" : "no" } : {}),
          ...(prefs.mono === "ask" ? { mono: files.mono ? "yes" : "no" } : {}),
        }),
      );
    }
    setAskFiles(null);
    launch(files);
  }


  return (
    <div className="lt-modal-backdrop" onClick={onClose}>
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

        {phase.kind === "setup" && askFiles ? (
          <div className="lt-settings-modal-body lt-render-modal-body">
            <fieldset className="lt-render-section" aria-label={t("transport.separator.files.title")}>
              <legend className="lt-settings-field-label">{t("transport.separator.files.title")}</legend>
              {prefs.flac === "ask" ? (
                <FileQuestion
                  name="lt-separator-flac"
                  question={t("transport.separator.files.flacQuestion")}
                  hint={t("transport.separator.files.flacHint")}
                  yes={t("transport.separator.files.flacYes")}
                  no={t("transport.separator.files.flacNo")}
                  value={askFiles.flac}
                  onChange={(flac) => setAskFiles({ ...askFiles, flac })}
                />
              ) : null}
              {prefs.mono === "ask" ? (
                <FileQuestion
                  name="lt-separator-mono"
                  question={t("transport.separator.files.monoQuestion")}
                  hint={t("transport.separator.files.monoHint")}
                  yes={t("transport.separator.files.monoYes")}
                  no={t("transport.separator.files.monoNo")}
                  value={askFiles.mono}
                  onChange={(mono) => setAskFiles({ ...askFiles, mono })}
                />
              ) : null}
              <label className="lt-separator-choose-toggle">
                <input
                  type="checkbox"
                  checked={askFiles.remember}
                  onChange={(event) => setAskFiles({ ...askFiles, remember: event.target.checked })}
                />
                <span>{t("transport.separator.files.remember")}</span>
              </label>
            </fieldset>
          </div>
        ) : null}

        {phase.kind === "setup" && !askFiles ? (
          <div className="lt-settings-modal-body lt-render-modal-body">
            {phase.notice ? <p className="lt-render-notice">{phase.notice}</p> : null}

            <fieldset className="lt-render-section">
              <legend className="lt-settings-field-label">{t("transport.separator.server")}</legend>
              {/* Dos conexiones independientes: Modal (fija en la app, solo la clave) y Kaggle. */}
              <div className="lt-separator-server-choice" role="radiogroup" aria-label={t("transport.separator.server")}>
                <label className="lt-youtube-option">
                  <input
                    type="radio"
                    name="lt-separator-server"
                    checked={prefs.server === "modal"}
                    onChange={() => chooseServer("modal")}
                  />
                  <span>
                    <strong>{t("transport.separator.serverModal")}</strong>
                    <small>{t("transport.separator.modalHint")}</small>
                  </span>
                </label>
                <label className="lt-youtube-option">
                  <input
                    type="radio"
                    name="lt-separator-server"
                    checked={prefs.server === "kaggle"}
                    onChange={() => chooseServer("kaggle")}
                  />
                  <span>
                    <strong>{t("transport.separator.serverKaggle")}</strong>
                    <small>{t("transport.separator.kaggleHint")}</small>
                  </span>
                </label>
              </div>

              {prefs.server === "modal" ? (
                <>
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.token")}</span>
                  <input
                    type="password"
                    value={prefs.modalToken}
                    spellCheck={false}
                    placeholder={t("transport.separator.tokenPlaceholder")}
                    onChange={(event) => {
                      const value = event.target.value;
                      // Un enlace completo (el de un separador propio) pone dirección y clave.
                      if (/^https?:\/\//i.test(value.trim())) {
                        save(withModalKey(prefs, value));
                        setConnection({ state: "idle" });
                      } else {
                        update({ modalToken: value.trim() });
                      }
                    }}
                    onBlur={() => void testConnection()}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void testConnection();
                    }}
                  />
                </label>
              {prefs.server === "modal" && prefs.modalUrl ? (
                <p className="lt-render-hint">
                  {t("transport.separator.setup.ownInUse", { host: prefs.modalUrl.replace(/^https:\/\//, "") })}{" "}
                  <button
                    type="button"
                    className="lt-secondary-button"
                    onClick={() => {
                      save(withModalUrl(prefs, ""));
                      setConnection({ state: "idle" });
                    }}
                  >
                    {t("transport.separator.setup.useAppOne")}
                  </button>
                </p>
              ) : null}
              {prefs.server === "modal" && !isMobileApp ? (
                <div className="lt-render-track-tools">
                  <button type="button" className="lt-secondary-button" onClick={() => setSetupOpen(true)}>
                    {t("transport.separator.setup.button")}
                  </button>
                  <span className="lt-render-hint">{t("transport.separator.setup.buttonHint")}</span>
                </div>
              ) : null}
                </>
              ) : (
                <>
                  <div className="lt-render-track-tools">
                    <button
                      type="button"
                      className="lt-secondary-button"
                      onClick={() => void openUrl(SEPARATOR_KAGGLE_URL).catch(() => undefined)}
                    >
                      {t("transport.separator.openKaggle")}
                    </button>
                  </div>
                  <label className="lt-settings-field">
                    <span className="lt-settings-field-label">{t("transport.separator.kaggleLink")}</span>
                    <input
                      type="text"
                      value={address}
                      spellCheck={false}
                      placeholder="https://….trycloudflare.com/?token=…"
                      onChange={(event) => setAddress(event.target.value)}
                      onPaste={(event) => {
                        // Pegar el enlace del cuaderno basta: se guarda y se conecta solo.
                        const pasted = event.clipboardData.getData("text").trim();
                        if (!pasted) return;
                        event.preventDefault();
                        void testConnection(commitAddress(pasted));
                      }}
                      onBlur={() => {
                        const target = commitAddress();
                        if (target.url) void testConnection(target);
                      }}
                    />
                  </label>
                </>
              )}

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
              {connection.state === "testing" && connection.waking !== undefined ? (
                <p className="lt-render-hint" role="status">
                  {t("transport.separator.power.waking", { seconds: connection.waking })}
                </p>
              ) : null}
              {connection.state === "fail" ? <p className="lt-render-warning">{connection.message}</p> : null}
              {prefs.server === "modal" ? <SeparatorPowerButtons url={prefs.url} token={prefs.token} /> : null}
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
                  setFile(picked ? { blob: picked, name: picked.name } : null);
                  if (picked) setTitle(titleFromFileName(picked.name));
                  resetAnalysis();
                }}
              />
              <div className="lt-render-track-tools">
                <button type="button" className="lt-secondary-button" onClick={() => fileInputRef.current?.click()}>
                  {t("transport.separator.chooseFile")}
                </button>
                <span className="lt-render-hint">
                  {file
                    ? `${file.name} · ${(file.blob.size / 1048576).toFixed(1)} MB`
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
                    onChange={(event) => {
                      update({ mode: event.target.value as SeparatorPrefs["mode"] });
                      resetAnalysis();
                    }}
                  >
                    {SEPARATOR_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {t(`transport.separator.modes.${mode}`)}
                      </option>
                    ))}
                  </select>
                </label>
                {prefs.choose ? null : (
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
                )}
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.files.flacOption")}</span>
                  <select
                    value={prefs.flac}
                    onChange={(event) => update({ flac: event.target.value as SeparatorChoicePref })}
                  >
                    <option value="ask">{t("transport.separator.files.ask")}</option>
                    <option value="yes">{t("transport.separator.files.flacYes")}</option>
                    <option value="no">{t("transport.separator.files.flacNo")}</option>
                  </select>
                </label>
                <label className="lt-settings-field">
                  <span className="lt-settings-field-label">{t("transport.separator.files.monoOption")}</span>
                  <select
                    value={prefs.mono}
                    onChange={(event) => update({ mono: event.target.value as SeparatorChoicePref })}
                  >
                    <option value="ask">{t("transport.separator.files.ask")}</option>
                    <option value="yes">{t("transport.separator.files.monoYes")}</option>
                    <option value="no">{t("transport.separator.files.monoNo")}</option>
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
              <label className="lt-separator-choose-toggle">
                <input
                  type="checkbox"
                  checked={prefs.choose}
                  onChange={(event) => update({ choose: event.target.checked })}
                />
                <span>{t("transport.separator.chooseToggle")}</span>
              </label>
              <p className="lt-render-hint">
                {prefs.choose ? t("transport.separator.chooseHint") : t(`transport.separator.presetHints.${prefs.preset}`)}
              </p>
            </fieldset>

            {prefs.choose && analysis.state !== "idle" ? (
              <fieldset className="lt-render-section">
                <legend className="lt-settings-field-label">{t("transport.separator.choice.title")}</legend>
                {analysis.state === "running" ? <AnalysisProgress analysis={analysis} /> : null}
                {analysis.state === "fail" ? <p className="lt-render-warning">{analysis.message}</p> : null}
                {analysis.state === "done" && analysis.data.groups ? (
                  <SeparatorChoice
                    groups={analysis.data.groups}
                    checks={analysis.checks}
                    onChange={(checks) => setAnalysis({ ...analysis, checks })}
                  />
                ) : null}
              </fieldset>
            ) : null}
          </div>
        ) : null}

        {setupOpen ? (
          <ModalSetupDialog
            onClose={() => setSetupOpen(false)}
            onInstalled={(result) => {
              const next = withModalKey(withServer(prefs, "modal"), `${result.url}/?token=${encodeURIComponent(result.key)}`);
              save(withModalUrl(next, result.url));
              setConnection({ state: "idle" });
            }}
          />
        ) : null}

        <p className="lt-render-hint lt-separator-background-hint">{t("transport.separator.backgroundHint")}</p>

        <div className="lt-inline-actions lt-export-modal-actions">
          {phase.kind === "setup" && askFiles ? (
            <>
              <button type="button" className="lt-secondary-button" onClick={() => setAskFiles(null)}>
                {t("transport.separator.files.back")}
              </button>
              <button type="button" className="is-primary" onClick={confirmFiles}>
                {t("transport.separator.start")}
              </button>
            </>
          ) : null}
          {phase.kind === "setup" && !askFiles ? (
            <>
              <button type="button" className="lt-secondary-button" onClick={onClose}>
                {t("transport.separator.cancel")}
              </button>
              {prefs.choose && analysis.state !== "done" ? (
                <button
                  type="button"
                  className="is-primary"
                  disabled={!file || connection.state === "testing" || analysis.state === "running"}
                  onClick={() => void analyze()}
                >
                  {t(analysis.state === "running" ? "transport.separator.analyzingShort" : "transport.separator.analyze")}
                </button>
              ) : (
                <button
                  type="button"
                  className="is-primary"
                  disabled={!file || connection.state === "testing" || (prefs.choose && chosenCount === 0)}
                  onClick={() => void start()}
                >
                  {prefs.choose
                    ? t("transport.separator.startSelected", { count: chosenCount })
                    : t("transport.separator.start")}
                </button>
              )}
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}

/** Una de las dos preguntas antes de separar: Sí / No, cada una por su lado. */
function FileQuestion({
  name,
  question,
  hint,
  yes,
  no,
  value,
  onChange,
}: {
  name: string;
  question: string;
  hint: string;
  yes: string;
  no: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="lt-separator-file-question" role="radiogroup" aria-label={question}>
      <p className="lt-settings-field-label">{question}</p>
      <p className="lt-render-hint">{hint}</p>
      <label className="lt-youtube-option">
        <input type="radio" name={name} checked={value} onChange={() => onChange(true)} />
        <span>
          <strong>{yes}</strong>
        </span>
      </label>
      <label className="lt-youtube-option">
        <input type="radio" name={name} checked={!value} onChange={() => onChange(false)} />
        <span>
          <strong>{no}</strong>
        </span>
      </label>
    </div>
  );
}

const LAST_FILE_CHOICE_KEY = "libretracks.separator.lastFiles";

/** La respuesta de la vez anterior (para dejarla marcada); FLAC sí y mono no si no hay. */
function lastFileChoice(): SeparatorFileChoice {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_FILE_CHOICE_KEY) ?? "null") as Partial<SeparatorFileChoice> | null;
    return { flac: raw?.flac !== false, mono: raw?.mono === true };
  } catch {
    return { flac: true, mono: false };
  }
}

function rememberFileChoice(choice: SeparatorFileChoice) {
  try {
    localStorage.setItem(LAST_FILE_CHOICE_KEY, JSON.stringify(choice));
  } catch {
    // sin almacenamiento: la próxima vez parte de FLAC sí, mono no
  }
}

const MB = 1024 * 1024;

/** Paso del análisis con su barra: subida (con MB), preparación y análisis. */
function AnalysisProgress({ analysis }: { analysis: Extract<Analysis, { state: "running" }> }) {
  const { t } = useTranslation();
  const percent = Math.round(analysis.progress * 100);
  const label =
    analysis.step === "upload"
      ? analysis.sent !== undefined && analysis.total
        ? t("transport.separator.analysisSteps.uploadingSize", {
            percent,
            sent: (analysis.sent / MB).toFixed(0),
            total: (analysis.total / MB).toFixed(0),
          })
        : t("transport.separator.analysisSteps.uploading", { percent })
      : analysis.step === "prepare"
        ? t("transport.separator.analysisSteps.preparing")
        : t("transport.separator.analyzing", { percent });
  // Al preparar no hay porcentaje: barra llena y tenue con brillo, sin inventar un número.
  const width = analysis.step === "prepare" ? 100 : Math.max(3, percent);
  return (
    <div className="lt-separator-progress" aria-live="polite">
      <p className="lt-render-status">
        {t("transport.separator.analysisSteps.step", { step: analysis.step === "upload" ? 1 : 2 })}
        {label}
      </p>
      <div
        className={`lt-render-progress${analysis.step === "prepare" ? " is-indeterminate" : ""}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={analysis.step === "prepare" ? undefined : percent}
      >
        <div className="lt-render-progress-fill" style={{ width: `${width}%` }} />
      </div>
      {analysis.retry ? (
        <p className="lt-render-hint">{t("transport.separator.analysisSteps.retrying", { attempt: analysis.retry, total: 3 })}</p>
      ) : analysis.step === "upload" ? (
        <p className="lt-render-hint">{t("transport.separator.analysisSteps.uploadHint")}</p>
      ) : analysis.step === "prepare" ? (
        <p className="lt-render-hint">{t("transport.separator.analysisSteps.preparingHint")}</p>
      ) : null}
    </div>
  );
}
