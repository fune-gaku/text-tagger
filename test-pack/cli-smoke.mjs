// The installed text-tagger command, run with the Node that runs this file: --version, validate,
// tag on a CSV with a header only, so nothing is sent, and next, submit and next again on a CSV of
// one row, answered here; the ./cli entry, through the exports map, run in this process with --version
// and validate; and the skills shipped with the package. It is run from the folder the
// package was installed into, by scripts/test-pack.ts and in CI with the oldest Node the package
// supports. It writes only in a new folder inside that one, and removes it; the command gets a
// made-up key.
/* global console, process */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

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
  const cli = await import("@fune-gaku/text-tagger/cli");
  if (typeof cli.USAGE !== "string" || cli.USAGE === "") throw new Error("cli-smoke: ./cli has no USAGE");
  const inProcess = async (args) => {
    let out = "";
    const io = {
      stdin: Readable.from([]),
      stdout: { write: (text) => (out += text) },
      stderr: { write: () => true },
    };
    return { code: await cli.main(args, io), out };
  };
  const shown = await inProcess(["--version"]);
  if (shown.code !== 0 || shown.out.trim() !== version) throw new Error("cli-smoke: ./cli printed another version");
  const checked = await inProcess(["validate", join(work, "def.yaml")]);
  if (checked.code !== 0) throw new Error("cli-smoke: ./cli did not validate the definition");
  const args = ["tag", "def.yaml", "--input", "empty.csv", "--out", "out.csv", "--model", "a-model"];
  run([...args, "--id", "id", "--text", "review", "--yes"]);
  for (const name of ["out.csv", "out.run.json", "out.state.jsonl"]) {
    if (!existsSync(join(work, name))) throw new Error(`cli-smoke: tag did not write ${name}`);
  }
  if (existsSync(join(work, "out.lock"))) throw new Error("cli-smoke: tag left its lock");
  writeFileSync(join(work, "one.csv"), "id,review\nr1,Good cake.\n");
  const agent = ["def.yaml", "--input", "one.csv", "--out", "agent.csv", "--model", "a-model", "--id", "id"];
  agent.push("--text", "review", "--agent", "agent:smoke");
  const handed = JSON.parse(run(["next", ...agent]));
  if (handed.done !== false || handed.id !== "r1" || !handed.user.includes("Good cake.")) {
    throw new Error("cli-smoke: next handed out no judgment");
  }
  // No settings file names a method, so next hands out a judgment of the default method a.
  writeFileSync(join(work, "answer.json"), '{"reasoning":"It is about the cake.","tags":[{"name":"Food"}]}');
  const kept = JSON.parse(run(["submit", ...agent, "--attempt", handed.attempt, "--answer", "answer.json"]));
  if (kept.status !== "written" || kept.ok !== true) throw new Error("cli-smoke: submit kept no success");
  const done = JSON.parse(run(["next", ...agent]));
  if (done.done !== true || done.exhausted !== 0) throw new Error("cli-smoke: next did not say done");
  if (!existsSync(join(work, "agent.csv"))) throw new Error("cli-smoke: next did not write agent.csv");
  if (existsSync(join(work, "agent.lock"))) throw new Error("cli-smoke: next or submit left the lock");
  const root = join(dirname(bin), "..", "..");
  for (const skill of ["text-tagger-define", "text-tagger-tag"]) {
    if (!existsSync(join(root, "skills", skill, "SKILL.md"))) throw new Error(`cli-smoke: the package has no ${skill}`);
  }
  console.log(`text-tagger ${version}: validate, tag, next and submit ran; ./cli ran; the skills are there`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
