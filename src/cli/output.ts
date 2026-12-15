// What the command writes after a run: the output CSV, one row per input row, and the run record.
// Neither copies the text, except the quotes when the settings ask for evidence: text.
import type { Refusal } from "../agents/error-kind.ts";
import type { Definition, Settings } from "../definition.ts";
import type { Entry } from "../rules.ts";
import type { Counts } from "../run.ts";
import type { LastFailure, StoreRow } from "./file-store.ts";

/** What the output reads from the store. */
export type Records = {
  entry(axis: string, id: string): Entry | undefined;
  lastFailure(axis: string, id: string): LastFailure | undefined;
};

/**
 * The output's rows, the header first: id, then for each axis its tags, their quotes (left out
 * with evidence: none), the result's key, whether the result is for the current key and text, and
 * the failure that is left. Quotes are empty when the text has changed since the result.
 */
export function outputRows(
  definition: Definition,
  settings: Settings,
  keys: ReadonlyMap<string, string>,
  rows: readonly StoreRow[],
  records: Records,
): string[][] {
  const withQuotes = settings.evidence !== "none";
  const header = ["id"];
  for (const axis of definition.axes) {
    header.push(axis.id);
    if (withQuotes) header.push(`${axis.id}.quotes`);
    header.push(`${axis.id}.key`, `${axis.id}.current`, `${axis.id}.failure`);
  }
  const lines = [header];
  for (const row of rows) {
    const cells = [row.id];
    for (const axis of definition.axes) {
      const key = keys.get(axis.id) ?? "";
      const entry = records.entry(axis.id, row.id);
      const result = entry?.result;
      const tags = result === undefined ? [] : ordered(result.tags, axis.choices);
      cells.push(tags.map((tag) => tag.name).join("\n"));
      if (withQuotes) {
        const sameText = result?.fingerprint === row.fingerprint;
        cells.push(sameText ? quoteLines(tags, row.text, settings.evidence).join("\n") : "");
      }
      cells.push(result?.key ?? "");
      if (result === undefined) cells.push("");
      else cells.push(result.key === key && result.fingerprint === row.fingerprint ? "yes" : "no");
      cells.push(failureCell(entry, key, row.fingerprint, records.lastFailure(axis.id, row.id), settings.maxAttempts));
    }
    lines.push(cells);
  }
  return lines;
}

type Tagged = { name: string; quotes: { start: number; end: number }[] };

/** The tags in the order of the axis's choices; names it no longer has (an older key's) after them. */
function ordered(tags: readonly Tagged[], choices: readonly { name: string }[]): Tagged[] {
  const known = choices.flatMap((choice) => tags.filter((tag) => tag.name === choice.name));
  const others = tags.filter((tag) => !choices.some((choice) => choice.name === tag.name));
  return [...known, ...others];
}

function quoteLines(tags: readonly Tagged[], text: string, evidence: Settings["evidence"]): string[] {
  return tags.flatMap((tag) =>
    tag.quotes.map((span) =>
      evidence === "text"
        ? `${tag.name}: ${text.slice(span.start, span.end)}`
        : `${tag.name} [${String(span.start)},${String(span.end)}]`,
    ),
  );
}

function failureCell(
  entry: Entry | undefined,
  key: string,
  fingerprint: string,
  last: LastFailure | undefined,
  maxAttempts: number,
): string {
  const failures = entry?.failures;
  if (failures === undefined || failures.key !== key || failures.fingerprint !== fingerprint) return "";
  const kinds = (last?.violations ?? []).map((violation) =>
    violation.kind === "error" && last?.error !== undefined ? `error ${last.error}` : violation.kind,
  );
  const attempts = `attempts ${String(failures.count)} of ${String(maxAttempts)}`;
  return kinds.length === 0 ? attempts : `${kinds.join(", ")} (${attempts})`;
}

export type AxisRun = { id: string; key: string; exhausted: number } & Counts;

/**
 * The run record: settings, counts and versions, and the kind of request the API refused if it
 * refused one; no text, no definition texts, no paths, no column names.
 */
export function runRecord(run: {
  version: string;
  definition: Definition;
  settings: Settings;
  axes: readonly AxisRun[];
  totals: Counts;
  refusal: Refusal | null;
  versions: Record<string, string>;
  rows: number;
  planned: number;
  startedAt: string;
  finishedAt: string;
}): string {
  const { settings } = run;
  const record = {
    format: 1,
    tool: { name: "text-tagger", version: run.version },
    definition: { name: run.definition.name, version: run.definition.version },
    settings: {
      model: settings.model,
      agent: settings.agent,
      method: settings.method,
      evidence: settings.evidence,
      rejudge: settings.rejudge,
      batch: settings.batch,
      maxAttempts: settings.maxAttempts,
      concurrency: settings.concurrency,
    },
    axes: run.axes,
    totals: run.totals,
    refusal: run.refusal,
    versions: run.versions,
    rows: run.rows,
    planned: run.planned,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}
