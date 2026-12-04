import {
  markerCategory,
  markerColor,
  type MarkerKind,
  type SectionMarkerSummary,
  type SongRegionSummary,
  type TrackSummary,
} from "@libretracks/shared/models";

/**
 * The pure half of the remote's Performance screen (performanceScreen.tsx):
 * the song's sections as coloured blocks with a short label, the overview
 * waveform the computer sends, and the mixer's strips.
 */

/** The overview waveform as the computer sends it (remote/overview.rs). */
export type SongOverviewPayload = {
  durationSeconds: number;
  bucketSeconds: number;
  levelsBase64: string;
};

/** Levels 0..1, one per `bucketSeconds` from the timeline's start. */
export type SongOverview = {
  bucketSeconds: number;
  levels: Float32Array;
};

export function decodeSongOverview(payload: SongOverviewPayload | null | undefined): SongOverview | null {
  if (!payload || !(payload.bucketSeconds > 0) || typeof payload.levelsBase64 !== "string") return null;
  let binary: string;
  try {
    binary = atob(payload.levelsBase64);
  } catch {
    return null;
  }
  const count = Math.floor(binary.length / 2);
  const levels = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    const value = binary.charCodeAt(index * 2) | (binary.charCodeAt(index * 2 + 1) << 8);
    levels[index] = value / 65535;
  }
  return { bucketSeconds: payload.bucketSeconds, levels };
}

/**
 * The song's levels at `columns` across it, scaled so its own loudest column
 * is 1 (a quiet song in a setlist still fills its strip).
 */
export function songOverviewColumns(
  overview: SongOverview | null,
  region: Pick<SongRegionSummary, "startSeconds" | "endSeconds">,
  columns: number,
): Float32Array {
  const count = Math.max(0, Math.floor(columns));
  const out = new Float32Array(count);
  const duration = region.endSeconds - region.startSeconds;
  if (!overview || count === 0 || duration <= 0) return out;
  const { bucketSeconds, levels } = overview;
  for (let column = 0; column < count; column += 1) {
    const t0 = region.startSeconds + (column / count) * duration;
    const t1 = region.startSeconds + ((column + 1) / count) * duration;
    const first = Math.max(0, Math.floor(t0 / bucketSeconds));
    const last = Math.min(levels.length, Math.max(first + 1, Math.ceil(t1 / bucketSeconds)));
    let peak = 0;
    for (let index = first; index < last; index += 1) peak = Math.max(peak, levels[index]);
    out[column] = peak;
  }
  let loudest = 0;
  for (const value of out) loudest = Math.max(loudest, value);
  if (loudest > 0) for (let column = 0; column < count; column += 1) out[column] /= loudest;
  return out;
}

/** Section kinds by colour family, as the sample: intros and links teal,
 * verses yellow, pre-choruses violet, choruses orange, bridges pink. */
const KIND_FAMILY: Partial<Record<MarkerKind, string>> = {
  intro: "#3fb8cf",
  interlude: "#3fb8cf",
  turnaround: "#3fb8cf",
  instrumental: "#3fb8cf",
  outro: "#2f9c8f",
  ending: "#2f9c8f",
  verse: "#e5d64a",
  rap: "#e5d64a",
  pre_chorus: "#c25be0",
  chorus: "#f0ad70",
  post_chorus: "#f0ad70",
  refrain: "#f0ad70",
  tag: "#f0ad70",
  vamp: "#f0ad70",
  bridge: "#ee6fcb",
  breakdown: "#ee6fcb",
  drop: "#ee6fcb",
  solo: "#ee6fcb",
  acapella: "#7cc4f0",
  exhortation: "#7cc4f0",
};

export function sectionColor(marker: Pick<SectionMarkerSummary, "kind" | "color">): string {
  if (marker.color) return marker.color;
  return (marker.kind && KIND_FAMILY[marker.kind]) || markerColor(marker);
}

const KIND_SHORT: Partial<Record<MarkerKind, string>> = {
  intro: "I",
  verse: "V",
  pre_chorus: "Pc",
  chorus: "C",
  post_chorus: "Ps",
  bridge: "B",
  breakdown: "Bd",
  drop: "D",
  solo: "S",
  outro: "O",
  acapella: "A",
  instrumental: "Ins",
  interlude: "In",
  refrain: "R",
  tag: "Tag",
  vamp: "Vp",
  ending: "E",
  exhortation: "Ex",
  rap: "Rp",
  turnaround: "T",
};

/** The block's label: «V1», «C», «Bd», «Tag»… A custom name keeps its first
 * letters. */
export function sectionShortLabel(marker: Pick<SectionMarkerSummary, "kind" | "variant" | "name">): string {
  const short = marker.kind ? KIND_SHORT[marker.kind] : undefined;
  if (short) return marker.variant ? `${short}${marker.variant}` : short;
  const name = marker.name.trim();
  return name ? name.slice(0, 3) : "·";
}

export type PerformanceSection = {
  id: string;
  name: string;
  label: string;
  color: string;
  startSeconds: number;
  endSeconds: number;
};

/** The song's sections (not cues), each up to the next or the song's end. A
 * stretch before the first section is an unlabelled block of its own. */
export function songSections(
  region: Pick<SongRegionSummary, "startSeconds" | "endSeconds">,
  markers: readonly SectionMarkerSummary[],
): PerformanceSection[] {
  const inside = markers
    .filter(
      (marker) =>
        markerCategory(marker) === "section" &&
        marker.startSeconds >= region.startSeconds - 1e-6 &&
        marker.startSeconds < region.endSeconds,
    )
    .sort((a, b) => a.startSeconds - b.startSeconds);
  const sections: PerformanceSection[] = [];
  const firstStart = inside[0]?.startSeconds ?? region.endSeconds;
  if (firstStart - region.startSeconds > 0.05) {
    sections.push({
      id: "lead-in",
      name: "",
      label: "",
      color: "#2f6f7d",
      startSeconds: region.startSeconds,
      endSeconds: firstStart,
    });
  }
  inside.forEach((marker, index) => {
    sections.push({
      id: marker.id,
      name: marker.name,
      label: sectionShortLabel(marker),
      color: sectionColor(marker),
      startSeconds: Math.max(region.startSeconds, marker.startSeconds),
      endSeconds: inside[index + 1]?.startSeconds ?? region.endSeconds,
    });
  });
  return sections;
}

/** Click, cues and guide stems are the band's (red in the mixer); the rest
 * is the audience's (cyan). Same names as the computer's leveller. */
const CUE_NAME = /\b(click|clic|clik|metr[oó]nom[oe]?|cues?|guide|gu[ií]a|count[- ]?in|conteo|timecode|smpte|ltc)\b/i;

export function isCueTrackName(name: string): boolean {
  return CUE_NAME.test(name.normalize("NFC"));
}

/** The mixer's strips: tracks that make sound (not folders, MIDI or video),
 * in timeline order. */
export function mixerTracks(tracks: readonly TrackSummary[]): TrackSummary[] {
  return tracks.filter((track) => track.kind === "audio");
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
