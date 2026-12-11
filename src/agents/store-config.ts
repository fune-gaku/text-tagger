// The store reaches the store agents through GraphAI's config. What it returns is checked by the
// agents, so here it is only called.
import type { ClaimRequest, Outcome, WriteTarget } from "../store.ts";
import { isRecord } from "./guards.ts";

export type CalledStore = {
  claim(request: ClaimRequest): Promise<unknown>;
  write(target: WriteTarget, outcome: Outcome): Promise<unknown>;
};

export function storeFrom(config: unknown): CalledStore {
  const store = isRecord(config) ? config.store : undefined;
  if (isRecord(store)) {
    const { claim, write } = store;
    if (typeof claim === "function" && typeof write === "function") {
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
  }
  throw new Error("store agents: config.store must have claim and write");
}
