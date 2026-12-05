/**
 * The grid drawn on a song's overview while placing a section, a cue, a tempo
 * or a signature change (Performance and Setlist, remote and app). It gets
 * finer as the zoom goes in: bars, then beats, then halves, quarters and
 * eighths of a beat, so a deep zoom never leaves wide empty gaps. With the
 * grid Off the lines stay (fainter) and the point lands where it is tapped.
 */
import { buildVisibleTimelineGrid } from "./timelineMath";
import {
  adaptiveGridMinPixels,
  DEFAULT_GRID_SETTING,
  gridStepBeats,
  type GridSetting,
} from "./gridMode";
import {
  buildSongTempoRegions,
  getSongBaseBpm,
  getSongBaseTimeSignature,
  type SongView,
} from "./models";

export type SongGridLines = {
  bars: readonly number[];
  beats: readonly number[];
  /** The bar number of each entry of `bars` (1 = the song's first bar). */
  barNumbers?: readonly number[];
};
/** 0 = bar, 1 = beat, 2 = part of a beat. */
export type PlacementGridLine = { seconds: number; level: 0 | 1 | 2 };
export type PlacementGrid = {
  lines: PlacementGridLine[];
  /** Where a tap lands; empty with the grid Off (free placement). */
  snap: number[];
};

/** Every bar and beat of `song` between two times (seconds), tempo and
 * signature changes included. */
export function songGridBetween(
  song: SongView | null | undefined,
  startSeconds: number,
  endSeconds: number,
): SongGridLines {
  if (!song) return { bars: [], beats: [] };
  // A fine enough scale that every beat is listed; the caller picks.
  const grid = buildVisibleTimelineGrid({
    durationSeconds: song.durationSeconds,
    bpm: getSongBaseBpm(song),
    timeSignature: getSongBaseTimeSignature(song),
    regions: buildSongTempoRegions(song),
    zoomLevel: 12,
    pixelsPerSecond: 400,
    viewportStartSeconds: Math.max(0, startSeconds),
    viewportEndSeconds: Math.max(0, endSeconds),
  });
  return { bars: grid.bars, beats: grid.beats, barNumbers: grid.barNumbers };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Finest adaptive step, in beats: an eighth of a beat (1/32 in 4/4). */
const ADAPTIVE_FINEST_BEATS = 1 / 8;

/**
 * The step in beats for `setting` (every mode of the «Grid» menu: adaptive
 * widths, fixed values, triplets). Adaptive keeps subdividing as the zoom
 * goes in, so a deep zoom never leaves wide gaps.
 */
export function placementStepBeats(
  setting: GridSetting,
  beatsPerBar: number,
  beatUnit: number,
  beatPixels: number,
): number {
  const lineSetting = setting.mode === "off" ? DEFAULT_GRID_SETTING : setting;
  if (lineSetting.mode === "fixed") {
    return gridStepBeats(lineSetting, beatsPerBar, beatUnit, beatPixels) ?? 1;
  }
  if (lineSetting.mode !== "adaptive") return 1;
  const triplet = lineSetting.triplet ? 2 / 3 : 1;
  const minPixels = adaptiveGridMinPixels(lineSetting.width);
  const candidates: number[] = [];
  for (let fraction = ADAPTIVE_FINEST_BEATS; fraction < 1; fraction *= 2) candidates.push(fraction);
  candidates.push(1);
  for (let bars = 1; bars <= 1024; bars *= 2) {
    if (bars * beatsPerBar > 1) candidates.push(bars * beatsPerBar);
  }
  const pixels = Number.isFinite(beatPixels) && beatPixels > 0 ? beatPixels : minPixels;
  const step = candidates.find((beats) => beats * triplet * pixels >= minPixels) ?? candidates[candidates.length - 1];
  return step * triplet;
}

/**
 * The lines to draw and to snap to, from the song's bars and beats, at
 * `pixelsPerSecond`, for the «Grid» menu's `setting`. With «Off» the lines of
 * `drawnSetting` (the last grid with snap) stay, and nothing snaps.
 */
export function placementGridLines(
  grid: SongGridLines,
  pixelsPerSecond: number,
  setting: GridSetting = DEFAULT_GRID_SETTING,
  options: { drawnSetting?: GridSetting; beatUnit?: number } = {},
): PlacementGrid {
  const snapOn = setting.mode !== "off";
  const lineSetting =
    setting.mode === "off"
      ? options.drawnSetting && options.drawnSetting.mode !== "off"
        ? options.drawnSetting
        : DEFAULT_GRID_SETTING
      : setting;
  const key = (seconds: number) => Math.round(seconds * 1e5);
  const barNumberByKey = new Map<number, number>();
  grid.bars.forEach((t, index) => barNumberByKey.set(key(t), grid.barNumbers?.[index] ?? index + 1));
  const byKey = new Map<number, number>();
  for (const t of [...grid.bars, ...grid.beats]) {
    if (Number.isFinite(t)) byKey.set(key(t), t);
  }
  const all = [...byKey.values()].sort((a, b) => a - b);
  if (all.length === 0) return { lines: [], snap: [] };

  const barIndexes: number[] = [];
  all.forEach((t, index) => {
    if (barNumberByKey.has(key(t))) barIndexes.push(index);
  });
  const barLengths: number[] = [];
  for (let i = 1; i < barIndexes.length; i += 1) barLengths.push(barIndexes[i] - barIndexes[i - 1]);
  const beatsPerBar = Math.max(1, median(barLengths) || 4);
  const gaps: number[] = [];
  for (let i = 1; i < all.length; i += 1) gaps.push(all[i] - all[i - 1]);
  const beatSeconds = median(gaps) || 0.5;
  const pps = Number.isFinite(pixelsPerSecond) && pixelsPerSecond > 0 ? pixelsPerSecond : 1;
  const step = placementStepBeats(lineSetting, beatsPerBar, options.beatUnit ?? 4, beatSeconds * pps);

  // Time at a fractional beat index of `all` (extrapolated past its ends).
  const timeAt = (x: number) => {
    if (x <= 0) return all[0] + x * (all.length > 1 ? all[1] - all[0] : beatSeconds);
    const last = all.length - 1;
    if (x >= last) return all[last] + (x - last) * (last > 0 ? all[last] - all[last - 1] : beatSeconds);
    const index = Math.floor(x);
    return all[index] + (all[index + 1] - all[index]) * (x - index);
  };

  const lines: PlacementGridLine[] = [];
  const near = (value: number) => Math.abs(value - Math.round(value)) < 1e-6;
  // Each bar (and the stretch before the first one, as part of a bar).
  const starts = barIndexes.length > 0 ? barIndexes : [0];
  const segments: Array<{ start: number; length: number; barNumber: number | null }> = [];
  if (starts[0] > 0) segments.push({ start: starts[0] - beatsPerBar, length: beatsPerBar, barNumber: null });
  starts.forEach((start, i) => {
    const next = starts[i + 1];
    segments.push({
      start,
      length: next !== undefined ? next - start : beatsPerBar,
      barNumber: barNumberByKey.get(key(all[start])) ?? null,
    });
  });
  const last = all.length - 1;
  for (const segment of segments) {
    if (step >= segment.length - 1e-9) {
      const every = Math.max(1, Math.round(step / Math.max(1, segment.length)));
      if (segment.barNumber !== null && (segment.barNumber - 1) % every === 0 && segment.start >= 0) {
        lines.push({ seconds: all[segment.start], level: 0 });
      }
      continue;
    }
    for (let position = 0; position < segment.length - 1e-9; position += step) {
      const x = segment.start + position;
      if (x < -1e-9 || x > last + 1e-9) continue;
      const level: 0 | 1 | 2 = position < 1e-9 ? (segment.barNumber !== null ? 0 : 1) : near(position) ? 1 : 2;
      lines.push({ seconds: timeAt(x), level });
    }
  }
  lines.sort((a, b) => a.seconds - b.seconds);
  return { lines, snap: snapOn ? lines.map((line) => line.seconds) : [] };
}

/** The snap line nearest to `seconds`, or `seconds` itself when there is none
 * (grid Off). */
export function snapToPlacementGrid(seconds: number, snap: readonly number[]): number {
  let best = seconds;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const line of snap) {
    const gap = Math.abs(line - seconds);
    if (gap < bestGap) {
      best = line;
      bestGap = gap;
    }
  }
  return best;
}

/** Draw the lines on a 2D canvas between `top` and `bottom`. */
export function drawPlacementGrid(
  context: CanvasRenderingContext2D,
  lines: readonly PlacementGridLine[],
  toX: (seconds: number) => number,
  top: number,
  bottom: number,
  width: number,
  off = false,
): void {
  const scale = off ? 0.55 : 1;
  const styles: Record<0 | 1 | 2, { alpha: number; width: number }> = {
    0: { alpha: 0.62, width: 1.5 },
    1: { alpha: 0.32, width: 1 },
    2: { alpha: 0.16, width: 1 },
  };
  for (const line of lines) {
    const x = toX(line.seconds);
    if (x < -2 || x > width + 2) continue;
    const style = styles[line.level];
    context.fillStyle = `rgba(255, 255, 255, ${style.alpha * scale})`;
    context.fillRect(Math.round(x), top, style.width, bottom - top);
  }
}
