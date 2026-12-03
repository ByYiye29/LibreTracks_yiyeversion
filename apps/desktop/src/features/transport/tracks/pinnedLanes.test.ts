import { describe, expect, it } from "vitest";

import { trackRowWindowFor } from "./useTrackRowWindow";
import { buildTrackRowLayout } from "./trackLayout";
import { pinnedLaneIndices } from "./pinnedLanes";

describe("carriles fijos de tempo y tono", () => {
  const tracks: Array<{ id: string; isTempo?: boolean; isPitch?: boolean }> = [
    { id: "__tempo__", isTempo: true },
    { id: "__pitch__", isPitch: true },
    ...Array.from({ length: 80 }, (_, index) => ({ id: `t${index}` })),
  ];

  it("encuentra tempo y tono", () => {
    expect(pinnedLaneIndices(tracks)).toEqual([0, 1]);
  });

  it("siguen montados aunque la ventana de filas esté muy abajo", () => {
    const layout = buildTrackRowLayout(tracks as never, 60);
    const window = trackRowWindowFor(
      {
        metrics: { scrollTop: 3000, clientHeight: 600 },
        pressedTrackId: null,
        focusedTrackId: null,
      },
      layout,
      tracks,
      null,
    );
    expect(window.isWindowed).toBe(true);
    expect(window.startIndex).toBeGreaterThan(2);
    expect(window.pinnedIndices).toEqual([0, 1]);
  });
});
