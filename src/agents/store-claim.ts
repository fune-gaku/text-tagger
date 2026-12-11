import type { AgentFunction, AgentFunctionInfo } from "graphai";
import type { ClaimedRow, ClaimRequest } from "../store.ts";
import { AUTHOR, LICENSE, REPOSITORY, isRecord, readList } from "./guards.ts";
import { storeFrom } from "./store-config.ts";

export type Claimed = { rows: ClaimedRow[]; errors: number };

/**
 * Asks the store for up to batch rows and checks what comes back. A store that throws or returns
 * rows that are not well formed counts as one error and gives no rows (nothing is sent for the
 * axis), so a broken span never reaches the quote check. The rows are copied, field by field.
 */
export async function claimRows(config: unknown, request: ClaimRequest): Promise<Claimed> {
  try {
    const store = storeFrom(config);
    // The store gets its own copy of the request: what it does to it cannot change the limit the
    // rows are checked against. Reading the rows is inside the try too: a getter on what the store
    // returned may throw.
    const rows = readRows(await store.claim({ ...request }), request.batch);
    return rows === null ? { rows: [], errors: 1 } : { rows, errors: 0 };
  } catch {
    return { rows: [], errors: 1 };
  }
}

function readRows(found: unknown, batch: number): ClaimedRow[] | null {
  const items = readList(found, batch);
  if (items === null) return null;
  const rows: ClaimedRow[] = [];
  const ids = new Set<string>();
  for (const item of items) {
    if (!isRecord(item)) return null;
    const { id, attempt, text, spans, fingerprint } = item;
    if (!isFilled(id) || !isFilled(attempt) || !isFilled(fingerprint) || typeof text !== "string") return null;
    const spanItems = readList(spans);
    if (ids.has(id) || spanItems === null) return null;
    ids.add(id);
    const copied: { start: number; end: number }[] = [];
    for (const span of spanItems) {
      if (!isRecord(span)) return null;
      const { start, end } = span;
      if (!isIndex(start) || !isIndex(end) || start > end || end > text.length) return null;
      copied.push({ start, end });
    }
    rows.push({ id, attempt, text, spans: copied, fingerprint });
  }
  return rows;
}

function isFilled(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const REQUIRED = "storeClaimAgent: axis, key, batch, rejudge and maxAttempts are required";

function claimRequest(inputs: Record<string, unknown>): ClaimRequest {
  let read: Record<string, unknown>;
  try {
    // Each input is read once; a getter that throws gives the same fixed message, not its own.
    const { axis, key, batch, rejudge, maxAttempts } = inputs;
    read = { axis, key, batch, rejudge, maxAttempts };
  } catch {
    throw new Error(REQUIRED);
  }
  const { axis, key, batch, rejudge, maxAttempts } = read;
  if (
    !isFilled(axis) ||
    !isFilled(key) ||
    !isCount(batch) ||
    (rejudge !== "new" && rejudge !== "all") ||
    !isCount(maxAttempts)
  ) {
    throw new Error(REQUIRED);
  }
  return { axis, key, batch, rejudge, maxAttempts };
}

function isCount(value: unknown): value is number {
  return isIndex(value) && value > 0;
}

const storeClaimAgentFunction: AgentFunction<
  Record<string, never>,
  Claimed,
  Record<string, unknown>,
  unknown
> = async ({ namedInputs, config }) => claimRows(config, claimRequest(namedInputs));

export const storeClaimAgent: AgentFunctionInfo = {
  name: "storeClaimAgent",
  agent: storeClaimAgentFunction,
  mock: storeClaimAgentFunction,
  inputs: {
    type: "object",
    properties: {
      axis: { type: "string", description: "The axis id." },
      key: { type: "string", description: "The key of what is sent for the axis." },
      batch: { type: "integer", description: "At most this many rows." },
      rejudge: { enum: ["new", "all"] },
      maxAttempts: { type: "integer", description: "A row that failed this many times is not claimed with new." },
    },
    required: ["axis", "key", "batch", "rejudge", "maxAttempts"],
  },
  output: {
    type: "object",
    properties: {
      rows: { type: "array", items: { type: "object" } },
      errors: { type: "integer", description: "1 when the store failed or returned rows that are not well formed." },
    },
    required: ["rows", "errors"],
  },
  samples: [
    {
      inputs: { axis: "topic", key: "k1", batch: 20, rejudge: "new", maxAttempts: 3 },
      params: {},
      result: {
        rows: [
          { id: "r1", attempt: "1", text: "review: Good cake.", spans: [{ start: 8, end: 18 }], fingerprint: "f1" },
        ],
        errors: 0,
      },
    },
    {
      inputs: { axis: "topic", key: "k1", batch: 1, rejudge: "all", maxAttempts: 3 },
      params: {},
      result: {
        rows: [
          { id: "r1", attempt: "1", text: "review: Good cake.", spans: [{ start: 8, end: 18 }], fingerprint: "f1" },
        ],
        errors: 0,
      },
    },
  ],
  description: "Claims up to batch rows from the store in config, and checks them; a failing store counts as an error.",
  category: ["text-tagger"],
  author: AUTHOR,
  repository: REPOSITORY,
  license: LICENSE,
};
