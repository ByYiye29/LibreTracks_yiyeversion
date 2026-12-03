import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_APP_SETTINGS,
  normalizeAppSettings,
  type AppSettings,
  type AudioDeviceDescriptor,
} from "@libretracks/shared/models";

const getAudioOutputDevices = vi.fn();
vi.mock("@libretracks/shared/desktopApi", () => ({
  getAudioOutputDevices: (...args: unknown[]) => getAudioOutputDevices(...args),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, options?: Record<string, unknown> & { defaultValue?: string }) => {
      let text = options?.defaultValue ?? _key;
      for (const [name, value] of Object.entries(options ?? {})) {
        text = text.replace(`{{${name}}}`, String(value));
      }
      return text;
    },
  }),
}));

import {
  CustomAudioOutputField,
  customOutputChannelBlocks,
} from "./CustomAudioOutputField";

const device = (name: string, channels: number): AudioDeviceDescriptor => ({
  backend: "wasapi",
  backendId: "Windows Audio",
  stableId: `Windows Audio::${name}`,
  name,
  displayName: name,
  isDefault: false,
  maxOutputChannels: channels,
  defaultSampleRate: null,
  supportedSampleRates: [48000],
  supportedBufferSizes: [256],
  supportedSampleFormats: ["f32"],
});

const devices = [device("Scarlett", 8), device("X32", 8), device("Headphones", 2)];

beforeEach(() => {
  getAudioOutputDevices.mockReset();
  getAudioOutputDevices.mockResolvedValue({ devices: [], deviceDescriptors: devices });
});

const settings = (patch: Partial<AppSettings> = {}) =>
  normalizeAppSettings({ ...DEFAULT_APP_SETTINGS, ...patch });

describe("custom output", () => {
  it("lays the members' outputs back to back, master first", () => {
    const output = {
      name: "Stage",
      deviceIds: devices.map((d) => d.stableId),
      deviceNames: devices.map((d) => d.name),
    };
    expect(customOutputChannelBlocks(output, devices, null)).toEqual([
      { name: "Scarlett", first: 1, last: 8, confirmed: false },
      { name: "X32", first: 9, last: 16, confirmed: false },
      { name: "Headphones", first: 17, last: 18, confirmed: false },
    ]);
    // Once the engine has it open, its real layout wins.
    const status = {
      deviceId:
        "LibreTracks Aggregate::Windows Audio::Scarlett||Windows Audio::X32||Windows Audio::Headphones",
      channelNames: [
        "Scarlett · Out 1", "Scarlett · Out 2",
        "X32 · 1", "X32 · 2", "X32 · 3", "X32 · 4",
        "Headphones · L", "Headphones · R",
      ],
      sampleRate: 48000,
      bufferSize: 256,
      warning: "",
    };
    expect(customOutputChannelBlocks(output, devices, status)).toEqual([
      { name: "Scarlett", first: 1, last: 2, confirmed: true },
      { name: "X32", first: 3, last: 6, confirmed: true },
      { name: "Headphones", first: 7, last: 8, confirmed: true },
    ]);
  });

  it("the output type is exclusive: picking the device leaves custom mode", () => {
    const onChange = vi.fn();
    render(
      <CustomAudioOutputField
        appSettings={settings({
          audioOutputMode: "custom",
          customAudioOutput: {
            name: "Stage",
            deviceIds: ["Windows Audio::Scarlett"],
            deviceNames: ["Scarlett"],
          },
        })}
        disabled={false}
        onChange={onChange}
      />,
    );
    const custom = screen.getByRole("radio", { name: /custom output/i });
    expect(custom.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: /single device/i }));
    expect(onChange).toHaveBeenCalledWith({ audioOutputMode: "device" });
  });

  it("choosing custom with nothing configured opens the editor; saving activates it", async () => {
    const onChange = vi.fn();
    render(
      <CustomAudioOutputField appSettings={settings()} disabled={false} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("radio", { name: /custom output/i }));
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => {});
    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();

    const add = () => screen.getAllByRole("combobox").at(-1) as HTMLSelectElement;
    fireEvent.change(add(), { target: { value: "Windows Audio::Scarlett" } });
    fireEvent.change(add(), { target: { value: "Windows Audio::Headphones" } });
    // A device already in use is not offered twice.
    expect(
      Array.from(add().options).map((option) => option.value),
    ).not.toContain("Windows Audio::Scarlett");
    // The second device becomes the clock.
    fireEvent.click(screen.getByRole("button", { name: /use as clock/i }));
    fireEvent.click(screen.getByRole("button", { name: /save and activate/i }));
    expect(onChange).toHaveBeenCalledWith({
      customAudioOutput: {
        name: "",
        deviceIds: ["Windows Audio::Headphones", "Windows Audio::Scarlett"],
        deviceNames: ["Headphones", "Scarlett"],
      },
      audioOutputMode: "custom",
    });
  });

  it("caps the custom output at four devices", async () => {
    const many = [...devices, device("USB", 2), device("Extra", 2)];
    getAudioOutputDevices.mockResolvedValue({ devices: [], deviceDescriptors: many });
    render(
      <CustomAudioOutputField
        appSettings={settings({
          customAudioOutput: {
            name: "",
            deviceIds: many.slice(0, 4).map((d) => d.stableId),
            deviceNames: many.slice(0, 4).map((d) => d.name),
          },
        })}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /configure/i }));
    await act(async () => {});
    expect(screen.queryByText(/add device/i)).toBeNull();
    expect(screen.getAllByRole("combobox")).toHaveLength(4);
  });
});
