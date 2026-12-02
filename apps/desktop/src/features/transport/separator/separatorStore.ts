import { create } from "zustand";

/**
 * Si la ventana "Separar canción en pistas" está abierta. Un store, como el de
 * "Nivelar canciones", para que el menú la abra con una llamada sin pasar nada
 * por TransportPanelContent.
 */
type SeparatorStore = {
  open: boolean;
  show: () => void;
  close: () => void;
  /** Importa un `.ltpkg` al setlist con el flujo de «Importar canción». Lo
   * registra la ventana al montarse, para que la vista previa y el aviso de
   * fin puedan importar sin pasar nada por TransportPanelContent. */
  importer: ((packagePath: string) => Promise<void> | void) | null;
  setImporter: (importer: ((packagePath: string) => Promise<void> | void) | null) => void;
};

export const useSeparatorStore = create<SeparatorStore>()((set) => ({
  open: false,
  show: () => set({ open: true }),
  close: () => set({ open: false }),
  importer: null,
  setImporter: (importer) => set({ importer }),
}));

export const openSeparator = () => useSeparatorStore.getState().show();
