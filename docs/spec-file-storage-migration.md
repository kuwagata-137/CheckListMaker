# 確定仕様: 1-1 保存基盤の移行（localStorage → JSON＋画像個別ファイル）

ロードマップ「1-1. 保存基盤の移行」の実装にあたり確定した詳細仕様。
方針（保存先・アトミック書き込み・互換維持・マイグレーション）はロードマップ本文の
とおり。ここではロードマップに書かれていない実装レベルの決定事項を記録する。

## 保存先とファイル構成（Electron のみ）

```
<userData>/data/
  checklists.json        … state 全体（画像は参照化済み）
  checklists.json.bak    … 直前世代（書き込みのたびに退避）
  images/<uuid>.jpg|png  … 画像1枚1ファイル
```

- 書き込みの手順、同時の保存、壊れていた時の扱いは、`docs/spec-claude-edition-mcp.md` 6.4 のとおり（v1.3.0 で改めた。
  Claude 版と同じ部品 `data-files.js` を使う）。
- `data` には、ほかに `locks/`（鍵の印）、`open-windows/`（窓で使っている画像の記録）、壊れた時だけ `*.broken-<日時>` ができる。

## 画像の参照形式

- 参照文字列は **`img:<uuid>.<ext>`**（例: `img:2f9c….jpg`）。拡張子を含めるのは
  読み出し時に MIME をファイル名だけで決めるため。ファイル名は
  `^[0-9a-fA-F-]{36}\.(jpg|png)$` で厳格に検証する（パストラバーサル防止）。
- 参照化する対象は **`item.images[]`** と **`item.imageEdits[].base` / `.strokes`**。
  - `coverPage.logo` は対象外（400px に圧縮済みで小さく、表紙プレビュー・
    印刷・rasterize で同期参照されるため dataURL 直持ちのまま）。
  - リッチ本文（`item.body`）は sanitizer が `<img>` を許可していないため画像を含まない。
- ブラウザ単体・書き出した単体 HTML は従来どおり dataURL 直持ち（無改修で互換維持）。

## IPC チャンネル（`window.storageAPI`）

| チャンネル | 内容 |
| --- | --- |
| `storage:load` | `{ ok, json:string\|null }`。JSON 文字列を返す（初回は null）。壊れていた時は `broken: { kept, count }` を付ける。読み込みの 3 秒後に、使っていない画像を消す |
| `storage:save` | 引数 JSON 文字列。アトミック書き込み。直列化して実行 |
| `image:save` | 引数 dataURL → `{ ok, ref }`。images/ に書いて参照を返す |
| `image:get` | 引数 ref → `{ ok, dataUrl }`。ファイルがない時は `{ ok: false, missing: true }` |
| `image:delete` | 引数 ref。現状は GC が主で通常フローでは未使用 |

## 画像ファイルのライフサイクル（GC）

- 状態から画像参照が消えても**ファイルは即座に消さない**（Undo で参照が復活し得るため）。
- 起動の 3 秒後に、使っていない画像を消す。消してよい画像の決まりは、`docs/spec-claude-edition-mcp.md` 6.4 のとおり
  （v1.3.0 で改めた。v1.2.0 までは、起動した時に、参照されない画像をすべて消していた。そのため、Claude 版で加えて、
  まだ保存していない画像を消すことがあった）。
- 複製リストは同じ参照を共有してよい（GC は全 JSON を見るので、最後の参照が
  消えるまでファイルは残る）。

## アダプタと保存の非同期化

- `FileAdapter` を追加。`load()` は起動時に await 済みの初期 state を返す
  （既存 Store の同期インターフェースを変えない）。
- `save()` は JSON を直列キューで `storage:save` に流し、**楽観的に true を返す**。
  失敗は console ＋ 1回だけの alert で通知（本格的な可視化は 1-3 で実装）。
  localStorage の容量チェック（`commitImage` の undo 巻き戻し）は
  LocalStorageAdapter 専用の挙動としてそのまま残す。
- アダプタ選択（起動時に自動判定）:
  Electron → FileAdapter ／ ブラウザ単体 → LocalStorageAdapter ／
  単体HTML → MemoryAdapter（従来どおり）。

## 表示と入出力の変換ポイント

- **表示（サムネイル）**: 同期 render のため、キャッシュ済みなら dataURL、未取得なら
  プレースホルダ SVG を出しつつ非同期取得 → 取得後は再描画せず
  `img[data-img-ref]` の src を直接差し替える（全再描画するとフォーカスが壊れるため）。
  取得済み dataURL はセッション中 Map にキャッシュ（従来は全画像が常時 state に
  居たので、メモリ使用は従来以下）。
- **参照 → dataURL（materialize）**: JSON エクスポート / 単体HTML書き出し /
  印刷・PDF プレビュー / Word 出力 / 画像エディタ起動時。deep clone に対して行う。
- **dataURL → 参照（absorb）**: JSON インポート / HTML 取り込み /
  初回マイグレーション / 画像追加・画像エディタ保存時。
- 共有リンクは従来どおり画像を除外するため変換不要。

## 見つからない画像の表示（v1.3.0。2026-12-23 統括役の判断）

手順書が指す画像がない時、v1.2.0 までは、画面では灰色の四角、印刷と出力では空白になり、画像がないことが分からなかった。

| 場面 | 動き |
| --- | --- |
| 画面（手順詳細・一覧・作業の画面・拡大） | 「画像が見つかりません」と書いた絵を表示する |
| 印刷・PDF・Word・Excel・HTML の出力 | 同じ絵を入れる。原寸の画像だけがない時は、表示用の画像を使う |
| JSON の出力 | 参照のまま書く。取り込んだ先でも「画像が見つかりません」と表示する |
| 画像の編集 | 開かずに「画像が見つからないため、編集できません。この画像を削除して、もう一度追加してください。」を表示する |
| 保存 | 手順書の参照は変えない |

通信などで一時的に読めない時は、待って 2 回まで読み直す。それでも読めない時は、「画像を読み込めませんでした」と書いた絵にし、
次に表示する時に、また読む。絵は PNG で作る（Word と Excel は SVG を扱えないため）。

手順書のデータのファイルを読めない時（使用中など）は、空のデータで始めたように見えないよう、画面の上に理由を表示する。

## マイグレーション（Electron 初回起動）

1. `storage:load` が null（ファイル未作成）で、localStorage に `checklistmaker.v1` が
   あり、完了マーカー `checklistmaker.v1.migratedToFile` が無ければ実行。
2. dataURL を画像ファイルへ展開して参照化 → `storage:save` → 成功したら
   マーカー（ISO 日時）を localStorage に書く。**元データは消さない**（切り戻し用）。
3. 保存に失敗したら LocalStorageAdapter で従来どおり継続（次回起動時に再試行）。
   途中まで書いた画像ファイルは次回の起動時 GC が回収する。

## 閉じる前と再読み込みの前の保存（v1.0.14・計画外）

- 決定（質問 Q5 の回答 2026-11-17。選択肢「保存漏れ修正（推奨）」。図は `screenshots/v1.0.14-q5-existing-bugs.png`）:
  手順の本文・手順名・メモを編集したまま窓を閉じても、最後の編集が残るようにする。
- それまでの動き（v1.0.13 以前から）: 欄の保存は、欄を離れた時（本文は focusout、手順名・メモは change）に
  行う作りで、フォーカスを置いたまま窓を閉じる・再読み込みすると、最後の編集が保存されずに消えていた。
- 作り:
  - main プロセス（`save-before-close.js`）: メイン窓の `close` を一度止め、ページ側の
    `window.clmFlushBeforeUnload()` を `executeJavaScript` で呼び、終わってから閉じ直す。ページ側が
    3 秒応答しない時と、例外の時も閉じる。確定の途中にもう一度閉じる操作が来ても、確定は 1 回だけ。
  - メニューの「再読み込み」（Ctrl+R）と「強制的に再読み込み」（Ctrl+Shift+R）も、`reloadAfterSave` で
    確定してから読み直す（ロールの reload・forceReload から差し替えた）。
  - ページ側（`index.html`）: `clmFlushBeforeUnload()` は、フォーカスがある欄からフォーカスを外して
    （change・focusout を発火させて）確定し、`store.flushPending()`（FileAdapter の書き込みの完了）を待つ。
  - ブラウザ版・単体 HTML: `beforeunload` と `pagehide` でフォーカスを外し、画面が隠れた時（`visibilitychange`）にも、打っている欄を保存する
    （localStorage へは同期で保存するので、待たない。`pagehide`・`visibilitychange` は v1.3.0）。
- 対象外: 画像編集画面で編集中の図形（画像編集画面は［保存］で保存する作りで、変えていない）。
- 確認: `test/savebeforeclose.test.js`（jsdom と、BrowserWindow の代わりの窓）。実物の Electron 31 で、
  本物の preload.js・storage.js を使い、本文と手順名を編集したまま閉じた時と、再読み込みした時に、
  `checklists.json` に残ることを確認した（2026-11-17）。

## 変更ファイル

- `save-before-close.js`（新規・メインプロセス。v1.0.14）: 閉じる前と再読み込みの前の保存。
  `package.json` の build.files に追加した。
- `storage.js`（新規・メインプロセス）: 上記 IPC の実装。前提2（メインプロセスの
  ファイル分割許容）に基づく分割第1号。
- `main.js`: storage.js の登録のみ。
- `preload.js`: `window.storageAPI` の公開。
- `index.html`: FileAdapter / 画像参照レイヤ / materialize・absorb / 起動処理の
  非同期化（IIFE を async 化）/ 各入出力点の変換。
- `package.json`: build.files に storage.js を追加。
