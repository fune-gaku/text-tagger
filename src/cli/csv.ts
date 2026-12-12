// The input CSV, read without a dependency (RFC 4180: comma, CRLF, LF or CR, quoted cells with ""
// and line breaks), and the output CSV, written for a spreadsheet. Nothing here quotes a cell in a
// message, the header included: in a CSV without a header the first line is text. Messages give
// row numbers as a spreadsheet counts them (the header is 1; a line break in a cell is not counted),
// column numbers and byte positions.

export type Encoding = "utf-8" | "shift_jis";
export const ENCODINGS: readonly Encoding[] = ["utf-8", "shift_jis"];

/** The input cannot be used: what is wrong and where, never what it says. */
export class CsvError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("; "));
    this.name = "CsvError";
    this.problems = problems;
  }
}

const OTHER: Record<Encoding, Encoding> = { "utf-8": "shift_jis", shift_jis: "utf-8" };

/**
 * The file's text. A UTF-8 byte order mark is dropped (and refused with shift_jis, which it
 * contradicts). Bytes that cannot be read stop with the row they are in, counted as parseCsv counts
 * rows, and the byte near them.
 */
export function decodeCsv(bytes: Uint8Array, encoding: Encoding): string {
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    if (encoding === "shift_jis") {
      throw new CsvError(["the file starts with a UTF-8 byte order mark: try --encoding utf-8"]);
    }
    start = 3;
  }
  const body = bytes.subarray(start);
  try {
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    const at = firstUnreadable(body, encoding);
    // The text before the byte reads (a character cut off at its end only adds a replacement).
    const before = new TextDecoder(encoding, { ignoreBOM: true }).decode(body.subarray(0, at));
    throw new CsvError([
      `row ${String(rowAtEnd(before))} cannot be read as ${encoding}, near byte ${String(start + at + 1)}: check the file, or try --encoding ${OTHER[encoding]}`,
    ]);
  }
}

/** Where reading fails, fed one byte at a time: the byte at which the decoder gives up. */
function firstUnreadable(body: Uint8Array, encoding: Encoding): number {
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  for (let index = 0; index < body.length; index += 1) {
    try {
      decoder.decode(body.subarray(index, index + 1), { stream: true });
    } catch {
      return index;
    }
  }
  // Only the end failed: a character cut off at the last byte.
  return Math.max(0, body.length - 1);
}

/** The row the end of text is in, counted as parseCsv counts rows: line breaks in a quoted cell do not count. */
function rowAtEnd(text: string): number {
  let row = 1;
  let quoted = false;
  let cellStart = true;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char === '"') {
        if (text[at + 1] === '"') at += 1;
        else quoted = false;
      }
    } else if (char === '"' && cellStart) {
      quoted = true;
      cellStart = false;
    } else if (char === ",") {
      cellStart = true;
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[at + 1] === "\n") at += 1;
      row += 1;
      cellStart = true;
    } else {
      cellStart = false;
    }
  }
  return row;
}

/**
 * A record of the file: its cells, its row number as a spreadsheet counts it, and whether its line
 * is blank (nothing on it, not even a quoted empty cell).
 */
export type CsvRecord = { cells: string[]; row: number; blank: boolean };

/** The records of the text. A quote out of place stops with its row. */
export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  const length = text.length;
  let at = 0;
  let row = 1;
  if (length === 0) return records;
  for (;;) {
    const cells: string[] = [];
    const start = at;
    for (;;) {
      if (text[at] === '"') {
        let value = "";
        at += 1;
        for (;;) {
          const quote = text.indexOf('"', at);
          if (quote === -1) throw new CsvError([`row ${String(row)}: a quote is never closed`]);
          value += text.slice(at, quote);
          if (text[quote + 1] === '"') {
            value += '"';
            at = quote + 2;
            continue;
          }
          at = quote + 1;
          break;
        }
        const next = text[at];
        if (at < length && next !== "," && next !== "\r" && next !== "\n") {
          throw new CsvError([`row ${String(row)}: something follows a closing quote in the same cell`]);
        }
        cells.push(value);
      } else {
        let end = at;
        while (end < length) {
          const char = text[end];
          if (char === "," || char === "\r" || char === "\n") break;
          if (char === '"') {
            throw new CsvError([`row ${String(row)}: a quote inside a cell that does not start with one`]);
          }
          end += 1;
        }
        cells.push(text.slice(at, end));
        at = end;
      }
      if (text[at] !== ",") break;
      at += 1;
    }
    records.push({ cells, row, blank: at === start });
    if (at >= length) break;
    if (text[at] === "\r") at += 1;
    if (text[at] === "\n") at += 1;
    if (at >= length) break;
    row += 1;
  }
  return records;
}

/** A row of the input: its id, its row number, and its text columns. */
export type InputRow = { id: string; row: number; values: Record<string, string> };

const MOST_PROBLEMS = 20;

/**
 * The rows, checked against the header and the settings' input: every problem at once (up to a
 * limit), each by row or column number, or by the setting that names a missing column.
 */
export function readTable(records: readonly CsvRecord[], input: { id: string; text: readonly string[] }): InputRow[] {
  const header = records[0];
  if (header === undefined) throw new CsvError(["the file is empty: the first row must be the header"]);
  const problems: string[] = [];
  const firstColumn = new Map<string, number>();
  header.cells.forEach((name, index) => {
    const column = String(index + 1);
    if (name === "") problems.push(`column ${column} of the header is empty`);
    const first = firstColumn.get(name);
    if (first === undefined) firstColumn.set(name, index + 1);
    else if (name !== "") problems.push(`columns ${String(first)} and ${column} of the header are the same`);
  });
  const idIndex = header.cells.indexOf(input.id);
  if (idIndex === -1) problems.push("the column input.id names is not in the header");
  const textIndexes = input.text.map((column, index) => {
    const found = header.cells.indexOf(column);
    if (found === -1) problems.push(`the column input.text[${String(index)}] names is not in the header`);
    return found;
  });
  if (problems.length > 0) throw new CsvError(limit(problems));
  const rows: InputRow[] = [];
  const firstRow = new Map<string, number>();
  for (const record of records.slice(1)) {
    // A blank line, or a row of empty cells, one for each column, is passed over.
    const empty = record.cells.every((cell) => cell === "");
    if (record.blank || (empty && record.cells.length === header.cells.length)) continue;
    if (record.cells.length !== header.cells.length) {
      problems.push(
        `row ${String(record.row)} has ${String(record.cells.length)} cells; the header has ${String(header.cells.length)}`,
      );
      continue;
    }
    const id = record.cells[idIndex] ?? "";
    if (id === "") {
      problems.push(`row ${String(record.row)} has no id`);
      continue;
    }
    const first = firstRow.get(id);
    if (first !== undefined) {
      problems.push(`rows ${String(first)} and ${String(record.row)} have the same id`);
      continue;
    }
    firstRow.set(id, record.row);
    // fromEntries defines each column as its own property, whatever its name.
    const values: Record<string, string> = Object.fromEntries(
      input.text.map((column, index) => [column, record.cells[textIndexes[index] ?? -1] ?? ""]),
    );
    rows.push({ id, row: record.row, values });
  }
  if (problems.length > 0) throw new CsvError(limit(problems));
  return rows;
}

function limit(problems: string[]): string[] {
  if (problems.length <= MOST_PROBLEMS) return problems;
  return [...problems.slice(0, MOST_PROBLEMS), `and ${String(problems.length - MOST_PROBLEMS)} more`];
}

// A spreadsheet reads a cell that starts with one of these as a formula: in a Japanese locale the
// full-width signs too (OWASP, CSV Injection). Such a cell gets a leading apostrophe.
const FORMULA_START = /^[=+\-@\uFF1D\uFF0B\uFF0D\uFF20\t\r\n]/;

/** The output: UTF-8 with a byte order mark, CRLF between rows, every cell quoted. */
export function encodeCsv(rows: readonly (readonly string[])[]): Uint8Array {
  const lines = rows.map((cells) => cells.map(quoteCell).join(","));
  return new TextEncoder().encode(`\uFEFF${lines.join("\r\n")}\r\n`);
}

function quoteCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}
