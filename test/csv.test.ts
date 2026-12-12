// The CSV the command reads and writes: decoding (byte order mark, Shift_JIS, bytes that cannot be
// read), RFC 4180 records, the table of rows, and the output with formulas made harmless. No
// message shows a cell.
import { describe, expect, it } from "vitest";
import { CsvError, decodeCsv, encodeCsv, parseCsv, readTable } from "../src/cli/csv.ts";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const INPUT = { id: "id", text: ["review"] };

function problems(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof CsvError) return error.problems;
    throw error;
  }
  throw new Error("it did not throw");
}

function table(text: string, input = INPUT): ReturnType<typeof readTable> {
  return readTable(parseCsv(text), input);
}

describe("decodeCsv", () => {
  it("reads UTF-8 with and without a byte order mark alike", () => {
    expect(decodeCsv(encode("\uFEFFid,review\n"), "utf-8")).toBe("id,review\n");
    expect(decodeCsv(encode("id,review\n"), "utf-8")).toBe("id,review\n");
  });

  it("reads Shift_JIS", () => {
    expect(decodeCsv(Buffer.from("69642c967b95b60a312c93fa967b0a", "hex"), "shift_jis")).toBe(
      "id,\u672C\u6587\n1,\u65E5\u672C\n",
    );
  });

  it("stops Shift_JIS that starts with a UTF-8 byte order mark", () => {
    expect(problems(() => decodeCsv(encode("\uFEFFid\n"), "shift_jis"))).toEqual([
      "the file starts with a UTF-8 byte order mark: try --encoding utf-8",
    ]);
  });

  it("names the row and the byte near what cannot be read, without the bytes, and the other encoding", () => {
    const bytes = Buffer.concat([encode("id,review\n1,ok\n2,secret "), Buffer.from([0xff]), encode(" text\n")]);
    expect(problems(() => decodeCsv(bytes, "utf-8"))).toEqual([
      "row 3 cannot be read as utf-8, near byte 25: check the file, or try --encoding shift_jis",
    ]);
    const sjis = Buffer.concat([encode("id\n"), Buffer.from([0x81])]);
    expect(problems(() => decodeCsv(sjis, "shift_jis"))).toEqual([
      "row 2 cannot be read as shift_jis, near byte 4: check the file, or try --encoding utf-8",
    ]);
  });

  it.each([
    ["a quoted cell with line breaks", 'id,review\n1,"a\nb\r\nc"\n2,', 3],
    ["rows ended by CR only", "id,review\r1,a\r2,", 3],
    ["rows ended by CRLF", "id,review\r\n1,a\r\n2,", 3],
    ["a doubled quote in a quoted cell", 'id,review\n1,"say ""a\nb"""\n2,', 3],
    ["the bad byte in a quoted cell after a line break", 'id,review\n1,"a\n', 2],
  ])("counts rows as the parser does: %s", (_what, before, row) => {
    const bytes = Buffer.concat([encode(before), Buffer.from([0xff])]);
    expect(problems(() => decodeCsv(bytes, "utf-8"))[0]).toMatch(new RegExp(`^row ${String(row)} cannot be read`));
  });

  it("counts the byte position from the start of the file, its byte order mark included", () => {
    const bytes = Buffer.concat([encode("\uFEFFid\n"), Buffer.from([0xff])]);
    expect(problems(() => decodeCsv(bytes, "utf-8"))[0]).toContain("row 2 cannot be read as utf-8, near byte 7:");
  });
});

describe("parseCsv", () => {
  it("reads quoted cells with commas, doubled quotes and line breaks, and numbers rows as a spreadsheet does", () => {
    expect(parseCsv('id,review\r\n1,"a, ""b""\nc"\r2,plain\n')).toEqual([
      { cells: ["id", "review"], row: 1, blank: false },
      { cells: ["1", 'a, "b"\nc'], row: 2, blank: false },
      { cells: ["2", "plain"], row: 3, blank: false },
    ]);
  });

  it("reads a last row without a line break, and empty cells", () => {
    expect(parseCsv("a,,b")).toEqual([{ cells: ["a", "", "b"], row: 1, blank: false }]);
    expect(parseCsv('a\n\n""\n')).toEqual([
      { cells: ["a"], row: 1, blank: false },
      { cells: [""], row: 2, blank: true },
      { cells: [""], row: 3, blank: false },
    ]);
  });

  it.each([
    ['id\n"never closed', "row 2: a quote is never closed"],
    ['id\n"closed"x', "row 2: something follows a closing quote in the same cell"],
    ['id\nab"c', "row 2: a quote inside a cell that does not start with one"],
  ])("stops %j", (text, message) => {
    expect(problems(() => parseCsv(text))).toEqual([message]);
  });
});

describe("readTable", () => {
  it("keeps the id and the text columns, and skips blank lines and rows with every cell empty", () => {
    expect(table("id,other,review\n1,x,Good\n,,\n\n2,y,Bad\n")).toEqual([
      { id: "1", row: 2, values: { review: "Good" } },
      { id: "2", row: 5, values: { review: "Bad" } },
    ]);
  });

  it("stops a row of empty cells whose count is not the header's, a quoted empty cell too", () => {
    expect(problems(() => table("id,review\n1,a\n,,\n"))).toEqual(["row 3 has 3 cells; the header has 2"]);
    expect(problems(() => table('id,review\n""\n'))).toEqual(["row 2 has 1 cells; the header has 2"]);
  });

  it("names header problems by column number or setting, never by name", () => {
    expect(problems(() => table("id,,Secret,Secret\n"))).toEqual([
      "column 2 of the header is empty",
      "columns 3 and 4 of the header are the same",
      "the column input.text[0] names is not in the header",
    ]);
    expect(problems(() => table("Secret text without a header\n"))).toEqual([
      "the column input.id names is not in the header",
      "the column input.text[0] names is not in the header",
    ]);
  });

  it("names row problems by row number only", () => {
    expect(problems(() => table("id,review\n1,a\n,secret\n1,b\n3\n"))).toEqual([
      "row 3 has no id",
      "rows 2 and 4 have the same id",
      "row 5 has 1 cells; the header has 2",
    ]);
  });

  it("lists at most 20 problems", () => {
    const rows = Array.from({ length: 25 }, () => ",x").join("\n");
    const listed = problems(() => table(`id,review\n${rows}\n`));
    expect(listed).toHaveLength(21);
    expect(listed.at(-1)).toBe("and 5 more");
  });

  it("stops an empty file", () => {
    expect(problems(() => table(""))).toEqual(["the file is empty: the first row must be the header"]);
  });
});

describe("encodeCsv", () => {
  const text = (rows: string[][]): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(encodeCsv(rows));

  it("writes a byte order mark, CRLF, every cell quoted and quotes doubled", () => {
    expect(
      text([
        ["id", "a"],
        ["1", 'say "hi"\nthen'],
      ]),
    ).toBe('\uFEFF"id","a"\r\n"1","say ""hi""\nthen"\r\n');
  });

  it.each(["=1", "+1", "-1", "@x", "\uFF1D1", "\uFF0B1", "\uFF0D1", "\uFF20x", "\tx", "\rx", "\nx"])(
    "puts ' before a cell that starts like a formula: %j",
    (cell) => {
      expect(text([[cell]])).toBe(`\uFEFF"'${cell}"\r\n`);
    },
  );

  it("leaves other cells as they are", () => {
    expect(text([["a=1", " -1", "x@y"]])).toBe('\uFEFF"a=1"," -1","x@y"\r\n');
  });
});
