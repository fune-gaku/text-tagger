// The main entry. It reads no files and imports no Node modules (eslint.config.js), so it also runs
// in Deno: definitions and settings come in as strings or data, and the graphs are built in.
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
export type { Span, Tag } from "./agents/substring.ts";
export type { Violation } from "./agents/guards.ts";
export type { Refusal } from "./agents/error-kind.ts";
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
