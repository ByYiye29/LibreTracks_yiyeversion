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
};

export const useSeparatorStore = create<SeparatorStore>()((set) => ({
  open: false,
  show: () => set({ open: true }),
  close: () => set({ open: false }),
}));

export const openSeparator = () => useSeparatorStore.getState().show();
