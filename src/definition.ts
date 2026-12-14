// Reads a definition file and a settings file from text (the caller reads the files) and checks
// them. Every problem is collected, with where it is and why; YAML syntax errors give only their
// kind and position, because the yaml library's messages quote the line, which may be private.
import { Ajv, type ErrorObject } from "ajv";
import { parseDocument } from "yaml";

/** The version of the definition-file format this package reads. */
export const DEFINITION_FORMAT = 1;

export type Choice = { name: string; description: string };
export type Axis = { id: string; label: string; description: string; choices: Choice[] };
export type Definition = { format: typeof DEFINITION_FORMAT; name: string; version: string; axes: Axis[] };

export type Method = "bprime" | "a";

/** The method when the settings do not name one. */
const DEFAULT_METHOD: Method = "a";

export type Evidence = "none" | "position" | "text";
export type Settings = {
  model: string;
  agent: string;
  method: Method;
  evidence: Evidence;
  rejudge: "new" | "all";
  batch: number;
  maxAttempts: number;
  concurrency: number;
  input: { id: string; text: string[] };
};

/**
 * Settings given another way than the settings file, such as command-line flags. Each key given
 * here takes the file's place (input.id and input.text each on their own); the values are checked
 * with the rest, and their issues name "flags" as their source.
 */
export type SettingsOverrides = { [K in Exclude<keyof Settings, "input">]?: unknown } & {
  input?: { id?: unknown; text?: unknown };
};

export type Issue = { source: string; path: string; message: string };
export type Parsed<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };

const nonEmpty = { type: "string", minLength: 1 } as const;

/** The JSON Schema of a definition file. A few rules (uniqueness, reserved ids, choice names) are checked in code too. */
export const definitionSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "text-tagger definition",
  type: "object",
  properties: {
    format: { const: DEFINITION_FORMAT, description: "The definition-file format." },
    name: { ...nonEmpty, description: "The definition's name." },
    version: { ...nonEmpty, description: "The definition's version: change it when a choice changes." },
    axes: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,59}$", description: "Unique; letters, digits, _ and -." },
          label: nonEmpty,
          description: nonEmpty,
          choices: {
            type: "array",
            minItems: 1,
            maxItems: 250,
            items: {
              type: "object",
              properties: {
                name: { type: "string", minLength: 1, maxLength: 100 },
                description: nonEmpty,
              },
              required: ["name", "description"],
              additionalProperties: false,
            },
          },
        },
        required: ["id", "label", "description", "choices"],
        additionalProperties: false,
      },
    },
  },
  required: ["format", "name", "version", "axes"],
  additionalProperties: false,
} as const;

const positiveInteger = (maximum: number) => ({ type: "integer", minimum: 1, maximum }) as const;

/** The JSON Schema of a settings file. Keys other than model and input have defaults. */
export const settingsSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "text-tagger settings",
  type: "object",
  properties: {
    model: nonEmpty,
    agent: {
      type: "string",
      pattern: "^(openAIAgent|anthropicAgent|agent:[A-Za-z0-9._-]{1,64})$",
      description: "openAIAgent, anthropicAgent, or agent:<name> for an agent that answers by itself.",
    },
    method: { enum: ["bprime", "a"] },
    evidence: { enum: ["none", "position", "text"] },
    rejudge: { enum: ["new", "all"] },
    batch: positiveInteger(1000),
    maxAttempts: positiveInteger(20),
    concurrency: positiveInteger(64),
    input: {
      type: "object",
      properties: {
        id: nonEmpty,
        text: { type: "array", minItems: 1, uniqueItems: true, items: nonEmpty },
      },
      required: ["id", "text"],
      additionalProperties: false,
    },
  },
  required: ["model", "input"],
  additionalProperties: false,
} as const;

type RawSettings = Partial<Omit<Settings, "input">> & Pick<Settings, "model" | "input">;

// Axis ids become object keys, and id is the output's first column.
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype", "id"]);
// A spreadsheet in a Japanese locale reads the full-width signs as a formula too (OWASP, CSV Injection).
const FORMULA_START = /^[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;
// eslint-disable-next-line no-control-regex -- control characters are what this looks for
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function parseDefinition(text: string, source: string): Parsed<Definition> {
  const read = readYaml(text, source);
  return read.ok ? checkDefinition(read.value, source) : read;
}

export function parseSettings(text: string, source: string, overrides?: SettingsOverrides): Parsed<Settings> {
  const read = readYaml(text, source);
  if (!read.ok) return read;
  if (overrides === undefined || !isRecord(read.value)) return checkSettings(read.value, source);
  const { value, given } = overlay(read.value, overrides);
  const checked = checkSettings(value, source);
  if (checked.ok) return checked;
  const fromFlags = (path: string): boolean => given.some((key) => path === key || path.startsWith(`${key}/`));
  return {
    ok: false,
    issues: checked.issues.map((issue) => (fromFlags(issue.path) ? { ...issue, source: "flags" } : issue)),
  };
}

/** The file's settings with the overrides in place, and the paths the overrides gave. */
function overlay(
  file: Record<string, unknown>,
  overrides: SettingsOverrides,
): { value: Record<string, unknown>; given: string[] } {
  const value: Record<string, unknown> = { ...file };
  const given: string[] = [];
  for (const [key, override] of Object.entries(overrides)) {
    if (key === "input" || override === undefined) continue;
    value[key] = override;
    given.push(`/${key}`);
  }
  const input = overrides.input;
  if (input !== undefined && (input.id !== undefined || input.text !== undefined)) {
    const merged: Record<string, unknown> = isRecord(file.input) ? { ...file.input } : {};
    if (input.id !== undefined) {
      merged.id = input.id;
      given.push("/input/id");
    }
    if (input.text !== undefined) {
      merged.text = input.text;
      given.push("/input/text");
    }
    value.input = merged;
  }
  return { value, given };
}

/** Checks a definition that is already data (read from YAML, or built in code). */
export function checkDefinition(value: unknown, source: string): Parsed<Definition> {
  const validate = new Ajv({ strict: true, allErrors: true }).compile<Definition>(definitionSchema);
  const rules = definitionRules(value, source);
  if (validate(value)) return rules.length === 0 ? { ok: true, value } : { ok: false, issues: rules };
  return { ok: false, issues: [...schemaIssues(validate.errors, source), ...rules] };
}

/** Checks settings that are already data, and fills in the defaults. */
export function checkSettings(value: unknown, source: string): Parsed<Settings> {
  const validate = new Ajv({ strict: true, allErrors: true }).compile<RawSettings>(settingsSchema);
  const rules = settingsRules(value, source);
  if (!validate(value)) return { ok: false, issues: [...schemaIssues(validate.errors, source), ...rules] };
  if (rules.length > 0) return { ok: false, issues: rules };
  const method = value.method ?? DEFAULT_METHOD;
  const evidence = value.evidence ?? (method === "bprime" ? "position" : "none");
  return {
    ok: true,
    value: {
      model: value.model,
      agent: value.agent ?? "openAIAgent",
      method,
      evidence,
      rejudge: value.rejudge ?? "new",
      batch: value.batch ?? 20,
      maxAttempts: value.maxAttempts ?? 3,
      concurrency: value.concurrency ?? 4,
      input: { id: value.input.id, text: [...value.input.text] },
    },
  };
}

function readYaml(text: string, source: string): { ok: true; value: unknown } | { ok: false; issues: Issue[] } {
  // prettyErrors (the default) fills in linePos; its longer message is not used.
  const document = parseDocument(text);
  if (document.errors.length > 0) {
    return {
      ok: false,
      issues: document.errors.map((error) => {
        const at = error.linePos?.[0];
        const where = at === undefined ? "" : ` at line ${String(at.line)}, column ${String(at.col)}`;
        return { source, path: "", message: `is not valid YAML (${error.code}${where})` };
      }),
    };
  }
  try {
    const value: unknown = document.toJS();
    return { ok: true, value };
  } catch {
    return { ok: false, issues: [{ source, path: "", message: "is not valid YAML (cannot be read as data)" }] };
  }
}

function schemaIssues(errors: ErrorObject[] | null | undefined, source: string): Issue[] {
  return (errors ?? []).map((error) => {
    const params: Record<string, unknown> = error.params;
    const { path, message } = describe(error.keyword, error.instancePath, params, error.message);
    return { source, path, message };
  });
}

function describe(
  keyword: string,
  path: string,
  params: Record<string, unknown>,
  fallback: string | undefined,
): { path: string; message: string } {
  const value = (key: string): string => {
    const found = params[key];
    return typeof found === "string" || typeof found === "number" ? String(found) : "";
  };
  switch (keyword) {
    case "required":
      return { path: `${path}/${pointer(value("missingProperty"))}`, message: "is required" };
    case "additionalProperties":
      return { path: `${path}/${pointer(value("additionalProperty"))}`, message: "is not a known key" };
    case "type":
      return { path, message: `must be ${article(value("type"))}` };
    case "const":
      return { path, message: `must be ${JSON.stringify(params.allowedValue)}` };
    case "enum":
      return { path, message: `must be one of ${listOf(params.allowedValues)}` };
    case "minLength":
      return {
        path,
        message: value("limit") === "1" ? "must not be empty" : `must be at least ${value("limit")} characters`,
      };
    case "maxLength":
      return { path, message: `must be at most ${value("limit")} characters` };
    case "minItems":
      return { path, message: `must have at least ${value("limit")} item${value("limit") === "1" ? "" : "s"}` };
    case "maxItems":
      return { path, message: `must have at most ${value("limit")} items` };
    case "minimum":
      return { path, message: `must be at least ${value("limit")}` };
    case "maximum":
      return { path, message: `must be at most ${value("limit")}` };
    case "uniqueItems":
      return { path, message: "must not list the same value twice" };
    case "pattern":
      return { path, message: `must match ${value("pattern")}` };
    default:
      return { path, message: fallback ?? "is not valid" };
  }
}

function pointer(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function article(type: string): string {
  if (type === "object" || type === "array" || type === "integer") return `an ${type}`;
  return `a ${type}`;
}

function listOf(values: unknown): string {
  return Array.isArray(values) ? values.map((item) => JSON.stringify(item)).join(", ") : "the listed values";
}

/**
 * The rules a JSON Schema cannot say, checked whatever else is wrong. Method a does not quote the
 * text, so it keeps no evidence. The id column cannot be a text column: the id is kept in the state
 * file and shown in the output, the text is not.
 */
function settingsRules(data: unknown, source: string): Issue[] {
  if (!isRecord(data)) return [];
  const issues: Issue[] = [];
  const method = data.method === undefined ? DEFAULT_METHOD : data.method;
  if (method === "a" && (data.evidence === "position" || data.evidence === "text")) {
    const message =
      data.method === undefined
        ? "must be none with method a, the default when method is not set; set method: bprime to quote the text"
        : "must be none with method a, which does not quote the text";
    issues.push({ source, path: "/evidence", message });
  }
  const input = data.input;
  const id = isRecord(input) ? input.id : undefined;
  const text = isRecord(input) ? input.text : undefined;
  if (typeof id === "string" && Array.isArray(text)) {
    text.forEach((column: unknown, index) => {
      if (column === id) {
        issues.push({ source, path: `/input/text/${String(index)}`, message: "is the id column (input.id)" });
      }
    });
  }
  return issues;
}

/** The rules a JSON Schema cannot say, checked on whatever shape the data has. */
function definitionRules(data: unknown, source: string): Issue[] {
  const issues: Issue[] = [];
  const add = (path: string, message: string): void => {
    issues.push({ source, path, message });
  };
  const axes = isRecord(data) && Array.isArray(data.axes) ? data.axes : [];
  const seenIds = new Map<string, number>();
  axes.forEach((axis: unknown, a) => {
    if (!isRecord(axis)) return;
    if (typeof axis.id === "string") {
      if (RESERVED_IDS.has(axis.id.toLowerCase())) add(`/axes/${String(a)}/id`, "is a reserved name");
      const first = seenIds.get(axis.id);
      if (first === undefined) seenIds.set(axis.id, a);
      else add(`/axes/${String(a)}/id`, `repeats the id of /axes/${String(first)}`);
    }
    const choices = Array.isArray(axis.choices) ? axis.choices : [];
    const seenNames = new Map<string, number>();
    choices.forEach((choice: unknown, c) => {
      if (!isRecord(choice) || typeof choice.name !== "string") return;
      const path = `/axes/${String(a)}/choices/${String(c)}/name`;
      const name = choice.name;
      if (FORMULA_START.test(name))
        add(path, `starts with '${name.charAt(0)}', which a spreadsheet would read as a formula`);
      if (CONTROL.test(name)) add(path, "contains a control character (a tab or line break, for example)");
      if (name !== name.trim()) add(path, "starts or ends with a space");
      const first = seenNames.get(name);
      if (first === undefined) seenNames.set(name, c);
      else add(path, `repeats the name of /axes/${String(a)}/choices/${String(first)}`);
    });
  });
  return issues;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
