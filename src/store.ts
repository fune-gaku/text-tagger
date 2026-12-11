// The store: where the rows come from and where their results go. runTagging calls claim and
// write only. The rules a store follows to decide which rows need judging and how a result is
// kept are in rules.ts, so a store written elsewhere can follow the same ones.
import type { Violation } from "./agents/guards.ts";
import type { Span, Tag } from "./agents/substring.ts";

export type Rejudge = "new" | "all";

export type ClaimRequest = { axis: string; key: string; batch: number; rejudge: Rejudge; maxAttempts: number };

/** A row to judge: its text as sent, where the values are in it, and a new attempt id. */
export type ClaimedRow = { id: string; attempt: string; text: string; spans: Span[]; fingerprint: string };

export type WriteTarget = { axis: string; id: string; attempt: string };

/**
 * What one judgement came to. It never holds the text, the answer or an error's message: a failure
 * carries the kinds of violation and, for an error, only the error's class name.
 */
export type Outcome = {
  key: string;
  fingerprint: string;
  inputTokens: number;
  outputTokens: number;
  versions: Record<string, string>;
} & ({ kind: "success"; tags: Tag[] } | { kind: "failure"; violations: Violation[]; error?: string });

/** written: kept, and the attempt closed. stale: the attempt was no longer open. unrecorded: could not be kept. */
export type WriteStatus = "written" | "stale" | "unrecorded";

export interface Store {
  /**
   * Opens an attempt on up to batch rows that need judging (rules.ts) and returns them. A row tried
   * in this run is not returned again. Fewer than batch rows means there are no more for now.
   */
  claim(request: ClaimRequest): Promise<ClaimedRow[]>;
  /** Keeps the outcome if the attempt is still open, and closes it. */
  write(target: WriteTarget, outcome: Outcome): Promise<WriteStatus>;
}

/**
 * A store that can say how many of its rows have failed maxAttempts times with this key and their
 * current text (rules.ts isExhausted): after a run, such rows are still not done. It is not part of
 * Store, which runTagging calls: runTagging does not need it.
 */
export interface ExhaustedCounter {
  exhausted(axis: string, key: string, maxAttempts: number): Promise<number>;
}
