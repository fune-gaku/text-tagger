// Runs under `node --test` on the built package (npm run test:node): the exports map in
// package.json must lead to the built files, as an installed package would resolve it.
import assert from "node:assert/strict";
import { test } from "node:test";

test("the main entry resolves through the exports map", async () => {
  const main = await import("@fune-gaku/text-tagger");
  assert.equal(main.DEFINITION_FORMAT, 1);
});

test("the main entry exports these values and no others", async () => {
  const main = await import("@fune-gaku/text-tagger");
  assert.deepEqual(Object.keys(main).sort(), [
    "DEFINITION_FORMAT",
    "OPENAI_BASE_URL",
    "TaggingError",
    "answerCheckAgent",
    "assembleText",
    "checkAnswer",
    "checkDefinition",
    "checkSettings",
    "countAgent",
    "createMemoryStore",
    "definitionSchema",
    "fingerprint",
    "graphs",
    "isExhausted",
    "needsJudging",
    "openAttempt",
    "parseDefinition",
    "parseSettings",
    "preparePrompts",
    "recordOutcome",
    "renderAgent",
    "runTagging",
    "settingsSchema",
    "sha256Agent",
    "storeClaimAgent",
    "storeWriteAgent",
    "substringAgent",
  ]);
  assert.deepEqual(Object.keys(main.graphs).sort(), ["check", "checkVersion", "prompt", "tagging"]);
});

test("the cli entry resolves through the exports map", async () => {
  const cli = await import("@fune-gaku/text-tagger/cli");
  assert.deepEqual(Object.keys(cli).sort(), ["USAGE", "main"]);
  assert.equal(typeof cli.main, "function");
});
