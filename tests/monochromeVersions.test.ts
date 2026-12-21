import { describe, expect, it } from "vitest";
import { rankVersions } from "../src/providers/monochrome.js";

const t = (id: string, title: string, album: string, explicit: boolean) =>
  ({ id, provider: "monochrome", title, artist: { id: "a", name: "Travis Scott" }, album: { id: null, title: album }, duration: 1, explicit } as any);

describe("rankVersions", () => {
  it("drops the clean copy when the explicit one is listed and puts DJ mixes last", () => {
    const out = rankVersions([
      t("mix", "FE!N [Mixed]", "Club (DJ Mix)", true),
      t("clean", "FE!N (feat. Playboi Carti)", "UTOPIA", false),
      t("explicit", "FE!N (feat. Playboi Carti)", "UTOPIA", true),
      t("other", "SICKO MODE", "ASTROWORLD", false),
    ]);
    expect(out.map((x) => x.id)).toEqual(["explicit", "other", "mix"]);
  });
});
