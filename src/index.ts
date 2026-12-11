// The main entry. It reads no files and imports no Node modules (eslint.config.js), so it also runs
// in Deno: definitions, settings and graphs come in and go out as strings.
import { checkVersion, checkYaml, promptYaml } from "./graphs/generated.ts";

/**
 * The graphs as YAML text. prompt builds what is sent for one axis; check checks one answer.
 * checkVersion is check's version: pass it to prompt, which puts it in the key.
 */
export const graphs = Object.freeze({ prompt: promptYaml, check: checkYaml, checkVersion });

export { DEFINITION_FORMAT, definitionSchema, parseDefinition, parseSettings, settingsSchema } from "./definition.ts";
export type { Axis, Choice, Definition, Evidence, Issue, Method, Parsed, Settings } from "./definition.ts";
export { answerCheckAgent } from "./agents/answer-check.ts";
export { countAgent } from "./agents/count.ts";
export { renderAgent } from "./agents/render.ts";
export { sha256Agent } from "./agents/sha256.ts";
export { substringAgent } from "./agents/substring.ts";
export type { Span, Tag } from "./agents/substring.ts";
