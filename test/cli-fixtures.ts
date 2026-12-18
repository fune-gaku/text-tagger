// Shared by the command-line tests: a temporary folder with a made-up definition and input, a model
// answered by replacing fetch (the real openAIAgent and openai SDK send), a file system whose calls
// can be held or made to fail, and a way to run the command and collect what it printed.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { vi } from "vitest";
import { stringify } from "yaml";
import { parseCsv } from "../src/cli/csv.ts";
import { type FileSystem, type Handle, nodeFileSystem } from "../src/cli/disk.ts";
import { type Io, type Signal, type System, nodeSystem, runCommand } from "../src/cli/main.ts";
import { DEFINITION, RECORDS, bprimeAnswer } from "./tagging-fixtures.ts";

export const DEFINITION_YAML = stringify(DEFINITION);
export const SETTINGS_YAML = stringify({ model: "a-model", method: "bprime", input: { id: "id", text: ["review"] } });

/** A new folder with def.yaml, settings.yaml and in.csv (the made-up reviews). */
export function workspace(): { dir: string; path: (name: string) => string; remove: () => void } {
  // Its real path: the command works with real paths, and tests compare them (macOS links /var).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "text-tagger-cli-")));
  const path = (name: string): string => join(dir, name);
  writeFileSync(path("def.yaml"), DEFINITION_YAML);
  writeFileSync(path("settings.yaml"), SETTINGS_YAML);
  writeFileSync(path("in.csv"), csvOf([["id", "review"], ...RECORDS.map((record) => [record.id, record.review])]));
  return {
    dir,
    path,
    remove: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A CSV of the rows as given (quoted where needed), LF between rows. */
export function csvOf(rows: readonly (readonly string[])[]): string {
  return `${rows.map((cells) => cells.map((cell) => (/[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)).join(",")).join("\n")}\n`;
}

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}

/** The output CSV as rows of cells, without the byte order mark (read with the input's parser). */
export function readOutput(path: string): string[][] {
  const text = readText(path);
  if (!text.startsWith("\uFEFF")) throw new Error("the output has no byte order mark");
  return parseCsv(text.slice(1)).map((record) => record.cells);
}

/** The state file's events. */
export function readEvents(path: string): Record<string, unknown>[] {
  return readText(path)
    .split("\n")
    .filter((line) => line !== "")
    .map((line): Record<string, unknown> => {
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an event");
      return Object.fromEntries(Object.entries(value));
    });
}

export function completion(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 0,
      model: "a-model",
      choices: [{ index: 0, message: { role: "assistant", content, refusal: null }, finish_reason: "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/**
 * A failed answer with the status, and the code when given. x-should-retry: false keeps the openai SDK
 * from sending it again (it would retry a 429), so each failure is one request.
 */
export function failure(status: number, code?: string): Response {
  const error = { message: "made-up failure", type: "invalid_request_error", ...(code === undefined ? {} : { code }) };
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  });
}

/** One request the model received: the axis (from the system text) and the row's text. */
export type Request = { axis: string; text: string; model: string };

/** An axis as stubModel finds it in the system text. */
export type StubAxis = { id: string; label: string; description: string };

/**
 * Replaces fetch. The default reply answers like the made-up model of the one-pass tests. A request's
 * axis is the one of axes (by default the made-up definition's) whose label and description the
 * system text holds.
 */
export function stubModel(
  reply: (request: Request) => Response | Promise<Response> = answer,
  axes: readonly StubAxis[] = DEFINITION.axes,
): Request[] {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const messages = readMessages(body);
    const system = messages.find((message) => message.role === "system")?.content ?? "";
    const user = messages.find((message) => message.role === "user")?.content ?? "";
    const axis = axes.find((each) => system.includes(`${each.label}: ${each.description}`))?.id ?? "";
    const model = typeof body === "object" && body !== null && "model" in body ? String(body.model) : "";
    const request = { axis, text: user.replace(/^Text:\n/, ""), model };
    requests.push(request);
    return reply(request);
  });
  return requests;
}

function readMessages(body: unknown): { role: string; content: string }[] {
  if (typeof body !== "object" || body === null || !("messages" in body) || !Array.isArray(body.messages)) return [];
  return body.messages.flatMap((message: unknown) =>
    typeof message === "object" && message !== null && "role" in message && "content" in message
      ? [{ role: String(message.role), content: String(message.content) }]
      : [],
  );
}

export function answer(request: Request): Response {
  return completion(bprimeAnswer({ axis: request.axis, text: request.text, system: "", prompt: "", model: "" }));
}

/** A file-system call, held or failed by the hooks. */
export type FsHooks = {
  /** Called before each call, with its name and path: throw to fail it, return a promise to hold it. */
  before?: (call: string, path: string) => void | Promise<void>;
  /** The most bytes one write to path takes (0: none); undefined for all. */
  writeLimit?: (path: string) => number | undefined;
  /** The most bytes one read of path gives (0: none, as at the end of a file); undefined for all. */
  readLimit?: (path: string) => number | undefined;
};

export function failWith(code: string): Error {
  return Object.assign(new Error(`made-up ${code}`), { code });
}

/** The real file system, with every call recorded and passed through the hooks first. */
export function hookedFs(hooks: FsHooks = {}): FileSystem & { calls: [string, string][] } {
  const calls: [string, string][] = [];
  const through = async <T>(call: string, path: string, run: () => Promise<T>): Promise<T> => {
    calls.push([call, path]);
    await hooks.before?.(call, path);
    return run();
  };
  const wrap = (handle: Handle, path: string): Handle => ({
    write: (buffer, offset, length) =>
      through("write", path, async () => {
        const most = hooks.writeLimit?.(path);
        if (most === 0) return { bytesWritten: 0 };
        return handle.write(buffer, offset, most === undefined ? length : Math.min(most, length));
      }),
    read: (buffer, offset, length, position) =>
      through("read", path, async () => {
        const most = hooks.readLimit?.(path);
        if (most === 0) return { bytesRead: 0 };
        return handle.read(buffer, offset, most === undefined ? length : Math.min(most, length), position);
      }),
    sync: () => through("sync", path, () => handle.sync()),
    truncate: (length) => through("truncate", path, () => handle.truncate(length)),
    stat: () => through("fstat", path, () => handle.stat()),
    close: () => through("close", path, () => handle.close()),
  });
  return {
    calls,
    open: (path, flags) => through("open", path, async () => wrap(await nodeFileSystem.open(path, flags), path)),
    readFile: (path) => through("readFile", path, () => nodeFileSystem.readFile(path)),
    link: (existing, name) => through("link", name, () => nodeFileSystem.link(existing, name)),
    unlink: (path) => through("unlink", path, () => nodeFileSystem.unlink(path)),
    rename: (from, to) => through("rename", to, () => nodeFileSystem.rename(from, to)),
    stat: (path) => through("stat", path, () => nodeFileSystem.stat(path)),
    lstat: (path) => through("lstat", path, () => nodeFileSystem.lstat(path)),
    realpath: (path) => through("realpath", path, () => nodeFileSystem.realpath(path)),
    syncDir: (path) => through("syncDir", path, () => nodeFileSystem.syncDir(path)),
  };
}

/** A promise and the function that settles it: for holding a file-system call until a test lets it go. */
export function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Signals sent by the test. */
export function signalSource(): { on(listener: (signal: Signal) => void): void; send(signal: Signal): void } {
  const listeners: ((signal: Signal) => void)[] = [];
  return {
    on(listener) {
      listeners.push(listener);
    },
    send(signal) {
      for (const listener of listeners) listener(signal);
    },
  };
}

export type Ran = { code: number; stdout: string; stderr: string };

export type RunOptions = {
  /** What standard input gives (a line, for the question); nothing by default. */
  stdin?: string;
  /** Whether standard input is a terminal. */
  tty?: boolean;
  /** Standard input itself, in place of one that gives stdin. */
  stdinStream?: Readable;
  fs?: FileSystem;
  signals?: Io["signals"];
  system?: Partial<System>;
  /** Standard output and error throw on every write (what was written is still kept). */
  failingStreams?: boolean;
};

/** Runs the command in the folder's terms and collects its output. */
export function runCli(args: readonly string[], options: RunOptions = {}): Promise<Ran> & { output: () => Ran } {
  let stdout = "";
  let stderr = "";
  const stdin = Object.assign(
    options.stdinStream ?? Readable.from(options.stdin === undefined ? [] : [options.stdin]),
    { isTTY: options.tty ?? false },
  );
  const io: Io = {
    stdin,
    stdout: {
      write: (text: string) => {
        stdout += text;
        if (options.failingStreams === true) throw new Error("made-up EPIPE");
      },
    },
    stderr: {
      write: (text: string) => {
        stderr += text;
        if (options.failingStreams === true) throw new Error("made-up EPIPE");
      },
    },
  };
  if (options.signals !== undefined) io.signals = options.signals;
  const system: System = { ...nodeSystem, ...options.system, fs: options.fs ?? options.system?.fs ?? nodeFileSystem };
  const output = (): Ran => ({ code: -1, stdout, stderr });
  const running = runCommand(args, io, system).then((code) => ({ code, stdout, stderr }));
  return Object.assign(running, { output });
}

/** The arguments of a tag run in the folder, with --yes. */
export function tagArgs(path: (name: string) => string, ...more: string[]): string[] {
  return [
    "tag",
    path("def.yaml"),
    "--settings",
    path("settings.yaml"),
    "--input",
    path("in.csv"),
    "--out",
    path("out.csv"),
    "--yes",
    ...more,
  ];
}
