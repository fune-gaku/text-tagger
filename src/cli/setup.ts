// What the commands share before they run: the streams and the system they are given, the flags,
// the definition and the settings, the input CSV, the files beside --out, and the words for what
// failed. Messages carry counts, file paths and setting values only: never the text, never a cell
// of the input, never an exception's message.
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import type { parseArgs } from "node:util";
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
import { TaggingError } from "../run.ts";
import { assembleText, fingerprint } from "../text.ts";
import { CsvError, ENCODINGS, type Encoding, decodeCsv, parseCsv, readTable } from "./csv.ts";
import { type FileSystem, LinkError, QueueClosedError, errorCode, isCode, nodeFileSystem } from "./disk.ts";
import { StateFileError, type StoreRow } from "./file-store.ts";
import type { Host } from "./lock.ts";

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

export const OPTIONS = {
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
  row: { type: "string" },
  axis: { type: "string" },
  answer: { type: "string" },
  attempt: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

export type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

/** Writes one line to standard error, after the command's name. */
export function sayTo(io: Io): (line: string) => void {
  return (line) => {
    io.stderr.write(`text-tagger: ${line}\n`);
  };
}

/** A value as the one line of JSON a command prints to standard output. */
export function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

type Loaded = { definition: Definition; settings: Settings | undefined } | { problems: string[] };

export async function load(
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

/** What a command that reads the input CSV needs first: the encoding, the definition and the settings. */
export type Setup = { encoding: Encoding; definition: Definition; settings: Settings };

/**
 * The encoding, then the definition and the settings (from --settings, with the flags over them);
 * or, having said what is wrong, null.
 */
export async function loadSetup(
  command: string,
  definitionPath: string,
  flags: Flags,
  io: Io,
  fs: FileSystem,
): Promise<Setup | null> {
  const say = sayTo(io);
  const encoding = ENCODINGS.find((each) => each === (flags.encoding ?? "utf-8"));
  if (encoding === undefined) {
    say(`--encoding must be one of ${ENCODINGS.join(", ")}`);
    return null;
  }
  const loaded = await load(definitionPath, flags.settings, overridesOf(flags), fs);
  if ("problems" in loaded) {
    for (const line of loaded.problems) say(line);
    return null;
  }
  const { definition, settings } = loaded;
  if (settings === undefined) {
    say(`${command} needs settings: --settings, or --model, --id and --text`);
    return null;
  }
  return { encoding, definition, settings };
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
export function debugLogging(): boolean {
  return (process.env.OPENAI_LOG ?? "").trim().toLowerCase() === "debug";
}

export type Paths = { out: string; state: string; lock: string; run: string; cutPrefix: string };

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

export async function planPaths(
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

export async function readRows(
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
      return { id: row.id, text, spans, fingerprint: await fingerprint(text, spans) };
    }),
  );
}

/** The rows of the input CSV; or, having said what is wrong with it, null. */
export async function readRowsOrSay(fs: FileSystem, path: string, setup: Setup, io: Io): Promise<StoreRow[] | null> {
  const rows = await readRows(fs, path, setup.encoding, setup.settings.input);
  if (rows.some((row) => typeof row === "string")) {
    for (const line of rows) if (typeof line === "string") sayTo(io)(line);
    return null;
  }
  return rows.filter((row) => typeof row !== "string");
}

export function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

/** A step failed on a file: which, and the error's code. */
export class FileStepError extends Error {
  constructor(what: string, path: string, error: unknown) {
    super(`cannot ${what} ${path} (${errorCode(error)})`);
    this.name = "FileStepError";
  }
}

export async function onFile<T>(what: string, path: string, step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (error) {
    if (error instanceof QueueClosedError || error instanceof StateFileError || error instanceof LinkError) throw error;
    throw new FileStepError(what, path, error);
  }
}

export function describe(error: unknown): string {
  if (error instanceof StateFileError || error instanceof FileStepError) return error.message;
  if (error instanceof LinkError) {
    return `cannot make ${error.path} (${error.code}): the folder's file system may not support hard links`;
  }
  if (error instanceof TaggingError) return error.message;
  return `unexpected error (${errorKind(error)})`;
}
