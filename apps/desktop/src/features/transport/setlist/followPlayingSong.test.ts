import { describe, expect, it } from "vitest";

import { followedSongId } from "./followPlayingSong";

describe("la vista sigue a la canción que suena", () => {
  it("al pasar sola a la siguiente (medley), la enseña", () => {
    expect(followedSongId("a", "b", "a")).toBe("b");
  });

  it("si se eligió otra a mano mientras sonaba, la respeta", () => {
    expect(followedSongId("a", "b", "c")).toBeNull();
  });

  it("sin cambio de canción, o entre canciones, no hace nada", () => {
    expect(followedSongId("a", "a", "a")).toBeNull();
    expect(followedSongId("a", null, "a")).toBeNull();
    expect(followedSongId(null, "b", "a")).toBeNull();
  });
});
