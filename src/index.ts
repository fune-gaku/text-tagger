// The main entry. It reads no files and imports no Node modules (eslint.config.js), so it also runs
// in Deno: definitions, settings and graphs come in and go out as strings.
import { checkVersion, checkYaml, promptYaml, taggingYaml } from "./graphs/generated.ts";

/**
 * The graphs as YAML text. prompt builds what is sent for one axis; check checks one answer;
 * tagging runs one pass with both (runTagging runs it). checkVersion is check's version: pass it
 * to prompt, which puts it in the key.
 */
export const graphs = Object.freeze({ prompt: promptYaml, check: checkYaml, tagging: taggingYaml, checkVersion });

export {
  DEFINITION_FORMAT,
  checkDefinition,
  checkSettings,
  definitionSchema,
  parseDefinition,
  parseSettings,
  settingsSchema,
} from "./definition.ts";
export type {
  Axis,
  Choice,
  Definition,
  Evidence,
  Issue,
  Method,
  Parsed,
  Settings,
  SettingsOverrides,
} from "./definition.ts";
export { answerCheckAgent } from "./agents/answer-check.ts";
export { countAgent } from "./agents/count.ts";
export { renderAgent } from "./agents/render.ts";
export { sha256Agent } from "./agents/sha256.ts";
export { substringAgent } from "./agents/substring.ts";
export type { Span, Tag } from "./agents/substring.ts";
export type { Violation } from "./agents/guards.ts";
export type { Refusal } from "./agents/error-kind.ts";
export { storeClaimAgent } from "./agents/store-claim.ts";
export { storeWriteAgent } from "./agents/store-write.ts";
export { OPENAI_BASE_URL, TaggingError, checkAnswer, preparePrompts, runTagging } from "./run.ts";
export type { AnswerChecked, AxisSummary, Counts, PreparedPrompt, TaggingOptions, TaggingSummary } from "./run.ts";
export type {
  ClaimRequest,
  ClaimedRow,
  ExhaustedCounter,
  Outcome,
  Rejudge,
  Store,
  WriteStatus,
  WriteTarget,
} from "./store.ts";
export { isExhausted, needsJudging, openAttempt, recordOutcome } from "./rules.ts";
export type { Entry, OpenAttempt } from "./rules.ts";
export { assembleText, fingerprint } from "./text.ts";
export { createMemoryStore } from "./memory-store.ts";
export type { MemoryStore } from "./memory-store.ts";
