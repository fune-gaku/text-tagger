import { createHash } from "node:crypto";
import { defaultTestContext, type AgentFunctionInfo } from "graphai";
import { describe, expect, it } from "vitest";
import { answerCheckAgent, checkAnswerSchema, firstFencedBlock, readAnswer } from "../src/agents/answer-check.ts";
import { MOST_ANSWER_BYTES } from "../src/cli/answer.ts";
import { isRecord } from "../src/agents/guards.ts";
import { countAgent, countViolations } from "../src/agents/count.ts";
import { render, renderAgent } from "../src/agents/render.ts";
import { sha256Agent, sha256OfParts } from "../src/agents/sha256.ts";
import { quoteTags, substringAgent } from "../src/agents/substring.ts";
import { RefusedError, refusalOf } from "../src/agents/error-kind.ts";
import { outcomeOf, storeWriteAgent, writeRow } from "../src/agents/store-write.ts";
import { storeClaimAgent } from "../src/agents/store-claim.ts";
import type { Outcome, WriteTarget } from "../src/index.ts";
import { apiError } from "./tagging-fixtures.ts";

function call(info: AgentFunctionInfo, namedInputs: Record<string, unknown>): Promise<unknown> {
  return info.agent({ ...defaultTestContext, params: {}, namedInputs });
}

describe("renderAgent", () => {
  it("fills each placeholder", () => {
    expect(render("${a} and ${b2}", { a: "one", b2: "two" })).toBe("one and two");
  });

  it("leaves $&, $$ and ${...} inside a value as they are", () => {
    expect(render("[${x}]", { x: "$& $$ $' ${y}", y: "no" })).toBe("[$& $$ $' ${y}]");
  });

  it("throws on a placeholder with no value, including inherited names", () => {
    expect(() => render("${missing}", {})).toThrow("no string value for ${missing}");
    expect(() => render("${constructor}", {})).toThrow("no string value for ${constructor}");
    expect(() => render("${n}", { n: 1 })).toThrow("no string value for ${n}");
    const inherited: Record<string, unknown> = {};
    Object.setPrototypeOf(inherited, { name: "from the prototype" });
    expect(() => render("${name}", inherited)).toThrow("no string value for ${name}");
  });

  it("leaves text that is not a placeholder alone", () => {
    expect(render("${ x } ${1x} $x", {})).toBe("${ x } ${1x} $x");
  });

  it("checks its inputs", async () => {
    await expect(call(renderAgent, { template: 1, values: {} })).rejects.toThrow("template must be a string");
    await expect(call(renderAgent, { template: "", values: [] })).rejects.toThrow("values must be an object");
  });
});

describe("sha256Agent", () => {
  const nodeHash = (parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

  it("hashes JSON.stringify of the parts, as written", async () => {
    const parts = ["openAIAgent", "m", { b: 1, a: [2] }, 3];
    expect(await sha256OfParts(parts)).toBe(nodeHash(parts));
  });

  it("changes with the order of the parts", async () => {
    expect(await sha256OfParts(["a", "b"])).not.toBe(await sha256OfParts(["b", "a"]));
  });

  it("throws on a missing part", async () => {
    await expect(sha256OfParts(["a", undefined])).rejects.toThrow("part 1 is missing");
    await expect(sha256OfParts([null, "b"])).rejects.toThrow("part 0 is missing");
    await expect(call(sha256Agent, { parts: "a" })).rejects.toThrow("parts must be an array");
  });
});

describe("answerCheckAgent", () => {
  const schema = {
    type: "object",
    properties: {
      tags: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { $ref: "#/$defs/choice" } },
          required: ["name"],
          additionalProperties: false,
        },
      },
    },
    required: ["tags"],
    additionalProperties: false,
    $defs: { choice: { type: "string", enum: ["Food", "Service"] } },
  };

  it("returns a valid answer as data", () => {
    expect(checkAnswerSchema('{"tags":[{"name":"Food"}]}', schema)).toEqual({
      data: { tags: [{ name: "Food" }] },
      violations: [],
    });
  });

  it("reads an answer inside a code block, with words around it", () => {
    const text = 'Here you are:\n\n```json\n{ "tags": [ { "name": "Service" } ] }\n```\nThanks.';
    expect(checkAnswerSchema(text, schema).data).toEqual({ tags: [{ name: "Service" }] });
  });

  it("turns each defect into a counted kind, never a value", () => {
    expect(checkAnswerSchema("SECRET not json", schema)).toEqual({
      data: null,
      violations: [{ kind: "parse", count: 1 }],
    });
    expect(checkAnswerSchema('{"tags":[{"name":"Moon"},{"name":"Sun"}]}', schema)).toEqual({
      data: null,
      violations: [{ kind: "choice", count: 2 }],
    });
    expect(checkAnswerSchema('{"tags":[], "SECRET": 1}', schema)).toEqual({
      data: null,
      violations: [{ kind: "shape", count: 1 }],
    });
    expect(checkAnswerSchema('{"tags":"Food"}', schema)).toEqual({
      data: null,
      violations: [{ kind: "shape", count: 1 }],
    });
    expect(checkAnswerSchema('```json\n{"tags": [\n```', schema).violations).toEqual([{ kind: "parse", count: 1 }]);
  });

  it("does not throw on a broken answer", async () => {
    await expect(call(answerCheckAgent, { text: "{", schema })).resolves.toEqual({
      data: null,
      violations: [{ kind: "parse", count: 1 }],
    });
  });

  it("counts no answer at all (a refusal) as one it cannot read", async () => {
    await expect(call(answerCheckAgent, { text: null, schema })).resolves.toEqual({
      data: null,
      violations: [{ kind: "parse", count: 1 }],
    });
  });
});

describe("firstFencedBlock", () => {
  // The expression the scan replaced, kept here only to compare with: it takes time that grows with
  // the square of the text's length, and the scan must find the same block in every text.
  const OLD_CODE_BLOCK = /```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/;
  const SHORT = ["```", "`", "a", "1", " ", "\t", "\r", "\n", "x"];
  const WIDE = [...SHORT, "A", "Z", "é", " ", "\f", "\v", " "];

  /** The texts the scan reads differently from the expression (the first five), and how many matched. */
  function compare(texts: Iterable<string>): { differences: string[]; matched: number; count: number } {
    const differences: string[] = [];
    let matched = 0;
    let count = 0;
    for (const text of texts) {
      count++;
      const expected = OLD_CODE_BLOCK.exec(text)?.[1];
      if (expected !== undefined) matched++;
      if (firstFencedBlock(text) !== expected && differences.length < 5) differences.push(JSON.stringify(text));
    }
    return { differences, matched, count };
  }

  function* everyString(tokens: string[], most: number, prefix = ""): Generator<string> {
    yield prefix;
    if (most === 0) return;
    for (const token of tokens) yield* everyString(tokens, most - 1, prefix + token);
  }

  /** Strings of 6 to 16 tokens, from a fixed seed (a 32-bit multiply keeps every draw exact). */
  function* randomStrings(tokens: string[], count: number): Generator<string> {
    let seed = 12345;
    const below = (limit: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    for (let made = 0; made < count; made++) {
      let text = "";
      const length = 6 + below(11);
      for (let at = 0; at < length; at++) text += tokens[below(tokens.length)] ?? "";
      yield text;
    }
  }

  // A block in parts: what comes before the opening ```, then the opening's letters, spaces or tabs,
  // \r and line break, the content, the closing's \r, line break, spaces or tabs and backticks, and
  // what comes after. Each part has its usual forms and edge forms; some edge forms still make a
  // block, others break it.
  const PARTS: { usual: string[]; edge: string[] }[] = [
    { usual: [""], edge: ["x", "`", "```1\n"] },
    { usual: ["", "json"], edge: ["JSON", "Zz", "é", "js1", "a "] },
    { usual: ["", " "], edge: ["\t ", " ", "\f"] },
    { usual: [""], edge: ["\r", "\r\r"] },
    { usual: ["\n"], edge: [" ", "\r"] },
    { usual: ["{}", "a\nb", ""], edge: ["```", "\n```x", "\r\n", " ```"] },
    { usual: [""], edge: ["\r"] },
    { usual: ["\n"], edge: ["", "\r", " "] },
    { usual: ["", "  "], edge: ["\t", " ", "\v"] },
    { usual: ["```"], edge: ["``", "````"] },
    { usual: ["", "\n"], edge: ["x", "\n```\n{}\n```"] },
  ];

  /** Every block with its parts in their usual forms, and every one with one part in an edge form. */
  function* blockStrings(): Generator<string> {
    for (let edgeAt = -1; edgeAt < PARTS.length; edgeAt++) {
      let texts = [""];
      PARTS.forEach((part, at) => {
        const forms = at === edgeAt ? part.edge : part.usual;
        texts = texts.flatMap((text) => forms.map((form) => text + (at === 1 ? "```" : "") + form));
      });
      yield* texts;
    }
  }

  it("finds the same block as the expression it replaced, in every string of up to 5 tokens", () => {
    const result = compare(everyString(SHORT, 5));
    expect(result.differences).toEqual([]);
    expect(result.matched).toBeGreaterThan(0);
  });

  it("finds the same block in random strings with capitals, letters outside ASCII and other spaces", () => {
    const texts = [...randomStrings(WIDE, 20000)];
    expect(new Set(texts).size).toBe(20000);
    expect(compare(texts).differences).toEqual([]);
  });

  it("finds the same block in every block with at most one part in an edge form", () => {
    const texts = [...blockStrings()];
    const result = compare(texts);
    expect(result.differences).toEqual([]);
    expect(new Set(texts).size).toBeGreaterThan(1000);
    expect(result.matched).toBeGreaterThan(400);
    expect(result.count - result.matched).toBeGreaterThan(400);
  });

  it("reads each of four shapes within 5 seconds, at 64 KiB, 256 KiB and MOST_ANSWER_BYTES", () => {
    // Smaller lengths first, so that a scan that grows with the square of the length fails at one of
    // them in seconds, rather than taking minutes at the largest.
    for (const size of [2 ** 16, 2 ** 18, MOST_ANSWER_BYTES]) {
      const fill = (unit: string, head = "", tail = ""): string =>
        head + unit.repeat(Math.floor((size - head.length - tail.length) / unit.length)) + tail;
      const shapes = [fill("```\nx"), fill("`"), fill("```" + "a".repeat(100)), fill("x\n ", "```\n", "\n```")];
      for (const text of shapes) {
        expect(text.length).toBeLessThanOrEqual(size);
        const started = performance.now();
        readAnswer(text);
        expect(performance.now() - started).toBeLessThan(5000);
      }
    }
  });
});

describe("substringAgent", () => {
  const value = (text: string, start = 0): { start: number; end: number }[] => [{ start, end: text.length }];
  const tags = (...entries: [string, string][]): { tags: { name: string; quote: string }[] } => ({
    tags: entries.map(([name, quote]) => ({ name, quote })),
  });

  it("finds a quote and points at the original text", () => {
    const text = "The cake was dry.";
    expect(quoteTags(text, value(text), tags(["Food", "cake was dry"]), true)).toEqual({
      tags: [{ name: "Food", quotes: [{ start: 4, end: 16 }] }],
      violations: [],
    });
  });

  it.each([
    ["fullwidth letters", "ＣＡＫＥ ＷＡＳ ＤＲＹ", "CAKE WAS DRY"],
    ["halfwidth kana with a voiced mark", "ｶﾞﾄｰが甘い", "ガトーが甘い"],
    ["a line break and spaces", "cake\n  was\tdry", "cake was dry"],
    ["spaces around the quote", "cake was dry", "  cake was dry\n"],
  ])("matches through %s", (_what, text, quote) => {
    expect(quoteTags(text, value(text), tags(["Food", quote]), true)).toEqual({
      tags: [{ name: "Food", quotes: [{ start: 0, end: text.length }] }],
      violations: [],
    });
  });

  it("matches only whole characters of the original, not part of what NFKC made of one", () => {
    expect(quoteTags("㌔", value("㌔"), tags(["Food", "ロ"]), true).violations).toEqual([{ kind: "quote", count: 1 }]);
    expect(quoteTags("㌔", value("㌔"), tags(["Food", "キ"]), true).violations).toEqual([{ kind: "quote", count: 1 }]);
    expect(quoteTags("㌔ロ", value("㌔ロ"), tags(["Food", "ロ"]), true).tags).toEqual([
      { name: "Food", quotes: [{ start: 1, end: 2 }] },
    ]);
    expect(quoteTags("a㌔b", value("a㌔b"), tags(["Food", "キロ"]), true).tags).toEqual([
      { name: "Food", quotes: [{ start: 1, end: 2 }] },
    ]);
  });

  it("keeps case", () => {
    const text = "cake";
    expect(quoteTags(text, value(text), tags(["Food", "CAKE"]), true).violations).toEqual([
      { kind: "quote", count: 1 },
    ]);
  });

  it("looks only inside the spans, so a column name is never a match", () => {
    const text = "body: body";
    expect(quoteTags(text, [{ start: 6, end: 10 }], tags(["Food", "body"]), true).tags).toEqual([
      { name: "Food", quotes: [{ start: 6, end: 10 }] },
    ]);
    expect(quoteTags(text, [{ start: 6, end: 10 }], tags(["Food", "body: body"]), true).violations).toEqual([
      { kind: "quote", count: 1 },
    ]);
  });

  it("takes the first span the quote is in", () => {
    const text = "a: tea\nb: tea";
    expect(
      quoteTags(
        text,
        [
          { start: 3, end: 6 },
          { start: 10, end: 13 },
        ],
        tags(["Food", "tea"]),
        true,
      ).tags,
    ).toEqual([{ name: "Food", quotes: [{ start: 3, end: 6 }] }]);
  });

  it("merges tags of one name and lists their quotes", () => {
    const text = "tea and cake";
    expect(quoteTags(text, value(text), tags(["Food", "tea"], ["Food", "cake"], ["Food", "tea"]), true).tags).toEqual([
      {
        name: "Food",
        quotes: [
          { start: 0, end: 3 },
          { start: 8, end: 12 },
        ],
      },
    ]);
  });

  it("returns no tags at all when one quote is missing or empty", () => {
    const text = "tea and cake";
    expect(quoteTags(text, value(text), tags(["Food", "tea"], ["Service", "a smile"]), true)).toEqual({
      tags: [],
      violations: [{ kind: "quote", count: 1 }],
    });
    expect(quoteTags(text, value(text), tags(["Food", "tea"], ["Food", " \n "]), true)).toEqual({
      tags: [],
      violations: [{ kind: "quote", count: 1 }],
    });
  });

  it("keeps the names with no quotes when the method does not quote", () => {
    expect(quoteTags("x", [], { reasoning: "r", tags: [{ name: "Food" }, { name: "Price" }] }, false)).toEqual({
      tags: [
        { name: "Food", quotes: [] },
        { name: "Price", quotes: [] },
      ],
      violations: [],
    });
  });

  it("does nothing for an answer that failed its check", () => {
    expect(quoteTags("x", [], null, true)).toEqual({ tags: [], violations: [] });
  });

  it("checks its inputs", async () => {
    const inputs = { text: "abc", spans: [{ start: 0, end: 3 }], data: null, quotes: true };
    await expect(call(substringAgent, inputs)).resolves.toEqual({ tags: [], violations: [] });
    await expect(call(substringAgent, { ...inputs, spans: [{ start: 0, end: 4 }] })).rejects.toThrow("spans");
    await expect(call(substringAgent, { ...inputs, spans: [{ start: 2, end: 1 }] })).rejects.toThrow("spans");
    await expect(call(substringAgent, { ...inputs, quotes: "yes" })).rejects.toThrow("quotes");
    await expect(call(substringAgent, { ...inputs, data: { tags: "x" } })).rejects.toThrow("tags list");
  });
});

describe("countAgent", () => {
  it("adds up kinds across lists", () => {
    expect(
      countViolations([
        [{ kind: "shape", count: 2 }],
        [
          { kind: "quote", count: 1 },
          { kind: "shape", count: 1 },
        ],
      ]),
    ).toEqual({
      ok: false,
      violations: [
        { kind: "shape", count: 3 },
        { kind: "quote", count: 1 },
      ],
    });
    expect(countViolations([[], []])).toEqual({ ok: true, violations: [] });
  });

  it("checks its inputs", async () => {
    await expect(call(countAgent, { lists: [[{ kind: "x", count: 0 }]] })).rejects.toThrow("lists");
  });
});

describe("storeClaimAgent", () => {
  const REQUEST = { axis: "topic", key: "k1", batch: 2, rejudge: "new", maxAttempts: 3 };
  const ROW = { id: "r1", attempt: "1", text: "review: cake", spans: [{ start: 8, end: 12 }], fingerprint: "f1" };

  function claimWith(claim: (request: unknown) => unknown): Promise<unknown> {
    return storeClaimAgent.agent({
      ...defaultTestContext,
      params: {},
      namedInputs: REQUEST,
      config: { store: { claim, write: () => "written" } },
    });
  }

  it("passes the request to the store and returns copies of the rows", async () => {
    const seen: unknown[] = [];
    const rows = [ROW];
    const claimed = await claimWith((request) => {
      seen.push(request);
      return Promise.resolve(rows);
    });
    expect(seen).toEqual([REQUEST]);
    expect(claimed).toEqual({ rows: [ROW], errors: 0 });
    rows[0] = { ...ROW, id: "changed" };
    expect(claimed).toEqual({ rows: [ROW], errors: 0 });
  });

  it.each([
    ["an exception", () => Promise.reject(new Error("down"))],
    ["the same id twice", () => Promise.resolve([ROW, { ...ROW, attempt: "2" }])],
    [
      "a row whose text throws when read",
      () =>
        Promise.resolve([
          Object.defineProperty({ ...ROW }, "text", {
            get: () => {
              throw new Error("the text");
            },
          }),
        ]),
    ],
    [
      "a store that throws before it returns",
      () => {
        throw new Error("down");
      },
    ],
    ["rows with an extra field only", () => Promise.resolve([{ id: "r1" }])],
    ["text that is not a string", () => Promise.resolve([{ ...ROW, text: 1 }])],
    ["a span that is not a whole number", () => Promise.resolve([{ ...ROW, spans: [{ start: 8.5, end: 12 }] }])],
    ["a span that starts below 0", () => Promise.resolve([{ ...ROW, spans: [{ start: -1, end: 12 }] }])],
    ["an empty fingerprint", () => Promise.resolve([{ ...ROW, fingerprint: "" }])],
  ])("counts %s as one error with no rows", async (_what, claim) => {
    await expect(claimWith(claim)).resolves.toEqual({ rows: [], errors: 1 });
  });

  it("refuses inputs that throw when read with the fixed message, not the exception's", async () => {
    const inputs = Object.defineProperty({ ...REQUEST }, "key", {
      enumerable: true,
      get: () => {
        throw new Error("the text");
      },
    });
    const claimed = storeClaimAgent.agent({
      ...defaultTestContext,
      params: {},
      namedInputs: inputs,
      config: { store: { claim: () => Promise.resolve([]), write: () => "written" } },
    });
    await expect(claimed).rejects.toThrow(/^storeClaimAgent: axis, key, batch, rejudge and maxAttempts are required$/);
  });

  it("reads the rows by index up to their length, not with the array's own iterator", async () => {
    const rows = [ROW];
    Object.defineProperty(rows, Symbol.iterator, {
      value: function* () {
        yield ROW;
        yield { ...ROW, id: "r9" };
      },
    });
    await expect(claimWith(() => Promise.resolve(rows))).resolves.toEqual({ rows: [ROW], errors: 0 });
  });

  it("checks the rows against the batch it asked for, whatever the store does to the request", async () => {
    const claimed = claimWith((request) => {
      if (isRecord(request)) request.batch = 3;
      return Promise.resolve([ROW, { ...ROW, id: "r2" }, { ...ROW, id: "r3" }]);
    });
    await expect(claimed).resolves.toEqual({ rows: [], errors: 1 });
  });

  it("counts spans with a hole as one error", async () => {
    await expect(claimWith(() => Promise.resolve([{ ...ROW, spans: Array<unknown>(1) }]))).resolves.toEqual({
      rows: [],
      errors: 1,
    });
  });

  it("counts a store whose claim throws when read as one error", async () => {
    const store = Object.defineProperty({ write: () => "written" }, "claim", {
      enumerable: true,
      get: () => {
        throw new Error("the text");
      },
    });
    const claimed = storeClaimAgent.agent({
      ...defaultTestContext,
      params: {},
      namedInputs: REQUEST,
      config: { store },
    });
    await expect(claimed).resolves.toEqual({ rows: [], errors: 1 });
  });
});

describe("storeWriteAgent", () => {
  const ROW = { key: "k1", fingerprint: "f1", versions: { a: "1" } };
  const TARGET = { axis: "topic", id: "r1", attempt: "1", ...ROW };
  const TAGS = [{ name: "Food", quotes: [{ start: 8, end: 12 }] }];
  const SUCCESS = { result: { ok: true, tags: TAGS, violations: [], inputTokens: 5, outputTokens: 2 } };

  function recorder(answer: unknown = "written"): {
    store: { claim: () => Promise<never[]>; write: (target: WriteTarget, outcome: Outcome) => unknown };
    writes: [WriteTarget, Outcome][];
  } {
    const writes: [WriteTarget, Outcome][] = [];
    return {
      writes,
      store: {
        claim: async () => Promise.resolve([]),
        write: (target, outcome) => {
          writes.push([target, outcome]);
          if (typeof answer !== "function") return Promise.resolve(answer);
          const answered: unknown = Reflect.apply(answer, undefined, []);
          return answered;
        },
      },
    };
  }

  it.each([
    ["a success", SUCCESS, { kind: "success", tags: TAGS, inputTokens: 5, outputTokens: 2 }],
    [
      "a failed check",
      { result: { ok: false, tags: null, violations: [{ kind: "choice", count: 2 }] } },
      { kind: "failure", violations: [{ kind: "choice", count: 2 }] },
    ],
    [
      "an error, kept by its class only",
      { onError: { message: "SECRET in the message", error: new RangeError("SECRET") } },
      { kind: "failure", violations: [{ kind: "error", count: 1 }], error: "RangeError" },
    ],
    [
      "a success that still lists violations",
      { result: { ...SUCCESS.result, violations: [{ kind: "shape", count: 1 }] } },
      { kind: "failure", violations: [{ kind: "error", count: 1 }] },
    ],
    [
      "a failure with no violations",
      { result: { ok: false, violations: [] } },
      { kind: "failure", violations: [{ kind: "error", count: 1 }] },
    ],
    ["tags of the wrong shape", { result: { ...SUCCESS.result, tags: [{ name: "Food" }] } }, { kind: "failure" }],
    ["nothing it knows", "SECRET", { kind: "failure", violations: [{ kind: "error", count: 1 }] }],
  ])("builds a new outcome from %s", (_what, judged, expected) => {
    const outcome = outcomeOf(judged, ROW);
    expect(outcome).toMatchObject({ key: "k1", fingerprint: "f1", versions: { a: "1" }, ...expected });
    expect(JSON.stringify(outcome)).not.toContain("SECRET");
  });

  it.each(["parse", "shape", "choice", "quote", "error"])("keeps a failure of the known kind %s", (kind) => {
    const outcome = outcomeOf({ result: { ok: false, violations: [{ kind, count: 2 }] } }, ROW);
    expect(outcome).toMatchObject({ kind: "failure", violations: [{ kind, count: 2 }] });
  });

  it.each([
    ["a kind it does not know", [{ kind: "SECRET from the text", count: 1 }]],
    ["a count of 0", [{ kind: "choice", count: 0 }]],
    ["a count that is not whole", [{ kind: "choice", count: 1.5 }]],
    ["a count that is NaN", [{ kind: "choice", count: Number.NaN }]],
    ["a negative count", [{ kind: "choice", count: -1 }]],
  ])("writes %s as an error, not as given", (_what, violations) => {
    const outcome = outcomeOf({ result: { ok: false, violations } }, ROW);
    expect(outcome).toMatchObject({ kind: "failure", violations: [{ kind: "error", count: 1 }] });
    expect(JSON.stringify(outcome)).not.toContain("SECRET");
  });

  it.each([
    ["a span that is not whole", { start: 0.5, end: 2 }],
    ["a negative span", { start: -1, end: 2 }],
    ["a span that ends before it starts", { start: 3, end: 2 }],
  ])("writes tags with %s as an error", (_what, span) => {
    const tags = [{ name: "Food", quotes: [span] }];
    const outcome = outcomeOf({ result: { ...SUCCESS.result, tags } }, ROW);
    expect(outcome).toMatchObject({ kind: "failure", violations: [{ kind: "error", count: 1 }] });
  });

  it.each([-1, 1.5, "5", null])("counts tokens of %s as 0", (tokens) => {
    const outcome = outcomeOf({ result: { ...SUCCESS.result, inputTokens: tokens, outputTokens: tokens } }, ROW);
    expect([outcome.inputTokens, outcome.outputTokens]).toEqual([0, 0]);
  });

  it("does not share the versions it was given", () => {
    const versions = { a: "1" };
    const outcome = outcomeOf(SUCCESS, { ...ROW, versions });
    versions.a = "2";
    expect(outcome.versions).toEqual({ a: "1" });
  });

  it.each([
    ["written for a success", "written", SUCCESS, { succeeded: 1 }],
    ["written for a failure", "written", { onError: { error: new Error("x") } }, { failed: 1 }],
    ["stale", "stale", SUCCESS, { stale: 1 }],
    ["unrecorded", "unrecorded", SUCCESS, { unrecorded: 1 }],
    ["something else", "saved", SUCCESS, { unrecorded: 1 }],
    ["an exception", () => Promise.reject(new Error("disk full")), SUCCESS, { unrecorded: 1 }],
    [
      "a throw before it returns",
      () => {
        throw new Error("disk full");
      },
      SUCCESS,
      { unrecorded: 1 },
    ],
  ])("counts a store that answers %s", async (_what, answer, judged, counted) => {
    const { store, writes } = recorder(answer);
    const tally = await writeRow({ store }, { ...TARGET, judged });
    const zero = { claimed: 1, succeeded: 0, failed: 0, stale: 0, unrecorded: 0, refused: 0 };
    expect(tally).toMatchObject({ ...zero, ...counted });
    expect(writes.map(([target]) => target)).toEqual([{ axis: "topic", id: "r1", attempt: "1" }]);
  });

  it.each([
    ["no attempt", { ...TARGET, attempt: undefined }],
    ["a version that is not a string", { ...TARGET, versions: { a: 1 } }],
    ["no versions", { ...TARGET, versions: null }],
    ["versions in a Map", { ...TARGET, versions: new Map([["a", "1"]]) }],
  ])("counts %s as unrecorded without calling the store", async (_what, inputs) => {
    const { store, writes } = recorder();
    const tally = await writeRow({ store }, { ...inputs, judged: SUCCESS });
    expect(tally).toMatchObject({ claimed: 1, unrecorded: 1, succeeded: 0 });
    expect(writes).toEqual([]);
  });

  it("counts a success as written, whatever the store does to the outcome it was given", async () => {
    const { store, writes } = recorder();
    const tally = await writeRow(
      {
        store: {
          ...store,
          write: (target: WriteTarget, outcome: Outcome) => {
            const answered = store.write(target, outcome);
            Object.assign(outcome, { kind: "failure" });
            return answered;
          },
        },
      },
      { ...TARGET, judged: SUCCESS },
    );
    expect(tally).toMatchObject({ succeeded: 1, failed: 0 });
    expect(writes).toHaveLength(1);
  });

  it("keeps a version named __proto__ as a version", async () => {
    const { store, writes } = recorder();
    const versions: unknown = JSON.parse('{"__proto__":"1.0","a":"2"}');
    await writeRow({ store }, { ...TARGET, versions, judged: SUCCESS });
    const kept = writes[0]?.[1].versions;
    expect(kept !== undefined && Object.hasOwn(kept, "__proto__")).toBe(true);
    expect(Object.entries(kept ?? {})).toEqual([
      ["__proto__", "1.0"],
      ["a", "2"],
    ]);
  });

  it("counts a judgement that ended with a RefusedError as refused, and writes nothing", async () => {
    const { store, writes } = recorder();
    const judged = { onError: { message: "refused", error: new RefusedError() } };
    const tally = await writeRow({ store }, { ...TARGET, judged });
    expect(tally).toEqual({
      claimed: 1,
      succeeded: 0,
      failed: 0,
      stale: 0,
      unrecorded: 0,
      refused: 1,
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(writes).toEqual([]);
  });

  it("writes an error of another class named RefusedError as a failure", async () => {
    const { store, writes } = recorder();
    const judged = { onError: { message: "refused", error: apiError("RefusedError") } };
    const tally = await writeRow({ store }, { ...TARGET, judged });
    expect(tally).toMatchObject({ failed: 1, refused: 0 });
    expect(writes[0]?.[1]).toMatchObject({ kind: "failure", violations: [{ kind: "error" }], error: "Error" });
  });

  it("counts a missing store as unrecorded", async () => {
    await expect(writeRow({}, { ...TARGET, judged: SUCCESS })).resolves.toMatchObject({ unrecorded: 1 });
  });

  it.each([
    [
      "judged that throws when read",
      () =>
        Object.defineProperty({ ...TARGET }, "judged", {
          enumerable: true,
          get: () => {
            throw new Error("SECRET in the text");
          },
        }),
    ],
    [
      "versions that throw when read",
      () => ({
        ...TARGET,
        judged: SUCCESS,
        versions: new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error("SECRET in the text");
            },
          },
        ),
      }),
    ],
    [
      "a tag whose name changes after it is read",
      () => {
        let reads = 0;
        const tag = Object.defineProperty({ quotes: [] }, "name", {
          enumerable: true,
          get: () => {
            reads += 1;
            return reads === 1 ? "Food" : 7;
          },
        });
        return { ...TARGET, judged: { result: { ...SUCCESS.result, tags: [tag] } } };
      },
    ],
  ])("does not throw for %s", async (what, build) => {
    const { store, writes } = recorder();
    const tally = await writeRow({ store }, build());
    expect(JSON.stringify(writes)).not.toContain("SECRET");
    if (what.startsWith("a tag")) {
      expect(tally).toMatchObject({ claimed: 1, succeeded: 1 });
      expect(writes.map(([, outcome]) => outcome.kind === "success" && outcome.tags)).toEqual([
        [{ name: "Food", quotes: [] }],
      ]);
    } else {
      expect(tally).toMatchObject({ claimed: 1, unrecorded: 1, succeeded: 0, inputTokens: 0 });
      expect(writes).toEqual([]);
    }
  });

  it("is registered under its name", () => {
    expect(storeWriteAgent.name).toBe("storeWriteAgent");
  });
});

describe("refusalOf", () => {
  it.each([
    ["AuthenticationError", 401],
    ["PermissionDeniedError", 403],
    ["NotFoundError", 404],
  ])("finds a %s with HTTP %i", (kind, status) => {
    expect(refusalOf(apiError(kind, status))).toBe(kind);
  });

  it.each([
    "credit_balance_exhausted",
    "project_spend_limit_exceeded",
    "organization_spend_limit_exceeded",
    "api_key_spend_limit_exceeded",
    "organization_usage_limit_exceeded",
    "insufficient_quota",
  ])("finds a RateLimitError with HTTP 429 and the code %s", (code) => {
    expect(refusalOf(apiError("RateLimitError", 429, { code }))).toBe("RateLimitError");
  });

  it("finds a quota 429 without reading its type", () => {
    const error = apiError("RateLimitError", 429, { code: "credit_balance_exhausted" });
    Object.defineProperty(error, "type", {
      get() {
        throw new Error("no type");
      },
    });
    expect(refusalOf(error)).toBe("RateLimitError");
  });

  const renamed = Object.assign(new Error("refused"), { status: 401 });
  renamed.name = "AuthenticationError";
  const throwing = apiError("AuthenticationError");
  Object.defineProperty(throwing, "status", {
    get() {
      throw new Error("no status");
    },
  });
  const noConstructor = new Proxy(apiError("AuthenticationError", 401), {
    get(target, property, receiver) {
      if (property === "constructor") throw new Error("no constructor");
      const value: unknown = Reflect.get(target, property, receiver);
      return value;
    },
  });
  it.each([
    ["the class name with no status", apiError("AuthenticationError")],
    ["the class name with another refusal's status", apiError("AuthenticationError", 403)],
    [
      "the class name with the status as a string",
      Object.defineProperty(apiError("NotFoundError"), "status", { value: "404" }),
    ],
    ["an object that is not an Error", { name: "AuthenticationError", status: 401 }],
    ["an Error whose name alone was changed", renamed],
    ["another class with status 401", apiError("RateLimitError", 401)],
    ["a 429 that is a rate limit", apiError("RateLimitError", 429, { code: "rate_limit_exceeded" })],
    ["a 429 that says slow down", apiError("RateLimitError", 429, { code: "slow_down", type: "rate_limit_error" })],
    [
      "a rate limit's code with the quota type",
      apiError("RateLimitError", 429, { code: "rate_limit_exceeded", type: "insufficient_quota" }),
    ],
    ["a 429 with the quota type and no code", apiError("RateLimitError", 429, { type: "insufficient_quota" })],
    ["a 429 with no code", apiError("RateLimitError", 429)],
    ["a 429 whose code is not a string", apiError("RateLimitError", 429, { code: 429 })],
    [
      "a 429 whose code throws when read",
      Object.defineProperty(apiError("RateLimitError", 429), "code", {
        get() {
          throw new Error("no code");
        },
      }),
    ],
    ["a quota code with status 401", apiError("RateLimitError", 401, { code: "credit_balance_exhausted" })],
    ["a quota code on another class", apiError("BadRequestError", 400, { code: "credit_balance_exhausted" })],
    ["a quota code on another class with 429", apiError("BadRequestError", 429, { code: "credit_balance_exhausted" })],
    ["a status that throws when read", throwing],
    ["a constructor that throws when read", noConstructor],
    ["a string", "AuthenticationError"],
    ["undefined", undefined],
  ])("finds nothing in %s", (_what, error) => {
    expect(refusalOf(error)).toBeNull();
  });
});
