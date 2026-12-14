// The commands for an agent that answers by itself: prompt and check (nothing kept), next and submit
// (through the state file and the lock tag uses), and the frame around next and submit: the JSON
// printed only after a cleanup that ended as it should, signals, and the text staying out.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { runCommand, nodeSystem, type Signal } from "../src/cli/main.ts";
import { type Proc, runProcess } from "../src/cli/process.ts";
import { preparePrompts } from "../src/index.ts";
import {
  type Ran,
  completion,
  csvOf,
  failWith,
  hookedFs,
  readEvents,
  readOutput,
  readText,
  runCli,
  signalSource,
  stubModel,
  tagArgs,
  workspace,
} from "./cli-fixtures.ts";
import { DEFINITION, RECORDS, bprimeAnswer, settingsWith } from "./tagging-fixtures.ts";

let folder: ReturnType<typeof workspace>;
let path: (name: string) => string;
let statePath: string;
let lockPath: string;

beforeEach(() => {
  folder = workspace();
  path = folder.path;
  statePath = path("out.state.jsonl");
  lockPath = path("out.lock");
  // None of the four commands sends: they neither need the key nor care how the SDK would log.
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("OPENAI_LOG", "debug");
});

afterEach(() => {
  folder.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const AGENT = "agent:test-agent";
const GOOD_ANSWER = '{"tags":[{"name":"Food","quote":"cake"}]}';
const WRONG_CHOICE = '{"tags":[{"name":"Moon","quote":"cake"}]}';

/** Lets tag send to the made-up model in this test. */
function allowSending(): void {
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("OPENAI_LOG", "");
}

function routeArgs(command: "next" | "submit", ...more: string[]): string[] {
  return [
    command,
    path("def.yaml"),
    "--settings",
    path("settings.yaml"),
    "--input",
    path("in.csv"),
    "--out",
    path("out.csv"),
    ...(more.includes("--agent") ? [] : ["--agent", AGENT]),
    ...more,
  ];
}

function rowArgs(command: "prompt" | "check", row: string, axis: string, ...more: string[]): string[] {
  return [
    command,
    path("def.yaml"),
    "--settings",
    path("settings.yaml"),
    "--input",
    path("in.csv"),
    "--row",
    row,
    "--axis",
    axis,
    ...more,
  ];
}

/** The one line of JSON a command printed. */
function jsonOf(ran: Ran): Record<string, unknown> {
  expect(ran.stdout.endsWith("\n")).toBe(true);
  expect(ran.stdout.split("\n")).toHaveLength(2);
  const value: unknown = JSON.parse(ran.stdout);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
  return Object.fromEntries(Object.entries(value));
}

function field(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`${key} is not a string`);
  return value;
}

/** The answer the made-up model of the other tests gives, for a judgment next handed out. */
function modelAnswer(handed: Record<string, unknown>): string {
  const text = field(handed, "user").replace(/^Text:\n/, "");
  return bprimeAnswer({ axis: field(handed, "axis"), text, system: "", prompt: "", model: "" });
}

function submitWith(attempt: string, answer: string, ...more: string[]): Promise<Ran> {
  return runCli(routeArgs("submit", "--attempt", attempt, "--answer", "-", ...more), { stdin: answer });
}

/** Runs next and submit until next says done: the judgments handed out (axis/id), and the last next. */
async function tagAll(
  reply: (handed: Record<string, unknown>) => string = modelAnswer,
  ...more: string[]
): Promise<{ handed: string[]; done: Ran }> {
  const handed: string[] = [];
  for (let turn = 0; turn < 100; turn += 1) {
    const ran = await runCli(routeArgs("next", ...more));
    const json = jsonOf(ran);
    if (json.done === true) return { handed, done: ran };
    expect(ran.code).toBe(0);
    handed.push(`${field(json, "axis")}/${field(json, "id")}`);
    await submitWith(field(json, "attempt"), reply(json), ...more);
  }
  throw new Error("next never said done");
}

async function nextJudgment(...more: string[]): Promise<Record<string, unknown>> {
  const ran = await runCli(routeArgs("next", ...more));
  expect(ran.code).toBe(0);
  return jsonOf(ran);
}

function names(): string[] {
  return readdirSync(folder.dir).sort();
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

const ALL_PAIRS = ["topic", "mood", "visit"].flatMap((axis) => RECORDS.map((record) => `${axis}/${record.id}`));

describe("prompt", () => {
  it("prints the key, the texts and the answer type that tag sends for the row on the axis", async () => {
    allowSending();
    const sent: { system: string; user: string }[] = [];
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      const messages = typeof body === "object" && body !== null && "messages" in body ? body.messages : [];
      const content = (role: string): string => {
        const found: unknown = Array.isArray(messages)
          ? messages.find(
              (message: unknown) =>
                typeof message === "object" && message !== null && "role" in message && message.role === role,
            )
          : undefined;
        return typeof found === "object" && found !== null && "content" in found ? String(found.content) : "";
      };
      sent.push({ system: content("system"), user: content("user") });
      return Promise.resolve(completion('{"tags":[]}'));
    });
    expect((await runCli(tagArgs(path))).code).toBe(0);
    const topic = DEFINITION.axes[0];
    const request = sent.find(
      (each) =>
        each.system.includes(`${topic?.label ?? ""}: ${topic?.description ?? ""}`) &&
        each.user.includes(RECORDS[0]?.review ?? ""),
    );
    const before = names();
    const ran = await runCli(rowArgs("prompt", "r1", "topic"));
    expect(ran.code).toBe(0);
    const [prompt] = await preparePrompts(DEFINITION, settingsWith());
    expect(jsonOf(ran)).toEqual({
      axis: "topic",
      id: "r1",
      key: prompt?.key,
      system: request?.system,
      user: request?.user,
      answerType: prompt?.answerType,
    });
    expect(request).toBeDefined();
    expect(names()).toEqual(before);
  });

  it("takes any agent, whose key it gives", async () => {
    const ran = await runCli(rowArgs("prompt", "r2", "mood", "--agent", AGENT));
    expect(ran.code).toBe(0);
    const prompts = await preparePrompts(DEFINITION, settingsWith({ agent: AGENT }));
    expect(jsonOf(ran).key).toBe(prompts[1]?.key);
    expect(names()).toEqual(["def.yaml", "in.csv", "settings.yaml"]);
  });

  it.each([
    ["a row", ["Zq7-not-an-id", "topic"], "no row of"],
    ["an axis", ["r1", "Zq7-not-an-axis"], "the definition has no axis"],
  ])("refuses %s that is not there with 2, without repeating what was given", async (_what, [row, axis], said) => {
    const ran = await runCli(rowArgs("prompt", row ?? "", axis ?? ""));
    expect(ran.code).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(said);
    expect(ran.stderr).not.toContain("Zq7");
  });

  it("refuses the flags it does not take", async () => {
    for (const more of [["--out", path("out.csv")], ["--batch", "2"], ["--yes"], ["--answer", "-"]]) {
      const ran = await runCli(rowArgs("prompt", "r1", "topic", ...more));
      expect(ran.code).toBe(2);
      expect(ran.stderr).toContain(`prompt does not take ${more[0] ?? ""}`);
    }
  });
});

describe("check", () => {
  it("passes an answer as tag passes the model's: the same tags and places", async () => {
    allowSending();
    stubModel();
    await runCli(tagArgs(path));
    const kept = readEvents(statePath).find(
      (event) => event.t === "write" && event.axis === "topic" && event.id === "r1",
    );
    const outcome = kept?.outcome;
    const tags = typeof outcome === "object" && outcome !== null && "tags" in outcome ? outcome.tags : undefined;
    writeFileSync(
      path("answer.json"),
      bprimeAnswer({ axis: "topic", text: RECORDS[0]?.review ?? "", system: "", prompt: "", model: "" }),
    );
    const ran = await runCli(rowArgs("check", "r1", "topic", "--answer", path("answer.json")));
    expect(ran.code).toBe(0);
    expect(jsonOf(ran)).toEqual({ axis: "topic", id: "r1", ok: true, tags, violations: [] });
    expect(tags).toEqual([
      { name: "Food", quotes: [{ start: 13, end: 17 }] },
      { name: "Service", quotes: [{ start: 27, end: 33 }] },
    ]);
  });

  it.each([
    ["a choice not on the axis", WRONG_CHOICE, "choice"],
    ["a quote not in the text", '{"tags":[{"name":"Food","quote":"pizza"}]}', "quote"],
    ["an answer that is not JSON", "Food, I think", "parse"],
  ])("ends with 1 and names the violation for %s", async (_what, given, kind) => {
    const ran = await runCli(rowArgs("check", "r1", "topic", "--answer", "-"), { stdin: given });
    expect(ran.code).toBe(1);
    expect(jsonOf(ran)).toEqual({ axis: "topic", id: "r1", ok: false, tags: [], violations: [{ kind, count: 1 }] });
  });

  it("reads an answer in a code block, as tag reads the model's", async () => {
    const ran = await runCli(rowArgs("check", "r1", "topic", "--answer", "-"), {
      stdin: `\`\`\`json\n${GOOD_ANSWER}\n\`\`\``,
    });
    expect(ran.code).toBe(0);
    expect(jsonOf(ran).tags).toEqual([{ name: "Food", quotes: [{ start: 13, end: 17 }] }]);
  });

  it("needs --answer", async () => {
    const ran = await runCli(rowArgs("check", "r1", "topic"));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("check needs --answer");
  });
});

describe("the answer is read the same way by check and submit", () => {
  /**
   * Runs the command with the answer given, after next has handed out a judgment for submit; and
   * the state file as it was just before the command.
   */
  async function withAnswer(
    command: "check" | "submit",
    given: string,
    options: Parameters<typeof runCli>[1] = {},
  ): Promise<{ ran: Ran; before: string }> {
    if (command === "check")
      return { ran: await runCli(rowArgs("check", "r1", "topic", "--answer", given), options), before: "" };
    const handed = await nextJudgment();
    const before = readText(statePath);
    const ran = await runCli(routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", given), options);
    return { ran, before };
  }

  const cases: [string, () => string, string][] = [
    ["a file that is not there", () => path("none.json"), "cannot read the answer file"],
    [
      "a symbolic link",
      () => {
        writeFileSync(path("real.json"), GOOD_ANSWER);
        symlinkSync(path("real.json"), path("link.json"));
        return path("link.json");
      },
      "is a symbolic link",
    ],
    [
      "a FIFO",
      () => {
        execFileSync("mkfifo", [path("answer.fifo")]);
        return path("answer.fifo");
      },
      "is not a file",
    ],
    [
      "a file larger than 1 MiB",
      () => {
        writeFileSync(path("big.json"), " ".repeat(1024 * 1024 + 1));
        return path("big.json");
      },
      "is larger than 1 MiB",
    ],
    [
      "a file that is not UTF-8",
      () => {
        writeFileSync(path("bad.json"), Buffer.from([0x7b, 0xff, 0x7d]));
        return path("bad.json");
      },
      "cannot be read as UTF-8",
    ],
  ];

  it.each(
    cases.flatMap(([what, make, said]) =>
      (["check", "submit"] as const).map((command) => [command, what, make, said] as const),
    ),
  )("%s refuses %s with 2, and keeps nothing", async (command, _what, make, said) => {
    const { ran, before } = await withAnswer(command, make());
    expect(ran.code).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(said);
    expect(existsSync(statePath) ? readText(statePath) : "").toBe(before);
    if (command === "submit") {
      // The attempt stays open: the next next hands out the same judgment again.
      expect(readEvents(statePath).map((event) => event.t)).toEqual(["open"]);
      expect(existsSync(lockPath)).toBe(false);
    }
  });

  it.each(
    (["check", "submit"] as const).flatMap((command) =>
      (["rename", "link"] as const).map((how) => [command, how] as const),
    ),
  )(
    "%s refuses an answer file whose name is taken by another (%s) while it is opened, as where open follows a link",
    async (command, how) => {
      const answer = path("answer.json");
      const other = path("other.json");
      writeFileSync(answer, GOOD_ANSWER);
      writeFileSync(other, GOOD_ANSWER);
      let swapped = false;
      // Opened, the file is looked at (fstat): the name is given to another file just before.
      const fs = hookedFs({
        before: (call, at) => {
          if (swapped || call !== "fstat" || at !== answer) return;
          swapped = true;
          renameSync(answer, path("moved.json"));
          if (how === "rename") renameSync(other, answer);
          else symlinkSync(other, answer);
        },
      });
      const { ran, before } = await withAnswer(command, answer, { fs });
      expect(swapped).toBe(true);
      expect(ran.code).toBe(2);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toContain(
        how === "rename"
          ? `the answer file ${answer} was changed while it was opened`
          : `the answer file ${answer} is a symbolic link`,
      );
      if (command === "submit") expect(readText(statePath)).toBe(before);
    },
  );

  it.each(["check", "submit"] as const)("%s reads - from standard input, and refuses a terminal", async (command) => {
    const { ran } = await withAnswer(command, "-", { stdin: GOOD_ANSWER });
    expect(ran.code).toBe(0);
    expect(jsonOf(ran).ok).toBe(true);
    const { ran: terminal } = await withAnswer(command, "-", { stdin: GOOD_ANSWER, tty: true });
    expect(terminal.code).toBe(2);
    expect(terminal.stderr).toContain("standard input is a terminal");
  });

  it.each(["check", "submit"] as const)("%s refuses standard input larger than 1 MiB or not UTF-8", async (command) => {
    const { ran: big } = await withAnswer(command, "-", {
      stdinStream: Readable.from([Buffer.alloc(1024 * 1024 + 1, 32)]),
    });
    expect(big.code).toBe(2);
    expect(big.stderr).toContain("the answer on standard input is larger than 1 MiB");
    const { ran: bad } = await withAnswer(command, "-", {
      stdinStream: Readable.from([Buffer.from([0x7b, 0xff, 0x7d])]),
    });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("the answer on standard input cannot be read as UTF-8");
  });
});

describe("next", () => {
  it("hands out one judgment at a time, axis by axis, then writes the output and says done", async () => {
    const { handed, done } = await tagAll();
    expect(handed).toEqual(ALL_PAIRS);
    expect(done.code).toBe(0);
    expect(jsonOf(done)).toEqual({ done: true, exhausted: 0, notCurrent: 0, out: path("out.csv") });
    const output = readOutput(path("out.csv"));
    expect(output[0]?.slice(0, 5)).toEqual(["id", "topic", "topic.quotes", "topic.key", "topic.current"]);
    expect(output.slice(1).map((row) => [row[0], row[1], row[4]])).toEqual([
      ["r1", "Food\nService", "yes"],
      ["r2", "Food", "yes"],
      ["r3", "Food", "yes"],
    ]);
    expect(names()).toEqual(["def.yaml", "in.csv", "out.csv", "out.state.jsonl", "settings.yaml"]);
  });

  it("leaves the attempt it handed out open, and hands the same judgment out again with a new one", async () => {
    const first = await nextJudgment();
    expect(readEvents(statePath)).toMatchObject([{ v: 2, t: "open", axis: "topic", id: "r1", attempt: first.attempt }]);
    const second = await nextJudgment();
    expect([second.axis, second.id]).toEqual(["topic", "r1"]);
    expect(second.attempt).not.toBe(first.attempt);
    const late = await submitWith(field(first, "attempt"), GOOD_ANSWER);
    expect(late.code).toBe(1);
    expect(jsonOf(late)).toEqual({ status: "stale" });
    expect((await submitWith(field(second, "attempt"), GOOD_ANSWER)).code).toBe(0);
  });

  it("ends done with 1 when some judgments are at the attempt limit", async () => {
    const { handed, done } = await tagAll(() => WRONG_CHOICE, "--max-attempts", "1");
    expect(handed).toEqual(ALL_PAIRS);
    expect(done.code).toBe(1);
    expect(jsonOf(done)).toMatchObject({ done: true, exhausted: 9, notCurrent: 0 });
  });

  it("keeps a row's earlier tags, not current, when its new text runs out of attempts", async () => {
    await tagAll();
    const rowOf = (output: string[][]): ((name: string) => string | undefined) => {
      const header = output[0] ?? [];
      const row = output.find((cells) => cells[0] === "r1") ?? [];
      return (name) => row[header.indexOf(name)];
    };
    const earlier = rowOf(readOutput(path("out.csv")));
    expect(earlier("topic")).not.toBe("");
    writeFileSync(
      path("in.csv"),
      csvOf([
        ["id", "review"],
        ["r1", "A new text about the cake."],
        ...RECORDS.filter((record) => record.id !== "r1").map((record) => [record.id, record.review]),
      ]),
    );
    const { handed, done } = await tagAll(() => WRONG_CHOICE, "--max-attempts", "1");
    expect(handed).toEqual(["topic/r1", "mood/r1", "visit/r1"]);
    expect(done.code).toBe(1);
    expect(jsonOf(done)).toMatchObject({ done: true, exhausted: 3, notCurrent: 3 });
    const now = rowOf(readOutput(path("out.csv")));
    for (const axis of ["topic", "mood", "visit"]) {
      expect(now(axis)).toBe(earlier(axis));
      expect(now(`${axis}.current`)).toBe("no");
      expect(now(`${axis}.failure`)).not.toBe("");
    }
  });

  it("counts the results that are not current, as the output says", async () => {
    await tagAll();
    const done = await runCli(routeArgs("next", "--model", "b-model"));
    expect(done.code).toBe(0);
    const output = readOutput(path("out.csv"));
    const header = output[0] ?? [];
    const noes = output
      .slice(1)
      .flatMap((row) => row.filter((cell, index) => header[index]?.endsWith(".current") === true && cell === "no"));
    expect(noes).toHaveLength(9);
    expect(jsonOf(done)).toMatchObject({ done: true, exhausted: 0, notCurrent: 9 });
  });

  it.each([
    ["an agent that is not agent:<name>", ["--agent", "openAIAgent"], "the agent must be agent:<name>"],
    ["rejudge all", ["--rejudge", "all"], "next does not take rejudge: all"],
    ["--batch", ["--batch", "1"], "next does not take --batch"],
    ["--concurrency", ["--concurrency", "1"], "next does not take --concurrency"],
    ["--yes", ["--yes"], "next does not take --yes"],
  ])("refuses %s with 2 before the lock", async (_what, more, said) => {
    const ran = await runCli(routeArgs("next", ...more));
    expect(ran.code).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(said);
    expect(names()).toEqual(["def.yaml", "in.csv", "settings.yaml"]);
  });

  it("stops with 2 at a lock that is held, as tag does", async () => {
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, host: hostname(), startedAt: "2026-01-01T00:00:00.000Z", token: "t" }),
    );
    const ran = await runCli(routeArgs("next"));
    expect(ran.code).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(`${lockPath} is held by process ${String(process.pid)}`);
  });

  it("stops with 2 at a damaged state file", async () => {
    writeFileSync(statePath, "{\n");
    const ran = await runCli(routeArgs("next"));
    expect(ran.code).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(`the state file ${statePath} is damaged at line 1`);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe("submit", () => {
  it("keeps a passing answer as a success, and next moves on", async () => {
    const handed = await nextJudgment();
    const ran = await submitWith(field(handed, "attempt"), GOOD_ANSWER);
    expect(ran.code).toBe(0);
    expect(jsonOf(ran)).toEqual({ status: "written", axis: "topic", id: "r1", ok: true, violations: [] });
    expect(readEvents(statePath).at(-1)).toMatchObject({
      v: 2,
      t: "write",
      attempt: handed.attempt,
      outcome: {
        kind: "success",
        tags: [{ name: "Food", quotes: [{ start: 13, end: 17 }] }],
        inputTokens: 0,
        outputTokens: 0,
      },
    });
    expect((await nextJudgment()).id).toBe("r2");
  });

  it("keeps an answer with a violation as a failure, ends with 1, and next hands the judgment out again", async () => {
    const handed = await nextJudgment();
    const ran = await submitWith(field(handed, "attempt"), WRONG_CHOICE);
    expect(ran.code).toBe(1);
    expect(jsonOf(ran)).toEqual({
      status: "written",
      axis: "topic",
      id: "r1",
      ok: false,
      violations: [{ kind: "choice", count: 1 }],
    });
    expect(readEvents(statePath).at(-1)).toMatchObject({
      t: "write",
      outcome: { kind: "failure", violations: [{ kind: "choice", count: 1 }] },
    });
    const again = await nextJudgment();
    expect([again.axis, again.id]).toEqual(["topic", "r1"]);
  });

  it("says stale for an attempt that is not open, and writes nothing", async () => {
    await nextJudgment();
    const before = readText(statePath);
    const ran = await submitWith("not-an-attempt", GOOD_ANSWER);
    expect(ran.code).toBe(1);
    expect(jsonOf(ran)).toEqual({ status: "stale" });
    expect(readText(statePath)).toBe(before);
  });

  it.each([
    [
      "the text",
      (): string[] => {
        writeFileSync(
          path("in.csv"),
          csvOf([
            ["id", "review"],
            ["r1", "Changed after next."],
            ["r2", "x"],
            ["r3", "y"],
          ]),
        );
        return [];
      },
    ],
    ["the model", (): string[] => ["--model", "b-model"]],
    ["the agent", (): string[] => ["--agent", "agent:another"]],
    [
      "the definition",
      (): string[] => {
        const axes = DEFINITION.axes.map((axis) => ({ ...axis, description: `${axis.description} Changed.` }));
        writeFileSync(path("def.yaml"), stringify({ ...DEFINITION, axes }));
        return [];
      },
    ],
    [
      "the input, which no longer has the row",
      (): string[] => {
        writeFileSync(
          path("in.csv"),
          csvOf([
            ["id", "review"],
            ...RECORDS.filter((record) => record.id !== "r1").map((record) => [record.id, record.review]),
          ]),
        );
        return [];
      },
    ],
  ])("says stale and writes nothing when %s changed after next", async (_what, change) => {
    const handed = await nextJudgment("--max-attempts", "1");
    const more = change();
    const before = readText(statePath);
    const ran = await submitWith(field(handed, "attempt"), WRONG_CHOICE, "--max-attempts", "1", ...more);
    expect(ran.code).toBe(1);
    expect(jsonOf(ran)).toEqual({ status: "stale", axis: "topic", id: "r1" });
    expect(readText(statePath)).toBe(before);
  });

  it("keeps the answer when only the order of the rows changed after next", async () => {
    const handed = await nextJudgment();
    writeFileSync(
      path("in.csv"),
      csvOf([["id", "review"], ...[...RECORDS].reverse().map((record) => [record.id, record.review])]),
    );
    const ran = await submitWith(field(handed, "attempt"), GOOD_ANSWER);
    expect(ran.code).toBe(0);
    expect(jsonOf(ran)).toMatchObject({ status: "written", axis: "topic", id: "r1", ok: true });
  });

  it("says stale for a second submit of the same attempt, and writes nothing more", async () => {
    const handed = await nextJudgment();
    expect((await submitWith(field(handed, "attempt"), GOOD_ANSWER)).code).toBe(0);
    const before = readText(statePath);
    const again = await submitWith(field(handed, "attempt"), WRONG_CHOICE);
    expect(again.code).toBe(1);
    expect(jsonOf(again)).toEqual({ status: "stale" });
    expect(readText(statePath)).toBe(before);
  });

  it("needs --attempt and --answer", async () => {
    for (const more of [
      ["--attempt", "a"],
      ["--answer", "-"],
    ]) {
      const ran = await runCli(routeArgs("submit", ...more));
      expect(ran.code).toBe(2);
      expect(ran.stderr).toContain("submit needs --attempt and --answer");
    }
  });
});

describe("settings that name no method, which run the default method a", () => {
  const A_ANSWER = '{"reasoning":"It is about the cake.","tags":[{"name":"Food"}]}';

  beforeEach(() => {
    writeFileSync(path("settings.yaml"), stringify({ model: "a-model", input: { id: "id", text: ["review"] } }));
  });

  it("prompt gives method a's key and answer type", async () => {
    const ran = await runCli(rowArgs("prompt", "r1", "topic"));
    expect(ran.code).toBe(0);
    const [prompt] = await preparePrompts(DEFINITION, settingsWith({ method: "a", evidence: "none" }));
    const json = jsonOf(ran);
    expect(json.key).toBe(prompt?.key);
    expect(json.answerType).toEqual(prompt?.answerType);
    expect(json.answerType).toMatchObject({ schema: { required: ["reasoning", "tags"] } });
  });

  it("check passes method a's answer with no quotes, and stops one with quotes", async () => {
    const ran = await runCli(rowArgs("check", "r1", "topic", "--answer", "-"), { stdin: A_ANSWER });
    expect(ran.code).toBe(0);
    expect(jsonOf(ran)).toEqual({
      axis: "topic",
      id: "r1",
      ok: true,
      tags: [{ name: "Food", quotes: [] }],
      violations: [],
    });
    const quoted = await runCli(rowArgs("check", "r1", "topic", "--answer", "-"), { stdin: GOOD_ANSWER });
    expect(quoted.code).toBe(1);
    expect(jsonOf(quoted)).toMatchObject({ ok: false, violations: [{ kind: "shape" }] });
  });

  it("next and submit keep method a's answer as a success, with no quotes", async () => {
    const handed = await nextJudgment();
    expect(handed.answerType).toMatchObject({ schema: { required: ["reasoning", "tags"] } });
    const ran = await submitWith(field(handed, "attempt"), A_ANSWER);
    expect(ran.code).toBe(0);
    expect(jsonOf(ran)).toEqual({ status: "written", axis: "topic", id: "r1", ok: true, violations: [] });
    expect(readEvents(statePath).at(-1)).toMatchObject({
      t: "write",
      attempt: handed.attempt,
      outcome: { kind: "success", tags: [{ name: "Food", quotes: [] }] },
    });
  });
});

describe("the output only after the cleanup", () => {
  it.each(["next", "submit"] as const)(
    "%s prints nothing and ends with 1 when its lock cannot be removed",
    async (command) => {
      const handed = command === "submit" ? await nextJudgment() : {};
      const fs = hookedFs({
        before: (call, at) => {
          if (call === "unlink" && at === lockPath) throw failWith("EACCES");
        },
      });
      const args =
        command === "next"
          ? routeArgs("next")
          : routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", "-");
      const ran = await runCli(args, { fs, stdin: GOOD_ANSWER });
      expect(ran.code).toBe(1);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toContain(`cannot remove the lock ${lockPath} (EACCES)`);
      expect(existsSync(lockPath)).toBe(true);
    },
  );

  it.each(["next", "submit"] as const)(
    "%s prints nothing and ends with 1 when the state file cannot be closed",
    async (command) => {
      const handed = command === "submit" ? await nextJudgment() : {};
      const fs = hookedFs({
        before: (call, at) => {
          if (call === "close" && at === statePath) throw failWith("EIO");
        },
      });
      const args =
        command === "next"
          ? routeArgs("next")
          : routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", "-");
      const ran = await runCli(args, { fs, stdin: GOOD_ANSWER });
      expect(ran.code).toBe(1);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toContain(`cannot close the state file ${statePath} (EIO)`);
    },
  );

  it("ends next with 1 and prints nothing when the output cannot be written, keeping the old output", async () => {
    await tagAll();
    const before = readText(path("out.csv"));
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "rename" && at === path("out.csv")) throw failWith("EACCES");
      },
    });
    const ran = await runCli(routeArgs("next"), { fs });
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(`cannot write ${path("out.csv")} (EACCES)`);
    expect(readText(path("out.csv"))).toBe(before);
    // Its temporary file is gone, and so is the lock.
    expect(names()).toEqual(["def.yaml", "in.csv", "out.csv", "out.state.jsonl", "settings.yaml"]);
  });

  it.each(["prompt", "check", "next", "submit"] as const)(
    "%s ends with 1 when its JSON cannot be written to standard output",
    async (command) => {
      const handed = command === "submit" ? await nextJudgment() : {};
      const args =
        command === "prompt"
          ? rowArgs("prompt", "r1", "topic")
          : command === "check"
            ? rowArgs("check", "r1", "topic", "--answer", "-")
            : command === "next"
              ? routeArgs("next")
              : routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", "-");
      const ran = await runCli(args, { stdin: GOOD_ANSWER, failingStreams: true });
      expect(ran.code).toBe(1);
      expect(ran.stderr).toContain("the result could not be written to standard output");
      expect(existsSync(lockPath)).toBe(false);
      if (command === "next") expect(readEvents(statePath).map((event) => event.t)).toEqual(["open"]);
      if (command === "submit") expect(readEvents(statePath).map((event) => event.t)).toEqual(["open", "write"]);
    },
  );

  it.each([
    [
      "check with a violation",
      (): Promise<string[]> => Promise.resolve(rowArgs("check", "r1", "topic", "--answer", "-")),
    ],
    [
      "submit for an attempt that is not open",
      async (): Promise<string[]> => {
        await nextJudgment();
        return routeArgs("submit", "--attempt", "not-an-attempt", "--answer", "-");
      },
    ],
  ])("says so when the JSON of %s, which ends with 1, cannot be written", async (_what, make) => {
    const ran = await runCli(await make(), { stdin: WRONG_CHOICE, failingStreams: true });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("the result could not be written to standard output");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("ends next with 1 and prints nothing when the folder cannot be synced after the output is put in place", async () => {
    await tagAll();
    const before = readText(path("out.csv"));
    let renamed = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "rename" && at === path("out.csv")) renamed = true;
        else if (renamed && call === "syncDir") throw failWith("EIO");
      },
    });
    // Another model: every result is no longer current, so the output changes.
    const ran = await runCli(routeArgs("next", "--model", "b-model", "--max-attempts", "1"), { fs });
    expect(renamed).toBe(true);
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(`cannot write ${path("out.csv")} (EIO)`);
    // The new output is in place, but whether it outlasts a power cut is not known: as tag, 1.
    expect(readText(path("out.csv"))).not.toBe(before);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("ends with 130 when a signal comes as the JSON is being written out, with the lock released", async () => {
    const exits: number[] = [];
    const handlers = new Map<Signal, () => void>();
    let printed = "";
    const out = (collect: boolean): Proc["stdout"] => ({
      write(text: string, done?: () => void) {
        if (collect && text !== "") {
          printed += text;
          // As a real signal comes: as an event, after what is running now.
          setImmediate(() => handlers.get("SIGINT")?.());
        }
        if (done !== undefined) setImmediate(done);
        return true;
      },
      on: () => undefined,
    });
    const proc: Proc = {
      argv: ["node", "text-tagger", ...routeArgs("next")],
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout: out(true),
      stderr: out(false),
      on(signal, handler) {
        handlers.set(signal, handler);
      },
      exit(code) {
        exits.push(code);
      },
    };
    await runProcess(proc, (args, io) => runCommand(args, io, nodeSystem));
    await settle();
    expect(exits[0]).toBe(130);
    expect(printed).toContain('"done":false');
    expect(existsSync(lockPath)).toBe(false);
    // The state file reads, and the judgment comes out again.
    const again = await nextJudgment();
    expect([again.axis, again.id]).toEqual(["topic", "r1"]);
  });
});

describe("signals around next and submit", () => {
  /** A file system that sends SIGINT before the first fsync of the state file that matches. */
  function signalAtSync(signals: ReturnType<typeof signalSource>, times = 1): ReturnType<typeof hookedFs> {
    let sent = false;
    return hookedFs({
      before: async (call, at) => {
        if (!sent && call === "sync" && at === statePath) {
          sent = true;
          for (let count = 0; count < times; count += 1) signals.send("SIGINT");
          await settle();
        }
      },
    });
  }

  it("lets next's append finish, prints nothing, and leaves the attempt open for the next run", async () => {
    const signals = signalSource();
    const ran = await runCli(routeArgs("next"), { fs: signalAtSync(signals), signals });
    expect(ran.code).toBe(130);
    expect(ran.stdout).toBe("");
    expect(readEvents(statePath)).toMatchObject([{ t: "open", axis: "topic", id: "r1" }]);
    expect(existsSync(lockPath)).toBe(false);
    const again = await nextJudgment();
    expect([again.axis, again.id]).toEqual(["topic", "r1"]);
  });

  it("lets submit's append finish, prints nothing, and keeps what it wrote", async () => {
    const handed = await nextJudgment();
    const signals = signalSource();
    const ran = await runCli(routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", "-"), {
      fs: signalAtSync(signals),
      signals,
      stdin: GOOD_ANSWER,
    });
    expect(ran.code).toBe(130);
    expect(ran.stdout).toBe("");
    expect(readEvents(statePath).map((event) => event.t)).toEqual(["open", "write"]);
    expect(existsSync(lockPath)).toBe(false);
    expect((await nextJudgment()).id).toBe("r2");
  });

  it.each(["next", "submit"] as const)(
    "%s prints nothing when a signal comes right after its append",
    async (command) => {
      const handed = command === "submit" ? await nextJudgment() : {};
      const signals = signalSource();
      let sent = false;
      // The state file is closed by the cleanup, the first step after the work's last append.
      const fs = hookedFs({
        before: (call, at) => {
          if (!sent && call === "close" && at === statePath) {
            sent = true;
            signals.send("SIGTERM");
          }
        },
      });
      const args =
        command === "next"
          ? routeArgs("next")
          : routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", "-");
      const ran = await runCli(args, { fs, signals, stdin: GOOD_ANSWER });
      expect(ran.code).toBe(143);
      expect(sent).toBe(true);
      expect(ran.stdout).toBe("");
      expect(readEvents(statePath).map((event) => event.t)).toEqual(command === "next" ? ["open"] : ["open", "write"]);
      expect(existsSync(lockPath)).toBe(false);
    },
  );

  it("removes its temporary file and keeps the old output when a signal comes as done writes it", async () => {
    await tagAll();
    const before = readText(path("out.csv"));
    const signals = signalSource();
    let sent = false;
    const fs = hookedFs({
      before: async (call, at) => {
        if (!sent && call === "write" && at.startsWith(`${path("out.csv")}.`)) {
          sent = true;
          signals.send("SIGINT");
          await settle();
        }
      },
    });
    const ran = await runCli(routeArgs("next", "--model", "b-model"), { fs, signals });
    expect(ran.code).toBe(130);
    expect(sent).toBe(true);
    expect(ran.stdout).toBe("");
    expect(readText(path("out.csv"))).toBe(before);
    expect(names()).toEqual(["def.yaml", "in.csv", "out.csv", "out.state.jsonl", "settings.yaml"]);
  });

  it("stops at once on a second signal and leaves the lock", async () => {
    const signals = signalSource();
    const ran = await runCli(routeArgs("next"), { fs: signalAtSync(signals, 2), signals });
    expect(ran.code).toBe(130);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(`stopped at once: the lock ${lockPath} is left`);
    expect(existsSync(lockPath)).toBe(true);
  });
});

describe("an append that fails", () => {
  it("ends submit with 1 and says unrecorded when the state file was put back", async () => {
    const handed = await nextJudgment();
    const before = readText(statePath);
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "write" && at === statePath) throw failWith("EIO");
      },
    });
    const ran = await runCli(routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", "-"), {
      fs,
      stdin: GOOD_ANSWER,
    });
    expect(ran.code).toBe(1);
    expect(jsonOf(ran)).toMatchObject({ status: "unrecorded", ok: true });
    expect(readText(statePath)).toBe(before);
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each(["next", "submit"] as const)(
    "%s prints nothing, ends with 1 and keeps the lock when it cannot be put back",
    async (command) => {
      const handed = command === "submit" ? await nextJudgment() : {};
      const fs = hookedFs({
        before: (call, at) => {
          if ((call === "sync" || call === "truncate") && at === statePath) throw failWith("EIO");
        },
      });
      const args =
        command === "next"
          ? routeArgs("next")
          : routeArgs("submit", "--attempt", field(handed, "attempt"), "--answer", "-");
      const ran = await runCli(args, { fs, stdin: GOOD_ANSWER });
      expect(ran.code).toBe(1);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toContain(`the lock ${lockPath} is left, as the state file may need checking`);
      expect(existsSync(lockPath)).toBe(true);
    },
  );

  it("ends next with 1 and prints nothing when the open cannot be appended", async () => {
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "write" && at === statePath) throw failWith("EIO");
      },
    });
    const ran = await runCli(routeArgs("next"), { fs });
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(`cannot write the state file ${statePath} (EIO)`);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe("a state file an earlier version wrote", () => {
  const open = (v: number): string =>
    JSON.stringify({
      v,
      t: "open",
      axis: "topic",
      id: "r1",
      attempt: `a${String(v)}`,
      rejudge: "new",
      key: "k",
      fingerprint: "f",
    });

  it.each([
    ["ending with a line break", `${open(1)}\n`, 1],
    ["without a line break at its end", open(1), 1],
    ["after a line of this version, without a line break", `${open(2)}\n${open(1)}`, 2],
  ])("is refused with 2 and left as it was: a line of version 1 %s", async (_what, text, line) => {
    writeFileSync(statePath, text);
    for (const command of ["next", "tag"] as const) {
      if (command === "tag") allowSending();
      const ran = await runCli(command === "next" ? routeArgs("next") : tagArgs(path));
      expect(ran.code).toBe(2);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toContain(
        `the state file ${statePath} was written by an earlier version of text-tagger (line ${String(line)})`,
      );
      expect(readText(statePath)).toBe(text);
      expect(names().filter((name) => name.endsWith(".cut") || name === "out.lock")).toEqual([]);
    }
  });
});

describe("the fingerprint holds where the values are", () => {
  const SPLIT_ONE = csvOf([
    ["id", "A", "B"],
    ["r1", "x\nB: cake", ""],
  ]);
  const SPLIT_TWO = csvOf([
    ["id", "A", "B"],
    ["r1", "x", "cake"],
  ]);
  const COLUMNS = ["--text", "A", "--text", "B"];

  it("makes submit stale, and counts no attempt, when only the split into columns changed after next", async () => {
    writeFileSync(path("in.csv"), SPLIT_ONE);
    const handed = await nextJudgment(...COLUMNS, "--max-attempts", "1");
    writeFileSync(path("in.csv"), SPLIT_TWO);
    const ran = await submitWith(field(handed, "attempt"), WRONG_CHOICE, ...COLUMNS, "--max-attempts", "1");
    expect(jsonOf(ran)).toMatchObject({ status: "stale" });
    const again = await nextJudgment(...COLUMNS, "--max-attempts", "1");
    expect([again.axis, again.id]).toEqual(["topic", "r1"]);
    expect(again.user).toBe(handed.user);
  });

  it("has tag judge a row again when only the split into columns changed", async () => {
    allowSending();
    writeFileSync(path("in.csv"), SPLIT_ONE);
    stubModel();
    expect((await runCli(tagArgs(path, ...COLUMNS))).code).toBe(0);
    const same = stubModel();
    await runCli(tagArgs(path, ...COLUMNS));
    expect(same).toHaveLength(0);
    writeFileSync(path("in.csv"), SPLIT_TWO);
    const again = stubModel();
    await runCli(tagArgs(path, ...COLUMNS));
    expect(again).toHaveLength(3);
  });
});

describe("the text stays out of what is not for it", () => {
  const SECRET = "Zq7-secret-words";

  beforeEach(() => {
    writeFileSync(
      path("in.csv"),
      csvOf([
        ["id", "review"],
        ["r1", `Good cake. ${SECRET}`],
        ["r2", `Slow. ${SECRET}`],
      ]),
    );
  });

  function files(): string {
    return ["out.csv", "out.state.jsonl"]
      .filter((name) => existsSync(path(name)))
      .map((name) => readText(path(name)))
      .join("\n");
  }

  it("prompt and next print it to standard output only", async () => {
    const prompt = await runCli(rowArgs("prompt", "r1", "topic"));
    expect(prompt.stdout).toContain(SECRET);
    expect(prompt.stderr).not.toContain(SECRET);
    const next = await runCli(routeArgs("next"));
    expect(next.stdout).toContain(SECRET);
    expect(next.stderr).not.toContain(SECRET);
    expect(files()).not.toContain(SECRET);
  });

  it("check, submit and next's done print it nowhere, nor do they keep it", async () => {
    const quoting = `{"tags":[{"name":"Food","quote":"${SECRET}"}]}`;
    for (const given of [quoting, `${SECRET} is not JSON`, `{"tags":[{"name":"${SECRET}","quote":"cake"}]}`]) {
      const checked = await runCli(rowArgs("check", "r1", "topic", "--answer", "-"), { stdin: given });
      expect(`${checked.stdout}${checked.stderr}`).not.toContain(SECRET);
    }
    const { done } = await tagAll(() => quoting);
    expect(`${done.stdout}${done.stderr}`).not.toContain(SECRET);
    expect(files()).not.toContain(SECRET);
    const missing = await runCli(rowArgs("check", SECRET, "topic", "--answer", "-"), { stdin: quoting });
    expect(missing.code).toBe(2);
    expect(`${missing.stdout}${missing.stderr}`).not.toContain(SECRET);
  });
});
