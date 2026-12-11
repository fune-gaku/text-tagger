// Narrowing helpers for the values GraphAI hands to the agents: it does not check them against the
// agents' input schemas, so each agent checks what it uses.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** A plain object: not a Map, a Date or another class's instance, whose entries are not its keys. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export type Violation = { kind: string; count: number };

/** Every kind of violation the box writes: the answer check, the quote check and a failed call. */
export const VIOLATION_KINDS: readonly string[] = ["parse", "shape", "choice", "quote", "error"];

/** Counts kinds in the order they first appear. */
export function countKinds(kinds: readonly string[]): Violation[] {
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => ({ kind, count }));
}

export const AUTHOR = "fune-gaku";
export const REPOSITORY = "https://github.com/fune-gaku/text-tagger";
export const LICENSE = "MIT";
