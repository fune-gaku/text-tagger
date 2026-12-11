import type { AgentFunction, AgentFunctionInfo } from "graphai";
import { AUTHOR, LICENSE, REPOSITORY, isArray } from "./guards.ts";

/**
 * The sha256 (hex) of JSON.stringify(parts). Keys are not sorted: the key stands for what is sent.
 * An undefined or null part throws, so a value left out never makes a different key in silence.
 */
export async function sha256OfParts(parts: readonly unknown[]): Promise<string> {
  parts.forEach((part, index) => {
    if (part === undefined || part === null) throw new Error(`sha256Agent: part ${String(index)} is missing`);
  });
  return sha256Hex(JSON.stringify(parts));
}

/** The sha256 (hex) of a string's UTF-8 bytes, with Web Crypto (in Node and in Deno). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const sha256AgentFunction: AgentFunction<Record<string, never>, { hash: string }, Record<string, unknown>> = async ({
  namedInputs,
}) => {
  const { parts } = namedInputs;
  if (!isArray(parts)) throw new Error("sha256Agent: parts must be an array");
  return { hash: await sha256OfParts(parts) };
};

export const sha256Agent: AgentFunctionInfo = {
  name: "sha256Agent",
  agent: sha256AgentFunction,
  mock: sha256AgentFunction,
  inputs: {
    type: "object",
    properties: { parts: { type: "array", description: "The values the key stands for, in a fixed order." } },
    required: ["parts"],
  },
  output: {
    type: "object",
    properties: { hash: { type: "string" } },
    required: ["hash"],
  },
  samples: [
    {
      inputs: { parts: ["openAIAgent", "a-model", 1] },
      params: {},
      result: { hash: "9e87c51c937f3953159e80cd60a139389502737e7864bb384186f4eaa39d0584" },
    },
  ],
  description: "The sha256 of a fixed-order list of values; a missing value throws.",
  category: ["text-tagger"],
  author: AUTHOR,
  repository: REPOSITORY,
  license: LICENSE,
};
