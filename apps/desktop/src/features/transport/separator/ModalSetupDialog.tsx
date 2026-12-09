import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";

import {
  listenToModalSetupProgress,
  modalSetupCancel,
  modalSetupKey,
  modalSetupKeys,
  modalSetupRun,
  type ModalKey,
  type ModalSetupProgress,
  type ModalSetupResult,
} from "../desktopApi";
import { separatorShareLink } from "./separatorFlow";

/**
 * «Instalar o actualizar mi separador en Modal»: lo que antes se hacía con
 * comandos en la Terminal, con un botón. Abre Modal en el navegador para crear
 * la cuenta o iniciar sesión, instala lo necesario, baja los modelos, publica el
 * separador en ESA cuenta (la tuya, o la de un amigo en su computadora: gasta
 * sus créditos) y deja la dirección y la clave puestas en LibreTracks.
 */
const STAGES: ModalSetupProgress["stage"][] = ["tools", "source", "login", "keys", "models", "deploy"];

type Phase =
  | { kind: "intro" }
  | { kind: "running" }
  | { kind: "done"; result: ModalSetupResult }
  | { kind: "error"; message: string };

export function ModalSetupDialog({
  onClose,
  onInstalled,
}: {
  onClose: () => void;
  onInstalled: (result: ModalSetupResult) => void;
}) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>({ kind: "intro" });
  const [stage, setStage] = useState<ModalSetupProgress["stage"]>("tools");
  const [percent, setPercent] = useState(-1);
  const [lines, setLines] = useState<string[]>([]);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const run = async () => {
    setPhase({ kind: "running" });
    setLines([]);
    setLoginUrl(null);
    const stop = await listenToModalSetupProgress((event) => {
      if (!alive.current) return;
      setStage(event.stage);
      setPercent(event.percent);
      if (event.loginUrl) setLoginUrl(event.loginUrl);
      if (event.line) setLines((current) => [...current.slice(-7), event.line as string]);
    }).catch(() => null);
    try {
      const result = await modalSetupRun();
      if (!alive.current) return;
      onInstalled(result);
      setPhase({ kind: "done", result });
    } catch (error) {
      if (!alive.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setPhase({ kind: "error", message });
    } finally {
      stop?.();
    }
  };

  const running = phase.kind === "running";
  const stageIndex = STAGES.indexOf(stage);

  return (
    <div className="lt-modal-backdrop" onClick={running ? undefined : onClose}>
      <section
        className="lt-settings-modal lt-export-modal lt-render-modal lt-modal-setup"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lt-modal-setup-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="lt-settings-modal-header">
          <div>
            <span className="lt-settings-modal-eyebrow">{t("transport.separator.eyebrow")}</span>
            <h2 id="lt-modal-setup-title">{t("transport.separator.setup.title")}</h2>
            <p>{t("transport.separator.setup.intro")}</p>
          </div>
        </header>

        <div className="lt-settings-modal-body lt-render-modal-body">
          {phase.kind === "intro" ? (
            <ul className="lt-render-hint lt-modal-setup-notes">
              <li>{t("transport.separator.setup.noteAccount")}</li>
              <li>{t("transport.separator.setup.noteCredits")}</li>
              <li>{t("transport.separator.setup.noteTime")}</li>
              <li>{t("transport.separator.setup.noteFriends")}</li>
            </ul>
          ) : null}

          {phase.kind !== "intro" ? (
            <ol className="lt-modal-setup-steps">
              {STAGES.map((one, index) => {
                const state =
                  phase.kind === "done" || index < stageIndex
                    ? "done"
                    : index === stageIndex && running
                      ? "running"
                      : index === stageIndex && phase.kind === "error"
                        ? "error"
                        : "pending";
                return (
                  <li key={one} className={`is-${state}`}>
                    <span aria-hidden="true">
                      {state === "done" ? "✓" : state === "running" ? "…" : state === "error" ? "✕" : "·"}
                    </span>{" "}
                    {t(`transport.separator.setup.stages.${one}`)}
                    {state === "running" && percent >= 0 ? ` (${Math.round(percent)} %)` : ""}
                  </li>
                );
              })}
            </ol>
          ) : null}

          {running && stage === "login" ? (
            <div className="lt-render-notice" role="status">
              <p>{t("transport.separator.setup.loginHint")}</p>
              {loginUrl ? (
                <button
                  type="button"
                  className="lt-secondary-button"
                  onClick={() => void openUrl(loginUrl).catch(() => undefined)}
                >
                  {t("transport.separator.setup.openLogin")}
                </button>
              ) : null}
            </div>
          ) : null}
          {running && stage === "models" ? (
            <p className="lt-render-hint">{t("transport.separator.setup.modelsHint")}</p>
          ) : null}

          {running || phase.kind === "error" ? (
            <pre className="lt-modal-setup-log" aria-live="polite">
              {lines.join("\n")}
            </pre>
          ) : null}

          {phase.kind === "error" ? (
            <p className="lt-render-warning">
              {t("transport.separator.setup.failed", { error: phase.message })}
            </p>
          ) : null}

          {phase.kind === "done" ? <SetupDone result={phase.result} /> : null}
        </div>

        <div className="lt-inline-actions lt-export-modal-actions">
          {running ? (
            <button type="button" className="lt-secondary-button" onClick={() => void modalSetupCancel()}>
              {t("transport.separator.setup.cancel")}
            </button>
          ) : (
            <button type="button" className="lt-secondary-button" onClick={onClose}>
              {t(phase.kind === "done" ? "transport.separator.setup.close" : "transport.separator.cancel")}
            </button>
          )}
          {phase.kind === "intro" || phase.kind === "error" ? (
            <button type="button" className="is-primary" onClick={() => void run()}>
              {t(phase.kind === "error" ? "transport.separator.setup.retry" : "transport.separator.setup.start")}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

/** Listo: el enlace para el celular y las claves de cada persona. */
function SetupDone({ result }: { result: ModalSetupResult }) {
  const { t } = useTranslation();
  const [keys, setKeys] = useState<ModalKey[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    void modalSetupKeys()
      .then(setKeys)
      .catch(() => undefined);
  }, []);

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => setCopied(text));
  };

  const change = async (who: string, remove: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setKeys(await modalSetupKey(who, remove));
      if (!remove) setName("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const myLink = separatorShareLink(result.url, result.key);
  return (
    <div className="lt-modal-setup-done">
      <p className="lt-render-status">{t("transport.separator.setup.done")}</p>
      <p className="lt-render-hint">{t("transport.separator.setup.phoneHint")}</p>
      <div className="lt-render-track-tools">
        <code className="lt-modal-setup-link">{myLink}</code>
        <button type="button" className="lt-secondary-button" onClick={() => copy(myLink)}>
          {t(copied === myLink ? "transport.separator.setup.copied" : "transport.separator.setup.copy")}
        </button>
      </div>

      <fieldset className="lt-render-section">
        <legend className="lt-settings-field-label">{t("transport.separator.setup.keysTitle")}</legend>
        <p className="lt-render-hint">{t("transport.separator.setup.keysHint")}</p>
        <ul className="lt-render-track-list">
          {keys.map((one) => {
            const link = separatorShareLink(result.url, one.key);
            return (
              <li key={one.name}>
                <strong>{one.name}</strong> <code>{one.key}</code>{" "}
                <button type="button" className="lt-secondary-button" onClick={() => copy(link)}>
                  {t(copied === link ? "transport.separator.setup.copied" : "transport.separator.setup.copyLink")}
                </button>{" "}
                {keys.length > 1 ? (
                  <button
                    type="button"
                    className="lt-secondary-button"
                    disabled={busy}
                    onClick={() => void change(one.name, true)}
                  >
                    {t("transport.separator.setup.removeKey")}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
        <div className="lt-render-track-tools">
          <input
            type="text"
            value={name}
            placeholder={t("transport.separator.setup.namePlaceholder")}
            onChange={(event) => setName(event.target.value)}
          />
          <button
            type="button"
            className="lt-secondary-button"
            disabled={busy || !name.trim()}
            onClick={() => void change(name, false)}
          >
            {t("transport.separator.setup.addKey")}
          </button>
        </div>
        {error ? <p className="lt-render-warning">{error}</p> : null}
      </fieldset>
    </div>
  );
}
