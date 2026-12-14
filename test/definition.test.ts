import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { checkSettings, parseDefinition, parseSettings, type Issue } from "../src/index.ts";

const SOURCE = "reviews.yaml";

function definition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 1,
    name: "restaurant-reviews",
    version: "1",
    axes: [
      {
        id: "topic",
        label: "Topic",
        description: "What the review is about.",
        choices: [
          { name: "Food", description: "What was eaten." },
          { name: "Service", description: "How the staff acted." },
        ],
      },
    ],
    ...overrides,
  };
}

function axis(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "topic",
    label: "Topic",
    description: "What the review is about.",
    choices: [{ name: "Food", description: "What was eaten." }],
    ...overrides,
  };
}

function choices(names: string[]): { name: string; description: string }[] {
  return names.map((name) => ({ name, description: "A choice." }));
}

function issuesOf(text: string): Issue[] {
  const parsed = parseDefinition(text, SOURCE);
  return parsed.ok ? [] : parsed.issues;
}

function issuesFor(value: unknown): Issue[] {
  return issuesOf(stringify(value));
}

function pathsFor(value: unknown): string[] {
  return issuesFor(value).map((issue) => issue.path);
}

describe("parseDefinition", () => {
  it("returns the definition when it is valid", () => {
    const parsed = parseDefinition(stringify(definition()), SOURCE);
    expect(parsed).toEqual({ ok: true, value: definition() });
  });

  it("reads JSON as well", () => {
    expect(parseDefinition(JSON.stringify(definition()), SOURCE).ok).toBe(true);
  });

  it("says where and why, with the file it came from", () => {
    expect(issuesFor(definition({ format: 2 }))).toEqual([{ source: SOURCE, path: "/format", message: "must be 1" }]);
  });

  it.each([
    ["name", { name: "" }, "/name"],
    ["version", { version: "" }, "/version"],
    ["axes", { axes: [] }, "/axes"],
    ["an unknown key", { extra: true }, "/extra"],
  ])("stops a bad %s", (_what, overrides, path) => {
    expect(pathsFor(definition(overrides))).toEqual([path]);
  });

  it.each(["format", "name", "version", "axes"])("requires %s", (key) => {
    const value = Object.fromEntries(Object.entries(definition()).filter(([name]) => name !== key));
    expect(issuesFor(value)).toEqual([{ source: SOURCE, path: `/${key}`, message: "is required" }]);
  });

  it("lets an axis id of 59 characters through and stops 60", () => {
    expect(issuesFor(definition({ axes: [axis({ id: "x".repeat(59) })] }))).toEqual([]);
    expect(pathsFor(definition({ axes: [axis({ id: "x".repeat(60) })] }))).toEqual(["/axes/0/id"]);
  });

  it.each(["has space", "dot.ted", "", "名前"])("stops the axis id %j", (id) => {
    expect(pathsFor(definition({ axes: [axis({ id })] }))).toEqual(["/axes/0/id"]);
  });

  it.each(["__proto__", "constructor", "Constructor", "PROTOTYPE", "id", "ID"])(
    "stops the reserved axis id %s",
    (id) => {
      expect(issuesFor(definition({ axes: [axis({ id })] }))).toEqual([
        { source: SOURCE, path: "/axes/0/id", message: "is a reserved name" },
      ]);
    },
  );

  it("stops two axes with one id", () => {
    expect(issuesFor(definition({ axes: [axis(), axis()] }))).toEqual([
      { source: SOURCE, path: "/axes/1/id", message: "repeats the id of /axes/0" },
    ]);
  });

  it.each(["label", "description"])("stops an empty axis %s", (key) => {
    expect(pathsFor(definition({ axes: [axis({ [key]: "" })] }))).toEqual([`/axes/0/${key}`]);
  });

  it("takes 1 to 250 choices", () => {
    const names = (count: number): string[] => Array.from({ length: count }, (_, i) => `Choice ${String(i)}`);
    expect(pathsFor(definition({ axes: [axis({ choices: [] })] }))).toEqual(["/axes/0/choices"]);
    expect(pathsFor(definition({ axes: [axis({ choices: choices(names(250)) })] }))).toEqual([]);
    expect(pathsFor(definition({ axes: [axis({ choices: choices(names(251)) })] }))).toEqual(["/axes/0/choices"]);
  });

  it("takes choice names of 1 to 100 characters", () => {
    expect(pathsFor(definition({ axes: [axis({ choices: choices(["x".repeat(100)]) })] }))).toEqual([]);
    expect(pathsFor(definition({ axes: [axis({ choices: choices(["x".repeat(101)]) })] }))).toEqual([
      "/axes/0/choices/0/name",
    ]);
    expect(pathsFor(definition({ axes: [axis({ choices: choices([""]) })] }))).toEqual(["/axes/0/choices/0/name"]);
  });

  it.each(["=SUM(A1)", "+1", "-1", "@home", "\uFF1DSUM(A1)", "\uFF0B1", "\uFF0D1", "\uFF20home"])(
    "stops the choice name %j, which a spreadsheet would run",
    (name) => {
      expect(issuesFor(definition({ axes: [axis({ choices: choices([name]) })] }))).toEqual([
        {
          source: SOURCE,
          path: "/axes/0/choices/0/name",
          message: `starts with '${name.charAt(0)}', which a spreadsheet would read as a formula`,
        },
      ]);
    },
  );

  it.each(["Food\tDrink", "Food\nDrink", "Food\u0007"])("stops a control character in %j", (name) => {
    expect(issuesFor(definition({ axes: [axis({ choices: choices([name]) })] })).map((i) => i.message)).toContain(
      "contains a control character (a tab or line break, for example)",
    );
  });

  it.each([" Food", "Food ", "Food　"])("stops a space at either end of %j", (name) => {
    expect(issuesFor(definition({ axes: [axis({ choices: choices([name]) })] })).map((i) => i.message)).toEqual([
      "starts or ends with a space",
    ]);
  });

  it("stops one name twice in an axis, and lets it through in two axes", () => {
    expect(issuesFor(definition({ axes: [axis({ choices: choices(["Food", "Food"]) })] }))).toEqual([
      { source: SOURCE, path: "/axes/0/choices/1/name", message: "repeats the name of /axes/0/choices/0" },
    ]);
    expect(issuesFor(definition({ axes: [axis({ id: "a" }), axis({ id: "b" })] }))).toEqual([]);
  });

  it("stops an empty choice description and an unknown key in a choice", () => {
    const bad = { name: "Food", description: "", extra: 1 };
    expect(pathsFor(definition({ axes: [axis({ choices: [bad] })] }))).toEqual([
      "/axes/0/choices/0/extra",
      "/axes/0/choices/0/description",
    ]);
  });

  it("reports every problem at once, schema and rules together", () => {
    const value = definition({
      version: "",
      axes: [axis({ id: "x y" }), axis({ id: "dup", choices: choices(["=x"]) }), axis({ id: "dup" })],
    });
    expect(pathsFor(value)).toEqual(["/version", "/axes/0/id", "/axes/1/choices/0/name", "/axes/2/id"]);
  });

  it("rejects a __proto__ key as unknown, without touching prototypes", () => {
    expect(issuesOf("__proto__: { polluted: 1 }\n" + stringify(definition()))).toEqual([
      { source: SOURCE, path: "/__proto__", message: "is not a known key" },
    ]);
    expect(Object.prototype).not.toHaveProperty("polluted");
  });

  it("gives only the kind and place of a YAML error, never the line itself", () => {
    const secret = "SECRET-7f3a-do-not-print";
    const issues = issuesOf(`format: 1\nname: [${secret}\n`);
    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      expect(issue.message).toMatch(/^is not valid YAML \([A-Z_]+( at line \d+, column \d+)?\)$/);
      expect(JSON.stringify(issue)).not.toContain(secret);
    }
  });

  it("stops a duplicated key as YAML", () => {
    expect(issuesOf("name: a\nname: b\n")[0]?.message).toMatch(/^is not valid YAML \(DUPLICATE_KEY at line 2/);
  });

  it("stops a file that is not an object", () => {
    expect(issuesOf("")).toEqual([{ source: SOURCE, path: "", message: "must be an object" }]);
    expect(issuesOf("- 1\n")).toEqual([{ source: SOURCE, path: "", message: "must be an object" }]);
  });
});

describe("parseSettings", () => {
  const ANY_STRING: unknown = expect.any(String);
  const minimal = { model: "a-model", input: { id: "id", text: ["body"] } };

  function settingsIssues(value: unknown): Issue[] {
    const parsed = parseSettings(stringify(value), "settings.yaml");
    return parsed.ok ? [] : parsed.issues;
  }

  it("fills in the defaults", () => {
    expect(parseSettings(stringify(minimal), "settings.yaml")).toEqual({
      ok: true,
      value: {
        model: "a-model",
        agent: "openAIAgent",
        method: "a",
        evidence: "none",
        rejudge: "new",
        batch: 20,
        maxAttempts: 3,
        concurrency: 4,
        input: { id: "id", text: ["body"] },
      },
    });
  });

  it("defaults evidence to none with method a, and stops position or text there", () => {
    const parsed = parseSettings(stringify({ ...minimal, method: "a" }), "settings.yaml");
    expect(parsed.ok && parsed.value.evidence).toBe("none");
    for (const evidence of ["position", "text"]) {
      expect(settingsIssues({ ...minimal, method: "a", evidence })).toEqual([
        {
          source: "settings.yaml",
          path: "/evidence",
          message: "must be none with method a, which does not quote the text",
        },
      ]);
    }
    expect(settingsIssues({ ...minimal, method: "a", evidence: "none" })).toEqual([]);
  });

  it("stops position or text when method is not set, as the default method a, and says how to quote", () => {
    const issue = (source: string) => ({
      source,
      path: "/evidence",
      message: "must be none with method a, the default when method is not set; set method: bprime to quote the text",
    });
    for (const evidence of ["position", "text"]) {
      expect(settingsIssues({ ...minimal, evidence })).toEqual([issue("settings.yaml")]);
      const checked = checkSettings({ ...minimal, evidence }, "settings.yaml");
      expect(checked.ok ? [] : checked.issues).toEqual([issue("settings.yaml")]);
      const flagged = parseSettings(stringify(minimal), "settings.yaml", { evidence });
      expect(flagged.ok ? [] : flagged.issues).toEqual([issue("flags")]);
    }
    expect(settingsIssues({ ...minimal, evidence: "none" })).toEqual([]);
  });

  it("defaults evidence to position with method bprime, and takes position, text or none there", () => {
    const parsed = parseSettings(stringify({ ...minimal, method: "bprime" }), "settings.yaml");
    expect(parsed.ok && parsed.value.evidence).toBe("position");
    for (const evidence of ["position", "text", "none"]) {
      expect(settingsIssues({ ...minimal, method: "bprime", evidence })).toEqual([]);
    }
    const flagged = parseSettings(stringify({ ...minimal, evidence: "text" }), "settings.yaml", { method: "bprime" });
    expect(flagged.ok && [flagged.value.method, flagged.value.evidence]).toEqual(["bprime", "text"]);
  });

  it("reports the evidence rule together with other problems", () => {
    expect(settingsIssues({ ...minimal, method: "a", evidence: "position", batch: 0 }).map((i) => i.path)).toEqual([
      "/batch",
      "/evidence",
    ]);
    expect(settingsIssues({ ...minimal, evidence: "position", batch: 0 }).map((i) => i.path)).toEqual([
      "/batch",
      "/evidence",
    ]);
  });

  it("leaves a method that is not valid to the schema, without the evidence rule", () => {
    for (const method of [null, "b"]) {
      expect(settingsIssues({ ...minimal, method, evidence: "position" }).map((i) => i.path)).toEqual(["/method"]);
    }
  });

  it.each(["openAIAgent", "anthropicAgent", "agent:my-agent.v2", `agent:${"x".repeat(64)}`])(
    "takes the agent %s",
    (agent) => {
      expect(settingsIssues({ ...minimal, agent })).toEqual([]);
    },
  );

  it.each(["agent:", "agent:bad name", `agent:${"x".repeat(65)}`, "geminiAgent", "openaiagent"])(
    "stops the agent %s",
    (agent) => {
      expect(settingsIssues({ ...minimal, agent }).map((issue) => issue.path)).toEqual(["/agent"]);
    },
  );

  it.each([
    ["batch", 0, 1, 1000, 1001],
    ["maxAttempts", 0, 1, 20, 21],
    ["concurrency", 0, 1, 64, 65],
  ])("keeps %s inside its range", (key, below, low, high, above) => {
    expect(settingsIssues({ ...minimal, [key]: low })).toEqual([]);
    expect(settingsIssues({ ...minimal, [key]: high })).toEqual([]);
    expect(settingsIssues({ ...minimal, [key]: below }).map((issue) => issue.path)).toEqual([`/${key}`]);
    expect(settingsIssues({ ...minimal, [key]: above }).map((issue) => issue.path)).toEqual([`/${key}`]);
    expect(settingsIssues({ ...minimal, [key]: 1.5 }).map((issue) => issue.path)).toEqual([`/${key}`]);
  });

  it.each([
    ["method", "c"],
    ["evidence", "quote"],
    ["rejudge", "some"],
  ])("stops %s %j", (key, value) => {
    expect(settingsIssues({ ...minimal, [key]: value }).map((issue) => issue.message)).toEqual([
      expect.stringMatching(/^must be one of /),
    ]);
  });

  it("stops the id column among the text columns", () => {
    expect(settingsIssues({ model: "m", input: { id: "id", text: ["body", "id"] } })).toEqual([
      { source: "settings.yaml", path: "/input/text/1", message: "is the id column (input.id)" },
    ]);
  });

  it("puts the flags over the file, input.id and input.text each on its own, and names the flags", () => {
    const parsed = parseSettings(
      stringify({ ...minimal, batch: 5, input: { id: "no", text: ["body"] } }),
      "settings.yaml",
      {
        model: "b-model",
        input: { id: "id" },
      },
    );
    expect(parsed.ok && parsed.value).toMatchObject({
      model: "b-model",
      batch: 5,
      input: { id: "id", text: ["body"] },
    });
    const replaced = parseSettings(stringify(minimal), "settings.yaml", { input: { text: ["title", "body"] } });
    expect(replaced.ok && replaced.value.input.text).toEqual(["title", "body"]);
    const wrong = parseSettings(stringify({ ...minimal, concurrency: 0 }), "settings.yaml", {
      batch: "many",
      input: { text: ["id"] },
    });
    expect(wrong.ok ? [] : wrong.issues).toEqual([
      { source: "flags", path: "/batch", message: ANY_STRING },
      { source: "settings.yaml", path: "/concurrency", message: ANY_STRING },
      { source: "flags", path: "/input/text/0", message: "is the id column (input.id)" },
    ]);
  });

  it("needs model and the input columns", () => {
    expect(settingsIssues({}).map((issue) => issue.path)).toEqual(["/model", "/input"]);
    expect(settingsIssues({ model: "m", input: { id: "id", text: [] } }).map((issue) => issue.path)).toEqual([
      "/input/text",
    ]);
    expect(settingsIssues({ model: "m", input: { id: "id", text: ["a", "a"] } }).map((issue) => issue.path)).toEqual([
      "/input/text",
    ]);
  });
});
