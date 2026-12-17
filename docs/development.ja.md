<!-- これが正本です。英語版（development.md）はこの訳なので、先にこちらを直してから訳します。 -->

# 開発の手順

[English](development.md) · **日本語**

## 必要なもの

- Node 24（`.nvmrc`）。`scripts/` の TypeScript を Node がそのまま動かすため、開発には 24 以上が要ります。配るパッケージは Node 22.13 以上で動きます
- Deno 2.9 以上（`brew install deno`）。`npm run verify` が、入れたパッケージを Deno でも動かします
- gitleaks（`brew install gitleaks`）。コミットの前に秘密の値を探します
- レビューに使う CLI（Codex CLI か Claude Code）

## はじめに

依存を上げる PR（Dependabot のものなど）を手元で試すときは、`npm install` の前に「依存の更新」の確かめをします。

```sh
npm install
```

`npm install` が `core.hooksPath` を `.githooks` に向けます。これで、コミットの前に gitleaks が動きます。ほかの場所（グローバルなど）で `core.hooksPath` が設定済みなら変えずに知らせます。書式は `npm run verify` と CI で確かめます。

## 変更のあとに回すもの

```sh
npm run verify
```

書式・lint・型・Vitest（`test/`）を確かめ、ビルドしてから、できたパッケージを `node --test`（`test-node/`）で確かめます。最後の `npm run test:pack` は、パッケージを `npm pack` して空のフォルダに入れ（リポの `package-lock.json` の版で、npm のキャッシュだけを使い（ネットワークは使えなくしてあります）、install のスクリプトは動かしません）、`test-pack/smoke.mjs` の 1 回分を Node と Deno で動かし、`test-pack/cli-smoke.mjs` を Node で動かします（入れた `text-tagger` コマンドの `--version`・`validate`、見出しだけの CSV での `tag`（何も送りません）、1 行の CSV での `next`・`submit`・もう一度の `next`（答えは見本が書きます）と、パッケージに 2 つのスキル（`skills/*/SKILL.md`）があること）。続いて `test-pack/example-smoke.mjs` を Node で動かし、作業の報告の見本（`examples/work-reports/` の日本語と英語の 2 つ）をそれぞれ空のフォルダへ写して、入れた `text-tagger` の `validate` と、入れたパッケージの `/cli` の `main` での `tag`（`fetch` を差し替え、何も送りません）を README と同じ引数で動かします。キャッシュに lockfile の版の依存が無いと止まるので、先に `npm ci`（か `npm install`）を済ませておきます。使う人が入れるときは範囲の中の別の版が選ばれえますが、この試験が確かめるのは lockfile の版です。lockfile を上げる PR では、その PR で選んだ版をこの試験で確かめます。CI（`.github/workflows/ci.yml`）も同じものを回し、そのあと Node 22.13（`engines` の下限）でも 3 つの見本を動かします。

作業の報告の見本（`examples/work-reports/` の `ja/` と `en/`）はパッケージに入れず、README のとおりリポから取って動かします。それぞれの見本の定義・設定・報告がそのまま動くことは、ソースの CLI で動かす試験（`test/example.test.ts`）と、入れたパッケージで動かす見本（`test-pack/example-smoke.mjs`）が確かめます。日本語と英語で ID・軸・選択肢の数・設定がそろっていることは、`test/example.test.ts` の試験が見ます。見本を直したら `npm run verify` で両方を回します。

`src/graphs/` の YAML を直したら、`npm run embed` で `src/graphs/generated.ts` を書き直します。本体はファイルを読まないので、グラフを文字列として持っています。書き直し忘れは `npm run verify` の試験が見つけます。答えの確かめ方か引用の照合を変えたら、`checkVersion`（`check.yaml` にある版の値）を上げます。

## 依存の更新

CI の Actions は、Dependabot が毎週月曜に、新しい版へ上げる PR を 1 本にまとめて作ります（`.github/dependabot.yml`）。提案するのは公開から 3 日たった版だけです。ただし、`@v7` のようなメジャーの版のタグが指す中身は、PR を待たずに新しいリリースへ動きます。npm の依存は、脆弱性が見つかったときに Dependabot のセキュリティ更新が PR を作ります。それ以外の npm の依存は手で上げ、`npm run verify` で確かめます。

Dependabot の PR も、CI の通過、最後のコミットでのレビューの LGTM（Claude Code か Codex のどちらか 1 つ。プランは作りません）、利用者の承認でマージします。手元で依存を入れる（`npm ci` も `npm install` も）前に、`package-lock.json` の差分を見ます。install のスクリプトを持つ項目（`hasInstallScript`）の行が差分にあれば（加わった、または版や `dev`・`devOptional`・`optional` の印が変わった）、その PR はマージせず、手元で依存も入れず、どう直すかを利用者が決めます。Actions の PR は、メジャーが変わったら変更点を読みます。

## 本文とログ

`runTagging` は、本文をログ・例外の文・保管の口への記録に出しません。GraphAI は agent が例外を投げると、そのノードの入力（本文を含む）をロガーに出すので、`runTagging` は動かす前に毎回、GraphAI のロガーを何も出さないものに差し替えます。差し替えはプロセス全体に効き、元に戻しません（GraphAI には今のロガーを取り出す手段がありません）。そのため、同じプロセスのほかの GraphAI のグラフの診断も出なくなります。`runTagging` の実行中に GraphAI のロガーを差し替えないでください。その間の例外で本文が出ることがあります。

記録するエラーは、決まった一覧（`src/agents/error-kind.ts`）にあるクラス名だけで、メッセージは使いません。この約束が守るのは、このパッケージのノードと GraphAI 本体までです。送る agent とその SDK は外にあります。分かっているものとして、openai SDK は環境変数 `OPENAI_LOG=debug` のとき、要求と答えの詳細をログに出し、本文や答えが入る経路があります（既定の `warn` では出しません）。試験は `test/run.test.ts` と `test/openai-agent.test.ts` にあります。

## レビュー

計画も PR も、実装したツールとは別のツールがレビューします（Claude Code が実装したら Codex、Codex が実装したら Claude Code）。`scripts/agent-review.ts` が、レビューする側を資料のフォルダだけを読める状態（読み取りのみ・ネットワークなし・秘密のパスは拒否）で起動し、レビューの前後で資料・起動スクリプト・作業ツリーの SHA が変わっていないことを確かめます。

1. リポの外に資料のフォルダを作ります。計画か差分、関係するファイル、`request.md` を入れます。`request.md` には依頼の文（何を、どの観点で見てほしいか、最後の行に書いてほしい判定）を書き、その中に `Review SHA = <対象のコミットの SHA>` の行を 1 つだけ含めます。リポの指示ファイル（`AGENTS.md` など）を入れるときは `source/` の下に置きます。`source/` は対象の SHA から `git archive` で作り、前の巡の写しを使い回しません
2. 資料には、架空のデータと公開してよいものだけを入れます。レビューする側に渡るためです
3. 準備して、起動します:

```sh
node scripts/agent-review.ts prepare --repo . --materials <資料> --baseline <資料の外の baseline.json> --agent codex --mode pr --sha <SHA>
node scripts/agent-review.ts run     --repo . --materials <資料> --baseline <同じ baseline.json> --agent codex --mode pr --sha <SHA> --attempt <資料の外の出力の接頭辞>
```

レビューの最後の行が判定です（`CODEX VERDICT: LGTM` など。計画は `CODEX PLAN VERDICT: APPROVE`）。指摘を直したら、新しい SHA でやり直します。

PR には CodeRabbit もレビューを書きます（`.coderabbit.yaml`。英語）。付いた指摘は、マージの前に、別のツールのレビューの指摘と同じく採否を決め、直さないものには理由を返信します。CodeRabbit のレビューはマージの条件ではなく（無料の範囲には 1 時間あたりの上限があり、付かないことがあります）、別のツールのレビューの代わりにもなりません。レビューが始まらないときは、PR に `@coderabbitai review` と書きます。

CodeRabbit はコミットを積みません。PR の本文と題は、本文に `@coderabbitai summary`、題に `@coderabbitai` と書いたときだけ書き換えます。組織の外の人の issue やレビューのコメントには応えません（外の人の PR もレビューはします）。設定は main の `.coderabbit.yaml` だけが効き、PR の中で変えてもマージするまで効きません。
