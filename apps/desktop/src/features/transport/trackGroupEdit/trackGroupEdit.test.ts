import { describe, expect, it } from "vitest";

import {
  clipGroupAcrossSelectedTracks,
  clipsOfSelectedTracks,
  expandSelectedTracks,
  groupEditCompanions,
  allEditableTrackIds,
} from "./trackGroupEdit";

const clip = (id: string, trackId: string, start: number, duration: number) => ({
  id,
  trackId,
  timelineStartSeconds: start,
  durationSeconds: duration,
});

// Tres stems cortados en el segundo 30: parte izquierda y derecha en cada uno.
const song = {
  tracks: [
    { id: "folder" },
    { id: "drums", parentTrackId: "folder" },
    { id: "bass" },
    { id: "keys" },
  ],
  clips: [
    clip("drums-a", "drums", 0, 30),
    clip("drums-b", "drums", 30, 90),
    clip("bass-a", "bass", 0, 30),
    clip("bass-b", "bass", 30, 90),
    clip("keys-a", "keys", 0, 30),
    clip("keys-b", "keys", 30, 90),
  ],
};

describe("editar varias pistas a la vez", () => {
  it("una carpeta elegida arrastra a sus pistas", () => {
    expect([...expandSelectedTracks(song.tracks, ["folder"])].sort()).toEqual(["drums", "folder"]);
  });

  it("cortar con pistas seleccionadas usa los clips de todas ellas", () => {
    expect(clipsOfSelectedTracks(song, ["bass", "keys"]).map((c) => c.id)).toEqual([
      "bass-a",
      "bass-b",
      "keys-a",
      "keys-b",
    ]);
  });

  it("al pinchar la parte derecha de una pista se mueven las partes derechas de todas", () => {
    expect(clipGroupAcrossSelectedTracks(song, song.clips[3], ["drums", "bass", "keys"])).toEqual([
      "drums-b",
      "bass-b",
      "keys-b",
    ]);
  });

  it("sin varias pistas elegidas, o pinchando fuera de ellas, no hay grupo", () => {
    expect(clipGroupAcrossSelectedTracks(song, song.clips[3], ["bass"])).toBeNull();
    expect(clipGroupAcrossSelectedTracks(song, song.clips[0], ["bass", "keys"])).toBeNull();
  });
});

describe("compañeros al recortar o fundir", () => {
  it("con varias pistas seleccionadas: los clips de esas pistas en el mismo tiempo", () => {
    const hit = song.clips.find((candidate) => candidate.id === "bass-b")!;
    const ids = groupEditCompanions(song, hit, [], ["drums", "bass", "keys"]).map((c) => c.id);
    expect(ids.sort()).toEqual(["drums-b", "keys-b"]);
  });

  it("con clips elegidos: los demás elegidos; sin selección, ninguno", () => {
    const hit = song.clips[0];
    expect(groupEditCompanions(song, hit, ["drums-a", "keys-b"], []).map((c) => c.id)).toEqual(["keys-b"]);
    expect(groupEditCompanions(song, hit, [], [])).toEqual([]);
  });

  it("Ctrl+E elige todas las pistas menos tempo y tono", () => {
    expect(allEditableTrackIds([{ id: "t", isTempo: true }, { id: "p", isPitch: true }, { id: "a" }])).toEqual(["a"]);
  });
});
