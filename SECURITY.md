<!-- Translated from SECURITY.ja.md, which is the source: change that first, then this. -->

# Security policy

**English** · [日本語](SECURITY.ja.md)

## Reporting a vulnerability

If you find a vulnerability, do not open an issue. Report it privately with "Report a vulnerability" on this repository's Security tab. A report stays private until a fixed version is out.

Please include:

- what happens (what can be read, what gets sent, and so on)
- the steps to reproduce it, with a small, made-up example (definition, settings and input). Do not send the definitions, judging text or texts you actually use, or proper names such as companies and people: the report may be made public after the fix
- the version you used, and whether it ran on Node or Deno

You will get a reply when the report arrives, with an outlook for when a fixed version will be out.

## Scope

Only the latest release gets fixes. The scope is this repository's code. For example:

- the input text or the text of a definition appears in logs, errors or output files when it should not
- the API key is read from somewhere other than the environment, or appears in output
- a tag that is not one of the choices, or a quote that is not in the text, is saved without being checked

Report a vulnerability in an LLM provider (OpenAI, Anthropic and others) or in GraphAI itself to them. If the version this tool uses is affected, please tell us here too.
