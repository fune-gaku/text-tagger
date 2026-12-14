// The command line through runCommand, with files in a temporary folder and the real openAIAgent
// sending to a replaced fetch: the commands and exit codes, the question, one run and the next, and
// what the output and the run record hold.
import { linkSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { preparePrompts } from "../src/index.ts";
import {
  answer,
  completion,
  csvOf,
  failure,
  readOutput,
  readText,
  runCli,
  stubModel,
  tagArgs,
  workspace,
} from "./cli-fixtures.ts";
import { DEFINITION, settingsWith } from "./tagging-fixtures.ts";

let folder: ReturnType<typeof workspace>;
let path: (name: string) => string;

beforeEach(() => {
  folder = workspace();
  path = folder.path;
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("OPENAI_LOG", "");
});

afterEach(() => {
  folder.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("validate", () => {
  it("says the definition and the settings are valid", async () => {
    const ran = await runCli(["validate", path("def.yaml"), "--settings", path("settings.yaml")]);
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain("reviews 1, 3 axes: valid");
  });

  it("lists every problem with its file and place, and sends nothing", async () => {
    const requests = stubModel();
    writeFileSync(
      path("bad.yaml"),
      stringify({
        ...DEFINITION,
        axes: [{ ...DEFINITION.axes[0], id: "ID", choices: [{ name: "＝SUM", description: "x" }] }],
      }),
    );
    const ran = await runCli(["validate", path("bad.yaml")]);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(`${path("bad.yaml")}: /axes/0/id is a reserved name`);
    expect(ran.stderr).toContain(`${path("bad.yaml")}: /axes/0/choices/0/name starts with '＝'`);
    expect(requests).toEqual([]);
  });

  it("refuses a flag it does not take", async () => {
    const ran = await runCli(["validate", path("def.yaml"), "--input", path("in.csv")]);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("validate does not take --input");
  });

  it.each(["validate", "tag"])("refuses --version with %s, and sends nothing", async (command) => {
    const requests = stubModel();
    const args = command === "tag" ? tagArgs(path, "--version") : ["validate", path("def.yaml"), "--version"];
    const ran = await runCli(args);
    expect(ran.code).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(`${command} does not take --version`);
    expect(requests).toEqual([]);
    expect(readdirSync(path(".")).filter((name) => name.startsWith("out."))).toEqual([]);
  });
});

describe("arguments", () => {
  it.each([
    [["--bogus"], "Unknown option '--bogus'"],
    [[], "Usage:"],
    [["tag"], "tag takes one definition file"],
    [["other", "x"], "unknown command: other"],
  ])("refuses %j with 2", async (args, message) => {
    const ran = await runCli(args);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(message);
  });

  it("prints the usage and the version with 0", async () => {
    const help = await runCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect((await runCli(["--version"])).stdout).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("tag: one run", () => {
  it("tags every row on every axis, and writes the output and the run record", async () => {
    const requests = stubModel();
    const ran = await runCli(tagArgs(path));
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(requests).toHaveLength(9);
    expect(new Set(requests.map((request) => request.model))).toEqual(new Set(["a-model"]));
    const rows = readOutput(path("out.csv"));
    expect(rows[0]).toEqual([
      "id",
      ...["topic", "mood", "visit"].flatMap((axis) => [
        axis,
        `${axis}.quotes`,
        `${axis}.key`,
        `${axis}.current`,
        `${axis}.failure`,
      ]),
    ]);
    const keys = new Map((await preparePrompts(DEFINITION, settingsWith())).map((prompt) => [prompt.axis, prompt.key]));
    expect(rows[1]).toEqual([
      "r1",
      "Food\nService",
      "Food [13,17]\nService [27,33]",
      keys.get("topic"),
      "yes",
      "",
      "Happy",
      "Happy [8,12]",
      keys.get("mood"),
      "yes",
      "",
      "",
      "",
      keys.get("visit"),
      "yes",
      "",
    ]);
    expect(rows).toHaveLength(4);
    const record: unknown = JSON.parse(readText(path("out.run.json")));
    expect(record).toMatchObject({
      format: 1,
      tool: { name: "text-tagger" },
      definition: { name: "reviews", version: "1" },
      settings: { model: "a-model", agent: "openAIAgent", method: "bprime", evidence: "position", batch: 20 },
      totals: { claimed: 9, succeeded: 9, failed: 0, inputTokens: 1080, outputTokens: 135 },
      rows: 3,
      planned: 9,
    });
    // No column name, no text.
    expect(JSON.stringify(record)).not.toContain('"review"');
    expect(JSON.stringify(record)).not.toContain("cake");
    expect(ran.stdout).toContain("3 rows × 3 axes: 9 judged, 9 succeeded, 0 failed");
    expect(readdirSync(folder.dir).sort()).toEqual(
      ["def.yaml", "in.csv", "out.csv", "out.run.json", "out.state.jsonl", "settings.yaml"].sort(),
    );
  });

  it("runs the default method a when the settings name no method: no quotes column, method a in the record", async () => {
    writeFileSync(path("settings.yaml"), stringify({ model: "a-model", input: { id: "id", text: ["review"] } }));
    const requests = stubModel((request) =>
      completion(
        JSON.stringify({
          reasoning: "It names what was eaten.",
          tags: request.axis === "topic" && request.text.includes("cake") ? [{ name: "Food" }] : [],
        }),
      ),
    );
    const ran = await runCli(tagArgs(path));
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(requests).toHaveLength(9);
    const rows = readOutput(path("out.csv"));
    expect(rows[0]).toEqual([
      "id",
      ...["topic", "mood", "visit"].flatMap((axis) => [axis, `${axis}.key`, `${axis}.current`, `${axis}.failure`]),
    ]);
    const keys = new Map(
      (await preparePrompts(DEFINITION, settingsWith({ method: "a", evidence: "none" }))).map((prompt) => [
        prompt.axis,
        prompt.key,
      ]),
    );
    expect(rows[1]?.slice(0, 5)).toEqual(["r1", "Food", keys.get("topic"), "yes", ""]);
    expect(JSON.parse(readText(path("out.run.json")))).toMatchObject({
      settings: { method: "a", evidence: "none" },
      totals: { claimed: 9, succeeded: 9, failed: 0 },
    });
  });

  it("exits with 1 and names the failure when an answer is not one of the choices", async () => {
    stubModel((request) =>
      request.axis === "topic" && request.text.includes("Slow")
        ? completion('{"tags":[{"name":"Weather","quote":"Slow"}]}')
        : answer(request),
    );
    const ran = await runCli(tagArgs(path));
    expect(ran.code).toBe(1);
    const row = readOutput(path("out.csv"))[2];
    expect(row?.[0]).toBe("r2");
    expect(row?.[5]).toMatch(/^(shape|choice)/);
    expect(row?.[5]).toContain("(attempts 1 of 3)");
  });

  it("records the error's class when the request fails", async () => {
    stubModel(() => failure(400));
    const ran = await runCli(tagArgs(path, "--max-attempts", "1"));
    expect(ran.code).toBe(1);
    expect(readOutput(path("out.csv"))[1]?.[5]).toBe("error BadRequestError (attempts 1 of 1)");
    expect(ran.stdout).toContain("9 at the attempt limit");
  });
});

describe("tag: the next run", () => {
  it("sends only what is left after a run that stopped part-way", async () => {
    let calls = 0;
    stubModel((request) => {
      calls += 1;
      if (calls > 4) throw new Error("the network went away");
      return answer(request);
    });
    expect((await runCli(tagArgs(path))).code).toBe(1);
    const requests = stubModel();
    const ran = await runCli(tagArgs(path));
    expect(ran.code).toBe(0);
    expect(requests.length).toBe(5);
  });

  it("sends nothing again with new, everything with all, and a row whose text changed", async () => {
    stubModel();
    await runCli(tagArgs(path));
    const none = stubModel();
    const again = await runCli(tagArgs(path));
    expect(again.code).toBe(0);
    expect(none).toEqual([]);
    const all = stubModel();
    expect((await runCli(tagArgs(path, "--rejudge", "all"))).code).toBe(0);
    expect(all).toHaveLength(9);
    writeFileSync(
      path("in.csv"),
      csvOf([
        ["id", "review"],
        ["r1", "Good cake, and the waiter smiled."],
        ["r2", "Slow, and the cake was very dry."],
        ["r3", "Came again for the cake."],
      ]),
    );
    const changed = stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
    expect(changed.map((request) => request.text)).toEqual(Array(3).fill("review: Slow, and the cake was very dry."));
  });

  it("does not send again for line breaks or a byte order mark only", async () => {
    stubModel();
    await runCli(tagArgs(path));
    writeFileSync(path("in.csv"), `\uFEFF${readText(path("in.csv")).replaceAll("\n", "\r\n")}`);
    const requests = stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
    expect(requests).toEqual([]);
  });
});

describe("tag: the question", () => {
  it("asks before sending, and sends on y", async () => {
    const requests = stubModel();
    const args = tagArgs(path).filter((arg) => arg !== "--yes");
    const ran = await runCli(args, { stdin: "y\n", tty: true });
    expect(ran.stderr).toContain(
      "send up to 9 judgments (3 rows × 3 axes) to a-model, one request each (the SDK may retry a request that fails)? [y/N]",
    );
    expect(ran.code).toBe(0);
    expect(requests).toHaveLength(9);
  });

  it.each(["n\n", "\n", "yy\n"])("sends nothing on %j and exits with 2", async (line) => {
    const requests = stubModel();
    const ran = await runCli(
      tagArgs(path).filter((arg) => arg !== "--yes"),
      { stdin: line, tty: true },
    );
    expect(ran.code).toBe(2);
    expect(requests).toEqual([]);
  });

  it("refuses to ask when standard input is not a terminal", async () => {
    const requests = stubModel();
    const ran = await runCli(tagArgs(path).filter((arg) => arg !== "--yes"));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("pass --yes");
    expect(requests).toEqual([]);
  });

  it("does not ask when there is nothing to send", async () => {
    stubModel();
    await runCli(tagArgs(path));
    const ran = await runCli(tagArgs(path).filter((arg) => arg !== "--yes"));
    expect(ran.code).toBe(0);
    expect(ran.stderr).toBe("");
  });
});

describe("tag: what stops it before anything is sent", () => {
  it.each(["debug", "DEBUG", " debug "])("OPENAI_LOG=%j", async (value) => {
    vi.stubEnv("OPENAI_LOG", value);
    const requests = stubModel();
    const ran = await runCli(tagArgs(path));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("OPENAI_LOG");
    expect(requests).toEqual([]);
  });

  it("no OPENAI_API_KEY", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    expect((await runCli(tagArgs(path))).code).toBe(2);
  });

  it("an agent other than openAIAgent", async () => {
    const ran = await runCli(tagArgs(path, "--agent", "agent:me"));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("openAIAgent only");
  });

  it("--out that does not end in .csv, or is the input", async () => {
    expect((await runCli(tagArgs(path).map((arg) => (arg === path("out.csv") ? path("out.txt") : arg)))).code).toBe(2);
    const same = await runCli(tagArgs(path).map((arg) => (arg === path("out.csv") ? path("in.csv") : arg)));
    expect(same.code).toBe(2);
    expect(same.stderr).toContain("--input and --out are the same file");
  });

  it("a state file that is a symbolic link, or has another name", async () => {
    stubModel();
    await runCli(tagArgs(path));
    symlinkSync(path("out.state.jsonl"), path("other.state.jsonl"));
    const linked = await runCli(tagArgs(path).map((arg) => (arg === path("out.csv") ? path("other.csv") : arg)));
    expect(linked.code).toBe(2);
    expect(linked.stderr).toContain("is a symbolic link");
    linkSync(path("out.state.jsonl"), path("third.state.jsonl"));
    const hard = await runCli(tagArgs(path).map((arg) => (arg === path("out.csv") ? path("third.csv") : arg)));
    expect(hard.code).toBe(2);
    expect(hard.stderr).toContain("has another name");
  });

  it("the same column as --id and --text, without naming it", async () => {
    const ran = await runCli(tagArgs(path, "--text", "id"));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("--text (number 1) is the id column (input.id)");
  });

  it("a column the header does not have, named by its setting, not by itself", async () => {
    const ran = await runCli(tagArgs(path, "--text", "Secret column"));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("the column input.text[0] names is not in the header");
    expect(ran.stderr).not.toContain("Secret column");
  });

  it("flags win over the settings file", async () => {
    const requests = stubModel();
    const ran = await runCli(tagArgs(path, "--model", "b-model", "--batch", "1"));
    expect(ran.code).toBe(0);
    expect(new Set(requests.map((request) => request.model))).toEqual(new Set(["b-model"]));
    expect(JSON.parse(readText(path("out.run.json")))).toMatchObject({ settings: { model: "b-model", batch: 1 } });
  });

  it("names the flag when a flag is wrong", async () => {
    const ran = await runCli(tagArgs(path, "--batch", "0", "--max-attempts", "many"));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("--batch must be at least 1");
    expect(ran.stderr).toContain("--max-attempts must be an integer");
  });
});
