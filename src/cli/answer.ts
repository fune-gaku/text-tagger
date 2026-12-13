// The answer an agent gives for check and submit: a file named with --answer, or standard input with
// --answer -. Read the same way for both: no symbolic link followed, no wait on a FIFO, at most
// 1 MiB, and UTF-8. What it says is never printed: only where it came from and what was wrong.
import { constants } from "node:fs";
import { type FileSystem, type Handle, errorCode, isCode } from "./disk.ts";
import type { Io } from "./setup.ts";

/** The most bytes an answer may have: far more than an answer of tags and quotes. */
export const MOST_ANSWER_BYTES = 1024 * 1024;

const READ_FLAGS =
  constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

/** The answer; or what was wrong with it, as a line to say. */
export type ReadAnswer = { answer: string } | { problem: string };

export async function readAnswer(fs: FileSystem, given: string, stdin: Io["stdin"]): Promise<ReadAnswer> {
  const where = given === "-" ? "the answer on standard input" : `the answer file ${given}`;
  const bytes = given === "-" ? await fromStdin(stdin) : await fromFile(fs, given);
  if (typeof bytes === "string") return { problem: bytes };
  if (bytes === null) return { problem: `${where} is larger than 1 MiB` };
  try {
    return { answer: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { problem: `${where} cannot be read as UTF-8` };
  }
}

/** The file's bytes; null when there are more than the most; a line saying what failed. */
async function fromFile(fs: FileSystem, path: string): Promise<Uint8Array | null | string> {
  let handle: Handle;
  try {
    handle = await fs.open(path, READ_FLAGS);
  } catch (error) {
    if (isCode(error, "ELOOP")) return `the answer file ${path} is a symbolic link`;
    return `cannot read the answer file ${path} (${errorCode(error)})`;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return `the answer file ${path} is not a file`;
    // Where open cannot refuse a symbolic link (Windows), it follows one: the name must still be
    // this file, and not a link, once it is open.
    const named = await fs.lstat(path);
    if (named.isSymbolicLink()) return `the answer file ${path} is a symbolic link`;
    if (named.dev !== stats.dev || named.ino !== stats.ino) {
      return `the answer file ${path} was changed while it was opened`;
    }
    // One byte more than the most, so a file that grew after stat is still caught.
    const bytes = new Uint8Array(MOST_ANSWER_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset > MOST_ANSWER_BYTES ? null : bytes.slice(0, offset);
  } catch (error) {
    return `cannot read the answer file ${path} (${errorCode(error)})`;
  } finally {
    // Closing a file only read from changes nothing on the disk.
    await handle.close().catch(() => undefined);
  }
}

/** Standard input to its end; null when there are more bytes than the most; a line saying what failed. */
function fromStdin(stdin: Io["stdin"]): Promise<Uint8Array | null | string> {
  if (stdin.isTTY === true) {
    return Promise.resolve(
      "standard input is a terminal: give the answer through a pipe, or name a file with --answer",
    );
  }
  return new Promise((resolveRead) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const done = (result: Uint8Array | null | string): void => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onBroken);
      stdin.off("close", onBroken);
      stdin.pause();
      resolveRead(result);
    };
    // An input that fails, or closes without ending, gives no answer.
    const onBroken = (): void => {
      done("standard input could not be read to its end");
    };
    const onData = (chunk: unknown): void => {
      const bytes =
        typeof chunk === "string"
          ? new TextEncoder().encode(chunk)
          : chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(0);
      size += bytes.length;
      if (size > MOST_ANSWER_BYTES) {
        done(null);
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => {
      const all = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.length;
      }
      done(all);
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onBroken);
    stdin.on("close", onBroken);
    stdin.resume();
  });
}
