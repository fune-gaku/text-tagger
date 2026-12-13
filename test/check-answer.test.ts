// checkAnswer: one answer checked as runTagging checks the model's, with nothing sent or kept; what
// it checks in what it is given; and the text and the answer staying out of what it throws or logs.
import { GraphAILogger } from "graphai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Outcome, TaggingError, assembleText, checkAnswer, preparePrompts } from "../src/index.ts";
import { DEFINITION, RECORDS, memory, mockSend, pass, recording, settingsWith, usage } from "./tagging-fixtures.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const REVIEW = RECORDS[0]?.review ?? "";
const ROW = assembleText({ review: REVIEW }, ["review"]);
const SECRET = "Zq7-secret-words";

async function topicPrompt(settings = settingsWith()): Promise<{ answerType: unknown; quotes: boolean }> {
  const [prompt] = await preparePrompts(DEFINITION, settings);
  if (prompt === undefined) throw new Error("no prompt");
  return prompt;
}

/** What runTagging keeps for the first row on the first axis when the model gives the answer. */
async function keptFor(answer: string): Promise<Outcome | undefined> {
  const store = recording(await memory([RECORDS[0]]));
  const send = mockSend(() => ({ text: answer, usage: usage() }));
  await pass(send, store, settingsWith({ maxAttempts: 1 }), {}, { ...DEFINITION, axes: DEFINITION.axes.slice(0, 1) });
  return store.writes[0]?.outcome;
}

describe("checkAnswer", () => {
  it.each([
    ["a passing answer", '{"tags":[{"name":"Food","quote":"cake"},{"name":"Service","quote":"waiter"}]}'],
    ["a choice not on the axis", '{"tags":[{"name":"Moon","quote":"cake"}]}'],
    ["a quote not in the text", '{"tags":[{"name":"Food","quote":"pizza"}]}'],
    ["an answer that is not JSON", "Food, I think"],
    ["an answer in a code block", '```json\n{"tags":[{"name":"Food","quote":"cake"}]}\n```'],
  ])("gives what runTagging keeps for %s", async (_what, answer) => {
    const checked = await checkAnswer(await topicPrompt(), ROW, answer);
    const kept = await keptFor(answer);
    if (kept?.kind === "success") expect(checked).toEqual({ ok: true, tags: kept.tags, violations: [] });
    else expect(checked).toEqual({ ok: false, tags: [], violations: kept?.violations });
  });

  it("gives each name an empty list of quotes when the method asks for none", async () => {
    const prompt = await topicPrompt(settingsWith({ method: "a", evidence: "none" }));
    expect(prompt.quotes).toBe(false);
    expect(await checkAnswer(prompt, ROW, '{"reasoning":"About the cake.","tags":[{"name":"Food"}]}')).toEqual({
      ok: true,
      tags: [{ name: "Food", quotes: [] }],
      violations: [],
    });
  });

  it("has preparePrompts say whether the method asks for quotes", async () => {
    expect((await preparePrompts(DEFINITION, settingsWith())).map((prompt) => prompt.quotes)).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      (await preparePrompts(DEFINITION, settingsWith({ method: "a", evidence: "none" }))).every((each) => !each.quotes),
    ).toBe(true);
  });

  it.each([
    ["spans outside the text", async () => [await topicPrompt(), { text: "ab", spans: [{ start: 0, end: 3 }] }, "{}"]],
    ["spans that are not ranges", async () => [await topicPrompt(), { text: "ab", spans: [{ start: 1 }] }, "{}"]],
    ["an answer that is not a string", async () => [await topicPrompt(), ROW, 42]],
    ["an answer type without a schema", () => Promise.resolve([{ answerType: {}, quotes: true }, ROW, "{}"])],
    ["no quotes setting", async () => [{ answerType: (await topicPrompt()).answerType }, ROW, "{}"]],
  ])("refuses %s before running the graph", async (_what, make) => {
    const args: unknown[] = await make();
    // Called through Reflect, so what the types would refuse can be given.
    const called: unknown = Reflect.apply(checkAnswer, undefined, args);
    const error: unknown = await Promise.resolve(called).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TaggingError);
    expect(error instanceof TaggingError ? error.message : "").toBe("the input is not valid");
    expect(error instanceof TaggingError ? error.issues.length : 0).toBeGreaterThan(0);
  });

  it("names only the kind when the graph stops, and logs nothing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    // GraphAI's logger is one for the whole module, and other calls here have set it already: give
    // it one that keeps what it is told, so only checkAnswer can keep it quiet.
    const logged: unknown[] = [];
    GraphAILogger.setLogger((...args: unknown[]) => {
      logged.push(args);
    });
    const prompt = { answerType: { name: "a", strict: true, schema: { type: SECRET } }, quotes: true };
    const error: unknown = await checkAnswer(prompt, { text: SECRET, spans: [] }, `{"tags":"${SECRET}"}`).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(TaggingError);
    expect(error instanceof Error ? error.message : "").toMatch(/^the graph stopped \(\w+\)$/);
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    expect(logged).toEqual([]);
  });
});
