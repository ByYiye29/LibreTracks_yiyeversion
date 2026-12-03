import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";

import {
  SeparatorClient,
  type SeparatorInfo,
} from "./separatorClient";
import {
  DEFAULT_SEPARATOR_URL,
  SEPARATOR_MODES,
  SEPARATOR_PRESETS,
  errorMessage,
  isColabAddress,
  parseSeparatorAddress,
  readSeparatorPrefs,
  separatorErrorKind,
  titleFromFileName,
  writeSeparatorPrefs,
  type SeparatorPrefs,
} from "./separatorFlow";
import { resumeSeparations, useSeparatorJobs } from "./separatorJobs";
import { useSeparatorStore } from "./separatorStore";

/** Cuaderno de Google Colab que arranca el separador gratis, con GPU. */
export const SEPARATOR_COLAB_URL =
  "https://colab.research.google.com/github/ByYiye29/separador_secuencias_xyiye/blob/main/colab/Separador_Colab.ipynb";

/** El mismo cuaderno abierto en Kaggle (GPU gratis unas 30 h por semana). */
export const SEPARATOR_KAGGLE_URL =
  "https://www.kaggle.com/kernels/welcome?src=https://github.com/ByYiye29/separador_secuencias_xyiye/blob/main/colab/Separador_Colab.ipynb";


type Phase = { kind: "setup"; notice: string | null };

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
  const [address, setAddress] = useState(prefs.url);
  // La canción que llega de fuera (YouTube…) ya viene elegida.
  const [initialSong] = useState(() => useSeparatorStore.getState().takePending());
  const [file, setFile] = useState<{ blob: Blob; name: string } | null>(() =>
    initialSong ? { blob: initialSong.file, name: initialSong.fileName } : null,
  );
  const [title, setTitle] = useState(initialSong?.title ?? "");
  const [phase] = useState<Phase>({ kind: "setup", notice: null });
  const [connection, setConnection] = useState<Connection>({ state: "idle" });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);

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

  async function testConnection(target: { url: string; token: string } = prefs): Promise<boolean> {
    setConnection({ state: "testing" });
    try {
      const info = await new SeparatorClient(target.url, target.token || undefined).info();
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
    if (initialSong || prefs.url !== DEFAULT_SEPARATOR_URL || prefs.token) void testConnection();
    // solo al abrir la ventana
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** La separación sigue en segundo plano: la ventana se cierra y se puede
   * seguir usando LibreTracks; un aviso dice cuándo está lista. Antes se
   * comprueba la conexión: sin separador no se sube nada. */
  async function start() {
    if (!file) return;
    if (connection.state !== "ok" && !(await testConnection())) return;
    useSeparatorJobs.getState().start(file.blob, file.name, title.trim() || titleFromFileName(file.name), prefs);
    onClose();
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

        {phase.kind === "setup" ? (
          <div className="lt-settings-modal-body lt-render-modal-body">
            {phase.notice ? <p className="lt-render-notice">{phase.notice}</p> : null}

            <fieldset className="lt-render-section">
              <legend className="lt-settings-field-label">{t("transport.separator.server")}</legend>
              <p className="lt-render-hint">
                {t("transport.separator.colabHint")}{" "}
              </p>
              <div className="lt-render-track-tools">
                <button
                  type="button"
                  className="lt-secondary-button"
                  onClick={() => void openUrl(SEPARATOR_COLAB_URL).catch(() => undefined)}
                >
                  {t("transport.separator.openColab")}
                </button>
                <button
                  type="button"
                  className="lt-secondary-button"
                  onClick={() => void openUrl(SEPARATOR_KAGGLE_URL).catch(() => undefined)}
                >
                  {t("transport.separator.openKaggle")}
                </button>
              </div>
              <p className="lt-render-hint">{t("transport.separator.kaggleHint")}</p>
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
                  setFile(picked ? { blob: picked, name: picked.name } : null);
                  if (picked) setTitle(titleFromFileName(picked.name));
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

        <p className="lt-render-hint lt-separator-background-hint">{t("transport.separator.backgroundHint")}</p>

        <div className="lt-inline-actions lt-export-modal-actions">
          {phase.kind === "setup" ? (
            <>
              <button type="button" className="lt-secondary-button" onClick={onClose}>
                {t("transport.separator.cancel")}
              </button>
              <button
                type="button"
                className="is-primary"
                disabled={!file || connection.state === "testing"}
                onClick={() => void start()}
              >
                {t("transport.separator.start")}
              </button>
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
