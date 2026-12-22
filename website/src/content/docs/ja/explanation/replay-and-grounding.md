---
title: 再生とグラウンディング
description: 再生が記録済みのグラウンディングを使ってAIを呼ばずに動く仕組みと、ミスしたときの扱いを説明する。
---

グラウンディングが全ステップを覆う実行は、AIを呼ばずに再生できる。覆えないミスは、既定ではフェイルクローズし、`--resolve` を付けたときだけその場で解決する。

## 再生の証拠としてのグラウンディング {#grounding-as-replay-evidence}

`run` がグラウンディングを参照するのは、`ai` ステップと、要素に結び付くステップ（click、press、fill、fill-secret、capture）だ。ナビゲーションとすべてのアサーションは、グラウンディングを引かず実ページを直接確かめる。

要素のエントリは、ロケーター、フィンガープリント、意図のダイジェスト、来歴を持つ。解決は保存済みのロケーターで行い、フィンガープリントを照合する。

リゾルバーは、命中、`fingerprint-mismatch`、`element-not-found`、`ambiguous-match`、`snapshot-invalid`、`secret-contaminated` を区別する。保存済みの除外スロットがあれば、以下の限定した規則で照合できる。要素の計算と再解決では、この2つがケースを中止させる。待機中の `snapshot-invalid` はミスで、締め切りまで繰り返す。待機は `secret-contaminated` を返さない。

再生中の判断は、次の4つに分かれる。

- 有効なエントリがあれば、AIを呼ばずに再生する。
- 整合性が壊れている場合は、`--resolve` の有無に関わらずフェイルクローズする。
- 回復できるミスで `--resolve` がある場合は、その場で解決する。
- 回復できるミスで `--resolve` がない場合は、`GROUNDING_UNRESOLVED`（終了コード4）で止まる。

関連リンク: [グラウンディングドキュメント](/ambercast/ja/spec/grounding-document/)、[要素フィンガープリント](/ambercast/ja/spec/fingerprint/)、[ambercast run](/ambercast/ja/reference/cli/run/#ai-calls)

## 命中したときの再生 {#grounding-hit}

記録済みで有効なAIトレースは、AIエグゼキューターを解決せずに再生する。この経路はエージェント的なフォールバックより前だ。

要素の解決が命中したときは、同じ実行で観測した完全な指紋を渡し、新しい解決は要求しない。キャッシュが揃っていれば、プロバイダーを調べずに実行でき、AI呼び出しのイベントも出ない。

関連リンク: [ambercast run](/ambercast/ja/reference/cli/run/#replay)、[CIにおける決定性](/ambercast/ja/explanation/determinism-in-ci/#bounded-side-effects)

## 解決を明示したときのミス {#miss-with-explicit-resolution}

整合性が壊れていると、`--resolve` を付けてもフェイルクローズする。カバレッジか検証の証明に失敗した場合が当てはまる。不正なJSONは当てはまらない。カバレッジの主張を読み取れないので、`--resolve` が解決するキャッシュミスになる。

`--resolve` が扱うのは次の2つだ。1つは、グラウンディングが無い、全体として使えない（不正なJSONなど）、ステップのエントリが無い場合。もう1つは構造が有効で回復できるエントリで、廃止形式のものも含む。要素に結び付くステップがある計画では、`--resolve` なしの `run` が `GROUNDING_UNRESOLVED` と報告する。ライブ解決が要素を見つけ、後述のとおり保存されるなら、`run --resolve --update-cache` が作り直す。

`--resolve` ありでは、要素のミスをその場で解決する。ケースの途中で確認済みにするには、少なくとも 1 つのステップが操作を `confirms` に挙げる必要がある。該当する全ステップが有効な根拠で合格すると、エントリを保存対象にする。

ケースの全ステップが合格すると、残りの操作と capture のエントリも保存対象になる。操作には、`confirms` に挙がらないものや、`element-visible` の一致が複数あるものも含む。

失敗・中断したケースでは、保存対象の要素エントリは `confirms` で確認済みになったものだけだ。ファイルへの保存にはライトバックのゲートの許可が必要で、ゲートは `localWriteBack`、`--update-cache`、`ci.updateGroundingCache` で決まる。

ケースが合格し保存も成功すると、同じ計画と画面の状態から AI なしで再生できる。`ai` ステップのエントリは、検証の記録を残して合格したときだけ作る。残さずに合格した `ai` ステップは、再生時も `--resolve` が必要だ。

関連リンク: [ambercast run](/ambercast/ja/reference/cli/run/#grounding-write-back)、[グラウンディングのライトバック制御](/ambercast/ja/how-to/control-grounding-writeback/)

## 解決しないミス {#unresolved-miss}

`--resolve` なしの `run` は、コールドスタートのミスと回復できるミスをその場では解決しない。AI主導の再生で使えるトレースを持たない `ai` ステップは、`grounding-unresolved`（終了コード4）でフェイルクローズし、`--resolve` を案内する。要素のミスも同じく終了コード4で止まる。

関連リンク: [ambercast run](/ambercast/ja/reference/cli/run/#resolve)、[構造化出力の読み取り](/ambercast/ja/agents/reading-structured-output/#decision-tree)

## ページの切り替わりを待つ {#stored-entry-wait}

保存済みのエントリが一致しなくても、1回ではミスにしない。最大100ms待って照合し直し、一致か締め切り超過まで続ける。照合そのものの時間は別だ。

締め切りは、ステップの開始の `resolveTimeoutMs` 後だ。切り替わる途中でも、後で一致すればAIなしで続く。

除外スロットを除いて比べ、不一致なら操作しない。

締め切りを過ぎてミスになると、`--resolve` なしでは `GROUNDING_UNRESOLVED`（終了コード4）で止まり、ありでは解決し直す。`resolveTimeoutMs` を大きくすると（上限 `60000`）待ちも長くなり、`0` なら照合は1回である。

指紋が表すのは、対象と、その親・前後の兄弟の role と名前だけで、ページやレコードは表さない。待つ間、離れる途中のページで同名要素の周りが同じ role と名前で、locator がその1要素だけに当たると、一致して操作する。問題になるテストは、操作前に、新ページだけの表示と、旧ページだけの要素の `element-count` が `0` であることをアサートする。アサートは締め切りまで待つので、操作は両方の後になる。

`--resolve` なしの再生は、締め切りまでにどの照合も一致しないときだけ止まる。切り替わりがそれより遅い対象は `resolveTimeoutMs` を大きくする。離れる途中のページが既に一致していれば即座に操作し、大きくしても効かない。`--resolve` ありでは、その時点の画面で解決し直すため、離れる途中のページのこともある。

## 実行ごとに変わる隣の表示 {#changing-neighbor-text}

保存済みの成分があり、対象と構造が同じまま隣の表示だけが実行ごとに変わる場合、最初のAIなしの再生は一度止まる。`ambercast run --resolve` を再実行し、その結果をグラウンディングに書き戻せれば、以後は、再解決のときに違っていた隣の表示の違いでこの要素の再生が止まることはない。ほかの原因の停止は含まず、その要素が以後かならずAIなしで再生できるとは限らない。対象のアクセシブルな名前の有無は問わない。

v5より前のグラウンディングには成分がないため、停止がもう一度増える。最初のresolveは成分つきの厳密なエントリを作り直す。その次のresolveで、除外するスロットが加わる。

隣接要素の出現や消失など、構造の変化は不一致のままとし、照合を緩めない。resolveの許可がない再生では、除外するスロットを追加しない。操作直前は、除外した名前も含め、同じ実行で取得した完全な指紋を比べる。

resolveの前に、ページが意図したレコードを表示しているか確認する。[レポート](/ambercast/ja/reference/reports/#neighbor-name-warnings)で、新たに除外したスロットと保存の成否を確認できる。

## ドリフトの引き継ぎ {#drift-handoff}

`fingerprint-mismatch` は、一致した要素の現在のフィンガープリントが、保存済みのものと違うことを表す。`run` はこれを、解決に成功した場合と別に記録する。

ヒーリングは、フェイルクローズの基準再生から始め、失敗が残るときだけ修復を試みる。

関連リンク: [ヒーリングモデル](/ambercast/ja/explanation/healing-model/#three-stages)、[UI変更後にテストを修復する](/ambercast/ja/tutorials/repair-your-first-drift/)

## [状態](/ambercast/ja/reference/configuration/#saved-browser-state) {#saved-browser-state}
