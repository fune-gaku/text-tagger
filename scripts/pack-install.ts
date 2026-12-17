// What npm run test:pack (scripts/test-pack.ts) puts in the empty folder, the npm command it installs
// with, and the check of what npm installed. The folder gets a copy of the repository's package.json
// and package-lock.json with the root renamed and the packed tarball added to the root's
// dependencies (and no scripts), so npm installs the dependencies at the lockfile's versions, from
// the cache alone, and decides their shape itself. Only the lockfile's versions are checked: someone
// who installs the package may get other versions within the ranges.

/** The root's name in the folder: npm does not install a package under a root of the same name. */
export const PACK_CHECK_NAME = "pack-check";

/** From the cache alone, with no install scripts, and without the dev and optional dependencies. */
export const INSTALL_ARGS: readonly string[] = [
  "install",
  "--offline",
  "--ignore-scripts",
  "--omit=dev",
  "--omit=optional",
  "--no-audit",
  "--no-fund",
];

/**
 * The registry is a closed port, and npm puts it in place of every registry host in the lockfile
 * ("always" also overrides a user's "never"): whatever is not in the cache fails, and nothing
 * reaches the real registry.
 */
export const INSTALL_ENV: Readonly<Record<string, string>> = {
  npm_config_registry: "http://127.0.0.1:9/",
  npm_config_replace_registry_host: "always",
};

/** A stop with one line to say, and no stack to show. */
export class PackCheckError extends Error {}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: Json, key: string, what: string): Json {
  const found = value[key];
  if (!isRecord(found)) throw new PackCheckError(`test:pack: ${what} has no ${key}`);
  return found;
}

/** The package that was packed, by its name and version in package.json. */
export type Packed = { name: string; version: string };

/** The folder's package.json and package-lock.json, and the package that was packed. */
export function packCheckFiles(
  pkg: unknown,
  lock: unknown,
  tarball: string,
): { packageJson: Json; lockfile: Json; packed: Packed } {
  if (!isRecord(pkg)) throw new PackCheckError("test:pack: package.json is not an object");
  if (!isRecord(lock)) throw new PackCheckError("test:pack: package-lock.json is not an object");
  const { name, version } = pkg;
  if (typeof name !== "string" || typeof version !== "string") {
    throw new PackCheckError("test:pack: package.json has no name or version");
  }
  const dependencies = field(pkg, "dependencies", "package.json");
  const packageJson: Json = { ...pkg, name: PACK_CHECK_NAME, private: true };
  delete packageJson.scripts;
  packageJson.dependencies = { ...dependencies, [name]: `file:${tarball}` };
  const lockfile: Json = structuredClone(lock);
  const root = field(field(lockfile, "packages", "package-lock.json"), "", "package-lock.json's packages");
  lockfile.name = PACK_CHECK_NAME;
  root.name = PACK_CHECK_NAME;
  return { packageJson, lockfile, packed: { name, version } };
}

/**
 * What npm installed (node_modules/.package-lock.json) against what it should have: the lockfile's
 * entries marked neither dev nor devOptional, at their versions, and the packed package. One line
 * naming each difference; null when there is none.
 */
export function installDifferences(lock: unknown, installed: unknown, packed: Packed): string | null {
  const lockPackages = isRecord(lock) ? lock.packages : undefined;
  if (!isRecord(lockPackages)) return "test:pack: package-lock.json has no packages";
  const installedPackages = isRecord(installed) ? installed.packages : undefined;
  if (!isRecord(installedPackages)) return "test:pack: npm left no record of the install";
  const short = (path: string): string => path.replace(/^node_modules\//, "");
  const unversioned: string[] = [];
  const expected = new Map<string, string>();
  for (const [path, entry] of Object.entries(lockPackages)) {
    if (path === "" || (isRecord(entry) && (entry.dev === true || entry.devOptional === true))) continue;
    if (isRecord(entry) && typeof entry.version === "string") expected.set(path, entry.version);
    else unversioned.push(`${short(path)} in the lockfile`);
  }
  expected.set(`node_modules/${packed.name}`, packed.version);
  const actual = new Map<string, string>();
  for (const [path, entry] of Object.entries(installedPackages)) {
    if (path === "") continue;
    if (isRecord(entry) && typeof entry.version === "string") actual.set(path, entry.version);
    else unversioned.push(`${short(path)} in npm's record`);
  }
  const missing = [...expected.keys()].filter((path) => !actual.has(path)).map(short);
  const extra = [...actual.keys()].filter((path) => !expected.has(path)).map(short);
  const changed = [...expected]
    .filter(([path, version]) => actual.has(path) && actual.get(path) !== version)
    .map(([path, version]) => `${short(path)} (${String(actual.get(path))}, not ${version})`);
  const parts = [
    unversioned.length > 0 ? `no version for ${unversioned.sort().join(", ")}` : "",
    missing.length > 0 ? `missing ${missing.sort().join(", ")}` : "",
    extra.length > 0 ? `not in the lockfile ${extra.sort().join(", ")}` : "",
    changed.length > 0 ? `another version of ${changed.sort().join(", ")}` : "",
  ].filter((part) => part !== "");
  if (parts.length === 0) return null;
  return `test:pack: npm did not install the lockfile's production entries: ${parts.join("; ")}`;
}
