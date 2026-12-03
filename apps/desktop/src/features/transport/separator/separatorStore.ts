import { create } from "zustand";

/**
 * Si la ventana "Separar canción en pistas" está abierta. Un store, como el de
 * "Nivelar canciones", para que el menú la abra con una llamada sin pasar nada
 * por TransportPanelContent.
 */
/** Una canción que llega de fuera (YouTube…) para separar: la ventana se abre
 * con ella ya elegida, para probar la conexión antes de mandarla. */
export type PendingSeparatorSong = { file: Blob; fileName: string; title: string };

type SeparatorStore = {
  open: boolean;
  pending: PendingSeparatorSong | null;
  show: () => void;
  showWith: (song: PendingSeparatorSong) => void;
  takePending: () => PendingSeparatorSong | null;
  close: () => void;
  /** Importa un `.ltpkg` al setlist con el flujo de «Importar canción». Lo
   * registra la ventana al montarse, para que la vista previa y el aviso de
   * fin puedan importar sin pasar nada por TransportPanelContent. */
  importer: ((packagePath: string) => Promise<void> | void) | null;
  setImporter: (importer: ((packagePath: string) => Promise<void> | void) | null) => void;
};

export const useSeparatorStore = create<SeparatorStore>()((set, get) => ({
  open: false,
  pending: null,
  show: () => set({ open: true }),
  showWith: (song) => set({ open: true, pending: song }),
  takePending: () => {
    const pending = get().pending;
    if (pending) set({ pending: null });
    return pending;
  },
  close: () => set({ open: false, pending: null }),
  importer: null,
  setImporter: (importer) => set({ importer }),
}));

export const openSeparator = () => useSeparatorStore.getState().show();

/** Cualquier canción que se quiera separar pasa por la ventana del separador
 * (probar la conexión, Colab o Kaggle, opciones) antes de mandarse. */
export const openSeparatorWith = (song: PendingSeparatorSong) => useSeparatorStore.getState().showWith(song);
