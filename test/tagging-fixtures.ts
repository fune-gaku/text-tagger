// Shared by the one-pass tests: a made-up definition of three axes, settings, records, and a send
// agent registered as openAIAgent that answers from the text without calling anything.
import type { AgentFunction, AgentFunctionInfo } from "graphai";
import {
  createMemoryStore,
  runTagging,
  type Definition,
  type MemoryStore,
  type Outcome,
  type Settings,
  type Store,
  type Counts,
  type TaggingOptions,
  type TaggingSummary,
  type WriteTarget,
} from "../src/index.ts";
import { TOPIC_AXIS } from "./fixtures.ts";

export const MOOD_AXIS = {
  id: "mood",
  label: "Mood",
  description: "How the writer felt.",
  choices: [
    { name: "Happy", description: "Pleased with the visit." },
    { name: "Unhappy", description: "Displeased with the visit." },
  ],
};

export const VISIT_AXIS = {
  id: "visit",
  label: "Visit",
  description: "Whether the writer had been before.",
  choices: [
    { name: "First", description: "The first visit." },
    { name: "Repeat", description: "Not the first visit." },
  ],
};

export const DEFINITION: Definition = {
  format: 1,
  name: "reviews",
  version: "1",
  axes: [TOPIC_AXIS, MOOD_AXIS, VISIT_AXIS],
};

export function settingsWith(overrides: Partial<Settings> = {}): Settings {
  return {
    model: "a-model",
    agent: "openAIAgent",
    method: "bprime",
    evidence: "position",
    rejudge: "new",
    batch: 20,
    maxAttempts: 3,
    concurrency: 4,
    input: { id: "id", text: ["review"] },
    ...overrides,
  };
}

export const RECORDS = [
  { id: "r1", review: "Good cake, and the waiter smiled." },
  { id: "r2", review: "Slow, and the cake was dry." },
  { id: "r3", review: "Came again for the cake." },
];

/** One call to the send agent, as the agent received it. */
export type Call = { axis: string; text: string; system: string; prompt: string; model: string };

/** Where each word of the records points, by axis: the made-up model quotes the word itself. */
const WORDS: Record<string, [string, string][]> = {
  topic: [
    ["cake", "Food"],
    ["waiter", "Service"],
  ],
  mood: [
    ["Good", "Happy"],
    ["Slow", "Unhappy"],
  ],
  visit: [["again", "Repeat"]],
};

/** What the made-up model answers with method bprime: every word it knows, quoted. */
export function bprimeAnswer(call: Call): string {
  const tags = (WORDS[call.axis] ?? [])
    .filter(([word]) => call.text.includes(word))
    .map(([word, name]) => ({ name, quote: word }));
  return JSON.stringify({ tags });
}

export type Reply = (call: Call) => unknown;

/**
 * A send agent under the name openAIAgent. reply returns what the agent returns (or throws); the
 * default answers like a model would, with usage. calls lists every call, and peak the most calls
 * running at once.
 */
export function mockSend(reply: Reply = (call) => ({ text: bprimeAnswer(call), usage: usage() })): AgentFunctionInfo & {
  calls: Call[];
  peak: () => number;
} {
  const calls: Call[] = [];
  let running = 0;
  let peak = 0;
  const agent: AgentFunction<Record<string, never>, Record<string, unknown>, Record<string, unknown>> = async ({
    namedInputs,
  }) => {
    const system = String(namedInputs.system);
    const prompt = String(namedInputs.prompt);
    const axis = DEFINITION.axes.find((each) => system.includes(`${each.label}: ${each.description}`))?.id ?? "";
    const call: Call = { axis, text: prompt.replace(/^Text:\n/, ""), system, prompt, model: String(namedInputs.model) };
    calls.push(call);
    running += 1;
    peak = Math.max(peak, running);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const result: unknown = await reply(call);
      return isResult(result) ? result : {};
    } finally {
      running -= 1;
    }
  };
  return {
    name: "openAIAgent",
    agent,
    mock: agent,
    samples: [],
    description: "A made-up model for tests.",
    category: [],
    author: "test",
    repository: "test",
    license: "MIT",
    calls,
    peak: () => peak,
  };
}

function isResult(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * An error shaped like the openai SDK's for an HTTP status: an Error whose class has the given name
 * and that holds the status (none when status is undefined) and the fields given (the SDK's code and
 * type, from the answer's body).
 */
export function apiError(className: string, status?: number, fields: Readonly<Record<string, unknown>> = {}): Error {
  class ApiError extends Error {
    constructor() {
      super("the request was refused");
      if (status !== undefined) Object.defineProperty(this, "status", { value: status, enumerable: true });
      for (const [name, value] of Object.entries(fields)) {
        Object.defineProperty(this, name, { value, enumerable: true });
      }
    }
  }
  Object.defineProperty(ApiError, "name", { value: className });
  return new ApiError();
}

export function usage(prompt = 10, completion = 3): { prompt_tokens: number; completion_tokens: number } {
  return { prompt_tokens: prompt, completion_tokens: completion };
}

/** A store that passes everything to another and keeps each write it was given. */
export function recording(store: Store): Store & { writes: { target: WriteTarget; outcome: Outcome }[] } {
  const writes: { target: WriteTarget; outcome: Outcome }[] = [];
  return {
    writes,
    claim: (request) => store.claim(request),
    write: (target, outcome) => {
      writes.push({ target, outcome });
      return store.write(target, outcome);
    },
  };
}

export async function memory(records: readonly unknown[] = RECORDS, settings = settingsWith()): Promise<MemoryStore> {
  return createMemoryStore(records, settings.input);
}

export async function pass(
  send: AgentFunctionInfo,
  store: Store,
  settings = settingsWith(),
  extra: Partial<TaggingOptions> = {},
  definition = DEFINITION,
): Promise<TaggingSummary> {
  return runTagging(definition, settings, { agents: { openAIAgent: send }, store, ...extra });
}

export const COUNT_KEYS: readonly (keyof Counts)[] = [
  "claimed",
  "succeeded",
  "failed",
  "stale",
  "unrecorded",
  "refused",
  "claimErrors",
  "inputTokens",
  "outputTokens",
];

/** Runs passes until hasWork is false, as the CLI will, and adds up their counts. */
export async function untilDone(
  send: AgentFunctionInfo,
  store: Store,
  settings = settingsWith(),
): Promise<{ passes: TaggingSummary[]; totals: Counts }> {
  const passes: TaggingSummary[] = [];
  for (;;) {
    const summary = await pass(send, store, settings);
    passes.push(summary);
    if (!summary.hasWork) break;
    if (passes.length > 50) throw new Error("hasWork did not end");
  }
  const totals: Counts = {
    claimed: 0,
    succeeded: 0,
    failed: 0,
    stale: 0,
    unrecorded: 0,
    refused: 0,
    claimErrors: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  for (const summary of passes) for (const key of COUNT_KEYS) totals[key] += summary.totals[key];
  return { passes, totals };
}
