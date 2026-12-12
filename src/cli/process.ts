// The process around main: the signals it gets, and the exit once the streams are written out.
import type { Io, Signal } from "./main.ts";

/** The parts of a Node process this uses: process itself in the command, a stand-in in tests. */
export type Proc = {
  argv: readonly string[];
  stdin: Io["stdin"];
  stdout: OutStream;
  stderr: OutStream;
  on(signal: Signal, handler: () => void): unknown;
  exit(code: number): void;
};

type OutStream = {
  write(text: string, done?: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

const EXIT_CODES: Record<Signal, number> = { SIGINT: 130, SIGTERM: 143 };

/**
 * Runs main with the process's streams and signals, then exits with its code once the streams
 * have been written out. While main runs, a signal goes to the listeners main registered; with none
 * (before tag takes its lock, or during validate) it ends the process at once, and so does a second
 * signal, after main's listeners have had it. Once main has returned, a signal also ends the
 * process at once, with the signal's code.
 */
export async function runProcess(proc: Proc, run: (args: readonly string[], io: Io) => Promise<number>): Promise<void> {
  // A stream that fails later (a pipe closed at the other end) emits an error: it is dropped, so
  // what is printed or read never ends the process before the cleanup.
  const drop = (): void => undefined;
  proc.stdin.on("error", drop);
  proc.stdout.on("error", drop);
  proc.stderr.on("error", drop);
  const listeners: ((signal: Signal) => void)[] = [];
  let returned = false;
  let received = 0;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    proc.on(signal, () => {
      received += 1;
      if (!returned) for (const listener of listeners) listener(signal);
      // A second signal stops at once, without waiting for the streams to be written out.
      if (returned || listeners.length === 0 || received > 1) proc.exit(EXIT_CODES[signal]);
    });
  }
  const code = await run(proc.argv.slice(2), {
    stdin: proc.stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    signals: {
      on(listener) {
        listeners.push(listener);
      },
    },
  });
  returned = true;
  // Requests still on their way after a signal are dropped: the process ends here.
  proc.stdout.write("", () => {
    proc.stderr.write("", () => {
      proc.exit(code);
    });
  });
}
