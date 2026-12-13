import { Ajv } from "ajv";
import type { AgentFunction, AgentFunctionInfo } from "graphai";
import { AUTHOR, LICENSE, REPOSITORY, countKinds, isRecord, type Violation } from "./guards.ts";

const CODE_BLOCK = /```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/;

/** The answer as JSON: the whole text, or else the first fenced code block. Never throws. */
export function readAnswer(text: string): { ok: true; value: unknown } | { ok: false } {
  const whole = tryParse(text.trim());
  if (whole.ok) return whole;
  const block = CODE_BLOCK.exec(text);
  if (block?.[1] !== undefined) return tryParse(block[1].trim());
  return { ok: false };
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    // The error's message quotes the answer, so it goes no further.
    return { ok: false };
  }
}

export type AnswerCheck = { data: unknown; violations: Violation[] };

/**
 * Reads an answer and checks it against the answer type's JSON Schema. A defect is a violation
 * (parse, choice for a value outside the list, shape for the rest), never an exception, and the
 * violations carry kinds and counts only, never values. data is null unless the answer is valid.
 */
export function checkAnswerSchema(text: string, schema: Record<string, unknown>): AnswerCheck {
  const answer = readAnswer(text);
  if (!answer.ok) return { data: null, violations: [{ kind: "parse", count: 1 }] };
  const validate = new Ajv({ strict: true, allErrors: true }).compile(schema);
  if (validate(answer.value)) return { data: answer.value, violations: [] };
  const kinds = (validate.errors ?? []).map((error) => (error.keyword === "enum" ? "choice" : "shape"));
  return { data: null, violations: countKinds(kinds.length > 0 ? kinds : ["shape"]) };
}

const answerCheckAgentFunction: AgentFunction<Record<string, never>, AnswerCheck, Record<string, unknown>> = async ({
  namedInputs,
}) => {
  const { text, schema } = namedInputs;
  if (typeof text !== "string" && text !== null) throw new Error("answerCheckAgent: text must be a string or null");
  if (!isRecord(schema)) throw new Error("answerCheckAgent: schema must be an object");
  // A refusal comes back with no text: the model gave no answer to read, so it is a parse violation.
  if (text === null) return Promise.resolve({ data: null, violations: [{ kind: "parse", count: 1 }] });
  return Promise.resolve(checkAnswerSchema(text, schema));
};

const SAMPLE_SCHEMA = {
  type: "object",
  properties: { tags: { type: "array", items: { $ref: "#/$defs/choice" } } },
  required: ["tags"],
  additionalProperties: false,
  $defs: { choice: { type: "string", enum: ["Food", "Service"] } },
};

export const answerCheckAgent: AgentFunctionInfo = {
  name: "answerCheckAgent",
  agent: answerCheckAgentFunction,
  mock: answerCheckAgentFunction,
  inputs: {
    type: "object",
    properties: {
      text: { type: ["string", "null"], description: "The model's answer; null when it gave none (a refusal)." },
      schema: { type: "object", description: "The answer type's JSON Schema." },
    },
    required: ["text", "schema"],
  },
  output: {
    type: "object",
    properties: {
      data: { description: "The answer, or null when it has a violation." },
      violations: { type: "array", items: { type: "object" } },
    },
    required: ["data", "violations"],
  },
  samples: [
    {
      inputs: { text: '{"tags":["Food"]}', schema: SAMPLE_SCHEMA },
      params: {},
      result: { data: { tags: ["Food"] }, violations: [] },
    },
    {
      inputs: { text: 'Here it is:\n```json\n{"tags": ["Price"]}\n```', schema: SAMPLE_SCHEMA },
      params: {},
      result: { data: null, violations: [{ kind: "choice", count: 1 }] },
    },
    {
      inputs: { text: "not json", schema: SAMPLE_SCHEMA },
      params: {},
      result: { data: null, violations: [{ kind: "parse", count: 1 }] },
    },
    {
      inputs: { text: null, schema: SAMPLE_SCHEMA },
      params: {},
      result: { data: null, violations: [{ kind: "parse", count: 1 }] },
    },
  ],
  description: "Reads an answer and checks it against its JSON Schema; defects come back as violations.",
  category: ["text-tagger"],
  author: AUTHOR,
  repository: REPOSITORY,
  license: LICENSE,
};
