#!/usr/bin/env node
// The text-tagger command: runs main with the process's streams and signals, then exits with its
// code once the streams have been written out. A signal that arrives while main is not listening
// for one (before tag takes its lock, or during validate) ends the process at once.
import { type Signal, main } from "./index.ts";

const listeners: ((signal: Signal) => void)[] = [];
const EXIT_CODES: Record<Signal, number> = { SIGINT: 130, SIGTERM: 143 };
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (listeners.length === 0) process.exit(EXIT_CODES[signal]);
    for (const listener of listeners) listener(signal);
  });
}

const code = await main(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  signals: {
    on(listener) {
      listeners.push(listener);
    },
  },
});
// Requests still on their way after a signal are dropped: the process ends here.
process.stdout.write("", () => {
  process.stderr.write("", () => {
    process.exit(code);
  });
});
