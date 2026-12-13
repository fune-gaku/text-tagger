// The 4M sample in examples/4m, as the README runs it: its definition and settings validate, its
// reports are 20 rows, and tag runs on a copy of it with fetch replaced (the real openAIAgent and
// openai SDK send), writing tags and quotes that point into the text sent; a second run sends nothing.
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { parseCsv } from "../src/cli/csv.ts";
import { type Request, completion, readOutput, readText, runCli, stubModel } from "./cli-fixtures.ts";

const SAMPLE = join(dirname(fileURLToPath(import.meta.url)), "..", "examples", "4m");
const CHOICES = ["Man", "Machine", "Media", "Management"];
const CONTENT = "内容: ";
const NO_TAGS = "R20";

let dir: string;
const at = (name: string): string => join(dir, name);
const args = (command: string, ...more: string[]): string[] => [
  command,
  at("definition.yaml"),
  "--settings",
  at("settings.yaml"),
  ...more,
];
const tagArgs = (): string[] => args("tag", "--input", at("reports.csv"), "--out", at("result.csv"), "--yes");

/** The sample's reports: [id, 場所, 内容] for each row. */
function reports(): string[][] {
  const text = readFileSync(join(SAMPLE, "reports.csv"), "utf8");
  return parseCsv(text).map((record) => record.cells);
}

/** What the made-up model answers for a report: a choice by the row's place in the file, quoting the start of 内容. */
function planned(): Map<string, { id: string; name: string | null; quote: string }> {
  const byContent = new Map<string, { id: string; name: string | null; quote: string }>();
  reports()
    .slice(1)
    .forEach(([id = "", , content = ""], index) => {
      byContent.set(content, {
        id,
        name: id === NO_TAGS ? null : (CHOICES[index % CHOICES.length] ?? null),
        quote: content.slice(0, 8),
      });
    });
  return byContent;
}

/** The JSON prompt prints, read as strings. */
function readSent(stdout: string): { axis: string; id: string; system: string; user: string } {
  const value: unknown = JSON.parse(stdout);
  const field = (name: string): string =>
    typeof value === "object" && value !== null && name in value
      ? String(Object.fromEntries(Object.entries(value))[name])
      : "";
  return { axis: field("axis"), id: field("id"), system: field("system"), user: field("user") };
}

function contentOf(text: string): string {
  const line = text.split("\n").find((each) => each.startsWith(CONTENT)) ?? "";
  return line.slice(CONTENT.length);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "text-tagger-example-")));
  cpSync(SAMPLE, dir, { recursive: true });
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("OPENAI_LOG", "");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the 4M sample", () => {
  it("validates, with the model and columns the README names", async () => {
    const ran = await runCli(["validate", at("definition.yaml"), "--settings", at("settings.yaml")]);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain("valid");
    expect(parse(readText(at("settings.yaml")))).toEqual({
      model: "gpt-6-luna",
      input: { id: "id", text: ["場所", "内容"] },
    });
  });

  it("has 20 reports with unique ids and no empty text, in UTF-8 without a byte order mark", () => {
    expect(readFileSync(join(SAMPLE, "reports.csv"), "utf8").startsWith("\uFEFF")).toBe(false);
    const [header, ...rows] = reports();
    expect(header).toEqual(["id", "場所", "内容"]);
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((row) => row[0])).size).toBe(20);
    for (const row of rows) {
      expect(row).toHaveLength(3);
      expect(row.every((cell) => cell.trim() !== "")).toBe(true);
    }
  });

  it("is tagged by tag, with quotes that point into the text sent, and sends nothing the second time", async () => {
    const answers = planned();
    const requests = stubModel((request: Request) => {
      const plan = answers.get(contentOf(request.text));
      const tags = plan === undefined || plan.name === null ? [] : [{ name: plan.name, quote: plan.quote }];
      return completion(JSON.stringify({ tags }));
    });
    const ran = await runCli(tagArgs());
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(requests).toHaveLength(20);
    expect(new Set(requests.map((request) => request.model))).toEqual(new Set(["gpt-6-luna"]));
    const sent = new Map(requests.map((request) => [answers.get(contentOf(request.text))?.id ?? "", request.text]));

    const [header, ...rows] = readOutput(at("result.csv"));
    expect(header).toEqual([
      "id",
      "factor_4m",
      "factor_4m.quotes",
      "factor_4m.key",
      "factor_4m.current",
      "factor_4m.failure",
    ]);
    expect(rows).toHaveLength(20);
    for (const [id = "", tags, quotes = "", , current, failure] of rows) {
      const plan = [...answers.values()].find((each) => each.id === id);
      expect(current).toBe("yes");
      expect(failure).toBe("");
      if (plan === undefined || plan.name === null) {
        expect(id).toBe(NO_TAGS);
        expect(tags).toBe("");
        expect(quotes).toBe("");
        continue;
      }
      expect(tags).toBe(plan.name);
      const match = /^(\S+) \[(\d+),(\d+)\]$/.exec(quotes);
      expect(match?.[1]).toBe(plan.name);
      const text = sent.get(id) ?? "";
      expect(text.slice(Number(match?.[2]), Number(match?.[3]))).toBe(plan.quote);
    }

    expect(JSON.parse(readText(at("result.run.json")))).toMatchObject({
      definition: { name: "4M（見本）", version: "1" },
      settings: { model: "gpt-6-luna", method: "bprime", evidence: "position" },
      totals: { claimed: 20, succeeded: 20, failed: 0 },
      rows: 20,
      planned: 20,
    });

    const again = stubModel();
    const next = await runCli(tagArgs());
    expect(next.code).toBe(0);
    expect(again).toEqual([]);
  });

  it("shows, with prompt, the choices and a row's text as they would be sent", async () => {
    const [, first] = reports();
    const ran = await runCli(args("prompt", "--input", at("reports.csv"), "--row", "R01", "--axis", "factor_4m"));
    expect(ran.code).toBe(0);
    const shown = readSent(ran.stdout);
    expect(shown.axis).toBe("factor_4m");
    expect(shown.id).toBe("R01");
    for (const name of CHOICES) expect(shown.system).toContain(`- ${name}: `);
    expect(shown.user).toBe(`Text:\n場所: ${first?.[1] ?? ""}\n内容: ${first?.[2] ?? ""}`);
  });
});
