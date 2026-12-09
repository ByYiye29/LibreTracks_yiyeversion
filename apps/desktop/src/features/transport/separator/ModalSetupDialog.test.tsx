// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * «Instalar mi separador en Modal»: un botón hace todo y, al terminar, deja el
 * enlace para el celular y las claves de cada persona.
 */
const api = vi.hoisted(() => ({
  handler: null as null | ((event: unknown) => void),
  modalSetupRun: vi.fn(),
  modalSetupCancel: vi.fn(async () => {}),
  modalSetupKeys: vi.fn(async () => [{ name: "Yo", key: "cedro-gozo-luz-41" }]),
  modalSetupKey: vi.fn(async (name: string) => [
    { name: "Yo", key: "cedro-gozo-luz-41" },
    { name, key: "arpa-sol-vid-07" },
  ]),
}));
vi.mock("../desktopApi", () => ({
  ...api,
  listenToModalSetupProgress: vi.fn(async (handler: (event: unknown) => void) => {
    api.handler = handler;
    return () => undefined;
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ModalSetupDialog } from "./ModalSetupDialog";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ModalSetupDialog", () => {
  it("instala, muestra los pasos y deja el enlace y las claves", async () => {
    let finish: (value: { url: string; key: string }) => void = () => undefined;
    api.modalSetupRun.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const onInstalled = vi.fn();
    render(<ModalSetupDialog onClose={() => {}} onInstalled={onInstalled} />);
    fireEvent.click(screen.getByText("transport.separator.setup.start"));
    await waitFor(() => expect(api.modalSetupRun).toHaveBeenCalled());
    // En el paso de la cuenta se explica qué hacer en el navegador.
    api.handler?.({ stage: "login", percent: -1, line: "Waiting for authentication…", loginUrl: "https://modal.com/token-flow/tf-1" });
    await waitFor(() => expect(screen.getByText("transport.separator.setup.loginHint")).toBeTruthy());
    expect(screen.getByText("transport.separator.setup.openLogin")).toBeTruthy();
    finish({ url: "https://ana--separador-web.us-east.modal.run", key: "cedro-gozo-luz-41" });
    await waitFor(() => expect(screen.getByText("transport.separator.setup.done")).toBeTruthy());
    expect(onInstalled).toHaveBeenCalledWith({ url: "https://ana--separador-web.us-east.modal.run", key: "cedro-gozo-luz-41" });
    expect(screen.getByText("https://ana--separador-web.us-east.modal.run/?token=cedro-gozo-luz-41")).toBeTruthy();
    // Una clave para otra persona.
    fireEvent.change(screen.getByPlaceholderText("transport.separator.setup.namePlaceholder"), { target: { value: "Walter" } });
    fireEvent.click(screen.getByText("transport.separator.setup.addKey"));
    await waitFor(() => expect(screen.getByText("arpa-sol-vid-07")).toBeTruthy());
    expect(api.modalSetupKey).toHaveBeenCalledWith("Walter", false);
  });

  it("si falla, lo dice y deja reintentar", async () => {
    api.modalSetupRun.mockRejectedValue(new Error("sin internet"));
    render(<ModalSetupDialog onClose={() => {}} onInstalled={() => {}} />);
    fireEvent.click(screen.getByText("transport.separator.setup.start"));
    await waitFor(() => expect(screen.getByText("transport.separator.setup.failed")).toBeTruthy());
    expect(screen.getByText("transport.separator.setup.retry")).toBeTruthy();
  });
});
