// The file operations the command uses, in one place: the file system (replaced in tests), the
// queue every change goes through, and the rules each change follows. Every write is checked to
// have written all its bytes; every new name (a created file, a link, a rename) is followed by an
// fsync of its folder before the next step, so a power cut cannot keep a later step and lose the
// name it relied on.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname } from "node:path";

export type Stats = { size: number; nlink: number; dev: number; ino: number; isFile(): boolean };

/** An open file: the calls the command makes on it. */
export interface Handle {
  write(buffer: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  sync(): Promise<void>;
  truncate(length: number): Promise<void>;
  stat(): Promise<Stats>;
  close(): Promise<void>;
}

/** The file system: node:fs/promises in the command, a wrapper around it in tests. */
export interface FileSystem {
  open(path: string, flags: string | number): Promise<Handle>;
  readFile(path: string): Promise<Uint8Array>;
  link(existing: string, name: string): Promise<void>;
  unlink(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  stat(path: string): Promise<Stats>;
  lstat(path: string): Promise<Stats & { isSymbolicLink(): boolean }>;
  realpath(path: string): Promise<string>;
  /** fsync of a folder, so the names made in it are kept. */
  syncDir(path: string): Promise<void>;
}

export const nodeFileSystem: FileSystem = {
  async open(path, flags) {
    const handle = await fsp.open(path, flags);
    return {
      write: (buffer, offset, length) => handle.write(buffer, offset, length, null),
      read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
      sync: () => handle.sync(),
      truncate: (length) => handle.truncate(length),
      stat: () => handle.stat(),
      close: () => handle.close(),
    };
  },
  readFile: (path) => fsp.readFile(path),
  link: (existing, name) => fsp.link(existing, name),
  unlink: (path) => fsp.unlink(path),
  rename: (from, to) => fsp.rename(from, to),
  stat: (path) => fsp.stat(path),
  lstat: (path) => fsp.lstat(path),
  realpath: (path) => fsp.realpath(path),
  async syncDir(path) {
    // Windows cannot open a folder to fsync it. There a new name lasts through a power cut only as far
    // as the file system keeps it: the tool does not promise more on Windows.
    if (process.platform === "win32") return;
    const handle = await fsp.open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

/** Opens for reading and appending, creating the file; a symbolic link in the last part is refused. */
export const APPEND_FLAGS =
  constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW);

/** Thrown by the queue once it is closed. */
export class QueueClosedError extends Error {
  constructor() {
    super("the run is stopping");
    this.name = "QueueClosedError";
  }
}

/** Thrown when a write takes no bytes. */
export class NothingWrittenError extends Error {
  readonly code = "nothing written";
  constructor() {
    super("a write took no bytes");
    this.name = "NothingWrittenError";
  }
}

/**
 * The one line every file change waits in: each runs alone, after the one before has finished.
 * close() stops new ones (they throw QueueClosedError) and waits for the one running.
 */
export class FileQueue {
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  get closed(): boolean {
    return this.#closed;
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new QueueClosedError());
    const result = this.#tail.then(() => {
      if (this.#closed) throw new QueueClosedError();
      return operation();
    });
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#tail;
  }
}

/** What a run uses to change files: the file system, the queue, and the temporary files it made. */
export type Disk = { fs: FileSystem; queue: FileQueue; temps: Set<string>; uuid: () => string };

export function createDisk(fs: FileSystem, uuid: () => string = randomUUID): Disk {
  return { fs, queue: new FileQueue(), temps: new Set(), uuid };
}

/** Writes every byte, however many calls it takes; a call that takes none is a failure. */
export async function writeAll(handle: Handle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > bytes.length - offset) {
      throw new NothingWrittenError();
    }
    offset += bytesWritten;
  }
}

/** The code of a file-system error (ENOENT, for example), for messages: never its message. */
export function errorCode(error: unknown): string {
  if (error instanceof NothingWrittenError) return error.code;
  const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : "error";
}

export function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/**
 * Writes bytes to a new file of a unique name beside target (created exclusively, so no file or
 * link of that name is used), then fsyncs it. Returns the temporary file's path; it is in
 * disk.temps until it is renamed or removed. One queued step.
 */
export async function writeTemp(disk: Disk, target: string, bytes: Uint8Array): Promise<string> {
  const temp = `${target}.${disk.uuid()}.tmp`;
  return disk.queue.run(async () => {
    // A file of that name that was there already is not this run's: an open that fails leaves it.
    const handle = await disk.fs.open(temp, "wx");
    disk.temps.add(temp);
    try {
      try {
        await writeAll(handle, bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      await removeTemp(disk, temp);
      throw error;
    }
    return temp;
  });
}

/** Removes a temporary file this run made; one that is gone already is fine. */
export async function removeTemp(disk: Disk, temp: string): Promise<void> {
  try {
    await disk.fs.unlink(temp);
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
  disk.temps.delete(temp);
}

/**
 * Replaces target with bytes: a temporary file is written and synced (one queued step), then
 * renamed over target and the folder synced (another). Stopping between the two leaves target as
 * it was, and the temporary file is removed by the stop.
 */
export async function replaceFile(disk: Disk, target: string, bytes: Uint8Array): Promise<void> {
  const temp = await writeTemp(disk, target, bytes);
  await disk.queue.run(async () => {
    try {
      await disk.fs.rename(temp, target);
    } catch (error) {
      await removeTemp(disk, temp);
      throw error;
    }
    disk.temps.delete(temp);
    await disk.fs.syncDir(dirname(target));
  });
}

/**
 * Makes name with the given content in one step: the content is written to a temporary file first,
 * then linked to name, so name never exists half-written. Returns "exists" when name is there
 * already. The folder is synced after the link.
 */
export async function createByLink(disk: Disk, name: string, content: string): Promise<"made" | "exists"> {
  const temp = await writeTemp(disk, name, new TextEncoder().encode(content));
  const made = await disk.queue.run(async () => {
    try {
      await disk.fs.link(temp, name);
      return true;
    } catch (error) {
      if (isCode(error, "EEXIST")) return false;
      throw new LinkError(name, errorCode(error));
    } finally {
      await removeTemp(disk, temp);
    }
  });
  if (!made) return "exists";
  try {
    await disk.queue.run(() => disk.fs.syncDir(dirname(name)));
  } catch (error) {
    // The name may not survive a power cut: take it away again, and stop.
    await disk.queue.run(() => disk.fs.unlink(name)).catch(() => undefined);
    throw error;
  }
  return "made";
}

/** A name could not be made with a link: the folder's file system may not support them. */
export class LinkError extends Error {
  readonly path: string;
  readonly code: string;
  constructor(path: string, code: string) {
    super(`cannot make ${basename(path)} (${code})`);
    this.name = "LinkError";
    this.path = path;
    this.code = code;
  }
}
