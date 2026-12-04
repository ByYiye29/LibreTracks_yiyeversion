import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  getGoogleCloudClient,
  setGoogleCloudClient,
  type GoogleClientInfo,
  type GoogleClientKind,
} from "@libretracks/shared/desktopApi";
import { useCloudStore } from "./cloudStore";

/**
 * Google Drive with the user's own OAuth client.
 *
 * The built-in client belongs to the upstream project and this build may not
 * carry its secret. Here the user pastes a client from their own Google Cloud
 * project. The recommended type, «TVs y dispositivos de entrada limitada»,
 * signs in with a code and works the same on Windows, macOS, Android, iPhone
 * and iPad; using the SAME client on every device is what lets a project
 * exported on the computer open on the phone (Drive only shows each project
 * the files it created).
 */
export function GoogleClientSetup() {
  const { t } = useTranslation();
  const refreshStatus = useCloudStore((state) => state.refreshStatus);
  const [info, setInfo] = useState<GoogleClientInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [kind, setKind] = useState<GoogleClientKind>("device");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void getGoogleCloudClient()
      .then((next) => {
        setInfo(next);
        if (!next.configured) setOpen(true);
        setClientId(next.customClientId ?? "");
        setKind(next.mobile ? "device" : (next.customClientKind ?? "device"));
      })
      .catch(() => setInfo(null));
  }, []);

  if (!info) return null;

  const save = async (id: string, secret: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await setGoogleCloudClient(id, secret, kind);
      setInfo(next);
      setClientSecret("");
      if (next.configured) setOpen(false);
      await refreshStatus();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="lt-cloud-google-client">
      {!open ? (
        <button type="button" className="lt-link-button" onClick={() => setOpen(true)}>
          {info.customClientId
            ? t("transport.cloud.googleClient.change", { defaultValue: "Cambiar mi cliente de Google" })
            : t("transport.cloud.googleClient.use", {
                defaultValue: "Configurar mi cliente de Google (PC, Android, iPhone y iPad)",
              })}
        </button>
      ) : (
        <form
          className="lt-cloud-google-client-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save(clientId, clientSecret);
          }}
        >
          <strong>
            {t("transport.cloud.googleClient.title", { defaultValue: "Tu cliente de Google Drive" })}
          </strong>
          <ol>
            <li>
              {t("transport.cloud.googleClient.step1", {
                defaultValue:
                  "Entra a console.cloud.google.com, crea un proyecto y activa «Google Drive API».",
              })}
            </li>
            <li>
              {t("transport.cloud.googleClient.step2", {
                defaultValue:
                  "En «Pantalla de consentimiento de OAuth» elige Externo y luego pulsa «Publicar app» (así la sesión no caduca a los 7 días; no requiere verificación).",
              })}
            </li>
            <li>
              {kind === "device"
                ? t("transport.cloud.googleClient.step3device", {
                    defaultValue:
                      "En «Credenciales» → «Crear credenciales» → «ID de cliente de OAuth» → tipo «TVs y dispositivos de entrada limitada».",
                  })
                : t("transport.cloud.googleClient.step3", {
                    defaultValue:
                      "En «Credenciales» → «Crear credenciales» → «ID de cliente de OAuth» → tipo «App de escritorio».",
                  })}
            </li>
            <li>
              {t("transport.cloud.googleClient.step4", {
                defaultValue: "Copia aquí el ID de cliente y el secreto, guarda y pulsa «Conectar con Google Drive».",
              })}
            </li>
            {kind === "device" ? (
              <li>
                {t("transport.cloud.googleClient.step5", {
                  defaultValue:
                    "Pon el MISMO ID y secreto en la computadora, el Android, el iPhone y el iPad: así todos ven los mismos proyectos en tu Drive. Al conectar verás un código que escribes en google.com/device.",
                })}
              </li>
            ) : null}
          </ol>
          {info.mobile ? null : (
            <div className="lt-cloud-google-client-kind" role="radiogroup">
              <label>
                <input
                  type="radio"
                  name="lt-google-client-kind"
                  checked={kind === "device"}
                  onChange={() => setKind("device")}
                />
                <span>
                  {t("transport.cloud.googleClient.kindDevice", {
                    defaultValue: "TVs y dispositivos (recomendado: funciona en todos tus equipos)",
                  })}
                </span>
              </label>
              <label>
                <input
                  type="radio"
                  name="lt-google-client-kind"
                  checked={kind === "desktop"}
                  onChange={() => setKind("desktop")}
                />
                <span>
                  {t("transport.cloud.googleClient.kindDesktop", {
                    defaultValue: "App de escritorio (solo Windows y Mac)",
                  })}
                </span>
              </label>
            </div>
          )}
          <label>
            <span>{t("transport.cloud.googleClient.id", { defaultValue: "ID de cliente" })}</span>
            <input
              type="text"
              value={clientId}
              placeholder="123…apps.googleusercontent.com"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setClientId(event.target.value)}
            />
          </label>
          <label>
            <span>{t("transport.cloud.googleClient.secret", { defaultValue: "Secreto del cliente" })}</span>
            <input
              type="password"
              value={clientSecret}
              placeholder="GOCSPX-…"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setClientSecret(event.target.value)}
            />
          </label>
          {error ? <p className="lt-cloud-error" role="alert">{error}</p> : null}
          <div className="lt-cloud-google-client-actions">
            <button
              type="submit"
              className="lt-ghost-button"
              disabled={busy || !clientId.trim() || !clientSecret.trim()}
            >
              {t("transport.cloud.googleClient.save", { defaultValue: "Guardar" })}
            </button>
            {info.customClientId ? (
              <button type="button" className="lt-link-button" disabled={busy} onClick={() => void save("", "")}>
                {t("transport.cloud.googleClient.remove", { defaultValue: "Quitar mi cliente" })}
              </button>
            ) : null}
            {info.configured ? (
              <button type="button" className="lt-link-button" onClick={() => setOpen(false)}>
                {t("common.cancel", { defaultValue: "Cancelar" })}
              </button>
            ) : null}
          </div>
        </form>
      )}
    </li>
  );
}
