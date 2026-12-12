import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Io, Signal } from "../src/cli/main.ts";
import { type Proc, runProcess } from "../src/cli/process.ts";

/** A process whose stream writes finish only when the test lets them, and whose exits are kept. */
function fakeProcess(): Proc & { exits: number[]; send(signal: Signal): void; flush(): void; break(): void } {
  const handlers = new Map<Signal, () => void>();
  const waiting: (() => void)[] = [];
  const outStream = (): Proc["stdout"] & { fail(): void } => {
    const errors: ((error: Error) => void)[] = [];
    return {
      write(_text: string, done?: () => void): boolean {
        if (done !== undefined) waiting.push(done);
        return true;
      },
      on(_event, listener) {
        errors.push(listener);
      },
      // As an event emitter does, an error with no listener is thrown.
      fail() {
        if (errors.length === 0) throw new Error("made-up EPIPE, not handled");
        for (const listener of errors) listener(new Error("made-up EPIPE"));
      },
    };
  };
  const stdout = outStream();
  const stderr = outStream();
  const stdin = Object.assign(Readable.from([]), { isTTY: false });
  const exits: number[] = [];
  return {
    argv: ["node", "text-tagger", "tag"],
    stdin,
    stdout,
    stderr,
    on(signal, handler) {
      handlers.set(signal, handler);
    },
    exit(code) {
      exits.push(code);
    },
    exits,
    send(signal) {
      handlers.get(signal)?.();
    },
    flush() {
      while (waiting.length > 0) waiting.shift()?.();
    },
    break() {
      stdin.emit("error", new Error("made-up EIO"));
      stdout.fail();
      stderr.fail();
    },
  };
}

describe("runProcess", () => {
  it("exits with main's code once the streams are written out", async () => {
    const proc = fakeProcess();
    let args: readonly string[] = [];
    await runProcess(proc, (given) => {
      args = given;
      return Promise.resolve(1);
    });
    expect(args).toEqual(["tag"]);
    expect(proc.exits).toEqual([]);
    proc.flush();
    expect(proc.exits).toEqual([1]);
  });

  it("drops an error that a stream emits later, while main runs", async () => {
    const proc = fakeProcess();
    let finish: (code: number) => void = () => undefined;
    const running = runProcess(proc, () => new Promise<number>((resolve) => (finish = resolve)));
    expect(() => {
      proc.break();
    }).not.toThrow();
    expect(proc.exits).toEqual([]);
    finish(1);
    await running;
    proc.flush();
    expect(proc.exits).toEqual([1]);
  });

  it("ends at once on a signal while main runs with no listener", async () => {
    const proc = fakeProcess();
    let finish: (code: number) => void = () => undefined;
    const running = runProcess(proc, () => new Promise<number>((resolve) => (finish = resolve)));
    proc.send("SIGTERM");
    expect(proc.exits).toEqual([143]);
    finish(0);
    await running;
  });

  it("gives the first signal to main's listeners, and ends at once on the second after they have it", async () => {
    const proc = fakeProcess();
    const heard: Signal[] = [];
    let finish: (code: number) => void = () => undefined;
    const running = runProcess(
      proc,
      (_args, io: Io) =>
        new Promise<number>((resolve) => {
          io.signals?.on((signal) => heard.push(signal));
          finish = resolve;
        }),
    );
    proc.send("SIGINT");
    expect(heard).toEqual(["SIGINT"]);
    expect(proc.exits).toEqual([]);
    proc.send("SIGTERM");
    expect(heard).toEqual(["SIGINT", "SIGTERM"]);
    expect(proc.exits).toEqual([143]);
    finish(143);
    await running;
  });

  it("ends with the signal's code when a signal comes after main returned, while the streams are written", async () => {
    const proc = fakeProcess();
    const heard: Signal[] = [];
    await runProcess(proc, (_args, io) => {
      io.signals?.on((signal) => heard.push(signal));
      return Promise.resolve(0);
    });
    proc.send("SIGINT");
    expect(proc.exits).toEqual([130]);
    expect(heard).toEqual([]);
  });
});
