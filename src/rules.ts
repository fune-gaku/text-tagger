// The rules a store follows, as plain functions on one row's record for one axis: whether the row
// needs judging, and how an outcome changes the record. The memory store uses them, and so can any
// other store.
import type { Tag } from "./agents/substring.ts";
import type { Outcome, Rejudge } from "./store.ts";

/** One row's record for one axis. */
export type Entry = {
  /** The attempt that is open, if any. */
  open?: string;
  /** The last success. */
  result?: { key: string; fingerprint: string; tags: Tag[] };
  /** The failures since the last success, for one key and text. */
  failures?: { key: string; fingerprint: string; count: number };
};

/** Whether the row has failed maxAttempts times with this key and text. Such a row is not claimed with new. */
export function isExhausted(entry: Entry | undefined, key: string, fingerprint: string, maxAttempts: number): boolean {
  const failures = entry?.failures;
  return (
    failures !== undefined &&
    failures.key === key &&
    failures.fingerprint === fingerprint &&
    failures.count >= maxAttempts
  );
}

/**
 * Whether the row needs judging. all: always (once a run; the store keeps track of that).
 * new: a row that failed with this key and text is tried again until maxAttempts, even when an
 * older success is kept; otherwise a success for this text (with any key) is enough.
 */
export function needsJudging(
  entry: Entry | undefined,
  key: string,
  fingerprint: string,
  rejudge: Rejudge,
  maxAttempts: number,
): boolean {
  if (rejudge === "all") return true;
  const failures = entry?.failures;
  if (failures !== undefined && failures.key === key && failures.fingerprint === fingerprint) {
    return !isExhausted(entry, key, fingerprint, maxAttempts);
  }
  return entry?.result?.fingerprint !== fingerprint;
}

/** Opens a new attempt; an attempt that was open becomes stale. all counts the failures from 0 again. */
export function openAttempt(entry: Entry | undefined, attempt: string, rejudge: Rejudge): Entry {
  const next: Entry = { open: attempt };
  if (entry?.result !== undefined) next.result = entry.result;
  if (entry?.failures !== undefined && rejudge === "new") next.failures = entry.failures;
  return next;
}

/**
 * Applies an outcome to the record when its attempt is the open one, and closes the attempt;
 * otherwise the record is left as it is and the write is stale. A success replaces the result and
 * clears the failures; a failure keeps the result and counts one more for its key and text.
 */
export function recordOutcome(
  entry: Entry | undefined,
  attempt: string,
  outcome: Outcome,
): { entry: Entry | undefined; status: "written" | "stale" } {
  if (entry?.open === undefined || entry.open !== attempt) return { entry, status: "stale" };
  if (outcome.kind === "success") {
    return {
      entry: { result: { key: outcome.key, fingerprint: outcome.fingerprint, tags: outcome.tags } },
      status: "written",
    };
  }
  const before = entry.failures;
  const same = before !== undefined && before.key === outcome.key && before.fingerprint === outcome.fingerprint;
  const next: Entry = {
    failures: { key: outcome.key, fingerprint: outcome.fingerprint, count: same ? before.count + 1 : 1 },
  };
  if (entry.result !== undefined) next.result = entry.result;
  return { entry: next, status: "written" };
}
