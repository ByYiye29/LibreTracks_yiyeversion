import { create } from "zustand";

/** Lo que la vista Performance tiene abierto. Sin persistir: cada sesión
 * empieza tocando, no editando. */
export type PerformanceSheet = "setlist" | "pads" | null;

type PerformanceStore = {
  /** «Tempo y tono»: el mixer baja y deja ver los carriles para editar. */
  editing: boolean;
  /** Móvil: el panel que cubre la vista (canciones o pads). */
  sheet: PerformanceSheet;
  setEditing: (editing: boolean) => void;
  toggleEditing: () => void;
  setSheet: (sheet: PerformanceSheet) => void;
  toggleSheet: (sheet: Exclude<PerformanceSheet, null>) => void;
};

export const usePerformanceStore = create<PerformanceStore>((set, get) => ({
  editing: false,
  sheet: null,
  setEditing: (editing) => set({ editing }),
  toggleEditing: () => set({ editing: !get().editing }),
  setSheet: (sheet) => set({ sheet }),
  toggleSheet: (sheet) => set({ sheet: get().sheet === sheet ? null : sheet }),
}));
