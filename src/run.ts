// The entry for one pass: each axis of the definition, one batch of rows from the store.
import {
  arrayJoinAgent,
  copyAgent,
  lookupDictionaryAgent,
  mapAgent,
  mergeObjectAgent,
  nestedAgent,
  totalAgent,
} from "@graphai/vanilla";
import {
  GraphAI,
  GraphAILogger,
  type AgentFunction,
  type AgentFunctionInfo,
  type AgentFunctionInfoDictionary,
  type GraphData,
} from "graphai";
import { parse } from "yaml";
import { answerCheckAgent } from "./agents/answer-check.ts";
import { countAgent } from "./agents/count.ts";
import { type Refusal, RefusedError, errorKind, refusalOf } from "./agents/error-kind.ts";
import { type Violation, isPlainRecord, isRecord } from "./agents/guards.ts";
import { renderAgent } from "./agents/render.ts";
import { sha256Agent } from "./agents/sha256.ts";
import { storeClaimAgent } from "./agents/store-claim.ts";
import { type CalledStore, snapshotStore } from "./agents/store-config.ts";
import { readTags, readViolations, storeWriteAgent } from "./agents/store-write.ts";
import { type Span, type Tag, substringAgent } from "./agents/substring.ts";
import { checkDefinition, checkSettings, type Definition, type Issue, type Settings } from "./definition.ts";
import { checkVersion, checkYaml, promptYaml, taggingYaml } from "./graphs/generated.ts";
import type { Store } from "./store.ts";

/** Where openAIAgent sends: fixed, so OPENAI_BASE_URL cannot move the text elsewhere with the same key. */
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** Room in the task queue for the short nodes (rendering, checking, the store) beside the LLM calls. */
const OTHER_TASKS = 8;

export type Counts = {
  claimed: number;
  succeeded: number;
  failed: number;
  stale: number;
  unrecorded: number;
  /**
   * Claimed but not judged, as the API refused a request in this pass (TaggingSummary.refusal): the
   * refused ones, and the ones not sent after it. Nothing is written for them; their attempts stay open.
   */
  refused: number;
  claimErrors: number;
  inputTokens: number;
  outputTokens: number;
};

export type AxisSummary = { axis: string; key: string } & Counts;

/**
 * One pass's counts. hasWork: some axis claimed a full batch, so calling again may find more; it is
 * false when the API refused a request, whatever was claimed. refusal: the kind of the first request
 * the API refused in this pass (HTTP 401, 403 or 404, or a 429 for credits or a spend or usage
 * limit), after which nothing more was sent; null if none was. A false hasWork does not mean the
 * work is done: check refusal first.
 * The counts are this pass's only: add up every pass of a run, and ask the store about rows that
 * reached maxAttempts in an earlier run (rules.ts isExhausted), to tell whether everything is done.
 */
export type TaggingSummary = { hasWork: boolean; refusal: Refusal | null; axes: AxisSummary[]; totals: Counts };

export type TaggingOptions = {
  /** The agent that sends to the LLM, registered under its name. Only openAIAgent for now. */
  agents: { openAIAgent: AgentFunctionInfo };
  store: Store;
  apiKey?: string;
  /** Versions to keep with each row's record, such as the installed packages'. */
  versions?: Record<string, string>;
};

/** Thrown when the input is wrong (issues says what and where), or when the graph stops. */
export class TaggingError extends Error {
  readonly issues: Issue[];
  constructor(message: string, issues: Issue[] = []) {
    super(message);
    this.name = "TaggingError";
    this.issues = issues;
  }
}

const COUNT_KEYS = [
  "claimed",
  "succeeded",
  "failed",
  "stale",
  "unrecorded",
  "refused",
  "claimErrors",
  "inputTokens",
  "outputTokens",
] as const;

/**
 * Runs one pass. Everything is checked before the store is called. The package's nodes send the
 * text to the LLM and nowhere else: not to a log, not to an exception's message, not to the
 * store's write. The send agent and its SDK are outside that: the openai SDK, for one, logs the
 * details of requests and answers when OPENAI_LOG=debug.
 *
 * When the send agent throws what the API throws for HTTP 401, 403 or 404, or for a 429 for credits
 * or a spend or usage limit (error-kind.ts refusalOf), the pass sends nothing more: requests on their
 * way are waited for, and the rows still to be sent fail without a request. Neither the refused rows
 * nor those are written (their attempts stay open, and no failure is counted), and the summary names
 * the refusal.
 *
 * GraphAI logs a failing node's inputs, which hold the text, so this sets GraphAI's logger, for the
 * whole process, to one that writes nothing, and does not set it back (GraphAI cannot say what it
 * was). Other GraphAI graphs in the same process then log nothing either. Do not set GraphAI's
 * logger while this runs: an error in that time would log the text.
 */
export async function runTagging(
  definition: Definition,
  settings: Settings,
  options: TaggingOptions,
): Promise<TaggingSummary> {
  const checked = checkInputs(definition, settings, options);
  GraphAILogger.setLogger(() => undefined);
  const gate: Gate = { refusal: null };
  let results: unknown;
  try {
    const graph = new GraphAI(
      {
        ...loadGraph(taggingYaml),
        concurrency: {
          global: checked.settings.concurrency + OTHER_TASKS,
          labels: { llm: checked.settings.concurrency },
        },
      },
      agentsFor(sendInfo(checked.send, gate)),
      { config: configFor(checked.store, checked.apiKey), graphLoader: ({ fileName }) => loadNested(fileName) },
    );
    graph.injectValue("definition", checked.definition);
    graph.injectValue("settings", checked.settings);
    graph.injectValue("checkVersion", checkVersion);
    graph.injectValue("versions", checked.versions);
    results = await graph.run();
  } catch (error) {
    // The error may come from building the graph or from any node, and may quote the text: only
    // its kind goes on.
    throw new TaggingError(`the graph stopped (${errorKind(error)})`);
  }
  return summarize(results, checked.settings.batch, gate.refusal);
}

type Checked = {
  definition: Definition;
  settings: Settings;
  send: SendFunction;
  store: CalledStore;
  apiKey: string | undefined;
  versions: Record<string, string>;
};

/**
 * What one axis sends: the system text, the user text's template (${text} stands for the row's
 * text), the answer type and the key; and whether its method asks for quotes (checkAnswer needs it).
 */
export type PreparedPrompt = {
  axis: string;
  key: string;
  system: string;
  user: string;
  answerType: unknown;
  quotes: boolean;
};

/**
 * Builds what each axis sends, as runTagging does: the same prompt.yaml with the same inputs, so the
 * keys are the ones runTagging gives the store. Nothing is sent. The definition and the settings
 * are checked as runTagging checks them, except that any agent is accepted. GraphAI's logger is
 * set as runTagging sets it.
 */
export async function preparePrompts(definition: Definition, settings: Settings): Promise<PreparedPrompt[]> {
  const issues: Issue[] = [];
  const checked = checkDefinitionAndSettings(definition, settings, issues);
  if (issues.length > 0 || checked.definition === undefined || checked.settings === undefined) {
    throw new TaggingError("the input is not valid", issues);
  }
  const { definition: copied, settings: settingsCopy } = checked;
  GraphAILogger.setLogger(() => undefined);
  const prompts: PreparedPrompt[] = [];
  try {
    for (const axis of copied.axes) {
      const graph = new GraphAI(loadGraph(promptYaml), PROMPT_AGENTS);
      graph.injectValue("axis", axis);
      graph.injectValue("method", settingsCopy.method);
      graph.injectValue("agent", settingsCopy.agent);
      graph.injectValue("model", settingsCopy.model);
      graph.injectValue("checkVersion", checkVersion);
      prompts.push(readPrompt(axis.id, await graph.run()));
    }
  } catch (error) {
    if (error instanceof TaggingError) throw error;
    throw new TaggingError(`the graph stopped (${errorKind(error)})`);
  }
  return prompts;
}

const PROMPT_AGENTS: AgentFunctionInfoDictionary = {
  lookupDictionaryAgent,
  mapAgent,
  renderAgent,
  copyAgent,
  arrayJoinAgent,
  mergeObjectAgent,
  sha256Agent,
};

function readPrompt(axis: string, results: unknown): PreparedPrompt {
  const result = isRecord(results) ? results.result : undefined;
  if (
    !isRecord(result) ||
    typeof result.key !== "string" ||
    typeof result.system !== "string" ||
    typeof result.user !== "string" ||
    !isRecord(result.answerType) ||
    typeof result.quotes !== "boolean"
  ) {
    throw new TaggingError("the graph returned an unexpected result");
  }
  return {
    axis,
    key: result.key,
    system: result.system,
    user: result.user,
    answerType: result.answerType,
    quotes: result.quotes,
  };
}

/** What checkAnswer finds: whether the answer passed, its tags with where each quote is, and the violations. */
export type AnswerChecked = { ok: boolean; tags: Tag[]; violations: Violation[] };

/**
 * Checks one answer as runTagging checks the model's: the same check.yaml, given the axis's answer
 * type and whether its method asks for quotes (preparePrompts gives both), the row's text and where
 * its values are, and the answer. Nothing is sent and nothing is kept. The inputs are copied once,
 * and only the copies are checked and used. GraphAI's logger is set as runTagging sets it; an error
 * from the graph is thrown as a TaggingError that names its kind only, never the text or the answer.
 */
export async function checkAnswer(
  prompt: { answerType: unknown; quotes: boolean },
  row: { text: string; spans: readonly Span[] },
  answer: string,
): Promise<AnswerChecked> {
  const issues: Issue[] = [];
  const given = readSafely("input", issues, () => readCheckInputs(prompt, row, answer, issues));
  if (issues.length > 0 || given === undefined) throw new TaggingError("the input is not valid", issues);
  GraphAILogger.setLogger(() => undefined);
  let results: unknown;
  try {
    const graph = new GraphAI(loadGraph(checkYaml), CHECK_AGENTS);
    graph.injectValue("answerText", given.answer);
    graph.injectValue("answerType", given.answerType);
    graph.injectValue("quotes", given.quotes);
    graph.injectValue("text", given.text);
    graph.injectValue("spans", given.spans);
    results = await graph.run();
  } catch (error) {
    throw new TaggingError(`the graph stopped (${errorKind(error)})`);
  }
  return readChecked(results);
}

const CHECK_AGENTS: AgentFunctionInfoDictionary = { answerCheckAgent, substringAgent, countAgent, copyAgent };

type CheckInputs = {
  answerType: Record<string, unknown>;
  quotes: boolean;
  text: string;
  spans: Span[];
  answer: string;
};

function readCheckInputs(prompt: unknown, row: unknown, answer: unknown, issues: Issue[]): CheckInputs | undefined {
  const before = issues.length;
  const add = (source: string, path: string, message: string): void => {
    issues.push({ source, path, message });
  };
  const promptCopy: unknown = structuredClone(prompt);
  const rowCopy: unknown = structuredClone(row);
  const answerType = isRecord(promptCopy) ? promptCopy.answerType : undefined;
  if (!isPlainRecord(answerType) || !isPlainRecord(answerType.schema)) {
    add("prompt", "/answerType", "must be an answer type with a schema (from preparePrompts)");
  }
  const quotes = isRecord(promptCopy) ? promptCopy.quotes : undefined;
  if (typeof quotes !== "boolean") add("prompt", "/quotes", "must be true or false (from preparePrompts)");
  const text = isRecord(rowCopy) ? rowCopy.text : undefined;
  if (typeof text !== "string") add("row", "/text", "must be a string");
  const spans = isRecord(rowCopy) ? readSpans(rowCopy.spans, typeof text === "string" ? text.length : 0) : null;
  if (spans === null) add("row", "/spans", "must be ranges inside the text");
  if (typeof answer !== "string") add("answer", "", "must be a string");
  if (
    issues.length > before ||
    !isPlainRecord(answerType) ||
    typeof quotes !== "boolean" ||
    typeof text !== "string" ||
    spans === null ||
    typeof answer !== "string"
  ) {
    return undefined;
  }
  return { answerType, quotes, text, spans, answer };
}

/** Ranges at whole positions, start <= end <= length; null for anything else. */
function readSpans(value: unknown, length: number): Span[] | null {
  if (!Array.isArray(value)) return null;
  const spans: Span[] = [];
  for (const span of value) {
    if (!isRecord(span)) return null;
    const { start, end } = span;
    if (typeof start !== "number" || typeof end !== "number") return null;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end > length) return null;
    spans.push({ start, end });
  }
  return spans;
}

function readChecked(results: unknown): AnswerChecked {
  const result = isRecord(results) ? results.result : undefined;
  const ok = isRecord(result) ? result.ok : undefined;
  const tags = isRecord(result) ? readTags(result.tags) : null;
  const violations = isRecord(result) ? readViolations(result.violations) : null;
  if (typeof ok !== "boolean" || tags === null || violations === null) {
    throw new TaggingError("the graph returned an unexpected result");
  }
  return { ok, tags, violations };
}

/**
 * The definition and the settings are copied once, as plain data, and only the copies are checked
 * and used: a getter runs once, here, and cannot change a value after the check.
 */
function checkDefinitionAndSettings(
  definition: unknown,
  settings: unknown,
  issues: Issue[],
): { definition: Definition | undefined; settings: Settings | undefined } {
  const definitionChecked = readSafely("definition", issues, () =>
    checkDefinition(structuredClone(definition), "definition"),
  );
  if (definitionChecked?.ok === false) issues.push(...definitionChecked.issues);
  const settingsChecked = readSafely("settings", issues, () => checkSettings(structuredClone(settings), "settings"));
  if (settingsChecked?.ok === false) issues.push(...settingsChecked.issues);
  return {
    definition: definitionChecked?.ok === true ? definitionChecked.value : undefined,
    settings: settingsChecked?.ok === true ? settingsChecked.value : undefined,
  };
}

function checkInputs(definition: unknown, settings: unknown, options: unknown): Checked {
  const issues: Issue[] = [];
  const both = checkDefinitionAndSettings(definition, settings, issues);
  if (both.settings?.agent === "anthropicAgent") {
    issues.push({
      source: "settings",
      path: "/agent",
      message: "anthropicAgent is not accepted yet: its destination cannot be fixed (ANTHROPIC_BASE_URL)",
    });
  } else if (both.settings !== undefined && both.settings.agent !== "openAIAgent") {
    issues.push({
      source: "settings",
      path: "/agent",
      message: "agent:<name> is for next and submit, not for runTagging",
    });
  }
  const read = readSafely("options", issues, () => readOptions(options, issues));
  if (issues.length > 0 || both.definition === undefined || both.settings === undefined || read === undefined) {
    throw new TaggingError("the input is not valid", issues);
  }
  return { definition: both.definition, settings: both.settings, ...read };
}

/**
 * Runs read; if it throws (a getter or a proxy in what the caller passed, or a value that is not
 * plain data), records that source as one that cannot be read. The exception is dropped: its
 * message may quote the text.
 */
function readSafely<T>(source: string, issues: Issue[], read: () => T): T | undefined {
  try {
    return read();
  } catch {
    issues.push({ source, path: "", message: "cannot be read" });
    return undefined;
  }
}

function readOptions(options: unknown, issues: Issue[]): Omit<Checked, "definition" | "settings"> | undefined {
  const before = issues.length;
  const add = (path: string, message: string): void => {
    issues.push({ source: "options", path, message });
  };
  const given = isRecord(options) ? options : {};
  if (!isRecord(options)) add("", "must be an object");
  const agents = given.agents;
  let send: SendFunction | undefined;
  if (!isRecord(agents)) add("/agents", "must be an object");
  else {
    for (const name of Object.keys(agents)) if (name !== "openAIAgent") add(`/agents/${name}`, "is not a known key");
    const offered = agents.openAIAgent;
    const agent = isRecord(offered) ? offered.agent : undefined;
    if (isAgentFunction(agent)) send = agent;
    else add("/agents/openAIAgent", "must be an agent (an object with an agent function)");
  }
  const store = snapshotStore(given.store);
  if (store === undefined) add("/store", "must have claim and write functions");
  const apiKey = given.apiKey;
  if (apiKey !== undefined && typeof apiKey !== "string") add("/apiKey", "must be a string");
  const offeredVersions = given.versions;
  const versions = offeredVersions === undefined ? undefined : structuredClone(offeredVersions);
  if (versions !== undefined && !isStrings(versions)) add("/versions", "must map names to strings");
  if (
    issues.length > before ||
    send === undefined ||
    store === undefined ||
    (apiKey !== undefined && typeof apiKey !== "string") ||
    (versions !== undefined && !isStrings(versions))
  ) {
    return undefined;
  }
  return { send, store, apiKey, versions: versions ?? {} };
}

/** The caller's send agent, typed with GraphAI's defaults (its own type takes any). */
type SendFunction = AgentFunction;

function isAgentFunction(value: unknown): value is SendFunction {
  return typeof value === "function";
}

/** One pass's state: the first refusal, once the API has refused a request. */
type Gate = { refusal: Refusal | null };

/**
 * The send agent as GraphAI sees it: the caller's function and nothing else of what they passed.
 * GraphAI also reads hasGraphData, inputs and cacheType from an agent's info, and hasGraphData
 * would make it pass the whole config instead of this agent's part, dropping the fixed baseURL.
 *
 * The function is wrapped: once a send has been refused (refusalOf), the gate keeps the first kind
 * and every send after it in the pass throws a RefusedError without calling the caller's function.
 * GraphAI calls a send node's agent when the node starts, once the llm label has room, so the rows
 * waiting for room are not sent. The refused send throws a RefusedError too, in place of the API's
 * error, whose message is not kept.
 */
function sendInfo(send: SendFunction, gate: Gate): AgentFunctionInfo {
  const agent: SendFunction = async (context) => {
    if (gate.refusal !== null) throw new RefusedError();
    try {
      return await send(context);
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal === null) throw error;
      gate.refusal ??= refusal;
      throw new RefusedError();
    }
  };
  return {
    name: "openAIAgent",
    agent,
    mock: agent,
    samples: [],
    description: "Sends one request to the model.",
    category: [],
    author: "",
    repository: "",
    license: "",
  };
}

function isStrings(value: unknown): value is Record<string, string> {
  return isPlainRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function agentsFor(send: AgentFunctionInfo): AgentFunctionInfoDictionary {
  return {
    openAIAgent: send,
    mapAgent,
    nestedAgent,
    copyAgent,
    totalAgent,
    lookupDictionaryAgent,
    mergeObjectAgent,
    arrayJoinAgent,
    renderAgent,
    sha256Agent,
    answerCheckAgent,
    substringAgent,
    countAgent,
    storeClaimAgent,
    storeWriteAgent,
  };
}

function configFor(store: CalledStore, apiKey: string | undefined): Record<string, Record<string, unknown>> {
  const send: Record<string, unknown> = { baseURL: OPENAI_BASE_URL };
  if (apiKey !== undefined) send.apiKey = apiKey;
  return { storeClaimAgent: { store }, storeWriteAgent: { store }, openAIAgent: send };
}

function loadGraph(yaml: string): GraphData {
  const data: unknown = parse(yaml);
  if (!isGraphData(data)) throw new TaggingError("a shipped graph is not valid");
  return data;
}

function isGraphData(value: unknown): value is GraphData {
  return isRecord(value) && isRecord(value.nodes);
}

/** The nested graphs tagging.yaml loads, parsed afresh each time; any other name is refused. */
function loadNested(fileName: string): GraphData {
  if (fileName === "prompt.yaml") return loadGraph(promptYaml);
  if (fileName === "check.yaml") return loadGraph(checkYaml);
  throw new TaggingError("tagging.yaml asked for a graph it does not ship");
}

function summarize(results: unknown, batch: number, refusal: Refusal | null): TaggingSummary {
  const axes = isRecord(results) && isRecord(results.axes) ? results.axes.summary : undefined;
  if (!Array.isArray(axes)) throw new TaggingError("the graph returned an unexpected result");
  const summaries = axes.map(axisSummary);
  const totals = zeroCounts();
  for (const summary of summaries) for (const key of COUNT_KEYS) totals[key] += summary[key];
  const hasWork = refusal === null && summaries.some((summary) => summary.claimed === batch);
  return { hasWork, refusal, axes: summaries, totals };
}

function axisSummary(value: unknown): AxisSummary {
  if (!isRecord(value) || typeof value.axis !== "string" || typeof value.key !== "string" || !isRecord(value.total)) {
    throw new TaggingError("the graph returned an unexpected result");
  }
  // totalAgent gives an empty object for an axis with no rows: the counts start from 0.
  const counts = zeroCounts();
  for (const [key, count] of Object.entries(value.total)) {
    if (!isCountKey(key) || key === "claimErrors" || !isWhole(count)) {
      throw new TaggingError("the graph returned an unexpected result");
    }
    counts[key] = count;
  }
  if (!isWhole(value.claimErrors)) throw new TaggingError("the graph returned an unexpected result");
  counts.claimErrors = value.claimErrors;
  return { axis: value.axis, key: value.key, ...counts };
}

function zeroCounts(): Counts {
  return {
    claimed: 0,
    succeeded: 0,
    failed: 0,
    stale: 0,
    unrecorded: 0,
    refused: 0,
    claimErrors: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
}

function isCountKey(key: string): key is keyof Counts {
  return COUNT_KEYS.some((name) => name === key);
}

function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
