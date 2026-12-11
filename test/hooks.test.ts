// The hook installer, run as npm runs it, in throwaway repositories. Git reads no global or system
// config here except the one a test writes, so the developer's own setup cannot change the result.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "text-tagger-hooks-")));
  temps.push(dir);
  return dir;
}

/**
 * An environment whose global Git config is the given file (empty unless a test writes it). Every
 * other GIT_ variable is dropped: settings passed in the environment (GIT_CONFIG_COUNT and the
 * like) or a repository chosen by a calling hook (GIT_DIR) would otherwise reach the tests.
 */
function gitEnv(globalConfig: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return { ...env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return spawnSync("git", args, { cwd, env, encoding: "utf8" }).stdout.trim();
}

function install(packageRoot: string, env: NodeJS.ProcessEnv): { status: number | null; stderr: string } {
  mkdirSync(join(packageRoot, "scripts"), { recursive: true });
  const script = join(packageRoot, "scripts", "install-hooks.ts");
  copyFileSync(join(REPO_ROOT, "scripts", "install-hooks.ts"), script);
  const result = spawnSync(process.execPath, [script], { cwd: packageRoot, env, encoding: "utf8" });
  return { status: result.status, stderr: result.stderr };
}

/** A fresh repository and an empty global config for it. */
function setup(): { repo: string; env: NodeJS.ProcessEnv; globalConfig: string } {
  const repo = tempDir();
  const globalConfig = join(tempDir(), "gitconfig");
  writeFileSync(globalConfig, "");
  const env = gitEnv(globalConfig);
  git(repo, env, "init", "-q");
  return { repo, env, globalConfig };
}

describe("hook installer", () => {
  it("points Git at .githooks in the package's own checkout", () => {
    const { repo, env } = setup();
    expect(install(repo, env).status).toBe(0);
    expect(git(repo, env, "config", "--local", "core.hooksPath")).toBe(".githooks");
  });

  it("leaves another repository alone when the package sits inside it", () => {
    const { repo: outer, env } = setup();
    expect(install(join(outer, "vendor", "text-tagger"), env).status).toBe(0);
    expect(git(outer, env, "config", "--local", "core.hooksPath")).toBe("");
  });

  it("does not replace a hooks path set in the repository", () => {
    const { repo, env } = setup();
    git(repo, env, "config", "--local", "core.hooksPath", "custom-hooks");
    const result = install(repo, env);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("already set");
    expect(git(repo, env, "config", "--local", "core.hooksPath")).toBe("custom-hooks");
  });

  it("does not override a hooks path set globally", () => {
    const { repo, env, globalConfig } = setup();
    writeFileSync(globalConfig, "[core]\n\thooksPath = /shared/hooks\n");
    const result = install(repo, env);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("already set");
    expect(git(repo, env, "config", "--local", "core.hooksPath")).toBe("");
    expect(git(repo, env, "config", "core.hooksPath")).toBe("/shared/hooks");
  });
});
