// The work reports samples in examples/work-reports (ja and en), as the READMEs run them: each one's
// definition and settings validate, its reports are 8 rows, and tag runs on a copy of it with fetch
// replaced (the real openAIAgent and openai SDK send), with method bprime and evidence text: it writes
// each axis's tags and their quotes; a second run sends nothing. The two samples match each other in
// their ids, axes, number of choices and settings. Each README's R01 example (its input, and the tags
// and quotes a real run gave) agrees with its sample. Each README's GIF shows its sample (docs/demo.gif
// the English one, docs/demo.ja.gif the Japanese one: their reports and the number of choices): after
// changing a sample, record its GIF again.
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { parseCsv } from "../src/cli/csv.ts";
import { type Definition, type Settings, parseDefinition, parseSettings } from "../src/definition.ts";
import { type Request, completion, readOutput, readText, runCli, stubModel } from "./cli-fixtures.ts";

type Sample = { lang: string; name: string; columns: [string, string]; readme: string };

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "examples", "work-reports");
const SAMPLES: Sample[] = [
  { lang: "ja", name: "作業の報告（見本）", columns: ["場所", "内容"], readme: "README.ja.md" },
  { lang: "en", name: "Work reports (sample)", columns: ["place", "report"], readme: "README.md" },
];
const IDS = ["R01", "R02", "R03", "R04", "R05", "R06", "R07", "R08"];
const AXES = ["work", "environment", "system_gap"];

const fileOf = (sample: Sample, name: string): string => join(ROOT, sample.lang, name);

/** The sample's reports: [id, place, text] for each row, after the header. */
function reports(sample: Sample): string[][] {
  return parseCsv(readText(fileOf(sample, "reports.csv")))
    .map((record) => record.cells)
    .slice(1);
}

function definitionOf(sample: Sample): Definition {
  const parsed = parseDefinition(readText(fileOf(sample, "definition.yaml")), "definition.yaml");
  if (!parsed.ok) throw new Error(`the ${sample.lang} sample's definition does not parse`);
  return parsed.value;
}

/** The trimmed cells of the first row of a Markdown table in text whose first cell passes test. */
function tableRow(text: string, test: (first: string) => boolean): string[] {
  for (const each of text.split("\n")) {
    const line = each.trim();
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (test(cells[0] ?? "")) return cells;
  }
  return [];
}

function settingsOf(sample: Sample): Settings {
  const parsed = parseSettings(readText(fileOf(sample, "settings.yaml")), "settings.yaml");
  if (!parsed.ok) throw new Error(`the ${sample.lang} sample's settings do not parse`);
  return parsed.value;
}

/**
 * What the made-up model answers for the report at row on the axis at axis: a choice by their places,
 * quoted with the start of the report's text; no tags for the last report's environment.
 */
function planned(
  definition: Definition,
  row: number,
  axis: number,
  text: string,
): { name: string; quote: string } | null {
  if (row === IDS.length - 1 && axis === 1) return null;
  const choices = definition.axes[axis]?.choices ?? [];
  return { name: choices[(row + axis) % choices.length]?.name ?? "", quote: text.slice(0, 6 + axis * 2).trim() };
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

describe.each(SAMPLES)("the $lang work reports sample", (sample) => {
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
  const textLine = `${sample.columns[1]}: `;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "text-tagger-example-")));
    cpSync(join(ROOT, sample.lang), dir, { recursive: true });
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("OPENAI_LOG", "");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("validates, with the model, method and columns the README names", async () => {
    const ran = await runCli(["validate", at("definition.yaml"), "--settings", at("settings.yaml")]);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain("valid");
    expect(parse(readText(at("settings.yaml")))).toEqual({
      model: "gpt-6-luna",
      method: "bprime",
      evidence: "text",
      input: { id: "id", text: sample.columns },
    });
    expect(definitionOf(sample).axes.map((axis) => axis.id)).toEqual(AXES);
    expect(definitionOf(sample).axes.map((axis) => axis.choices.length)).toEqual([9, 10, 5]);
  });

  it("has 8 reports with unique ids and no empty text, in UTF-8 without a byte order mark", () => {
    const text = readFileSync(fileOf(sample, "reports.csv"), "utf8");
    expect(text.startsWith("﻿")).toBe(false);
    expect(parseCsv(text)[0]?.cells).toEqual(["id", ...sample.columns]);
    const rows = reports(sample);
    expect(rows.map((row) => row[0])).toEqual(IDS);
    for (const row of rows) {
      expect(row).toHaveLength(3);
      expect(row.every((cell) => cell.trim() !== "")).toBe(true);
    }
    // The made-up model below finds a report by its text.
    expect(new Set(rows.map((row) => row[2])).size).toBe(rows.length);
  });

  it("is the sample the README's R01 example shows, with tags from its choices and quotes from its text", () => {
    const readme = readText(join(ROOT, "..", "..", sample.readme));
    const [first] = reports(sample);
    expect(tableRow(readme, (cell) => cell === "R01")).toEqual(first);
    for (const axis of definitionOf(sample).axes) {
      const [, tags = "", quotes = ""] = tableRow(readme, (cell) => cell.includes(`\`${axis.id}\``));
      const names = tags.split("<br>").map((name) => name.trim());
      for (const name of names) expect(axis.choices.map((choice) => choice.name)).toContain(name);
      // Each quote is "tag: words", the words from R01's text.
      const quoted = quotes.split("<br>").map((line) => {
        const at = line.indexOf(": ");
        expect(at, line).toBeGreaterThan(0);
        return { name: line.slice(0, at).trim(), words: line.slice(at + 2).trim() };
      });
      expect(quoted.map((quote) => quote.name)).toEqual(names);
      for (const { words } of quoted) {
        expect(words).not.toBe("");
        expect(first?.[2]).toContain(words);
      }
    }
  });

  it("is tagged by tag with method bprime, with each tag's quote, and sends nothing the second time", async () => {
    const definition = definitionOf(sample);
    const rows = reports(sample);
    const rowOf = (request: Request): number => {
      const line = request.text.split("\n").find((each) => each.startsWith(textLine)) ?? "";
      return rows.findIndex((row) => row[2] === line.slice(textLine.length));
    };
    const requests = stubModel((request: Request) => {
      const row = rowOf(request);
      const plan = planned(definition, row, AXES.indexOf(request.axis), rows[row]?.[2] ?? "");
      return completion(JSON.stringify({ tags: plan === null ? [] : [plan] }));
    }, definition.axes);
    const ran = await runCli(tagArgs());
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(requests).toHaveLength(24);
    expect(new Set(requests.map((request) => request.model))).toEqual(new Set(["gpt-6-luna"]));
    expect(new Set(requests.map((request) => `${String(rowOf(request))} ${request.axis}`)).size).toBe(24);
    expect(new Set(requests.map((request) => request.axis))).toEqual(new Set(AXES));

    const [header, ...output] = readOutput(at("result.csv"));
    expect(header).toEqual([
      "id",
      ...AXES.flatMap((axis) => [axis, `${axis}.quotes`, `${axis}.key`, `${axis}.current`, `${axis}.failure`]),
    ]);
    expect(output.map((row) => row[0])).toEqual(IDS);
    output.forEach((row, index) => {
      AXES.forEach((_axis, axis) => {
        const plan = planned(definition, index, axis, rows[index]?.[2] ?? "");
        const [tags, quotes, key, current, failure] = row.slice(1 + axis * 5, 6 + axis * 5);
        expect(tags).toBe(plan?.name ?? "");
        expect(quotes).toBe(plan === null ? "" : `${plan.name}: ${plan.quote}`);
        expect(key).toMatch(/^[0-9a-f]{64}$/);
        expect(current).toBe("yes");
        expect(failure).toBe("");
      });
    });

    expect(JSON.parse(readText(at("result.run.json")))).toMatchObject({
      definition: { name: sample.name, version: "1" },
      settings: { model: "gpt-6-luna", method: "bprime", evidence: "text" },
      totals: { claimed: 24, succeeded: 24, failed: 0 },
      rows: 8,
      planned: 24,
    });

    const again = stubModel(undefined, definition.axes);
    const next = await runCli(tagArgs());
    expect(next.code).toBe(0);
    expect(again).toEqual([]);
  });

  it("shows, with prompt, the choices and a row's text as they would be sent", async () => {
    const [first] = reports(sample);
    const ran = await runCli(args("prompt", "--input", at("reports.csv"), "--row", "R01", "--axis", "work"));
    expect(ran.code).toBe(0);
    const shown = readSent(ran.stdout);
    expect(shown.axis).toBe("work");
    expect(shown.id).toBe("R01");
    for (const choice of definitionOf(sample).axes[0]?.choices ?? [])
      expect(shown.system).toContain(`- ${choice.name}: `);
    const [place, text] = sample.columns;
    expect(shown.user).toBe(`Text:\n${place}: ${first?.[1] ?? ""}\n${text}: ${first?.[2] ?? ""}`);
  });
});

describe("the two work reports samples", () => {
  it("have the same ids, axes, number of choices and settings in Japanese and English", () => {
    const [ja, en] = SAMPLES.map((sample) => ({
      ids: reports(sample).map((row) => row[0]),
      definition: definitionOf(sample),
      settings: settingsOf(sample),
    }));
    if (ja === undefined || en === undefined) throw new Error("the samples are not two");
    expect(en.ids).toEqual(ja.ids);
    expect(en.definition.format).toBe(ja.definition.format);
    expect(en.definition.version).toBe(ja.definition.version);
    expect(en.definition.axes.map((axis) => [axis.id, axis.choices.length])).toEqual(
      ja.definition.axes.map((axis) => [axis.id, axis.choices.length]),
    );
    const { input: enInput, ...enRest } = en.settings;
    const { input: jaInput, ...jaRest } = ja.settings;
    expect(enRest).toEqual(jaRest);
    expect(enInput.id).toBe(jaInput.id);
    expect(enInput.text).toHaveLength(jaInput.text.length);
  });
});
