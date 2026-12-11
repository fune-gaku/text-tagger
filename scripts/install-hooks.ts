// Runs on npm install: points Git at .githooks (gitleaks before a commit). Only in this package's
// own checkout, not when it sits inside another repository (an unpacked tarball, a vendored copy),
// and never over a hooks path already set in any scope (this repository, global or system).
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const top = git(["rev-parse", "--show-toplevel"]);
if (top !== null && realpathSync(top) === root) {
  const current = git(["config", "core.hooksPath"]);
  if (current === null) {
    execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"], { cwd: root, stdio: "inherit" });
  } else if (current !== ".githooks") {
    process.stderr.write(
      `core.hooksPath is already set (${current}); left as it is. Point it at .githooks to run the checks.\n`,
    );
  }
}
