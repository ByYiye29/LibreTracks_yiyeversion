import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getAudioOutputDevices } from "@libretracks/shared/desktopApi";
import {
  MAX_CUSTOM_OUTPUT_DEVICES,
  customOutputEngineDeviceId,
  normalizeCustomAudioOutput,
  type AppSettings,
  type AudioDeviceDescriptor,
  type AudioOutputMode,
  type CustomAudioOutput,
  type CustomOutputStatus,
} from "@libretracks/shared/models";
import { isMacPlatform } from "../keyboard/keybinding";
import { useDismissOnBack } from "../mobile/backNavigation";
import "./customAudioOutput.css";

/**
 * «Tipo de salida de audio» + «Salida personalizada».
 *
 * The original single-device output and the custom output are exclusive: the
 * selector picks which one the engine opens, and the other's configuration
 * stays saved. The custom output joins up to four devices into one virtual
 * interface (the engine does it itself, so it works on Windows too; the first
 * device is the clock master and the rest follow it with drift correction).
 */
export type CustomAudioOutputPatch = Pick<
  Partial<AppSettings>,
  "audioOutputMode" | "customAudioOutput"
>;

type CustomAudioOutputFieldProps = {
  appSettings: AppSettings;
  disabled: boolean;
  onChange: (patch: CustomAudioOutputPatch) => void;
};

type ChannelBlock = { name: string; first: number; last: number; confirmed: boolean };

/**
 * Where each member's outputs land in the combined output. Uses the engine's
 * real layout when this exact output is open; otherwise the device list's
 * counts (a WASAPI device lists as stereo until it is opened).
 */
export function customOutputChannelBlocks(
  output: CustomAudioOutput,
  devices: AudioDeviceDescriptor[],
  status: CustomOutputStatus | null,
): ChannelBlock[] {
  const normalized = normalizeCustomAudioOutput(output);
  const confirmed =
    status != null && status.deviceId === customOutputEngineDeviceId(normalized);
  const blocks: ChannelBlock[] = [];
  let next = 0;
  normalized.deviceIds.forEach((id, index) => {
    const name = normalized.deviceNames[index] ?? id;
    let count: number;
    if (confirmed && status) {
      count = status.channelNames.filter((channel) =>
        channel.startsWith(`${name} · `),
      ).length;
    } else {
      count = devices.find((device) => device.stableId === id)?.maxOutputChannels ?? 2;
    }
    count = Math.max(0, Math.min(count, 64 - next));
    if (count > 0) {
      blocks.push({ name, first: next + 1, last: next + count, confirmed });
    }
    next += count;
  });
  return blocks;
}

function useAllOutputDevices(active: boolean, refreshKey: unknown) {
  const [devices, setDevices] = useState<AudioDeviceDescriptor[]>([]);
  const [status, setStatus] = useState<CustomOutputStatus | null>(null);
  useEffect(() => {
    if (!active) return () => {};
    let alive = true;
    void getAudioOutputDevices()
      .then((response) => {
        if (!alive) return;
        setDevices(
          (response.deviceDescriptors ?? []).filter(
            (device) => device.backend !== "unknown",
          ),
        );
        setStatus(response.customOutput ?? null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [active, refreshKey]);
  return { devices, status };
}

export function CustomAudioOutputField({
  appSettings,
  disabled,
  onChange,
}: CustomAudioOutputFieldProps) {
  const { t } = useTranslation();
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const mode: AudioOutputMode = appSettings.audioOutputMode;
  const output = useMemo(
    () => normalizeCustomAudioOutput(appSettings.customAudioOutput),
    [appSettings.customAudioOutput],
  );
  // Re-read after every save (disabled flips back to false).
  const { devices, status } = useAllOutputDevices(
    mode === "custom" || isEditorOpen,
    `${disabled}-${isEditorOpen}-${mode}`,
  );
  const blocks = customOutputChannelBlocks(output, devices, status);
  const confirmed = blocks.length > 0 && blocks[0].confirmed;
  const totalChannels = blocks.length ? blocks[blocks.length - 1].last : 0;

  const pickMode = (next: AudioOutputMode) => {
    if (next === mode) return;
    if (next === "custom" && output.deviceIds.length === 0) {
      // Nothing to activate yet: build it first; saving activates it.
      setIsEditorOpen(true);
      return;
    }
    onChange({ audioOutputMode: next });
  };

  return (
    <div className="lt-settings-field lt-output-type">
      <span className="lt-settings-field-label" id="lt-output-type-label">
        {t("transport.settingsModal.outputType", {
          defaultValue: "Audio output type",
        })}
      </span>
      <div
        className="lt-output-type-options"
        role="radiogroup"
        aria-labelledby="lt-output-type-label"
      >
        {(["device", "custom"] as const).map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={mode === option}
            className={`lt-output-type-option${mode === option ? " is-active" : ""}`}
            disabled={disabled}
            onClick={() => pickMode(option)}
          >
            <span>
              {option === "device"
                ? t("transport.settingsModal.outputTypeDevice", {
                    defaultValue: "Single device",
                  })
                : t("transport.settingsModal.outputTypeCustom", {
                    defaultValue: "Custom output",
                  })}
            </span>
            <small>
              {option === "device"
                ? t("transport.settingsModal.outputTypeDeviceHint", {
                    defaultValue: "The program's original output: one device.",
                  })
                : t("transport.settingsModal.outputTypeCustomHint", {
                    defaultValue: "Join up to 4 interfaces into one.",
                  })}
            </small>
          </button>
        ))}
      </div>

      {mode === "custom" || output.deviceIds.length > 0 ? (
        <div className={`lt-custom-output-card${mode === "custom" ? " is-active" : ""}`}>
          <div className="lt-custom-output-card-head">
            <div>
              <strong>
                {output.name ||
                  t("transport.settingsModal.customOutputUnnamed", {
                    defaultValue: "Custom output",
                  })}
              </strong>
              {mode === "custom" ? (
                <span className="lt-custom-output-badge">
                  {t("transport.settingsModal.customOutputActive", {
                    defaultValue: "Active",
                  })}
                </span>
              ) : null}
              <small>
                {output.deviceIds.length === 0
                  ? t("transport.settingsModal.customOutputEmpty", {
                      defaultValue: "No devices yet.",
                    })
                  : t("transport.settingsModal.customOutputSummary", {
                      devices: output.deviceIds.length,
                      channels: totalChannels,
                      clock: output.deviceNames[0] ?? "",
                      defaultValue:
                        "{{devices}} devices · {{channels}} outputs · clock: {{clock}}",
                    })}
                {mode === "custom" && confirmed && status
                  ? ` · ${status.sampleRate} Hz`
                  : ""}
              </small>
            </div>
            <button
              type="button"
              className="lt-secondary-button"
              disabled={disabled}
              onClick={() => setIsEditorOpen(true)}
            >
              {t("transport.settingsModal.customOutputConfigure", {
                defaultValue: "Configure…",
              })}
            </button>
          </div>
          {blocks.length ? (
            <div className="lt-custom-output-chips">
              {blocks.map((block) => (
                <span key={`${block.name}-${block.first}`} className="lt-custom-output-chip">
                  <b>
                    {block.first === block.last
                      ? block.first
                      : `${block.first}–${block.last}`}
                  </b>{" "}
                  {block.name}
                </span>
              ))}
            </div>
          ) : null}
          {mode === "custom" && status?.warning ? (
            <p className="lt-custom-output-warning" role="status">
              {status.warning}
            </p>
          ) : null}
        </div>
      ) : null}

      {isEditorOpen ? (
        <CustomAudioOutputEditor
          output={output}
          devices={devices}
          status={status}
          isActive={mode === "custom"}
          onCancel={() => setIsEditorOpen(false)}
          onSave={(next, activate) => {
            setIsEditorOpen(false);
            onChange({
              customAudioOutput: next,
              // An empty custom output can't play: fall back to the device.
              ...(next.deviceIds.length === 0
                ? { audioOutputMode: "device" as const }
                : activate
                  ? { audioOutputMode: "custom" as const }
                  : {}),
            });
          }}
        />
      ) : null}
    </div>
  );
}

type EditorProps = {
  output: CustomAudioOutput;
  devices: AudioDeviceDescriptor[];
  status: CustomOutputStatus | null;
  isActive: boolean;
  onCancel: () => void;
  onSave: (output: CustomAudioOutput, activate: boolean) => void;
};

function CustomAudioOutputEditor({
  output,
  devices,
  status,
  isActive,
  onCancel,
  onSave,
}: EditorProps) {
  const { t } = useTranslation();
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const onBack = useCallback(() => onCancelRef.current(), []);
  useDismissOnBack(onBack, true);
  const [name, setName] = useState(output.name);
  const [ids, setIds] = useState<string[]>(output.deviceIds);
  const [names, setNames] = useState<string[]>(output.deviceNames);

  const draft = normalizeCustomAudioOutput({ name, deviceIds: ids, deviceNames: names });
  const blocks = customOutputChannelBlocks(draft, devices, status);
  const backends = Array.from(new Set(devices.map((device) => device.backend)));
  const mixedBackends =
    new Set(
      ids.map((id) => devices.find((device) => device.stableId === id)?.backend ?? id.split("::")[0]),
    ).size > 1;

  const setMember = (index: number, stableId: string) => {
    const device = devices.find((candidate) => candidate.stableId === stableId);
    const nextIds = [...ids];
    const nextNames = [...names];
    nextIds[index] = stableId;
    nextNames[index] = device?.displayName ?? device?.name ?? stableId;
    setIds(nextIds);
    setNames(nextNames);
  };
  const removeMember = (index: number) => {
    setIds(ids.filter((_, at) => at !== index));
    setNames(names.filter((_, at) => at !== index));
  };
  const makeClock = (index: number) => {
    const reorder = <T,>(list: T[]) => [list[index], ...list.filter((_, at) => at !== index)];
    setIds(reorder(ids));
    setNames(reorder(names));
  };

  const deviceOptions = (current: string | null) => (
    <>
      {current && !devices.some((device) => device.stableId === current) ? (
        <option value={current}>
          {t("transport.settingsModal.audioDeviceUnavailable", {
            name: names[ids.indexOf(current)] ?? current,
          })}
        </option>
      ) : null}
      {backends.map((backend) => (
        <optgroup key={backend} label={backend.replaceAll("_", " ").toUpperCase()}>
          {devices
            .filter(
              (device) =>
                device.backend === backend &&
                (device.stableId === current || !ids.includes(device.stableId)),
            )
            .map((device) => (
              <option key={device.stableId} value={device.stableId}>
                {device.displayName || device.name}
              </option>
            ))}
        </optgroup>
      ))}
    </>
  );

  return (
    <div className="lt-modal-backdrop" onClick={onCancel}>
      <section
        className="lt-settings-modal lt-custom-output-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lt-custom-output-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="lt-settings-modal-header">
          <div>
            <h2 id="lt-custom-output-title">
              {t("transport.settingsModal.customOutputTitle", {
                defaultValue: "Custom output",
              })}
            </h2>
            <p>
              {t("transport.settingsModal.customOutputIntro", {
                defaultValue:
                  "Pick up to 4 connected devices. LibreTracks plays them as one interface: their outputs follow one another.",
              })}
            </p>
          </div>
        </header>

        <div className="lt-settings-modal-body lt-custom-output-body">
          <label className="lt-settings-field">
            <span className="lt-settings-field-label">
              {t("transport.settingsModal.customOutputName", { defaultValue: "Name" })}
            </span>
            <input
              type="text"
              value={name}
              maxLength={40}
              placeholder={t("transport.settingsModal.customOutputNamePlaceholder", {
                defaultValue: "Stage",
              })}
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <div className="lt-settings-field">
            <span className="lt-settings-field-label">
              {t("transport.settingsModal.customOutputDevices", {
                max: MAX_CUSTOM_OUTPUT_DEVICES,
                defaultValue: "Devices (max. {{max}})",
              })}
            </span>
            <div className="lt-custom-output-slots">
              {ids.map((id, index) => (
                <div
                  key={`${index}-${id}`}
                  className={`lt-custom-output-slot${index === 0 ? " is-clock" : ""}`}
                >
                  <div className="lt-custom-output-slot-head">
                    <span className="lt-custom-output-slot-index">{index + 1}</span>
                    <select
                      aria-label={t("transport.settingsModal.customOutputDeviceN", {
                        index: index + 1,
                        defaultValue: "Device {{index}}",
                      })}
                      value={id}
                      onChange={(event) => setMember(index, event.target.value)}
                    >
                      {deviceOptions(id)}
                    </select>
                  </div>
                  <div className="lt-custom-output-slot-actions">
                    {index === 0 ? (
                      <span className="lt-custom-output-clock">
                        {t("transport.settingsModal.customOutputClock", {
                          defaultValue: "Clock master",
                        })}
                      </span>
                    ) : (
                      <button type="button" onClick={() => makeClock(index)}>
                        {t("transport.settingsModal.customOutputMakeClock", {
                          defaultValue: "Use as clock",
                        })}
                      </button>
                    )}
                    <button type="button" onClick={() => removeMember(index)}>
                      {t("transport.settingsModal.customOutputRemove", {
                        defaultValue: "Remove",
                      })}
                    </button>
                  </div>
                </div>
              ))}
              {ids.length < MAX_CUSTOM_OUTPUT_DEVICES ? (
                <label className="lt-custom-output-slot is-empty">
                  <span>
                    {t("transport.settingsModal.customOutputAdd", {
                      defaultValue: "Add device",
                    })}
                  </span>
                  <select
                    value=""
                    onChange={(event) => {
                      if (event.target.value) setMember(ids.length, event.target.value);
                    }}
                  >
                    <option value="">
                      {t("transport.settingsModal.customOutputPick", {
                        defaultValue: "Choose a connected interface",
                      })}
                    </option>
                    {deviceOptions(null)}
                  </select>
                </label>
              ) : null}
            </div>
            <small>
              {t("transport.settingsModal.customOutputClockHint", {
                defaultValue:
                  "Device 1 sets the clock; the others follow it with drift correction and their latency is lined up.",
              })}
            </small>
          </div>

          {blocks.length ? (
            <div className="lt-settings-field">
              <span className="lt-settings-field-label">
                {t("transport.settingsModal.customOutputMap", {
                  defaultValue: "Resulting channel map",
                })}
              </span>
              <ol className="lt-custom-output-map">
                {blocks.map((block) => (
                  <li key={`${block.name}-${block.first}`}>
                    <b>
                      {t("transport.settingsModal.customOutputMapRange", {
                        first: block.first,
                        last: block.last,
                        defaultValue: "Outputs {{first}}–{{last}}",
                      })}
                    </b>
                    <span>{block.name}</span>
                  </li>
                ))}
              </ol>
              {!blocks[0].confirmed ? (
                <small>
                  {t("transport.settingsModal.customOutputMapPending", {
                    defaultValue:
                      "Some drivers only report all their outputs once opened; the map is confirmed on activation.",
                  })}
                </small>
              ) : null}
            </div>
          ) : null}

          {mixedBackends ? (
            <p className="lt-custom-output-warning">
              {t("transport.settingsModal.customOutputMixedBackends", {
                defaultValue:
                  "These devices use different audio systems. It works, but for the lowest latency use the same one (WASAPI on Windows).",
              })}
            </p>
          ) : null}
          <p className="lt-custom-output-note">
            {isMacPlatform()
              ? t("transport.settingsModal.customOutputNoteMac", {
                  defaultValue:
                    "LibreTracks joins the devices itself; you don't need to create an Aggregate Device in Audio MIDI Setup.",
                })
              : t("transport.settingsModal.customOutputNoteWindows", {
                  defaultValue:
                    "The combination lives inside LibreTracks: other apps don't see it as a device.",
                })}
          </p>
        </div>

        <footer className="lt-inline-actions lt-custom-output-actions">
          <button type="button" onClick={onCancel}>
            {t("transport.settingsModal.customOutputCancel", { defaultValue: "Cancel" })}
          </button>
          <button type="button" onClick={() => onSave(draft, isActive)}>
            {t("transport.settingsModal.customOutputSave", { defaultValue: "Save" })}
          </button>
          {!isActive ? (
            <button
              type="button"
              className="is-primary"
              disabled={draft.deviceIds.length === 0}
              onClick={() => onSave(draft, true)}
            >
              {t("transport.settingsModal.customOutputSaveActivate", {
                defaultValue: "Save and activate",
              })}
            </button>
          ) : null}
        </footer>
      </section>
    </div>
  );
}
