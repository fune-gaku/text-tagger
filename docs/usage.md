<!-- Translated from usage.ja.md, which is the source: change that first, then this. -->

# Usage

**English** · [日本語](usage.ja.md)

The commands, input and output, going on from where a run stopped, the lock and the agent's route. How to write a definition and settings is in [Definitions and settings](definition.md); using it from code, in [The library](library.md).

## Commands

```sh
text-tagger <command> <definition> [flags]
```

| Command    | What it does                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| `validate` | Checks the definition (and the settings, with `--settings`). Sends nothing                           |
| `tag`      | Sends each row of the CSV to the model, axis by axis, and writes the output CSV and the run record   |
| `prompt`   | Prints, as JSON, what would be sent for one row on one axis. Sends nothing, keeps nothing            |
| `check`    | Prints, as JSON, what checking an answer for one row on one axis finds. Sends nothing, keeps nothing |
| `next`     | The agent's route: hands out one judgment to answer, as JSON; with none left, writes the output CSV  |
| `submit`   | The agent's route: checks an answer with the rules `tag` uses, and keeps it in the state file        |

`text-tagger --help` prints the usage; `text-tagger --version` the version.

### The flags each command takes

A flag the command does not take stops it with exit code 2, having done nothing.

| Command    | Flags                                                                      |
| ---------- | -------------------------------------------------------------------------- |
| `validate` | `--settings`                                                               |
| `tag`      | The setting flags, `--input`, `--out`, `--batch`, `--concurrency`, `--yes` |
| `prompt`   | The setting flags, `--input`, `--row`, `--axis`                            |
| `check`    | The setting flags, `--input`, `--row`, `--axis`, `--answer`                |
| `next`     | The setting flags, `--input`, `--out`                                      |
| `submit`   | The setting flags, `--input`, `--out`, `--attempt`, `--answer`             |

The setting flags are `--settings`, `--encoding`, `--model`, `--agent`, `--method`, `--evidence`, `--rejudge`, `--max-attempts`, `--id` and `--text`. Every command takes `--help` (`-h`).

- `--settings <file>`: the settings file. `--input <CSV>`: the input. `--out <CSV>`: the output (a name that ends in `.csv`)
- `--encoding utf-8|shift_jis`: the input's encoding (`utf-8` by default)
- `--model`, `--agent`, `--method`, `--evidence`, `--rejudge`, `--max-attempts`, `--batch`, `--concurrency`: take the place of the same value in the settings file ([the settings](definition.md#settings))
- `--id <column>` and `--text <column>`: take the place of `input.id` and `input.text`, each on its own. `--text` can be given many times; the text columns follow the order given
- `--yes`: `tag` sends without asking first
- `--row <id>` and `--axis <axis id>`: the row and the axis for `prompt` and `check`
- `--answer <file>` or `--answer -` (standard input): the answer for `check` and `submit`
- `--attempt <id>`: the attempt id that `next` handed out

Flags win over the settings file. With no settings file, `--model`, `--id` and `--text` are enough, except that `agent` defaults to `openAIAgent`, so `next` and `submit` also need `--agent agent:<name>` (see [The agent's route](#the-agents-route-next-and-submit)). `validate` takes `--settings` only.

`tag` reads the OpenAI API key from the environment variable `OPENAI_API_KEY` only: it cannot be given as a flag or in the settings file.

### Exit codes

| Command    | 0                                                                    | 1                                                                                                                                                                                                                                              | 2                                                                              |
| ---------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `validate` | The definition and the settings are valid                            | —                                                                                                                                                                                                                                              | Something is wrong (each problem with its file and place)                      |
| `tag`      | No failed, at-the-limit or other unfinished judgment is left         | A judgment failed, went stale, was not recorded, could not be claimed or reached the attempt limit; or the API refused a request (401, 403, 404, or a 429 for credits or limits), the run stopped part-way, or the output could not be written | It stopped before sending (below)                                              |
| `prompt`   | It printed the JSON                                                  | —                                                                                                                                                                                                                                              | It could not                                                                   |
| `check`    | The answer passed                                                    | The answer did not pass (the JSON gives the kinds of violation)                                                                                                                                                                                | It could not check (the answer could not be read, for example)                 |
| `next`     | It handed out a judgment; or none is left and none reached the limit | None is left and some reached the limit; or an append to the state file, or writing the output CSV, failed                                                                                                                                     | It stopped before starting (a state file that cannot be opened or read too)    |
| `submit`   | The answer passed and was kept                                       | The answer did not pass (and was kept), was stale, or was not recorded                                                                                                                                                                         | It stopped before starting (an answer or a state file that cannot be read too) |

`tag` stops before sending when a flag, a file, the settings or the CSV is wrong; when the lock is there; when `OPENAI_API_KEY` is not set; and when `OPENAI_LOG=debug`. When there are judgments to send, it also stops when its question gets an answer other than `y` or `yes` (in any case), and when standard input is not a terminal and `--yes` is not given (with none to send, it ends without asking).

`tag`, `next` and `submit` end with 130 on SIGINT and 143 on SIGTERM. A first signal stops them after the file step that is running, and the lock is released (or kept, with a message, when the state file may need checking or the lock cannot be removed). A second one stops them at once: a lock not yet being released is left, and one being released may be left; either way they say so. When the cleanup (releasing the lock, closing the state file and so on) does not end as it should, 1 takes the place of 0 too.

When writing its JSON to standard output fails there and then, `prompt`, `check`, `next` or `submit` ends with 1 in place of 0. When the failure shows only later (the reader closed the pipe first, for example), it may still end with 0: treat a missing or unreadable JSON as no result, whatever the exit code.

### The JSON on standard output

`prompt`, `check`, `next` and `submit` print one line of JSON to standard output. `next` and `submit` print it after their cleanup (releasing the lock among it). With 130 or 143 they print none.

| Command             | JSON                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`            | `axis`, `id`, `key`, `system`, `user`, `answerType`                                                                                                                  |
| `check`             | `axis`, `id`, `ok`, `tags` (each `name` with `quotes`: a list of `start` and `end`), `violations` (`kind`, `count`)                                                  |
| `next` (a judgment) | `"done": false`, `attempt`, `axis`, `id`, `system`, `user`, `answerType`                                                                                             |
| `next` (none left)  | `"done": true`, `exhausted` (judgments at the attempt limit), `notCurrent` (cells whose `current` is `no`), `out`                                                    |
| `submit`            | `status` (`written`, `stale` or `unrecorded`); with `written` and `unrecorded`, also `axis`, `id`, `ok` and `violations`; with `stale`, `axis` and `id` may come too |

`system` and `user` are exactly what `tag` sends to the model (`user` holds the row's text). `answerType` is the answer's shape, with `name`, `strict` and `schema`: the answer's JSON Schema is `answerType.schema`. `check` and `submit` print neither the text nor the answer.

The kinds of violation (`kind`): `parse` (cannot be read as JSON, including when the model refused to answer), `shape` (the answer has another shape), `choice` (a name that is not a choice), `quote` (a quote that is empty or not found in the text), and `error` (an error while sending or checking; the output's `failure` column adds the error's class name. Not counted when the API refuses a request: 401, 403, 404 and a 429 for credits or limits in [Going on from where a run stopped](#going-on-from-where-a-run-stopped)).

### Giving the answer (`check` and `submit`)

Give the answer with `--answer <file>`, or on standard input with `--answer -`. It must be UTF-8 and at most 1 MiB. A file that is a symbolic link is not followed, and a FIFO is not waited on: both stop. Standard input that is a terminal stops too: give the answer through a pipe or a file.

## The input CSV

- The encoding is `utf-8` (the default) or `shift_jis`, set with `--encoding`. A UTF-8 byte order mark is dropped (with `shift_jis`, one stops)
- Cells are separated by commas; rows by CRLF, LF or CR. A cell in `"` can hold commas, line breaks and `""` (one `"`)
- The first row is the header. An empty or repeated column name stops
- The id column (`input.id`) and the text columns (`input.text`) are named as the header names them. The id column cannot be a text column
- Each row has as many cells as the header. A row with an empty id, or with an id another row has, stops. A row with nothing on it, and a row of empty cells, is passed over
- A mistake in the CSV's form (a quote never closed, for example) stops at the first, by its row number. Problems with the header, and then with the rows (the number of cells, the ids), are each listed together (up to 20), by row or column number, or by the setting that names a missing column (`input.text[0]`, for example). No cell's content is shown

The text sent is the text columns, in the order of `input.text`, each as a line "name: value", joined with line breaks. Line breaks in a value become LF, a byte order mark is dropped, and a column whose value is only white space is left out. One row of the sample:

```text
place: Warehouse aisle
report: While carrying a load on a forklift, …
```

A change to a row's text (or its split into columns) changes its fingerprint; which rows are judged again turns on the fingerprint and the key (see [Going on from where a run stopped](#going-on-from-where-a-run-stopped)). Line breaks changed from CRLF to LF alone, or a byte order mark added or removed alone, do not change the fingerprint.

## The output

### The output CSV

The output CSV is UTF-8 with a byte order mark, CRLF between rows, every cell in `"`. A cell that starts with a character a spreadsheet reads as a formula (`=`, `+`, `-`, `@`, their full-width forms, a tab or a line break) gets a leading `'`. Id cells too: to match such ids by machine, use the state file.

The first row is the header: `id`, then for each axis, in the definition's order, these columns. The rows are in the input's order.

| Column           | What decides it                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<axis>`         | The kept result's tags (whatever its key), in the order of the choices (names the definition no longer has after them), one per line. Empty with no result                                                                                                                                                                                                                          |
| `<axis>.quotes`  | The quotes of the kept result's tags. Empty when the result's fingerprint is not the row's current one. Left out with `evidence: none`                                                                                                                                                                                                                                              |
| `<axis>.key`     | The kept result's key                                                                                                                                                                                                                                                                                                                                                               |
| `<axis>.current` | Empty with no result; `yes` when the result's key and fingerprint are the current ones; `no` otherwise                                                                                                                                                                                                                                                                              |
| `<axis>.failure` | Only when failures are counted for the current key and fingerprint: the last failure's kinds and the attempts (`choice (attempts 2 of 3)`, `error RateLimitError (attempts 1 of 3)` and so on; this `RateLimitError` is a 429 that did not stop the sending: a temporary rate limit, or one not told apart from credits or limits). It does not depend on whether there is a result |

There is one kept result for each row on each axis. A success replaces it; a failure leaves it as it is. Keys and fingerprints are in [When a row is judged again](definition.md#when-a-row-is-judged-again). A result from method A, and a success with no tags, have no quotes to begin with.

Two examples of these rules:

- After tagging with method A only, switch to B' for the first time and run with `rejudge: new`: with no failure and no open attempt for B''s key, a row with the same text is not judged again, so A's result (with no quotes) stays. It has tags, its quotes are empty and `current` is `no`
- Judge again with `rejudge: all`, and fail: the earlier result stays, with its tags, and `failure` shows the failure. Its quotes stay if the earlier result's fingerprint is the row's, and are empty if the text (or how it is split into columns) changed the fingerprint (`current` is decided by the earlier result's key and fingerprint)

### The quotes column

`<axis>.quotes` has one line for each quote of a tag. Only method B' returns quotes, so with the default method, A, the column is not there.

| `evidence`                   | Form               | Example                                   |
| ---------------------------- | ------------------ | ----------------------------------------- |
| `position` (default with B') | `name [start,end]` | `Carrying [37,66]`                        |
| `text`                       | `name: quote`      | `Carrying: carrying a load on a forklift` |
| `none` (default with A)      | No column          |                                           |

A position is a place in the text sent: start is in it, end is not. It counts as JavaScript counts places in a string (UTF-16 units). `prompt`'s `user` is the text sent with `Text:` and a line break before it, so the count starts right after them. The `text` form holds the words cut from the text at that place (not the quote as the model wrote it; how quotes are matched is in [The methods](definition.md#the-methods)).

### The files beside the output

With `--out result.csv`, these come in the same folder:

| File                 | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `result.state.jsonl` | The state file: each judgment's attempts and outcomes, one JSON object per line, added to. If its last line was cut off, the next run moves that part to `result.state.<id>.cut` and cuts it away. It keeps ids, keys, fingerprints, tags, the quotes' places and the kinds of violation; never the text or the answer                                                                                                                              |
| `result.lock`        | The lock, put there while a command runs (usually released at the end; see [The lock](#the-lock))                                                                                                                                                                                                                                                                                                                                                   |
| `result.run.json`    | `tag`'s run record: the definition's name and version, the settings (without `input` or the input's encoding), counts for each axis and in all, tokens, the packages' versions and the times. When the API refused a request, its kind (`refusal`; `RateLimitError` only for a 429 for credits or limits) and the number of pairs claimed but refused or not sent (`refused`). No text, no input CSV column names, no paths (the axis ids are kept) |

Only with `evidence: text` does the output CSV hold any of the text (the quotes).

## Going on from where a run stopped

`tag` reads the state file first, then sends only the (row, axis) pairs that need judging. The same command goes on after a run that stopped, or with new rows added to the CSV. Which pairs need judging depends on `rejudge`:

| `rejudge`       | The pairs it judges                                                                                                                                                                                                                                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new` (default) | Never a pair that failed up to the limit (`maxAttempts`) with the current key and text. Otherwise again a pair that, with the current key and text, failed or has an attempt still open (one a stopped run was judging). Of the rest, not a pair with a success for the same text (whatever its key); anything else (a pair with no success for its current text) is judged |
| `all`           | Every pair, once each run (the failures are counted from 0 again)                                                                                                                                                                                                                                                                                                           |

With `new`, a change of key alone (another model, definition text or method) does not judge a success for the same text again: its `current` is `no` while the key differs (`yes` again with the old key; a pair that, with the current key and text, failed or has an attempt left open is still tried again, as the table above says). To tag again with the new key, use `--rejudge all` or another `--out`.

Within one run, `tag` does not open an attempt on the same pair again; a pair that failed is tried again in the next run, up to the limit. The request of one attempt may be sent again by the openai SDK when it fails (the question before sending says so). A pair at the limit keeps its earlier result, and that result's key and fingerprint decide its `current`.

When the API refuses a request (HTTP 401, 403 or 404: the openai SDK's `AuthenticationError`, `PermissionDeniedError` and `NotFoundError`; and the HTTP 429 for credits or a spend or usage limit: a `RateLimitError` whose `code` is `credit_balance_exhausted`, `project_spend_limit_exceeded`, `organization_spend_limit_exceeded`, `api_key_spend_limit_exceeded`, `organization_usage_limit_exceeded` or `insufficient_quota`), `tag` sends nothing more, names the kind and what to fix on standard error, writes the output CSV and the run record, and ends with exit code 1. A 429 for a temporary rate limit (`rate_limit_exceeded` and others) and a 429 with no `code` are counted as failures of their rows, as before. A wrong key, permission or model name, and the credits or limits, are a matter of the whole run, not of a row, so the refused pairs and the pairs not sent in the same pass are not counted as failures. Their attempts stay open, so after fixing the key, the settings, or the credits or limits, the same command goes on (when the fix changes the key, as a new model name does, the rules above for a change of key apply). With `rejudge: new`, the earlier result and the number of failures stay as they were. With `rejudge: all`, the pairs claimed in that pass had their failures counted from 0 when they were claimed, so no failure is left for them, and the pairs not claimed stay as they were. The results of requests already on their way are kept as before. The SDK may still send a refused pair's request again (it usually does not for 401, 403 and 404; a 429 is sent up to twice more before it is refused, unless the API says not to).

## The lock

Only one of `tag`, `next` and `submit` runs on an output at a time. While it runs, a lock (`result.lock`) sits beside the output; it is usually released at the end. After a second signal, or a cleanup that did not end as it should, it may stay, and the command says when it left the lock or may have (see [Exit codes](#exit-codes)). When a lock is there, the command stops with exit code 2, having changed nothing, and says:

- for a lock it can read: whose it is (the process number, the host name and when it started). Only when the lock's host name is this computer's does it also say whether a process with that number is running; otherwise it says that the host name is another
- for a lock it cannot read (not one this tool makes): that

The tool never removes a lock it did not take. Make sure the run that holds it has stopped, then remove it by hand. The holder is told apart by its host name and process number only, so a lock from another computer or container with the same host name cannot be told apart.

## Windows

- On Windows a file cannot be opened without following a symbolic link. A lock whose name is a link is read through it (the command stops and removes nothing)
- An answer file's name is checked once it is open: if it is a link, or has become another file while it was opened, the command stops
- The skills' steps are for a POSIX shell: on Windows, use WSL or Git Bash

## The agent's route (`next` and `submit`)

The route for an agent (Claude Code, Codex and others) that answers each judgment itself, with no API key. The skill `text-tagger-tag` (in the repository's `skills/`) holds the steps.

1. `next` hands out one judgment as JSON (`"done": false`). `system` holds the axis, its choices and how to answer; `user` holds the text. Axes come in the definition's order, rows in the input's order
2. The agent answers with JSON that fits `answerType`, and hands it over with `submit --attempt <attempt> --answer -`
3. `submit` checks it with the rules `tag` uses, and keeps it in the state file. An answer that does not pass counts as a failure, and the same judgment may be handed out again
4. With none left, `next` writes the output CSV and returns `"done": true`

`--agent` is `agent:<name>` (such as `agent:claude-code`). `--agent` and `--model` are part of each judgment's key, so keep them the same from start to end.

- The result is the JSON. When there is none, or it cannot be read, stop, whatever the exit code. With 130 or 143, do not use the JSON
- Run one agent on an output. A second `next` takes the judgment handed out before it again, and the first answer becomes stale
- `next` does not take `rejudge: all`: each `next` is a process of its own, so the same judgments would come back for ever. To tag again, use another `--out`
- A change of model, agent or definition is no reason by itself to tag again a row that has a success for the same text (a success from `tag` too); which rows `next` hands out follows the table in [Going on from where a run stopped](#going-on-from-where-a-run-stopped)
- `result.run.json` is written by `tag` alone. After `next` and `submit`, an earlier `tag`'s `run.json` may be there, but it does not count what this route tagged

### What it guards, and what it does not

- The skill copies the input into a new folder, asks the user whether its texts were written by them or their organization and are trusted, then uses only the copy. Another process writing into the user's folders while it works is outside what it guards
- This tool keeps no text and no answer in the state file, the output (except with `evidence: text`) or its messages on standard error. The JSON of `next` and `prompt` holds the text, in `user`. The agent's own record (each text `next` handed out, and the quotes in its answers) is outside what this tool can promise
- `tag` stops with exit code 2 before reading anything when `OPENAI_LOG=debug`, and before the next batch when it is set while running: with it, the openai SDK logs the details of requests and answers
