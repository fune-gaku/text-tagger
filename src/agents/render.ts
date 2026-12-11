import type { AgentFunction, AgentFunctionInfo } from "graphai";
import { AUTHOR, LICENSE, REPOSITORY, isRecord } from "./guards.ts";

const PLACEHOLDER = /\$\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/**
 * Replaces each ${name} in the template with values[name], in one pass: text inside a value
 * ($&, $$, ${other}) stays as it is. A name with no value throws rather than becoming empty.
 */
export function render(template: string, values: Record<string, unknown>): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (typeof value !== "string") throw new Error(`renderAgent: no string value for \${${name}}`);
    return value;
  });
}

const renderAgentFunction: AgentFunction<Record<string, never>, string, Record<string, unknown>> = async ({
  namedInputs,
}) => {
  const { template, values } = namedInputs;
  if (typeof template !== "string") throw new Error("renderAgent: template must be a string");
  if (!isRecord(values)) throw new Error("renderAgent: values must be an object");
  return Promise.resolve(render(template, values));
};

export const renderAgent: AgentFunctionInfo = {
  name: "renderAgent",
  agent: renderAgentFunction,
  mock: renderAgentFunction,
  inputs: {
    type: "object",
    properties: {
      template: { type: "string", description: "Text with ${name} placeholders." },
      values: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "The text for each placeholder.",
      },
    },
    required: ["template", "values"],
  },
  output: { type: "string" },
  samples: [
    {
      inputs: { template: "- ${name}: ${description}", values: { name: "Food", description: "What was eaten." } },
      params: {},
      result: "- Food: What was eaten.",
    },
    {
      inputs: { template: "Text:\n${text}", values: { text: "costs $& and ${name}" } },
      params: {},
      result: "Text:\ncosts $& and ${name}",
    },
  ],
  description: "Fills ${name} placeholders in one pass; a missing value throws.",
  category: ["text-tagger"],
  author: AUTHOR,
  repository: REPOSITORY,
  license: LICENSE,
};
