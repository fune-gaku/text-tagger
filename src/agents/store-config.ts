// The store reaches the store agents through GraphAI's config. What it returns is checked by the
// agents, so here it is only called.
import type { ClaimRequest, Outcome, WriteTarget } from "../store.ts";
import { isRecord } from "./guards.ts";

export type CalledStore = {
  claim(request: ClaimRequest): Promise<unknown>;
  write(target: WriteTarget, outcome: Outcome): Promise<unknown>;
};

export function storeFrom(config: unknown): CalledStore {
  const store = snapshotStore(isRecord(config) ? config.store : undefined);
  if (store === undefined) throw new Error("store agents: config.store must have claim and write");
  return store;
}

/**
 * Reads claim and write from a store once and returns a plain object that calls them on it, or
 * undefined if either is not a function. runTagging hands the agents this copy, so nothing reads
 * the caller's object again (a getter there runs once, while the input is checked).
 */
export function snapshotStore(store: unknown): CalledStore | undefined {
  if (!isRecord(store)) return undefined;
  const { claim, write } = store;
  if (typeof claim !== "function" || typeof write !== "function") return undefined;
  return {
    async claim(request) {
      const found: unknown = await Reflect.apply(claim, store, [request]);
      return found;
    },
    async write(target, outcome) {
      const status: unknown = await Reflect.apply(write, store, [target, outcome]);
      return status;
    },
  };
}
