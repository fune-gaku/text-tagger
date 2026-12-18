<!-- Translated from README.ja.md, which is the source: change that first, then this. -->

# text-tagger

**English** · [日本語](README.ja.md)

text-tagger adds tags to texts. List the tags you want to use in a definition file, and an LLM picks the ones that fit each text. You do not need to train a model.

![Eight made-up reports tagged one at a time for three viewpoints. The quoted words are underlined in the text and linked by a line to their viewpoint](https://raw.githubusercontent.com/fune-gaku/text-tagger/main/docs/demo.gif)

The video shows eight made-up reports, set in a factory and a warehouse, being tagged for three viewpoints: Work, Work environment, and Gaps in the system. A viewpoint with no fitting tag shows None. The tags are from a real run with gpt-6-luna. The screen was made for this video; the tool itself runs from the command line and writes its results to a CSV file.

The author has been using an LLM to tag safety reports, so that they can be sorted and organized. With this tool, you can tag other kinds of text with tags you define.

## When to use it, and when not to

Use it when you have decided on viewpoints and the tags to use for each, and have many individual texts to tag, such as reports, inquiries, or free-text survey answers.

It only picks tags from the ones you list. It does not score or summarize. It sends each text in full to the model, so it cannot handle a document too long for one request.

## Try it (the work reports sample)

`examples/work-reports/` holds eight made-up reports set in a factory and a warehouse, a definition file, and a settings file. The definition lists the tags to choose from for each of three viewpoints: Work, Work environment, and Gaps in the system. The sample comes in Japanese (`ja/`) and English (`en/`), with the same content.

You need Node 22.13 or later, npm, git, and an OpenAI API key in the `OPENAI_API_KEY` environment variable.

The tagging command (`text-tagger tag`) sends each row's text (in the sample, the place and report columns) to OpenAI's API. For now, OpenAI is the only API it supports.

Tagging one row for one viewpoint is one judgment, and `tag` makes one request per judgment. The sample has 8 rows × 3 viewpoints = 24 judgments. A failed request may be retried automatically, so there can be more requests than that.

API usage is charged to the account the API key belongs to. To tag without an API key, see "Tagging with an agent" below (the agent's own model then reads the texts).

```sh
git clone https://github.com/fune-gaku/text-tagger.git
cd text-tagger
npm ci --ignore-scripts
npm run build
npm link
cd examples/work-reports/en
text-tagger tag definition.yaml --settings settings.yaml --input reports.csv --out result.csv
```

It is not published on npm, so you clone it and build it.

- `npm ci --ignore-scripts`: installs what the build needs, at the versions in `package-lock.json`, without running the dependencies' scripts
- `npm link`: makes the `text-tagger` command available (it puts a link to the clone in npm's global folder). The command runs from the clone, so do not delete or move the clone
- To update the tool: in the clone's folder, run `git pull`, `npm ci --ignore-scripts` and `npm run build`. No need to run `npm link` again
- To remove the command: `npm unlink -g @fune-gaku/text-tagger` (the clone stays; delete its folder if you no longer need it)
- Without `npm link`: type `node <clone>/dist/cli/bin.js` instead of `text-tagger`, for both `tag` and `validate` (from the sample's folder, `node ../../../dist/cli/bin.js`)
- Run these commands in a shell on macOS or Linux, or in WSL on Windows

Before sending, `tag` shows the maximum number of judgments it may send (24 for the sample) and the model, and asks whether to go ahead. Answer `y` to send. To send without being asked, add `--yes`. The sample's settings use the model `gpt-6-luna`. To use another model, add `--model <name>`.

## Input and result

One report from the sample (R01 in `reports.csv`):

| id  | place           | report                                                                                                                                                                                               |
| --- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R01 | Warehouse aisle | While carrying a load on a forklift, I was late to notice a person walking out from behind a shelf, and stopped suddenly. There was no mirror at the corner of the aisle, and I could not see ahead. |

In one run with gpt-6-luna, R01 got these tags and quotes (running it again from the start may give different ones):

| Viewpoint                         | Tags                                | Quotes (words taken from the text)                                                     |
| --------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------- |
| Work (`work`)                     | Carrying                            | Carrying: carrying a load on a forklift                                                |
| Work environment (`environment`)  | Blocked view<br>People and vehicles | Blocked view: walking out from behind a shelf<br>People and vehicles: a person walking |
| Gaps in the system (`system_gap`) | Signs and signals                   | Signs and signals: There was no mirror at the corner of the aisle                      |

In the sample's result CSV, the tags for Work go in the `work` column, and their quotes in the `work.quotes` column. The other viewpoints work the same way: each column name starts with the viewpoint's id from the definition (such as `work`).

When there are two or more tags, they appear on separate lines within the cell. Each viewpoint also has columns that keep track of its results (such as `work.key`, `work.current` and `work.failure`). [Usage](docs/usage.md#the-output-csv) explains them. The quotes columns appear only with method B' (explained in "Writing your own definition" below), and not when `evidence` is `none`.

The CSV is UTF-8 with a byte order mark, so it can be opened directly in Excel and other spreadsheet programs.

Next to the result CSV, `tag` also writes `result.state.jsonl` (a record of judgment results and the run's progress) and `result.run.json` (a record of the run). Neither keeps any of the texts. If it stops partway, you can usually run the same command again to continue where it left off. If it cannot continue, it says why. [Usage](docs/usage.md#going-on-from-where-a-run-stopped) explains which rows and viewpoints a later run sends, including when you re-tag with another model.

## Writing your own definition

A definition file lists the viewpoints under `axes`, and the tags to choose from for each under `choices`. The model reads each viewpoint's name (`label`) and description, and each tag's name and description, to choose the tags that fit.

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

A settings file names the model, the CSV column for the id, and the columns for the text (one or more).

```yaml
model: gpt-6-luna
input:
  id: id
  text: [review]
```

`text-tagger validate <definition> --settings <settings>` checks both files for mistakes.

There are two ways of picking tags:

- Method A (the default): the model writes its reasons first, then picks the tags. It returns no quotes
- Method B' (`method: bprime`): the model quotes the text for each tag it picks, and the tool checks that each quote is in the text

The sample uses method B', with `evidence: text` to put the quoted words in the result CSV. See [Definitions and settings](docs/definition.md) for how to write a definition, the full list of settings, and how the two methods differ.

## Tagging with an agent (no API key)

You can also have an agent such as Claude Code or Codex read the texts one by one and tag them. This repository's `skills/` folder holds two skills for this: `text-tagger-define`, which writes a definition, and `text-tagger-tag`, which tags.

Run the commands in "Try it" up to and including `npm link`. Then copy the two folders in the clone's `skills/` to `~/.claude/skills/` (Claude Code) or `~/.agents/skills/` (Codex). The skills use the `text-tagger` command. After updating the tool, copy the skills again.

**Use agent tagging only on texts that you or your organization wrote and trust.** The agent reads each text in its conversation, so it may follow instructions written in a text. This tool cannot limit the agent's tools.

To handle other texts with an agent, you would need an environment where the agent cannot access tools, files, environment variables or the network, and a new conversation for each text. The tagging skill (`text-tagger-tag`) does not work that way.

For other texts, use `tag`: it sends them to OpenAI's API without giving the model any tools.

## Similar tools

- [LangExtract](https://github.com/google/langextract) (Python): extracts structured information from text, guided by instructions and a few examples, and links each extraction to its place in the text
- [quallmer](https://github.com/quallmer/quallmer) (R): classifies texts and other material with an LLM, using a codebook you define (the categories and their descriptions). It also has functions for measuring agreement with classifications made by people

text-tagger is written in TypeScript and only picks from the tags in a definition. With method B', it checks that each tag's quote is in the text.

## More

- [Usage](docs/usage.md): the commands, input and output, resuming a run, and tagging with an agent
- [Definitions and settings](docs/definition.md): writing a definition, every setting, and the two methods
- [The library](docs/library.md): using it from code
- [Requests and bugs](CONTRIBUTING.md), [reporting a vulnerability](SECURITY.md), [development](docs/development.md)

## License

MIT ([LICENSE](LICENSE)). This also covers the sample and the documents.
