<!-- Translated from development.ja.md, which is the source: change that first, then this. -->

# Development

**English** · [日本語](development.ja.md)

## What you need

- Node 24 (`.nvmrc`). Node runs the TypeScript in `scripts/` directly, so development needs 24 or later. The published package runs on Node 22.13 and later
- Deno 2.9 or later (`brew install deno`): `npm run verify` runs the installed package with Deno too
- gitleaks (`brew install gitleaks`), which looks for secrets before a commit
- The CLI used for review (Codex CLI or Claude Code)

## Getting started

To try a pull request that raises dependencies (one from Dependabot, for example), do the checks in "Dependency updates" before `npm install`.

```sh
npm install
```

`npm install` points `core.hooksPath` at `.githooks`. Then gitleaks runs before a commit. If `core.hooksPath` is already set elsewhere (globally, for example), it is left as it is, with a note. Formatting is checked by `npm run verify` and CI.

## Run after a change

```sh
npm run verify
```

It checks formatting, lint, types and Vitest (`test/`), then builds and checks the built package with `node --test` (`test-node/`). The last step, `npm run test:pack`, packs the package with `npm pack`, installs it into an empty folder (with the versions in the repository's `package-lock.json`, from npm's cache alone with the network made unusable, without install scripts) and runs one pass of `test-pack/smoke.mjs` there with Node and with Deno, then `test-pack/cli-smoke.mjs` with Node: the installed `text-tagger` command's `--version`, `validate`, `tag` on a CSV with a header only, so nothing is sent, and `next`, `submit` and `next` again on a CSV of one row, answered by the smoke itself; and that the package holds both skills (`skills/*/SKILL.md`); then `test-pack/example-smoke.mjs` with Node, which copies each of the work reports samples (`examples/work-reports/`, in Japanese and in English) into an empty folder and runs the installed `text-tagger`'s `validate`, and `tag` through the installed package's `/cli` `main` with `fetch` replaced, so nothing is sent, with the README's arguments. It stops when a dependency at the lockfile's version is not in the cache, so run `npm ci` (or `npm install`) first. Someone who installs the package may get other versions within the ranges, but this test checks the lockfile's versions; a pull request that updates the lockfile checks the versions it chose with this test. CI (`.github/workflows/ci.yml`) runs the same, then runs the three smokes again with Node 22.13 (the lower bound in `engines`).

The work reports samples (`ja/` and `en/` in `examples/work-reports/`) are not in the package: as the README says, they are taken from the repository. `test/example.test.ts` (with the CLI from source) and `test-pack/example-smoke.mjs` (with the installed package) check that each sample's definition, settings and reports run as they are; `test/example.test.ts` also checks that the two have the same ids, axes, number of choices and settings. After changing the sample, run both with `npm run verify`.

After editing a YAML file in `src/graphs/`, rewrite `src/graphs/generated.ts` with `npm run embed`. The main entry reads no files, so it carries the graphs as strings. A test in `npm run verify` catches a missed rewrite. When you change how answers are checked or how quotes are matched, raise `checkVersion` (the version value in `check.yaml`).

## Dependency updates

Every Monday, Dependabot opens one pull request that raises the CI's actions to new versions (`.github/dependabot.yml`). It proposes only versions published at least 3 days ago. What a major tag such as `@v7` points to, though, moves to new releases without a pull request. For npm dependencies, Dependabot's security updates open a pull request when a vulnerability is found. Other npm dependencies are raised by hand and checked with `npm run verify`.

A pull request from Dependabot, too, is merged when CI passes, a review gives LGTM on its last commit (from one of Claude Code or Codex; no plan is written) and the user approves. Before installing dependencies locally (with `npm ci` or `npm install`), read the diff of `package-lock.json`. If the diff has a line of an entry with an install script (`hasInstallScript`), because the entry was added or its version or its `dev`, `devOptional` or `optional` mark changed, do not merge the pull request and do not install its dependencies locally; the user decides how to fix it. In a pull request for the actions, read what changed when a major version changes.

## The text and logs

`runTagging` keeps the text out of logs, out of exceptions' messages and out of what it writes to the store. GraphAI logs a node's inputs (the text among them) when an agent throws, so before each run `runTagging` sets GraphAI's logger to one that writes nothing. That holds for the whole process and is not set back (GraphAI cannot give the logger it had), so other GraphAI graphs in the same process log nothing either. Do not set GraphAI's logger while `runTagging` runs: an exception in that time could log the text.

An error is recorded only by its class name, from a fixed list (`src/agents/error-kind.ts`); its message is not used. This covers the package's nodes and GraphAI itself. The send agent and its SDK are outside it. One known case: with the environment variable `OPENAI_LOG=debug`, the openai SDK logs the details of requests and answers, and the text or the answer can be among them (at the default, `warn`, it does not). The tests are in `test/run.test.ts` and `test/openai-agent.test.ts`.

## Review

Plans and pull requests are reviewed by a different tool than the one that implemented them (Codex when Claude Code implemented, Claude Code when Codex did). `scripts/agent-review.ts` starts the reviewer so that it can read only the material folder (read-only, no network, secret paths refused), and checks that the material, the launcher and the checkout's SHA did not change during the review.

1. Make a material folder outside the repository with the plan or the diff, the files that matter, and `request.md`. `request.md` holds the request (what to look at, from which angle, and the verdict to end with), with exactly one line `Review SHA = <SHA of the commit under review>` in it. Put repository instruction files (such as `AGENTS.md`) under `source/`. Make `source/` from the SHA under review with `git archive`; never reuse a copy from an earlier round
2. Put only made-up data and what may be made public in the material: it goes to the reviewer
3. Prepare, then run:

```sh
node scripts/agent-review.ts prepare --repo . --materials <material> --baseline <baseline.json outside the material> --agent codex --mode pr --sha <SHA>
node scripts/agent-review.ts run     --repo . --materials <material> --baseline <the same baseline.json> --agent codex --mode pr --sha <SHA> --attempt <output prefix outside the material>
```

The last line of the review is the verdict (`CODEX VERDICT: LGTM` and so on; for a plan, `CODEX PLAN VERDICT: APPROVE`). After fixing the findings, run it again on the new SHA.

CodeRabbit also reviews pull requests (`.coderabbit.yaml`; in English). Before the merge, decide on each of its comments as on the findings of the other tool's review, and reply with the reason for those not fixed. Its review is not a condition of the merge (the free plan has an hourly limit, so a review may not come), and it does not replace the other tool's review. If a review does not start, write `@coderabbitai review` on the pull request.

CodeRabbit pushes no commits. It changes a pull request's description or title only when the description has `@coderabbitai summary` or the title has `@coderabbitai` in it. It does not answer issue or review comments from people outside the organization (it still reviews their pull requests). Only the `.coderabbit.yaml` on main applies: a change to it in a pull request takes effect when merged.
