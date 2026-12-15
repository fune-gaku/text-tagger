// The 4M sample (examples/4m, copied into ./example by scripts/test-pack.ts) with the installed
// package, as the README runs it: validate through the text-tagger command, then tag with the same
// arguments through the package's /cli entry in this process, with fetch replaced so that nothing is
// sent. First a run whose requests are refused with HTTP 401 (to another output) stops at the first
// one: the installed SDK's error is told by its class name and status. The sample names no method, so tag runs the default method a and writes no quotes. It is run
// from the folder the package was installed into, by scripts/test-pack.ts and in CI with the oldest
// Node the package supports. It writes only in a new folder inside that one, and removes it; the
// command gets a made-up key.
/* global console, process, Response */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { main } from "@fune-gaku/text-tagger/cli";

const home = process.cwd();
const bin = realpathSync(join("node_modules", ".bin", "text-tagger"));
const work = mkdtempSync(join(home, "example-"));
try {
  cpSync("example", work, { recursive: true });
  const env = { PATH: process.env.PATH ?? "" };
  execFileSync(process.execPath, [bin, "validate", "definition.yaml", "--settings", "settings.yaml"], {
    cwd: work,
    env,
    encoding: "utf8",
  });

  let sent = 0;
  let refuse = true;
  globalThis.fetch = async (_input, init) => {
    sent += 1;
    if (refuse) {
      const error = { message: "made-up refusal", type: "invalid_request_error" };
      return new Response(JSON.stringify({ error }), { status: 401, headers: { "content-type": "application/json" } });
    }
    const body = JSON.parse(String(init?.body));
    const content = JSON.stringify({ reasoning: "The report names a person.", tags: [{ name: "Man" }] });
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
  process.chdir(work);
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
  const args = [
    "tag",
    "definition.yaml",
    "--settings",
    "settings.yaml",
    "--input",
    "reports.csv",
    "--out",
    "result.csv",
  ];
  const refused = await main([...args.slice(0, -1), "refused.csv", "--concurrency", "1", "--yes"], io);
  if (refused !== 1) throw new Error(`example-smoke: a refused tag ended with ${refused}, not 1`);
  if (sent !== 1) throw new Error(`example-smoke: a refused tag sent ${sent} requests, not 1`);
  if (!stderr.includes("(AuthenticationError, HTTP 401)")) {
    throw new Error("example-smoke: a refused tag did not name AuthenticationError");
  }
  refuse = false;
  sent = 0;
  stderr = "";
  const code = await main([...args, "--yes"], io);
  if (code !== 0) throw new Error(`example-smoke: tag ended with ${code}: ${stderr}`);
  if (sent !== 20) throw new Error(`example-smoke: tag sent ${sent} requests, not 20`);
  const output = readFileSync("result.csv", "utf8");
  if (!output.startsWith("\uFEFF")) throw new Error("example-smoke: the output has no byte order mark");
  const rows = output
    .slice(1)
    .split("\r\n")
    .filter((line) => line !== "");
  const tagged = rows.slice(1).filter((line) => /^"R\d\d","Man","[0-9a-f]{64}","yes",""$/.test(line));
  if (rows.length !== 21 || tagged.length !== 20) throw new Error("example-smoke: the output has not 20 tagged rows");
  const { settings } = JSON.parse(readFileSync("result.run.json", "utf8"));
  if (settings.method !== "a" || settings.evidence !== "none") {
    throw new Error("example-smoke: the run record does not name method a and evidence none");
  }
  console.log(`text-tagger: the 4M sample validated, and tag wrote ${tagged.length} tagged rows`);
} finally {
  process.chdir(home);
  rmSync(work, { recursive: true, force: true });
}
