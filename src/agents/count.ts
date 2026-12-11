import type { AgentFunction, AgentFunctionInfo } from "graphai";
import { AUTHOR, LICENSE, REPOSITORY, isArray, isRecord, type Violation } from "./guards.ts";

/** Adds up lists of violations by kind, in the order kinds first appear. ok when there are none. */
export function countViolations(lists: readonly (readonly Violation[])[]): { ok: boolean; violations: Violation[] } {
  const counts = new Map<string, number>();
  for (const list of lists) {
    for (const { kind, count } of list) counts.set(kind, (counts.get(kind) ?? 0) + count);
  }
  const violations = [...counts].map(([kind, count]) => ({ kind, count }));
  return { ok: violations.length === 0, violations };
}

function isViolations(value: unknown): value is Violation[] {
  return (
    isArray(value) &&
    value.every(
      (item) =>
        isRecord(item) &&
        typeof item.kind === "string" &&
        typeof item.count === "number" &&
        Number.isInteger(item.count) &&
        item.count > 0,
    )
  );
}

const countAgentFunction: AgentFunction<
  Record<string, never>,
  { ok: boolean; violations: Violation[] },
  Record<string, unknown>
> = async ({ namedInputs }) => {
  const { lists } = namedInputs;
  if (!isArray(lists) || !lists.every(isViolations)) throw new Error("countAgent: lists must be lists of violations");
  return Promise.resolve(countViolations(lists));
};

export const countAgent: AgentFunctionInfo = {
  name: "countAgent",
  agent: countAgentFunction,
  mock: countAgentFunction,
  inputs: {
    type: "object",
    properties: {
      lists: {
        type: "array",
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { kind: { type: "string" }, count: { type: "integer" } },
            required: ["kind", "count"],
          },
        },
      },
    },
    required: ["lists"],
  },
  output: {
    type: "object",
    properties: { ok: { type: "boolean" }, violations: { type: "array", items: { type: "object" } } },
    required: ["ok", "violations"],
  },
  samples: [
    {
      inputs: {
        lists: [
          [{ kind: "choice", count: 1 }],
          [
            { kind: "quote", count: 2 },
            { kind: "choice", count: 1 },
          ],
        ],
      },
      params: {},
      result: {
        ok: false,
        violations: [
          { kind: "choice", count: 2 },
          { kind: "quote", count: 2 },
        ],
      },
    },
    {
      inputs: { lists: [[], []] },
      params: {},
      result: { ok: true, violations: [] },
    },
  ],
  description: "Adds up lists of violations by kind.",
  category: ["text-tagger"],
  author: AUTHOR,
  repository: REPOSITORY,
  license: LICENSE,
};
