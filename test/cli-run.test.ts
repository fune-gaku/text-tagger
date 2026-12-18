// A tag run's lock, its signals, its temporary files, stopping between passes, picking up what a
// stopped run left, and the text staying out of everything the run prints or writes.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import {
  answer,
  completion,
  csvOf,
  failWith,
  failure,
  gate,
  hookedFs,
  readEvents,
  readOutput,
  readText,
  runCli,
  signalSource,
  stubModel,
  tagArgs,
  workspace,
} from "./cli-fixtures.ts";
import { TOPIC_AXIS } from "./fixtures.ts";
import { DEFINITION } from "./tagging-fixtures.ts";

let folder: ReturnType<typeof workspace>;
let path: (name: string) => string;
let statePath: string;
let lockPath: string;

beforeEach(() => {
  folder = workspace();
  path = folder.path;
  statePath = path("out.state.jsonl");
  lockPath = path("out.lock");
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("OPENAI_LOG", "");
});

afterEach(() => {
  folder.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const ANY_STRING: unknown = expect.any(String);

const gone = (): never => {
  throw failWith("ESRCH");
};

function writeLock(fields: Record<string, unknown>): string {
  const text = JSON.stringify({
    pid: 4242,
    host: hostname(),
    startedAt: "2026-01-01T00:00:00.000Z",
    token: "t",
    ...fields,
  });
  writeFileSync(lockPath, text);
  return text;
}

function names(): string[] {
  return readdirSync(folder.dir).sort();
}

/** Waits until the background steps a stopped run left have settled. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

describe("the lock", () => {
  const running = (): void => undefined;
  const denied = (): never => {
    throw failWith("EPERM");
  };
  const unclear = (): never => {
    throw failWith("EINVAL");
  };
  const since = "since 2026-01-01T00:00:00.000Z";

  it.each([
    [
      "its process is gone",
      {},
      gone,
      `held by process 4242 on ${hostname()} ${since}; no process with that number is running on this computer: if that run has stopped, remove the lock and run again`,
    ],
    [
      "a process with its number is running",
      {},
      running,
      "; a process with that number is running on this computer: if it is that run, wait for it to end; if that run has stopped, remove the lock and run again",
    ],
    [
      "a process with its number is running as another user",
      {},
      denied,
      "; a process with that number is running on this computer: if it is that run",
    ],
    [
      "whether its process runs cannot be told",
      {},
      unclear,
      "; whether a process with that number is running cannot be told (EINVAL): if that run has stopped, remove the lock and run again",
    ],
    [
      "it was taken under another host name",
      { host: "elsewhere" },
      gone,
      `held by process 4242 on elsewhere ${since}; this computer's host name is another (${hostname()}): if that run has stopped, remove the lock and run again`,
    ],
    ["its pid is 0", { pid: 0 }, gone, "is there but is not one this tool makes"],
    ["its pid is negative", { pid: -1 }, gone, "is there but is not one this tool makes"],
    ["its pid is not whole", { pid: 1.5 }, gone, "is there but is not one this tool makes"],
    ["its pid is too large", { pid: 2 ** 60 }, gone, "is there but is not one this tool makes"],
    ["it has another key", { extra: 1 }, gone, "is there but is not one this tool makes"],
  ])(
    "stops with 2, sending nothing and leaving the lock, when %s, and says so",
    async (_what, fields, kill, message) => {
      const requests = stubModel();
      const text = writeLock(fields);
      const ran = await runCli(tagArgs(path), { system: { kill } });
      expect(ran.code).toBe(2);
      expect(ran.stderr).toContain(`text-tagger: ${lockPath} `);
      expect(ran.stderr).toContain(message);
      expect(requests).toEqual([]);
      expect(readText(lockPath)).toBe(text);
    },
  );

  it("says a lock that is not JSON is not one it makes, and leaves it", async () => {
    stubModel();
    writeFileSync(lockPath, "{");
    const ran = await runCli(tagArgs(path), { system: { kill: gone } });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(`${lockPath} is there but is not one this tool makes`);
    expect(readText(lockPath)).toBe("{");
  });

  it("does not say the holder has ended when its lock is gone by the time it is read", async () => {
    const requests = stubModel();
    writeLock({});
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "open" && at === lockPath) rmSync(lockPath);
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(
      `${lockPath} was held when this run tried to take it, and was gone when it was read: if that run has stopped, run again`,
    );
    expect(requests).toEqual([]);
  });

  it("says a symbolic link with the lock's name that leads nowhere is not a lock, and leaves it", async () => {
    const requests = stubModel();
    symlinkSync(path("nowhere"), lockPath);
    const ran = await runCli(tagArgs(path));
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(`${lockPath} is there but is not one this tool makes`);
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true);
    expect(requests).toEqual([]);
  });

  it("says a name that cannot be opened but is there is not a lock (a link followed to nothing)", async () => {
    stubModel();
    const text = writeLock({});
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "open" && at === lockPath) throw failWith("ENOENT");
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(`${lockPath} is there but is not one this tool makes`);
    expect(readText(lockPath)).toBe(text);
  });

  it.skipIf(process.platform === "win32")(
    "does not wait on a FIFO with the lock's name, and says it is not a lock",
    async () => {
      stubModel();
      execFileSync("mkfifo", [lockPath]);
      const ran = await runCli(tagArgs(path));
      expect(ran.code).toBe(2);
      expect(ran.stderr).toContain(`${lockPath} is there but is not one this tool makes`);
    },
  );

  it("leaves, and ends with 1, when its lock was swapped for a symbolic link that leads nowhere", async () => {
    stubModel();
    let swapped = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (!swapped && call === "open" && at === lockPath) {
          swapped = true;
          rmSync(lockPath);
          symlinkSync(path("nowhere"), lockPath);
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(swapped).toBe(true);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(`the lock ${lockPath} cannot be read, so it is left`);
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true);
  });

  it("refuses --unlock, which it no longer takes", async () => {
    const requests = stubModel();
    writeLock({});
    const ran = await runCli(tagArgs(path, "--unlock"), { system: { kill: gone } });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("Unknown option '--unlock'");
    expect(requests).toEqual([]);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("goes on once the lock is removed by hand", async () => {
    const requests = stubModel();
    writeLock({});
    expect((await runCli(tagArgs(path), { system: { kill: gone } })).code).toBe(2);
    rmSync(lockPath);
    expect((await runCli(tagArgs(path))).code).toBe(0);
    expect(requests).toHaveLength(9);
  });

  it("has all its content the moment it has its name", async () => {
    stubModel();
    const seen: string[] = [];
    let linked = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "link" && at === lockPath) {
          expect(existsSync(lockPath)).toBe(false);
          linked = true;
        }
        if (call === "syncDir" && linked && seen.length === 0) seen.push(readText(lockPath));
      },
    });
    expect((await runCli(tagArgs(path), { fs, system: { pid: 31337 } })).code).toBe(0);
    const lock: unknown = JSON.parse(seen[0] ?? "");
    expect(lock).toEqual({ pid: 31337, host: hostname(), startedAt: ANY_STRING, token: ANY_STRING });
  });

  it("is written whole however few bytes a write takes, and not made when a write takes none", async () => {
    stubModel();
    const few = hookedFs({ writeLimit: (at) => (at.startsWith(`${lockPath}.`) ? 3 : undefined) });
    expect((await runCli(tagArgs(path), { fs: few })).code).toBe(0);
    const none = hookedFs({ writeLimit: (at) => (at.startsWith(`${lockPath}.`) ? 0 : undefined) });
    const ran = await runCli(tagArgs(path, "--rejudge", "all"), { fs: none });
    expect(ran.code).toBe(2);
    expect(none.calls.some(([call]) => call === "link")).toBe(false);
    expect(names().filter((name) => name.endsWith(".tmp") || name === "out.lock")).toEqual([]);
  });

  it("stops before the state file when the folder cannot be synced after the link", async () => {
    const requests = stubModel();
    let linked = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "link" && at === lockPath) linked = true;
        else if (call === "syncDir" && linked) throw failWith("EIO");
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(2);
    expect(requests).toEqual([]);
    expect(names()).not.toContain("out.lock");
    expect(names()).not.toContain("out.state.jsonl");
  });

  it("says when the file system cannot make links", async () => {
    const fs = hookedFs({
      before: (call) => {
        if (call === "link") throw failWith("EPERM");
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("may not support hard links");
  });

  it("leaves its lock when the lock cannot be read at the end, says so and ends with 1", async () => {
    stubModel();
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "open" && at === lockPath) writeFileSync(lockPath, "not a lock");
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(`the lock ${lockPath} cannot be read, so it is left`);
    expect(readText(lockPath)).toBe("not a lock");
  });

  it.each([
    ["", false],
    [", and says so when the file then cannot be closed", true],
  ])(
    "stops before sending, changing nothing, when the state file ends sooner than its size while read%s",
    async (_what, failClose) => {
      stubModel();
      expect((await runCli(tagArgs(path))).code).toBe(0);
      const before = readText(statePath);
      const requests = stubModel();
      let reads = 0;
      const fs = hookedFs({
        readLimit: (at) => {
          if (at !== statePath) return undefined;
          reads += 1;
          return reads === 1 ? 10 : 0;
        },
        before: (call, at) => {
          if (failClose && call === "close" && at === statePath) throw failWith("EIO");
        },
      });
      const ran = await runCli(tagArgs(path, "--rejudge", "all"), { fs });
      expect(ran.code).toBe(2);
      expect(ran.stderr).toContain(
        `the state file ${statePath} ended at byte 10 of ${String(Buffer.byteLength(before))} while it was read`,
      );
      expect(ran.stderr.includes(`cannot close the state file ${statePath} (EIO)`)).toBe(failClose);
      expect(requests).toEqual([]);
      expect(readText(statePath)).toBe(before);
      expect(existsSync(lockPath)).toBe(false);
    },
  );

  it("ends with 1, not 0, when its lock cannot be removed", async () => {
    stubModel();
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "unlink" && at === lockPath) throw failWith("EACCES");
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(`cannot remove the lock ${lockPath} (EACCES)`);
    expect(existsSync(path("out.csv"))).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("removes its own lock when it stops on an error, and not one that is someone else's", async () => {
    const fail = hookedFs({
      before: (call, at) => {
        if (call === "open" && at === statePath) throw failWith("EACCES");
      },
    });
    const ran = await runCli(tagArgs(path), { fs: fail });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(`cannot open the state file ${statePath} (EACCES)`);
    expect(names()).not.toContain("out.lock");
    let other = "";
    const swap = hookedFs({
      before: (call, at) => {
        if (call === "open" && at === statePath) {
          other = writeLock({ token: "someone else's" });
          throw failWith("EACCES");
        }
      },
    });
    expect((await runCli(tagArgs(path), { fs: swap })).code).toBe(2);
    expect(readText(lockPath)).toBe(other);
  });
});

describe("what fails around the run", () => {
  it.each([
    ["fails", (input: Readable) => input.destroy(new Error("made-up EIO"))],
    ["closes without ending", (input: Readable) => input.destroy()],
  ])("sends nothing and releases the lock when the answer's input %s", async (_what, breakIt) => {
    stubModel();
    const stdinStream = new Readable({
      read() {
        breakIt(this);
      },
    });
    const ran = await runCli(
      tagArgs(path).filter((arg) => arg !== "--yes"),
      { tty: true, stdinStream },
    );
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("[y/N] ");
    expect(ran.stderr).toContain("nothing was sent");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("cleans up and releases the lock when standard output and error throw on every write", async () => {
    stubModel();
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "open" && at === statePath) throw failWith("EACCES");
      },
    });
    const ran = await runCli(tagArgs(path), { fs, failingStreams: true });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(`cannot open the state file ${statePath} (EACCES)`);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("puts the state file back and releases the lock after a failed fsync when standard error throws", async () => {
    stubModel();
    let failed = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (!failed && call === "sync" && at === statePath && readEvents(statePath).length > 3) {
          failed = true;
          throw failWith("EIO");
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, failingStreams: true });
    expect(failed).toBe(true);
    expect(ran.code).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
    // The next run reads the state file back whole and finishes the rest.
    stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
  });

  it("ends with 1 when the state file cannot be closed", async () => {
    stubModel();
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "close" && at === statePath) throw failWith("EIO");
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(`cannot close the state file ${statePath} (EIO)`);
    expect(existsSync(path("out.csv"))).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("names a temporary file of its own that it cannot remove", async () => {
    stubModel();
    let refused = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (call === "rename" && at === path("out.csv")) {
          refused = true;
          throw failWith("EACCES");
        }
        if (refused && call === "unlink" && at.endsWith(".tmp")) throw failWith("EACCES");
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(1);
    const temps = readdirSync(folder.dir).filter((name) => name.endsWith(".tmp"));
    expect(temps).toHaveLength(1);
    expect(ran.stderr).toContain(`cannot remove the temporary file ${path(temps[0] ?? "")} (EACCES)`);
  });

  it.each(["out.csv", "out.run.json"])(
    "ends with 1 when the folder cannot be synced after %s gets its name",
    async (name) => {
      stubModel();
      let renamed = false;
      const fs = hookedFs({
        before: (call, at) => {
          if (call === "rename" && at === path(name)) renamed = true;
          else if (call === "syncDir" && renamed) {
            renamed = false;
            throw failWith("EIO");
          }
        },
      });
      const ran = await runCli(tagArgs(path), { fs });
      expect(ran.code).toBe(1);
      expect(ran.stderr).toContain(`cannot write ${path(name)} (EIO)`);
      expect(ran.stdout).not.toContain("wrote");
      expect(existsSync(lockPath)).toBe(false);
    },
  );

  it("ends with 2, and sends nothing, on an unexpected error before the run, naming only its class", async () => {
    const requests = stubModel();
    const ran = await runCli(tagArgs(path), {
      system: {
        uuid: () => {
          throw new TypeError("Zq7-secret-words");
        },
      },
    });
    expect(ran).toEqual({ code: 2, stdout: "", stderr: "text-tagger: unexpected error (TypeError)\n" });
    expect(requests).toEqual([]);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("stops with 2 and leaves the state file when the line break cannot be added after a whole last event", async () => {
    stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
    const text = readText(statePath).slice(0, -1);
    writeFileSync(statePath, text);
    const requests = stubModel();
    const fs = hookedFs({ writeLimit: (at) => (at === statePath ? 0 : undefined) });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(`the state file ${statePath} ends without a line break, and adding one failed`);
    expect(readText(statePath)).toBe(text);
    expect(requests).toEqual([]);
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each([
    ["the cut", "truncate", false],
    ["the fsync after the cut", "sync", true],
  ])("stops with 2, keeping the cut-off line, when %s fails", async (_what, failing, cutDone) => {
    stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
    const whole = readText(statePath);
    const kept = whole.slice(0, whole.lastIndexOf("\n", whole.length - 2) + 1);
    const tail = whole.slice(kept.length, kept.length + 30);
    writeFileSync(statePath, `${kept}${tail}`);
    const requests = stubModel();
    let truncated = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (at !== statePath) return;
        if (call === failing && (failing === "truncate" || truncated)) throw failWith("EIO");
        if (call === "truncate") truncated = true;
      },
    });
    const ran = await runCli(tagArgs(path), { fs });
    expect(ran.code).toBe(2);
    const cuts = readdirSync(folder.dir).filter((name) => name.endsWith(".cut"));
    expect(cuts).toHaveLength(1);
    expect(readText(path(cuts[0] ?? ""))).toBe(tail);
    expect(ran.stderr).toContain(`which is kept in ${path(cuts[0] ?? "")}, but cutting it off failed (EIO)`);
    expect(readText(statePath)).toBe(cutDone ? kept : `${kept}${tail}`);
    expect(requests).toEqual([]);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe("signals", () => {
  it("lets the append that is running finish with its fsync, then releases the lock", async () => {
    stubModel();
    const signals = signalSource();
    let signalled = -1;
    const fs = hookedFs({
      before: async (call, at) => {
        if (signalled === -1 && call === "sync" && at === statePath) {
          signals.send("SIGINT");
          signalled = fs.calls.length;
          await settle();
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(ran.code).toBe(130);
    expect(ran.stderr).toContain(
      "stopping after the file step that is running (a second signal stops at once, and may leave the lock)",
    );
    expect(fs.calls.slice(signalled).filter(([call, at]) => call === "write" && at === statePath)).toEqual([]);
    expect(readEvents(statePath)).toHaveLength(1);
    expect(names()).not.toContain("out.lock");
    // The next run reads the state file and takes the open attempt again.
    const requests = stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
    expect(requests).toHaveLength(9);
  });

  it("waits for the rollback when it comes right after a failed fsync", async () => {
    stubModel();
    const signals = signalSource();
    let failed = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (!failed && call === "sync" && at === statePath) {
          failed = true;
          signals.send("SIGTERM");
          throw failWith("EIO");
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(ran.code).toBe(143);
    expect(fs.calls.filter(([call, at]) => call === "truncate" && at === statePath)).toHaveLength(1);
    expect(readText(statePath)).toBe("");
    expect(names()).not.toContain("out.lock");
  });

  it("removes this run's temporary file and leaves the old output when it comes while the output is written", async () => {
    stubModel();
    await runCli(tagArgs(path));
    const before = readText(path("out.csv"));
    const signals = signalSource();
    let sent = false;
    const fs = hookedFs({
      before: async (call, at) => {
        if (!sent && call === "write" && at.startsWith(`${path("out.csv")}.`)) {
          sent = true;
          signals.send("SIGINT");
          await settle();
        }
      },
    });
    const ran = await runCli(tagArgs(path, "--rejudge", "all"), { fs, signals });
    expect(ran.code).toBe(130);
    expect(sent).toBe(true);
    expect(readText(path("out.csv"))).toBe(before);
    expect(names().filter((name) => name.endsWith(".tmp") || name === "out.lock")).toEqual([]);
  });

  it("stops at once on a second signal and leaves the lock", async () => {
    stubModel();
    const signals = signalSource();
    const held = gate();
    let sent = false;
    const fs = hookedFs({
      before: async (call, at) => {
        if (!sent && call === "sync" && at === statePath) {
          sent = true;
          signals.send("SIGINT");
          signals.send("SIGTERM");
          await held.wait;
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(ran.code).toBe(143);
    expect(ran.stderr).toContain("stopped at once");
    held.open();
    await settle();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("keeps the lock when the second signal comes while the lock is read for its removal", async () => {
    stubModel();
    const signals = signalSource();
    let sent = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (!sent && call === "open" && at === lockPath) {
          sent = true;
          signals.send("SIGINT");
          signals.send("SIGTERM");
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(sent).toBe(true);
    expect(ran.code).toBe(143);
    expect(ran.stderr).toContain(`stopped at once: the lock ${lockPath} is left: remove it before the next run`);
    await settle();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("removes its lock when the first signal comes just after the lock got its name", async () => {
    const requests = stubModel();
    const signals = signalSource();
    let sent = false;
    const fs = hookedFs({
      before: (call, at) => {
        // The first removal once the lock has its name is the lock's temporary file, in the same step.
        if (!sent && call === "unlink" && at !== lockPath && existsSync(lockPath)) {
          sent = true;
          signals.send("SIGINT");
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(sent).toBe(true);
    expect(ran.code).toBe(130);
    await settle();
    expect(existsSync(lockPath)).toBe(false);
    expect(requests).toEqual([]);
  });

  it("says the lock may be left when the second signal comes while it is being made", async () => {
    stubModel();
    const signals = signalSource();
    let sent = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (!sent && call === "link" && at === lockPath) {
          sent = true;
          signals.send("SIGINT");
          signals.send("SIGINT");
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(sent).toBe(true);
    expect(ran.code).toBe(130);
    expect(ran.stderr).toContain(
      `stopped at once: the lock ${lockPath} may be left: if it is, remove it before the next run`,
    );
    await settle();
  });

  it("sends nothing for rows a claim hands out after the signal came", async () => {
    const requests = stubModel();
    const signals = signalSource();
    let sent = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (!sent && call === "sync" && at === statePath) {
          sent = true;
          signals.send("SIGINT");
        }
      },
    });
    const ran = await runCli(tagArgs(path, "--batch", "1"), { fs, signals });
    expect(sent).toBe(true);
    expect(ran.code).toBe(130);
    await settle();
    expect(requests).toEqual([]);
    expect(readEvents(statePath).filter((event) => event.t === "open")).toHaveLength(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each([
    ["the removal ends", undefined, false],
    ["the removal fails", "EACCES", true],
  ])(
    "says the lock may be left when the second signal comes while it is removed, and %s",
    async (_what, code, left) => {
      stubModel();
      const signals = signalSource();
      let sent = false;
      const fs = hookedFs({
        before: (call, at) => {
          if (!sent && call === "unlink" && at === lockPath) {
            sent = true;
            signals.send("SIGINT");
            signals.send("SIGTERM");
            if (code !== undefined) throw failWith(code);
          }
        },
      });
      const ran = await runCli(tagArgs(path), { fs, signals });
      expect(sent).toBe(true);
      expect(ran.code).toBe(143);
      expect(ran.stderr).toContain(
        `stopped at once: the lock ${lockPath} may be left: if it is, remove it before the next run`,
      );
      await settle();
      expect(existsSync(lockPath)).toBe(left);
    },
  );

  it("closes the state file when the signal comes while it is opened", async () => {
    stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
    const signals = signalSource();
    let sent = false;
    const fs = hookedFs({
      before: (call, at) => {
        if (!sent && call === "read" && at === statePath) {
          sent = true;
          signals.send("SIGINT");
        }
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(sent).toBe(true);
    expect(ran.code).toBe(130);
    await settle();
    expect(fs.calls.filter(([call, at]) => call === "close" && at === statePath)).toHaveLength(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each([
    ["the run ends", false],
    ["a signal comes", true],
  ])("keeps the lock after a rollback that failed, when %s", async (_what, signal) => {
    stubModel();
    const signals = signalSource();
    const fs = hookedFs({
      before: (call, at) => {
        if (at !== statePath) return;
        if (call === "truncate" && signal) signals.send("SIGINT");
        if (call === "sync" || call === "truncate") throw failWith("EIO");
      },
    });
    const ran = await runCli(tagArgs(path), { fs, signals });
    expect(ran.code).toBe(signal ? 130 : 1);
    expect(ran.stderr).toContain("check its last line, then remove the lock and run again");
    expect(existsSync(lockPath)).toBe(true);
    // The next run stops on the lock until it is removed by hand.
    expect((await runCli(tagArgs(path))).code).toBe(2);
  });
});

describe("temporary files", () => {
  it("does not write through or remove a file that has the temporary file's name", async () => {
    stubModel();
    writeFileSync(path("victim.txt"), "kept");
    const ids = ["lock-token", "lock-temp"];
    const uuid = (): string => ids.shift() ?? "fixed";
    symlinkSync(path("victim.txt"), path("out.csv.fixed.tmp"));
    const ran = await runCli(tagArgs(path), { system: { uuid } });
    expect(ran.code).toBe(1);
    expect(readText(path("victim.txt"))).toBe("kept");
    expect(names()).toContain("out.csv.fixed.tmp");
    expect(names()).not.toContain("out.csv");
  });

  it("leaves none after a run that ends with 0", async () => {
    stubModel();
    expect((await runCli(tagArgs(path))).code).toBe(0);
    expect(names().filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"))).toEqual([]);
  });
});

describe("between passes and across runs", () => {
  it("stops before the next pass when OPENAI_LOG is set to debug while running", async () => {
    const requests = stubModel((request) => {
      vi.stubEnv("OPENAI_LOG", "debug");
      return answer(request);
    });
    const ran = await runCli(tagArgs(path, "--batch", "1"));
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("OPENAI_LOG was set to debug while running");
    expect(requests).toHaveLength(3);
    expect(existsSync(path("out.csv"))).toBe(true);
  });

  it("takes again only the attempts a stopped rejudge left open", async () => {
    stubModel();
    await runCli(tagArgs(path));
    const signals = signalSource();
    let sent = false;
    stubModel((request) => {
      if (!sent) signals.send("SIGINT");
      sent = true;
      return answer(request);
    });
    expect((await runCli(tagArgs(path, "--rejudge", "all", "--batch", "1"), { signals })).code).toBe(130);
    await settle();
    // The attempts the stopped run opened and did not write; how many depends on when the signal came.
    const events = readEvents(statePath);
    const written = new Set(events.filter((event) => event.t === "write").map((event) => event.attempt));
    const left = events.filter((event) => event.t === "open" && !written.has(event.attempt)).length;
    expect(left).toBeGreaterThan(0);
    const requests = stubModel();
    const ran = await runCli(
      tagArgs(path).filter((arg) => arg !== "--yes"),
      { stdin: "y\n", tty: true },
    );
    expect(ran.stderr).toContain(`send up to ${String(left)} ${left === 1 ? "judgment" : "judgments"} (3 rows`);
    expect(ran.code).toBe(0);
    expect(requests).toHaveLength(left);
  });

  it("sends nothing for rows at a lowered attempt limit, and ends with 1", async () => {
    stubModel(() => failure(400));
    await runCli(tagArgs(path));
    await runCli(tagArgs(path));
    const requests = stubModel();
    const ran = await runCli(tagArgs(path, "--max-attempts", "2"));
    expect(requests).toEqual([]);
    expect(ran.code).toBe(1);
    expect(ran.stdout).toContain("9 at the attempt limit");
  });

  it("records a quote that is not in the text as a failure", async () => {
    stubModel((request) =>
      request.axis === "topic" ? completion('{"tags":[{"name":"Food","quote":"pizza"}]}') : answer(request),
    );
    expect((await runCli(tagArgs(path))).code).toBe(1);
    expect(readOutput(path("out.csv"))[1]?.[5]).toBe("quote (attempts 1 of 3)");
  });
});

describe("a refused request", () => {
  const FLAGS = ["--batch", "2", "--concurrency", "1"];

  function oneAxis(): void {
    writeFileSync(path("def.yaml"), stringify({ ...DEFINITION, axes: [TOPIC_AXIS] }));
  }

  /** Each output row's cells under the columns whose names end with suffix, by id. */
  function columns(suffix: string): Record<string, string[]> {
    const [header = [], ...rows] = readOutput(path("out.csv"));
    const at = header.flatMap((name, index) => (name.endsWith(suffix) ? [index] : []));
    return Object.fromEntries(rows.map((row) => [row[0] ?? "", at.map((index) => row[index] ?? "")]));
  }

  function runRecord(): Record<string, unknown> {
    const value: unknown = JSON.parse(readText(path("out.run.json")));
    if (typeof value !== "object" || value === null) throw new Error("not a record");
    return Object.fromEntries(Object.entries(value));
  }

  it.each<[number, string, string, string | undefined]>([
    [401, "AuthenticationError", "check OPENAI_API_KEY", undefined],
    [403, "PermissionDeniedError", "check that the key's project may use the model in the settings", undefined],
    [404, "NotFoundError", "check the model name in the settings", undefined],
    [
      429,
      "RateLimitError",
      "out of credits or over a spend or usage limit, not a temporary rate limit: add credits, raise the spend limit of the key, its project or its organization, or ask for a higher usage limit for the organization",
      "credit_balance_exhausted",
    ],
  ])(
    "stops at the first HTTP %i, counts no failure, and goes on once it is fixed",
    async (status, kind, hint, code) => {
      writeFileSync(
        path("in.csv"),
        csvOf([["id", "review"], ...["a", "b", "c", "d", "e"].map((id) => [id, `The cake ${id}.`])]),
      );
      const requests = stubModel(() => failure(status, code));
      const ran = await runCli(tagArgs(path, ...FLAGS));
      expect(ran.code).toBe(1);
      expect(ran.stderr).toContain(
        `the API refused a request (${kind}, HTTP ${String(status)}): ${hint}. Stopped sending; the judgments not made are not counted as failures`,
      );
      expect(requests).toHaveLength(1);
      expect(ran.stdout).toContain(
        "5 rows × 3 axes: 0 judged, 0 succeeded, 0 failed, 0 stale, 0 unrecorded, 6 refused, 0 claim errors, 0 at the attempt limit",
      );
      expect(
        Object.values(columns(".failure"))
          .flat()
          .filter((cell) => cell !== ""),
      ).toEqual([]);
      expect(runRecord()).toMatchObject({ refusal: kind, totals: { claimed: 6, refused: 6, failed: 0 } });
      expect(readEvents(statePath).filter((event) => event.t === "write")).toEqual([]);
      const fixed = stubModel();
      const again = await runCli(tagArgs(path, ...FLAGS));
      expect(again.code).toBe(0);
      expect(fixed).toHaveLength(15);
      expect(
        Object.values(columns(".failure"))
          .flat()
          .filter((cell) => cell !== ""),
      ).toEqual([]);
      expect(runRecord()).toMatchObject({ refusal: null, totals: { claimed: 15, succeeded: 15, refused: 0 } });
    },
  );

  it("goes on through a 429 that is a rate limit, and counts it as a failure", async () => {
    oneAxis();
    const requests = stubModel(() => failure(429, "rate_limit_exceeded"));
    const ran = await runCli(tagArgs(path, ...FLAGS));
    expect(ran.code).toBe(1);
    expect(requests).toHaveLength(3);
    expect(ran.stdout).toContain("3 rows × 1 axis: 3 judged, 0 succeeded, 3 failed, 0 stale, 0 unrecorded, 0 refused");
    expect(Object.values(columns(".failure")).flat()).toEqual(
      Array.from({ length: 3 }, () => "error RateLimitError (attempts 1 of 3)"),
    );
    expect(runRecord()).toMatchObject({ refusal: null, totals: { claimed: 3, failed: 3, refused: 0 } });
  });

  it("adds up the passes before the refusal", async () => {
    oneAxis();
    let calls = 0;
    const requests = stubModel((request) => {
      calls += 1;
      return calls <= 2 ? answer(request) : failure(401);
    });
    const ran = await runCli(tagArgs(path, ...FLAGS));
    expect(ran.code).toBe(1);
    expect(requests).toHaveLength(3);
    expect(ran.stdout).toContain("3 rows × 1 axis: 2 judged, 2 succeeded, 0 failed, 0 stale, 0 unrecorded, 1 refused");
    expect(runRecord()).toMatchObject({
      refusal: "AuthenticationError",
      totals: { claimed: 3, succeeded: 2, refused: 1 },
    });
  });

  describe("after earlier results and failures", () => {
    const LIMIT = ["--batch", "2", "--concurrency", "1", "--max-attempts", "2"];
    let tags: Record<string, string[]>;
    let state: string;

    beforeEach(async () => {
      oneAxis();
      stubModel();
      expect((await runCli(tagArgs(path, ...LIMIT))).code).toBe(0);
      tags = columns("topic");
      stubModel(() => completion("not json"));
      expect((await runCli(tagArgs(path, ...LIMIT, "--rejudge", "all"))).code).toBe(1);
      // r1 alone fails again: the state file keeps the rows the input does not have.
      const threeRows = readText(path("in.csv"));
      writeFileSync(path("in.csv"), threeRows.split("\n").slice(0, 2).join("\n") + "\n");
      expect((await runCli(tagArgs(path, ...LIMIT))).code).toBe(1);
      writeFileSync(path("in.csv"), threeRows);
      state = readText(statePath);
    });

    it("keeps the results and the failures under new", async () => {
      const requests = stubModel(() => failure(401));
      const ran = await runCli(tagArgs(path, ...LIMIT));
      expect(ran.code).toBe(1);
      expect(requests).toHaveLength(1);
      expect(ran.stdout).toContain("2 refused, 0 claim errors, 1 at the attempt limit");
      expect(columns("topic")).toEqual(tags);
      expect(columns(".current")).toEqual({ r1: ["yes"], r2: ["yes"], r3: ["yes"] });
      const failures = columns(".failure");
      expect(failures.r1?.[0]).toContain("(attempts 2 of 2)");
      expect(failures.r2?.[0]).toContain("(attempts 1 of 2)");
      expect(failures.r3?.[0]).toContain("(attempts 1 of 2)");
    });

    it("leaves no failure under all for the rows it claimed, and the others as they were", async () => {
      writeFileSync(statePath, state);
      const requests = stubModel(() => failure(401));
      const ran = await runCli(tagArgs(path, ...LIMIT, "--rejudge", "all"));
      expect(ran.code).toBe(1);
      expect(requests).toHaveLength(1);
      expect(ran.stdout).toContain("2 refused, 0 claim errors, 0 at the attempt limit");
      expect(columns("topic")).toEqual(tags);
      expect(columns(".current")).toEqual({ r1: ["yes"], r2: ["yes"], r3: ["yes"] });
      const failures = columns(".failure");
      expect([failures.r1, failures.r2]).toEqual([[""], [""]]);
      expect(failures.r3?.[0]).toContain("(attempts 1 of 2)");
    });
  });
});

describe("the text stays out of what the run prints and writes", () => {
  const SECRET = "Zq7-secret-words";

  function everything(ran: { stdout: string; stderr: string }): string {
    const files = ["out.csv", "out.run.json", "out.state.jsonl"].filter((name) => existsSync(path(name)));
    return [ran.stdout, ran.stderr, ...files.map((name) => readText(path(name)))].join("\n");
  }

  beforeEach(() => {
    writeFileSync(
      path("in.csv"),
      csvOf([
        ["id", "review"],
        ["r1", `Good cake. ${SECRET}`],
        ["r2", `Slow waiter. ${SECRET}`],
      ]),
    );
  });

  it.each([
    ["a request that fails", () => failure(400)],
    ["an answer cut off", () => completion(`{"tags":[{"name":"Food","quote":"${SECRET}`)],
    [
      "an error from the network",
      () => {
        throw new Error(SECRET);
      },
    ],
  ])("after %s", async (_what, reply) => {
    stubModel(reply);
    const ran = await runCli(tagArgs(path));
    expect(ran.code).toBe(1);
    expect(everything(ran)).not.toContain(SECRET);
  });

  it("after a refused request whose message quotes the text, in the console too", async () => {
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    try {
      stubModel(
        () =>
          new Response(
            JSON.stringify({
              error: { message: `Incorrect API key, near "${SECRET}"`, type: "invalid_request_error" },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
      );
      const ran = await runCli(tagArgs(path));
      expect(ran.code).toBe(1);
      expect(ran.stderr).toContain("AuthenticationError");
      expect(everything(ran)).not.toContain(SECRET);
      const printed = JSON.stringify(
        spies.flatMap((spy) => spy.mock.calls),
        (_key, value: unknown) =>
          value instanceof Error ? `${value.name}: ${value.message} ${String(value.stack)}` : value,
      );
      expect(printed).not.toContain(SECRET);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("in an error about the CSV, the state file or an unexpected exception", async () => {
    writeFileSync(path("in.csv"), `${SECRET},${SECRET}\n`);
    const headerless = await runCli(tagArgs(path));
    expect(headerless.code).toBe(2);
    expect(everything(headerless)).not.toContain(SECRET);
    writeFileSync(path("in.csv"), `id,review\nr1,"${SECRET}\n`);
    expect(everything(await runCli(tagArgs(path)))).not.toContain(SECRET);
    writeFileSync(
      path("in.csv"),
      csvOf([
        ["id", "review"],
        ["r1", SECRET],
      ]),
    );
    writeFileSync(statePath, `${SECRET}\n`);
    const damaged = await runCli(tagArgs(path));
    expect(damaged.code).toBe(2);
    expect(damaged.stderr).not.toContain(SECRET);
    writeFileSync(statePath, "");
    const fs = hookedFs({
      before: (call) => {
        if (call === "rename") throw new Error(SECRET);
      },
    });
    stubModel();
    const unexpected = await runCli(tagArgs(path), { fs });
    expect(unexpected.code).toBe(1);
    expect(everything(unexpected)).not.toContain(SECRET);
  });
});
