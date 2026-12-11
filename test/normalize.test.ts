// Pins the quote normalization to check.yaml's version. If this fails, the matching changed: raise
// checkVersion in src/graphs/check.yaml, run npm run embed, and update PINNED below to match.
import { describe, expect, it } from "vitest";
import { normalize } from "../src/agents/normalize.ts";
import { graphs } from "../src/index.ts";

const EXAMPLES = ["ｶﾞﾄｰ", "ＡＢＣ abc", "a \t\r\n b", "㌔", "x　y"];

const PINNED = {
  checkVersion: 2,
  results: [
    { text: "ガトー", starts: [0, 2, 3], ends: [2, 3, 4] },
    { text: "ABC abc", starts: [0, 1, 2, 3, 4, 5, 6], ends: [1, 2, 3, 4, 5, 6, 7] },
    { text: "a b", starts: [0, 1, 6], ends: [1, 6, 7] },
    { text: "キロ", starts: [0, 0], ends: [1, 1] },
    { text: "x y", starts: [0, 1, 2], ends: [1, 2, 3] },
  ],
};

describe("quote normalization", () => {
  it("matches the version it is pinned to", () => {
    expect(
      { checkVersion: graphs.checkVersion, results: EXAMPLES.map((example) => normalize(example)) },
      "The quote normalization changed: raise checkVersion in src/graphs/check.yaml, run npm run embed, and update PINNED.",
    ).toEqual(PINNED);
  });
});
