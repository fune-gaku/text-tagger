---
name: text-tagger-define
description: Write or change the definition file and the settings file for text-tagger, a tool that tags texts with the choices a definition lists, using an LLM (with method B', it also quotes the words behind each tag). Use when the user wants to set text-tagger up for a kind of text, add or change an axis or its choices, or fix a definition or settings file that does not validate.
---

# Write a text-tagger definition and its settings

A definition lists the axes to tag on. Each axis has choices, and each choice has a description: the model (or the agent) reads them to decide which choices apply to a text. The settings name the model and the CSV columns that hold each row's id and its text. You write both as YAML with the user, and run `text-tagger validate` until it passes.

## Ask the user; do not read the texts

Ask:

- what kind of text it is, and who writes it;
- the CSV's column with each row's id, and the column or columns with the text;
- for each axis: what it decides, and its choices, each with a description of when it applies;
- the model to use, if they will tag with `text-tagger tag`.

Do not ask for the texts themselves, and do not open the CSV or any other file of texts: only the tagging skill reads texts, after the user has said they or their organization wrote them, and trust them. When an example helps, make one up.

The definition is the user's work. Write it only to the files they asked for, and do not send it or quote it anywhere else.

## The definition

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

- `id`: letters, digits, `_` and `-`, unique among the axes. It names the output's columns.
- `label` and `description`: what the axis decides, in the words the model reads.
- `choices`: each with a `name` (unique on its axis) and a `description` that says when it applies. Write the descriptions so that two choices are easy to tell apart.
- `version`: a string, a label for the people who keep the definition. `text-tagger tag` writes it, with `name`, in the run record beside its output (for `result.csv`, `result.run.json`). It is not part of a judgment's key, so raising it tags nothing again. Raise it whenever an axis or a choice changes. A change to an axis's label, description or choices alters what is sent for that axis, so that axis's results tagged before it show `current` `no` (`yes` again if it is set back; adding an axis leaves the others' results as they are). With the default `rejudge: new`, changing the definition does not make every row whose text has not changed be tagged again: to tag again with the new definition, use `--rejudge all` or another `--out`.

## The settings

```yaml
model: a-model-name
input:
  id: id
  text: [review]
```

`model` and `input` are needed. The others have defaults: `method` (`a`, the default: a required `reasoning`, then the names without quotes, with `evidence: none`; `bprime`: each tag quotes the text), `evidence` (`position`, `text` or `none`: what the output shows for each quote with `bprime`), `rejudge`, `batch`, `maxAttempts`, `concurrency`, and `agent` (`openAIAgent` for `text-tagger tag`; `agent:<name>` when an agent answers by itself).

## Check

```sh
text-tagger validate <definition.yaml> --settings <settings.yaml>
```

It ends with 0 and says `valid`, or ends with 2 and names each problem with its file and place. Fix each one, and run it again until it passes. Then tell the user where the two files are.
