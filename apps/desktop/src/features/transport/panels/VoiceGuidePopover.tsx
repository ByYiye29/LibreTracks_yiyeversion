import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NetworkControls } from "../../network/NetworkControls";
import { useNetworkPermissions } from "../../network/useNetworkPermissions";

import {
  VOICE_GUIDE_COUNT_STYLES,
  isVoiceGuideCountStyle,
  type AppSettings,
} from "@libretracks/shared/models";
import {
  AUX_FADER_SCALE,
  formatGainDb,
  gainToPosition,
  positionToGain,
} from "@libretracks/shared/faderScale";
import { PopoverShell } from "./PopoverShell";
import { voiceGuideCountStyleLabel } from "../songs/songCountStyle";
import { useMidiMappable } from "../midi/MidiMappable";
import { useSongStore } from "../songStore";
import {
  guideJumpsOnlyActive,
  regionsMissingGuide,
  useGuideTrackPromptStore,
} from "../voiceGuide/guideTrackPrompt";
import { useCustomCuesStore } from "../voiceGuide/customCuesStore";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AI_CUE_MAX_CHARS,
  AiCueError,
  VOICE_AI_KAGGLE_URL,
  createAiVoiceCue,
  saveAiCueConnection,
  testAiCueConnection,
  type AiCueConnection,
} from "../voiceGuide/aiCues";
import { readSeparatorPrefs } from "../separator/separatorFlow";
import { SeparatorPowerButtons } from "../separator/SeparatorPowerControls";

type RouteOption = { value: string; label: string };

type Props = {
  open: boolean;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  settings: AppSettings;
  /** Base audio routing options; a "Monitor" entry is prepended internally. */
  routeOptions: RouteOption[];
  onClose: () => void;
  onChange: (patch: Partial<AppSettings>) => void;
  onVolumeDraftChange: (volume: number) => void;
  onCommitVolume: (volume: number) => void;
};

type ControlsProps = Omit<Props, "open" | "anchorRef" | "onClose">;

/** Anuncios personalizados: cuántos hay en la carpeta, abrirla para meter WAV,
 * actualizar la lista (y el banco de voces) sin reiniciar y crear uno con IA. */
function CustomCuesField({ language }: { language: string }) {
  const { t } = useTranslation();
  const cues = useCustomCuesStore((state) => state.cues);
  const refresh = useCustomCuesStore((state) => state.refresh);
  const openFolder = useCustomCuesStore((state) => state.openFolder);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const own = cues.filter((cue) => !cue.ai).length;
  const ai = cues.length - own;
  return (
    <div className="lt-pads-field lt-voice-guide-custom-cues">
      <span className="lt-pads-field-label">
        {t("transport.customCues.count", { count: own })}
        {ai ? ` · ${t("transport.aiCues.count", { count: ai })}` : ""}
      </span>
      <span className="lt-voice-guide-custom-cues-hint">{t("transport.customCues.hint")}</span>
      <div className="lt-voice-guide-custom-cues-actions">
        <button type="button" className="lt-pads-manage-btn" onClick={() => void openFolder()}>
          {t("transport.customCues.openFolder")}
        </button>
        <button type="button" className="lt-pads-manage-btn" onClick={() => void refresh()}>
          {t("transport.customCues.refresh")}
        </button>
      </div>
      {creating ? (
        <AiCueCreator language={language} onClose={() => setCreating(false)} />
      ) : (
        <button
          type="button"
          className="lt-pads-manage-btn lt-voice-guide-ai-create"
          onClick={() => setCreating(true)}
        >
          <span className="material-symbols-outlined" aria-hidden="true">
            add
          </span>
          {t("transport.aiCues.create")}
        </button>
      )}
    </div>
  );
}

/** El cuaderno de Kaggle que crea los anuncios, aquí mismo: abrirlo, pegar su enlace
 * (el del paso 6, «📋 Copiar enlace») y ver si responde. Es la misma conexión que usa
 * «Separar canción en pistas». */
function AiCueConnectionField() {
  const { t } = useTranslation();
  const [server, setServer] = useState(() => readSeparatorPrefs().server);
  const [key, setKey] = useState(() => readSeparatorPrefs().modalToken);
  const [link, setLink] = useState(() => {
    const prefs = readSeparatorPrefs();
    return prefs.kaggleUrl ? `${prefs.kaggleUrl}${prefs.kaggleToken ? `/?token=${prefs.kaggleToken}` : ""}` : "";
  });
  const [status, setStatus] = useState<AiCueConnection | "testing" | "needKey" | "needLink" | null>(null);
  const [waking, setWaking] = useState<number | null>(null);
  const [saved, setSaved] = useState(() => readSeparatorPrefs());
  const alive = useRef(true);

  const test = async (which: typeof server = server, value: string = which === "modal" ? key : link) => {
    const target = saveAiCueConnection(which, value);
    setSaved(readSeparatorPrefs());
    // Modal sin clave o Kaggle sin enlace: se pide en vez de intentar (no enciende nada).
    if (which === "modal" && !target.token) return setStatus("needKey");
    if (which === "kaggle" && !target.url) return setStatus("needLink");
    setStatus("testing");
    setWaking(null);
    const result = await testAiCueConnection((seconds) => {
      if (alive.current) setWaking(seconds);
    });
    if (alive.current) {
      setWaking(null);
      setStatus(result);
    }
  };

  useEffect(() => {
    alive.current = true;
    // Con la conexión ya puesta, se ve al momento si responde (y se va encendiendo).
    if (server === "modal" ? key.trim() : link.trim()) void test();
    return () => {
      alive.current = false;
    };
    // solo al abrir
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (which: typeof server) => {
    setServer(which);
    setStatus(null);
    void test(which);
  };

  return (
    <div className="lt-voice-guide-ai-connection">
      <span className="lt-pads-field-label">{t("transport.aiCues.notebook")}</span>
      <div className="lt-voice-guide-custom-cues-actions" role="radiogroup" aria-label={t("transport.separator.server")}>
        <label className="lt-pads-toggle">
          <input type="radio" name="lt-ai-cue-server" checked={server === "modal"} onChange={() => choose("modal")} />
          <span>{t("transport.separator.serverModal")}</span>
        </label>
        <label className="lt-pads-toggle">
          <input type="radio" name="lt-ai-cue-server" checked={server === "kaggle"} onChange={() => choose("kaggle")} />
          <span>{t("transport.separator.serverKaggle")}</span>
        </label>
      </div>
      {server === "modal" ? (
        <>
          <label className="lt-pads-field-label" htmlFor="lt-ai-cue-key">
            {t("transport.separator.token")}
          </label>
          <input
            id="lt-ai-cue-key"
            className="lt-pads-select"
            type="password"
            spellCheck={false}
            value={key}
            placeholder={t("transport.separator.tokenPlaceholder")}
            onChange={(event) => setKey(event.target.value)}
            onBlur={() => void test("modal", key)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void test("modal", key);
            }}
          />
        </>
      ) : (
        <>
          <button
            type="button"
            className="lt-pads-manage-btn"
            onClick={() => void openUrl(VOICE_AI_KAGGLE_URL).catch(() => undefined)}
          >
            {t("transport.aiCues.openKaggle")}
          </button>
          <label className="lt-pads-field-label" htmlFor="lt-ai-cue-link">
            {t("transport.separator.kaggleLink")}
          </label>
          <input
            id="lt-ai-cue-link"
            className="lt-pads-select"
            type="text"
            spellCheck={false}
            value={link}
            placeholder="https://….trycloudflare.com/?token=…"
            onChange={(event) => setLink(event.target.value)}
            onPaste={(event) => {
              // Pegar el enlace basta: se guarda y se prueba solo.
              const pasted = event.clipboardData.getData("text").trim();
              if (!pasted) return;
              event.preventDefault();
              setLink(pasted);
              void test("kaggle", pasted);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") void test("kaggle", link);
            }}
          />
        </>
      )}
      <div className="lt-voice-guide-custom-cues-actions">
        <button
          type="button"
          className="lt-pads-manage-btn"
          disabled={status === "testing"}
          onClick={() => void test()}
        >
          {t(status === "testing" ? "transport.aiCues.testing" : "transport.aiCues.test")}
        </button>
      </div>
      {status === "testing" && waking !== null ? (
        <span className="lt-voice-guide-custom-cues-hint" role="status">
          {t("transport.separator.power.waking", { seconds: waking })}
        </span>
      ) : null}
      {server === "modal" ? <SeparatorPowerButtons url={saved.url} token={saved.token} /> : null}
      {status && status !== "testing" ? (
        <span
          className={`lt-voice-guide-ai-message${typeof status === "object" && status.state === "ok" ? "" : " is-error"}`}
          role="status"
        >
          {status === "needKey"
            ? t("transport.separator.needKey")
            : status === "needLink"
              ? t("transport.separator.needKaggleLink")
              : status.state === "ok"
                ? t("transport.aiCues.connectedOk", { device: status.device })
                : status.state === "noVoice"
                  ? t("transport.aiCues.connectedNoVoice")
                  : t("transport.aiCues.connectFail")}
        </span>
      ) : null}
    </div>
  );
}

/** «Crear anuncio personalizado IA»: se escribe la instrucción y el separador la
 * crea con la voz guía (mismo tono y volumen); al terminar se guarda sola con los
 * demás anuncios y aparece en el menú «Guías personalizadas IA». */
function AiCueCreator({ language, onClose }: { language: string; onClose: () => void }) {
  const { t } = useTranslation();
  const refresh = useCustomCuesStore((state) => state.refresh);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<{ progress: number; stage: string; waking?: number } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const create = async () => {
    const clean = text.trim();
    if (!clean || busy) return;
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setMessage(null);
    setStage({ progress: 0, stage: "" });
    try {
      const cue = await createAiVoiceCue(clean, language, setStage, controller.signal);
      await refresh();
      setText("");
      setMessage({ ok: true, text: t("transport.aiCues.saved", { label: cue.label }) });
    } catch (error) {
      if (controller.signal.aborted) return;
      const kind = error instanceof AiCueError ? error.kind : "failed";
      setMessage({
        ok: false,
        text:
          kind === "needKey"
            ? t("transport.separator.needKey")
            : kind === "offline"
            ? t("transport.aiCues.offline")
            : kind === "unsupported"
              ? t("transport.aiCues.unsupported")
              : t("transport.aiCues.failed", { error: error instanceof Error ? error.message : String(error) }),
      });
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        setStage(null);
      }
    }
  };

  return (
    <div className="lt-voice-guide-ai-creator">
      <AiCueConnectionField />
      <label className="lt-pads-field-label" htmlFor="lt-ai-cue-text">
        {t("transport.aiCues.prompt")}
      </label>
      <input
        id="lt-ai-cue-text"
        className="lt-pads-select"
        type="text"
        value={text}
        maxLength={AI_CUE_MAX_CHARS}
        placeholder={t("transport.aiCues.placeholder")}
        disabled={busy}
        autoFocus
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void create();
          if (event.key === "Escape" && !busy) onClose();
        }}
      />
      {busy && stage ? (
        <span className="lt-voice-guide-custom-cues-hint" role="status">
          {stage.waking !== undefined
            ? t("transport.separator.power.waking", { seconds: stage.waking })
            : t("transport.aiCues.working", { percent: Math.round(stage.progress * 100) })}
          {stage.stage ? ` · ${stage.stage}` : ""}
        </span>
      ) : null}
      {message ? (
        <span className={`lt-voice-guide-ai-message${message.ok ? "" : " is-error"}`} role="status">
          {message.text}
        </span>
      ) : null}
      <div className="lt-voice-guide-custom-cues-actions">
        <button
          type="button"
          className="lt-pads-manage-btn"
          disabled={busy || !text.trim()}
          onClick={() => void create()}
        >
          {t("transport.aiCues.submit")}
        </button>
        <button type="button" className="lt-pads-manage-btn" disabled={busy} onClick={onClose}>
          {t("transport.aiCues.close")}
        </button>
      </div>
    </div>
  );
}

/** The voice guide's controls without the popover around them: the DAW's
 * popover wraps them, and the Setlist console shows them inline. */
export function VoiceGuideControls({
  settings,
  routeOptions,
  onChange,
  onVolumeDraftChange,
  onCommitVolume,
}: ControlsProps) {
  const { isGuest } = useNetworkPermissions();
  const { t } = useTranslation();
  // MIDI Map mode (plan midi-controllers, paso 05).
  const voiceVolumeMap = useMidiMappable("mixer:voice_guide:volume", t("midiMap.voiceGuide"));
  // «Solo en saltos»: canciones sin pista de guía (el aviso deja elegirla).
  const missingGuide = useSongStore((state) => regionsMissingGuide(state.song).length);
  const reopenGuidePrompt = useGuideTrackPromptStore((state) => state.reopen);

  // Voice guide can route to the local monitor; mirror the ordering the old
  // settings tab used (Monitor first, then the shared routing options).
  const outputOptions = useMemo(
    () => [
      {
        value: "monitor",
        label: t("trackHeader.monitor", { defaultValue: "Monitor" }),
      },
      ...routeOptions.filter((option) => option.value !== "monitor"),
    ],
    [routeOptions, t],
  );

  return (
    <NetworkControls permission="edit">
      <header className="lt-pads-popover-header">
        <span className="material-symbols-outlined" aria-hidden="true">
          campaign
        </span>
        <h3>
          {t("transport.settingsModal.voiceGuide", {
            defaultValue: "Voz guía",
          })}
        </h3>
      </header>

      <div className="lt-pads-controls">
        <label className="lt-pads-toggle">
          <input
            type="checkbox"
            checked={settings.voiceGuideEnabled}
            onChange={(event) =>
              onChange({ voiceGuideEnabled: event.target.checked })
            }
          />
          <span>
            {t("transport.settingsModal.voiceGuideDescription", {
              defaultValue: "Anunciar la sección y contar antes de cada marca.",
            })}
          </span>
        </label>

        {settings.voiceGuideEnabled ? (
          <>
            <label className="lt-pads-toggle">
              <input
                type="checkbox"
                checked={settings.voiceGuideJumpsOnly}
                onChange={(event) =>
                  onChange({ voiceGuideJumpsOnly: event.target.checked })
                }
              />
              <span>{t("transport.settingsModal.voiceGuideJumpsOnly")}</span>
            </label>
            {guideJumpsOnlyActive(settings) && missingGuide > 0 ? (
              <div className="lt-pads-field lt-voice-guide-missing">
                <span className="lt-pads-field-label">
                  {t("transport.settingsModal.voiceGuideMissingGuide", {
                    count: missingGuide,
                  })}
                </span>
                <button type="button" className="lt-pads-manage-btn" onClick={reopenGuidePrompt}>
                  {t("transport.settingsModal.voiceGuideMissingGuideChoose")}
                </button>
              </div>
            ) : null}

            <CustomCuesField language={settings.voiceGuideLanguage} />

            <div className="lt-pads-field">
              <span className="lt-pads-field-label">
                {t("transport.settingsModal.voiceGuideLanguage", {
                  defaultValue: "Language",
                })}
              </span>
              <select
                className="lt-pads-select"
                value={settings.voiceGuideLanguage}
                onChange={(event) =>
                  onChange({ voiceGuideLanguage: event.target.value })
                }
              >
                <option value="es">Español</option>
                <option value="en">English</option>
              </select>
            </div>

            <div className="lt-pads-field">
              <span className="lt-pads-field-label">
                {t("transport.settingsModal.voiceGuideOutput", {
                  defaultValue: "Voice guide output",
                })}
              </span>
              <select
                className="lt-pads-select"
                value={settings.voiceGuideOutput}
                disabled={isGuest}
                onChange={(event) =>
                  onChange({ voiceGuideOutput: event.target.value })
                }
              >
                {outputOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="lt-pads-field">
              <span className="lt-pads-field-label">
                {t("transport.settingsModal.voiceGuideLeadBars", {
                  defaultValue: "Lead-in bars",
                })}
              </span>
              <select
                className="lt-pads-select"
                value={settings.voiceGuideLeadBars}
                onChange={(event) =>
                  onChange({ voiceGuideLeadBars: Number(event.target.value) })
                }
              >
                <option value={1}>1</option>
                <option value={2}>2</option>
              </select>
            </div>

            <label className="lt-pads-toggle">
              <input
                type="checkbox"
                checked={settings.voiceGuideCountInEnabled}
                onChange={(event) =>
                  onChange({ voiceGuideCountInEnabled: event.target.checked })
                }
              />
              <span>
                {t("transport.settingsModal.voiceGuideCountInDescription", {
                  defaultValue:
                    "Contar los tiempos restantes tras el nombre de la sección.",
                })}
              </span>
            </label>

            <div className="lt-pads-field">
              <span className="lt-pads-field-label">
                {t("transport.settingsModal.voiceGuideCountStyle")}
              </span>
              <select
                className="lt-pads-select"
                value={settings.voiceGuideCountStyle}
                disabled={!settings.voiceGuideCountInEnabled}
                title={t("transport.settingsModal.voiceGuideCountStyleHint")}
                aria-label={t("transport.settingsModal.voiceGuideCountStyle")}
                onChange={(event) => {
                  const style = event.target.value;
                  if (isVoiceGuideCountStyle(style)) {
                    onChange({ voiceGuideCountStyle: style });
                  }
                }}
              >
                {VOICE_GUIDE_COUNT_STYLES.map((style) => (
                  <option key={style} value={style}>
                    {voiceGuideCountStyleLabel(t, style)}
                  </option>
                ))}
              </select>
            </div>

            <div className={`lt-pads-field ${voiceVolumeMap.className}`}>
                {voiceVolumeMap.overlay}
              <span className="lt-pads-field-label">
                {t("transport.settingsModal.voiceGuideVolume", {
                  defaultValue: "Voice volume",
                })}
                <span className="lt-pads-volume-value">
                  {formatGainDb(settings.voiceGuideVolume)} dB
                </span>
              </span>
              <input
                type="range"
                className="lt-pads-fader lt-fader is-volume"
                min={0}
                max={1}
                step={0.001}
                value={gainToPosition(settings.voiceGuideVolume, AUX_FADER_SCALE)}
                aria-label={t("transport.settingsModal.voiceGuideVolume", {
                  defaultValue: "Voice volume",
                })}
                onChange={(event) =>
                  onVolumeDraftChange(
                    positionToGain(Number(event.target.value), AUX_FADER_SCALE),
                  )
                }
                onPointerUp={(event) =>
                  onCommitVolume(
                    positionToGain(
                      Number(event.currentTarget.value),
                      AUX_FADER_SCALE,
                    ),
                  )
                }
                onBlur={(event) =>
                  onCommitVolume(
                    positionToGain(
                      Number(event.currentTarget.value),
                      AUX_FADER_SCALE,
                    ),
                  )
                }
              />
            </div>
        </>
      ) : null}
    </div>
    </NetworkControls>
  );
}

function VoiceGuidePopoverImpl({
  open,
  anchorRef,
  onClose,
  ...controls
}: Props) {
  const { t } = useTranslation();

  return (
    <PopoverShell
      open={open}
      anchorRef={anchorRef}
      ariaLabel={t("transport.settingsModal.voiceGuide", {
        defaultValue: "Voice guide",
      })}
      onClose={onClose}
    >
      <VoiceGuideControls {...controls} />
    </PopoverShell>
  );
}

export const VoiceGuidePopover = memo(VoiceGuidePopoverImpl);
