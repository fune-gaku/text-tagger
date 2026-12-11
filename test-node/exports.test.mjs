// Runs under `node --test` on the built package (npm run test:node): the exports map in
// package.json must lead to the built files, as an installed package would resolve it.
import assert from "node:assert/strict";
import { test } from "node:test";

test("the main entry resolves through the exports map", async () => {
  const main = await import("@fune-gaku/text-tagger");
  assert.equal(main.DEFINITION_FORMAT, 1);
});

test("the cli entry resolves through the exports map", async () => {
  const cli = await import("@fune-gaku/text-tagger/cli");
  assert.equal(typeof cli.main, "function");
});
