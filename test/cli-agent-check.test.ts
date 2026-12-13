// submit and check when checkAnswer throws, and a signal while it runs: checkAnswer is replaced here
// (in this file only) by one the test can make throw or hold.
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RunModule from "../src/run.ts";
import type { AnswerChecked } from "../src/run.ts";
import { type Ran, readEvents, readText, runCli, signalSource, workspace } from "./cli-fixtures.ts";

/** One place the replacement is kept: the mocked module reads it on each call. */
const control = vi.hoisted(() => {
  const state: { around: ((run: () => Promise<AnswerChecked>) => Promise<AnswerChecked>) | undefined } = {
    around: undefined,
  };
  return state;
});

vi.mock("../src/run.ts", async (importOriginal) => {
  const original = await importOriginal<typeof RunModule>();
  return {
    ...original,
    checkAnswer: (...args: Parameters<typeof original.checkAnswer>): Promise<AnswerChecked> => {
      const run = (): Promise<AnswerChecked> => original.checkAnswer(...args);
      return control.around === undefined ? run() : control.around(run);
    },
  };
});

let folder: ReturnType<typeof workspace>;
let path: (name: string) => string;

beforeEach(() => {
  folder = workspace();
  path = folder.path;
});

afterEach(() => {
  control.around = undefined;
  folder.remove();
});

const SECRET = "Zq7-secret-words";
const GOOD_ANSWER = '{"tags":[{"name":"Food","quote":"cake"}]}';

function args(command: "next" | "submit" | "check", ...more: string[]): string[] {
  const where =
    command === "check" ? ["--row", "r1", "--axis", "topic"] : ["--out", path("out.csv"), "--agent", "agent:test"];
  return [command, path("def.yaml"), "--settings", path("settings.yaml"), "--input", path("in.csv"), ...where, ...more];
}

async function attempt(): Promise<string> {
  const ran = await runCli(args("next"));
  const value: unknown = JSON.parse(ran.stdout);
  const found = typeof value === "object" && value !== null && "attempt" in value ? value.attempt : undefined;
  if (typeof found !== "string") throw new Error("next handed out nothing");
  return found;
}

function everything(ran: Ran): string {
  return `${ran.stdout}${ran.stderr}${readText(path("out.state.jsonl"))}`;
}

describe("a check that throws", () => {
  it("is kept by submit as a failure that names its kind only, and counted", async () => {
    const handed = await attempt();
    control.around = () => Promise.reject(new Error(SECRET));
    const ran = await runCli(args("submit", "--attempt", handed, "--answer", "-"), { stdin: GOOD_ANSWER });
    expect(ran.code).toBe(1);
    expect(JSON.parse(ran.stdout)).toEqual({
      status: "written",
      axis: "topic",
      id: "r1",
      ok: false,
      violations: [{ kind: "error", count: 1 }],
    });
    expect(readEvents(path("out.state.jsonl")).at(-1)).toMatchObject({
      t: "write",
      outcome: { kind: "failure", violations: [{ kind: "error", count: 1 }], error: "Error" },
    });
    expect(everything(ran)).not.toContain(SECRET);
  });

  it("ends check with 2, naming nothing but the kind", async () => {
    control.around = () => Promise.reject(new Error(SECRET));
    const ran = await runCli(args("check", "--answer", "-"), { stdin: GOOD_ANSWER });
    expect(ran.code).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("unexpected error (Error)");
    expect(ran.stderr).not.toContain(SECRET);
  });
});

describe("a signal while submit checks the answer", () => {
  it("writes nothing, prints nothing, releases the lock and leaves the attempt open", async () => {
    const handed = await attempt();
    const signals = signalSource();
    control.around = async (run) => {
      signals.send("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 50));
      return run();
    };
    const ran = await runCli(args("submit", "--attempt", handed, "--answer", "-"), { stdin: GOOD_ANSWER, signals });
    expect(ran.code).toBe(130);
    expect(ran.stdout).toBe("");
    expect(readEvents(path("out.state.jsonl")).map((event) => event.t)).toEqual(["open"]);
    expect(existsSync(path("out.lock"))).toBe(false);
    control.around = undefined;
    // The attempt is still open: submit can keep it now.
    const later = await runCli(args("submit", "--attempt", handed, "--answer", "-"), { stdin: GOOD_ANSWER });
    expect(later.code).toBe(0);
  });
});
