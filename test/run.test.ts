// One pass with runTagging: the entry's checks, the flow through tagging.yaml, the counts, judging
// again, failing stores, concurrency, and the text staying out of logs and records. The model is
// made up (tagging-fixtures.ts); test/openai-agent.test.ts runs the real openAIAgent.
import { GraphAI, GraphAILogger } from "graphai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import {
  TaggingError,
  parseSettings,
  preparePrompts,
  runTagging,
  type ClaimedRow,
  type Counts,
  type Outcome,
  type Refusal,
  type Settings,
  type Store,
  type TaggingSummary,
  type WriteTarget,
} from "../src/index.ts";
import { TOPIC_AXIS } from "./fixtures.ts";
import {
  COUNT_KEYS,
  DEFINITION,
  MOOD_AXIS,
  RECORDS,
  apiError,
  bprimeAnswer,
  memory,
  mockSend,
  pass,
  recording,
  settingsWith,
  untilDone,
  usage,
  type Call,
} from "./tagging-fixtures.ts";

const ONE_AXIS = { ...DEFINITION, axes: [TOPIC_AXIS] };
const HEX64: unknown = expect.stringMatching(/^[0-9a-f]{64}$/);
const ANY_STRING: unknown = expect.any(String);

function containing(value: Record<string, unknown>): unknown {
  return expect.objectContaining(value);
}

async function runUnchecked(definition: unknown, settings: unknown, options: unknown): Promise<unknown> {
  const result: unknown = await Reflect.apply(runTagging, undefined, [definition, settings, options]);
  return result;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("it did not throw");
}

function answer(call: Call, json: unknown): { text: string; usage: ReturnType<typeof usage> } {
  return { text: typeof json === "string" ? json : JSON.stringify(json), usage: usage() };
}

describe("the entry", () => {
  type Build = (store: Record<string, unknown>, send: ReturnType<typeof mockSend>) => [unknown, unknown, unknown];
  const ok: Build = (store, send) => [DEFINITION, settingsWith(), { agents: { openAIAgent: send }, store }];
  const CASES: [string, Build, string][] = [
    [
      "versions in a Map",
      (store, send) => [
        DEFINITION,
        settingsWith(),
        { agents: { openAIAgent: send }, store, versions: new Map([["graphai", "2.0.0"]]) },
      ],
      "/versions",
    ],
    [
      "versions in a Date",
      (store, send) => [DEFINITION, settingsWith(), { agents: { openAIAgent: send }, store, versions: new Date(0) }],
      "/versions",
    ],
    [
      "a broken definition",
      (store, send) => [{ ...DEFINITION, format: 2 }, settingsWith(), { agents: { openAIAgent: send }, store }],
      "/format",
    ],
    [
      "broken settings",
      (store, send) => [DEFINITION, { ...settingsWith(), batch: 0 }, { agents: { openAIAgent: send }, store }],
      "/batch",
    ],
    [
      "anthropicAgent",
      (store, send) => [
        DEFINITION,
        settingsWith({ agent: "anthropicAgent" }),
        { agents: { openAIAgent: send }, store },
      ],
      "/agent",
    ],
    [
      "an agent:<name> route",
      (store, send) => [DEFINITION, settingsWith({ agent: "agent:helper" }), { agents: { openAIAgent: send }, store }],
      "/agent",
    ],
    ["no agent registered", (store) => [DEFINITION, settingsWith(), { agents: {}, store }], "/agents/openAIAgent"],
    [
      "another agent beside it",
      (store, send) => [DEFINITION, settingsWith(), { agents: { openAIAgent: send, mapAgent: send }, store }],
      "/agents/mapAgent",
    ],
    [
      "an agent that is not a function",
      (store) => [DEFINITION, settingsWith(), { agents: { openAIAgent: { agent: "send" } }, store }],
      "/agents/openAIAgent",
    ],
    [
      "a store without claim",
      (store, send) => [DEFINITION, settingsWith(), { agents: { openAIAgent: send }, store: { write: store.write } }],
      "/store",
    ],
    [
      "a store without write",
      (store, send) => [DEFINITION, settingsWith(), { agents: { openAIAgent: send }, store: { claim: store.claim } }],
      "/store",
    ],
    [
      "an apiKey that is not a string",
      (store, send) => [DEFINITION, settingsWith(), { agents: { openAIAgent: send }, store, apiKey: 1 }],
      "/apiKey",
    ],
    [
      "versions that are not strings",
      (store, send) => [DEFINITION, settingsWith(), { agents: { openAIAgent: send }, store, versions: { a: 1 } }],
      "/versions",
    ],
    ["options that are not an object", () => [DEFINITION, settingsWith(), null], ""],
  ];

  it.each(CASES)("refuses %s before calling the store or the model", async (_what, build, path) => {
    const store = { claim: vi.fn(), write: vi.fn() };
    const send = mockSend();
    const [definition, settings, options] = build(store, send);
    const error = await caught(runUnchecked(definition, settings, options));
    expect(error).toBeInstanceOf(TaggingError);
    expect(error instanceof TaggingError ? error.issues.map((issue) => issue.path) : []).toContain(path);
    expect(store.claim).not.toHaveBeenCalled();
    expect(store.write).not.toHaveBeenCalled();
    expect(send.calls).toHaveLength(0);
  });

  it.each([
    ["anthropicAgent", "not accepted yet"],
    ["agent:helper", "for next and submit"],
  ])("says why %s is refused", async (agent, reason) => {
    const store = { claim: vi.fn(), write: vi.fn() };
    const error = await caught(
      runUnchecked(DEFINITION, settingsWith({ agent }), { agents: { openAIAgent: mockSend() }, store }),
    );
    const issues = error instanceof TaggingError ? error.issues : [];
    expect(issues.map((issue) => [issue.source, issue.path])).toEqual([["settings", "/agent"]]);
    expect(issues[0]?.message).toContain(reason);
  });

  describe("an input that throws when read", () => {
    const SECRET = "SECRET7f1eprivatereport";
    function throwing<T extends object>(value: T, key: string): T {
      return Object.defineProperty({ ...value }, key, {
        enumerable: true,
        get: () => {
          throw new Error(SECRET);
        },
      });
    }
    const throwingKeys = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error(SECRET);
        },
      },
    );

    it.each([
      [
        "a definition with a getter",
        "definition",
        (o: Record<string, unknown>) => [throwing(DEFINITION, "axes"), settingsWith(), o],
      ],
      [
        "settings with a getter",
        "settings",
        (o: Record<string, unknown>) => [DEFINITION, throwing(settingsWith(), "model"), o],
      ],
      [
        "a store whose claim is a getter",
        "options",
        (o: Record<string, unknown>) => [
          DEFINITION,
          settingsWith(),
          { ...o, store: throwing({ write: vi.fn() }, "claim") },
        ],
      ],
      [
        "agents that cannot list their keys",
        "options",
        (o: Record<string, unknown>) => [DEFINITION, settingsWith(), { ...o, agents: throwingKeys }],
      ],
      [
        "versions with a getter",
        "options",
        (o: Record<string, unknown>) => [DEFINITION, settingsWith(), { ...o, versions: throwing({}, "a") }],
      ],
    ] as const)("refuses %s with a fixed message, without the exception", async (_what, source, build) => {
      const store = { claim: vi.fn(), write: vi.fn() };
      const send = mockSend();
      const [definition, settings, options] = build({ agents: { openAIAgent: send }, store });
      const error = await caught(runUnchecked(definition, settings, options));
      expect(error).toBeInstanceOf(TaggingError);
      const tagging = error instanceof TaggingError ? error : undefined;
      expect(tagging?.issues).toContainEqual({ source, path: "", message: "cannot be read" });
      expect(`${String(tagging?.message)} ${String(tagging?.stack)} ${JSON.stringify(tagging?.issues)}`).not.toContain(
        SECRET,
      );
      expect(tagging?.cause).toBeUndefined();
      expect(store.claim).not.toHaveBeenCalled();
      expect(send.calls).toHaveLength(0);
    });

    it("refuses a definition that is not plain data", async () => {
      const store = { claim: vi.fn(), write: vi.fn() };
      const definition = { ...DEFINITION, note: () => SECRET };
      const error = await caught(
        runUnchecked(definition, settingsWith(), { agents: { openAIAgent: mockSend() }, store }),
      );
      expect(error instanceof TaggingError ? error.issues : []).toContainEqual({
        source: "definition",
        path: "",
        message: "cannot be read",
      });
      expect(store.claim).not.toHaveBeenCalled();
    });

    it("reads the definition, the settings and the versions once, and uses what it checked", async () => {
      const inner = await memory();
      const store = recording(inner);
      const reads = { axes: 0, model: 0, version: 0 };
      function flips(name: keyof typeof reads, first: unknown, later: unknown): () => unknown {
        return () => {
          reads[name] += 1;
          return reads[name] === 1 ? first : later;
        };
      }
      const definition = Object.defineProperty({ ...DEFINITION }, "axes", {
        enumerable: true,
        get: flips("axes", DEFINITION.axes, []),
      });
      const settings = Object.defineProperty(settingsWith(), "model", {
        enumerable: true,
        get: flips("model", "a-model", 7),
      });
      const versions = Object.defineProperty({}, "graphai", { enumerable: true, get: flips("version", "2.0.0", 2) });
      const summary = await runUnchecked(definition, settings, {
        agents: { openAIAgent: mockSend() },
        store,
        versions,
      });
      expect(summary).toMatchObject({ totals: { claimed: 9, succeeded: 9, unrecorded: 0 } });
      expect(reads).toEqual({ axes: 1, model: 1, version: 1 });
      expect(store.writes.map(({ outcome }) => outcome.versions)).toEqual(Array(9).fill({ graphai: "2.0.0" }));
    });

    it("records a version named __proto__ as a version", async () => {
      const store = recording(await memory());
      const versions: unknown = JSON.parse('{"__proto__":"1.0"}');
      await runUnchecked(DEFINITION, settingsWith(), { agents: { openAIAgent: mockSend() }, store, versions });
      const kept = store.writes.map(({ outcome }) => Object.entries(outcome.versions));
      expect(kept).toEqual(Array(9).fill([["__proto__", "1.0"]]));
    });

    it("reads the store's functions and the agent once, while checking, and uses that copy", async () => {
      const inner = await memory();
      const send = mockSend();
      const reads = { claim: 0, agent: 0 };
      function once<T>(name: keyof typeof reads, value: T): () => T {
        return () => {
          reads[name] += 1;
          if (reads[name] > 1) throw new Error(SECRET);
          return value;
        };
      }
      const store = Object.defineProperty(
        { write: (target: WriteTarget, outcome: Outcome) => inner.write(target, outcome) },
        "claim",
        { enumerable: true, get: once("claim", (request: Parameters<Store["claim"]>[0]) => inner.claim(request)) },
      );
      const agent = Object.defineProperty({ ...send }, "agent", { enumerable: true, get: once("agent", send.agent) });
      const summary = await runUnchecked(DEFINITION, settingsWith(), { agents: { openAIAgent: agent }, store });
      expect(summary).toMatchObject({ totals: { claimed: 9, succeeded: 9, claimErrors: 0 } });
      expect(reads).toEqual({ claim: 1, agent: 1 });
    });
  });

  it("checks values built in code, and fills in the settings' defaults", async () => {
    const send = mockSend();
    const store = { claim: vi.fn(async () => Promise.resolve([])), write: vi.fn() };
    const [definition, , options] = ok(store, send);
    await runUnchecked(definition, { model: "a-model", input: { id: "id", text: ["review"] } }, options);
    expect(store.claim).toHaveBeenCalledTimes(3);
    expect(store.claim).toHaveBeenCalledWith(
      expect.objectContaining({ axis: "topic", batch: 20, rejudge: "new", maxAttempts: 3 }),
    );
  });
});

describe("one pass", () => {
  it("tags every row on every axis and writes what it found", async () => {
    const store = recording(await memory());
    const send = mockSend();
    const summary = await pass(send, store, settingsWith(), { versions: { "a-package": "1.2.3" } });
    expect(summary.hasWork).toBe(false);
    expect(summary.refusal).toBeNull();
    expect(summary.totals).toEqual({
      claimed: 9,
      succeeded: 9,
      failed: 0,
      stale: 0,
      unrecorded: 0,
      refused: 0,
      claimErrors: 0,
      inputTokens: 90,
      outputTokens: 27,
    });
    expect(summary.axes.map((axis) => axis.axis)).toEqual(["topic", "mood", "visit"]);
    expect(store.writes).toHaveLength(9);
    const first = store.writes.find((write) => write.target.axis === "topic" && write.target.id === "r1");
    const text = `review: ${RECORDS[0]?.review ?? ""}`;
    expect(first?.outcome).toEqual({
      key: summary.axes[0]?.key,
      fingerprint: HEX64,
      inputTokens: 10,
      outputTokens: 3,
      versions: { "a-package": "1.2.3" },
      kind: "success",
      tags: [
        { name: "Food", quotes: [{ start: text.indexOf("cake"), end: text.indexOf("cake") + 4 }] },
        { name: "Service", quotes: [{ start: text.indexOf("waiter"), end: text.indexOf("waiter") + 6 }] },
      ],
    });
    expect(first?.target.attempt).toEqual(expect.any(String));
  });

  it("sends the assembled text with the axis's prompt, once per row and axis", async () => {
    const send = mockSend();
    await pass(send, await memory());
    expect(send.calls).toHaveLength(9);
    expect(send.calls.filter((call) => call.axis === "mood").map((call) => call.text)).toEqual(
      RECORDS.map((record) => `review: ${record.review}`),
    );
    expect(new Set(send.calls.map((call) => call.model))).toEqual(new Set(["a-model"]));
  });

  it("fails only the row whose answer picks a choice outside the list", async () => {
    const store = recording(await memory());
    const send = mockSend((call) =>
      call.axis === "topic" && call.text.includes("Slow")
        ? answer(call, { tags: [{ name: "Dessert", quote: "cake" }] })
        : answer(call, bprimeAnswer(call)),
    );
    const summary = await pass(send, store);
    expect(summary.axes[0]).toMatchObject({ axis: "topic", succeeded: 2, failed: 1 });
    expect(summary.totals).toMatchObject({ succeeded: 8, failed: 1 });
    const failed = store.writes.find((write) => write.outcome.kind === "failure");
    expect(failed?.target).toMatchObject({ axis: "topic", id: "r2" });
    expect(failed?.outcome).toMatchObject({ kind: "failure", violations: [{ kind: "choice", count: 1 }] });
  });

  it("fails only the row whose model call throws, keeping the error's class", async () => {
    const store = recording(await memory());
    const send = mockSend((call) => {
      if (call.axis === "mood" && call.text.includes("again")) throw new TypeError("could not send");
      return answer(call, bprimeAnswer(call));
    });
    const summary = await pass(send, store);
    expect(summary.totals).toMatchObject({ succeeded: 8, failed: 1 });
    const failed = store.writes.find((write) => write.outcome.kind === "failure");
    expect(failed?.target).toMatchObject({ axis: "mood", id: "r3" });
    expect(failed?.outcome).toMatchObject({ violations: [{ kind: "error", count: 1 }], error: "TypeError" });
  });

  it("keeps no tags when one of two quotes is not in the text", async () => {
    const store = await memory();
    const send = mockSend((call) =>
      call.axis === "topic" && call.text.includes("waiter")
        ? answer(call, {
            tags: [
              { name: "Food", quote: "cake" },
              { name: "Service", quote: "the waitress" },
            ],
          })
        : answer(call, bprimeAnswer(call)),
    );
    const summary = await pass(send, store);
    expect(summary.axes[0]).toMatchObject({ succeeded: 2, failed: 1 });
    const entry = store.entries().find((each) => each.axis === "topic" && each.id === "r1")?.entry;
    expect(entry).toEqual({ failures: { key: summary.axes[0]?.key, fingerprint: ANY_STRING, count: 1 } });
  });

  it("keeps method a's names with no quotes", async () => {
    const store = recording(await memory());
    const send = mockSend((call) =>
      answer(call, {
        reasoning: "It is about what was eaten.",
        tags: call.axis === "topic" && call.text.includes("cake") ? [{ name: "Food" }] : [],
      }),
    );
    const summary = await pass(send, store, settingsWith({ method: "a", evidence: "none" }));
    expect(summary.totals).toMatchObject({ succeeded: 9, failed: 0 });
    const first = store.writes.find((write) => write.target.axis === "topic" && write.target.id === "r1");
    expect(first?.outcome).toMatchObject({ kind: "success", tags: [{ name: "Food", quotes: [] }] });
  });

  it("runs method a, with no quotes, when the settings do not name a method", async () => {
    const parsed = parseSettings(
      stringify({ model: "a-model", input: { id: "id", text: ["review"] } }),
      "settings.yaml",
    );
    if (!parsed.ok) throw new Error("the settings are not valid");
    expect([parsed.value.method, parsed.value.evidence]).toEqual(["a", "none"]);
    const prompts = await preparePrompts(DEFINITION, parsed.value);
    for (const prompt of prompts) {
      expect(prompt.quotes).toBe(false);
      expect(prompt.answerType).toMatchObject({ schema: { required: ["reasoning", "tags"] } });
    }
    const store = recording(await memory(RECORDS, parsed.value));
    const send = mockSend((call) =>
      answer(call, {
        reasoning: "It is about what was eaten.",
        tags: call.axis === "topic" && call.text.includes("cake") ? [{ name: "Food" }] : [],
      }),
    );
    const summary = await pass(send, store, parsed.value);
    expect(summary.totals).toMatchObject({ succeeded: 9, failed: 0 });
    const first = store.writes.find((write) => write.target.axis === "topic" && write.target.id === "r1");
    expect(first?.outcome).toMatchObject({ kind: "success", tags: [{ name: "Food", quotes: [] }] });
  });

  it.each([
    ["an empty list", '{"tags":[]}', { kind: "success", tags: [] }],
    ["a refusal (no text)", null, { kind: "failure", violations: [{ kind: "parse", count: 1 }] }],
    [
      "an answer in a code block",
      'Here:\n```json\n{"tags":[{"name":"Food","quote":"cake"}]}\n```',
      { kind: "success" },
    ],
    ["an answer with no text field", undefined, { kind: "failure" }],
  ])("records %s", async (_what, text, expected) => {
    const store = recording(await memory([RECORDS[0]]));
    const send = mockSend(() => (text === undefined ? { usage: usage() } : { text, usage: usage() }));
    await pass(send, store, settingsWith(), {}, ONE_AXIS);
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0]?.outcome).toMatchObject(expected);
  });
});

describe("the counts", () => {
  it("counts no tokens when the model reports none", async () => {
    const send = mockSend((call) => ({ text: bprimeAnswer(call) }));
    const summary = await pass(send, await memory());
    expect(summary.totals).toMatchObject({ succeeded: 9, inputTokens: 0, outputTokens: 0 });
  });

  it("fills every count with 0 when no axis has rows", async () => {
    const summary = await pass(mockSend(), await memory([]));
    const zeros = Object.fromEntries(COUNT_KEYS.map((key) => [key, 0]));
    expect(summary.hasWork).toBe(false);
    expect(summary.totals).toEqual(zeros);
    for (const axis of summary.axes) expect(axis).toEqual({ axis: axis.axis, key: axis.key, ...zeros });
  });

  it("fills every count with 0 for an axis with no rows beside axes with rows", async () => {
    const inner = await memory();
    const store: Store = {
      claim: async (request) => (request.axis === "mood" ? [] : inner.claim(request)),
      write: (target, outcome) => inner.write(target, outcome),
    };
    const summary = await pass(mockSend(), store);
    expect(summary.axes[1]).toEqual({
      axis: "mood",
      key: summary.axes[1]?.key,
      ...Object.fromEntries(COUNT_KEYS.map((key) => [key, 0])),
    });
    expect(summary.totals).toMatchObject({ claimed: 6, succeeded: 6 });
  });

  it("has work while an axis claims a full batch, and ends without sending a row twice", async () => {
    const records = ["a", "b", "c", "d", "e"].map((id) => ({ id, review: `The cake ${id}.` }));
    const send = mockSend();
    const settings = settingsWith({ batch: 2 });
    const { passes, totals } = await untilDone(send, await memory(records, settings), settings);
    expect(passes.map((summary) => summary.hasWork)).toEqual([true, true, false]);
    expect(totals).toMatchObject({ claimed: 15, succeeded: 15 });
    const sent = send.calls.map((call) => `${call.axis}:${call.text}`);
    expect(new Set(sent).size).toBe(15);
  });

  it("has no work when the store cannot claim, and counts the failures", async () => {
    const store: Store = {
      claim: async () => Promise.reject(new Error("the store is down")),
      write: vi.fn(),
    };
    const send = mockSend();
    const summary = await pass(send, store, settingsWith({ batch: 1 }));
    expect(summary.hasWork).toBe(false);
    expect(summary.totals).toMatchObject({ claimed: 0, claimErrors: 3 });
    expect(send.calls).toHaveLength(0);
  });

  it("counts a stale write apart from successes", async () => {
    const inner = await memory();
    const store: Store = { claim: (request) => inner.claim(request), write: async () => Promise.resolve("stale") };
    const summary = await pass(mockSend(), store);
    expect(summary.totals).toMatchObject({ claimed: 9, succeeded: 0, failed: 0, stale: 9 });
  });
});

describe("preparePrompts", () => {
  it("gives each axis the key, the texts and the answer type that a pass uses", async () => {
    const settings = settingsWith();
    const prompts = await preparePrompts(DEFINITION, settings);
    expect(prompts.map((prompt) => prompt.axis)).toEqual(["topic", "mood", "visit"]);
    const send = mockSend();
    const result = await pass(send, await memory([RECORDS[0]]), settings);
    expect(prompts.map((prompt) => prompt.key)).toEqual(result.axes.map((axis) => axis.key));
    const topic = prompts[0];
    const sent = send.calls.find((call) => call.axis === "topic");
    expect(topic?.system).toBe(sent?.system);
    // The user text is a template: the row's text goes in its place when a row is sent.
    expect(topic?.user.replace("${text}", sent?.text ?? "")).toBe(sent?.prompt);
    expect(topic?.answerType).toMatchObject({ name: ANY_STRING, strict: true });
  });

  it("refuses what runTagging refuses, before running a graph", async () => {
    const error = await caught(preparePrompts({ ...DEFINITION, axes: [] }, settingsWith()));
    expect(error).toBeInstanceOf(TaggingError);
  });
});

describe("judging again", () => {
  const settings = settingsWith();

  it("judges every row once, then none until the key changes or all is asked", async () => {
    const store = await memory();
    const send = mockSend();
    expect((await pass(send, store, settings)).totals.claimed).toBe(9);
    expect((await pass(send, store, settings)).totals.claimed).toBe(0);
    store.nextRun();
    expect((await pass(send, store, settings)).totals.claimed).toBe(0);
    store.nextRun();
    // A different model makes a different key: new keeps the old results, all judges again.
    expect((await pass(send, store, settingsWith({ model: "another-model" }))).totals.claimed).toBe(0);
    store.nextRun();
    expect((await pass(send, store, settingsWith({ model: "another-model", rejudge: "all" }))).totals.claimed).toBe(9);
    store.nextRun();
    // Same key and text: all judges again, new does not.
    expect((await pass(send, store, settingsWith({ rejudge: "all" }))).totals.claimed).toBe(9);
    expect((await pass(send, store, settingsWith({ rejudge: "all" }))).totals.claimed).toBe(0);
  });

  it("keeps the old key's result under new, and replaces it under all", async () => {
    const store = await memory([RECORDS[0]]);
    const first = await pass(mockSend(), store, settings, {}, ONE_AXIS);
    store.nextRun();
    const other = settingsWith({ model: "another-model", rejudge: "all" });
    const second = await pass(mockSend(), store, other, {}, ONE_AXIS);
    expect(second.axes[0]?.key).not.toBe(first.axes[0]?.key);
    expect(store.entries()[0]?.entry.result?.key).toBe(second.axes[0]?.key);
  });

  it("counts failures for this run's passes, which the last pass alone does not show", async () => {
    const records = [
      { id: "ok", review: "The cake." },
      { id: "bad", review: "The waiter." },
    ];
    const send = mockSend((call) =>
      call.axis === "topic" && call.text.includes("waiter")
        ? answer(call, "not json")
        : answer(call, bprimeAnswer(call)),
    );
    const two = settingsWith({ batch: 2 });
    const { passes, totals } = await untilDone(send, await memory(records, two), two);
    expect(passes).toHaveLength(2);
    expect(passes[1]?.totals.failed).toBe(0);
    expect(totals).toMatchObject({ claimed: 6, failed: 1, succeeded: 5 });
  });

  it("tries a failing row up to maxAttempts, and all counts again from 0", async () => {
    const limit = settingsWith({ maxAttempts: 2 });
    const store = await memory([RECORDS[0]], limit);
    let failing = true;
    const send = mockSend((call) => (failing ? answer(call, "not json") : answer(call, bprimeAnswer(call))));
    const run = async (settings = limit): Promise<number> => {
      store.nextRun();
      return (await pass(send, store, settings, {}, ONE_AXIS)).totals.claimed;
    };
    const key = (await pass(send, store, limit, {}, ONE_AXIS)).axes[0]?.key ?? "";
    expect(await run()).toBe(1);
    expect(store.entries()[0]?.entry.failures?.count).toBe(2);
    // The limit is reached: the next run claims nothing and counts nothing, but the store knows.
    expect(await run()).toBe(0);
    expect(await store.exhausted("topic", key, 2)).toBe(1);
    // all counts from 0: one more failure is 1, and new tries it again.
    expect(await run(settingsWith({ maxAttempts: 2, rejudge: "all" }))).toBe(1);
    expect(store.entries()[0]?.entry.failures?.count).toBe(1);
    expect(await store.exhausted("topic", key, 2)).toBe(0);
    failing = false;
    expect(await run()).toBe(1);
    expect(store.entries()[0]?.entry).toEqual({ result: containing({ key }) });
  });

  it("tries again a row whose result was kept when judging it again fails", async () => {
    const store = await memory([RECORDS[0]]);
    let failing = false;
    const send = mockSend((call) => (failing ? answer(call, "not json") : answer(call, bprimeAnswer(call))));
    await pass(send, store, settings, {}, ONE_AXIS);
    const kept = store.entries()[0]?.entry.result;
    failing = true;
    store.nextRun();
    await pass(send, store, settingsWith({ rejudge: "all" }), {}, ONE_AXIS);
    expect(store.entries()[0]?.entry).toEqual({ result: kept, failures: containing({ count: 1 }) });
    failing = false;
    store.nextRun();
    expect((await pass(send, store, settings, {}, ONE_AXIS)).totals.claimed).toBe(1);
    expect(store.entries()[0]?.entry).toEqual({ result: kept });
  });
});

describe("a refused request", () => {
  const KINDS: [Refusal, number, Record<string, unknown>][] = [
    ["AuthenticationError", 401, {}],
    ["PermissionDeniedError", 403, {}],
    ["NotFoundError", 404, {}],
    ["RateLimitError", 429, { code: "credit_balance_exhausted" }],
  ];
  const TWO_AXES = { ...DEFINITION, axes: [TOPIC_AXIS, MOOD_AXIS] };

  function refusing(kind: string, status: number, fields: Record<string, unknown> = {}): ReturnType<typeof mockSend> {
    return mockSend(() => {
      throw apiError(kind, status, fields);
    });
  }

  function addsUp(counts: Counts): void {
    const { claimed, succeeded, failed, stale, unrecorded, refused } = counts;
    expect(succeeded + failed + stale + unrecorded + refused).toBe(claimed);
  }

  it.each(KINDS)("stops at the first %s (HTTP %i) and counts no failure", async (kind, status, fields) => {
    const settings = settingsWith({ concurrency: 1, batch: 3 });
    const inner = await memory(RECORDS, settings);
    const store = recording(inner);
    const send = refusing(kind, status, fields);
    const summary = await pass(send, store, settings, {}, ONE_AXIS);
    expect(send.calls).toHaveLength(1);
    expect(summary).toMatchObject({
      hasWork: false,
      refusal: kind,
      totals: { claimed: 3, succeeded: 0, failed: 0, refused: 3 },
      axes: [{ claimed: 3, refused: 3 }],
    });
    expect(store.writes).toHaveLength(0);
    // The attempts stay open: no failure, and the next run judges the rows again.
    for (const { entry } of inner.entries()) expect(entry).toEqual({ open: containing({ key: ANY_STRING }) });
    inner.nextRun();
    const after = await pass(mockSend(), store, settings, {}, ONE_AXIS);
    expect(after).toMatchObject({ refusal: null, totals: { claimed: 3, succeeded: 3, refused: 0 } });
  });

  it("writes what came before the refusal, and sends nothing after it", async () => {
    const settings = settingsWith({ concurrency: 1, batch: 3 });
    const inner = await memory(RECORDS, settings);
    const store = recording(inner);
    let calls = 0;
    const send = mockSend((call) => {
      calls += 1;
      if (calls === 1) return answer(call, bprimeAnswer(call));
      throw apiError("AuthenticationError", 401);
    });
    const summary = await pass(send, store, settings, {}, ONE_AXIS);
    expect(send.calls).toHaveLength(2);
    expect(summary).toMatchObject({ refusal: "AuthenticationError", totals: { claimed: 3, succeeded: 1, refused: 2 } });
    expect(store.writes.map((write) => write.outcome.kind)).toEqual(["success"]);
  });

  describe("with requests on their way", () => {
    type Held = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

    it.each<[string, (held: Held) => void, Record<string, number>, string[]]>([
      [
        "a success",
        (held) => {
          held.resolve({ text: '{"tags":[]}', usage: usage() });
        },
        { succeeded: 1, refused: 5 },
        ["success"],
      ],
      [
        "another failure",
        (held) => {
          held.reject(apiError("RateLimitError", 429));
        },
        { failed: 1, refused: 5 },
        ["failure"],
      ],
      [
        "a 401",
        (held) => {
          held.reject(apiError("AuthenticationError", 401));
        },
        { refused: 6 },
        [],
      ],
      [
        "a 403",
        (held) => {
          held.reject(apiError("PermissionDeniedError", 403));
        },
        { refused: 6 },
        [],
      ],
    ])("waits for one that returns %s, and keeps the first refusal", async (_what, settle, counts, kinds) => {
      const settings = settingsWith({ concurrency: 2, batch: 3 });
      const inner = await memory(RECORDS, settings);
      const store = recording(inner);
      const held: Held[] = [];
      const send = mockSend(
        () =>
          new Promise((resolve, reject) => {
            held.push({ resolve, reject });
          }),
      );
      const running = pass(send, store, settings, {}, TWO_AXES);
      await vi.waitFor(() => {
        expect(held).toHaveLength(2);
      });
      held[0]?.reject(apiError("AuthenticationError", 401));
      // The refusal frees a slot while the other request is still out: no request starts in it.
      // When the rows waiting for it run is not observed; the counts below show they were refused.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(send.calls).toHaveLength(2);
      const other = held[1];
      if (other === undefined) throw new Error("the second request did not start");
      settle(other);
      const summary = await running;
      expect(send.calls).toHaveLength(2);
      expect(summary).toMatchObject({
        hasWork: false,
        refusal: "AuthenticationError",
        totals: { claimed: 6, succeeded: 0, failed: 0, ...counts },
      });
      addsUp(summary.totals);
      for (const axis of summary.axes) addsUp(axis);
      expect(store.writes.map((write) => write.outcome.kind)).toEqual(kinds);
    });
  });

  it("keeps the result and the failures under new", async () => {
    const store = await memory([RECORDS[0]]);
    let failing = false;
    const send = mockSend((call) => (failing ? answer(call, "not json") : answer(call, bprimeAnswer(call))));
    const run = async (settings: Settings, agent = send): Promise<TaggingSummary> => {
      store.nextRun();
      return pass(agent, store, settings, {}, ONE_AXIS);
    };
    await run(settingsWith());
    const kept = store.entries()[0]?.entry.result;
    failing = true;
    await run(settingsWith({ rejudge: "all" }));
    await run(settingsWith());
    expect(store.entries()[0]?.entry).toEqual({ result: kept, failures: containing({ count: 2 }) });
    const refused = await run(settingsWith(), refusing("AuthenticationError", 401));
    expect(refused.totals).toMatchObject({ claimed: 1, refused: 1, failed: 0 });
    expect(store.entries()[0]?.entry).toEqual({
      result: kept,
      failures: containing({ count: 2 }),
      open: containing({ key: ANY_STRING }),
    });
  });

  it("leaves no failure under all, which counted from 0 when it claimed the row", async () => {
    const limit = settingsWith({ maxAttempts: 2 });
    const store = await memory([RECORDS[0]], limit);
    let failing = false;
    const send = mockSend((call) => (failing ? answer(call, "not json") : answer(call, bprimeAnswer(call))));
    const run = async (settings: Settings, agent = send): Promise<TaggingSummary> => {
      store.nextRun();
      return pass(agent, store, settings, {}, ONE_AXIS);
    };
    const key = (await run(limit)).axes[0]?.key ?? "";
    const kept = store.entries()[0]?.entry.result;
    failing = true;
    await run(settingsWith({ maxAttempts: 2, rejudge: "all" }));
    await run(limit);
    expect(await store.exhausted("topic", key, 2)).toBe(1);
    const refused = await run(settingsWith({ maxAttempts: 2, rejudge: "all" }), refusing("AuthenticationError", 401));
    expect(refused.totals).toMatchObject({ claimed: 1, refused: 1 });
    expect(store.entries()[0]?.entry).toEqual({ result: kept, open: containing({ key }) });
    expect(await store.exhausted("topic", key, 2)).toBe(0);
  });

  it.each([
    ["a RateLimitError", apiError("RateLimitError", 429), "RateLimitError"],
    ["a BadRequestError", apiError("BadRequestError", 400), "BadRequestError"],
    ["an AuthenticationError with no status", apiError("AuthenticationError"), "AuthenticationError"],
    ["an AuthenticationError with another status", apiError("AuthenticationError", 403), "AuthenticationError"],
  ])("counts %s as a failure and sends the other rows", async (_what, error, kind) => {
    const settings = settingsWith({ concurrency: 1, batch: 3 });
    const inner = await memory(RECORDS, settings);
    const store = recording(inner);
    const send = mockSend(() => {
      throw error;
    });
    const summary = await pass(send, store, settings, {}, ONE_AXIS);
    expect(send.calls).toHaveLength(3);
    expect(summary).toMatchObject({ refusal: null, totals: { claimed: 3, failed: 3, refused: 0 } });
    expect(store.writes.map((write) => write.outcome)).toEqual(
      Array.from({ length: 3 }, () => containing({ kind: "failure", error: kind })),
    );
  });
});

describe("a failing store", () => {
  const ROW: ClaimedRow = {
    id: "r1",
    attempt: "1",
    text: "review: cake",
    spans: [{ start: 8, end: 12 }],
    fingerprint: "f",
  };

  it.each([
    ["more rows than the batch", [ROW, { ...ROW, id: "r2" }, { ...ROW, id: "r3" }]],
    ["the same id twice", [ROW, ROW]],
    ["a span past the text", [{ ...ROW, spans: [{ start: 8, end: 99 }] }]],
    ["a span that ends before it starts", [{ ...ROW, spans: [{ start: 9, end: 8 }] }]],
    ["a row without an attempt", [{ ...ROW, attempt: "" }]],
    ["something that is not a list", { rows: [ROW] }],
  ])("counts a claim that returns %s as an error and sends nothing", async (_what, rows) => {
    const write = vi.fn();
    const store = { claim: async () => Promise.resolve(rows), write };
    const send = mockSend();
    const summary = await runUnchecked(ONE_AXIS, settingsWith({ batch: 2 }), { agents: { openAIAgent: send }, store });
    expect(summary).toMatchObject({ hasWork: false, totals: { claimed: 0, claimErrors: 1 } });
    expect(send.calls).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ["throws", async () => Promise.reject(new Error("disk full"))],
    ["answers something unknown", async () => Promise.resolve("saved")],
    ["answers unrecorded", async () => Promise.resolve("unrecorded")],
  ])("counts a write that %s as unrecorded", async (_what, write) => {
    const inner = await memory();
    const store = { claim: (request: Parameters<Store["claim"]>[0]) => inner.claim(request), write };
    const summary = await runUnchecked(DEFINITION, settingsWith(), { agents: { openAIAgent: mockSend() }, store });
    expect(summary).toMatchObject({ totals: { claimed: 9, succeeded: 0, unrecorded: 9 } });
  });
});

describe("concurrency", () => {
  it("sends at most settings.concurrency at once, and reaches it", async () => {
    const records = ["a", "b", "c", "d", "e"].map((id) => ({ id, review: `The cake ${id}.` }));
    const send = mockSend();
    const summary = await pass(send, await memory(records), settingsWith({ concurrency: 2 }));
    expect(summary.totals.succeeded).toBe(15);
    expect(send.peak()).toBe(2);
  });
});

describe("the text stays out of logs and records", () => {
  const SECRET = "SECRET91c2privatereport";
  const METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const records = [{ id: "r1", review: `The cake and ${SECRET}.` }];

  function watchConsole(): () => string {
    const spies = METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    return () =>
      JSON.stringify(
        spies.flatMap((spy) => spy.mock.calls),
        (_key, value: unknown) =>
          value instanceof Error ? `${value.name}: ${value.message} ${String(value.stack)}` : value,
      );
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const Secret = { [SECRET]: class extends Error {} }[SECRET];
  const named = new Error(SECRET);
  named.name = SECRET;
  it.each([
    ["in its message", new TypeError(`could not send ${SECRET}`)],
    ["as its name", named],
    ["as its class's name", new Secret(SECRET)],
    // GraphAI turns a thrown value that is not an Error into Error("Unknown"): the row fails.
    ["as a thrown string", SECRET],
  ])("keeps it out when the model call throws the text %s", async (_what, error) => {
    const read = watchConsole();
    const store = recording(await memory(records));
    const send = mockSend(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- a thrown string is one of the cases
      throw error;
    });
    const summary = await pass(send, store, settingsWith(), {}, ONE_AXIS);
    expect(summary.totals.failed).toBe(1);
    expect(read()).not.toContain(SECRET);
    expect(JSON.stringify(store.writes)).not.toContain(SECRET);
    expect(store.writes[0]?.outcome).toMatchObject({ error: error instanceof TypeError ? "TypeError" : "Error" });
  });

  it("keeps it out when the store returns broken spans", async () => {
    const read = watchConsole();
    const row: ClaimedRow = {
      id: "r1",
      attempt: "1",
      text: `review: ${SECRET}`,
      spans: [{ start: 8, end: 999 }],
      fingerprint: "f",
    };
    const summary = await runUnchecked(ONE_AXIS, settingsWith(), {
      agents: { openAIAgent: mockSend() },
      store: { claim: async () => Promise.resolve([row]), write: vi.fn() },
    });
    expect(summary).toMatchObject({ totals: { claimErrors: 1 } });
    expect(read()).not.toContain(SECRET);
  });

  it("sets GraphAI's logger to one that writes nothing, whatever was set before", async () => {
    const before = vi.fn();
    GraphAILogger.setLogger(before);
    const send = mockSend(() => {
      throw new Error(SECRET);
    });
    await pass(send, await memory(records), settingsWith(), {}, ONE_AXIS);
    expect(before).not.toHaveBeenCalled();
    const read = watchConsole();
    GraphAILogger.error(SECRET);
    expect(read()).not.toContain(SECRET);
  });

  it.each([
    ["an Error", new TypeError(SECRET), "(TypeError)"],
    ["an Error named with the text", named, "(Error)"],
    ["a string", SECRET, "(Error)"],
  ])("throws a fixed message with no cause when the graph stops with %s", async (_what, thrown, kind) => {
    vi.spyOn(GraphAI.prototype, "run").mockRejectedValue(thrown);
    const read = watchConsole();
    const error = await caught(pass(mockSend(), await memory(records), settingsWith(), {}, ONE_AXIS));
    expect(error).toBeInstanceOf(TaggingError);
    expect(error instanceof TaggingError ? error.message : "").toBe(`the graph stopped ${kind}`);
    expect(error instanceof TaggingError ? `${error.message} ${String(error.stack)}` : "").not.toContain(SECRET);
    expect(error instanceof TaggingError ? error.cause : "cause").toBeUndefined();
    expect(read()).not.toContain(SECRET);
  });

  it("throws the same fixed message when building the graph throws", async () => {
    vi.spyOn(GraphAI.prototype, "injectValue").mockImplementation(() => {
      throw new Error(SECRET);
    });
    const error = await caught(pass(mockSend(), await memory(records), settingsWith(), {}, ONE_AXIS));
    expect(error instanceof TaggingError ? error.message : "").toBe("the graph stopped (Error)");
    expect(error instanceof TaggingError ? error.cause : "cause").toBeUndefined();
  });
});
