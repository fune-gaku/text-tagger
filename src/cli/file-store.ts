// The store the command uses: the records live in memory, built again at each start from a state
// file that only grows (JSON Lines, one event per line: an attempt opened, an outcome written). It
// holds ids, keys, fingerprints and positions, never the text. The rules are the package's own
// (rules.ts): the same functions decide at the start, from the file, and while running.
import { dirname } from "node:path";
import { type Violation, isPlainRecord } from "../agents/guards.ts";
import type { Span } from "../agents/substring.ts";
import { readOutcome } from "../agents/store-write.ts";
import { type Entry, isExhausted, needsJudging, openAttempt, recordOutcome } from "../rules.ts";
import type { ClaimedRow, ExhaustedCounter, Outcome, Rejudge, Store } from "../store.ts";
import { APPEND_FLAGS, type Disk, type Handle, errorCode, isCode, removeTemp, writeAll } from "./disk.ts";

/** A row of the input: its id, the text sent, where the values are in it, and its fingerprint. */
export type StoreRow = { id: string; text: string; spans: Span[]; fingerprint: string };

/** The kinds of the last failure of a row on an axis, for the output. */
export type LastFailure = { violations: Violation[]; error?: string };

export type FileStore = Store &
  ExhaustedCounter & {
    /** A copy of the row's record on the axis. */
    entry(axis: string, id: string): Entry | undefined;
    /** The open attempt with this id: its axis and row, and the key and fingerprint it was opened for. */
    findOpen(attempt: string): FoundAttempt | undefined;
    lastFailure(axis: string, id: string): LastFailure | undefined;
    /** Whether an append failed: nothing more is written in this run. */
    readonly failed: boolean;
    /** Whether a failed append could not be taken back: the lock must stay. */
    readonly rollbackFailed: boolean;
    close(): Promise<void>;
  };

/** An attempt that is open, and where. */
export type FoundAttempt = { axis: string; id: string; key: string; fingerprint: string };

/** The state file cannot be used as it is: which line, and why (never what the line says). */
export class StateFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateFileError";
  }
}

/**
 * The version of the events this writes. Raise it when what a field means changes: a file with
 * events of an earlier version is refused, not read with the new meaning. 2: the fingerprint holds
 * the spans as well as the text.
 */
const VERSION = 2;

type OpenEvent = {
  v: typeof VERSION;
  t: "open";
  axis: string;
  id: string;
  attempt: string;
  rejudge: Rejudge;
  key: string;
  fingerprint: string;
};
type WriteEvent = { v: typeof VERSION; t: "write"; axis: string; id: string; attempt: string; outcome: Outcome };
type Event = OpenEvent | WriteEvent;
/** A line that is JSON, but not an event of the shape this file writes. */
type Invalid = { invalid: true };
/** A line an earlier version wrote (v: 1): its fingerprints mean something else. */
type Older = { older: true };

const NEWLINE = 0x0a;

export type FileStoreOptions = {
  disk: Disk;
  /** The state file. */
  path: string;
  /** Where the cut-off end of the last line is kept: `${cutPrefix}.<uuid>.cut`. */
  cutPrefix: string;
  /** The rows of the input, in its order. */
  rows: readonly StoreRow[];
  /** Writes a line to standard error. */
  warn: (line: string) => void;
};

/**
 * Opens the state file (creating it), reads it back and returns the store. Every step that changes
 * the file is queued. Throws StateFileError when the file cannot be used; the file is then left as
 * it was.
 */
export async function openFileStore(options: FileStoreOptions): Promise<FileStore> {
  const { disk, path, rows } = options;
  const existed = await disk.queue.run(async () => {
    try {
      await disk.fs.lstat(path);
      return true;
    } catch (error) {
      if (isCode(error, "ENOENT")) return false;
      throw error;
    }
  });
  const handle = await disk.queue.run(async () => {
    let opened: Handle;
    try {
      opened = await disk.fs.open(path, APPEND_FLAGS);
    } catch (error) {
      if (isCode(error, "ELOOP")) throw new StateFileError(`the state file ${path} is a symbolic link`);
      throw error;
    }
    try {
      const stats = await opened.stat();
      if (!stats.isFile()) throw new StateFileError(`the state file ${path} is not a file`);
      if (stats.nlink > 1) throw new StateFileError(`the state file ${path} has another name (a hard link)`);
      // Where open cannot refuse a symbolic link (Windows), it follows one: the name must still be
      // this file, and not a link, once it is open.
      const named = await disk.fs.lstat(path);
      if (named.isSymbolicLink() || named.dev !== stats.dev || named.ino !== stats.ino) {
        throw new StateFileError(`the state file ${path} was changed while it was opened`);
      }
      // A new file is a new name in its folder.
      if (!existed) await disk.fs.syncDir(dirname(path));
    } catch (error) {
      await closeAfter(opened, options);
      throw error;
    }
    return opened;
  });
  try {
    return await readBack(options, handle, rows);
  } catch (error) {
    await closeAfter(handle, options);
    throw error;
  }
}

/** Closes the state file after what stopped it from being used: a close that fails is said too. */
async function closeAfter(handle: Handle, { path, warn }: FileStoreOptions): Promise<void> {
  try {
    await handle.close();
  } catch (error) {
    warn(`text-tagger: cannot close the state file ${path} (${errorCode(error)})`);
  }
}

/** All of the file, as long as it was when this started: a read that ends sooner stops the run. */
async function readAll(handle: Handle, path: string): Promise<Uint8Array> {
  const { size } = await handle.stat();
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
    if (bytesRead === 0) {
      throw new StateFileError(
        `the state file ${path} ended at byte ${String(offset)} of ${String(size)} while it was read: it is left as it was`,
      );
    }
    offset += bytesRead;
  }
  return bytes;
}

async function readBack(options: FileStoreOptions, handle: Handle, rows: readonly StoreRow[]): Promise<FileStore> {
  const { disk, path, cutPrefix, warn } = options;
  const bytes = await disk.queue.run(() => readAll(handle, path));
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const state = new State(rowsById);
  const end = bytes.lastIndexOf(NEWLINE) + 1;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let start = 0;
  let line = 0;
  while (start < end) {
    const stop = bytes.indexOf(NEWLINE, start);
    line += 1;
    const event = parseLine(decoder, bytes.subarray(start, stop));
    if (event === null) throw damaged(path, line, "cannot be read");
    if ("older" in event) throw older(path, line);
    const problem = state.replay(event);
    if (problem !== null) throw damaged(path, line, problem);
    start = stop + 1;
  }
  let size = bytes.length;
  if (end < bytes.length) {
    // The last line has no line break. A whole event that passes the checks is kept, and the line
    // break added; one that is read but fails them stops the run. Anything else (an append cut
    // off, or a broken line) is moved to a file of its own before the line is cut away.
    const tail = bytes.subarray(end);
    const event = parseLine(decoder, tail);
    // An earlier version's line stops the run before anything is added or cut.
    if (event !== null && "older" in event) throw older(path, line + 1);
    if (event !== null) {
      const problem = state.replay(event);
      if (problem !== null) throw damaged(path, line + 1, problem);
      await disk.queue.run(async () => {
        try {
          await writeAll(handle, new Uint8Array([NEWLINE]));
          await handle.sync();
        } catch (error) {
          throw new StateFileError(
            `the state file ${path} ends without a line break, and adding one failed (${errorCode(error)}): check it`,
          );
        }
      });
      size += 1;
    } else {
      const cut = `${cutPrefix}.${disk.uuid()}.cut`;
      await disk.queue.run(async () => {
        let made = false;
        try {
          // A file of that name that was there already is not this run's: an open that fails leaves it.
          const kept = await disk.fs.open(cut, "wx");
          made = true;
          try {
            await writeAll(kept, tail);
            await kept.sync();
          } finally {
            await kept.close();
          }
          await disk.fs.syncDir(dirname(cut));
        } catch (error) {
          let leftover = "";
          if (made) {
            try {
              await removeTemp(disk, cut);
            } catch (removal) {
              leftover = `; what was written to ${cut} could not be removed (${errorCode(removal)}): remove it by hand`;
            }
          }
          throw new StateFileError(
            `the state file ${path} ends in a line that cannot be read, and it could not be kept in ${cut} (${errorCode(error)}): the state file is left as it was${leftover}`,
          );
        }
        try {
          await handle.truncate(end);
          await handle.sync();
        } catch (error) {
          throw new StateFileError(
            `the state file ${path} ends in a line that cannot be read, which is kept in ${cut}, but cutting it off failed (${errorCode(error)}): check the state file`,
          );
        }
      });
      size = end;
      warn(
        `text-tagger: the last line of the state file could not be read and was cut off; its ${String(tail.length)} bytes are in ${cut}`,
      );
    }
  }
  return new Running(options, handle, state, size).store();
}

function damaged(path: string, line: number, reason: string): StateFileError {
  return new StateFileError(`the state file ${path} is damaged at line ${String(line)} (${reason})`);
}

function older(path: string, line: number): StateFileError {
  return new StateFileError(
    `the state file ${path} was written by an earlier version of text-tagger (line ${String(line)}), whose fingerprints mean something else: use another --out, or remove the state file and tag again`,
  );
}

/**
 * The line's event; Older for a line of an earlier version; Invalid for JSON of another shape; null
 * for a line that is not JSON at all.
 */
function parseLine(decoder: { decode(input: Uint8Array): string }, bytes: Uint8Array): Event | Invalid | Older | null {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  return readEvent(value);
}

const OPEN_KEYS = ["v", "t", "axis", "id", "attempt", "rejudge", "key", "fingerprint"];
const WRITE_KEYS = ["v", "t", "axis", "id", "attempt", "outcome"];

/** An event of the shape this file writes, and nothing more; Older for v: 1; Invalid otherwise. */
function readEvent(value: unknown): Event | Invalid | Older {
  if (!isPlainRecord(value)) return { invalid: true };
  const { v, t, axis, id, attempt } = value;
  if (v === 1) return { older: true };
  if (v !== VERSION || !isFilled(axis) || !isFilled(id) || !isFilled(attempt)) return { invalid: true };
  const keys = Object.keys(value);
  if (t === "open") {
    const { rejudge, key, fingerprint } = value;
    if (
      (rejudge !== "new" && rejudge !== "all") ||
      !isFilled(key) ||
      !isFilled(fingerprint) ||
      !sameKeys(keys, OPEN_KEYS)
    ) {
      return { invalid: true };
    }
    return { v, t, axis, id, attempt, rejudge, key, fingerprint };
  }
  if (t !== "write" || !sameKeys(keys, WRITE_KEYS)) return { invalid: true };
  const outcome = readOutcome(value.outcome);
  return outcome === null ? { invalid: true } : { v, t, axis, id, attempt, outcome };
}

function isFilled(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function sameKeys(keys: readonly string[], expected: readonly string[]): boolean {
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

/** The records, by axis and row, and what is checked as each event is applied. */
class State {
  readonly #entries = new Map<string, Map<string, Entry>>();
  readonly #failures = new Map<string, LastFailure>();
  readonly #attempts = new Set<string>();
  readonly #rows: ReadonlyMap<string, StoreRow>;

  constructor(rows: ReadonlyMap<string, StoreRow>) {
    this.#rows = rows;
  }

  get(axis: string, id: string): Entry | undefined {
    return this.#entries.get(axis)?.get(id);
  }

  lastFailure(axis: string, id: string): LastFailure | undefined {
    return this.#failures.get(JSON.stringify([axis, id]));
  }

  findOpen(attempt: string): FoundAttempt | undefined {
    for (const [axis, entries] of this.#entries) {
      for (const [id, entry] of entries) {
        const open = entry.open;
        if (open?.attempt === attempt) return { axis, id, key: open.key, fingerprint: open.fingerprint };
      }
    }
    return undefined;
  }

  /** Applies an event read back from the file; returns why it cannot be, or null. */
  replay(event: Event | Invalid): string | null {
    if ("invalid" in event) return "not an event this tool writes";
    if (event.t === "open") {
      if (this.#attempts.has(event.attempt)) return "an attempt id used twice";
      this.open(event);
      return null;
    }
    const problem = this.checkWrite(event);
    if (problem !== null) return problem;
    this.write(event);
    return null;
  }

  /** Why the write cannot be applied (a stale write included), or null. */
  checkWrite(event: WriteEvent): string | null {
    const open = this.get(event.axis, event.id)?.open;
    if (open?.attempt !== event.attempt) return "a write for an attempt that is not open";
    if (event.outcome.key !== open.key || event.outcome.fingerprint !== open.fingerprint) {
      return "a write whose key or text differs from its attempt's";
    }
    const row = this.#rows.get(event.id);
    if (row !== undefined && event.outcome.fingerprint === row.fingerprint && event.outcome.kind === "success") {
      const length = row.text.length;
      if (event.outcome.tags.some((tag) => tag.quotes.some((span) => span.end > length))) {
        return "a quote outside the row's text";
      }
    }
    return null;
  }

  open(event: OpenEvent): void {
    this.#attempts.add(event.attempt);
    const entry = openAttempt(
      this.get(event.axis, event.id),
      { attempt: event.attempt, key: event.key, fingerprint: event.fingerprint },
      event.rejudge,
    );
    this.#set(event.axis, event.id, entry);
  }

  /** Applies a write that checkWrite passed. */
  write(event: WriteEvent): void {
    const { entry } = recordOutcome(this.get(event.axis, event.id), event.attempt, event.outcome);
    if (entry !== undefined) this.#set(event.axis, event.id, entry);
    const mark = JSON.stringify([event.axis, event.id]);
    if (event.outcome.kind === "failure") {
      const failure: LastFailure = { violations: event.outcome.violations.map((each) => ({ ...each })) };
      if (event.outcome.error !== undefined) failure.error = event.outcome.error;
      this.#failures.set(mark, failure);
    } else {
      this.#failures.delete(mark);
    }
  }

  #set(axis: string, id: string, entry: Entry): void {
    let entries = this.#entries.get(axis);
    if (entries === undefined) {
      entries = new Map();
      this.#entries.set(axis, entries);
    }
    entries.set(id, entry);
  }
}

/** The store while the command runs: appends through the queue, and the memory follows the file. */
class Running {
  readonly #options: FileStoreOptions;
  readonly #handle: Handle;
  readonly #state: State;
  readonly #tried = new Set<string>();
  #size: number;
  #failed = false;
  #rollbackFailed = false;

  constructor(options: FileStoreOptions, handle: Handle, state: State, size: number) {
    this.#options = options;
    this.#handle = handle;
    this.#state = state;
    this.#size = size;
  }

  store(): FileStore {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the store's methods close over the running state
    const running = this;
    return {
      claim: (request) => running.claim(request),
      write: (target, outcome) => running.write(target, outcome),
      exhausted: (axis, key, maxAttempts) => Promise.resolve(running.exhausted(axis, key, maxAttempts)),
      entry: (axis, id) => copyEntry(running.#state.get(axis, id)),
      findOpen: (attempt) => running.#state.findOpen(attempt),
      lastFailure: (axis, id) => running.#state.lastFailure(axis, id),
      get failed() {
        return running.#failed;
      },
      get rollbackFailed() {
        return running.#rollbackFailed;
      },
      close: () => running.#handle.close(),
    };
  }

  async claim(request: {
    axis: string;
    key: string;
    batch: number;
    rejudge: Rejudge;
    maxAttempts: number;
  }): Promise<ClaimedRow[]> {
    if (this.#failed) throw new Error("the state file cannot be written");
    const claimed: ClaimedRow[] = [];
    for (const row of this.#options.rows) {
      if (claimed.length >= request.batch) break;
      const mark = JSON.stringify([request.axis, row.id]);
      if (this.#tried.has(mark)) continue;
      const entry = this.#state.get(request.axis, row.id);
      if (!needsJudging(entry, request.key, row.fingerprint, request.rejudge, request.maxAttempts)) continue;
      // Marked before the append is awaited, so a claim running at the same time passes this row by.
      this.#tried.add(mark);
      const event: OpenEvent = {
        v: VERSION,
        t: "open",
        axis: request.axis,
        id: row.id,
        attempt: this.#options.disk.uuid(),
        rejudge: request.rejudge,
        key: request.key,
        fingerprint: row.fingerprint,
      };
      const appended = await this.#options.disk.queue.run(async () => {
        if (!(await this.#append(event))) return false;
        this.#state.open(event);
        return true;
      });
      if (!appended) throw new Error("the state file cannot be written");
      claimed.push({ ...row, attempt: event.attempt, spans: row.spans.map((span) => ({ ...span })) });
    }
    return claimed;
  }

  async write(target: { axis: string; id: string; attempt: string }, given: Outcome): Promise<WriteStatusOf> {
    // The outcome is read again as the file will be read back: what is appended is what passes.
    const outcome = readOutcome(given);
    if (outcome === null) return "unrecorded";
    const event: WriteEvent = {
      v: VERSION,
      t: "write",
      axis: target.axis,
      id: target.id,
      attempt: target.attempt,
      outcome,
    };
    try {
      return await this.#options.disk.queue.run(async () => {
        if (this.#state.get(target.axis, target.id)?.open?.attempt !== target.attempt) return "stale";
        if (this.#state.checkWrite(event) !== null) return "unrecorded";
        if (!(await this.#append(event))) return "unrecorded";
        this.#state.write(event);
        return "written";
      });
    } catch {
      return "unrecorded";
    }
  }

  exhausted(axis: string, key: string, maxAttempts: number): number {
    return this.#options.rows.filter((row) =>
      isExhausted(this.#state.get(axis, row.id), key, row.fingerprint, maxAttempts),
    ).length;
  }

  /**
   * Appends one event and fsyncs, inside a queued step. On a failure the file is cut back to where
   * it was (and synced), so what was counted unrecorded is not read back later; nothing more is
   * appended in this run. If that cut fails too, the lock is to stay.
   */
  async #append(event: Event): Promise<boolean> {
    if (this.#failed) return false;
    const bytes = new TextEncoder().encode(`${JSON.stringify(event)}\n`);
    const before = this.#size;
    try {
      await writeAll(this.#handle, bytes);
      await this.#handle.sync();
      this.#size += bytes.length;
      return true;
    } catch (error) {
      this.#failed = true;
      // The file is put back, and whether that worked recorded, before anything is said.
      let undone: unknown = null;
      try {
        await this.#handle.truncate(before);
        await this.#handle.sync();
      } catch (undo) {
        this.#rollbackFailed = true;
        undone = undo;
      }
      const { path, warn } = this.#options;
      warn(
        `text-tagger: cannot write the state file ${path} (${errorCode(error)}): nothing more is recorded in this run`,
      );
      if (this.#rollbackFailed) {
        warn(
          `text-tagger: the state file ${path} could not be put back after that (${errorCode(undone)}): check its last line, then remove the lock and run again`,
        );
      }
      return false;
    }
  }
}

type WriteStatusOf = "written" | "stale" | "unrecorded";

function copyEntry(entry: Entry | undefined): Entry | undefined {
  if (entry === undefined) return undefined;
  const copy: Entry = {};
  if (entry.open !== undefined) copy.open = { ...entry.open };
  if (entry.result !== undefined) {
    copy.result = {
      ...entry.result,
      tags: entry.result.tags.map((tag) => ({ name: tag.name, quotes: tag.quotes.map((span) => ({ ...span })) })),
    };
  }
  if (entry.failures !== undefined) copy.failures = { ...entry.failures };
  return copy;
}
