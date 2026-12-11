import type { AgentFunction, AgentFunctionInfo } from "graphai";
import { AUTHOR, LICENSE, REPOSITORY, countKinds, isArray, isRecord, type Violation } from "./guards.ts";
import { findQuote } from "./normalize.ts";

export type Span = { start: number; end: number };
export type Tag = { name: string; quotes: Span[] };
export type Quoted = { tags: Tag[]; violations: Violation[] };

/**
 * Finds each tag's quote inside the spans (the parts of the text that are values, not column
 * names), and merges tags of the same name. A quote that is empty or not found is a violation, and
 * then no tags come back at all. data is answerCheckAgent's data: null means there is nothing to do.
 * With quotes false (method A) nothing is matched and each name gets an empty list of quotes.
 */
export function quoteTags(text: string, spans: readonly Span[], data: unknown, quotes: boolean): Quoted {
  if (data === null) return { tags: [], violations: [] };
  const entries = isRecord(data) && isArray(data.tags) ? data.tags : null;
  if (entries === null) throw new Error("substringAgent: data must have a tags list");
  const merged = new Map<string, Span[]>();
  const violations: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.name !== "string") throw new Error("substringAgent: a tag has no name");
    const found = merged.get(entry.name) ?? [];
    merged.set(entry.name, found);
    if (!quotes) continue;
    const position = typeof entry.quote === "string" ? locate(text, spans, entry.quote) : null;
    if (position === null) {
      violations.push("quote");
    } else if (!found.some((span) => span.start === position.start && span.end === position.end)) {
      found.push(position);
    }
  }
  if (violations.length > 0) return { tags: [], violations: countKinds(violations) };
  return { tags: [...merged].map(([name, found]) => ({ name, quotes: found })), violations: [] };
}

function locate(text: string, spans: readonly Span[], quote: string): Span | null {
  for (const span of spans) {
    const position = findQuote(text, quote, span.start, span.end);
    if (position !== null) return position;
  }
  return null;
}

function isSpans(text: string, value: unknown): value is Span[] {
  return (
    isArray(value) &&
    value.every(
      (span) =>
        isRecord(span) &&
        Number.isInteger(span.start) &&
        Number.isInteger(span.end) &&
        typeof span.start === "number" &&
        typeof span.end === "number" &&
        span.start >= 0 &&
        span.start <= span.end &&
        span.end <= text.length,
    )
  );
}

const substringAgentFunction: AgentFunction<Record<string, never>, Quoted, Record<string, unknown>> = async ({
  namedInputs,
}) => {
  const { text, spans, data, quotes } = namedInputs;
  if (typeof text !== "string") throw new Error("substringAgent: text must be a string");
  if (!isSpans(text, spans)) throw new Error("substringAgent: spans must be ranges inside the text");
  if (typeof quotes !== "boolean") throw new Error("substringAgent: quotes must be true or false");
  return Promise.resolve(quoteTags(text, spans, data, quotes));
};

const SAMPLE_TEXT = "review: The ｶﾞﾄｰ was\nsweet.";

export const substringAgent: AgentFunctionInfo = {
  name: "substringAgent",
  agent: substringAgentFunction,
  mock: substringAgentFunction,
  inputs: {
    type: "object",
    properties: {
      text: { type: "string", description: "The text that was sent." },
      spans: {
        type: "array",
        description: "The parts of the text that are values: [start, end) in UTF-16 units.",
        items: {
          type: "object",
          properties: { start: { type: "integer" }, end: { type: "integer" } },
          required: ["start", "end"],
        },
      },
      data: { description: "answerCheckAgent's data: the answer, or null." },
      quotes: { type: "boolean", description: "Whether the answer quotes the text." },
    },
    required: ["text", "spans", "data", "quotes"],
  },
  output: {
    type: "object",
    properties: {
      tags: { type: "array", items: { type: "object" } },
      violations: { type: "array", items: { type: "object" } },
    },
    required: ["tags", "violations"],
  },
  samples: [
    {
      inputs: {
        text: SAMPLE_TEXT,
        spans: [{ start: 8, end: SAMPLE_TEXT.length }],
        data: { tags: [{ name: "Food", quote: "ガトー was sweet" }] },
        quotes: true,
      },
      params: {},
      result: { tags: [{ name: "Food", quotes: [{ start: 12, end: SAMPLE_TEXT.length - 1 }] }], violations: [] },
    },
    {
      inputs: {
        text: SAMPLE_TEXT,
        spans: [{ start: 8, end: SAMPLE_TEXT.length }],
        data: { tags: [{ name: "Food", quote: "review" }] },
        quotes: true,
      },
      params: {},
      result: { tags: [], violations: [{ kind: "quote", count: 1 }] },
    },
    {
      inputs: { text: SAMPLE_TEXT, spans: [], data: null, quotes: true },
      params: {},
      result: { tags: [], violations: [] },
    },
  ],
  description: "Finds each tag's quote inside the value spans of the text and merges tags of the same name.",
  category: ["text-tagger"],
  author: AUTHOR,
  repository: REPOSITORY,
  license: LICENSE,
};
