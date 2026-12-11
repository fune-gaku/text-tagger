// The main entry's rules apply where they should: probes go through the real eslint.config.js.
// Type information is turned off for the probes (they are not files on disk); the rules checked here
// do not use it.
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

const REPO_ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));

const eslint = new ESLint({
  cwd: REPO_ROOT,
  overrideConfig: [{ ...tseslint.configs.disableTypeChecked, files: ["src/**/*.ts"] }],
});

async function rules(path: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: join(REPO_ROOT, path) });
  return (result?.messages ?? []).map((message) => message.ruleId ?? "(no rule)");
}

const PROBES: [string, string][] = [
  ['import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n', "no-restricted-imports"],
  ['import fs from "fs";\nexport const f = fs;\n', "no-restricted-imports"],
  ["export const p = process.env;\n", "no-restricted-globals"],
  ["export const g = global;\n", "no-restricted-globals"],
  ["export const p = globalThis.process;\n", "no-restricted-properties"],
  ['export const p = globalThis["process"];\n', "no-restricted-properties"],
  ["const { process: p } = globalThis;\nexport { p };\n", "no-restricted-properties"],
  ["export const b = self.Buffer;\n", "no-restricted-properties"],
  ['export const m = await import("node:fs");\n', "no-restricted-syntax"],
  ['console.log("x");\n', "no-console"],
];

describe("main entry lint", () => {
  it("passes plain code", async () => {
    expect(await rules("src/probe.ts", "export const x = 1;\n")).toEqual([]);
  });

  it.each(PROBES)("stops %j in src/ with %s", async (code, rule) => {
    expect(await rules("src/probe.ts", code)).toContain(rule);
  });

  it.each(PROBES)("stops %j in a folder under src/ with %s", async (code, rule) => {
    expect(await rules("src/agents/probe.ts", code)).toContain(rule);
  });

  it.each(PROBES)("lets %j through in src/cli/ (not %s)", async (code, rule) => {
    expect(await rules("src/cli/probe.ts", code)).not.toContain(rule);
  });
});
