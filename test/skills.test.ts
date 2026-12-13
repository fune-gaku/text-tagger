// The skills shipped in skills/: each folder holds a SKILL.md whose frontmatter is what the Agent
// Skills specification asks for (a name that is the folder's, a description of at most 1024
// characters) and nothing more, and whose body stays short.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ANY_STRING: unknown = expect.any(String);
const ROOT = join(import.meta.dirname, "..", "skills");
const FOLDERS = readdirSync(ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

function read(folder: string): { front: unknown; body: string } {
  const text = readFileSync(join(ROOT, folder, "SKILL.md"), "utf8");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (match === null) throw new Error(`${folder}/SKILL.md has no frontmatter`);
  return { front: parse(match[1] ?? ""), body: match[2] ?? "" };
}

describe("the skills", () => {
  it("are the two this package ships", () => {
    expect(FOLDERS).toEqual(["text-tagger-define", "text-tagger-tag"]);
  });

  it.each(FOLDERS)("%s has a name that is its folder's, a short description, and nothing more", (folder) => {
    const { front, body } = read(folder);
    expect(front).toEqual({ name: folder, description: ANY_STRING });
    const description = typeof front === "object" && front !== null && "description" in front ? front.description : "";
    expect(typeof description === "string" ? description.length : 0).toBeGreaterThan(0);
    expect(typeof description === "string" ? description.length : 2000).toBeLessThanOrEqual(1024);
    expect(folder).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(folder.length).toBeLessThanOrEqual(64);
    expect(body.split("\n").length).toBeLessThan(500);
  });
});
