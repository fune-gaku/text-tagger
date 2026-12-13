// The command line: the arguments, and which command runs. Messages go to standard error, in
// English, with counts, file paths and setting values only: never the text, never a cell of the
// input, never an exception's message. What a command prints for a person or an agent to read goes
// to standard output.
import { parseArgs } from "node:util";
import { nextCommand, submitCommand } from "./agent-route.ts";
import { checkCommand, promptCommand } from "./inspect.ts";
import { type Flags, type Io, OPTIONS, type System, describe, load, nodeSystem, sayTo } from "./setup.ts";
import { tag } from "./tag.ts";
import { ownVersion } from "./versions.ts";

export { nodeSystem };
export type { Io, Signal, System } from "./setup.ts";

export const USAGE = `Usage:
  text-tagger validate <definition> [--settings <settings>]
  text-tagger tag <definition> --input <input.csv> --out <result.csv> [--settings <settings>]
                  [--encoding utf-8|shift_jis] [--model <name>] [--agent <name>] [--method bprime|a]
                  [--evidence none|position|text] [--rejudge new|all] [--batch <n>]
                  [--max-attempts <n>] [--concurrency <n>] [--id <column>] [--text <column>]...
                  [--yes]
  text-tagger prompt <definition> --input <input.csv> --row <id> --axis <axis> [settings]
  text-tagger check <definition> --input <input.csv> --row <id> --axis <axis>
                    --answer <answer.json|-> [settings]
  text-tagger next <definition> --input <input.csv> --out <result.csv> [settings]
  text-tagger submit <definition> --input <input.csv> --out <result.csv> --attempt <id>
                     --answer <answer.json|-> [settings]
  text-tagger --help | --version

[settings] is --settings <settings>, --encoding and the setting flags of tag, without --batch and
--concurrency.

tag sends each row's text to the model with OPENAI_API_KEY, keeps what it finds in
<result>.state.jsonl, and writes <result>.csv and <result>.run.json.

prompt prints, as JSON, what would be sent for one row on one axis, the row's text among it; check
checks an answer for it. Neither sends or keeps anything.

next and submit are for an agent that answers by itself (--agent agent:<name>), one judgment at a
time, through the same state file and lock as tag: next prints a judgment to answer as JSON, the
row's text among it, or writes <result>.csv when none is left; submit checks the answer and keeps it.`;

const SETTING_FLAGS = [
  "settings",
  "encoding",
  "model",
  "agent",
  "method",
  "evidence",
  "rejudge",
  "max-attempts",
  "id",
  "text",
];

/**
 * The flags each command takes. --version is in none: it stands alone, and with a command it would
 * be passed over, and tag would send.
 */
const COMMAND_FLAGS: Record<string, ReadonlySet<string>> = {
  validate: new Set(["settings", "help"]),
  tag: new Set([...SETTING_FLAGS, "input", "out", "batch", "concurrency", "yes", "help"]),
  prompt: new Set([...SETTING_FLAGS, "input", "row", "axis", "help"]),
  check: new Set([...SETTING_FLAGS, "input", "row", "axis", "answer", "help"]),
  next: new Set([...SETTING_FLAGS, "input", "out", "help"]),
  submit: new Set([...SETTING_FLAGS, "input", "out", "attempt", "answer", "help"]),
};

const COMMANDS: Record<string, (definitionPath: string, flags: Flags, io: Io, system: System) => Promise<number>> = {
  validate: (definitionPath, flags, io, system) => validate(definitionPath, flags.settings, io, system),
  tag,
  prompt: promptCommand,
  check: checkCommand,
  next: nextCommand,
  submit: submitCommand,
};

/** Runs the command line and returns the exit code. */
export async function runCommand(args: readonly string[], given: Io, system: System): Promise<number> {
  let unwritten = false;
  const stdout = unfailing(given.stdout, () => {
    unwritten = true;
  });
  const io: Io = { ...given, stdout, stderr: unfailing(given.stderr) };
  try {
    return await command(args, io, system, () => unwritten);
  } catch (error) {
    // A tag run handles what fails once it has started; anything that reaches here came first.
    io.stderr.write(`text-tagger: ${describe(error)}\n`);
    return 2;
  }
}

/**
 * The stream, but a write that throws is dropped: what the run prints never stops it from
 * putting the state file back, closing it or releasing the lock.
 */
function unfailing(stream: Io["stdout"], onFail: () => void = () => undefined): Io["stdout"] {
  return {
    write(text) {
      try {
        return stream.write(text);
      } catch {
        onFail();
        return false;
      }
    },
  };
}

/** The commands whose result is the JSON they print: if it cannot be written, they have not succeeded. */
const PRINTS_RESULT = new Set(["prompt", "check", "next", "submit"]);

async function command(args: readonly string[], io: Io, system: System, unwritten: () => boolean): Promise<number> {
  const say = sayTo(io);
  let parsed: { values: Flags; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    // parseArgs names the argument it did not expect: something typed on the command line.
    const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    const known = typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_") && error instanceof Error;
    say(known ? error.message : "the arguments cannot be read");
    io.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help === true) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (values.version === true && command === undefined) {
    io.stdout.write(`${ownVersion()}\n`);
    return 0;
  }
  const run = command === undefined ? undefined : Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  const allowed = command === undefined ? undefined : COMMAND_FLAGS[command];
  if (command === undefined || run === undefined || allowed === undefined || rest.length !== 1) {
    if (command !== undefined && run === undefined) say(`unknown command: ${command}`);
    else if (command !== undefined) say(`${command} takes one definition file`);
    io.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const definitionPath = rest[0] ?? "";
  const extra = Object.keys(values).filter((name) => !allowed.has(name));
  if (extra.length > 0) {
    say(`${command} does not take --${extra[0] ?? ""}`);
    return 2;
  }
  const code = await run(definitionPath, values, io, system);
  if (PRINTS_RESULT.has(command) && unwritten()) {
    say("the result could not be written to standard output");
    return code === 0 ? 1 : code;
  }
  return code;
}

async function validate(
  definitionPath: string,
  settingsPath: string | undefined,
  io: Io,
  system: System,
): Promise<number> {
  const loaded = await load(definitionPath, settingsPath, undefined, system.fs);
  if ("problems" in loaded) {
    for (const line of loaded.problems) io.stderr.write(`text-tagger: ${line}\n`);
    return 2;
  }
  const { definition } = loaded;
  const axes = definition.axes.length;
  io.stdout.write(
    `${definitionPath}: ${definition.name} ${definition.version}, ${String(axes)} ${axes === 1 ? "axis" : "axes"}: valid${settingsPath === undefined ? "" : `; ${settingsPath}: valid`}\n`,
  );
  return 0;
}

/** Runs the command line with the process's standard streams, file system and signals. */
export function main(args: readonly string[], io: Io): Promise<number> {
  return runCommand(args, io, nodeSystem);
}
