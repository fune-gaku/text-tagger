// The command's store and its state file: reading it back (and refusing a damaged one), the last
// line, appending through the queue, and what a failed write leaves.
import { readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDisk } from "../src/cli/disk.ts";
import { type FileStore, type StoreRow, StateFileError, openFileStore } from "../src/cli/file-store.ts";
import type { FileSystem } from "../src/cli/disk.ts";
import { type Outcome, assembleText, fingerprint } from "../src/index.ts";
import { failWith, hookedFs, workspace } from "./cli-fixtures.ts";

let folder: ReturnType<typeof workspace>;
let statePath: string;
let warnings: string[];

beforeEach(() => {
  folder = workspace();
  statePath = folder.path("out.state.jsonl");
  warnings = [];
});

afterEach(() => {
  folder.remove();
});

async function row(id: string, review: string): Promise<StoreRow> {
  const { text, spans } = assembleText({ review }, ["review"]);
  return { id, text, spans, fingerprint: await fingerprint(text, spans) };
}

async function rows(): Promise<StoreRow[]> {
  return [await row("r1", "Good cake."), await row("r2", "Slow service."), await row("r3", "Again.")];
}

async function open(
  fs: FileSystem = hookedFs(),
  given?: StoreRow[],
  warn: (line: string) => void = (line) => warnings.push(line),
): Promise<FileStore> {
  return openFileStore({
    disk: createDisk(fs),
    path: statePath,
    cutPrefix: folder.path("out.state"),
    rows: given ?? (await rows()),
    warn,
  });
}

const REQUEST = { axis: "topic", key: "k1", batch: 10, rejudge: "new", maxAttempts: 3 } as const;

function success(row: StoreRow, key = "k1"): Outcome {
  return {
    key,
    fingerprint: row.fingerprint,
    inputTokens: 1,
    outputTokens: 1,
    versions: { tool: "1" },
    kind: "success",
    tags: [{ name: "Food", quotes: [{ start: 8, end: 12 }] }],
  };
}

function failed(row: StoreRow, error?: string): Outcome {
  const outcome: Outcome = {
    key: "k1",
    fingerprint: row.fingerprint,
    inputTokens: 0,
    outputTokens: 0,
    versions: {},
    kind: "failure",
    violations: [{ kind: "error", count: 1 }],
  };
  if (error !== undefined) outcome.error = error;
  return outcome;
}

/** Claims every row on topic and writes a success for each; returns the store, closed. */
async function judgeAll(): Promise<void> {
  const store = await open();
  const claimed = await store.claim(REQUEST);
  const given = await rows();
  for (const each of claimed) {
    const match = given.find((candidate) => candidate.id === each.id);
    if (match === undefined) throw new Error("no row");
    expect(await store.write({ axis: "topic", id: each.id, attempt: each.attempt }, success(match))).toBe("written");
  }
  await store.close();
}

function lines(): string[] {
  return readFileSync(statePath, "utf8").split("\n");
}

describe("reading the state back", () => {
  it("rebuilds the records, so the next run claims nothing that is done", async () => {
    await judgeAll();
    const store = await open();
    expect(await store.claim(REQUEST)).toEqual([]);
    expect(store.entry("topic", "r1")?.result?.tags[0]?.name).toBe("Food");
    await store.close();
  });

  it("claims again an attempt left open for the current key and text", async () => {
    const store = await open();
    await store.claim({ ...REQUEST, batch: 1 });
    await store.close();
    const next = await open();
    expect((await next.claim(REQUEST)).map((each) => each.id)).toEqual(["r1", "r2", "r3"]);
    await next.close();
  });

  it("reads back a failure with the error class Error, kept for an exception it does not know", async () => {
    const store = await open();
    const [first] = await store.claim({ ...REQUEST, batch: 1 });
    const given = await rows();
    if (first === undefined || given[0] === undefined) throw new Error("no row");
    expect(await store.write({ axis: "topic", id: "r1", attempt: first.attempt }, failed(given[0], "Error"))).toBe(
      "written",
    );
    await store.close();
    const again = await open();
    expect(again.lastFailure("topic", "r1")).toEqual({ violations: [{ kind: "error", count: 1 }], error: "Error" });
    expect(again.entry("topic", "r1")?.failures).toEqual({ key: "k1", fingerprint: given[0].fingerprint, count: 1 });
    await again.close();
  });

  it("keeps the records of ids the input no longer has, and does not claim them", async () => {
    await judgeAll();
    const given = await rows();
    const store = await open(hookedFs(), given.slice(0, 1));
    expect(await store.claim({ ...REQUEST, rejudge: "all" })).toHaveLength(1);
    expect(store.entry("topic", "r2")?.result).toBeDefined();
    await store.close();
  });

  it("gives a row to one of two claims made at once on the same axis", async () => {
    const store = await open();
    const [first, second] = await Promise.all([
      store.claim({ ...REQUEST, batch: 1 }),
      store.claim({ ...REQUEST, batch: 1 }),
    ]);
    const ids = [...first, ...second].map((each) => each.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(lines().filter((line) => line.includes('"t":"open"'))).toHaveLength(2);
    await store.close();
  });

  it("agrees with the memory after axes wrote at once", async () => {
    const store = await open();
    const given = await rows();
    const claimed = [
      ...(await store.claim(REQUEST)).map((each) => ({ axis: "topic", each })),
      ...(await store.claim({ ...REQUEST, axis: "mood" })).map((each) => ({ axis: "mood", each })),
    ];
    const statuses = await Promise.all(
      claimed.map(({ axis, each }) => {
        const match = given.find((candidate) => candidate.id === each.id);
        if (match === undefined) throw new Error("no row");
        return store.write({ axis, id: each.id, attempt: each.attempt }, success(match));
      }),
    );
    expect(statuses).toEqual(Array(6).fill("written"));
    const before = ["topic", "mood"].flatMap((axis) => given.map((each) => store.entry(axis, each.id)));
    await store.close();
    // Every line is one whole event.
    for (const line of lines().filter((each) => each !== "")) expect((): unknown => JSON.parse(line)).not.toThrow();
    const again = await open();
    expect(["topic", "mood"].flatMap((axis) => given.map((each) => again.entry(axis, each.id)))).toEqual(before);
    await again.close();
  });
});

describe("opening the state file", () => {
  it.each([
    ["another file takes its name", "rename"],
    ["a symbolic link takes its name", "link"],
  ])("stops when %s while it is opened", async (_what, how) => {
    await judgeAll();
    const before = readFileSync(statePath, "utf8");
    const other = folder.path("other.jsonl");
    writeFileSync(other, "someone's\n");
    let swapped = false;
    const fs = hookedFs({
      before: (name, path) => {
        if (swapped || name !== "fstat" || path !== statePath) return;
        swapped = true;
        if (how === "rename") {
          renameSync(statePath, folder.path("moved.jsonl"));
          renameSync(other, statePath);
        } else {
          renameSync(statePath, folder.path("moved.jsonl"));
          symlinkSync(other, statePath);
        }
      },
    });
    const error = await open(fs).catch((caught: unknown) => caught);
    expect(swapped).toBe(true);
    expect(error).toBeInstanceOf(StateFileError);
    expect(error instanceof Error ? error.message : "").toBe(
      `the state file ${statePath} was changed while it was opened`,
    );
    expect(readFileSync(folder.path("moved.jsonl"), "utf8")).toBe(before);
    expect(readFileSync(how === "rename" ? statePath : other, "utf8")).toBe("someone's\n");
    if (how === "link") unlinkSync(statePath);
  });
});

describe("a damaged state file stops the run and is left as it was", () => {
  const event = (fields: Record<string, unknown>): string => JSON.stringify(fields);
  const open1 = {
    v: 2,
    t: "open",
    axis: "topic",
    id: "r1",
    attempt: "a1",
    rejudge: "new",
    key: "k1",
    fingerprint: "f1",
  };
  const write1 = (outcome: Record<string, unknown>): string =>
    event({ v: 2, t: "write", axis: "topic", id: "r1", attempt: "a1", outcome });
  const outcome = {
    key: "k1",
    fingerprint: "f1",
    inputTokens: 1,
    outputTokens: 1,
    versions: {},
    kind: "success",
    tags: [{ name: "Food", quotes: [{ start: 0, end: 4 }] }],
  };

  it.each([
    ["a line that is not JSON", ["{", event(open1)], 1, "cannot be read"],
    ["an unknown version", [event({ ...open1, v: 3 })], 1, "not an event"],
    ["an unknown key", [event({ ...open1, extra: 1 })], 1, "not an event"],
    ["an attempt id used twice", [event(open1), event(open1)], 2, "used twice"],
    ["a write for an attempt that is not open", [write1(outcome)], 1, "not open"],
    ["a write after its attempt was written (stale)", [event(open1), write1(outcome), write1(outcome)], 3, "not open"],
    [
      "a write whose key differs from its attempt's",
      [event(open1), write1({ ...outcome, key: "k2" })],
      2,
      "key or text",
    ],
    [
      "a negative position",
      [event(open1), write1({ ...outcome, tags: [{ name: "Food", quotes: [{ start: -1, end: 4 }] }] })],
      2,
      "not an event",
    ],
    [
      "start after end",
      [event(open1), write1({ ...outcome, tags: [{ name: "Food", quotes: [{ start: 5, end: 4 }] }] })],
      2,
      "not an event",
    ],
    ["rejudge of another value", [event({ ...open1, rejudge: "some" })], 1, "not an event"],
    ["a kind of another value", [event(open1), write1({ ...outcome, kind: "maybe" })], 2, "not an event"],
    ["a success without tags", [event(open1), write1({ ...outcome, tags: undefined })], 2, "not an event"],
    [
      "an error class it does not know",
      [
        event(open1),
        write1({
          ...outcome,
          kind: "failure",
          tags: undefined,
          violations: [{ kind: "error", count: 1 }],
          error: "MyError",
        }),
      ],
      2,
      "not an event",
    ],
    [
      "a violation counted 0 times",
      [
        event(open1),
        write1({ ...outcome, kind: "failure", tags: undefined, violations: [{ kind: "choice", count: 0 }] }),
      ],
      2,
      "not an event",
    ],
  ])("%s", async (_what, content, line, reason) => {
    const text = `${content.join("\n")}\n`;
    writeFileSync(statePath, text);
    const error = await open().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFileError);
    expect(error instanceof Error ? error.message : "").toContain(`line ${String(line)} (`);
    expect(error instanceof Error ? error.message : "").toContain(reason);
    expect(readFileSync(statePath, "utf8")).toBe(text);
  });

  it("a quote outside the current text of the row", async () => {
    const given = await rows();
    const first = given[0];
    if (first === undefined) throw new Error("no row");
    const open2 = { ...open1, fingerprint: first.fingerprint };
    const text = `${event(open2)}\n${write1({ ...outcome, fingerprint: first.fingerprint, tags: [{ name: "Food", quotes: [{ start: 0, end: 999 }] }] })}\n`;
    writeFileSync(statePath, text);
    await expect(open()).rejects.toThrow("a quote outside the row's text");
    expect(readFileSync(statePath, "utf8")).toBe(text);
  });
});

describe("the last line without a line break", () => {
  it("keeps a whole event that passes the checks, and adds the line break", async () => {
    await judgeAll();
    const text = readFileSync(statePath, "utf8");
    writeFileSync(statePath, text.slice(0, -1));
    const store = await open();
    expect(readFileSync(statePath, "utf8")).toBe(text);
    expect(warnings).toEqual([]);
    expect(await store.claim(REQUEST)).toEqual([]);
    await store.close();
  });

  it("stops on a whole event that fails the checks, and leaves the file", async () => {
    await judgeAll();
    const text = `${readFileSync(statePath, "utf8")}${JSON.stringify({ v: 9, t: "open" })}`;
    writeFileSync(statePath, text);
    await expect(open()).rejects.toThrow(StateFileError);
    expect(readFileSync(statePath, "utf8")).toBe(text);
  });

  it.each([
    ["an append cut off", (whole: string) => whole.slice(0, 30)],
    ["a line broken in the middle", (whole: string) => `${whole.slice(0, 20)}\u0000${whole.slice(21)}`],
    ["a whole event with something after it", (whole: string) => `${whole}garbage`],
  ])("moves %s to a file of its own, then cuts it off", async (_what, damage) => {
    await judgeAll();
    const text = readFileSync(statePath, "utf8");
    const kept = text.split("\n").slice(0, -2);
    const last = text.split("\n").at(-2) ?? "";
    const tail = damage(last);
    writeFileSync(statePath, `${kept.join("\n")}\n${tail}`);
    const store = await open();
    expect(readFileSync(statePath, "utf8")).toBe(`${kept.join("\n")}\n`);
    const cuts = readdirSync(folder.dir).filter((name) => name.endsWith(".cut"));
    expect(cuts).toHaveLength(1);
    expect(cuts[0]).toMatch(/^out\.state\.[0-9a-f-]{36}\.cut$/);
    expect(readFileSync(folder.path(cuts[0] ?? ""), "utf8")).toBe(tail);
    expect(warnings).toEqual([
      `text-tagger: the last line of the state file could not be read and was cut off; its ${String(Buffer.byteLength(tail))} bytes are in ${folder.path(cuts[0] ?? "")}`,
    ]);
    // The row whose write was cut off is claimed again.
    expect((await store.claim(REQUEST)).map((each) => each.id)).toEqual(["r3"]);
    await store.close();
  });

  it.each([
    ["the file cannot be made", "open"],
    ["the file takes no bytes", "write"],
    ["its folder cannot be synced", "syncDir"],
  ])("cuts nothing when %s", async (_what, call) => {
    await judgeAll();
    const text = `${readFileSync(statePath, "utf8")}{"v":2,"t":"op`;
    writeFileSync(statePath, text);
    const fs = hookedFs({
      before: (name, path) => {
        if (name === call && (path.endsWith(".cut") || (call === "syncDir" && warnings.length === 0 && cutStarted))) {
          throw failWith("EIO");
        }
        if (name === "open" && path.endsWith(".cut")) cutStarted = true;
      },
      writeLimit: (path) => (call === "write" && path.endsWith(".cut") ? 0 : undefined),
    });
    let cutStarted = false;
    const error = await open(fs).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFileError);
    expect(readFileSync(statePath, "utf8")).toBe(text);
    expect(readdirSync(folder.dir).filter((name) => name.endsWith(".cut"))).toEqual([]);
    expect(fs.calls.some(([name]) => name === "truncate")).toBe(false);
  });

  it("names what it wrote to the .cut file when that cannot be removed either", async () => {
    await judgeAll();
    const text = `${readFileSync(statePath, "utf8")}{"v":2,"t":"op`;
    writeFileSync(statePath, text);
    const fs = hookedFs({
      before: (name, path) => {
        if (name === "unlink" && path.endsWith(".cut")) throw failWith("EACCES");
      },
      writeLimit: (path) => (path.endsWith(".cut") ? 0 : undefined),
    });
    const error = await open(fs).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFileError);
    const cuts = readdirSync(folder.dir).filter((name) => name.endsWith(".cut"));
    expect(cuts).toHaveLength(1);
    expect(error instanceof Error ? error.message : "").toContain(
      `what was written to ${folder.path(cuts[0] ?? "")} could not be removed (EACCES): remove it by hand`,
    );
    expect(readFileSync(statePath, "utf8")).toBe(text);
  });
});

describe("appending", () => {
  it("writes an event in as many calls as it takes, and syncs after the last", async () => {
    const fs = hookedFs({ writeLimit: (path) => (path === statePath ? 7 : undefined) });
    const store = await open(fs);
    const [first] = await store.claim({ ...REQUEST, batch: 1 });
    expect(first?.id).toBe("r1");
    const calls = fs.calls.filter(([, path]) => path === statePath).map(([name]) => name);
    const writes = calls.filter((name) => name === "write").length;
    expect(writes).toBeGreaterThan(10);
    expect(calls.slice(-writes - 1)).toEqual([...Array<string>(writes).fill("write"), "sync"]);
    await store.close();
    expect(JSON.parse(lines()[0] ?? "")).toMatchObject({ t: "open", id: "r1" });
  });

  it("fails a write that takes no bytes, takes it back, and writes nothing more", async () => {
    let fail = false;
    const fs = hookedFs({ writeLimit: (path) => (fail && path === statePath ? 0 : undefined) });
    const store = await open(fs);
    const claimed = await store.claim(REQUEST);
    const size = readFileSync(statePath).length;
    fail = true;
    const given = await rows();
    const first = claimed[0];
    if (first === undefined || given[0] === undefined) throw new Error("no row");
    expect(await store.write({ axis: "topic", id: "r1", attempt: first.attempt }, success(given[0]))).toBe(
      "unrecorded",
    );
    fail = false;
    expect(store.failed).toBe(true);
    expect(store.rollbackFailed).toBe(false);
    expect(readFileSync(statePath).length).toBe(size);
    await expect(store.claim({ ...REQUEST, axis: "mood" })).rejects.toThrow();
    const second = claimed[1];
    if (second === undefined || given[1] === undefined) throw new Error("no row");
    expect(await store.write({ axis: "topic", id: "r2", attempt: second.attempt }, success(given[1]))).toBe(
      "unrecorded",
    );
    expect(readFileSync(statePath).length).toBe(size);
    expect(warnings[0]).toContain("cannot write the state file");
    await store.close();
  });

  it("takes back a write whose fsync failed, so the next run does not read it", async () => {
    let failSync = false;
    const fs = hookedFs({
      before: (name, path) => {
        if (failSync && name === "sync" && path === statePath) throw failWith("EIO");
      },
    });
    const store = await open(fs);
    const [first] = await store.claim({ ...REQUEST, batch: 1 });
    const given = await rows();
    if (first === undefined || given[0] === undefined) throw new Error("no row");
    const size = readFileSync(statePath).length;
    failSync = true;
    expect(await store.write({ axis: "topic", id: "r1", attempt: first.attempt }, success(given[0]))).toBe(
      "unrecorded",
    );
    failSync = false;
    expect(readFileSync(statePath).length).toBe(size);
    await store.close();
    const next = await open();
    expect((await next.claim(REQUEST)).map((each) => each.id)).toEqual(["r1", "r2", "r3"]);
    await next.close();
  });

  it("takes the write back before it says anything, so a warning that throws does not stop it", async () => {
    let failSync = false;
    const fs = hookedFs({
      before: (name, path) => {
        if (failSync && name === "sync" && path === statePath) {
          failSync = false;
          throw failWith("EIO");
        }
      },
    });
    const store = await open(fs, undefined, () => {
      throw new Error("made-up EPIPE");
    });
    // Only the append's fsync fails; the one after the cut back works.
    const [first] = await store.claim({ ...REQUEST, batch: 1 });
    const given = await rows();
    if (first === undefined || given[0] === undefined) throw new Error("no row");
    const size = readFileSync(statePath).length;
    failSync = true;
    await store.write({ axis: "topic", id: "r1", attempt: first.attempt }, success(given[0])).catch(() => "threw");
    failSync = false;
    expect(readFileSync(statePath).length).toBe(size);
    expect(store.rollbackFailed).toBe(false);
    await store.close();
  });

  it("says the lock is to stay when the write cannot be taken back either", async () => {
    let fail = false;
    const fs = hookedFs({
      before: (name, path) => {
        if (fail && (name === "sync" || name === "truncate") && path === statePath) throw failWith("EIO");
      },
    });
    const store = await open(fs);
    fail = true;
    await expect(store.claim(REQUEST)).rejects.toThrow();
    expect(store.rollbackFailed).toBe(true);
    expect(warnings.at(-1)).toContain("check its last line, then remove the lock and run again");
    await store.close();
  });

  it("writes stale for an attempt that is not open, and unrecorded for a key that is not its attempt's", async () => {
    const store = await open();
    const [first] = await store.claim({ ...REQUEST, batch: 1 });
    const given = await rows();
    if (first === undefined || given[0] === undefined) throw new Error("no row");
    const size = readFileSync(statePath).length;
    expect(await store.write({ axis: "topic", id: "r1", attempt: "other" }, success(given[0]))).toBe("stale");
    expect(await store.write({ axis: "topic", id: "r1", attempt: first.attempt }, success(given[0], "k9"))).toBe(
      "unrecorded",
    );
    expect(readFileSync(statePath).length).toBe(size);
    expect(store.failed).toBe(false);
    await store.close();
  });
});
