// The installed text-tagger command, run with the Node that runs this file: --version, validate,
// and tag on a CSV with a header only, so nothing is sent. It is run from the folder the package
// was installed into, by scripts/test-pack.ts and in CI with the oldest Node the package supports.
// It writes only in a new folder inside that one, and removes it; the command gets a made-up key.
/* global console, process */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const bin = realpathSync(join("node_modules", ".bin", "text-tagger"));
if (!readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n"))
  throw new Error("cli-smoke: the command has no shebang");
const work = mkdtempSync(join(process.cwd(), "cli-"));
try {
  writeFileSync(
    join(work, "def.yaml"),
    [
      "format: 1",
      "name: reviews",
      'version: "1"',
      "axes:",
      "  - id: topic",
      "    label: Topic",
      "    description: What the review is about.",
      "    choices:",
      "      - name: Food",
      "        description: What was eaten or drunk.",
      "",
    ].join("\n"),
  );
  writeFileSync(join(work, "empty.csv"), "id,review\n");
  const env = { PATH: process.env.PATH ?? "", OPENAI_API_KEY: "made-up-key" };
  const run = (args) => execFileSync(process.execPath, [bin, ...args], { cwd: work, env, encoding: "utf8" });
  const version = run(["--version"]).trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error("cli-smoke: --version printed no version");
  run(["validate", "def.yaml"]);
  const args = ["tag", "def.yaml", "--input", "empty.csv", "--out", "out.csv", "--model", "a-model"];
  run([...args, "--id", "id", "--text", "review", "--yes"]);
  for (const name of ["out.csv", "out.run.json", "out.state.jsonl"]) {
    if (!existsSync(join(work, name))) throw new Error(`cli-smoke: tag did not write ${name}`);
  }
  if (existsSync(join(work, "out.lock"))) throw new Error("cli-smoke: tag left its lock");
  console.log(`text-tagger ${version}: validate and tag ran`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
