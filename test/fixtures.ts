// Shared by the graph tests: a made-up definition (restaurant reviews), the agents the graphs use,
// and helpers that run the shipped graphs with real GraphAI.
import { arrayJoinAgent, copyAgent, lookupDictionaryAgent, mapAgent, mergeObjectAgent } from "@graphai/vanilla";
import { GraphAI, type AgentFunctionInfoDictionary, type GraphData, type ResultData } from "graphai";
import { parse } from "yaml";
import { z } from "zod";
import { answerCheckAgent } from "../src/agents/answer-check.ts";
import { countAgent } from "../src/agents/count.ts";
import { renderAgent } from "../src/agents/render.ts";
import { sha256Agent } from "../src/agents/sha256.ts";
import { substringAgent } from "../src/agents/substring.ts";
import { checkVersion, checkYaml, promptYaml, taggingYaml } from "../src/graphs/generated.ts";

/** The shipped graphs as YAML text, and check's version (prompt puts it in the key). */
export const graphs = { prompt: promptYaml, check: checkYaml, tagging: taggingYaml, checkVersion };

export const AGENTS: AgentFunctionInfoDictionary = {
  arrayJoinAgent,
  copyAgent,
  lookupDictionaryAgent,
  mapAgent,
  mergeObjectAgent,
  answerCheckAgent,
  countAgent,
  renderAgent,
  sha256Agent,
  substringAgent,
};

export const TOPIC_AXIS = {
  id: "topic",
  label: "Topic",
  description: "What the review is about.",
  choices: [
    { name: "Food", description: "What was eaten or drunk, and how it tasted." },
    { name: "Service", description: "How the staff acted." },
    { name: "Price", description: "What it cost, and whether it was worth it." },
  ],
};

export const PROMPT_INPUTS = {
  axis: TOPIC_AXIS,
  method: "bprime",
  agent: "openAIAgent",
  model: "a-model",
  checkVersion: graphs.checkVersion,
};

const AnswerType = z.object({
  name: z.string(),
  strict: z.literal(true),
  schema: z.record(z.string(), z.unknown()),
});
const PromptResult = z.object({
  system: z.string(),
  user: z.string(),
  answerType: AnswerType,
  quotes: z.boolean(),
  key: z.string().regex(/^[0-9a-f]{64}$/),
});
const CheckResult = z.object({
  ok: z.boolean(),
  tags: z.array(z.object({ name: z.string(), quotes: z.array(z.object({ start: z.number(), end: z.number() })) })),
  violations: z.array(z.object({ kind: z.string(), count: z.number() })),
});
export type PromptResult = z.infer<typeof PromptResult>;
export type CheckResult = z.infer<typeof CheckResult>;

function isGraphData(value: unknown): value is GraphData {
  return typeof value === "object" && value !== null && "nodes" in value;
}

export function graphData(yaml: string): GraphData {
  const data: unknown = parse(yaml);
  if (!isGraphData(data)) throw new Error("not a graph");
  return data;
}

async function run(yaml: string, inputs: Record<string, ResultData>): Promise<unknown> {
  const graph = new GraphAI(graphData(yaml), AGENTS);
  for (const [name, value] of Object.entries(inputs)) graph.injectValue(name, value);
  const results = await graph.run();
  return results.result;
}

export async function runPrompt(inputs: Record<string, ResultData>, yaml = graphs.prompt): Promise<PromptResult> {
  return PromptResult.parse(await run(yaml, inputs));
}

export async function runCheck(inputs: Record<string, ResultData>): Promise<CheckResult> {
  return CheckResult.parse(await run(graphs.check, inputs));
}
