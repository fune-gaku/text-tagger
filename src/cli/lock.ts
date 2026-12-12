// The lock beside the output: one run at a time on one state file. It is made whole in one step
// (written to a temporary file, then linked to its name), so it is never seen half-written.
// The tool never removes a lock it did not take: when one is there, it says whose it is and, on
// this computer, whether a process with that number is running, and the person removes it.
import { constants } from "node:fs";
import { type Disk, type FileSystem, type Handle, createByLink, errorCode, isCode } from "./disk.ts";

export type LockInfo = { pid: number; host: string; startedAt: string; token: string };

/** What the lock checks need from the process and the computer. */
export type Host = { pid: number; hostname(): string; kill(pid: number, signal: 0): void };

export async function takeLock(disk: Disk, path: string, info: LockInfo): Promise<"taken" | "held"> {
  const made = await createByLink(disk, path, `${JSON.stringify(info)}\n`);
  return made === "made" ? "taken" : "held";
}

// A lock is read without following a symbolic link and without waiting on a FIFO.
const READ_FLAGS =
  constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
/** Far more than the lock this tool writes. */
const MOST_BYTES = 4096;

/**
 * The lock's content; "missing" when nothing has its name, "unreadable" when what has it is not a
 * lock this tool makes (a symbolic link, a FIFO or another kind of file, or content of another shape).
 */
export async function readLock(fs: FileSystem, path: string): Promise<LockInfo | "missing" | "unreadable"> {
  let handle: Handle;
  try {
    handle = await fs.open(path, READ_FLAGS);
  } catch (error) {
    if (isCode(error, "ELOOP")) return "unreadable";
    // Where a symbolic link is followed (Windows), one that leads nowhere still has the name.
    if (isCode(error, "ENOENT")) return (await hasName(fs, path)) ? "unreadable" : "missing";
    throw error;
  }
  let bytes: Uint8Array;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MOST_BYTES) return "unreadable";
    bytes = new Uint8Array(stats.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) return "unreadable";
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return "unreadable";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "unreadable";
  const keys = Object.keys(value);
  const pid: unknown = "pid" in value ? value.pid : undefined;
  const host: unknown = "host" in value ? value.host : undefined;
  const startedAt: unknown = "startedAt" in value ? value.startedAt : undefined;
  const token: unknown = "token" in value ? value.token : undefined;
  if (
    keys.length !== 4 ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof host !== "string" ||
    host === "" ||
    typeof startedAt !== "string" ||
    typeof token !== "string" ||
    token === ""
  ) {
    return "unreadable";
  }
  return { pid, host, startedAt, token };
}

async function hasName(fs: FileSystem, path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    if (isCode(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * Removes the lock if it is still this run's (its token); someone else's is left. proceed is asked
 * last, just before the removal starts: when it says no, this run's lock stays. Returns "gone" when
 * no lock of this run's is there any more, "kept" when proceed said no, and "unreadable" when a
 * lock is there that cannot be read (whose it is cannot be told, so it is left).
 */
export async function releaseLock(
  fs: FileSystem,
  path: string,
  token: string,
  proceed: () => boolean = () => true,
): Promise<"gone" | "kept" | "unreadable"> {
  const found = await readLock(fs, path);
  if (found === "unreadable") return "unreadable";
  if (found === "missing" || found.token !== token) return "gone";
  if (!proceed()) return "kept";
  try {
    await fs.unlink(path);
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
  return "gone";
}

/**
 * Why the run cannot start, for the person who decides whether to remove the lock: whose it is
 * and, on this computer, whether a process with its number is running (kill(pid, 0)). Nothing is
 * removed, and nothing is said to have stopped: the host name may name more than one computer.
 */
export function describeHolder(host: Host, path: string, holder: LockInfo | "missing" | "unreadable"): string {
  if (holder === "missing") {
    return `${path} was held when this run tried to take it, and was gone when it was read: if that run has stopped, run again`;
  }
  if (holder === "unreadable") {
    return `${path} is there but is not one this tool makes: check it, and remove it if no run is using this output`;
  }
  const held = `${path} is held by process ${String(holder.pid)} on ${holder.host} since ${holder.startedAt}`;
  const then = "if that run has stopped, remove the lock and run again";
  if (holder.host !== host.hostname()) {
    return `${held}; this computer's host name is another (${host.hostname()}): ${then}`;
  }
  try {
    host.kill(holder.pid, 0);
  } catch (error) {
    if (isCode(error, "ESRCH")) return `${held}; no process with that number is running on this computer: ${then}`;
    // EPERM: there is such a process, which this user may not signal.
    if (!isCode(error, "EPERM")) {
      return `${held}; whether a process with that number is running cannot be told (${errorCode(error)}): ${then}`;
    }
  }
  return `${held}; a process with that number is running on this computer: if it is that run, wait for it to end; ${then}`;
}
