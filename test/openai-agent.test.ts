// runTagging with the real openAIAgent and the openai SDK, with fetch replaced: where the request
// goes, what it carries, how each answer is recorded, and that the text stays out of the console.
import { openAIAgent } from "@graphai/openai_agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPENAI_BASE_URL, type Settings } from "../src/index.ts";
import { TOPIC_AXIS } from "./fixtures.ts";
import { DEFINITION, memory, pass, recording, settingsWith } from "./tagging-fixtures.ts";

const ONE_AXIS = { ...DEFINITION, axes: [TOPIC_AXIS] };
const ELSEWHERE = "https://elsewhere.example/v1";
const SECRET = "SECRET5e7aprivatereport";
const METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

type Sent = { url: string; method: string; authorization: string | null; body: unknown };

function completion(content: string | null, refusal: string | null = null): Response {
  return json(200, {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 0,
    model: "a-model",
    choices: [{ index: 0, message: { role: "assistant", content, refusal }, finish_reason: "stop" }],
    usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Replaces fetch: each call is kept, and answered with respond(). */
function stubFetch(respond: () => Response): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    sent.push({ url: String(input), method: init?.method ?? "", authorization: headers.get("authorization"), body });
    return Promise.resolve(respond());
  });
  return sent;
}

function watchConsole(): () => string {
  const spies = METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
  return () =>
    JSON.stringify(
      spies.flatMap((spy) => spy.mock.calls),
      (_key, value: unknown) =>
        value instanceof Error ? `${value.name}: ${value.message} ${String(value.stack)}` : value,
    );
}

async function tagOne(review: string, settings: Settings = settingsWith()): Promise<ReturnType<typeof recording>> {
  const store = recording(await memory([{ id: "r1", review }], settings));
  await pass(openAIAgent, store, settings, { apiKey: "test-key" }, ONE_AXIS);
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("where the request goes", () => {
  it("sends to api.openai.com with the given key, whatever OPENAI_BASE_URL says", async () => {
    vi.stubEnv("OPENAI_BASE_URL", ELSEWHERE);
    const sent = stubFetch(() => completion('{"tags":[]}'));
    await tagOne("Good cake.");
    expect(OPENAI_BASE_URL).toBe("https://api.openai.com/v1");
    expect(sent.map((each) => [each.method, each.url, each.authorization])).toEqual([
      ["POST", "https://api.openai.com/v1/chat/completions", "Bearer test-key"],
    ]);
  });

  it("still sends there when the registered agent says hasGraphData, which would pass the whole config", async () => {
    vi.stubEnv("OPENAI_BASE_URL", ELSEWHERE);
    vi.stubEnv("OPENAI_API_KEY", "env-key");
    const sent = stubFetch(() => completion('{"tags":[]}'));
    const settings = settingsWith();
    const store = recording(await memory([{ id: "r1", review: "Good cake." }], settings));
    await pass({ ...openAIAgent, hasGraphData: true }, store, settings, { apiKey: "test-key" }, ONE_AXIS);
    expect(sent.map((each) => [each.url, each.authorization])).toEqual([
      ["https://api.openai.com/v1/chat/completions", "Bearer test-key"],
    ]);
  });

  it("would follow OPENAI_BASE_URL without the fixed baseURL (so the check above can fail)", async () => {
    vi.stubEnv("OPENAI_BASE_URL", ELSEWHERE);
    const sent = stubFetch(() => completion('{"tags":[]}'));
    await openAIAgent.agent({
      namedInputs: { model: "a-model", prompt: "Text:\nGood cake." },
      params: {},
      config: { apiKey: "test-key" },
      debugInfo: { verbose: false, nodeId: "send", retry: 0, state: "", subGraphs: new Map() },
      filterParams: {},
    });
    expect(sent.map((each) => each.url)).toEqual([`${ELSEWHERE}/chat/completions`]);
  });
});

describe("what the request carries", () => {
  it.each(["bprime", "a"] as const)(
    "sends model, messages and response_format only, with method %s",
    async (method) => {
      const sent = stubFetch(() => completion('{"tags":[]}'));
      await tagOne(
        "Good cake, and the waiter smiled.",
        settingsWith({ method, evidence: method === "a" ? "none" : "position" }),
      );
      expect(sent).toHaveLength(1);
      await expect(`${JSON.stringify(sent[0]?.body, null, 2)}\n`).toMatchFileSnapshot(
        `snapshots/request-${method}.json`,
      );
      expect(Object.keys(sent[0]?.body ?? {}).sort()).toEqual(["messages", "model", "response_format"]);
    },
  );

  it("carries temperature 0.7 when the model's name starts with gpt-4, which openAIAgent adds itself", async () => {
    const sent = stubFetch(() => completion('{"tags":[]}'));
    await tagOne("Good cake.", settingsWith({ model: "gpt-4.1" }));
    expect(sent[0]?.body).toMatchObject({ model: "gpt-4.1", temperature: 0.7 });
  });
});

describe("how each answer is recorded", () => {
  it("records the tags and the tokens of an answer", async () => {
    stubFetch(() => completion('{"tags":[{"name":"Food","quote":"cake"}]}'));
    const store = await tagOne("Good cake.");
    expect(store.writes[0]?.outcome).toMatchObject({
      kind: "success",
      tags: [{ name: "Food", quotes: [{ start: 13, end: 17 }] }],
      inputTokens: 120,
      outputTokens: 15,
    });
  });

  it.each([
    [
      "a 400",
      () => json(400, { error: { message: "bad request", type: "invalid_request_error" } }),
      { error: "BadRequestError" },
    ],
    ["an answer cut short", () => completion('{"tags":[{"name":"Food","quote":"ca'), { error: "SyntaxError" }],
    ["a refusal", () => completion(null, "I cannot help with that."), { violations: [{ kind: "parse", count: 1 }] }],
  ])("records %s as a failure", async (_what, respond, expected) => {
    stubFetch(respond);
    const store = await tagOne("Good cake.");
    expect(store.writes[0]?.outcome).toMatchObject({ kind: "failure", ...expected });
  });
});

describe("the text stays out of the console and the record", () => {
  const ANSWERS: [string, () => Response][] = [
    ["an answer", () => completion(`{"tags":[{"name":"Food","quote":"${SECRET}"}]}`)],
    ["a 400 that quotes the text", () => json(400, { error: { message: `bad request near ${SECRET}` } })],
    ["an answer cut short", () => completion(`{"tags":[{"name":"Food","quote":"${SECRET}`)],
    ["an answer that is not JSON", () => completion(`${SECRET} is what I found`)],
    ["a refusal", () => completion(null, `I cannot tag ${SECRET}.`)],
  ];
  const LOGS: [string, string | undefined][] = [
    ["OPENAI_LOG unset", undefined],
    ["OPENAI_LOG=warn", "warn"],
  ];

  it.each(LOGS.flatMap(([log, value]) => ANSWERS.map(([answer, respond]) => [answer, log, value, respond] as const)))(
    "on %s with %s",
    async (_answer, _log, value, respond) => {
      vi.stubEnv("OPENAI_LOG", value);
      stubFetch(respond);
      const read = watchConsole();
      const store = await tagOne(`The cake and ${SECRET}.`);
      expect(store.writes).toHaveLength(1);
      expect(read()).not.toContain(SECRET);
      expect(JSON.stringify(store.writes)).not.toContain(SECRET);
    },
  );
});
