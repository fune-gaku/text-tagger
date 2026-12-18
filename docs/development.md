<!-- Translated from development.ja.md, which is the source: change that first, then this. -->

# Development

**English** · [日本語](development.ja.md)

## What you need

- Node 24 (`.nvmrc`). Node runs the TypeScript in `scripts/` directly, so development needs 24 or later. What people build from a clone runs on Node 22.13 and later
- Deno 2.9 or later (`brew install deno`): `npm run verify` runs the installed package with Deno too
- The CLI used for review (Codex CLI or Claude Code)

## Getting started

To try a pull request that raises dependencies (one from Dependabot, for example), do the checks in "Dependency updates" before `npm install`.

```sh
npm install
```

In a clone where an earlier `npm install` set it, `git config --local core.hooksPath` prints `.githooks`: remove it with `git config --local --unset core.hooksPath` (the repository has no `.githooks` any more).

## Run after a change

```sh
npm run verify
```

It checks formatting, lint, types and Vitest (`test/`). The last step, `npm run test:pack`, packs the package with `npm pack`, installs it into an empty folder (with the versions in the repository's `package-lock.json`, from npm's cache alone with the network made unusable, without install scripts) and runs one pass of `test-pack/smoke.mjs` there with Node and with Deno, then `test-pack/cli-smoke.mjs` with Node: the installed `text-tagger` command's `--version`, `validate`, `tag` on a CSV with a header only, so nothing is sent, and `next`, `submit` and `next` again on a CSV of one row, answered by the smoke itself; `main` from the installed package's `/cli` entry, run in that process with `--version` and `validate`; and that the package holds both skills (`skills/*/SKILL.md`). It stops when a dependency at the lockfile's version is not in the cache, so run `npm ci` (or `npm install`) first. When the packed file is installed in a project that uses it ([Library](library.md)), other versions within the ranges may be chosen, but this test checks the lockfile's versions (the `npm ci` in a clone, in the README's steps, installs the lockfile's versions); a pull request that updates the lockfile checks the versions it chose with this test. CI (`.github/workflows/ci.yml`) runs the same, then runs the two smokes again with Node 22.13 (the lower bound in `engines`).

The work reports samples (`ja/` and `en/` in `examples/work-reports/`) are not in the package: as the README says, they are taken from the repository. `test/example.test.ts`, with the CLI from source, checks that each sample's definition, settings and reports run as they are, and that the two have the same ids, axes, number of choices and settings. After changing the sample, check it with `npm run verify`.

After editing a YAML file in `src/graphs/`, rewrite `src/graphs/generated.ts` with `npm run embed`. The main entry reads no files, so it carries the graphs as strings. A test in `npm run verify` catches a missed rewrite. When you change how answers are checked or how quotes are matched, raise `checkVersion` (the version value in `check.yaml`).

## Dependency updates

Every Monday, Dependabot opens one pull request that raises the CI's actions to new versions (`.github/dependabot.yml`). It proposes only versions published at least 3 days ago. What a major tag such as `@v7` points to, though, moves to new releases without a pull request. For npm dependencies, Dependabot's security updates open a pull request when a vulnerability is found. Other npm dependencies are raised by hand and checked with `npm run verify`. When the version of `@graphai/openai_agent` or `openai` changes, check with `npm view <name>@<version> engines` that the new version's `engines` accepts Node 22.13 (whether it actually sends and receives on Node 22.13 is not tested).

A pull request from Dependabot, too, is merged when CI passes, a review gives LGTM on its last commit (from one of Claude Code or Codex; no plan is written) and the user approves. Before installing dependencies locally (with `npm ci` or `npm install`), read the diff of `package-lock.json`. If the diff has a line of an entry with an install script (`hasInstallScript`), because the entry was added or its version or its `dev`, `devOptional` or `optional` mark changed, do not merge the pull request and do not install its dependencies locally; the user decides how to fix it. In a pull request for the actions, read what changed when a major version changes.

## The text and logs

`runTagging` keeps the text out of logs, out of exceptions' messages and out of what it writes to the store. GraphAI logs a node's inputs (the text among them) when an agent throws, so before each run `runTagging` sets GraphAI's logger to one that writes nothing. That holds for the whole process and is not set back (GraphAI cannot give the logger it had), so other GraphAI graphs in the same process log nothing either. Do not set GraphAI's logger while `runTagging` runs: an exception in that time could log the text.

An error is recorded only by its class name, from a fixed list (`src/agents/error-kind.ts`); its message is not used. This covers the package's nodes and GraphAI itself. The send agent and its SDK are outside it. One known case: with the environment variable `OPENAI_LOG=debug`, the openai SDK logs the details of requests and answers, and the text or the answer can be among them (at the default, `warn`, it does not). The tests are in `test/run.test.ts` and `test/openai-agent.test.ts`.

## Review

Plans and pull requests are reviewed by a different tool than the one that implemented them (Codex when Claude Code implemented, Claude Code when Codex did). Put only made-up data and what may be made public in the material given to the reviewer.

CodeRabbit also reviews pull requests (`.coderabbit.yaml`; in English). While the repository has fewer than 10 stars, it reviews a pull request only when `@coderabbitai review` is written on it; from 10 stars, its reviews come on their own. An agent writes `@coderabbitai review` only on a pull request the user asks for. Before the merge, decide on each of its comments as on the findings of the other tool's review, and reply with the reason for those not fixed. Its review is not a condition of the merge (the free plan has an hourly limit, so a review may not come), and it does not replace the other tool's review.

CodeRabbit pushes no commits. It changes a pull request's description or title only when the description has `@coderabbitai summary` or the title has `@coderabbitai` in it. It does not answer issue or review comments from people outside the organization (it still reviews their pull requests when asked, or on its own from 10 stars). Only the `.coderabbit.yaml` on main applies: a change to it in a pull request takes effect when merged.
