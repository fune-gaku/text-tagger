// npm run test:pack: packs the package, installs the tarball into an empty folder from npm's cache
// alone (no network, no install scripts), and runs test-pack/smoke.mjs there with Node and with
// Deno, as someone who installs the package would load it, then test-pack/cli-smoke.mjs and
// test-pack/example-smoke.mjs (with the 4M sample, examples/4m, copied into ./example) with Node.
// Deno runs with no network and no writing, reading only that folder and the two environment
// variables the yaml package reads.
// TEXT_TAGGER_PACK_DIR names the folder (it must be empty or new) and keeps it afterwards, for CI to
// run the smoke again with the oldest Node supported; without it, a new temp folder is removed.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function packDir(given: string | undefined): string {
  if (given === undefined || given === "") return mkdtempSync(join(tmpdir(), "text-tagger-pack-"));
  if (existsSync(given) && readdirSync(given).length > 0) {
    throw new Error("test:pack: TEXT_TAGGER_PACK_DIR must name an empty or new folder");
  }
  mkdirSync(given, { recursive: true });
  return given;
}

function packedFile(json: string): string {
  const packed: unknown = JSON.parse(json);
  const first: unknown = Array.isArray(packed) ? packed[0] : undefined;
  const filename = typeof first === "object" && first !== null && "filename" in first ? first.filename : undefined;
  if (typeof filename !== "string") throw new Error("test:pack: npm pack did not name the tarball");
  return filename;
}

const given = process.env.TEXT_TAGGER_PACK_DIR;
const dir = realpathSync(packDir(given));
try {
  run("npm", ["run", "build", "--silent"], ROOT);
  const tarball = packedFile(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], ROOT));
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "pack-check", private: true, type: "module" })}\n`,
  );
  run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", `./${tarball}`], dir);
  copyFileSync(join(ROOT, "test-pack", "smoke.mjs"), join(dir, "smoke.mjs"));
  copyFileSync(join(ROOT, "test-pack", "cli-smoke.mjs"), join(dir, "cli-smoke.mjs"));
  copyFileSync(join(ROOT, "test-pack", "example-smoke.mjs"), join(dir, "example-smoke.mjs"));
  cpSync(join(ROOT, "examples", "4m"), join(dir, "example"), { recursive: true });
  process.stdout.write(`node ${process.version}: ${run(process.execPath, ["smoke.mjs"], dir)}`);
  process.stdout.write(`node ${process.version}: ${run(process.execPath, ["cli-smoke.mjs"], dir)}`);
  process.stdout.write(`node ${process.version}: ${run(process.execPath, ["example-smoke.mjs"], dir)}`);
  const deno = run("deno", ["--version"], dir).split("\n")[0] ?? "deno";
  const denoArgs = [
    "run",
    "--no-prompt",
    "--no-lock",
    `--allow-read=${dir}`,
    "--allow-env=LOG_TOKENS,LOG_STREAM",
    "smoke.mjs",
  ];
  process.stdout.write(`${deno}: ${run("deno", denoArgs, dir)}`);
} finally {
  if (given === undefined || given === "") rmSync(dir, { recursive: true, force: true });
}
