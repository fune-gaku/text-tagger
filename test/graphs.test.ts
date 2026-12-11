import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GraphAILogger, type ResultData } from "graphai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { GRAPHS_DIR, readCheckVersion, readGraphs, renderGenerated } from "../scripts/embed-graphs.ts";
import { isRecord } from "../src/agents/guards.ts";
import { graphs } from "../src/index.ts";
import { PROMPT_INPUTS, TOPIC_AXIS, graphData, runCheck, runPrompt, type PromptResult } from "./fixtures.ts";

async function promptFor(method: "bprime" | "a", overrides: Record<string, ResultData> = {}): Promise<PromptResult> {
  return runPrompt({ ...PROMPT_INPUTS, method, ...overrides });
}

function snapshot(result: PromptResult): string {
  return [
    "=== system",
    result.system,
    "=== user",
    result.user,
    "=== answer type",
    JSON.stringify(result.answerType, null, 2),
    "",
  ].join("\n");
}

describe("prompt.yaml", () => {
  it.each(["bprime", "a"] as const)("builds what method %s sends", async (method) => {
    await expect(snapshot(await promptFor(method))).toMatchFileSnapshot(`snapshots/prompt-${method}.txt`);
  });

  it("lists the choices in the answer type in the definition's order", async () => {
    const { answerType } = await promptFor("bprime");
    expect(answerType.schema.$defs).toEqual({
      choice: { type: "string", enum: TOPIC_AXIS.choices.map((choice) => choice.name) },
    });
    expect(answerType.name).toBe("tags_topic");
  });

  it("keeps the answer type's name within OpenAI's 64 characters for the longest axis id", async () => {
    const { answerType } = await promptFor("bprime", { axis: { ...TOPIC_AXIS, id: "x".repeat(59) } });
    expect(answerType.name).toHaveLength(64);
  });

  it("says whether the method quotes", async () => {
    expect((await promptFor("bprime")).quotes).toBe(true);
    expect((await promptFor("a")).quotes).toBe(false);
  });

  describe("the key", () => {
    const keyOf = async (inputs: Record<string, ResultData> = {}, yaml = graphs.prompt): Promise<string> =>
      (await runPrompt({ ...PROMPT_INPUTS, ...inputs }, yaml)).key;

    function withMethodVersion(version: number): string {
      const edited = graphData(graphs.prompt);
      const params: unknown = edited.nodes.spec && "params" in edited.nodes.spec ? edited.nodes.spec.params : undefined;
      if (typeof params !== "object" || params === null || !("bprime" in params)) throw new Error("no bprime spec");
      const bprime: unknown = params.bprime;
      if (typeof bprime !== "object" || bprime === null) throw new Error("no bprime spec");
      Object.assign(bprime, { methodVersion: version });
      return stringify(edited);
    }

    it.each([
      ["one character of the system text", { axis: { ...TOPIC_AXIS, label: "Topics" } }],
      [
        "a choice's description",
        { axis: { ...TOPIC_AXIS, choices: [{ ...TOPIC_AXIS.choices[0], description: "x" }] } },
      ],
      ["the list of choices", { axis: { ...TOPIC_AXIS, choices: TOPIC_AXIS.choices.slice(1) } }],
      ["the model", { model: "another-model" }],
      ["the agent", { agent: "anthropicAgent" }],
      ["the method", { method: "a" }],
      ["checkVersion", { checkVersion: graphs.checkVersion + 1 }],
    ])("changes with %s", async (_what, inputs) => {
      expect(await keyOf(inputs)).not.toBe(await keyOf());
    });

    it("changes with methodVersion", async () => {
      expect(await keyOf({}, withMethodVersion(2))).not.toBe(await keyOf());
      expect(await keyOf({}, withMethodVersion(1))).toBe(await keyOf());
    });

    it("stays the same when the YAML is laid out differently or commented", async () => {
      const relaid = "# a comment\n" + stringify(parse(graphs.prompt), { indent: 4, lineWidth: 0 });
      expect(relaid).not.toBe(graphs.prompt);
      expect(await keyOf({}, relaid)).toBe(await keyOf());
    });

    it("stays the same when the definition's keys come in another order", async () => {
      const reordered = {
        choices: TOPIC_AXIS.choices.map(({ name, description }) => ({ description, name })),
        description: TOPIC_AXIS.description,
        label: TOPIC_AXIS.label,
        id: TOPIC_AXIS.id,
      };
      expect(await keyOf({ axis: reordered })).toBe(await keyOf());
    });
  });

  it("throws for an unknown method", async () => {
    await expect(promptFor("bprime", { method: "c" })).rejects.toThrow("c is missing");
  });

  it("throws without checkVersion", async () => {
    const withoutVersion = Object.fromEntries(
      Object.entries(PROMPT_INPUTS).filter(([name]) => name !== "checkVersion"),
    );
    await expect(runPrompt(withoutVersion)).rejects.toThrow("checkVersion");
    const nullVersion = graphs.prompt.replace("  checkVersion: {}\n", "  checkVersion:\n    value: null\n");
    expect(nullVersion).not.toBe(graphs.prompt);
    await expect(runPrompt(withoutVersion, nullVersion)).rejects.toThrow("part 6 is missing");
  });
});

describe("check.yaml", () => {
  const TEXT = "review: The ｶﾞﾄｰ was dry.\nThe waiter smiled, and it cost too much.";
  const SPANS = [{ start: 8, end: TEXT.length }];

  async function check(method: "bprime" | "a", answerText: string, text = TEXT, spans = SPANS) {
    const prompt = await promptFor(method);
    return runCheck({ answerText, answerType: prompt.answerType, quotes: prompt.quotes, text, spans });
  }

  const json = (value: unknown): string => JSON.stringify(value);
  const VALID = {
    tags: [
      { name: "Food", quote: "ガトー was dry" },
      { name: "Service", quote: "waiter smiled" },
    ],
  };

  it("passes a valid answer, with each quote's place in the text", async () => {
    expect(await check("bprime", json(VALID))).toEqual({
      ok: true,
      tags: [
        { name: "Food", quotes: [{ start: 12, end: 24 }] },
        { name: "Service", quotes: [{ start: 30, end: 43 }] },
      ],
      violations: [],
    });
  });

  it("gives the same result for strict JSON, a code block, and a file an agent wrote", async () => {
    const strict = await check("bprime", json(VALID));
    const codeBlock = await check(
      "bprime",
      "Here are the tags:\n\n```json\n" + JSON.stringify(VALID, null, 2) + "\n```\n",
    );
    const agentFile = await check("bprime", JSON.stringify(VALID, null, 2) + "\n");
    expect(codeBlock).toEqual(strict);
    expect(agentFile).toEqual(strict);
  });

  it("passes an empty answer as a success with no tags", async () => {
    expect(await check("bprime", json({ tags: [] }))).toEqual({ ok: true, tags: [], violations: [] });
  });

  it("passes a quote that differs only in width and spacing", async () => {
    const result = await check("bprime", json({ tags: [{ name: "Food", quote: "ｶﾞﾄｰ  was\ndry" }] }));
    expect(result.ok).toBe(true);
  });

  it.each([
    ["a choice outside the list", { tags: [{ name: "Ambience", quote: "smiled" }] }, "choice"],
    ["a quote not in the text", { tags: [{ name: "Food", quote: "soup" }] }, "quote"],
    ["a quote of the column name", { tags: [{ name: "Food", quote: "review" }] }, "quote"],
    ["a missing key", { tags: [{ name: "Food" }] }, "shape"],
    ["an extra key", { tags: [], note: "x" }, "shape"],
    ["a wrong type", { tags: "Food" }, "shape"],
  ])("fails %s, with no tags left", async (_what, answer, kind) => {
    const result = await check("bprime", json(answer));
    expect(result).toEqual({ ok: false, tags: [], violations: [{ kind, count: 1 }] });
  });

  it("fails the whole answer when only one of two quotes is found", async () => {
    const answer = { tags: [VALID.tags[0], { name: "Price", quote: "it was cheap" }] };
    expect(await check("bprime", json(answer))).toEqual({
      ok: false,
      tags: [],
      violations: [{ kind: "quote", count: 1 }],
    });
  });

  it("fails an answer that is wrong everywhere", async () => {
    const answer = { tags: [{ name: "Moon", quote: 1 }, { name: "Sun" }], extra: true };
    const result = await check("bprime", json(answer));
    expect(result.ok).toBe(false);
    expect(result.tags).toEqual([]);
    expect(result.violations.map((violation) => violation.kind).sort()).toEqual(["choice", "shape"]);
  });

  it("fails an answer it cannot read", async () => {
    expect(await check("bprime", "I think Food.")).toEqual({
      ok: false,
      tags: [],
      violations: [{ kind: "parse", count: 1 }],
    });
  });

  it("keeps method a's names, with no quotes", async () => {
    const answer = { reasoning: "It is about the cake and the waiter.", tags: [{ name: "Food" }, { name: "Service" }] };
    expect(await check("a", json(answer))).toEqual({
      ok: true,
      tags: [
        { name: "Food", quotes: [] },
        { name: "Service", quotes: [] },
      ],
      violations: [],
    });
  });

  it("holds method a to its own answer type", async () => {
    expect((await check("a", json(VALID))).violations).toEqual([{ kind: "shape", count: 3 }]);
    expect((await check("a", json({ reasoning: "r", tags: [{ name: "Moon" }] }))).violations).toEqual([
      { kind: "choice", count: 1 },
    ]);
  });
});

describe("logging", () => {
  const SECRET = "SECRET-91c2-private-report";
  afterEach(() => {
    // GraphAI's logger is one for the whole module: send it back to the console.
    GraphAILogger.setLogger((level, ...args: unknown[]) => {
      console.error(level, ...args);
    });
  });

  it.each([
    ["an answer it cannot read", `${SECRET} {`],
    ["an answer of the wrong shape", JSON.stringify({ tags: [{ name: SECRET, quote: SECRET }], [SECRET]: SECRET })],
  ])("checks %s without an exception or a log line", async (_what, answerText) => {
    const logger = vi.fn();
    GraphAILogger.setLogger(logger);
    const prompt = await promptFor("bprime");
    const text = `body: ${SECRET}`;
    const result = await runCheck({
      answerText,
      answerType: prompt.answerType,
      quotes: true,
      text,
      spans: [{ start: 6, end: text.length }],
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(logger).not.toHaveBeenCalled();
  });
});

describe("the shipped graphs", () => {
  const files = { prompt: graphs.prompt, check: graphs.check, tagging: graphs.tagging };

  function keys(value: unknown, found: string[] = []): string[] {
    if (Array.isArray(value)) for (const item of value) keys(item, found);
    else if (typeof value === "object" && value !== null) {
      for (const [key, inner] of Object.entries(value)) {
        found.push(key);
        keys(inner, found);
      }
    }
    return found;
  }

  /** Every node, the nested graphs' included, as [id, node]. */
  function nodes(graph: unknown, found: [string, Record<string, unknown>][] = []): [string, Record<string, unknown>][] {
    if (!isRecord(graph) || !isRecord(graph.nodes)) return found;
    for (const [id, node] of Object.entries(graph.nodes)) {
      if (!isRecord(node)) continue;
      found.push([id, node]);
      nodes(node.graph, found);
    }
    return found;
  }

  it.each(Object.entries(files))("%s.yaml has no console, verbose or retry key", (_name, yaml) => {
    const found = keys(parse(yaml));
    expect(found).not.toContain("console");
    expect(found).not.toContain("verbose");
    expect(found).not.toContain("retry");
  });

  it.each([
    ["prompt", "result"],
    ["check", "result"],
    ["tagging", "axes"],
  ] as const)("%s.yaml has exactly one result node at the top", (name, id) => {
    const results = Object.entries(graphData(files[name]).nodes).filter(
      ([, node]) => "isResult" in node && node.isResult,
    );
    expect(results.map(([each]) => each)).toEqual([id]);
  });

  it("labels only the three leaf nodes that wait on the store or the model", () => {
    const labelled = Object.values(files).flatMap((yaml) =>
      nodes(parse(yaml))
        .filter(([, node]) => "label" in node)
        .map(([id, node]) => [id, node.label, "graph" in node || "graphLoader" in node]),
    );
    expect(labelled).toEqual([
      ["claim", "claim", false],
      ["send", "llm", false],
      ["write", "write", false],
    ]);
  });

  it("are what src/graphs holds, embedded by npm run embed", () => {
    const { prompt, check, tagging } = readGraphs();
    expect(readFileSync(join(GRAPHS_DIR, "generated.ts"), "utf8")).toBe(renderGenerated(prompt, check, tagging));
    expect(graphs).toEqual({ prompt, check, tagging, checkVersion: readCheckVersion(check) });
  });

  it("refuses a check.yaml without a whole-number checkVersion", () => {
    for (const value of ["0", "1.5", '"1"']) {
      expect(() => readCheckVersion(`nodes:\n  checkVersion:\n    value: ${value}\n`)).toThrow("positive integer");
    }
  });
});
