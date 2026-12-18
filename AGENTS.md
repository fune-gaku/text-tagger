# AGENTS.md — text-tagger

Working notes for AI coding agents in this repository (Codex, Claude Code and others; Claude Code
reads this through the `@AGENTS.md` import in CLAUDE.md). How to build, test and review is in **docs/development.ja.md** (docs/development.md). Read it for anything not covered
here. What the tool does and how to use it is in README.ja.md and docs/ (usage, definition, library).

## What this is

A tagger: given a definition file (axes, each with choices and their descriptions), an LLM picks
the choices that apply to each text and, with method B', quotes the words in the text behind each pick. It is a
TypeScript package built on GraphAI, with a CLI and two agent skills: the definition checks,
`runTagging` (one pass from code: each axis, one batch of rows from a store) and `checkAnswer`
(one answer checked as `runTagging` checks the model's); the CLI: `validate`; `tag` (a CSV in, a CSV
out, with a state file beside the output); `prompt` and `check` (one row on one axis, nothing kept);
and `next` and `submit` (an agent answers one judgment at a time, through the same state file and lock
as `tag`). The skills are in `skills/` (`text-tagger-define` and `text-tagger-tag`); people copy them from their clone (README).
`examples/work-reports/` holds a made-up sample in Japanese (`ja/`) and in English (`en/`) that the READMEs run; it is not in
the package.
The repository is public. The package is not published to npm: people run it from a clone (README.ja.md, "試す").

## Run after a change

- `npm run verify`: format check, lint, type check, Vitest (`test/`), and `npm run test:pack`: the
  packed package installed into an empty folder with the versions in `package-lock.json`, from npm's
  cache alone, and run with Node and Deno, and its `text-tagger` command and `./cli` entry with Node
  (Deno 2.9 or later is needed).
- `npm run embed` after editing `src/graphs/*.yaml`: the main entry carries the graphs as strings
  (`src/graphs/generated.ts`), and verify fails while the two differ. Raise `checkVersion` in
  `check.yaml` when the answer checks or the quote matching change.
- Development needs Node 24 (`.nvmrc`): the scripts in `scripts/` are TypeScript run directly by
  Node. What people build from a clone runs on Node 22.13 and later (`engines`).
- Package manager: npm with package-lock.json. Add packages with `npm install`; don't hand-edit
  versions.

## Rules

- **Only made-up data.** Examples, tests and the material sent to a reviewer use made-up texts
  and definitions. No real data and **no proper names (customers, people and so on)** in files,
  commits, issues or pull requests.
- **Never skip the hooks** with `--no-verify`.
- **The main entry reads no files.** `src/` (except `src/cli/`) takes definitions and settings as
  strings or data, carries the graphs as strings, and imports no Node modules, so it also runs in Deno (eslint.config.js enforces this).
- **The text stays out of logs, exceptions' messages and the store's records.** `runTagging` sets
  GraphAI's logger to one that writes nothing; an error is kept by its class name from a fixed list
  (`src/agents/error-kind.ts`), never its message (docs/development.md, "The text and logs").
- **Strings an LLM receives live in YAML** (`src/graphs/prompt.yaml`), not in TypeScript.
- **No type assertions** (`as`): narrow with a type guard or a schema instead.
- **Documents are written in Japanese first.** README.ja.md, SECURITY.ja.md, CONTRIBUTING.ja.md and
  docs/development.ja.md are the source; the files without `.ja` are their translations. Change
  the Japanese one, then translate. In Japanese paragraphs, no line breaks inside a paragraph.
- Code, identifiers, comments and CLI messages are in English.

## How a change lands

1. Write a plan; have it reviewed by a different tool than the one implementing it (Claude Code
   implements → Codex reviews, and the reverse); revise; get the user's approval. Do not implement before approval.
2. Implement on a branch; run `npm run verify`.
3. Open a pull request; run the cross-review on it until the reviewer's verdict is LGTM on the
   final commit, and CI passes.
   CodeRabbit also reviews pull requests (`.coderabbit.yaml`): while the repository has fewer than
   10 stars, only when `@coderabbitai review` is written on the pull request; from 10 stars, on its
   own. Write `@coderabbitai review` only on a pull request the user asks for. Decide on each of its
   comments before the merge, as on the cross-review's findings, and reply with the reason for those not fixed. Its
   review is not a condition of the merge, and it does not replace the cross-review.
4. The user approves the merge. Merge with a merge commit.

Dependabot's pull requests have no plan; the rest of these steps and the checks in
docs/development.md, "Dependency updates", apply to them.

Pushing, creating repositories, changing GitHub settings and publishing to npm are outward-facing:
do them only when the user asks.
