import type { AgentFunction, AgentFunctionInfo } from "graphai";
import type { Outcome, WriteTarget } from "../store.ts";
import { errorKind } from "./error-kind.ts";
import {
  AUTHOR,
  LICENSE,
  REPOSITORY,
  VIOLATION_KINDS,
  isPlainRecord,
  isRecord,
  readList,
  type Violation,
} from "./guards.ts";
import { storeFrom } from "./store-config.ts";
import type { Tag } from "./substring.ts";

/** One row's share of the totals: tagging.yaml adds them up with totalAgent. */
export type Tally = {
  claimed: 1;
  succeeded: number;
  failed: number;
  stale: number;
  unrecorded: number;
  inputTokens: number;
  outputTokens: number;
};

/**
 * What a judgement came to, built anew from the judge node's result. On an error that result holds
 * the error and its message, which may quote the text or the answer: only the error's class is
 * kept, and only when it is a known one (error-kind.ts).
 */
export function outcomeOf(
  judged: unknown,
  row: { key: string; fingerprint: string; versions: Record<string, string> },
): Outcome {
  // Each field is read once into a const, so what is checked is what is kept.
  const given = isRecord(judged) ? judged.result : undefined;
  const result = isRecord(given) ? given : undefined;
  const base = {
    key: row.key,
    fingerprint: row.fingerprint,
    inputTokens: tokens(result?.inputTokens),
    outputTokens: tokens(result?.outputTokens),
    versions: { ...row.versions },
  };
  if (result !== undefined) {
    const tags = readTags(result.tags);
    const violations = readViolations(result.violations);
    const ok = result.ok;
    if (ok === true && tags !== null && violations?.length === 0) return { ...base, kind: "success", tags };
    if (ok === false && violations !== null && violations.length > 0) {
      return { ...base, kind: "failure", violations };
    }
  }
  const failed = isRecord(judged) ? judged.onError : undefined;
  const onError = isRecord(failed) ? failed : undefined;
  const failure: Outcome = { ...base, kind: "failure", violations: [{ kind: "error", count: 1 }] };
  if (onError !== undefined) failure.error = errorKind(onError.error);
  return failure;
}

function tokens(value: unknown): number {
  return isWhole(value) ? value : 0;
}

/** A whole number, 0 or more. */
function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function readTags(value: unknown): Tag[] | null {
  const items = readList(value);
  if (items === null) return null;
  const tags: Tag[] = [];
  for (const tag of items) {
    if (!isRecord(tag)) return null;
    const { name, quotes: given } = tag;
    const spans = readList(given);
    if (typeof name !== "string" || spans === null) return null;
    const quotes: { start: number; end: number }[] = [];
    for (const span of spans) {
      if (!isRecord(span)) return null;
      const { start, end } = span;
      if (!isWhole(start) || !isWhole(end) || start > end) return null;
      quotes.push({ start, end });
    }
    tags.push({ name, quotes });
  }
  return tags;
}

function readViolations(value: unknown): Violation[] | null {
  const items = readList(value);
  if (items === null) return null;
  const violations: Violation[] = [];
  for (const item of items) {
    if (!isRecord(item)) return null;
    const { kind, count } = item;
    // Only the known kinds: a free string here would reach the store's records.
    if (typeof kind !== "string" || !VIOLATION_KINDS.includes(kind) || !isWhole(count) || count === 0) return null;
    violations.push({ kind, count });
  }
  return violations;
}

function readTarget(inputs: Record<string, unknown>): {
  target: WriteTarget;
  key: string;
  fingerprint: string;
  versions: Record<string, string>;
} | null {
  const { axis, id, attempt, key, fingerprint, versions } = inputs;
  if (
    typeof axis !== "string" ||
    typeof id !== "string" ||
    typeof attempt !== "string" ||
    typeof key !== "string" ||
    typeof fingerprint !== "string" ||
    !isPlainRecord(versions)
  ) {
    return null;
  }
  const entries = Object.entries(versions);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string")) return null;
  // fromEntries defines each key as its own property; an assignment would treat __proto__ as the prototype.
  const strings: Record<string, string> = Object.fromEntries(entries);
  return { target: { axis, id, attempt }, key, fingerprint, versions: strings };
}

/**
 * The target and the outcome, or nulls. A getter or a proxy in the inputs can throw, with a
 * message that may quote the text: that row is unrecorded, like any other input that cannot be used.
 */
function readRow(inputs: Record<string, unknown>): {
  read: ReturnType<typeof readTarget>;
  outcome: Outcome | null;
} {
  try {
    const read = readTarget(inputs);
    return { read, outcome: read === null ? null : outcomeOf(inputs.judged, read) };
  } catch {
    return { read: null, outcome: null };
  }
}

/**
 * Builds the outcome, hands it to the store and counts what happened. It never throws: a store
 * that throws or answers something else is unrecorded, and so is a malformed input.
 *
 * What reaches the store is built anew from checked values: no exception, message or error object,
 * only known violation kinds and error class names. The tag names are written as given. In
 * runTagging they are the axis's choices, as the answer check allows nothing else; a caller that
 * uses this agent in a graph of its own is the one who checks them.
 */
export async function writeRow(config: unknown, inputs: Record<string, unknown>): Promise<Tally> {
  const { read, outcome } = readRow(inputs);
  const tally: Tally = {
    claimed: 1,
    succeeded: 0,
    failed: 0,
    stale: 0,
    unrecorded: 0,
    inputTokens: outcome?.inputTokens ?? 0,
    outputTokens: outcome?.outputTokens ?? 0,
  };
  let status: unknown = "unrecorded";
  // Decided before the store is called; the store gets its own copies, so what it does to them
  // changes neither this nor the counts.
  const success = outcome?.kind === "success";
  if (read !== null && outcome !== null) {
    try {
      status = await storeFrom(config).write({ ...read.target }, structuredClone(outcome));
    } catch {
      status = "unrecorded";
    }
  }
  if (status === "written" && success) tally.succeeded = 1;
  else if (status === "written") tally.failed = 1;
  else if (status === "stale") tally.stale = 1;
  else tally.unrecorded = 1;
  return tally;
}

const storeWriteAgentFunction: AgentFunction<Record<string, never>, Tally, Record<string, unknown>, unknown> = async ({
  namedInputs,
  config,
}) => writeRow(config, namedInputs);

const TARGET = { axis: "topic", id: "r1", attempt: "1", key: "k1", fingerprint: "f1", versions: {} };

export const storeWriteAgent: AgentFunctionInfo = {
  name: "storeWriteAgent",
  agent: storeWriteAgentFunction,
  mock: storeWriteAgentFunction,
  inputs: {
    type: "object",
    properties: {
      axis: { type: "string" },
      id: { type: "string" },
      attempt: { type: "string" },
      key: { type: "string" },
      fingerprint: { type: "string" },
      judged: { type: "object", description: "The judge node's result: { result } or { onError }." },
      versions: { type: "object", description: "Versions to keep with the row's record." },
    },
    required: ["axis", "id", "attempt", "key", "fingerprint", "judged", "versions"],
  },
  output: {
    type: "object",
    properties: {
      claimed: { type: "integer" },
      succeeded: { type: "integer" },
      failed: { type: "integer" },
      stale: { type: "integer" },
      unrecorded: { type: "integer" },
      inputTokens: { type: "integer" },
      outputTokens: { type: "integer" },
    },
    required: ["claimed", "succeeded", "failed", "stale", "unrecorded", "inputTokens", "outputTokens"],
  },
  samples: [
    {
      inputs: {
        ...TARGET,
        judged: {
          result: {
            ok: true,
            tags: [{ name: "Food", quotes: [{ start: 8, end: 12 }] }],
            violations: [],
            inputTokens: 120,
            outputTokens: 15,
          },
        },
      },
      params: {},
      result: { claimed: 1, succeeded: 1, failed: 0, stale: 0, unrecorded: 0, inputTokens: 120, outputTokens: 15 },
    },
    {
      inputs: { ...TARGET, judged: { onError: { message: "the message is not kept", error: {} } } },
      params: {},
      result: { claimed: 1, succeeded: 0, failed: 1, stale: 0, unrecorded: 0, inputTokens: 0, outputTokens: 0 },
    },
  ],
  description: "Writes one row's outcome to the store in config and counts it; never throws.",
  category: ["text-tagger"],
  author: AUTHOR,
  repository: REPOSITORY,
  license: LICENSE,
};
