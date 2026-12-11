import { createHash } from "node:crypto";
import { defaultTestContext, type AgentFunctionInfo } from "graphai";
import { describe, expect, it } from "vitest";
import { checkAnswer } from "../src/agents/answer-check.ts";
import { countViolations } from "../src/agents/count.ts";
import { render } from "../src/agents/render.ts";
import { sha256OfParts } from "../src/agents/sha256.ts";
import { quoteTags } from "../src/agents/substring.ts";
import { answerCheckAgent, countAgent, renderAgent, sha256Agent, substringAgent } from "../src/index.ts";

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
    expect(checkAnswer('{"tags":[{"name":"Food"}]}', schema)).toEqual({
      data: { tags: [{ name: "Food" }] },
      violations: [],
    });
  });

  it("reads an answer inside a code block, with words around it", () => {
    const text = 'Here you are:\n\n```json\n{ "tags": [ { "name": "Service" } ] }\n```\nThanks.';
    expect(checkAnswer(text, schema).data).toEqual({ tags: [{ name: "Service" }] });
  });

  it("turns each defect into a counted kind, never a value", () => {
    expect(checkAnswer("SECRET not json", schema)).toEqual({ data: null, violations: [{ kind: "parse", count: 1 }] });
    expect(checkAnswer('{"tags":[{"name":"Moon"},{"name":"Sun"}]}', schema)).toEqual({
      data: null,
      violations: [{ kind: "choice", count: 2 }],
    });
    expect(checkAnswer('{"tags":[], "SECRET": 1}', schema)).toEqual({
      data: null,
      violations: [{ kind: "shape", count: 1 }],
    });
    expect(checkAnswer('{"tags":"Food"}', schema)).toEqual({ data: null, violations: [{ kind: "shape", count: 1 }] });
    expect(checkAnswer('```json\n{"tags": [\n```', schema).violations).toEqual([{ kind: "parse", count: 1 }]);
  });

  it("does not throw on a broken answer", async () => {
    await expect(call(answerCheckAgent, { text: "{", schema })).resolves.toEqual({
      data: null,
      violations: [{ kind: "parse", count: 1 }],
    });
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
