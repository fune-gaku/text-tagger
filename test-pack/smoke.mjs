// One pass through the installed package, with a made-up model and two made-up reviews. It is run
// from the folder the package was installed into: by scripts/test-pack.ts with Node and Deno, and
// in CI with the oldest Node the package supports. It reads no files and uses no network.
/* global console */
import { createMemoryStore, runTagging } from "@fune-gaku/text-tagger";

const definition = {
  format: 1,
  name: "reviews",
  version: "1",
  axes: [
    {
      id: "topic",
      label: "Topic",
      description: "What the review is about.",
      choices: [
        { name: "Food", description: "What was eaten or drunk." },
        { name: "Service", description: "How the staff acted." },
      ],
    },
  ],
};
const settings = { model: "a-model", method: "bprime", input: { id: "id", text: ["review"] } };

/** A model that quotes the word it knows: registered under the name openAIAgent. */
const openAIAgent = {
  name: "openAIAgent",
  agent: async ({ namedInputs }) => {
    const tags = String(namedInputs.prompt).includes("cake") ? [{ name: "Food", quote: "cake" }] : [];
    return { text: JSON.stringify({ tags }), usage: { prompt_tokens: 10, completion_tokens: 2 } };
  },
  mock: async () => ({}),
  samples: [],
  description: "A made-up model.",
  category: [],
  author: "test",
  repository: "test",
  license: "MIT",
};

function check(ok, what) {
  if (!ok) throw new Error(`smoke: ${what}`);
}

const store = await createMemoryStore(
  [
    { id: "1", review: "Good cake." },
    { id: "2", review: "Slow service." },
  ],
  settings.input,
);
const summary = await runTagging(definition, settings, { agents: { openAIAgent }, store });
check(!summary.hasWork, "one pass should take both rows");
check(summary.totals.claimed === 2 && summary.totals.succeeded === 2, "both rows should succeed");
check(summary.totals.inputTokens === 20, "the tokens should be counted");
const first = store.entries().find((each) => each.id === "1")?.entry.result;
const text = "review: Good cake.";
const quote = first?.tags[0]?.quotes[0];
check(
  first?.tags[0]?.name === "Food" && text.slice(quote?.start, quote?.end) === "cake",
  "row 1 should be Food, quoting cake",
);
check(
  (await runTagging(definition, settings, { agents: { openAIAgent }, store })).totals.claimed === 0,
  "a second pass should find nothing",
);
console.log("smoke: one pass ran");
