// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

import type { AnalyzeSongResult } from "@libretracks/shared/desktopApi";
import type { SongView } from "@libretracks/shared/models";

import { DEFAULT_SEPARATOR_URL, withKaggleAddress, withModalKey, withServer, readSeparatorPrefs, writeSeparatorPrefs } from "../separator/separatorFlow";
import { FROM_MUSIC, analysisRequest, applyPlan, initialReview } from "./songAnalysisReview";
import { separatorForAnalysis } from "./songAnalysisSeparator";

/**
 * «Analizar canción» con la IA del separador: lo pide solo con una conexión
 * guardada, le manda la música (sin click ni guía) y pone las secciones que
 * encuentra en su sitio.
 */
const track = (id: string, name: string) => ({ id, name, kind: "audio", depth: 0, parentTrackId: null }) as never;

function song(): SongView {
  return {
    id: "s",
    title: "Set",
    bpm: 120,
    timeSignature: "4/4",
    durationSeconds: 300,
    tempoMarkers: [],
    timeSignatureMarkers: [],
    sectionMarkers: [],
    regions: [{ id: "b", name: "Canción", startSeconds: 100, endSeconds: 200 } as never],
    tracks: [track("bass", "Bajo"), track("keys", "Keys"), track("guide", "Guía")],
    clips: [
      { id: "c1", trackId: "bass", timelineStartSeconds: 100, durationSeconds: 100 } as never,
      { id: "c2", trackId: "keys", timelineStartSeconds: 100, durationSeconds: 100 } as never,
      { id: "c3", trackId: "guide", timelineStartSeconds: 100, durationSeconds: 100 } as never,
    ],
    projectRevision: 1,
  };
}

const setup = { clickTrackId: FROM_MUSIC, keyTrackIds: [], guideTrackId: "" };

function result(): AnalyzeSongResult {
  return {
    cancelled: false,
    regionId: "b",
    regionStartSeconds: 100,
    regionEndSeconds: 200,
    renderStartSeconds: 100,
    viewScale: 1,
    tempo: null,
    key: null,
    guide: null,
    missingFiles: [],
    aiSections: [
      { startSeconds: 0, kind: "intro", variant: null },
      { startSeconds: 12.5, kind: "verse", variant: 1 },
      { startSeconds: 40, kind: "chorus", variant: null },
    ],
    tempoFromSeparator: true,
    separatorError: null,
  };
}

beforeEach(() => localStorage.clear());

describe("Analizar canción con la IA del separador", () => {
  it("solo se pide con una conexión guardada (Modal con clave o Kaggle con enlace)", () => {
    expect(separatorForAnalysis()).toBeNull();
    writeSeparatorPrefs(withModalKey(readSeparatorPrefs(), "cedro-gozo-luz-41"));
    expect(separatorForAnalysis()).toEqual({ url: DEFAULT_SEPARATOR_URL, token: "cedro-gozo-luz-41" });
    writeSeparatorPrefs(withServer(readSeparatorPrefs(), "kaggle"));
    expect(separatorForAnalysis()).toBeNull();
    writeSeparatorPrefs(withKaggleAddress(readSeparatorPrefs(), "https://x.trycloudflare.com/?token=t"));
    expect(separatorForAnalysis()).toEqual({ url: "https://x.trycloudflare.com", token: "t" });
  });

  it("le manda la música sin la guía", () => {
    const request = analysisRequest(song(), "b", setup, { url: "https://s.modal.run", token: "k" });
    expect(request.separator).toEqual({ url: "https://s.modal.run", token: "k", trackIds: ["bass", "keys"] });
    expect(analysisRequest(song(), "b", setup).separator).toBeUndefined();
  });

  it("pone las secciones de la IA en su tiempo, listas para aplicar", () => {
    const res = result();
    const review = initialReview(song(), "b", setup, res);
    expect(review.include.sections).toBe(true);
    const plan = applyPlan(song(), "b", res, review);
    expect(plan.appliesSections).toBe(true);
    expect(plan.sections.map((s) => [s.startSeconds, s.kind, s.variant])).toEqual([
      [100, "intro", null],
      [112.5, "verse", 1],
      [140, "chorus", null],
    ]);
    expect(plan.canApply).toBe(true);
  });
});
