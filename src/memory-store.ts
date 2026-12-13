// A store that keeps everything in memory: for tests, for trying the package from code, and as a
// model for writing a store of your own. It follows the rules in rules.ts.
import { isPlainRecord, isRecord, readLength, readList } from "./agents/guards.ts";
import { type Entry, isExhausted, needsJudging, openAttempt, recordOutcome } from "./rules.ts";
import type { ClaimedRow, ExhaustedCounter, Store } from "./store.ts";
import { assembleText, fingerprint } from "./text.ts";

export type MemoryStore = Store &
  ExhaustedCounter & {
    /** Forgets which rows were tried in this run, as starting the command again would. */
    nextRun(): void;
    /** A copy of every record, by axis and row. */
    entries(): { axis: string; id: string; entry: Entry }[];
  };

type Row = Omit<ClaimedRow, "attempt">;

/**
 * Builds the store from records (one plain object per row) and the settings' input: the id column
 * and the text columns (the id column cannot be one of them: the id is kept and shown, the text is
 * not). Only data properties are read, so no getter runs. A record that lacks a column, repeats an
 * id or cannot be read throws, naming row numbers only.
 */
export async function createMemoryStore(
  records: readonly unknown[],
  input: { id: string; text: readonly string[] },
): Promise<MemoryStore> {
  const columns = readInput(input);
  const rows = await Promise.all(
    prepare(records, columns).map(async ({ id, values }): Promise<Row> => {
      const { text, spans } = assembleText(values, columns.text);
      return { id, text, spans, fingerprint: await fingerprint(text, spans) };
    }),
  );
  const byAxis = new Map<string, Map<string, Entry>>();
  const tried = new Set<string>();
  let attempts = 0;
  const entriesOf = (axis: string): Map<string, Entry> => {
    const found = byAxis.get(axis);
    if (found !== undefined) return found;
    const created = new Map<string, Entry>();
    byAxis.set(axis, created);
    return created;
  };

  return {
    claim(request) {
      const entries = entriesOf(request.axis);
      const claimed: ClaimedRow[] = [];
      for (const row of rows) {
        if (claimed.length >= request.batch) break;
        const mark = JSON.stringify([request.axis, row.id]);
        if (tried.has(mark)) continue;
        const entry = entries.get(row.id);
        if (!needsJudging(entry, request.key, row.fingerprint, request.rejudge, request.maxAttempts)) continue;
        attempts += 1;
        const attempt = String(attempts);
        entries.set(
          row.id,
          openAttempt(entry, { attempt, key: request.key, fingerprint: row.fingerprint }, request.rejudge),
        );
        tried.add(mark);
        claimed.push({ ...row, attempt, spans: row.spans.map((span) => ({ ...span })) });
      }
      return Promise.resolve(claimed);
    },
    write(target, outcome) {
      const entries = entriesOf(target.axis);
      const { entry, status } = recordOutcome(entries.get(target.id), target.attempt, outcome);
      if (entry !== undefined) entries.set(target.id, entry);
      return Promise.resolve(status);
    },
    nextRun() {
      tried.clear();
    },
    exhausted(axis, key, maxAttempts) {
      const entries = byAxis.get(axis);
      const count = rows.filter((row) => isExhausted(entries?.get(row.id), key, row.fingerprint, maxAttempts)).length;
      return Promise.resolve(count);
    },
    entries() {
      return [...byAxis].flatMap(([axis, entries]) =>
        [...entries].map(([id, entry]) => ({ axis, id, entry: copyEntry(entry) })),
      );
    },
  };
}

/** One plain copy of the input, read once, so the rows are checked and assembled with the same columns. */
function readInput(input: unknown): { id: string; text: string[] } {
  let copy: unknown;
  try {
    copy = structuredClone(input);
  } catch {
    throw new Error("createMemoryStore: the input cannot be read");
  }
  const id = isPlainRecord(copy) ? copy.id : undefined;
  const text = isPlainRecord(copy) ? copy.text : undefined;
  const columns = readList(text);
  if (
    typeof id !== "string" ||
    id === "" ||
    columns === null ||
    columns.length === 0 ||
    !columns.every((column): column is string => typeof column === "string")
  ) {
    throw new Error("createMemoryStore: the input must name an id column and one or more text columns");
  }
  if (columns.includes(id)) throw new Error("createMemoryStore: the id column cannot be a text column");
  return { id, text: columns };
}

function prepare(
  records: readonly unknown[],
  input: { id: string; text: readonly string[] },
): { id: string; values: Record<string, string> }[] {
  let count: number | null;
  try {
    count = Array.isArray(records) ? readLength(records) : null;
  } catch {
    count = null;
  }
  if (count === null) throw new Error("createMemoryStore: the records cannot be read");
  const problems: string[] = [];
  const firstRow = new Map<string, number>();
  const prepared: { id: string; values: Record<string, string> }[] = [];
  for (let index = 0; index < count; index += 1) {
    const row = String(index + 1);
    let isObject: boolean;
    let id: unknown;
    let pairs: (readonly [string, unknown])[] = [];
    try {
      // The row and its columns are read, and the row's kind decided, once, here. A getter on the
      // list or a proxy can throw (even when asked whether it is an array), and its message may
      // quote the text.
      const read: unknown = records[index];
      const object = isRecord(read) ? read : undefined;
      isObject = object !== undefined;
      if (object !== undefined) {
        id = own(object, input.id);
        pairs = input.text.map((column) => [column, own(object, column)] as const);
      }
    } catch {
      problems.push(`row ${row} cannot be read`);
      continue;
    }
    if (!isObject) {
      problems.push(`row ${row} is not an object`);
      continue;
    }
    let ok = true;
    if (typeof id !== "string" || id === "") {
      problems.push(`row ${row} has no id`);
      ok = false;
    } else {
      const first = firstRow.get(id);
      if (first === undefined) firstRow.set(id, index + 1);
      else {
        problems.push(`row ${row} repeats the id of row ${String(first)}`);
        ok = false;
      }
    }
    if (pairs.some(([, value]) => typeof value !== "string")) {
      problems.push(`row ${row} lacks a text column`);
      ok = false;
    }
    if (ok && typeof id === "string") {
      const values: Record<string, string> = Object.fromEntries(
        pairs.flatMap(([column, value]) => (typeof value === "string" ? [[column, value]] : [])),
      );
      prepared.push({ id, values });
    }
  }
  if (problems.length > 0) throw new Error(`createMemoryStore: ${problems.join("; ")}`);
  return prepared;
}

/** An own data property's value; undefined for a missing key or a getter, which is not run. */
function own(record: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

function copyEntry(entry: Entry): Entry {
  const copy: Entry = {};
  if (entry.open !== undefined) copy.open = { ...entry.open };
  if (entry.result !== undefined) {
    copy.result = {
      ...entry.result,
      tags: entry.result.tags.map((tag) => ({ name: tag.name, quotes: tag.quotes.map((span) => ({ ...span })) })),
    };
  }
  if (entry.failures !== undefined) copy.failures = { ...entry.failures };
  return copy;
}
