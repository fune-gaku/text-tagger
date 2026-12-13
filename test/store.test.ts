// The parts a store is made of: the rules (rules.ts), the text and its fingerprint (text.ts), and
// the memory store that uses them (memory-store.ts).
import { describe, expect, it } from "vitest";
import {
  assembleText,
  createMemoryStore,
  fingerprint,
  isExhausted,
  needsJudging,
  openAttempt,
  recordOutcome,
  type Entry,
  type Outcome,
} from "../src/index.ts";

const TAGS = [{ name: "Food", quotes: [{ start: 0, end: 4 }] }];
const RESULT = { key: "k1", fingerprint: "f1", tags: TAGS };

/** An open attempt, by default for key k1 and text f1. */
function opened(
  attempt: string,
  key = "k1",
  fingerprint = "f1",
): { attempt: string; key: string; fingerprint: string } {
  return { attempt, key, fingerprint };
}

function outcome(kind: "success" | "failure", key = "k1", fingerprint = "f1"): Outcome {
  const base = { key, fingerprint, inputTokens: 1, outputTokens: 1, versions: {} };
  return kind === "success"
    ? { ...base, kind, tags: TAGS }
    : { ...base, kind, violations: [{ kind: "parse", count: 1 }] };
}

describe("needsJudging", () => {
  const failed = (count: number, key = "k1", fingerprint = "f1"): Entry => ({ failures: { key, fingerprint, count } });
  const CASES: [string, Entry | undefined, boolean, boolean][] = [
    // [the row, its record, new, all]
    ["not judged yet", undefined, true, true],
    ["judged, then its text changed", { result: { ...RESULT, fingerprint: "f0" } }, true, true],
    ["judged with another key", { result: { ...RESULT, key: "k0" } }, false, true],
    ["judged with this key and text", { result: RESULT }, false, true],
    ["failed once with this key and text", failed(1), true, true],
    ["failed maxAttempts times", failed(3), false, true],
    ["failed maxAttempts times beside an older success", { result: RESULT, ...failed(3) }, false, true],
    ["failed once beside an older success", { result: RESULT, ...failed(1) }, true, true],
    ["failed with another key only", failed(3, "k0"), true, true],
    ["failed with another text, judged with this one", { result: RESULT, ...failed(3, "k1", "f0") }, false, true],
    ["open for this key and text, never written", { open: opened("1") }, true, true],
    // A run that stopped while judging a row again with all: the next run with new takes it again.
    ["open for this key and text beside a success for this text", { open: opened("1"), result: RESULT }, true, true],
    [
      "open for another key beside a success for this text with that key",
      { open: opened("1", "k0"), result: { ...RESULT, key: "k0" } },
      false,
      true,
    ],
    [
      "open for another text beside a success for this one",
      { open: opened("1", "k1", "f0"), result: RESULT },
      false,
      true,
    ],
    // maxAttempts is checked first: lowering it on a later run stops the row, open or not.
    ["open for this key and text, failed maxAttempts times", { open: opened("1"), ...failed(3) }, false, true],
    [
      "open for this key and text, failed more than a lowered maxAttempts",
      { open: opened("1"), ...failed(2) },
      false,
      true,
    ],
  ];

  it.each(CASES)("%s: new %s, all %s", (what, entry, withNew, withAll) => {
    const maxAttempts = what.includes("lowered") ? 2 : 3;
    expect(needsJudging(entry, "k1", "f1", "new", maxAttempts)).toBe(withNew);
    expect(needsJudging(entry, "k1", "f1", "all", maxAttempts)).toBe(withAll);
  });

  it("agrees with isExhausted on a failing row", () => {
    for (const count of [0, 1, 2, 3, 4]) {
      const entry = count === 0 ? undefined : failed(count);
      expect(isExhausted(entry, "k1", "f1", 3)).toBe(count >= 3);
      expect(needsJudging(entry, "k1", "f1", "new", 3)).toBe(count < 3);
    }
    expect(isExhausted(failed(3), "k2", "f1", 3)).toBe(false);
    expect(isExhausted(failed(3), "k1", "f2", 3)).toBe(false);
  });
});

describe("openAttempt", () => {
  const entry: Entry = { open: opened("1"), result: RESULT, failures: { key: "k1", fingerprint: "f1", count: 2 } };

  it("opens the new attempt, with its key and text, and keeps the result and the failures with new", () => {
    expect(openAttempt(entry, opened("2", "k2", "f2"), "new")).toEqual({ ...entry, open: opened("2", "k2", "f2") });
  });

  it("counts the failures from 0 again with all", () => {
    expect(openAttempt(entry, opened("2"), "all")).toEqual({ open: opened("2"), result: RESULT });
  });

  it("opens an attempt on a row with no record", () => {
    expect(openAttempt(undefined, opened("1"), "new")).toEqual({ open: opened("1") });
  });

  it("keeps its own copy of what it was given", () => {
    const given = opened("3");
    const next = openAttempt(undefined, given, "new");
    given.key = "changed";
    expect(next.open).toEqual(opened("3"));
  });
});

describe("recordOutcome", () => {
  it.each([
    ["no attempt is open", { result: RESULT }],
    ["another attempt is open", { open: opened("2"), result: RESULT }],
    ["the row has no record", undefined],
  ])("is stale and changes nothing when %s", (_what, entry) => {
    const recorded = recordOutcome(entry, "1", outcome("success", "k9", "f9"));
    expect(recorded).toEqual({ entry, status: "stale" });
    expect(recorded.entry).toBe(entry);
  });

  it("replaces the result, clears the failures and closes the attempt on a success", () => {
    const entry: Entry = {
      open: opened("1"),
      result: { ...RESULT, key: "k0" },
      failures: { key: "k1", fingerprint: "f1", count: 2 },
    };
    expect(recordOutcome(entry, "1", outcome("success"))).toEqual({ entry: { result: RESULT }, status: "written" });
  });

  it("keeps the result and counts one more failure for the same key and text", () => {
    const entry: Entry = { open: opened("1"), result: RESULT, failures: { key: "k1", fingerprint: "f1", count: 2 } };
    expect(recordOutcome(entry, "1", outcome("failure"))).toEqual({
      entry: { result: RESULT, failures: { key: "k1", fingerprint: "f1", count: 3 } },
      status: "written",
    });
  });

  it.each([
    ["another key", "k2", "f1"],
    ["another text", "k1", "f2"],
  ])("starts the count at 1 for %s", (_what, key, fp) => {
    const entry: Entry = { open: opened("1"), failures: { key: "k1", fingerprint: "f1", count: 2 } };
    expect(recordOutcome(entry, "1", outcome("failure", key, fp))).toEqual({
      entry: { failures: { key, fingerprint: fp, count: 1 } },
      status: "written",
    });
  });
});

describe("assembleText", () => {
  it("writes one line per column and places each value", () => {
    const record = { title: "Lunch", review: "Good cake." };
    const { text, spans } = assembleText(record, ["title", "review"]);
    expect(text).toBe("title: Lunch\nreview: Good cake.");
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual(["Lunch", "Good cake."]);
  });

  it("leaves out a column that is empty or only white space", () => {
    const { text, spans } = assembleText({ a: "", b: " \n\t", c: "Cake." }, ["a", "b", "c"]);
    expect(text).toBe("c: Cake.");
    expect(spans).toEqual([{ start: 3, end: 8 }]);
  });

  it("turns CRLF and CR into LF and drops a byte order mark, and places the values after that", () => {
    const { text, spans } = assembleText({ a: "﻿one\r\ntwo\rthree", b: "four" }, ["a", "b"]);
    expect(text).toBe("a: one\ntwo\nthree\nb: four");
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual(["one\ntwo\nthree", "four"]);
  });

  it("keeps the columns in the order given, not the record's", () => {
    expect(assembleText({ b: "2", a: "1" }, ["a", "b"]).text).toBe("a: 1\nb: 2");
  });

  it("throws for a column the record lacks, including one only its prototype has", () => {
    expect(() => assembleText({ a: "1" }, ["a", "b"])).toThrow("a column is missing");
    expect(() => assembleText({ a: "1" }, ["a", "toString"])).toThrow("a column is missing");
  });
});

describe("fingerprint", () => {
  it("is the sha256 of the text and the spans as JSON, in hex", async () => {
    // sha256('["abc",[[0,3]]]'), worked out apart from the package.
    expect(await fingerprint("abc", [{ start: 0, end: 3 }])).toBe(
      "8de0717b73d1f4391365914feb4ed964febd2d232d2271122428a8cfef46404d",
    );
  });

  it("stays the same when only the line breaks or a byte order mark differ, and changes with the text", async () => {
    const of = async (value: string): Promise<string> => {
      const { text, spans } = assembleText({ review: value }, ["review"]);
      return fingerprint(text, spans);
    };
    const base = await of("Good\ncake.");
    expect(await of("Good\r\ncake.")).toBe(base);
    expect(await of("﻿Good\rcake.")).toBe(base);
    expect(await of("Good\ncake!")).not.toBe(base);
  });

  it("changes when a column is renamed", async () => {
    const of = async (record: Record<string, string>, columns: string[]): Promise<string> => {
      const { text, spans } = assembleText(record, columns);
      return fingerprint(text, spans);
    };
    expect(await of({ a: "x" }, ["a"])).not.toBe(await of({ b: "x" }, ["b"]));
  });

  it("changes when only the split into columns changes, the text being the same", async () => {
    const one = assembleText({ A: "x\nB: y", B: "" }, ["A", "B"]);
    const two = assembleText({ A: "x", B: "y" }, ["A", "B"]);
    expect(one.text).toBe(two.text);
    expect(await fingerprint(one.text, one.spans)).not.toBe(await fingerprint(two.text, two.spans));
  });
});

describe("createMemoryStore", () => {
  it("refuses the id column as a text column", async () => {
    await expect(createMemoryStore([{ id: "a", review: "x" }], { id: "id", text: ["review", "id"] })).rejects.toThrow(
      "the id column cannot be a text column",
    );
  });

  const INPUT = { id: "id", text: ["review"] };
  const SECRET = "SECRET03bdprivatevalue";
  const INHERITED: unknown = Object.create({ id: SECRET, review: SECRET });
  const GETTER = Object.defineProperty({ id: "a" }, "review", {
    enumerable: true,
    get: () => {
      throw new Error(SECRET);
    },
  });
  const THROWING_ROW: unknown[] = Object.defineProperty([], 0, {
    enumerable: true,
    get: () => {
      throw new Error(SECRET);
    },
  });
  const THROWING_LENGTH = new Proxy<unknown[]>([], {
    get: (target, key) => {
      if (key === "length") throw new Error(SECRET);
      const value: unknown = Reflect.get(target, key);
      return value;
    },
  });
  const ODD_LENGTH = new Proxy<unknown[]>([], {
    get: (target, key) => {
      if (key === "length") {
        return {
          valueOf: () => {
            throw new Error(SECRET);
          },
        };
      }
      const value: unknown = Reflect.get(target, key);
      return value;
    },
  });
  const THROWING = new Proxy(
    { id: "a", review: "b" },
    {
      getOwnPropertyDescriptor: () => {
        throw new Error(SECRET);
      },
    },
  );

  it.each([
    ["a row that is not an object", [SECRET], "row 1 is not an object"],
    ["a row with no id", [{ review: SECRET }], "row 1 has no id"],
    ["a row with an empty id", [{ id: "", review: SECRET }], "row 1 has no id"],
    [
      "a repeated id",
      [
        { id: SECRET, review: "a" },
        { id: "b", review: "b" },
        { id: SECRET, review: SECRET },
      ],
      "row 3 repeats the id of row 1",
    ],
    ["a row without the text column", [{ id: "a", text: SECRET }], "row 1 lacks a text column"],
    ["an id only the prototype has", [INHERITED], "row 1 has no id"],
    ["a text column that is a getter", [GETTER], "row 1 lacks a text column"],
    ["a row that throws when read", [THROWING], "row 1 cannot be read"],
    ["a list whose row is a getter", THROWING_ROW, "row 1 cannot be read"],
    ["a list whose length throws", THROWING_LENGTH, "the records cannot be read"],
    ["a list whose length is not a number", ODD_LENGTH, "the records cannot be read"],
  ])("refuses %s, naming the row and not its values", async (_what, records, message) => {
    const error = await createMemoryStore(records, INPUT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const text = error instanceof Error ? error.message : "";
    expect(text).toContain(message);
    expect(text).not.toContain(SECRET);
  });

  it("decides once that a row is an object, before it reads the columns", async () => {
    const { proxy, revoke } = Proxy.revocable(
      { id: "a", review: "The cake." },
      {
        getOwnPropertyDescriptor: (target, key) => {
          const found = Reflect.getOwnPropertyDescriptor(target, key);
          if (key === "review") revoke();
          return found;
        },
      },
    );
    const store = await createMemoryStore([proxy], INPUT);
    const claimed = await store.claim({ axis: "topic", key: "k", batch: 5, rejudge: "new", maxAttempts: 3 });
    expect(claimed.map((row) => row.text)).toEqual(["review: The cake."]);
  });

  it("reads the input once, and checks and assembles the rows with the same columns", async () => {
    let reads = 0;
    const input = Object.defineProperty({ id: "id", text: ["unused"] }, "text", {
      enumerable: true,
      get: () => {
        reads += 1;
        if (reads > 1) throw new Error(SECRET);
        return ["review"];
      },
    });
    const store = await createMemoryStore([{ id: "a", review: "The cake." }], input);
    const claimed = await store.claim({ axis: "topic", key: "k", batch: 5, rejudge: "new", maxAttempts: 3 });
    expect(claimed.map((row) => row.text)).toEqual(["review: The cake."]);
    expect(reads).toBe(1);
  });

  it.each([
    [
      "an input that throws when read",
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error(SECRET);
          },
        },
      ),
      "createMemoryStore: the input cannot be read",
    ],
    ["an input with no text columns", { id: "id", text: [] }, "createMemoryStore: the input must name"],
    ["text columns with a hole", { id: "id", text: Array<string>(1) }, "createMemoryStore: the input must name"],
    ["an input in a Map", new Map([["id", "id"]]), "createMemoryStore: the input must name"],
  ])("refuses %s with a fixed message", async (_what, input, message) => {
    const made: unknown = Reflect.apply(createMemoryStore, undefined, [[{ id: "a", review: "b" }], input]);
    const error = await Promise.resolve(made).catch((caught: unknown) => caught);
    expect(error instanceof Error ? error.message : "").toContain(message);
    expect(error instanceof Error ? error.message : "").not.toContain(SECRET);
  });

  it("lists every problem at once", async () => {
    const error = await createMemoryStore([{ review: "a" }, 1], INPUT).catch((caught: unknown) => caught);
    expect(error instanceof Error ? error.message : "").toBe(
      "createMemoryStore: row 1 has no id; row 2 is not an object",
    );
  });

  it("claims rows in the order given, at most batch, each with its text, places and fingerprint", async () => {
    const store = await createMemoryStore(
      ["a", "b", "c"].map((id) => ({ id, review: `Text ${id}.`, other: "not sent" })),
      INPUT,
    );
    const request = { axis: "topic", key: "k1", batch: 2, rejudge: "new", maxAttempts: 3 } as const;
    const first = await store.claim(request);
    expect(first.map((row) => [row.id, row.text, row.spans])).toEqual([
      ["a", "review: Text a.", [{ start: 8, end: 15 }]],
      ["b", "review: Text b.", [{ start: 8, end: 15 }]],
    ]);
    expect(first[0]?.fingerprint).toBe(await fingerprint("review: Text a.", [{ start: 8, end: 15 }]));
    expect(new Set(first.map((row) => row.attempt)).size).toBe(2);
    expect((await store.claim(request)).map((row) => row.id)).toEqual(["c"]);
    expect(await store.claim(request)).toEqual([]);
    expect(await store.claim({ ...request, axis: "mood" })).toHaveLength(2);
  });

  it("gives out copies, so changing what it returned changes nothing inside", async () => {
    const store = await createMemoryStore([{ id: "a", review: "Cake." }], INPUT);
    const [row] = await store.claim({ axis: "topic", key: "k1", batch: 1, rejudge: "new", maxAttempts: 3 });
    if (row === undefined) throw new Error("no row");
    await store.write(
      { axis: "topic", id: "a", attempt: row.attempt },
      { ...outcome("success"), fingerprint: row.fingerprint },
    );
    const [first] = store.entries();
    first?.entry.result?.tags.push({ name: "Price", quotes: [] });
    row.spans[0] = { start: 0, end: 0 };
    expect(store.entries()[0]?.entry.result?.tags).toEqual(TAGS);
    store.nextRun();
    const again = await store.claim({ axis: "topic", key: "k1", batch: 1, rejudge: "all", maxAttempts: 3 });
    expect(again[0]?.spans).toEqual([{ start: 8, end: 13 }]);
  });

  it("writes stale for an attempt that is not open, and leaves the record", async () => {
    const store = await createMemoryStore([{ id: "a", review: "Cake." }], INPUT);
    const request = { axis: "topic", key: "k1", batch: 1, rejudge: "all", maxAttempts: 3 } as const;
    const [old] = await store.claim(request);
    store.nextRun();
    const [current] = await store.claim(request);
    expect(await store.write({ axis: "topic", id: "a", attempt: old?.attempt ?? "" }, outcome("success"))).toBe(
      "stale",
    );
    expect(store.entries()[0]?.entry).toEqual({
      open: opened(current?.attempt ?? "", "k1", await fingerprint("review: Cake.", [{ start: 8, end: 13 }])),
    });
    expect(await store.write({ axis: "topic", id: "a", attempt: current?.attempt ?? "" }, outcome("success"))).toBe(
      "written",
    );
  });
});
