import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  KEEP_ON_MINUTES,
  isModalAddress,
  keepSeparatorOn,
  stopSeparator,
  useSeparatorPower,
  wakeSeparator,
} from "./separatorPower";

type Status =
  | { kind: "unknown" }
  | { kind: "waking"; seconds: number }
  | { kind: "on"; device: string }
  | { kind: "stopping" }
  | { kind: "busy" }
  | { kind: "fail" };

/**
 * Encender y apagar a mano el separador de Modal (además de lo automático): se
 * enciende solo con la primera petición y se apaga al terminar, pero aquí se puede
 * encender antes (para no esperar al separar) o apagar en cuanto se quiera. En
 * Kaggle o en casa no aparece: allí no se paga por minuto.
 */
export function SeparatorPowerButtons({ url, token }: { url: string; token: string }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status>({ kind: "unknown" });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  if (!isModalAddress(url)) return null;

  const turnOn = async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setStatus({ kind: "waking", seconds: 0 });
    try {
      const info = await wakeSeparator(url, token, (seconds) => setStatus({ kind: "waking", seconds }), controller.signal);
      if (!controller.signal.aborted) setStatus({ kind: "on", device: info.device });
    } catch {
      if (!controller.signal.aborted) setStatus({ kind: "fail" });
    }
  };

  const turnOff = async () => {
    abort.current?.abort();
    const result = await stopSeparator(url, token);
    setStatus(result === "stopping" || result === "always_on" ? { kind: "stopping" } : result === "busy" ? { kind: "busy" } : { kind: "fail" });
  };

  const text =
    status.kind === "waking"
      ? t("transport.separator.power.waking", { seconds: status.seconds })
      : status.kind === "on"
        ? t("transport.separator.power.on", { device: status.device })
        : status.kind === "stopping"
          ? t("transport.separator.power.off")
          : status.kind === "busy"
            ? t("transport.separator.power.busy")
            : status.kind === "fail"
              ? t("transport.separator.power.fail")
              : t("transport.separator.power.hint");

  return (
    <div className="lt-separator-power">
      <div className="lt-separator-power-buttons">
        <button
          type="button"
          className="lt-secondary-button"
          disabled={status.kind === "waking"}
          onClick={() => void turnOn()}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            power_settings_new
          </span>
          {t("transport.separator.power.turnOn")}
        </button>
        <button type="button" className="lt-secondary-button" onClick={() => void turnOff()}>
          <span className="material-symbols-outlined" aria-hidden="true">
            power_off
          </span>
          {t("transport.separator.power.turnOff")}
        </button>
      </div>
      <span className="lt-render-hint" role="status">
        {text}
      </span>
    </div>
  );
}

/** «El separador quedó libre: ¿apagarlo?» (después de descargar la canción o el anuncio). */
export function SeparatorIdlePrompt() {
  const { t } = useTranslation();
  const idle = useSeparatorPower((state) => state.idle);
  if (!idle) return null;
  return (
    <div className="lt-separator-notice is-ready lt-separator-idle" role="status">
      <span>{t("transport.separator.power.idleQuestion")}</span>
      <button
        type="button"
        className="lt-secondary-button is-primary"
        onClick={() => void stopSeparator(idle.url, idle.token)}
      >
        {t("transport.separator.power.turnOff")}
      </button>
      <button type="button" className="lt-secondary-button" onClick={() => keepSeparatorOn(idle.url, idle.token)}>
        {t("transport.separator.power.keepOn", { minutes: KEEP_ON_MINUTES })}
      </button>
    </div>
  );
}
