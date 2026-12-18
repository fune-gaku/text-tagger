<!-- Translated from library.ja.md, which is the source: change that first, then this. -->

# The library

**English** · [日本語](library.ja.md)

The entries and what they promise, for using text-tagger from code. The CLI is in [Usage](usage.md); definitions and settings in [Definitions and settings](definition.md).

## Two entries

| Entry                        | What it holds                                                                                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@fune-gaku/text-tagger`     | The main entry: the definition and settings checks, `runTagging`, `checkAnswer`, the store's types and rules, a store in memory, the JSON Schemas of definitions and settings |
| `@fune-gaku/text-tagger/cli` | The CLI: `main(args, io)` runs one command and returns its exit code; `USAGE` is the usage text                                                                               |

The main entry reads no files and imports no Node modules. Definitions and settings come in as strings or data and the graphs are built in, so it runs in Node (22.13 or later) and in Deno.

It is not on npm. To use it from code, build it in a clone (the `npm ci --ignore-scripts` and `npm run build` of the README's "Try it"), make a file with `npm pack --ignore-scripts` (`fune-gaku-text-tagger-0.0.0.tgz`), and install that file in the project that uses it with `npm install --ignore-scripts <that file> "@graphai/openai_agent@^2.1.0"` (the examples below also import `openAIAgent`, so install `@graphai/openai_agent` too, in the range the main entry uses).

## Running one pass

The definition and the settings are the examples in [Definitions and settings](definition.md) (`definitionYaml` and `settingsYaml` hold those files' text).

```ts
import { openAIAgent } from "@graphai/openai_agent";
import { createMemoryStore, parseDefinition, parseSettings, runTagging } from "@fune-gaku/text-tagger";

const definition = parseDefinition(definitionYaml, "definition.yaml");
const settings = parseSettings(settingsYaml, "settings.yaml");
if (!definition.ok || !settings.ok) throw new Error("the definition or the settings are not valid");

const store = await createMemoryStore(records, settings.value.input); // records: [{ id: "1", review: "…" }, …]
for (;;) {
  const pass = await runTagging(definition.value, settings.value, { agents: { openAIAgent }, store });
  if (pass.refusal !== null) throw new Error(`the API refused a request: ${pass.refusal}`);
  if (!pass.hasWork) break;
}
console.log(store.entries());
```

- `parseDefinition(text, source)` and `parseSettings(text, source, overrides?)` read YAML text and check it, and return `{ ok: true, value }` or the list of problems, `{ ok: false, issues }`. For data, use `checkDefinition` and `checkSettings`. `parseSettings` and `checkSettings` fill in the defaults
- `runTagging(definition, settings, options)` runs **one pass** (each axis takes one batch from the store, sends it, checks the answers and writes them) and returns that pass's counts. When `hasWork` is `true`, more may be left: the caller calls again. When the API refuses a request (HTTP 401, 403 or 404, and a 429 for credits or limits, told by the class name and the `status` of the error the sending agent throws, and for a 429 by its `code` too), the rest of the pass is not sent: the refused pairs and the pairs not sent are not written but counted as `refused` (their attempts stay open, and no failure is counted), `refusal` names the kind, and `hasWork` is `false`. A `false` `hasWork` may still leave pairs not judged, so check `refusal` first
- `options.agents.openAIAgent` is the agent that sends. It is the only one taken for now; others are planned. Without `options.apiKey`, the openai SDK's default applies (the environment variable `OPENAI_API_KEY`). Requests go to OpenAI's API (`OPENAI_BASE_URL`)
- `settings.concurrency` is how many requests are sent at once. The sending node's label is fixed as `llm`, and the caller cannot change it for now
- A wrong input, or a graph that stops, throws a `TaggingError`. Its message names the error's kind only, never the text (a wrong input's problems are in `issues`)

The counts are the pass's only: the caller adds up a run's passes. How many pairs reached the attempt limit in earlier runs is the store's to say (`ExhaustedCounter`).

## Checking one answer

```ts
import { assembleText, checkAnswer, preparePrompts } from "@fune-gaku/text-tagger";

const [prompt] = await preparePrompts(definition.value, settings.value);
const row = assembleText({ review: "Good cake." }, settings.value.input.text);
const checked = await checkAnswer(prompt, row, '{"reasoning":"It is about the cake.","tags":[{"name":"Food"}]}');
// checked: { ok, tags: [{ name, quotes }], violations: [{ kind, count }] }
// quotes: empty with method A; places in the text ([{ start, end }]) with B'
```

- `preparePrompts` builds, for each axis, the texts sent (`system` and the `user` template), the answer's shape (`answerType`) and the key (`key`), with the same graph as `runTagging`. It sends nothing
- `checkAnswer` checks one answer with the rules `runTagging` checks the model's with. It sends nothing and keeps nothing
- `assembleText` builds the text sent, and where the values are in it (`spans`), from the text columns; `fingerprint` gives its fingerprint

## The store (`Store`)

`runTagging` takes rows from a store and writes the results to it. It calls these two only:

```ts
interface Store {
  claim(request: ClaimRequest): Promise<ClaimedRow[]>; // { axis, key, batch, rejudge, maxAttempts }
  write(target: WriteTarget, outcome: Outcome): Promise<WriteStatus>; // { axis, id, attempt }
}
```

The types all come from the main entry.

- `claim` picks up to `batch` rows that need judging (the `needsJudging` rules), opens a new attempt on each and returns them (`id`, `attempt`, `text`, `spans`, `fingerprint`). A row taken in this run is not returned again. Fewer than `batch` means none is left for now
- `write` keeps the outcome and closes the attempt only while the attempt is open (`written`); otherwise it changes nothing (`stale`). If it cannot keep it, `unrecorded`. A success replaces the result; a failure keeps the earlier result and counts one more failure (the `recordOutcome` rules)
- An outcome (`Outcome`) holds the key, the fingerprint, the tokens and the versions; with a success, the tags (names and the quotes' places); with a failure, the kinds of violation (an error by its class name only). Never the text, the answer or an error's message

The rules are exported as functions, so a store of your own can follow them: `needsJudging`, `openAttempt`, `recordOutcome` and `isExhausted`.

`createMemoryStore(records, input)` is a store that keeps everything in memory: for tests, for trying the package from code, and as a model for a store of your own. `entries()` gives a copy of the records; `nextRun()` forgets which rows this run took, as a new run would; `exhausted()` counts the pairs at the attempt limit. The CLI has a store of its own, on the state file. A store on a database, and tests that check a store follows the rules, are planned.

## The text and logs

`runTagging`, `checkAnswer` and `preparePrompts` keep the text out of logs, exceptions' messages and the store's records. To do so they set GraphAI's logger, for the whole process, to one that writes nothing, and do not set it back: other GraphAI graphs in the same process then log nothing either. Do not set GraphAI's logger while they run ([Development](development.md#the-text-and-logs) has more).

This promise covers this package's nodes and GraphAI itself. The sending agent and its SDK are outside it: the openai SDK logs the details of requests and answers when the environment variable `OPENAI_LOG=debug`. `runTagging` does not check for it (the CLI's `tag` does, and stops), so do not set it.

## JSON Schemas

The JSON Schemas of definitions and settings are `definitionSchema` and `settingsSchema`.

## Running the CLI from code

```ts
import { main } from "@fune-gaku/text-tagger/cli";

const code = await main(["validate", "definition.yaml", "--settings", "settings.yaml"], {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});
```

`main` does what the `text-tagger` command does, in this process, with the streams it is given. Files are read from the current folder. For `tag`, `next` and `submit` to stop on a signal, pass `io.signals` too (something whose `on` calls the listener on each SIGINT or SIGTERM; the types are `Io` and `Signal` from `/cli`). Without it, the stopping on a signal (after the step that is running, releasing the lock) does not happen.
