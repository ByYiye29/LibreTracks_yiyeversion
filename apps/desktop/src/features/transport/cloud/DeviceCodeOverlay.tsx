import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  cancelCloudSignIn,
  listenToCloudDeviceCode,
  type CloudDeviceCodeEvent,
} from "@libretracks/shared/desktopApi";

/**
 * While a Google device sign-in waits: the code to type at google.com/device.
 * The browser opens on its own; the code is also selectable and copyable for
 * approving it from another device.
 */
export function DeviceCodeOverlay() {
  const { t } = useTranslation();
  const [code, setCode] = useState<CloudDeviceCodeEvent>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let stop: (() => void) | null = null;
    let disposed = false;
    void listenToCloudDeviceCode((next) => {
      setCode(next);
      setCopied(false);
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  if (!code) return null;

  const copy = () => {
    void navigator.clipboard
      ?.writeText(code.userCode)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };

  return (
    <div className="lt-modal-backdrop">
      <section
        className="lt-settings-modal lt-cloud-device-code"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lt-cloud-device-code-title"
      >
        <header className="lt-settings-modal-header">
          <div>
            <span className="lt-settings-modal-eyebrow">Google Drive</span>
            <h2 id="lt-cloud-device-code-title">
              {t("transport.cloud.deviceCode.title", { defaultValue: "Autoriza este equipo" })}
            </h2>
          </div>
        </header>
        <div className="lt-settings-modal-body">
          <p className="lt-cloud-note">
            {t("transport.cloud.deviceCode.explain", {
              defaultValue:
                "Abre la página de Google (se abrió en tu navegador), inicia sesión y escribe este código:",
            })}
          </p>
          <p className="lt-cloud-device-code-value" aria-live="polite">
            {code.userCode}
          </p>
          <div className="lt-cloud-google-client-actions">
            <button type="button" className="lt-ghost-button" onClick={copy}>
              {copied
                ? t("transport.cloud.deviceCode.copied", { defaultValue: "Copiado" })
                : t("transport.cloud.deviceCode.copy", { defaultValue: "Copiar código" })}
            </button>
            <a className="lt-ghost-button" href={code.verificationUrl} target="_blank" rel="noreferrer">
              {code.verificationUrl.replace(/^https?:\/\//, "")}
            </a>
            <button type="button" className="lt-link-button" onClick={() => void cancelCloudSignIn()}>
              {t("common.cancel", { defaultValue: "Cancelar" })}
            </button>
          </div>
          <p className="lt-cloud-note">
            {t("transport.cloud.deviceCode.wait", {
              defaultValue: "Esta ventana se cierra sola cuando Google confirme.",
            })}
          </p>
        </div>
      </section>
    </div>
  );
}
