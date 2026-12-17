import { describe, expect, it } from "vitest";
import {
  INSTALL_ARGS,
  INSTALL_ENV,
  PackCheckError,
  installDifferences,
  packCheckFiles,
} from "../scripts/pack-install.ts";

const tarball = "x-pkg-1.2.3.tgz";

function pkg(): Record<string, unknown> {
  return {
    name: "@x/pkg",
    version: "1.2.3",
    private: true,
    type: "module",
    bin: { pkg: "dist/bin.js" },
    scripts: { prepare: "node prepare.js" },
    dependencies: { a: "^1.0.0" },
    devDependencies: { d: "^4.0.0" },
  };
}

/** The lockfile, with the root named name and the entries in change put over the others. */
function lock(name = "@x/pkg", change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    version: "1.2.3",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name, version: "1.2.3", dependencies: { a: "^1.0.0" }, devDependencies: { d: "^4.0.0" } },
      "node_modules/a": { version: "1.0.1", dependencies: { b: "^2.0.0" }, peerDependencies: { z: "*" } },
      "node_modules/b": { version: "2.0.0" },
      "node_modules/c": { version: "3.0.0", optional: true },
      "node_modules/d": { version: "4.0.0", dev: true },
      "node_modules/z": { version: "5.0.0", devOptional: true },
      ...change,
    },
  };
}

/** What npm records when it installed exactly the lockfile's production entries and the package. */
function installed(): { packages: Record<string, unknown> } {
  return {
    packages: {
      "": { name: "pack-check" },
      "node_modules/@x/pkg": { version: "1.2.3" },
      "node_modules/a": { version: "1.0.1" },
      "node_modules/b": { version: "2.0.0" },
      "node_modules/c": { version: "3.0.0" },
    },
  };
}

const packed = { name: "@x/pkg", version: "1.2.3" };

describe("the pack check's folder", () => {
  it("copies package.json and the lockfile, renaming the root, adding the tarball and dropping scripts", () => {
    const [givenPkg, givenLock] = [pkg(), lock()];
    const files = packCheckFiles(givenPkg, givenLock, tarball);
    expect(files.packageJson).toStrictEqual({
      name: "pack-check",
      version: "1.2.3",
      private: true,
      type: "module",
      bin: { pkg: "dist/bin.js" },
      dependencies: { a: "^1.0.0", "@x/pkg": "file:x-pkg-1.2.3.tgz" },
      devDependencies: { d: "^4.0.0" },
    });
    expect(files.lockfile).toStrictEqual(lock("pack-check"));
    expect(files.packed).toStrictEqual(packed);
    expect(givenPkg).toStrictEqual(pkg());
    expect(givenLock).toStrictEqual(lock());
  });

  it("stops with one line when package.json or the lockfile lacks what it copies", () => {
    const cases: [string, unknown, unknown][] = [
      ["no name", { ...pkg(), name: undefined }, lock()],
      ["no version", { ...pkg(), version: undefined }, lock()],
      ["no dependencies", { ...pkg(), dependencies: undefined }, lock()],
      ["no packages", pkg(), { ...lock(), packages: undefined }],
      ["no root entry", pkg(), { ...lock(), packages: { "node_modules/a": { version: "1.0.1" } } }],
      ["not an object", [], lock()],
    ];
    for (const [what, givenPkg, givenLock] of cases) {
      expect(() => packCheckFiles(givenPkg, givenLock, tarball), what).toThrow(PackCheckError);
    }
  });
});

describe("the check of what npm installed", () => {
  it("passes when npm installed the lockfile's production entries and the package, at their versions", () => {
    expect(installDifferences(lock(), installed(), packed)).toBeNull();
  });

  it("names each difference, one change at a time", () => {
    const cases: [string, (record: { packages: Record<string, unknown> }) => void, string][] = [
      ["a production entry left out", (r) => delete r.packages["node_modules/b"], "missing b"],
      ["an optional entry left out", (r) => delete r.packages["node_modules/c"], "missing c"],
      ["the package left out", (r) => delete r.packages["node_modules/@x/pkg"], "missing @x/pkg"],
      ["a dev entry installed", (r) => (r.packages["node_modules/d"] = { version: "4.0.0" }), "not in the lockfile d"],
      ["an unknown entry", (r) => (r.packages["node_modules/e"] = { version: "1.0.0" }), "not in the lockfile e"],
      ["another version", (r) => (r.packages["node_modules/b"] = { version: "2.0.1" }), "b (2.0.1, not 2.0.0)"],
      ["the package's version", (r) => (r.packages["node_modules/@x/pkg"] = { version: "1.2.4" }), "@x/pkg (1.2.4"],
    ];
    for (const [what, change, words] of cases) {
      const record = installed();
      change(record);
      const line = installDifferences(lock(), record, packed);
      expect(line, what).toContain(words);
      expect(line, what).not.toContain("\n");
    }
  });

  it("names an entry without a version, on either side, instead of comparing nothing with nothing", () => {
    const withoutVersion = lock("@x/pkg", { "node_modules/b": {}, "node_modules/c": "3.0.0" });
    const record = installed();
    record.packages["node_modules/b"] = {};
    expect(installDifferences(withoutVersion, record, packed)).toContain(
      "no version for b in npm's record, b in the lockfile, c in the lockfile",
    );
    const devWithoutVersion = lock("@x/pkg", { "node_modules/d": { dev: true } });
    expect(installDifferences(devWithoutVersion, installed(), packed)).toBeNull();
    const installedWithoutVersion = installed();
    installedWithoutVersion.packages["node_modules/a"] = { resolved: "a.tgz" };
    expect(installDifferences(lock(), installedWithoutVersion, packed)).toContain("no version for a in npm's record");
  });

  it("says so when npm left no record of the install", () => {
    expect(installDifferences(lock(), {}, packed)).toContain("no record");
    expect(installDifferences({}, installed(), packed)).toContain("no packages");
  });
});

describe("the install command", () => {
  it("installs from the cache alone, without scripts, dev or optional dependencies", () => {
    expect(INSTALL_ARGS[0]).toBe("install");
    for (const flag of ["--offline", "--ignore-scripts", "--omit=dev", "--omit=optional"]) {
      expect(INSTALL_ARGS).toContain(flag);
    }
  });

  it("points every registry host at a closed port", () => {
    expect(INSTALL_ENV).toStrictEqual({
      npm_config_registry: "http://127.0.0.1:9/",
      npm_config_replace_registry_host: "always",
    });
  });
});
