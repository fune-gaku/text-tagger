// prompt and check: one row on one axis, with nothing sent and nothing kept. They touch neither the
// state file nor the lock. Each prints one line of JSON to standard output: prompt the texts that
// would be sent (the row's text among them, which is what it is for); check the tags, where their
// quotes are, and the violations (never the text or the answer).
import { render } from "../agents/render.ts";
import { type PreparedPrompt, checkAnswer, preparePrompts } from "../run.ts";
import { readAnswer } from "./answer.ts";
import type { StoreRow } from "./file-store.ts";
import { type Flags, type Io, type System, jsonLine, loadSetup, readRowsOrSay, sayTo } from "./setup.ts";

type Found = { prompt: PreparedPrompt; row: StoreRow };

/** The row named with --row and the axis named with --axis; or, having said what is wrong, null. */
async function findRow(
  command: string,
  definitionPath: string,
  flags: Flags,
  io: Io,
  system: System,
): Promise<Found | null> {
  const say = sayTo(io);
  if (flags.input === undefined || flags.row === undefined || flags.axis === undefined) {
    say(`${command} needs --input, --row and --axis`);
    return null;
  }
  const setup = await loadSetup(command, definitionPath, flags, io, system.fs);
  if (setup === null) return null;
  const rows = await readRowsOrSay(system.fs, flags.input, setup, io);
  if (rows === null) return null;
  // The id is a cell of the input: the message does not repeat it.
  const row = rows.find((each) => each.id === flags.row);
  if (row === undefined) {
    say(`no row of ${flags.input} has the id given with --row`);
    return null;
  }
  const prompts = await preparePrompts(setup.definition, setup.settings);
  const prompt = prompts.find((each) => each.axis === flags.axis);
  if (prompt === undefined) {
    say("the definition has no axis with the id given with --axis");
    return null;
  }
  return { prompt, row };
}

/** The texts that would be sent for the row on the axis: those tag sends, byte for byte. */
export function sentFor(prompt: PreparedPrompt, row: { text: string }): { system: string; user: string } {
  return { system: prompt.system, user: render(prompt.user, { text: row.text }) };
}

export async function promptCommand(definitionPath: string, flags: Flags, io: Io, system: System): Promise<number> {
  const found = await findRow("prompt", definitionPath, flags, io, system);
  if (found === null) return 2;
  const { prompt, row } = found;
  io.stdout.write(
    jsonLine({
      axis: prompt.axis,
      id: row.id,
      key: prompt.key,
      ...sentFor(prompt, row),
      answerType: prompt.answerType,
    }),
  );
  return 0;
}

export async function checkCommand(definitionPath: string, flags: Flags, io: Io, system: System): Promise<number> {
  if (flags.answer === undefined) {
    sayTo(io)("check needs --answer (a file, or - for standard input)");
    return 2;
  }
  const found = await findRow("check", definitionPath, flags, io, system);
  if (found === null) return 2;
  const read = await readAnswer(system.fs, flags.answer, io.stdin);
  if ("problem" in read) {
    sayTo(io)(read.problem);
    return 2;
  }
  const { prompt, row } = found;
  const checked = await checkAnswer(prompt, row, read.answer);
  io.stdout.write(jsonLine({ axis: prompt.axis, id: row.id, ...checked }));
  return checked.ok ? 0 : 1;
}
