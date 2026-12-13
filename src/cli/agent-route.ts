// next and submit: an agent that answers by itself tags the rows one judgment at a time, through the
// same state file and lock as tag. next hands out one judgment (its texts, which carry the row's
// text) or, with none left, writes the output CSV; submit checks an answer with the rules tag uses
// and keeps it. Each prints one line of JSON, and only after a cleanup that ended as it should.
import { outcomeOf } from "../agents/store-write.ts";
import type { Definition, Settings } from "../definition.ts";
import { type PreparedPrompt, checkAnswer, preparePrompts } from "../run.ts";
import type { ClaimedRow } from "../store.ts";
import { readAnswer } from "./answer.ts";
import { encodeCsv } from "./csv.ts";
import { replaceFile } from "./disk.ts";
import type { StoreRow } from "./file-store.ts";
import { sentFor } from "./inspect.ts";
import { outputRows } from "./output.ts";
import { type Context, type Ending, STOPPED, Session } from "./session.ts";
import {
  type Flags,
  type Io,
  type Paths,
  type System,
  describe,
  jsonLine,
  loadSetup,
  onFile,
  planPaths,
  readRowsOrSay,
  sayTo,
} from "./setup.ts";
import { packageVersions } from "./versions.ts";

type Route = {
  definition: Definition;
  settings: Settings;
  paths: Paths;
  rows: StoreRow[];
  prompts: PreparedPrompt[];
};

/** What next and submit both check before the lock: the files, the settings and the input. */
async function prepare(
  command: "next" | "submit",
  definitionPath: string,
  flags: Flags,
  io: Io,
  system: System,
): Promise<Route | null> {
  const say = sayTo(io);
  if (flags.input === undefined || flags.out === undefined) {
    say(`${command} needs --input and --out`);
    return null;
  }
  const setup = await loadSetup(command, definitionPath, flags, io, system.fs);
  if (setup === null) return null;
  const { definition, settings } = setup;
  // The agent's route has keys of its own, apart from the ones tag uses with a model it sends to.
  if (!settings.agent.startsWith("agent:")) {
    say(`${command} is for an agent that answers by itself: the agent must be agent:<name>, not ${settings.agent}`);
    return null;
  }
  const paths = await planPaths(system.fs, flags.out, {
    definition: definitionPath,
    settings: flags.settings,
    input: flags.input,
  });
  if (typeof paths === "string") {
    say(paths);
    return null;
  }
  const rows = await readRowsOrSay(system.fs, flags.input, setup, io);
  if (rows === null) return null;
  return { definition, settings, paths, rows, prompts: await preparePrompts(definition, settings) };
}

export async function nextCommand(definitionPath: string, flags: Flags, io: Io, system: System): Promise<number> {
  const route = await prepare("next", definitionPath, flags, io, system);
  if (route === null) return 2;
  if (route.settings.rejudge === "all") {
    // Each next is a process of its own, so "judged in this run" would never hold: the same
    // judgments would come back for ever.
    sayTo(io)("next does not take rejudge: all: use another --out to tag again, or tag");
    return 2;
  }
  return new Session({ paths: route.paths, rows: route.rows, io, system }).run((context) => next(route, context));
}

/** Hands out the first judgment left, axis by axis in the definition's order; with none left, writes the output CSV. */
async function next(route: Route, context: Context): Promise<Ending> {
  const { definition, settings, paths, rows, prompts } = route;
  const { store } = context;
  context.start();
  for (const prompt of prompts) {
    let claimed: ClaimedRow[];
    try {
      claimed = await store.claim({
        axis: prompt.axis,
        key: prompt.key,
        batch: 1,
        rejudge: settings.rejudge,
        maxAttempts: settings.maxAttempts,
      });
    } catch (error) {
      if (context.signalled()) return STOPPED;
      // The state file said what failed when its append failed; anything else is described here.
      if (!store.failed) context.say(describe(error));
      return { code: 1 };
    }
    const [row] = claimed;
    if (row !== undefined) {
      return {
        code: 0,
        output: jsonLine({
          done: false,
          attempt: row.attempt,
          axis: prompt.axis,
          id: row.id,
          ...sentFor(prompt, row),
          answerType: prompt.answerType,
        }),
      };
    }
  }
  let exhausted = 0;
  for (const prompt of prompts) exhausted += await store.exhausted(prompt.axis, prompt.key, settings.maxAttempts);
  const keys = new Map(prompts.map((prompt) => [prompt.axis, prompt.key]));
  const table = outputRows(definition, settings, keys, rows, store);
  try {
    await onFile("write", paths.out, replaceFile(context.disk, paths.out, encodeCsv(table)));
  } catch (error) {
    if (context.signalled()) return STOPPED;
    context.say(describe(error));
    return { code: 1 };
  }
  const notCurrent = countNotCurrent(definition, table);
  return { code: exhausted > 0 ? 1 : 0, output: jsonLine({ done: true, exhausted, notCurrent, out: paths.out }) };
}

/** The cells of the output whose current column says no: results for another key or another text. */
function countNotCurrent(definition: Definition, table: readonly (readonly string[])[]): number {
  const [header = [], ...body] = table;
  let count = 0;
  for (const axis of definition.axes) {
    const column = header.indexOf(`${axis.id}.current`);
    for (const line of body) if (line[column] === "no") count += 1;
  }
  return count;
}

export async function submitCommand(definitionPath: string, flags: Flags, io: Io, system: System): Promise<number> {
  const say = sayTo(io);
  if (flags.attempt === undefined || flags.answer === undefined) {
    say("submit needs --attempt and --answer (a file, or - for standard input)");
    return 2;
  }
  const route = await prepare("submit", definitionPath, flags, io, system);
  if (route === null) return 2;
  // Read before the lock: an answer that cannot be read changes nothing, and its attempt stays open.
  const read = await readAnswer(system.fs, flags.answer, io.stdin);
  if ("problem" in read) {
    say(read.problem);
    return 2;
  }
  const attempt = flags.attempt;
  return new Session({ paths: route.paths, rows: route.rows, io, system }).run((context) =>
    submit(route, attempt, read.answer, context),
  );
}

/**
 * Keeps the answer for the attempt, checked as tag checks the model's, if the attempt is still open
 * and its key and text are still the current ones; otherwise writes nothing and says stale.
 */
async function submit(route: Route, attempt: string, answer: string, context: Context): Promise<Ending> {
  const { rows, prompts } = route;
  const { store } = context;
  context.start();
  const found = store.findOpen(attempt);
  if (found === undefined) return { code: 1, output: jsonLine({ status: "stale" }) };
  const where = { axis: found.axis, id: found.id };
  const prompt = prompts.find((each) => each.axis === found.axis);
  const row = rows.find((each) => each.id === found.id);
  // A changed definition, settings or text since next: the quotes cannot be checked against the text answered.
  if (prompt === undefined || row === undefined || prompt.key !== found.key || row.fingerprint !== found.fingerprint) {
    return { code: 1, output: jsonLine({ status: "stale", ...where }) };
  }
  let judged: unknown;
  try {
    judged = { result: { ...(await checkAnswer(prompt, row, answer)), inputTokens: 0, outputTokens: 0 } };
  } catch (error) {
    if (context.signalled()) return STOPPED;
    // As tag keeps an error in the check: a failure that names its kind only.
    judged = { onError: { error } };
  }
  const outcome = outcomeOf(judged, { key: found.key, fingerprint: found.fingerprint, versions: packageVersions() });
  const status = await store.write({ axis: found.axis, id: found.id, attempt }, outcome);
  const ok = outcome.kind === "success";
  const violations = outcome.kind === "failure" ? outcome.violations : [];
  return {
    code: status === "written" && ok ? 0 : 1,
    output: jsonLine({ status, ...where, ok, violations }),
  };
}
