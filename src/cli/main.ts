// The command line: validate and tag. Messages go to standard error and the last summary of tag to
// standard output, in English, with counts, file paths and setting values only: never the text,
// never a cell of the input, never an exception's message.
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { openAIAgent } from "@graphai/openai_agent";
import type { AgentFunctionInfo } from "graphai";
import { errorKind } from "../agents/error-kind.ts";
import {
  type Definition,
  type Issue,
  type Settings,
  type SettingsOverrides,
  checkSettings,
  parseDefinition,
  parseSettings,
} from "../definition.ts";
import { needsJudging } from "../rules.ts";
import { type Counts, TaggingError, preparePrompts, runTagging } from "../run.ts";
import { assembleText, fingerprint } from "../text.ts";
import { CsvError, ENCODINGS, type Encoding, decodeCsv, encodeCsv, parseCsv, readTable } from "./csv.ts";
import {
  type Disk,
  type FileSystem,
  LinkError,
  QueueClosedError,
  createDisk,
  errorCode,
  isCode,
  nodeFileSystem,
  removeTemp,
  replaceFile,
} from "./disk.ts";
import { type FileStore, StateFileError, type StoreRow, openFileStore } from "./file-store.ts";
import { type Host, type LockInfo, readLock, releaseLock, takeLock, unlock } from "./lock.ts";
import { type AxisRun, outputRows, runRecord } from "./output.ts";
import { ownVersion, packageVersions } from "./versions.ts";

export const USAGE = `Usage:
  text-tagger validate <definition> [--settings <settings>]
  text-tagger tag <definition> --input <input.csv> --out <result.csv> [--settings <settings>]
                  [--encoding utf-8|shift_jis] [--model <name>] [--agent <name>] [--method bprime|a]
                  [--evidence none|position|text] [--rejudge new|all] [--batch <n>]
                  [--max-attempts <n>] [--concurrency <n>] [--id <column>] [--text <column>]...
                  [--yes] [--unlock]
  text-tagger --help | --version

tag sends each row's text to the model with OPENAI_API_KEY, keeps what it finds in
<result>.state.jsonl, and writes <result>.csv and <result>.run.json.`;

export type Signal = "SIGINT" | "SIGTERM";

/** Where the command reads and writes, and how it hears of a signal. */
export type Io = {
  stdin: Readable & { isTTY?: boolean };
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** Calls the listener on each SIGINT or SIGTERM. */
  signals?: { on(listener: (signal: Signal) => void): void };
};

/** The process and the file system: the real ones in the command, others in tests. */
export type System = Host & { fs: FileSystem; now(): Date; uuid(): string };

export const nodeSystem: System = {
  fs: nodeFileSystem,
  pid: process.pid,
  hostname,
  kill: (pid, signal) => {
    process.kill(pid, signal);
  },
  now: () => new Date(),
  uuid: randomUUID,
};

const OPTIONS = {
  settings: { type: "string" },
  input: { type: "string" },
  out: { type: "string" },
  encoding: { type: "string" },
  model: { type: "string" },
  agent: { type: "string" },
  method: { type: "string" },
  evidence: { type: "string" },
  rejudge: { type: "string" },
  batch: { type: "string" },
  "max-attempts": { type: "string" },
  concurrency: { type: "string" },
  id: { type: "string" },
  text: { type: "string", multiple: true },
  yes: { type: "boolean" },
  unlock: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

const VALIDATE_FLAGS = new Set(["settings", "help"]);

/** Runs the command line and returns the exit code. */
export async function runCommand(args: readonly string[], given: Io, system: System): Promise<number> {
  const io: Io = { ...given, stdout: unfailing(given.stdout), stderr: unfailing(given.stderr) };
  try {
    return await command(args, io, system);
  } catch (error) {
    // A tag run handles what fails once it has started; anything that reaches here came first.
    io.stderr.write(`text-tagger: ${describe(error)}\n`);
    return 2;
  }
}

/**
 * The stream, but a write that throws is dropped: what the run prints never stops it from
 * putting the state file back, closing it or releasing the lock.
 */
function unfailing(stream: Io["stdout"]): Io["stdout"] {
  return {
    write(text) {
      try {
        return stream.write(text);
      } catch {
        return false;
      }
    },
  };
}

async function command(args: readonly string[], io: Io, system: System): Promise<number> {
  const say = (line: string): void => {
    io.stderr.write(`text-tagger: ${line}\n`);
  };
  let parsed: { values: Flags; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    // parseArgs names the argument it did not expect: something typed on the command line.
    const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    const known = typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_") && error instanceof Error;
    say(known ? error.message : "the arguments cannot be read");
    io.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help === true) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (values.version === true && command === undefined) {
    io.stdout.write(`${ownVersion()}\n`);
    return 0;
  }
  if (command === undefined || (command !== "validate" && command !== "tag") || rest.length !== 1) {
    if (command !== undefined && command !== "validate" && command !== "tag") say(`unknown command: ${command}`);
    else if (command !== undefined) say(`${command} takes one definition file`);
    io.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const definitionPath = rest[0] ?? "";
  // --version stands alone: with a command it would be passed over, and tag would send.
  if (values.version === true) {
    say(`${command} does not take --version`);
    return 2;
  }
  if (command === "validate") {
    const extra = Object.keys(values).filter((name) => !VALIDATE_FLAGS.has(name));
    if (extra.length > 0) {
      say(`validate does not take --${extra[0] ?? ""}`);
      return 2;
    }
    return validate(definitionPath, values.settings, io, system);
  }
  return tag(definitionPath, values, io, system);
}

async function validate(
  definitionPath: string,
  settingsPath: string | undefined,
  io: Io,
  system: System,
): Promise<number> {
  const loaded = await load(definitionPath, settingsPath, undefined, system.fs);
  if ("problems" in loaded) {
    for (const line of loaded.problems) io.stderr.write(`text-tagger: ${line}\n`);
    return 2;
  }
  const { definition } = loaded;
  const axes = definition.axes.length;
  io.stdout.write(
    `${definitionPath}: ${definition.name} ${definition.version}, ${String(axes)} ${axes === 1 ? "axis" : "axes"}: valid${settingsPath === undefined ? "" : `; ${settingsPath}: valid`}\n`,
  );
  return 0;
}

type Loaded = { definition: Definition; settings: Settings | undefined } | { problems: string[] };

async function load(
  definitionPath: string,
  settingsPath: string | undefined,
  overrides: SettingsOverrides | undefined,
  fs: FileSystem,
): Promise<Loaded> {
  const problems: string[] = [];
  const definitionText = await readText(fs, definitionPath, problems);
  const definition = definitionText === undefined ? undefined : parseDefinition(definitionText, definitionPath);
  if (definition?.ok === false) problems.push(...definition.issues.map(issueLine));
  let settings: Settings | undefined;
  if (settingsPath !== undefined) {
    const settingsText = await readText(fs, settingsPath, problems);
    const parsed = settingsText === undefined ? undefined : parseSettings(settingsText, settingsPath, overrides);
    if (parsed?.ok === false) problems.push(...parsed.issues.map(issueLine));
    if (parsed?.ok === true) settings = parsed.value;
  } else if (overrides !== undefined) {
    const parsed = checkSettings(flagsOnly(overrides), "flags");
    if (parsed.ok) settings = parsed.value;
    else problems.push(...parsed.issues.map(issueLine));
  }
  if (problems.length > 0 || definition?.ok !== true) return { problems };
  return { definition: definition.value, settings };
}

/** The overrides as settings of their own, when there is no settings file. */
function flagsOnly(overrides: SettingsOverrides): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  for (const [key, given] of Object.entries(overrides)) if (key !== "input" && given !== undefined) value[key] = given;
  const input = overrides.input;
  if (input !== undefined) {
    const columns: Record<string, unknown> = {};
    if (input.id !== undefined) columns.id = input.id;
    if (input.text !== undefined) columns.text = input.text;
    value.input = columns;
  }
  return value;
}

async function readText(fs: FileSystem, path: string, problems: string[]): Promise<string | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(path);
  } catch (error) {
    problems.push(`cannot read ${path} (${errorCode(error)})`);
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    problems.push(`${path} cannot be read as UTF-8`);
    return undefined;
  }
}

const FLAG_NAMES: Record<string, string> = {
  model: "--model",
  agent: "--agent",
  method: "--method",
  evidence: "--evidence",
  rejudge: "--rejudge",
  batch: "--batch",
  maxAttempts: "--max-attempts",
  concurrency: "--concurrency",
};

/** An issue as a line: the file and the place in it, or the flag. */
function issueLine(issue: Issue): string {
  if (issue.source === "flags") {
    const parts = issue.path.split("/").slice(1);
    const [first, second, third] = parts;
    let flag = first === undefined ? "the flags" : (FLAG_NAMES[first] ?? `--${first}`);
    if (first === "input" && second === "id") flag = "--id";
    else if (first === "input" && second === "text")
      flag = third === undefined ? "--text" : `--text (number ${String(Number(third) + 1)})`;
    else if (first === "input") flag = "--id and --text";
    return `${flag} ${issue.message}`;
  }
  return issue.path === "" ? `${issue.source} ${issue.message}` : `${issue.source}: ${issue.path} ${issue.message}`;
}

/** A whole number given as a flag is passed on as a number; anything else as it is, for the check to name. */
function numberFlag(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  return /^[0-9]+$/.test(value) ? Number(value) : value;
}

function overridesOf(flags: Flags): SettingsOverrides {
  const overrides: SettingsOverrides = {};
  const set = (key: Exclude<keyof Settings, "input">, value: unknown): void => {
    if (value !== undefined) overrides[key] = value;
  };
  set("model", flags.model);
  set("agent", flags.agent);
  set("method", flags.method);
  set("evidence", flags.evidence);
  set("rejudge", flags.rejudge);
  set("batch", numberFlag(flags.batch));
  set("maxAttempts", numberFlag(flags["max-attempts"]));
  set("concurrency", numberFlag(flags.concurrency));
  if (flags.id !== undefined || flags.text !== undefined) {
    const input: { id?: unknown; text?: unknown } = {};
    if (flags.id !== undefined) input.id = flags.id;
    if (flags.text !== undefined) input.text = [...flags.text];
    overrides.input = input;
  }
  return overrides;
}

/** Whether the openai SDK would log the requests and answers (OPENAI_LOG=debug), read as loosely as can be. */
function debugLogging(): boolean {
  return (process.env.OPENAI_LOG ?? "").trim().toLowerCase() === "debug";
}

type Paths = { out: string; state: string; lock: string; guard: string; run: string; cutPrefix: string };

/** A file's identity: its device and inode when it exists, else its folder's real path and its name. */
async function identity(fs: FileSystem, path: string): Promise<string> {
  try {
    const stats = await fs.stat(path);
    return `file ${String(stats.dev)}:${String(stats.ino)}`;
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
    return `path ${join(await fs.realpath(dirname(resolve(path))), basename(path))}`;
  }
}

async function planPaths(
  fs: FileSystem,
  out: string,
  given: { definition: string; settings: string | undefined; input: string },
): Promise<Paths | string> {
  const name = basename(out);
  if (!/\.csv$/i.test(name) || name.length <= 4) return "--out must name a file that ends in .csv";
  let folder: string;
  try {
    folder = await fs.realpath(dirname(resolve(out)));
  } catch (error) {
    return `the folder of --out cannot be used: ${dirname(out)} (${errorCode(error)})`;
  }
  const base = join(folder, name.slice(0, -4));
  const paths: Paths = {
    out: join(folder, name),
    state: `${base}.state.jsonl`,
    lock: `${base}.lock`,
    guard: `${base}.unlock`,
    run: `${base}.run.json`,
    cutPrefix: `${base}.state`,
  };
  const files: [string, string][] = [
    ["the definition", given.definition],
    ["the settings", given.settings ?? ""],
    ["--input", given.input],
    ["--out", paths.out],
    ["the state file", paths.state],
    ["the lock", paths.lock],
    ["the unlock lock", paths.guard],
    ["the run record", paths.run],
  ];
  const seen = new Map<string, string>();
  for (const [what, path] of files) {
    if (path === "") continue;
    let id: string;
    try {
      id = await identity(fs, path);
    } catch (error) {
      return `cannot check ${path} (${errorCode(error)})`;
    }
    const first = seen.get(id);
    if (first !== undefined) return `${first} and ${what} are the same file (${path})`;
    seen.set(id, what);
  }
  try {
    const stats = await fs.lstat(paths.state);
    if (stats.isSymbolicLink()) return `the state file ${paths.state} is a symbolic link`;
    if (!stats.isFile()) return `the state file ${paths.state} is not a file`;
    if (stats.nlink > 1) return `the state file ${paths.state} has another name (a hard link)`;
  } catch (error) {
    if (!isCode(error, "ENOENT")) return `cannot check ${paths.state} (${errorCode(error)})`;
  }
  return paths;
}

async function readRows(
  fs: FileSystem,
  path: string,
  encoding: Encoding,
  input: Settings["input"],
): Promise<StoreRow[] | string[]> {
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(path);
  } catch (error) {
    return [`cannot read ${path} (${errorCode(error)})`];
  }
  let table: ReturnType<typeof readTable>;
  try {
    table = readTable(parseCsv(decodeCsv(bytes, encoding)), input);
  } catch (error) {
    if (error instanceof CsvError) return error.problems.map((problem) => `${path}: ${problem}`);
    throw error;
  }
  return Promise.all(
    table.map(async (row): Promise<StoreRow> => {
      const { text, spans } = assembleText(row.values, input.text);
      return { id: row.id, text, spans, fingerprint: await fingerprint(text) };
    }),
  );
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
    claimErrors: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
}

function addCounts(into: Counts, from: Counts): void {
  for (const key of COUNT_KEYS) into[key] += from[key];
}

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

function countsLine(counts: Counts, exhausted: number): string {
  return [
    `${String(counts.claimed)} judged`,
    `${String(counts.succeeded)} succeeded`,
    `${String(counts.failed)} failed`,
    `${String(counts.stale)} stale`,
    `${String(counts.unrecorded)} unrecorded`,
    `${String(counts.claimErrors)} claim errors`,
    `${String(exhausted)} at the attempt limit`,
    `${String(counts.inputTokens)} input and ${String(counts.outputTokens)} output tokens`,
  ].join(", ");
}

/** A step failed on a file: which, and the error's code. */
/** A send refused because the run is stopping on a signal. */
class StoppedError extends Error {
  constructor() {
    super("stopped before sending");
    this.name = "StoppedError";
  }
}

class FileStepError extends Error {
  constructor(what: string, path: string, error: unknown) {
    super(`cannot ${what} ${path} (${errorCode(error)})`);
    this.name = "FileStepError";
  }
}

async function onFile<T>(what: string, path: string, step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (error) {
    if (error instanceof QueueClosedError || error instanceof StateFileError || error instanceof LinkError) throw error;
    throw new FileStepError(what, path, error);
  }
}

function describe(error: unknown): string {
  if (error instanceof StateFileError || error instanceof FileStepError) return error.message;
  if (error instanceof LinkError) {
    return `cannot make ${error.path} (${error.code}): the folder's file system may not support hard links`;
  }
  if (error instanceof TaggingError) return error.message;
  return `unexpected error (${errorKind(error)})`;
}

async function tag(definitionPath: string, flags: Flags, io: Io, system: System): Promise<number> {
  const say = (line: string): void => {
    io.stderr.write(`text-tagger: ${line}\n`);
  };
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
  const encoding = ENCODINGS.find((each) => each === (flags.encoding ?? "utf-8"));
  if (encoding === undefined) {
    say(`--encoding must be one of ${ENCODINGS.join(", ")}`);
    return 2;
  }
  const loaded = await load(definitionPath, flags.settings, overridesOf(flags), system.fs);
  if ("problems" in loaded) {
    for (const line of loaded.problems) say(line);
    return 2;
  }
  const { definition } = loaded;
  const settings = loaded.settings;
  if (settings === undefined) {
    say("tag needs settings: --settings, or --model, --id and --text");
    return 2;
  }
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
  const rows = await readRows(system.fs, flags.input, encoding, settings.input);
  if (rows.some((row) => typeof row === "string")) {
    for (const line of rows) if (typeof line === "string") say(line);
    return 2;
  }
  const storeRows = rows.filter((row) => typeof row !== "string");
  const prompts = await preparePrompts(definition, settings);
  const keys = new Map(prompts.map((prompt) => [prompt.axis, prompt.key]));
  return new TagRun({ definition, settings, paths, rows: storeRows, keys, apiKey, flags, io, system }).run();
}

type TagRunOptions = {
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

/**
 * Everything from taking the lock to releasing it. All file changes go through the disk's queue. A
 * first signal closes the queue, waits for the step that is running, removes this run's temporary
 * files and releases the lock; a second one stops at once and leaves the lock. A state file that
 * could not be put back after a failed append keeps the lock whatever ends the run.
 */
class TagRun {
  readonly #options: TagRunOptions;
  readonly #disk: Disk;
  readonly #token: string;
  readonly #guardToken: string;
  #store: FileStore | undefined;
  #signal: Signal | undefined;
  #abandoned = false;
  /** This run is taking the lock (its name may be there already). */
  #taking = false;
  /** This run took the lock. */
  #locked = false;
  /**
   * The removal of this run's lock has started and not ended: a second signal can no longer keep
   * it, and it may or may not be left.
   */
  #releasing = false;
  /** The state file has been closed (by the cleanup, or by the work when the cleanup came first). */
  #storeClosed = false;
  /** This run ran --unlock, which takes the unlock's own lock. */
  #guarded = false;
  /** The unlock's own lock has been released. */
  #guardFreed = false;
  /**
   * The cleanup did not end as it should: a lock of this run's is still there (kept on purpose, or
   * it could not be removed), the state file could not be closed, or a temporary file could not be
   * removed.
   */
  #cleanupFailed = false;
  #started = false;
  #finishing: Promise<void> | undefined;
  #stop: (code: number) => void = () => undefined;
  readonly #stopped: Promise<number>;

  constructor(options: TagRunOptions) {
    this.#options = options;
    this.#disk = createDisk(options.system.fs, () => options.system.uuid());
    this.#token = options.system.uuid();
    this.#guardToken = options.system.uuid();
    this.#stopped = new Promise((resolveStop) => {
      this.#stop = resolveStop;
    });
  }

  #say(line: string): void {
    this.#options.io.stderr.write(`text-tagger: ${line}\n`);
  }

  /** Read through a method: a signal comes between awaits, which the compiler's narrowing does not see. */
  #signalled(): boolean {
    return this.#signal !== undefined;
  }

  async run(): Promise<number> {
    this.#options.io.signals?.on((signal) => {
      this.#onSignal(signal);
    });
    const work = this.#work().catch(async (error: unknown): Promise<number> => {
      if (this.#signalled()) return this.#stopped;
      this.#say(describe(error));
      await this.#finish();
      return this.#started ? 1 : 2;
    });
    return Promise.race([work, this.#stopped]);
  }

  #onSignal(signal: Signal): void {
    const code = signal === "SIGINT" ? 130 : 143;
    if (this.#signal !== undefined) {
      this.#abandoned = true;
      const { paths } = this.#options;
      const left: string[] = [];
      if (this.#guarded && !this.#guardFreed) {
        left.push(`the --unlock lock ${paths.guard} may be left: if no --unlock is running, remove it by hand`);
      }
      if (this.#locked && !this.#releasing) left.push(`the lock ${paths.lock} is left; run again with --unlock`);
      else if (this.#taking || this.#releasing) {
        left.push(`the lock ${paths.lock} may be left; if it is, run again with --unlock`);
      }
      this.#say(left.length === 0 ? "stopped at once" : `stopped at once: ${left.join("; ")}`);
      this.#stop(code);
      return;
    }
    this.#signal = signal;
    this.#say("stopping after the file step that is running (a second signal stops at once, leaving the lock)");
    void this.#finish().then(
      () => {
        this.#stop(code);
      },
      () => {
        this.#stop(code);
      },
    );
  }

  /**
   * Once: closes the queue (waiting for the step that is running), closes the state file, removes
   * this run's temporary files and releases what it holds.
   */
  #finish(): Promise<void> {
    this.#finishing ??= (async () => {
      const { paths } = this.#options;
      await this.#disk.queue.close();
      await this.#closeStore();
      for (const temp of [...this.#disk.temps]) {
        try {
          await removeTemp(this.#disk, temp);
        } catch (error) {
          this.#say(`cannot remove the temporary file ${temp} (${errorCode(error)})`);
          this.#cleanupFailed = true;
        }
      }
      if (this.#abandoned) {
        this.#cleanupFailed = this.#locked;
        return;
      }
      if (this.#guarded && !this.#guardFreed) {
        this.#guardFreed = await this.#release(paths.guard, this.#guardToken, () => !this.#abandoned);
      }
      if (this.#store?.rollbackFailed === true) {
        this.#say(`the lock ${paths.lock} is left, as the state file may need checking`);
        this.#cleanupFailed = true;
        return;
      }
      // A second signal before the removal starts keeps the lock, as it says.
      const gone = await this.#release(paths.lock, this.#token, () => {
        if (this.#abandoned) return false;
        this.#releasing = true;
        return true;
      });
      this.#releasing = false;
      if (gone) this.#locked = false;
    })();
    return this.#finishing;
  }

  /** Closes the state file once, if it is open. */
  async #closeStore(): Promise<void> {
    if (this.#store === undefined || this.#storeClosed) return;
    this.#storeClosed = true;
    try {
      await this.#store.close();
    } catch (error) {
      this.#say(`cannot close the state file ${this.#options.paths.state} (${errorCode(error)})`);
      this.#cleanupFailed = true;
    }
  }

  /**
   * Removes one of this run's locks and returns whether it is gone; when it stays, records that and,
   * unless kept on purpose, says why.
   */
  async #release(path: string, token: string, proceed: () => boolean): Promise<boolean> {
    try {
      const outcome = await releaseLock(this.#disk.fs, path, token, proceed);
      if (outcome === "gone") return true;
      if (outcome === "unreadable")
        this.#say(`the lock ${path} cannot be read, so it is left: check it, and remove it by hand`);
    } catch (error) {
      this.#say(`cannot remove the lock ${path} (${errorCode(error)})`);
    }
    this.#cleanupFailed = true;
    return false;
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

  /** Cleans up; a run that would end with 0 ends with 1 when the cleanup did not end as it should (a lock left stops the next run). */
  async #ended(code: number): Promise<number> {
    await this.#finish();
    if (this.#signalled()) return this.#stopped;
    return code === 0 && this.#cleanupFailed ? 1 : code;
  }

  async #work(): Promise<number> {
    const { definition, settings, paths, rows, keys, flags, io, system } = this.#options;
    const disk = this.#disk;
    const info = (token: string): LockInfo => ({
      pid: system.pid,
      host: system.hostname(),
      startedAt: system.now().toISOString(),
      token,
    });
    if (flags.unlock === true) {
      this.#guarded = true;
      const refused = await onFile(
        "check the lock",
        paths.lock,
        unlock(disk, system, { lock: paths.lock, guard: paths.guard }, info(this.#guardToken), () => {
          this.#guardFreed = true;
        }),
      );
      if (refused !== null) {
        this.#say(refused);
        return this.#ended(2);
      }
    }
    this.#taking = true;
    const taken = await onFile("make the lock", paths.lock, takeLock(disk, paths.lock, info(this.#token))).finally(
      () => {
        this.#taking = false;
      },
    );
    this.#locked = taken === "taken";
    if (taken === "held") {
      const holder = await readLock(disk.fs, paths.lock).catch(() => "unreadable" as const);
      const who =
        typeof holder === "string"
          ? "another run"
          : `process ${String(holder.pid)} on ${holder.host} since ${holder.startedAt}`;
      this.#say(`${paths.lock} is held by ${who}: if that run has stopped, run again with --unlock`);
      return this.#ended(2);
    }
    this.#store = await onFile(
      "open the state file",
      paths.state,
      openFileStore({
        disk,
        path: paths.state,
        cutPrefix: paths.cutPrefix,
        rows,
        warn: (line) => io.stderr.write(`${line}\n`),
      }),
    );
    if (this.#finishing !== undefined) {
      // A signal came while the state file was opened: the cleanup may have passed it by.
      await this.#closeStore();
      return this.#stopped;
    }
    const store = this.#store;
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
        return this.#ended(2);
      }
      io.stderr.write(
        `text-tagger: send up to ${plural(planned, "judgment", "judgments")} (${plural(rows.length, "row", "rows")} × ${plural(definition.axes.length, "axis", "axes")}) to ${settings.model}, one request each (the SDK may retry a request that fails)? [y/N] `,
      );
      const answer = ((await readLine(io.stdin)) ?? "").trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        this.#say("nothing was sent");
        return this.#ended(2);
      }
    }
    return this.#send(store, planned);
  }

  async #send(store: FileStore, planned: number): Promise<number> {
    const { definition, settings, paths, rows, keys, apiKey, io, system } = this.#options;
    this.#started = true;
    const startedAt = system.now().toISOString();
    const versions = packageVersions();
    const totals = zeroCounts();
    const byAxis = new Map(definition.axes.map((axis) => [axis.id, zeroCounts()]));
    let problem = false;
    for (;;) {
      if (this.#signalled()) return this.#stopped;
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
        if (this.#signalled()) return this.#stopped;
        this.#say(`a pass stopped: ${describe(error)}`);
        problem = true;
        break;
      }
      addCounts(totals, pass.totals);
      for (const axis of pass.axes) {
        const counts = byAxis.get(axis.axis);
        if (counts !== undefined) addCounts(counts, axis);
      }
      if (!pass.hasWork) break;
    }
    if (this.#signalled()) return this.#stopped;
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
        replaceFile(this.#disk, paths.out, encodeCsv(outputRows(definition, settings, keys, rows, store))),
      );
    } catch (error) {
      if (this.#signalled()) return this.#stopped;
      this.#say(describe(error));
      written = false;
    }
    const record = runRecord({
      version: ownVersion(),
      definition,
      settings,
      axes,
      totals,
      versions,
      rows: rows.length,
      planned,
      startedAt,
      finishedAt: system.now().toISOString(),
    });
    try {
      await onFile("write", paths.run, replaceFile(this.#disk, paths.run, new TextEncoder().encode(record)));
    } catch (error) {
      if (this.#signalled()) return this.#stopped;
      this.#say(describe(error));
      written = false;
    }
    const left = totals.failed + totals.stale + totals.unrecorded + totals.claimErrors + exhausted > 0 || store.failed;
    io.stdout.write(
      `${plural(rows.length, "row", "rows")} × ${plural(definition.axes.length, "axis", "axes")}: ${countsLine(totals, exhausted)}\n`,
    );
    for (const axis of axes) io.stdout.write(`  ${axis.id}: ${countsLine(axis, axis.exhausted)}\n`);
    if (written) io.stdout.write(`wrote ${paths.out} and ${paths.run}\n`);
    return this.#ended(problem || !written || left ? 1 : 0);
  }
}

/** Runs the command line with the process's standard streams, file system and signals. */
export function main(args: readonly string[], io: Io): Promise<number> {
  return runCommand(args, io, nodeSystem);
}
