// The output CSV's rows and the run record, from records made by hand: the columns for each
// evidence setting, the order of the tags, current, failure, and quotes left out when the text has
// changed. The run record holds no text, no definition texts and no column names.
import { describe, expect, it } from "vitest";
import type { LastFailure, StoreRow } from "../src/cli/file-store.ts";
import { type Records, outputRows, runRecord } from "../src/cli/output.ts";
import type { Entry, Refusal } from "../src/index.ts";
import { TOPIC_AXIS } from "./fixtures.ts";
import { DEFINITION, settingsWith } from "./tagging-fixtures.ts";

const ONE_AXIS = { ...DEFINITION, axes: [TOPIC_AXIS] };
const KEYS = new Map([["topic", "k-now"]]);
const ROW: StoreRow = {
  id: "r1",
  text: "review: Good cake, and the waiter smiled.",
  spans: [],
  fingerprint: "f-now",
};

function records(entry: Entry | undefined, last?: LastFailure): Records {
  return { entry: () => entry, lastFailure: () => last };
}

const RESULT = {
  key: "k-now",
  fingerprint: "f-now",
  tags: [
    { name: "Service", quotes: [{ start: 27, end: 33 }] },
    { name: "Gone", quotes: [] },
    { name: "Food", quotes: [{ start: 13, end: 17 }] },
  ],
};

describe("outputRows", () => {
  it("writes tags in the choices' order, unknown names after, quotes as positions, key and current", () => {
    expect(outputRows(ONE_AXIS, settingsWith(), KEYS, [ROW], records({ result: RESULT }))).toEqual([
      ["id", "topic", "topic.quotes", "topic.key", "topic.current", "topic.failure"],
      ["r1", "Food\nService\nGone", "Food [13,17]\nService [27,33]", "k-now", "yes", ""],
    ]);
  });

  it("writes the quoted text with evidence: text, and no quotes column with none", () => {
    const text = outputRows(ONE_AXIS, settingsWith({ evidence: "text" }), KEYS, [ROW], records({ result: RESULT }));
    expect(text[1]?.[2]).toBe("Food: cake\nService: waiter");
    const none = outputRows(ONE_AXIS, settingsWith({ evidence: "none" }), KEYS, [ROW], records({ result: RESULT }));
    expect(none[0]).toEqual(["id", "topic", "topic.key", "topic.current", "topic.failure"]);
  });

  it("leaves the quotes empty and says no when the text has changed since the result", () => {
    const changed = { ...ROW, fingerprint: "f-new" };
    for (const evidence of ["position", "text"] as const) {
      const rows = outputRows(ONE_AXIS, settingsWith({ evidence }), KEYS, [changed], records({ result: RESULT }));
      expect(rows[1]?.slice(2, 5)).toEqual(["", "k-now", "no"]);
    }
  });

  it("says no for an older key's result, and leaves current empty with no result", () => {
    const older = { result: { ...RESULT, key: "k-old" } };
    expect(outputRows(ONE_AXIS, settingsWith(), KEYS, [ROW], records(older))[1]?.slice(3, 5)).toEqual(["k-old", "no"]);
    expect(outputRows(ONE_AXIS, settingsWith(), KEYS, [ROW], records(undefined))[1]).toEqual([
      "r1",
      "",
      "",
      "",
      "",
      "",
    ]);
  });

  it("writes the failure left for the current key and text, with the error's class and the attempts", () => {
    const failures = { key: "k-now", fingerprint: "f-now", count: 2 };
    const last = {
      violations: [
        { kind: "quote" as const, count: 1 },
        { kind: "error" as const, count: 1 },
      ],
      error: "RateLimitError",
    };
    expect(outputRows(ONE_AXIS, settingsWith(), KEYS, [ROW], records({ failures }, last))[1]?.[5]).toBe(
      "quote, error RateLimitError (attempts 2 of 3)",
    );
    const other = { failures: { ...failures, key: "k-old" } };
    expect(outputRows(ONE_AXIS, settingsWith(), KEYS, [ROW], records(other, last))[1]?.[5]).toBe("");
  });
});

describe("runRecord", () => {
  const counts = {
    claimed: 1,
    succeeded: 1,
    failed: 0,
    stale: 0,
    unrecorded: 0,
    refused: 0,
    claimErrors: 0,
    inputTokens: 5,
    outputTokens: 2,
  };

  function record(refusal: Refusal | null, refused: number): unknown {
    const withRefused = { ...counts, claimed: counts.claimed + refused, refused };
    return JSON.parse(
      runRecord({
        version: "1.2.3",
        definition: ONE_AXIS,
        settings: settingsWith(),
        axes: [{ id: "topic", key: "k-now", exhausted: 0, ...withRefused }],
        totals: withRefused,
        refusal,
        versions: { graphai: "2.0.0" },
        rows: 1,
        planned: 1,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
      }),
    );
  }

  it("holds the refusal and the refused counts", () => {
    expect(record("AuthenticationError", 2)).toMatchObject({
      refusal: "AuthenticationError",
      totals: { claimed: 3, refused: 2 },
      axes: [{ id: "topic", claimed: 3, refused: 2 }],
    });
    expect(record(null, 0)).toMatchObject({ refusal: null, totals: { refused: 0 }, axes: [{ refused: 0 }] });
  });

  it("holds the settings without the input columns, and no definition texts", () => {
    const text = runRecord({
      version: "1.2.3",
      definition: ONE_AXIS,
      settings: settingsWith({ input: { id: "Secret id column", text: ["Secret text column"] } }),
      axes: [{ id: "topic", key: "k-now", exhausted: 0, ...counts }],
      totals: counts,
      refusal: null,
      versions: { graphai: "2.0.0" },
      rows: 1,
      planned: 1,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(JSON.parse(text)).toMatchObject({
      format: 1,
      tool: { name: "text-tagger", version: "1.2.3" },
      definition: { name: ONE_AXIS.name, version: ONE_AXIS.version },
      settings: { model: "a-model", batch: 20 },
    });
    expect(text).not.toContain("Secret");
    expect(text).not.toContain(TOPIC_AXIS.description);
    expect(text).not.toContain(TOPIC_AXIS.choices[0]?.description ?? "-");
  });
});
