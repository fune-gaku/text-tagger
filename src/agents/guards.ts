// Narrowing helpers for the values GraphAI hands to the agents: it does not check them against the
// agents' input schemas, so each agent checks what it uses.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/**
 * An array's length, if it is a whole number that can index it. Read once: a proxy can answer
 * anything, an object whose conversion to a number throws among others.
 */
export function readLength(value: readonly unknown[]): number | null {
  const length: unknown = value.length;
  return typeof length === "number" && Number.isSafeInteger(length) && length >= 0 ? length : null;
}

/**
 * The items of an array of at most max items, read once each by index up to its length: no
 * iterator runs (an array can carry its own), and a hole reads as undefined. null for anything else.
 */
export function readList(value: unknown, max: number = Number.MAX_SAFE_INTEGER): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const length = readLength(value);
  if (length === null || length > max) return null;
  const items: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const item: unknown = value[index];
    items.push(item);
  }
  return items;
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
