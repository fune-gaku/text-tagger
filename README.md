<!-- Translated from README.ja.md, which is the source: change that first, then this. -->

# text-tagger

**English** · [日本語](README.ja.md)

A tool that tags texts once you write a definition file (a tagger). An LLM picks from the definition's choices. No model training needed.

![Eight made-up reports tagged one at a time by three viewpoints; each tag is linked by a line to the words in the text it rests on](https://raw.githubusercontent.com/fune-gaku/text-tagger/main/docs/demo.gif)

Eight made-up reports from a factory and a warehouse (the English sample) being tagged by three viewpoints: the work, the work environment, and gaps in the system. The answers are those of a run with gpt-6-luna. The screen was made for this video; the tool itself is a command that writes its results to a CSV.

The author has had an LLM tag safety reports to sort and organize them. This tool puts that approach into a form you use by writing a definition file.

## What it suits, and what it does not

It suits a place that has a classification (viewpoints, each with its choices) and a pile of texts to read through it. It tags texts that come one at a time, such as reports, inquiries or the free-text answers of a survey, with choices from a fixed list.

It only picks from the choices: it does not score or summarize. Each text is sent whole, in one request for each viewpoint, so a document too long for one request is out of its reach.

## Try it (the work reports sample)

`examples/work-reports/` holds 8 made-up reports from a factory and a warehouse, and a definition that picks from three viewpoints: the work, the work environment, and gaps in the system. It comes in Japanese (`ja/`) and in English (`en/`), with the same content.

You need Node 22.13 or later, npm and git, and an OpenAI API key (the environment variable `OPENAI_API_KEY`).

`tag` sends each row's text to OpenAI's API (OpenAI is the only one it sends to for now). It makes one judgment for each row on each viewpoint, 24 for the sample; the SDK may send a request that fails again, so there may be more requests than that. The cost goes to the API key. To tag without an API key, see "Tagging with an agent" below (the agent's model then reads the texts).

```sh
git clone https://github.com/fune-gaku/text-tagger.git
cd text-tagger
npm ci --ignore-scripts
npm run build
npm link
cd examples/work-reports/en
text-tagger tag definition.yaml --settings settings.yaml --input reports.csv --out result.csv
```

It is not on npm, so you clone it and build it. `npm ci` installs the dependencies at the versions in `package-lock.json`, with the development ones the build needs (`--ignore-scripts` runs none of their scripts). `npm link` puts a link to the clone as a package, and the `text-tagger` command, in npm's global folder (keep the clone where it is). To update, run `git pull`, `npm ci --ignore-scripts` and `npm run build` in the clone (no need to link again). To remove it: `npm unlink -g @fune-gaku/text-tagger`. Without `npm link`, run `node <clone>/dist/cli/bin.js` in place of `text-tagger` (from the sample's folder, `node ../../../dist/cli/bin.js`; the same for `validate`). The commands are for a POSIX shell (macOS, Linux, WSL and others).

Before sending, it shows how many judgments it will send and to which model, and asks (`y` sends). Add `--yes` to send without being asked. The sample's settings name the model `gpt-6-luna`; `--model <name>` picks another.

## Input and result

One report of the sample (R01 in `reports.csv`):

| id  | place           | report                                                                                                                                                                                               |
| --- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R01 | Warehouse aisle | While carrying a load on a forklift, I was late to notice a person walking out from behind a shelf, and stopped suddenly. There was no mirror at the corner of the aisle, and I could not see ahead. |

In `result.csv`, R01 got these tags and quotes on each viewpoint (one run with gpt-6-luna; another run may differ):

| Viewpoint                         | Tags (the `<axis>` column)          | Quotes (the `<axis>.quotes` column)                                                    |
| --------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------- |
| Work (`work`)                     | Carrying                            | Carrying: carrying a load on a forklift                                                |
| Work environment (`environment`)  | Blocked view<br>People and vehicles | Blocked view: walking out from behind a shelf<br>People and vehicles: a person walking |
| Gaps in the system (`system_gap`) | Signs and signals                   | Signs and signals: There was no mirror at the corner of the aisle                      |

Several tags go on separate lines in the cell. Each viewpoint also has `.key`, `.current` and `.failure` columns ([Usage](docs/usage.md#the-output-csv)). The output is UTF-8 with a byte order mark, and opens in a spreadsheet.

Beside the output come `result.state.jsonl` (the state file) and `result.run.json` (the run record). Run the same command again and it sends only the rows that need judging. Which rows those are (tagging again with another model included) is in [Usage](docs/usage.md#going-on-from-where-a-run-stopped). The run record keeps no text.

## Writing your own definition

A definition file lists the viewpoints (axes) and their choices. The axis's label and description and the choices' names and descriptions are what the model judges by.

```yaml
format: 1
name: reviews
version: "1"
axes:
  - id: topic
    label: Topic
    description: What the review is about.
    choices:
      - name: Food
        description: What was eaten or drunk.
      - name: Service
        description: How the staff dealt with the guests.
```

A settings file names the model, and the CSV's id column and text columns.

```yaml
model: gpt-6-luna
input:
  id: id
  text: [review]
```

`text-tagger validate <definition> --settings <settings>` checks them.

There are two methods. The default, A, writes its reasons and then picks choices, and returns no quotes. B' (`method: bprime`) returns a quote from the text for each tag it picks, and checks that the quote is in the text. The sample runs B', with `evidence: text` to put the quoted words in the output. How to write a definition, every setting and how the methods differ are in [Definitions and settings](docs/definition.md).

## Tagging with an agent (no API key)

An agent such as Claude Code or Codex can tag by answering each judgment itself. The repository's `skills/` holds two skills: `text-tagger-define`, which writes a definition, and `text-tagger-tag`, which tags.

With the steps of "Try it" done through `npm link`, the `text-tagger` command the skills use is there. Copy the two folders in the clone's `skills/` into `~/.claude/skills/` (Claude Code) or `~/.agents/skills/` (Codex). After updating the clone, copy the skills again. The steps are for a POSIX shell (`sh`, `bash`, `zsh`).

**Use it only for texts that you or your organization wrote, and trust.** The agent reads each text in its conversation, so it may follow instructions written in a text, and this tool cannot limit the agent's tools. Using an agent on other texts would need a place with its tools, files, environment variables and network limited, and a new context for each text; the skill does not work that way. For other texts, use `tag`, which sends through the API to a model with no tools.

## Similar tools

- [LangExtract](https://github.com/google/langextract) (Python): extracts structured information from texts from instructions and a few examples, and maps each extraction to its place in the text.
- [quallmer](https://github.com/quallmer/quallmer) (R): codes texts and other material qualitatively with an LLM from a codebook you define, and has functions that measure agreement with people's coding.

text-tagger keeps to picking from a definition's choices, and with method B', checks each tag's quote against the text (TypeScript, with a CLI).

## More

- [Usage](docs/usage.md): the commands, input and output, going on from where a run stopped, and the agent's route
- [Definitions and settings](docs/definition.md): writing a definition, every setting, and the methods
- [The library](docs/library.md): using it from code
- [Requests and bugs](CONTRIBUTING.md), [reporting a vulnerability](SECURITY.md), [development](docs/development.md)

## License

MIT ([LICENSE](LICENSE)), the sample and the documents included.
