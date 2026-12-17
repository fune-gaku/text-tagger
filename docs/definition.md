<!-- Translated from definition.ja.md, which is the source: change that first, then this. -->

# Definitions and settings

**English** · [日本語](definition.ja.md)

How to write a definition file (what to tag on) and a settings file (how to tag), the methods, and when a row is judged again. The commands and the output are in [Usage](usage.md).

## The definition file

```yaml
format: 1
name: reviews
version: "1"
axes:
  - id: topic
    label: Topic
    description: What the review is about. Pick every choice that applies.
    choices:
      - name: Food
        description: What was eaten or drunk, its taste, size and warmth included. Not its price.
      - name: Service
        description: How the staff dealt with the guests, the waiting included.
      - name: Price
        description: The price, and whether it was worth it.
```

| Key                                     | What it holds                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `format`                                | `1` (the version of the definition file's format)                                                           |
| `name`                                  | The definition's name (a string, not empty)                                                                 |
| `version`                               | The definition's version (a string, not empty: quote it, as `"1"`; a number stops)                          |
| `axes`                                  | The axes (one or more). The output's columns follow this order                                              |
| `axes[].id`                             | The axis's id: letters, digits, `_` and `-`, up to 59, unique among the axes. It names the output's columns |
| `axes[].label` and `axes[].description` | What the axis decides, in words the model reads                                                             |
| `axes[].choices`                        | The choices (1 to 250)                                                                                      |
| `choices[].name`                        | The choice's name (up to 100 characters, unique on its axis). It is the tag in the output                   |
| `choices[].description`                 | When it applies, in words the model reads                                                                   |

Any other key stops. So do:

- an axis id that is `id`, `__proto__`, `constructor` or `prototype` (in any case);
- a choice name that starts with a character a spreadsheet reads as a formula (`=`, `+`, `-`, `@` or their full-width forms);
- a choice name with a control character (a tab or a line break, for example), or with white space at its start or end.

`text-tagger validate <definition> --settings <settings>` lists every problem, each with its file and place (`/axes/0/choices/1/name`, for example).

## Writing one well

- In each choice's description, say what it covers and what it does not. Where it is easy to hesitate, say which side a case falls on (in the work reports sample: rules for signals that are missing or differ from person to person go under "Signs and signals", not "Work procedures")
- When two choices tend to fit the same text, say in their descriptions how they differ: the model picks by the axis's label and description and the choices' names and descriptions
- In the axis's description, say how many may be picked, and what to do when none applies (pick none)
- To try it, `text-tagger prompt` shows what would be sent and `text-tagger check` checks an answer (neither sends anything)

`version` is a label for the people who keep the definition. `tag` writes it, with the definition's name, in the run record (`result.run.json`), so you can tell which version a run used. It is not part of a judgment's key, so raising it is no reason to judge again. Raise it whenever an axis or a choice changes.

An axis's label and description and its choices are part of the text sent for that axis, so changing them changes that axis's key, and its earlier results show `current` `no` (setting it back makes them `yes` again; adding an axis leaves the others' results as they are). With the default `rejudge: new`, changing the definition does not make every row whose text is the same be judged again (see [When a row is judged again](#when-a-row-is-judged-again)): to tag again with the new definition, use `--rejudge all` or another `--out`.

## Settings

```yaml
model: gpt-6-luna
input:
  id: id
  text: [review]
```

| Key           | Default                           | Flag                  | What it holds                                                                                                                                                                                                         |
| ------------- | --------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`       | (needed)                          | `--model`             | The model's name                                                                                                                                                                                                      |
| `input.id`    | (needed)                          | `--id`                | The input CSV's id column                                                                                                                                                                                             |
| `input.text`  | (needed)                          | `--text` (many times) | The text columns (one or more, none twice, not the id column), in the order they appear in the text sent                                                                                                              |
| `agent`       | `openAIAgent`                     | `--agent`             | `openAIAgent` for `tag`; `agent:<name>` for the agent's route (letters, digits, `.`, `_` and `-`, up to 64)                                                                                                           |
| `method`      | `a`                               | `--method`            | `bprime` (B') or `a` (A); see [The methods](#the-methods)                                                                                                                                                             |
| `evidence`    | `position` with B', `none` with A | `--evidence`          | How the output shows the quotes: `position`, `text` or `none`. Only `none` with A                                                                                                                                     |
| `rejudge`     | `new`                             | `--rejudge`           | `new` or `all`; see [When a row is judged again](#when-a-row-is-judged-again)                                                                                                                                         |
| `batch`       | `20`                              | `--batch`             | How many rows each axis takes in one batch (1 to 1000). `tag` only                                                                                                                                                    |
| `maxAttempts` | `3`                               | `--max-attempts`      | The most failures a pair may have with the same key and text (1 to 20); a pair that reached it is not tried. An attempt left open with no result written is not counted. With `rejudge: all`, counted afresh each run |
| `concurrency` | `4`                               | `--concurrency`       | How many requests are sent at once (1 to 64). `tag` only                                                                                                                                                              |

The settings file is YAML in UTF-8. Any other key stops. `agent` also accepts `anthropicAgent`, but `tag` sends with `openAIAgent` only for now, and stops before sending with any other.

## The methods

One judgment sends one row's text, on one axis, to the model in one request (with `tag`, the openai SDK may retry a request that fails). What is sent is the axis's label and description, the list of choices and how to answer (system), and the text after `Text:` (user); `text-tagger prompt` shows it. The answer is asked for in a shape set by a JSON Schema (structured output), and checked before it is kept.

### B' (`method: bprime`)

The answer names only the choices that apply, each with a quote from the text.

```json
{ "tags": [{ "name": "Food", "quote": "the cake" }] }
```

- When none applies, the answer is an empty list (`{"tags": []}`). That is a success too
- A name given twice gives its tag one quote for each different place in the text (quotes found at the same place become one)
- A quote is looked for in each text column's value, within that value, and the first place found is used. A quote of a column name alone, or one that runs across two columns, is not found, even though the text sent shows it
- Quotes are matched after NFKC on each grapheme, with each run of white space (line breaks and tabs too) made one space; upper and lower case are kept apart. So a quote that is not the same as the text character for character may still be found. With `evidence: text`, the output holds the words actually cut from the text
- If any quote is empty or not found, the answer fails with a `quote` violation, and none of its tags is kept

`evidence` decides only how the output's quotes column shows the quotes. With B', the answer needs quotes even with `evidence: none`: they are checked, and only the column is left out.

### A (`method: a`, the default)

The answer first writes, in `reasoning`, a few sentences on how the text relates to each choice, then names the choices that apply.

```json
{ "reasoning": "…", "tags": [{ "name": "Food" }] }
```

`reasoning` is needed in the answer but not kept. A returns no quotes, so `evidence` can only be `none`.

### Checking the answer

With either method, an answer is checked in this order, and fails at the first check it does not pass (the kinds of violation are in [Usage](usage.md#the-json-on-standard-output)):

1. Can it be read as JSON (`parse`)?
2. Does it have the answer's shape (`shape`), and is each name a choice (`choice`)?
3. With B': is each quote in the text (`quote`)?

## When a row is judged again

Whether a pair is judged again depends on its key, its fingerprint and `rejudge`.

- **The key**: a sha256 of the agent, the model, the system text sent (the axis's label and description; the choices' names, descriptions and order), the user template, the answer's shape (the axis id and the choice names among it), the method's version and the checks' version. The definition's `name` and `version`, and `evidence`, `rejudge`, `batch`, `maxAttempts` and `concurrency`, are not in it
- **The fingerprint**: a sha256 of the text sent and where the column values are in it (the split into columns). Renaming or reordering the columns that appear in the text sent changes it too (a column whose value is only white space is not in the text sent, so changing it alone does not)
- **`rejudge: new`** (the default), in this order: a pair whose failures with the current key and text reached the limit (`maxAttempts`) is not judged (the limit counts failures: an attempt left open with no result written is not counted). Otherwise a pair that, with the current key and text, failed or has an attempt left open (by a run that stopped) is judged again (a failure or an attempt with another key or text does not count). Of the rest, a pair with a success for the same text (fingerprint) is not judged again, even with another key, and that result's `current` is `no` while the key differs. Anything else (a pair with no success for its current text) is judged. The whole table is in [Usage](usage.md#going-on-from-where-a-run-stopped)
- **`rejudge: all`**: every pair, once each run

To tag again with another model, definition text or method, add `--rejudge all` or use another `--out`.

## JSON Schema

The JSON Schemas (draft-07) of the definition file and the settings file come from the library as `definitionSchema` and `settingsSchema` ([The library](library.md)). Repeated axis ids, reserved ids, the rules for choice names, method A with `evidence`, and an id column among the text columns cannot be said in a schema: `validate`, `parseDefinition` and `parseSettings` check them.
