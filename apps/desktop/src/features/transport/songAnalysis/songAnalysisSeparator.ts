import { readSeparatorPrefs } from "../separator/separatorFlow";

/**
 * «Analizar canción» con la IA del separador (el mismo análisis que trae una
 * canción separada): la conexión guardada en «Separar canción en pistas», o
 * null si no hay ninguna (Modal sin clave, Kaggle sin enlace).
 */
export function separatorForAnalysis(): { url: string; token: string } | null {
  const prefs = readSeparatorPrefs();
  if (prefs.server === "modal" ? !prefs.token : !prefs.url) return null;
  return { url: prefs.url, token: prefs.token };
}
