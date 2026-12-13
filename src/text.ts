// The text sent for a row, built from its columns, and its fingerprint.
import { sha256Hex } from "./agents/sha256.ts";
import type { Span } from "./agents/substring.ts";

/**
 * One line per column, "name: value", joined with line breaks. Line breaks in a value become LF and
 * a byte order mark is dropped first; a column whose value is only white space is left out. spans
 * are where the values are in the text that is returned (built with it, so they always agree).
 */
export function assembleText(
  record: Readonly<Record<string, string>>,
  columns: readonly string[],
): { text: string; spans: Span[] } {
  const lines: string[] = [];
  const spans: Span[] = [];
  let offset = 0;
  for (const column of columns) {
    const raw = Object.hasOwn(record, column) ? record[column] : undefined;
    if (raw === undefined) throw new Error("assembleText: a column is missing from the record");
    const value = raw.replace(/\r\n?/g, "\n").replaceAll("\uFEFF", "");
    if (value.trim() === "") continue;
    if (lines.length > 0) offset += 1;
    const label = `${column}: `;
    spans.push({ start: offset + label.length, end: offset + label.length + value.length });
    lines.push(label + value);
    offset += label.length + value.length;
  }
  return { text: lines.join("\n"), spans };
}

/**
 * The sha256 (hex) of the text and where its values are: a row is judged again when its text
 * changes, and when only the split into columns changes (the quotes are checked inside the values).
 */
export async function fingerprint(text: string, spans: readonly Span[]): Promise<string> {
  return sha256Hex(JSON.stringify([text, spans.map((span) => [span.start, span.end])]));
}
