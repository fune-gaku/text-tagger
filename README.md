<!-- Translated from README.ja.md, which is the source: change that first, then this. -->

# text-tagger

**English** · [日本語](README.ja.md)

A tool that tags texts once you write a definition file (a tagger). An LLM picks from the definition's choices and shows the words in the text behind each tag. No training needed.

The words behind each tag (quotes from the text) come with the default method, B'. With method A, or with `evidence: none`, the output has no quotes column ([Definitions and settings](docs/definition.md)).

The author has had an LLM tag safety reports to sort and organize them. This tool puts that approach into a form you use by writing a definition file.

## What it suits, and what it does not

It suits a place that has a classification (aspects, each with its choices) and a pile of texts to read through it. It tags texts that come one at a time, such as reports, inquiries or the free-text answers of a survey, with choices from a fixed list.

It only picks from the choices: it does not score or summarize. Each text is sent whole, in one request for each axis, so a document too long for one request is out of its reach.

## Try it (the 4M sample)

`examples/4m/` holds 20 made-up reports from workplaces on land (19 near misses, and one check that found nothing), and a definition that picks the factors behind each from the 4M (Man, Machine, Media, Management).

You need Node 22.13 or later and an OpenAI API key (the environment variable `OPENAI_API_KEY`).

```sh
git clone https://github.com/fune-gaku/text-tagger.git
cd text-tagger/examples/4m
npx @fune-gaku/text-tagger tag definition.yaml --settings settings.yaml --input reports.csv --out result.csv
```

Before sending, it shows how many judgments it will send and to which model, and asks (`y` sends). Add `--yes` to send without being asked. The sample's settings name the model `gpt-6-luna`; `--model <name>` picks another (on the first run too).

To tag a `result.csv` again with another model, add `--rejudge all` or use another `--out`: by default (`rejudge: new`), changing the model does not make every row that already has a success for the same text be judged again (the rules are in [Usage](docs/usage.md#going-on-from-where-a-run-stopped)).

The sample is there to show how the tool works, not to show that its 4M judgments are right.

## Reading the result

`result.csv` has a header row; after the id column come these columns for each axis (the sample has one axis, `factor_4m`):

| Column           | What it holds                                                                                                                                                                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<axis>`         | The tags, one per line                                                                                                                                                                                                                                                |
| `<axis>.quotes`  | The quote behind each tag. By default its place in the text sent (`Man [12,20]`); with `evidence: text`, the quoted words (`Man: 急ぎの注文が重なり`)                                                                                                                 |
| `<axis>.key`     | The key of the judgment that gave the result, made from the agent, the model, the system text sent (the axis's label and description, and its choices), the user template, the answer's shape and the method. The row's text is not in the key but in the fingerprint |
| `<axis>.current` | `yes` if the result is for the current key and text, otherwise `no`; empty when there is no result                                                                                                                                                                    |
| `<axis>.failure` | When a judgment failed with the current key and text: the last failure's kinds and the attempts (`choice (attempts 1 of 3)`, for example)                                                                                                                             |

Only the default method, B', returns quotes; method A does not. To get quotes after tagging with A, switch to B' and add `--rejudge all`, or use another `--out`. How places are counted, and how each column is decided, is in [Usage](docs/usage.md).

The output is UTF-8 with a byte order mark, and opens in a spreadsheet. A cell that starts with a character a spreadsheet reads as a formula (`=`, `+`, `-`, `@` and others) gets a leading `'`, ids included. To match such ids by machine, use the state file.

Beside the output come `result.state.jsonl` (the state file) and `result.run.json` (the run record). The state file keeps each judgment's result; run the same command again and it reads the results in the state file and sends only the rows that need judging. Which rows those are (including when a failed or unfinished judgment is tried again, and the limit on failures) is in [Usage](docs/usage.md#going-on-from-where-a-run-stopped). The run record keeps the definition's name and version, the settings (not the id and text columns' names, nor the input's encoding), the counts and the tokens; it keeps no text.

## Writing your own definition

A definition file lists the axes and their choices. The axis's label and description and the choices' names and descriptions are what the model judges by.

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

`npx @fune-gaku/text-tagger validate <definition> --settings <settings>` checks them. How to write them, every setting and the methods are in [Definitions and settings](docs/definition.md).

## Tagging with an agent (no API key)

An agent such as Claude Code or Codex can tag by answering each judgment itself. The package ships two skills: `text-tagger-define`, which writes a definition, and `text-tagger-tag`, which tags.

```sh
npm install -g @fune-gaku/text-tagger
ls "$(npm root -g)/@fune-gaku/text-tagger/skills"
```

Copy the two folders there into `~/.claude/skills/` (Claude Code) or `~/.agents/skills/` (Codex); from a clone of the repository, its `skills/` folder works too. The steps are for a POSIX shell (`sh`, `bash`, `zsh`).

**Use it only for texts that you or your organization wrote, and trust.** The agent reads each text in its conversation, so it may follow instructions written in a text, and this tool cannot limit the agent's tools. Using an agent on other texts would need a place with its tools, files, environment variables and network limited, and a new context for each text; the skill does not work that way. For other texts, use `tag`, which sends through the API to a model with no tools.

## Are the tags right?

This tool does not promise that its judgments are right. Its accuracy has not been measured in any field yet, safety reports included. Before relying on it, have people tag some of your texts, and compare.

## Similar tools

- [LangExtract](https://github.com/google/langextract) (Python): extracts structured information from texts from instructions and a few examples, and maps each extraction to its place in the text.
- [quallmer](https://github.com/quallmer/quallmer) (R): codes texts and other material qualitatively with an LLM from a codebook you define, and has functions that measure agreement with people's coding.

text-tagger keeps to picking from a definition's choices, and with the default method, B', checks each tag's quote against the text (TypeScript, with a CLI).

## More

- [Usage](docs/usage.md): the commands, input and output, going on from where a run stopped, and the agent's route
- [Definitions and settings](docs/definition.md): writing a definition, every setting, and the methods
- [The library](docs/library.md): using it from code
- [Requests and bugs](CONTRIBUTING.md), [reporting a vulnerability](SECURITY.md), [development](docs/development.md)

## License

MIT ([LICENSE](LICENSE)), the sample and the documents included.
