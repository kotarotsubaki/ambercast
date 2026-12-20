---
title: ambercast run
description: ambercast run コマンドのフラグ、再生パス、明示的な AI 解決、グラウンディングの書き戻し、レポートの永続化を解説する。
---

`ambercast run` はテストプロンプトをターゲット環境に対して実行し、決定論的な再生（replay）と実行結果の書き込みを管理する。再生は既定で AI を呼び出さない。グラウンディング（grounding）ミスは `grounding-unresolved`（終了コード 4）としてフェイルクローズし、`--resolve` の利用を案内する。ミスをライブ AI で解決するには `--resolve` を渡す。

## フラグ {#flags}

| フラグ | 値 | 効果 | 既定値 |
| --- | --- | --- | --- |
| files | path[] | リテラルプロンプト。未指定時は検出（discovery）を選択 | discovery |
| --grep | pattern | 正規表現によるパスフィルター | omitted |
| --headed | boolean | ブラウザ画面を表示（headed） | false |
| --resolve | boolean | グラウンディングミス時のライブ AI 解決を明示的に有効化 | false |
| --update-cache | boolean | キャッシュの書き込みを要求 | false |
| --stale | fail\|regenerate | stale（古くなった状態）ポリシーのパーサー値 | fail |
| --ai | claude\|codex | 解決プロバイダーのオーバーライド | omitted |
| --allow-empty | boolean | 空の選択を許可 | false |
| --list | boolean | 再生を実行せずに一覧表示 | false |
| --json | boolean | JSONエンベロープ形式で出力 | false |
| --no-color | boolean | ANSIエスケープシーケンスを無効化 | false |

`--resolve`・`--ai`の挙動は[不足しているグラウンディングを解決する](#resolve)、`--update-cache`は[グラウンディングの書き戻し](#grounding-write-back)、`--stale=regenerate`の拒否タイミングは次節で詳しく扱う。

<a id="replay-paths"></a>

## 再生 {#replay}

| 条件 | AIプロバイダー | 結果パス |
| --- | --- | --- |
| グラウンディングヒット | その再生では使用しない | 決定論的再生 |
| グラウンディングミス、`--resolve` なし | なし | `grounding-unresolved`（終了コード 4）としてフェイルクローズ |
| グラウンディングミス、`--resolve` あり | リゾルバー（`--ai` によるオーバーライド） | ライブ AI 解決および書き戻しの可能性 |

保存済みの要素のエントリがミスになるのは、ステップの締め切りまで一致しなかったときだけである。待ち方と限界は、[ページの切り替わりを待つ](/ambercast/ja/explanation/replay-and-grounding/#stored-entry-wait)で説明する。

ランタイムは、設定の読み込みやファイル I/O を行う前に `--stale=regenerate` を拒否する。ブラウザ・環境変数に基づくシークレット・設定・`--resolve` が使用できるプロバイダー解決機構は、この拒否判定の後に構成される。シークレット値は、許可されたブラウザシンクでのみ `AMBERCAST_SECRET_<NAME>` から解決される。`run` は生成の同意を要求しない。

## AI呼び出し {#ai-calls}

プロバイダーの解決機構は run ユースケースに渡されるため、グラウンディング済みの再生は利用可能なプロバイダーが無くても進行する。キャッシュミスでその解決機構を使えるのは、`--resolve` を指定した場合だけである。

## 不足しているグラウンディングを解決する {#resolve}

`--resolve` は AI 解決パスを明示的に有効化する。指定しない場合、グラウンディングミスはプロバイダーをディスパッチせずにフェイルクローズする。

既定のローカル書き戻しでは、解決した実行が再解決した指紋を保存して通ることがある。

## グラウンディングの書き戻し {#grounding-write-back}

`run` は、解決された書き戻しゲートが許可した場合にのみ変更後のグラウンディングを書き込む。`--update-cache` はこのゲートへの明示的な入力の1つであり、CI環境では`ci.updateGroundingCache`との組み合わせで、ローカル環境では`localWriteBack`の設定と組み合わせて判定される。ローカル環境と CI 環境の全条件は [設定](/ambercast/ja/reference/configuration/#grounding) を参照する。

## レポートと終了コード {#report-and-exits}

`<runsDir>/<runId>/report.json` へのレポート永続化（`reportPersistence`）を試みるのは `run` だけである。書き込み完了後は `persisted`、部分的な内容が外部に見えない状態での書き込み失敗は `failed`、結果確定前の失敗を含め書き込みを試みなかった場合は `not-attempted` になる。

実行結果ステータスは `passed`・`failed`・`error`・`listed`・`skipped` のいずれかであり、プロセス終了コードの値と優先順位は [終了コード](/ambercast/ja/reference/exit-codes/#aggregation-priority) が定める。

ケースが `passed` で `replayReadiness.status` が `not-ready` の場合、人向けの出力は結果の下に次の 1 行を表示する。

```text
  replay: not ready (run "ambercast run --resolve --update-cache <file>")
```

書き戻しの許可がなく変更を保存しなかった場合は、代わりに次の行を表示する。

```text
  replay: not ready (the grounding was not saved; rerun with --update-cache)
```

`<file>` は対象のプロンプトのパスである。`failed` と `error` のケースにはこの行を表示しない。JSON では、計画を得た後の失敗したケースにも任意の `replayReadiness` が付く。準備状態は終了コードを変えない。[レポート](/ambercast/ja/reference/reports/#run-results) が値と判定の範囲を定義する。

関連リンク: [設定](/ambercast/ja/reference/configuration/#grounding)、[レポート](/ambercast/ja/reference/reports/#run-results)、[ファイルレイアウト](/ambercast/ja/reference/file-layout/#run-artifacts)、[終了コード](/ambercast/ja/reference/exit-codes/#aggregation-priority)

## 実行ごとに変わる隣の表示 {#changing-neighbor-text}

保存済みの成分があり、対象と構造が同じまま隣の表示だけが実行ごとに変わる場合、最初のAIなしの再生は一度止まる。`ambercast run --resolve` を再実行し、その結果をグラウンディングに書き戻せれば、以後は、再解決のときに違っていた隣の表示の違いでこの要素の再生が止まることはない。ほかの原因の停止は含まないので、その要素が以後かならずAIなしで再生できるとは限らない。対象のアクセシブルな名前の有無は問わない。

v5より前のグラウンディングには成分がないため、停止がもう一度増える。最初のresolveは成分つきの厳密なエントリを作り直す。その次のresolveで、除外するスロットが加わる。

隣接する要素の出現や消失など、構造の変化は不一致のままとし、照合を緩めない。resolveの許可がない再生では、除外するスロットを追加しない。操作直前は、除外した名前も含め、同じ実行で取得した完全な指紋を比べる。

表示の変化をresolveする前に、ページが意図したレコードを表示しているか確認する。[レポート](/ambercast/ja/reference/reports/#neighbor-name-warnings)で、新たに除外したスロットと保存の成否を確認できる。

## 保存したブラウザー状態 {#saved-browser-state}

`targets.<name>.storageState` は保存した Cookie と localStorage から `run` と一覧表示以外の `heal` を開始する。ファイルの検証と対象コマンドは[設定](/ambercast/ja/reference/configuration/#saved-browser-state)を参照する。状態の読み込みは認証の確認ではない。
