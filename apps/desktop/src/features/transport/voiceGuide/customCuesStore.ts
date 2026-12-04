import { create } from "zustand";
import type { CustomVoiceCue } from "@libretracks/shared/models";

import { listCustomVoiceCues, openCustomCuesFolder } from "../desktopApi";

/**
 * Los anuncios personalizados de la voz guía: cada WAV de la carpeta de cues
 * es una instrucción con el nombre del archivo. Los menús de tipo de marca
 * leen la lista de aquí (son síncronos); se refresca al abrir la voz guía, al
 * pulsar «Actualizar» y en segundo plano cada vez que se abre un menú de tipos.
 * Refrescar también recarga el banco de la voz guía, así que un WAV recién
 * metido suena sin reiniciar.
 */
type CustomCuesState = {
  cues: CustomVoiceCue[];
  loaded: boolean;
  refresh: () => Promise<CustomVoiceCue[]>;
  openFolder: () => Promise<string | null>;
};

export const useCustomCuesStore = create<CustomCuesState>()((set): CustomCuesState => ({
  cues: [],
  loaded: false,
  refresh: async (): Promise<CustomVoiceCue[]> => {
    try {
      const cues = await listCustomVoiceCues();
      set({ cues, loaded: true });
      return cues;
    } catch {
      // Sin backend (pruebas, modo invitado sin permiso): la lista se queda.
      let current: CustomVoiceCue[] = [];
      set((state) => {
        current = state.cues;
        return { loaded: true };
      });
      return current;
    }
  },
  openFolder: async () => {
    try {
      return await openCustomCuesFolder();
    } catch {
      return null;
    }
  },
}));

/** Prefijo de los anuncios creados con IA (`AI_CUE_PREFIX` en libretracks-core). */
export const AI_CUE_PREFIX = "ia_";

/** El texto de un anuncio personalizado por su nombre de archivo, aunque el
 * archivo ya no esté en la carpeta (la marca lo sigue diciendo así). */
export function customCueLabel(name: string | null | undefined): string {
  if (!name) return "";
  const cues: CustomVoiceCue[] = useCustomCuesStore.getState().cues;
  const known = cues.find((cue) => cue.name === name);
  if (known) return known.label;
  // Los creados con IA llevan «ia_» delante (como en libretracks-core).
  const bare = name.length > AI_CUE_PREFIX.length && name.toLowerCase().startsWith(AI_CUE_PREFIX)
    ? name.slice(AI_CUE_PREFIX.length)
    : name;
  const words = bare.split(/[_\-\s]+/).filter(Boolean).join(" ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}
