// tag: sends each row's text to the model with OPENAI_API_KEY, keeps what it finds in the state file,
// and writes the output CSV and the run record. Its summary goes to standard output, in English,
// with counts and file paths only.
import type { Readable } from "node:stream";
import { openAIAgent } from "@graphai/openai_agent";
import type { AgentFunctionInfo } from "graphai";
import { type Refusal, REFUSAL_STATUS } from "../agents/error-kind.ts";
import type { Definition, Settings } from "../definition.ts";
import { needsJudging } from "../rules.ts";
import { type Counts, preparePrompts, runTagging } from "../run.ts";
import { encodeCsv } from "./csv.ts";
import { replaceFile } from "./disk.ts";
import type { StoreRow } from "./file-store.ts";
import { type AxisRun, outputRows, runRecord } from "./output.ts";
import { type Context, type Ending, STOPPED, Session } from "./session.ts";
import {
  type Flags,
  type Io,
  type Paths,
  type System,
  debugLogging,
  describe,
  loadSetup,
  onFile,
  planPaths,
  plural,
  readRowsOrSay,
  sayTo,
} from "./setup.ts";
import { ownVersion, packageVersions } from "./versions.ts";

export async function tag(definitionPath: string, flags: Flags, io: Io, system: System): Promise<number> {
  const say = sayTo(io);
  // Before anything is read: the openai SDK logs the text it sends with OPENAI_LOG=debug, and the key.
  if (debugLogging()) {
    say("OPENAI_LOG is set to debug, which makes the openai SDK log the text it sends: unset it, or set it to info");
    return 2;
  }
  const apiKey = process.env.OPENAI_API_KEY ?? "";
  if (apiKey.trim() === "") {
    say("OPENAI_API_KEY is not set");
    return 2;
  }
  if (flags.input === undefined || flags.out === undefined) {
    say("tag needs --input and --out");
    return 2;
  }
  const setup = await loadSetup("tag", definitionPath, flags, io, system.fs);
  if (setup === null) return 2;
  const { definition, settings } = setup;
  if (settings.agent !== "openAIAgent") {
    say(`tag sends with openAIAgent only; the settings name ${settings.agent}`);
    return 2;
  }
  const paths = await planPaths(system.fs, flags.out, {
    definition: definitionPath,
    settings: flags.settings,
    input: flags.input,
  });
  if (typeof paths === "string") {
    say(paths);
    return 2;
  }
  const rows = await readRowsOrSay(system.fs, flags.input, setup, io);
  if (rows === null) return 2;
  const prompts = await preparePrompts(definition, settings);
  const keys = new Map(prompts.map((prompt) => [prompt.axis, prompt.key]));
  const options = { definition, settings, paths, rows, keys, apiKey, flags, io, system };
  return new Session({ paths, rows, io, system }).run((context) => new TagWork(options, context).run());
}

/** One line from standard input, or null at its end. */
function readLine(stdin: Readable): Promise<string | null> {
  return new Promise((resolveLine) => {
    let buffered = "";
    const done = (line: string | null): void => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onBroken);
      stdin.off("close", onBroken);
      stdin.pause();
      resolveLine(line);
    };
    // An input that fails, or closes without ending, gives no answer.
    const onBroken = (): void => {
      done(null);
    };
    const onData = (chunk: unknown): void => {
      buffered +=
        typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : "";
      const at = buffered.indexOf("\n");
      if (at !== -1) done(buffered.slice(0, at));
    };
    const onEnd = (): void => {
      done(buffered === "" ? null : buffered);
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onBroken);
    stdin.on("close", onBroken);
    stdin.resume();
  });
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

function addCounts(into: Counts, from: Counts): void {
  for (const key of COUNT_KEYS) into[key] += from[key];
}

/** What to fix for each refusal: fixed texts, with no value from the settings. */
const REFUSAL_HINTS: Readonly<Record<Refusal, string>> = {
  AuthenticationError: "check OPENAI_API_KEY",
  PermissionDeniedError: "check that the key's project may use the model in the settings",
  NotFoundError: "check the model name in the settings",
  RateLimitError:
    "out of credits or over a spend or usage limit, not a temporary rate limit: add credits, raise the spend limit of the key, its project or its organization, or ask for a higher usage limit for the organization",
};

function refusalLine(refusal: Refusal): string {
  return `the API refused a request (${refusal}, HTTP ${String(REFUSAL_STATUS[refusal])}): ${REFUSAL_HINTS[refusal]}. Stopped sending; the judgments not made are not counted as failures`;
}

/** judged leaves out the refused: they were claimed, but not judged. */
function countsLine(counts: Counts, exhausted: number): string {
  return [
    `${String(counts.claimed - counts.refused)} judged`,
    `${String(counts.succeeded)} succeeded`,
    `${String(counts.failed)} failed`,
    `${String(counts.stale)} stale`,
    `${String(counts.unrecorded)} unrecorded`,
    `${String(counts.refused)} refused`,
    `${String(counts.claimErrors)} claim errors`,
    `${String(exhausted)} at the attempt limit`,
    `${String(counts.inputTokens)} input and ${String(counts.outputTokens)} output tokens`,
  ].join(", ");
}

/** A send refused because the run is stopping on a signal. */
class StoppedError extends Error {
  constructor() {
    super("stopped before sending");
    this.name = "StoppedError";
  }
}

type TagOptions = {
  definition: Definition;
  settings: Settings;
  paths: Paths;
  rows: StoreRow[];
  keys: Map<string, string>;
  apiKey: string;
  flags: Flags;
  io: Io;
  system: System;
};

/** What tag does with the state file open: the question, the passes, and the output and the run record. */
class TagWork {
  readonly #options: TagOptions;
  readonly #context: Context;

  constructor(options: TagOptions, context: Context) {
    this.#options = options;
    this.#context = context;
  }

  #say(line: string): void {
    this.#context.say(line);
  }

  #signalled(): boolean {
    return this.#context.signalled();
  }

  /**
   * openAIAgent, but once a signal has come it sends nothing: a row a claim handed out just before
   * the signal fails without a request, and its attempt stays open for the next run.
   */
  #sender(): AgentFunctionInfo {
    return {
      ...openAIAgent,
      agent: (context) => (this.#signalled() ? Promise.reject(new StoppedError()) : openAIAgent.agent(context)),
    };
  }

  async run(): Promise<Ending> {
    const { definition, settings, rows, keys, flags, io } = this.#options;
    const store = this.#context.store;
    let planned = 0;
    for (const axis of definition.axes) {
      const key = keys.get(axis.id) ?? "";
      for (const row of rows) {
        if (needsJudging(store.entry(axis.id, row.id), key, row.fingerprint, settings.rejudge, settings.maxAttempts)) {
          planned += 1;
        }
      }
    }
    if (planned > 0 && flags.yes !== true) {
      if (io.stdin.isTTY !== true) {
        this.#say("standard input is not a terminal: pass --yes to send without being asked");
        return { code: 2 };
      }
      io.stderr.write(
        `text-tagger: send up to ${plural(planned, "judgment", "judgments")} (${plural(rows.length, "row", "rows")} × ${plural(definition.axes.length, "axis", "axes")}) to ${settings.model}, one request each (the SDK may retry a request that fails)? [y/N] `,
      );
      const answer = ((await readLine(io.stdin)) ?? "").trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        this.#say("nothing was sent");
        return { code: 2 };
      }
    }
    return this.#send(planned);
  }

  async #send(planned: number): Promise<Ending> {
    const { definition, settings, paths, rows, keys, apiKey, io, system } = this.#options;
    const { store, disk } = this.#context;
    this.#context.start();
    const startedAt = system.now().toISOString();
    const versions = packageVersions();
    const totals = zeroCounts();
    const byAxis = new Map(definition.axes.map((axis) => [axis.id, zeroCounts()]));
    let problem = false;
    let refusal: Refusal | null = null;
    for (;;) {
      if (this.#signalled()) return STOPPED;
      if (debugLogging()) {
        this.#say("OPENAI_LOG was set to debug while running: stopped before the next pass");
        problem = true;
        break;
      }
      let pass: Awaited<ReturnType<typeof runTagging>>;
      try {
        pass = await runTagging(definition, settings, {
          agents: { openAIAgent: this.#sender() },
          store,
          apiKey,
          versions,
        });
      } catch (error) {
        if (this.#signalled()) return STOPPED;
        this.#say(`a pass stopped: ${describe(error)}`);
        problem = true;
        break;
      }
      addCounts(totals, pass.totals);
      // The pass ends with hasWork false on a refusal, so the loop stops below.
      if (pass.refusal !== null) {
        refusal = pass.refusal;
        this.#say(refusalLine(refusal));
        problem = true;
      }
      for (const axis of pass.axes) {
        const counts = byAxis.get(axis.axis);
        if (counts !== undefined) addCounts(counts, axis);
      }
      if (!pass.hasWork) break;
    }
    if (this.#signalled()) return STOPPED;
    const axes: AxisRun[] = [];
    let exhausted = 0;
    for (const axis of definition.axes) {
      const key = keys.get(axis.id) ?? "";
      const count = await store.exhausted(axis.id, key, settings.maxAttempts);
      exhausted += count;
      axes.push({ id: axis.id, key, exhausted: count, ...(byAxis.get(axis.id) ?? zeroCounts()) });
    }
    let written = true;
    try {
      await onFile(
        "write",
        paths.out,
        replaceFile(disk, paths.out, encodeCsv(outputRows(definition, settings, keys, rows, store))),
      );
    } catch (error) {
      if (this.#signalled()) return STOPPED;
      this.#say(describe(error));
      written = false;
    }
    const record = runRecord({
      version: ownVersion(),
      definition,
      settings,
      axes,
      totals,
      refusal,
      versions,
      rows: rows.length,
      planned,
      startedAt,
      finishedAt: system.now().toISOString(),
    });
    try {
      await onFile("write", paths.run, replaceFile(disk, paths.run, new TextEncoder().encode(record)));
    } catch (error) {
      if (this.#signalled()) return STOPPED;
      this.#say(describe(error));
      written = false;
    }
    const left = totals.failed + totals.stale + totals.unrecorded + totals.claimErrors + exhausted > 0 || store.failed;
    io.stdout.write(
      `${plural(rows.length, "row", "rows")} × ${plural(definition.axes.length, "axis", "axes")}: ${countsLine(totals, exhausted)}\n`,
    );
    for (const axis of axes) io.stdout.write(`  ${axis.id}: ${countsLine(axis, axis.exhausted)}\n`);
    if (written) io.stdout.write(`wrote ${paths.out} and ${paths.run}\n`);
    return { code: problem || !written || left ? 1 : 0 };
  }
}
