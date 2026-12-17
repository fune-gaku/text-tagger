// npm run test:pack: packs the package, installs the tarball into an empty folder with the versions in
// package-lock.json, from npm's cache alone (the registry is a closed port, so nothing is fetched;
// no install scripts; see scripts/pack-install.ts), and runs test-pack/smoke.mjs there with Node and with
// Deno, as someone who installs the package would load it, then test-pack/cli-smoke.mjs and
// test-pack/example-smoke.mjs (with the work reports samples, examples/work-reports, copied into ./examples)
// with Node.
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
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INSTALL_ARGS, INSTALL_ENV, PackCheckError, installDifferences, packCheckFiles } from "./pack-install.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(command: string, args: readonly string[], cwd: string, env?: Readonly<Record<string, string>>): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: env === undefined ? process.env : { ...process.env, ...env },
  });
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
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
  const lock = readJson(join(ROOT, "package-lock.json"));
  const files = packCheckFiles(readJson(join(ROOT, "package.json")), lock, tarball);
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(files.packageJson, null, 2)}\n`);
  writeFileSync(join(dir, "package-lock.json"), `${JSON.stringify(files.lockfile, null, 2)}\n`);
  run("npm", INSTALL_ARGS, dir, INSTALL_ENV);
  const difference = installDifferences(lock, readJson(join(dir, "node_modules", ".package-lock.json")), files.packed);
  if (difference !== null) throw new PackCheckError(difference);
  copyFileSync(join(ROOT, "test-pack", "smoke.mjs"), join(dir, "smoke.mjs"));
  copyFileSync(join(ROOT, "test-pack", "cli-smoke.mjs"), join(dir, "cli-smoke.mjs"));
  copyFileSync(join(ROOT, "test-pack", "example-smoke.mjs"), join(dir, "example-smoke.mjs"));
  cpSync(join(ROOT, "examples", "work-reports"), join(dir, "examples"), { recursive: true });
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
} catch (error) {
  if (!(error instanceof PackCheckError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
} finally {
  if (given === undefined || given === "") rmSync(dir, { recursive: true, force: true });
}
