// The work reports samples (examples/work-reports/ja and en, copied into ./examples by
// scripts/test-pack.ts) with the installed package, as the READMEs run them: for each, validate through
// the text-tagger command, then tag with the same arguments through the package's /cli entry in this
// process, with fetch replaced so that nothing is sent. First, with the Japanese sample, a run whose
// requests are refused with HTTP 401 (to another output) stops at the first one: the installed SDK's
// error is told by its class name and status. The samples run method bprime with evidence text, so the
// replaced fetch answers each request with the axis's first choice and a quote from the report's text,
// and the output has each axis's tags and quotes. It is run from the folder the package was installed
// into, by scripts/test-pack.ts and in CI with the oldest Node the package supports. It writes only in
// new folders inside that one, and removes them; the command gets a made-up key.
/* global console, process, Response */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { parseDefinition } from "@fune-gaku/text-tagger";
import { main } from "@fune-gaku/text-tagger/cli";

const SAMPLES = [
  { lang: "ja", text: "内容" },
  { lang: "en", text: "report" },
];
const AXES = ["work", "environment", "system_gap"];
const REPORTS = 8;

const home = process.cwd();
const bin = realpathSync(join("node_modules", ".bin", "text-tagger"));
let refuse = true;
let sent = 0;
let sample = SAMPLES[0];
let axes = [];

/** The quote the made-up model answers with: the start of the report's text. */
function quoteOf(user) {
  const line = user.split("\n").find((each) => each.startsWith(`${sample.text}: `)) ?? "";
  return line.slice(sample.text.length + 2, sample.text.length + 10).trim();
}

globalThis.fetch = async (_input, init) => {
  sent += 1;
  if (refuse) {
    const error = { message: "made-up refusal", type: "invalid_request_error" };
    return new Response(JSON.stringify({ error }), { status: 401, headers: { "content-type": "application/json" } });
  }
  const body = JSON.parse(String(init?.body));
  const system = body.messages.find((message) => message.role === "system")?.content ?? "";
  const user = body.messages.find((message) => message.role === "user")?.content ?? "";
  const axis = axes.find((each) => system.includes(`${each.label}: ${each.description}`));
  const content = JSON.stringify({ tags: [{ name: axis?.choices[0]?.name ?? "", quote: quoteOf(user) }] });
  const reply = {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 0,
    model: body.model,
    choices: [{ index: 0, message: { role: "assistant", content, refusal: null }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  };
  return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
};
process.env.OPENAI_API_KEY = "made-up-key";
delete process.env.OPENAI_LOG;

let stderr = "";
const io = {
  stdin: Object.assign(Readable.from([]), { isTTY: false }),
  stdout: { write: () => true },
  stderr: {
    write: (text) => {
      stderr += text;
      return true;
    },
  },
};
const args = ["tag", "definition.yaml", "--settings", "settings.yaml", "--input", "reports.csv", "--out", "result.csv"];

/** The output's rows, each as its cells (every cell is in quotes; rows are joined with CRLF). */
function readRows(path) {
  const output = readFileSync(path, "utf8");
  if (!output.startsWith("﻿")) throw new Error("example-smoke: the output has no byte order mark");
  const rows = [];
  let row = [];
  for (const match of output.slice(1).matchAll(/"((?:[^"]|"")*)"(,|\r\n|$)/g)) {
    row.push(match[1].replaceAll('""', '"'));
    if (match[2] !== ",") {
      rows.push(row);
      row = [];
    }
  }
  return rows;
}

for (const each of SAMPLES) {
  sample = each;
  const work = mkdtempSync(join(home, "example-"));
  try {
    cpSync(join("examples", sample.lang), work, { recursive: true });
    const env = { PATH: process.env.PATH ?? "" };
    execFileSync(process.execPath, [bin, "validate", "definition.yaml", "--settings", "settings.yaml"], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    const definition = parseDefinition(readFileSync(join(work, "definition.yaml"), "utf8"), "definition.yaml");
    if (!definition.ok) throw new Error(`example-smoke: the ${sample.lang} definition does not parse`);
    axes = definition.value.axes;
    process.chdir(work);

    if (refuse) {
      const refused = await main([...args.slice(0, -1), "refused.csv", "--concurrency", "1", "--yes"], io);
      if (refused !== 1) throw new Error(`example-smoke: a refused tag ended with ${refused}, not 1`);
      if (sent !== 1) throw new Error(`example-smoke: a refused tag sent ${sent} requests, not 1`);
      if (!stderr.includes("(AuthenticationError, HTTP 401)")) {
        throw new Error("example-smoke: a refused tag did not name AuthenticationError");
      }
      refuse = false;
    }
    sent = 0;
    stderr = "";
    const code = await main([...args, "--yes"], io);
    if (code !== 0) throw new Error(`example-smoke: the ${sample.lang} tag ended with ${code}: ${stderr}`);
    const planned = REPORTS * AXES.length;
    if (sent !== planned)
      throw new Error(`example-smoke: the ${sample.lang} tag sent ${sent} requests, not ${planned}`);
    const [header, ...rows] = readRows("result.csv");
    const columns = [
      "id",
      ...AXES.flatMap((axis) => [axis, `${axis}.quotes`, `${axis}.key`, `${axis}.current`, `${axis}.failure`]),
    ];
    if (JSON.stringify(header) !== JSON.stringify(columns)) {
      throw new Error(`example-smoke: the ${sample.lang} output's header is not the 3 axes with quotes`);
    }
    if (rows.length !== REPORTS) throw new Error(`example-smoke: the ${sample.lang} output has not ${REPORTS} rows`);
    for (const row of rows) {
      AXES.forEach((_axis, index) => {
        const name = axes[index]?.choices[0]?.name ?? "";
        const [tags, quotes, key, current, failure] = row.slice(1 + index * 5, 6 + index * 5);
        if (tags !== name || !quotes.startsWith(`${name}: `) || quotes === `${name}: `) {
          throw new Error(`example-smoke: ${row[0]} in the ${sample.lang} output has not its tag and quote`);
        }
        if (!/^[0-9a-f]{64}$/.test(key) || current !== "yes" || failure !== "") {
          throw new Error(`example-smoke: ${row[0]} in the ${sample.lang} output is not a current success`);
        }
      });
    }
    const { settings } = JSON.parse(readFileSync("result.run.json", "utf8"));
    if (settings.method !== "bprime" || settings.evidence !== "text") {
      throw new Error(`example-smoke: the ${sample.lang} run record does not name method bprime and evidence text`);
    }
    console.log(
      `text-tagger: the ${sample.lang} work reports sample validated, and tag wrote ${rows.length} rows with tags and quotes`,
    );
  } finally {
    process.chdir(home);
    rmSync(work, { recursive: true, force: true });
  }
}
