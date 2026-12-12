// The versions of this package and of the packages a run depends on, read from their package.json.
// Each is found from the file its name resolves to, walking up to the package.json of that name:
// openai's package.json is not in its exports, and openai is resolved from the openai agent, which
// is the one that loads it.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@fune-gaku/text-tagger";

/** The version in the package.json named name, found by walking up from start; undefined if none. */
function versionAbove(start: string, name: string): string | undefined {
  let folder = start;
  for (;;) {
    try {
      const data: unknown = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
      if (typeof data === "object" && data !== null && "name" in data && data.name === name) {
        const version = "version" in data ? data.version : undefined;
        return typeof version === "string" ? version : undefined;
      }
    } catch {
      // No package.json here, or one that cannot be read: look further up.
    }
    const parent = dirname(folder);
    if (parent === folder) return undefined;
    folder = parent;
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));

/** This package's version. */
export function ownVersion(): string {
  return versionAbove(HERE, PACKAGE_NAME) ?? "unknown";
}

function resolvedVersion(from: string, name: string): string | undefined {
  try {
    return versionAbove(dirname(createRequire(from).resolve(name)), name);
  } catch {
    return undefined;
  }
}

/** The versions a run records: this package and graphai, the agents, and the openai SDK. "unknown" where unreadable. */
export function packageVersions(): Record<string, string> {
  const from = join(HERE, "versions.js");
  const versions: Record<string, string> = { [PACKAGE_NAME]: ownVersion() };
  for (const name of ["graphai", "@graphai/vanilla", "@graphai/openai_agent"]) {
    versions[name] = resolvedVersion(from, name) ?? "unknown";
  }
  let openai: string | undefined;
  try {
    openai = resolvedVersion(createRequire(from).resolve("@graphai/openai_agent"), "openai");
  } catch {
    openai = undefined;
  }
  versions.openai = openai ?? "unknown";
  return versions;
}
