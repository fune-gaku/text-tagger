// The lock beside the output: one run at a time on one state file. It is made whole in one step
// (written to a temporary file, then linked to its name), so it is never seen half-written.
// --unlock takes a second lock first, so two unlocks cannot overlap, and removes the lock only when
// it can tell its process has gone: on this computer, with kill(pid, 0) answering ESRCH.
import { type Disk, type FileSystem, createByLink, errorCode, isCode } from "./disk.ts";

export type LockInfo = { pid: number; host: string; startedAt: string; token: string };

/** What the lock checks need from the process and the computer. */
export type Host = { pid: number; hostname(): string; kill(pid: number, signal: 0): void };

export async function takeLock(disk: Disk, path: string, info: LockInfo): Promise<"taken" | "held"> {
  const made = await createByLink(disk, path, `${JSON.stringify(info)}\n`);
  return made === "made" ? "taken" : "held";
}

/** The lock's content; "missing" when there is none, "unreadable" when it is not one this tool makes. */
export async function readLock(fs: FileSystem, path: string): Promise<LockInfo | "missing" | "unreadable"> {
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(path);
  } catch (error) {
    if (isCode(error, "ENOENT")) return "missing";
    throw error;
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
 * --unlock: removes the lock at lockPath when its process has gone. Returns why it will not, or
 * null when the lock is gone (or was not there). The unlock's own lock at guardPath is held
 * meanwhile, and released before returning; released is called once it is gone.
 */
export async function unlock(
  disk: Disk,
  host: Host,
  paths: { lock: string; guard: string },
  guard: LockInfo,
  released: () => void = () => undefined,
): Promise<string | null> {
  if ((await takeLock(disk, paths.guard, guard)) === "held") {
    return `another --unlock is running for this output (if none is, remove ${paths.guard} by hand)`;
  }
  try {
    return await disk.queue.run(async () => {
      const found = await readLock(disk.fs, paths.lock);
      if (found === "missing") return null;
      if (found === "unreadable")
        return `the lock ${paths.lock} is not one this tool makes: check it, and remove it by hand`;
      if (found.host !== host.hostname()) {
        return `the lock ${paths.lock} was taken on another computer (${found.host}): remove it there, or by hand`;
      }
      try {
        host.kill(found.pid, 0);
        return `process ${String(found.pid)}, which holds the lock ${paths.lock}, is still running`;
      } catch (error) {
        if (!isCode(error, "ESRCH")) {
          return `cannot tell whether process ${String(found.pid)}, which holds the lock ${paths.lock}, is running (${errorCode(error)})`;
        }
      }
      await disk.fs.unlink(paths.lock);
      return null;
    });
  } finally {
    // When this fails, the run's cleanup tries again and says so.
    await disk.queue
      .run(() => releaseLock(disk.fs, paths.guard, guard.token))
      .then(
        (outcome) => {
          if (outcome === "gone") released();
        },
        () => undefined,
      );
  }
}
