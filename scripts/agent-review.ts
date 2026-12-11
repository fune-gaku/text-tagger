// Immutable, material-only cross-review (docs/development.md, "Review"). Run with the repository's
// Node version. The reviewer reads only the material folder, offline and read-only; the launcher
// checks that the material, the launcher and the checkout did not change during the review.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs, stripVTControlCharacters } from "node:util";

import { z } from "zod";

export const CODEX_MODEL = "gpt-6-sol";
export const CODEX_EFFORT = "xhigh";
export const CLAUDE_MODEL = "claude-opus-5-5[1m]";
export type Agent = "claude" | "codex";
export type Mode = "plan" | "pr";
const LAUNCHER = fileURLToPath(import.meta.url);
const AUTOLOAD = new Set([
  ".git",
  ".codex",
  ".claude",
  ".agents",
  ".mcp.json",
  "agents.md",
  "agents.override.md",
  "claude.md",
  "claude.local.md",
]);
export const REVIEW_PERMISSIONS = {
  review: {
    filesystem: {
      ":root": "deny",
      ":minimal": "read",
      ":workspace_roots": {
        ".": "read",
        "**/.env": "deny",
        "**/.env.*": "deny",
        "**/.dev.vars*": "deny",
        "**/secrets/**": "deny",
      },
    },
    network: { enabled: false },
  },
};

export function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
export function tomlValue(value: unknown): string {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}=${tomlValue(item)}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  requireCondition(typeof encoded === "string" && value !== null, "unsupported TOML value");
  return encoded;
}
function readJSON(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}
function save(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}
function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success) return false;
    throw error;
  }
}
export function outside(path: string, materials: string): string {
  requireCondition(isAbsolute(path), "artifact path must be absolute");
  const target = join(realpathSync(dirname(path)), basename(path));
  requireCondition(!within(target, materials), "artifact must be outside materials");
  requireCondition(!lexists(target), `artifact already exists: ${target}`);
  return target;
}
export function checkLocation(materials: string, repo: string): void {
  requireCondition(lstatSync(materials).isDirectory(), "materials missing");
  requireCondition(!within(materials, repo), "materials must be outside source checkout");
  for (let parent = materials; ; parent = dirname(parent)) {
    for (const name of [".git", ".codex", "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md"]) {
      requireCondition(!lexists(join(parent, name)), "materials inherit a project directory");
    }
    requireCondition(parent === homedir() || !lexists(join(parent, ".claude")), "materials inherit Claude settings");
    if (dirname(parent) === parent) break;
  }
}
export function checkMaterialPath(rel: string): void {
  const parts = rel.toLowerCase().split("/");
  requireCondition(!parts.includes(".git"), "Git directory in materials");
  // Kept as an object key, `__proto__` would set the prototype instead of being recorded.
  requireCondition(!parts.includes("__proto__"), `forbidden material path: ${rel}`);
  requireCondition(
    !parts.some((p) => p === "secrets" || p.startsWith(".env") || p.startsWith(".dev.vars")),
    `forbidden material path: ${rel}`,
  );
  requireCondition(!AUTOLOAD.has(parts[0] ?? ""), `put source instructions/settings under source/: ${rel}`);
}
export function snapshot(materials: string): Record<string, string> {
  const files: Record<string, string> = {};
  function visit(directory: string): void {
    for (const name of readdirSync(directory).sort((a, b) => a.localeCompare(b, "en"))) {
      const path = join(directory, name);
      const rel = relative(materials, path).split(sep).join("/");
      checkMaterialPath(rel);
      const stat = lstatSync(path);
      requireCondition(!stat.isSymbolicLink(), `symlink in materials: ${rel}`);
      if (stat.isDirectory()) {
        visit(path);
        continue;
      }
      requireCondition(stat.isFile(), `non-regular material: ${rel}`);
      requireCondition(stat.nlink === 1, `hardlink in materials: ${rel}`);
      files[rel] = hash(readFileSync(path));
    }
  }
  visit(materials);
  requireCondition(Object.keys(files).length > 0, "empty materials");
  return files;
}
// Only fixed, non-secret Git paths are read. Do not replace with a whole-tree diff.
export function committedInputs(repo: string, sha: string, agent: Agent, launcher = LAUNCHER): void {
  const paths: [string, string][] = [["scripts/agent-review.ts", launcher]];
  if (agent === "claude") paths.push([".claude/settings.json", join(repo, ".claude/settings.json")]);
  for (const [name, path] of paths) {
    const committed = execFileSync("git", ["show", `${sha}:${name}`], {
      cwd: repo,
    });
    requireCondition(readFileSync(path).equals(committed), `uncommitted review input: ${name}`);
  }
}
export function launch(agent: Agent, materials: string, raw: string): string[] {
  if (agent === "claude")
    return [
      "claude",
      "-p",
      "--safe-mode",
      "--restricted",
      "--model",
      CLAUDE_MODEL,
      "--effort",
      "xhigh",
      "--tools",
      "Read,Glob,Grep",
      "--allowedTools",
      "Read,Glob,Grep",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--output-format",
      "json",
      "--settings",
      join(materials, "review-settings.json"),
    ];
  const args = [
    "codex",
    "exec",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--ephemeral",
    "-m",
    CODEX_MODEL,
    "-c",
    `model_reasoning_effort="${CODEX_EFFORT}"`,
    "-c",
    `permissions=${tomlValue(REVIEW_PERMISSIONS)}`,
    "-c",
    'default_permissions="review"',
    "-c",
    'approval_policy="never"',
    "-c",
    'web_search="disabled"',
    "-c",
    'shell_environment_policy.inherit="none"',
    "-c",
    'shell_environment_policy.set={PATH="/usr/bin:/bin:/usr/sbin:/sbin"}',
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    "mcp_servers={}",
  ];
  for (const feature of [
    "apps",
    "plugins",
    "remote_plugin",
    "hooks",
    "multi_agent",
    "browser_use",
    "computer_use",
    "image_generation",
    "shell_snapshot",
  ])
    args.push("--disable", feature);
  return [...args, "-C", materials, "-o", raw, "-"];
}
const claudeResult = z.object({
  type: z.literal("result"),
  subtype: z.literal("success"),
  is_error: z.literal(false),
  result: z.string().min(1),
  modelUsage: z.record(z.string(), z.object({ contextWindow: z.number() }).loose()),
});
export function validateResult(agent: Agent, mode: Mode, raw: string, log: string): { review: string; usage: unknown } {
  let result = raw;
  let usage: unknown;
  if (agent === "claude") {
    const data = claudeResult.parse(JSON.parse(raw));
    requireCondition(data.modelUsage[CLAUDE_MODEL]?.contextWindow === 1000000, "Claude model/context mismatch");
    ({ result, modelUsage: usage } = data);
  } else {
    const lines = stripVTControlCharacters(log).split(/\r?\n/u);
    requireCondition(lines[0]?.startsWith("OpenAI Codex v") && lines[1] === "--------", "Codex startup banner missing");
    const end = lines.indexOf("--------", 2);
    requireCondition(end > 2 && end < 30, "invalid Codex startup banner");
    for (const field of [
      `model: ${CODEX_MODEL}`,
      `reasoning effort: ${CODEX_EFFORT}`,
      "approval: never",
      "sandbox: read-only",
    ]) {
      requireCondition(
        lines.slice(2, end).filter((line) => line === field).length === 1,
        `Codex startup mismatch: ${field}`,
      );
    }
    usage = {
      model: CODEX_MODEL,
      effort: CODEX_EFFORT,
      sandbox_banner: "read-only",
    };
  }
  const lines = result.trimEnd().split(/\r?\n/u);
  const prefix = `${agent.toUpperCase() + (mode === "plan" ? " PLAN" : "")} VERDICT: `;
  const verdicts =
    mode === "plan"
      ? ["APPROVE", "REVISE", "NO VERDICT"]
      : ["LGTM", "CHANGES REQUESTED", "NO VERDICT / evidence stale"];
  requireCondition(
    lines.filter((line) => /^(CODEX|CLAUDE)( PLAN)? VERDICT:/u.test(line)).length === 1 &&
      verdicts.some((value) => lines.at(-1) === prefix + value),
    "invalid final verdict",
  );
  return { review: `${result.trimEnd()}\n`, usage };
}
const optionsSchema = z.object({
  action: z.enum(["prepare", "run", "check"]),
  repo: z.string(),
  materials: z.string(),
  baseline: z.string(),
  agent: z.enum(["claude", "codex"]),
  mode: z.enum(["plan", "pr"]),
  sha: z.string().regex(/^[0-9a-f]{40}$/u),
  attempt: z.string().optional(),
});
export type ReviewOptions = z.infer<typeof optionsSchema>;
export interface Invocation {
  command: string[];
  cwd: string;
  request: string;
  log: string;
  raw: string;
  agent: Agent;
}
export async function execute(invocation: Invocation): Promise<number> {
  const log = openSync(invocation.log, "wx");
  let raw = log;
  try {
    if (invocation.agent === "claude") raw = openSync(invocation.raw, "wx");
    return await new Promise<number>((resolveRun, reject) => {
      const [program, ...args] = invocation.command;
      requireCondition(program, "review command missing");
      const child = spawn(program, args, {
        cwd: invocation.cwd,
        stdio: ["pipe", raw, log],
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolveRun(code ?? 1);
      });
      requireCondition(child.stdin, "review process stdin unavailable");
      child.stdin.on("error", reject);
      child.stdin.end(invocation.request);
    });
  } finally {
    if (raw !== log) closeSync(raw);
    closeSync(log);
  }
}
export interface ReviewRuntime {
  head: (repo: string) => string;
  committed: typeof committedInputs;
  run: typeof execute;
  version: (agent: Agent) => string;
}
const runtime: ReviewRuntime = {
  head: (repo) =>
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim(),
  committed: committedInputs,
  run: execute,
  version: (agent) => execFileSync(agent, ["--version"], { encoding: "utf8" }).trim(),
};
function checkDeny(repo: string, materials: string): void {
  const schema = z
    .object({
      permissions: z.object({ deny: z.array(z.string()).nonempty() }).strict(),
    })
    .strict();
  const settings = schema.parse(readJSON(join(materials, "review-settings.json")));
  const source = z
    .object({ permissions: z.object({ deny: z.array(z.string()) }) })
    .parse(readJSON(join(repo, ".claude/settings.json")));
  requireCondition(
    isDeepStrictEqual(settings.permissions.deny, source.permissions.deny),
    "Claude deny differs from repository settings",
  );
}
function checkPublished(attempt: string, sha: string, inputHash: string): void {
  const status = z
    .object({
      state: z.string(),
      sha: z.string(),
      input_hash: z.string(),
      review_hash: z.string(),
      verdict: z.string(),
    })
    .parse(readJSON(`${attempt}-status.json`));
  requireCondition(status.state === "validated" && status.sha === sha, "review is not validated for this SHA");
  requireCondition(status.input_hash === inputHash, "review belongs to different inputs");
  requireCondition(status.review_hash === hash(readFileSync(`${attempt}-review.md`)), "validated review changed");
  console.log(status.verdict);
}
export async function runReview(input: ReviewOptions, deps: ReviewRuntime = runtime): Promise<void> {
  const options = optionsSchema.parse(input);
  const { agent, mode, sha } = options;
  const repo = realpathSync(options.repo),
    materials = realpathSync(options.materials);
  checkLocation(materials, repo);
  requireCondition(deps.head(repo) === sha, "checkout SHA mismatch");
  deps.committed(repo, sha, agent);
  requireCondition(!within(resolve(options.baseline), materials), "baseline inside materials");
  const current = {
    sha,
    repo,
    cwd: materials,
    agent,
    mode,
    launcher: hash(readFileSync(LAUNCHER)),
    files: snapshot(materials),
  };
  const request = readFileSync(join(materials, "request.md"), "utf8");
  const markers = request.split(/\r?\n/u).filter((line) => line.startsWith("Review SHA = "));
  requireCondition(markers.length === 1 && markers[0] === `Review SHA = ${sha}`, "request SHA missing or conflicting");
  if (agent === "claude") checkDeny(repo, materials);
  if (options.action === "prepare") {
    const baseline = outside(options.baseline, materials);
    save(baseline, current);
    console.log("Prepared:", baseline);
    return;
  }
  requireCondition(isDeepStrictEqual(readJSON(options.baseline), current), "review inputs changed");
  const inputHash = hash(JSON.stringify(current));
  requireCondition(options.attempt, "--attempt required");
  const { attempt } = options;
  if (options.action === "check") {
    checkPublished(attempt, sha, inputHash);
    return;
  }
  const raw = outside(attempt + (agent === "claude" ? "-raw.json" : "-raw.md"), materials);
  const log = outside(`${attempt}.log`, materials);
  const statusPath = outside(`${attempt}-status.json`, materials);
  const reviewPath = outside(`${attempt}-review.md`, materials);
  const state: Record<string, unknown> = {
    sha,
    input_hash: inputHash,
    effort_requested: agent === "claude" ? "xhigh" : CODEX_EFFORT,
    state: "launch failed",
  };
  try {
    state.cli = deps.version(agent);
    const exit = await deps.run({
      command: launch(agent, materials, raw),
      cwd: materials,
      request,
      raw,
      log,
      agent,
    });
    state.exit = exit;
    requireCondition(exit === 0, "CLI launch failed");
    state.state = "result invalid";
    requireCondition(
      deps.head(repo) === sha && isDeepStrictEqual(snapshot(materials), current.files),
      "review inputs changed",
    );
    deps.committed(repo, sha, agent);
    requireCondition(hash(readFileSync(LAUNCHER)) === current.launcher, "review launcher changed");
    const result = validateResult(agent, mode, readFileSync(raw, "utf8"), readFileSync(log, "utf8"));
    writeFileSync(reviewPath, result.review, { flag: "wx" });
    Object.assign(state, {
      state: "validated",
      verdict: result.review.trimEnd().split("\n").at(-1),
      usage: result.usage,
      review_hash: hash(result.review),
    });
    console.log("Validated:", reviewPath, state.verdict);
  } finally {
    save(statusPath, state);
  }
}
if (process.argv[1] === LAUNCHER) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ["repo", "materials", "baseline", "agent", "mode", "sha", "attempt"].map((name) => [
        name,
        { type: "string" as const },
      ]),
    ),
  });
  try {
    await runReview(optionsSchema.parse({ ...values, action: positionals[0] }));
  } catch (error) {
    console.error("Unfinished:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
