<!-- これが正本です。英語版（library.md）はこの訳なので、先にこちらを直してから訳します。 -->

# ライブラリ

[English](library.md) · **日本語**

コードから使うときの入口と約束をまとめます。CLI は [使い方](usage.ja.md)、定義と設定は [定義と設定](definition.ja.md) にあります。

## 2 つの入口

| 入口                         | 中身                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `@fune-gaku/text-tagger`     | 本体。定義と設定の確かめ・`runTagging`・`checkAnswer`・保管の口の型と決まり・メモリの保管の口・定義と設定の JSON Schema |
| `@fune-gaku/text-tagger/cli` | CLI。`main(args, io)` がコマンドを 1 つ動かして終了コードを返す。`USAGE` は使い方の文                                   |

本体はファイルを読まず、Node のモジュールも読み込みません。定義と設定は文字列かデータで受け取り、グラフは中に持っているので、Node（22.13 以上）でも Deno でも動きます。

npm には出していません。コードから使うときは、clone でビルドし（README の「試す」の `npm ci --ignore-scripts` と `npm run build` まで）、`npm pack --ignore-scripts` で作ったファイル（`fune-gaku-text-tagger-0.0.0.tgz`）を、使う側のプロジェクトで `npm install --ignore-scripts <そのファイル> "@graphai/openai_agent@^2.1.0"` で入れます（下の例は `openAIAgent` も読み込むので、`@graphai/openai_agent` も本体と同じ範囲の版で入れます）。

## 1 回分を動かす

定義と設定は、[定義と設定](definition.ja.md) の例（`definitionYaml`・`settingsYaml` はそれぞれのファイルの中身）とします。

```ts
import { openAIAgent } from "@graphai/openai_agent";
import { createMemoryStore, parseDefinition, parseSettings, runTagging } from "@fune-gaku/text-tagger";

const definition = parseDefinition(definitionYaml, "definition.yaml");
const settings = parseSettings(settingsYaml, "settings.yaml");
if (!definition.ok || !settings.ok) throw new Error("the definition or the settings are not valid");

const store = await createMemoryStore(records, settings.value.input); // records: [{ id: "1", 感想: "…" }, …]
for (;;) {
  const pass = await runTagging(definition.value, settings.value, { agents: { openAIAgent }, store });
  if (pass.refusal !== null) throw new Error(`the API refused a request: ${pass.refusal}`);
  if (!pass.hasWork) break;
}
console.log(store.entries());
```

- `parseDefinition(text, source)`・`parseSettings(text, source, overrides?)` は YAML の文字列を読んで確かめ、`{ ok: true, value }` か、問題の一覧 `{ ok: false, issues }` を返します。データを確かめるなら `checkDefinition`・`checkSettings` です。`parseSettings`・`checkSettings` は既定の値を埋めます
- `runTagging(definition, settings, options)` は **1 回分**（各軸が保管の口から 1 束ずつ取り出して送り、答えを確かめて書く）を動かし、その回の件数を返します。`hasWork` が `true` なら、まだ残りがあるかもしれないので、呼ぶ側が繰り返します。API が要求を断ったとき（HTTP 401・403・404 と、残高や上限の 429。送る agent が投げたエラーのクラス名と `status` で見分け、429 は `code` でも見分ける）は、その回の残りを送らず、断られた組と送らなかった組を書かずに `refused` に数え（試行は開いたまま残り、失敗に数えない）、`refusal` にその種類を入れ、`hasWork` を `false` にします。`hasWork` が `false` でも、判定していない組が残っていることがあるので、`refusal` を先に見ます
- `options.agents.openAIAgent` が送る agent です。今受け付けるのは `openAIAgent` だけで、ほかの agent は今後の予定です。`options.apiKey` を渡さなければ、openai SDK の既定（環境変数 `OPENAI_API_KEY`）になります。送り先は OpenAI の API（`OPENAI_BASE_URL`）です
- 同時に送る数は `settings.concurrency` です。送るノードのラベルは `llm` に決まっていて、今は呼ぶ側から差し替えられません
- 入力が正しくないとき、グラフが止まったときは `TaggingError` を投げます。メッセージはエラーの種類だけを示し、本文を含みません（入力の問題は `issues` にあります）

件数はその回の分だけです。実行全体の件数は、呼ぶ側が足し合わせます。前の実行で上限に達した組の数は、保管の口に聞きます（`ExhaustedCounter`）。

## 1 つの答えを確かめる

```ts
import { assembleText, checkAnswer, preparePrompts } from "@fune-gaku/text-tagger";

const [prompt] = await preparePrompts(definition.value, settings.value);
const row = assembleText({ 感想: "ケーキがおいしかった。" }, settings.value.input.text);
const checked = await checkAnswer(prompt, row, '{"reasoning":"ケーキの話。","tags":[{"name":"料理"}]}');
// checked: { ok, tags: [{ name, quotes }], violations: [{ kind, count }] }
// quotes は、方法 A では空、B' では本文の中の位置（[{ start, end }]）
```

- `preparePrompts` は、軸ごとに送る文（`system`・`user` のひな形）・答えの形（`answerType`）・鍵（`key`）を、`runTagging` と同じグラフで作ります。何も送りません
- `checkAnswer` は、1 つの答えを `runTagging` がモデルの答えを確かめるのと同じ決まりで確かめます。何も送らず、何も残しません
- `assembleText` は、本文の列から送る本文と値の位置（`spans`）を作ります。`fingerprint` はその指紋です

## 保管の口（`Store`）

`runTagging` は、行を保管の口から取り出し、結果を保管の口へ書きます。呼ぶのは次の 2 つだけです。

```ts
interface Store {
  claim(request: ClaimRequest): Promise<ClaimedRow[]>; // { axis, key, batch, rejudge, maxAttempts }
  write(target: WriteTarget, outcome: Outcome): Promise<WriteStatus>; // { axis, id, attempt }
}
```

型はどれも本体から出してあります。

- `claim` は、判定が要る行（`needsJudging` の決まり）を `batch` 行まで選び、それぞれに新しい試行を開いて返します（`id`・`attempt`・`text`・`spans`・`fingerprint`）。同じ実行で取り出した行は、もう返しません。`batch` より少なければ、今は残りが無いという意味です
- `write` は、その試行がまだ開いているときだけ結果を残して試行を閉じ（`written`）、開いていなければ何も変えません（`stale`）。残せなかったら `unrecorded` です。成功は結果を置き換え、失敗は前の結果を残して失敗を数えます（`recordOutcome` の決まり）
- 書く結果（`Outcome`）は、鍵・指紋・トークン数・版と、成功ならタグ（名前と引用の位置）、失敗なら違反の種類（エラーはクラス名だけ）です。本文・答え・エラーのメッセージは入りません

決まりは関数として出してあるので、自分の保管の口でも同じ決まりに従えます: `needsJudging`・`openAttempt`・`recordOutcome`・`isExhausted`。

`createMemoryStore(records, input)` は、すべてをメモリに持つ保管の口です。試験やコードから試すとき、自分の保管の口を書くときの手本に使えます。`entries()` で記録の写しを、`nextRun()` で「この実行で取り出した行」を忘れて次の実行のようにでき、`exhausted()` で上限に達した組を数えます。CLI は、状態ファイルを使う保管の口を持っています。データベースを使う保管の口と、保管の口が決まりに従っているかを確かめる試験は、今後の予定です。

## 本文とログ

`runTagging`・`checkAnswer`・`preparePrompts` は、本文をログ・例外のメッセージ・保管の口への記録に出しません。そのために、GraphAI のロガーを、何も出さないものにプロセス全体で差し替え、元に戻しません。同じプロセスのほかの GraphAI のグラフの診断も出なくなります。実行中に GraphAI のロガーを差し替えないでください（詳しくは [開発の手順](development.ja.md#本文とログ)）。

この約束が守るのは、このパッケージのノードと GraphAI 本体までです。送る agent とその SDK は外にあります。openai SDK は環境変数 `OPENAI_LOG=debug` のとき、要求と答えの詳細をログに出します。`runTagging` はこれを確かめないので（CLI の `tag` は確かめて止まります）、呼ぶ側で設定しないでください。

## JSON Schema

定義と設定の JSON Schema は `definitionSchema`・`settingsSchema` です。

## CLI をコードから動かす

```ts
import { main } from "@fune-gaku/text-tagger/cli";

const code = await main(["validate", "definition.yaml", "--settings", "settings.yaml"], {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});
```

`main` は、`text-tagger` コマンドと同じことを、このプロセスの中で、渡したストリームで行います。ファイルは今のフォルダから読みます。`tag`・`next`・`submit` を signal で止められるようにするには、`io.signals`（SIGINT・SIGTERM のたびに、`on` で渡した関数を呼ぶもの。型は `/cli` の `Io`・`Signal`）も渡します。渡さなければ、signal で止まる処理（動いている処理の後で止まり、lock を外す）は働きません。
