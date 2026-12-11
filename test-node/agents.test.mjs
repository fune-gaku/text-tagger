// Runs every exported agent's samples on the built package, with GraphAI's own runner, as an
// installed package would be used.
import assert from "node:assert/strict";
import { test } from "node:test";
// The package index also loads a runner that needs @graphai/namedinput_validator_agent_filter, which
// test_utils lists only as its own dev dependency; this module needs graphai and vanilla alone.
import { agentTestRunner } from "@receptron/test_utils/lib/agent_test_runner.js";
import * as tagger from "@fune-gaku/text-tagger";

const AGENTS = ["renderAgent", "sha256Agent", "answerCheckAgent", "substringAgent", "countAgent"];
const STORE_AGENTS = ["storeClaimAgent", "storeWriteAgent"];

// The store the two store agents' samples are written for: it hands out one row and writes anything.
const store = {
  claim: async () => [
    { id: "r1", attempt: "1", text: "review: Good cake.", spans: [{ start: 8, end: 18 }], fingerprint: "f1" },
  ],
  write: async () => "written",
};

test("every agent is exported with samples", () => {
  for (const name of [...AGENTS, ...STORE_AGENTS]) {
    assert.equal(tagger[name]?.name, name);
    assert.ok(tagger[name].samples.length > 0, `${name} has no samples`);
  }
});

for (const name of AGENTS) {
  await agentTestRunner(tagger[name]);
}
for (const name of STORE_AGENTS) {
  await agentTestRunner(tagger[name], { store });
}
