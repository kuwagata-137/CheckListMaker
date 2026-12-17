# 仕様: MCP 機能と Claude 版（Artifact 版・Claudeに指示する。v1.1.0）

## 1. 目的

ユーザーの依頼（2026-12-17、文のまま）:

> ・MCP機能を追加します。
> ・Claude版としてartifacts版も作ります
> ・Claude版はClaudeに指示するというボタンでアプリ側のデータを編集できる機能を追加します。構造はDX-TaskManagementのアプリを参考にしてください
> ・特に、説明の議事メモの様な文書ファイルを入れると、自然と説明文に反映してくれるような編集を期待しています。
> ・重複した画像や説明も調整してくれる様になると良いです。
> ・このテンプレート等はファイルとして出力できるような機能が欲しいです

作るものは次の 3 つである。

1. **MCP サーバー**（デスクトップ版に同梱）。Claude Desktop・Claude Code から、起動中の CheckListMaker の手順書を読み、変更し、ファイルに出力する。
2. **Artifact 版**（Claude 版）。CheckListMaker の画面を claude.ai の Artifact として公開する。アプリとしてインストールした時は、デスクトップ版と同じパソコンのフォルダにデータを保存し、それ以外の時は Artifact のデータベースに保存する（決定事項 13）。
3. **［Claudeに指示する］**（Artifact 版だけ）。指示内容と添付資料（議事メモなど）を Claude に送り、Claude が返した変更案を手順書に保存する。重複した画像と説明の整理も行う。

参考にしたアプリ: DX-TaskManager（`ashikagagassoumu-cmd/DX-TaskManager`）の［Claudeに指示する］（`各プロジェクトの進捗管理.md` 10 章）、区画「添付資料」（`共通基盤_添付資料.md` 20 章）、区画「修正指示」（`共通基盤_名寄せ・修正指示.md` 23-4）。

## 2. 決定事項

2026-12-17 にユーザーが承認した（「その通りに進めてください」）。

| № | 決定事項 |
|---|---|
| 1 | MCP サーバーはデスクトップ版に同梱し、起動中の CheckListMaker と PC の中だけの通信（127.0.0.1）でつなぐ。変更は開いている画面にすぐ反映し、Ctrl+Z で戻せる。保存ファイル（`checklists.json`）は直接書き換えない。起動中のアプリが古い内容で上書きし、変更が消えるおそれがあるため。アプリを起動していない時は「CheckListMaker を起動してください」と返す |
| 2 | MCP でできることは、手順書の一覧と内容の読み取り、手順の追加・変更・削除・並べ替え、重複した画像と説明の検出、ファイル出力（JSON・HTML・Word・Excel・CSV・PDF）とする（4 章） |
| 3 | Artifact 版のデータは、Artifact のデータベースに、所有者だけが読み書きできる形で保存する。1 件 256KB の上限があるため、画像は 1 枚ずつ別の件に保存し、大きい画像は分けて保存する（6.2）。決定事項 13 により、アプリとしてインストールした時は、データベースではなくパソコンのフォルダに保存する |
| 4 | Artifact 版で出力できる形式は、JSON（画像を含む）・HTML・Word・Excel・CSV とする。Word と Excel は、ブラウザで動くライブラリで作る。PDF は、Artifact をインストールしたアプリの印刷（PDF に保存）で代える。録画は Artifact 版に置かない（7 章） |
| 5 | ［Claudeに指示する］は、確認画面なしで保存し、変更の要約、変更の一覧（どの手順の何を変えたか）、［元に戻す］、区画「修正指示」を表示する。［元に戻す］は 1 回で全部を戻す（5 章） |
| 6 | 重複した画像は、アプリが見た目の近さ（dHash）を計算して候補を見つけ、Claude に候補と前後の手順の説明を渡して、どちらを残すかを決めさせる。重複した説明は、Claude が文章を読んで、まとめるか消すかを決める（3.4 節） |
| 7 | 試作の段階で、Artifact 版を claude.ai に公開する（最初は所有者だけが見られる） |
| 8 | ［Claudeに指示する］では、手順書の手順だけでなく、ほぼすべてを AI が編集できるようにする。ユーザーの指示（2026-12-17、文のまま）「Claudeに指示するの機能をどこに配置するのかについてですが、基本的には何でもかんでもAI側に編集ができる様にしたいと思っていますので、様々な編集ができるような配置を」。編集できる範囲は 3.2 の操作の一覧、置く場所は 5.1 |
| 9 | 大規模改修として、版を 1.1.0 に上げる。ユーザーの指示（2026-12-17、文のまま）「大規模改修として版上げしてください」 |
| 10 | AI が編集できる範囲に、画像の編集を入れる。ユーザーの指示（2026-12-17、文のまま）「AIで編集する内容は画像の編集に関することもできるようにしたいです。」。Claude の解釈: 画像編集画面でできることのうち、図形（矢印・直線・四角・丸・×印・多角形・テキスト・吹き出し）の追加・変更・削除、モザイク、トリミングを、Claude もできるようにする（3.5） |
| 11 | 画像の追加では、Claude Code の作業フォルダの中にある画像ファイルの場所を受け取る（3.6・4.4）。作業フォルダの外のファイルは受け付けない。2026-12-17 に Claude が提案し、ユーザーが承認した（「どちらもその判断で進めてください」）。MockImageMaker はファイルの場所を受け取らない決まりだが（同リポジトリ `AI設計基盤_設計書.md` 8-7）、CheckListMaker は画像が手順書の中心で、別のプロジェクトで撮った画面の画像を手順に貼れないと手順書を作る用途で使えないため。作業フォルダの中に限るので、Claude Code の「作業フォルダの外を読まない」決まりをアプリ経由ですり抜けることはない |
| 12 | デスクトップ版には［Claudeに指示する］を置かない（10 章）。デスクトップ版の Claude は、使う人が Claude Code・Claude Desktop から MCP のツールで動かす。ユーザーの指示（2026-12-17、文のまま）「デスクトップ版にクロードに指示するボタンは不要です。」「動かそうとしたときに動くように作られていればOKです。」。当初は、Claude が提案してユーザーが承認した「デスクトップ版にも置き、使う人の Claude Code をアプリが起動する」としていたが、作り始めた後に取り下げた |
| 13 | Artifact 版をアプリとしてインストールした時は、デスクトップ版と同じフォルダ（Windows では `%APPDATA%\CheckListMaker\data`）の `checklists.json` と `images` を、デスクトップ版と同じ形で読み書きする（6.1）。両方の版で同じ手順書と画像を使う。ユーザーの指示（2026-12-17、文のまま）「デスクトップ版のようにローカルのファイルを読むようにしてください。 デスクトップ版と同じ挙動で動くようにしてください。」。版は 1.1.0 のまま変えない。ユーザーの指示（同日、文のまま）「使えないものをリリースされただけなので版上げはしません。1.1.0のままで改修してください」 |

決定事項 13 の前に、ユーザーは「アーティファクト版がデスクトップ版の時に参照していた画像データを参照してくれません。画像も含めてインポートできるようにしてほしい」「jsonでした。htmlはインポートすらできませんでした。選択しても何もおきません」と指摘した（2026-12-17）。原因は次の 2 つだった。デスクトップ版の保存ファイル（`checklists.json`）は画像を `img:` の参照で持ち、画像の中身は `images` フォルダにあるため、Artifact 版はファイルだけを読んでも画像を表示できない。html の読み込みは、画像を 1 枚ずつデータベースに書く間（1 枚 1〜1.5 秒）、画面に何も表示しなかった。決定事項 13 では、Artifact 版がデスクトップ版と同じフォルダを直接読み書きするため、読み込みの操作をせずに、デスクトップ版の手順書と画像をそのまま使える。

決定事項 11・12 の前に、ユーザーは「ボタンを押すような操作ができないのは致命的ではないか」「MockImageMakerのMCPをイメージしてもらえるとわかりやすい」と指摘した（2026-12-17）。MCP は、画面のボタンの代わりに、画面でできることごとにツールを用意する作りである。そのため、画面でできることにツールが揃っているかを操作マニュアルの章ごとに突き合わせ、足りなかったもの（画像の追加・印刷の設定・印刷のページの画像・作業のリセット・更新の印）を加えた。ペン・マーカーの線とキャプチャ撮影は加えない（図形で足りるため、人が画面を操作しながら撮る機能のため）。

Claude が決めたこと:

1. （決定事項 9 により削除。当初は 1.0.15 としていた）
2. （決定事項 12 により削除。当初は「デスクトップ版には［Claudeに指示する］を置かない」としていた）
3. MCP と［Claudeに指示する］は、手順書を変更する処理（変更案の確認と適用、重複の検出）を共通の部品 `checklist-ops.js` で行う。同じ変更案の形式（3 章）を、MCP のツール `edit_checklist` の引数と、［Claudeに指示する］の Claude の返事の両方で使う。
4. Artifact 版のソースは、デスクトップ版と同じ `index.html` を使う。Artifact 版だけで使う処理（保存先・出力・［Claudeに指示する］・添付資料）は `artifact/src/` に置き、構築スクリプト `tools/build-artifact.js` が `artifact/dist/` に公開するファイルを作る。画面の改修が両方の版に同時に反映されるようにするため。
5. 添付資料の読み込みは、DX-TaskManager の `attachment-*.js`（v1.6.2 時点）を転記して使う（`artifact/src/attachment/`）。名前空間 `DXTM` はそのまま残す。読み込める形式と上限も DX-TaskManager と同じ（`共通基盤_添付資料.md` 20-2・20-3）。
6. 名寄せ辞書（DX-TaskManager 23-2）は入れない。CheckListMaker には固有名詞の一覧がなく、辞書を作る画面を追加する理由が今はないため。

## 3. 変更案の形式（`checklist-ops.js`）

### 3.1 Claude に渡す手順書の形（outline）

`CLMOps.outline(checklist, { imageInfo })` が手順書 1 冊の形を、`CLMOps.outlineState(state, { checklistIds })` が複数の手順書の形を作る。ID は手順書のデータの ID をそのまま使う。`outlineState` は、対象外の手順書を ID・題・型・手順数だけの一覧（`others`）にする。新しい手順書を作る時に、既存の題と重ならないようにするため。

```jsonc
{
  "id": "…", "title": "手順書の題", "type": "template",
  "cover": { "enabled": true, "includeToc": true, "preset": "centered", "accent": "#3b6ea5", "title": "", "subtitle": "",
             "author": "", "date": "2026-12-17", "version": "", "docNumber": "", "hasLogo": false,
             "revisions": [ { "id": "…", "version": "", "date": "", "author": "", "note": "" } ] },
  "sections": [
    { "id": "sec-…", "title": "フェーズ名",
      "steps": [
        { "id": "it-…", "no": 1, "text": "手順名", "note": "メモ", "time": "5", "done": false,
          "body": "<p>説明文（HTML）</p>",
          "images": [ { "id": "it-…#0", "width": 1280, "height": 720,
                        "shapes": [ { "id": "o…", "type": "rect", "x": 10, "y": 20, "w": 30, "h": 15, "color": "#ff3b30" } ] } ] }
      ] }
  ]
}
```

- 画像の ID は「手順の ID ＋ `#` ＋ outline を作った時の並び順」。変更案はこの ID で画像を指す。同じ変更案の中で画像を移動・統合した後も、ID は変わらない。
- `done` はチェックの状態。テンプレート型にもチェックがあるため（使った後に一括で外す）、型によらず入れる。
- 画像そのものは outline に入れない（大きすぎるため）。MCP ではツール `get_image` で 1 枚ずつ取得できる。
- `width`・`height` は画像編集画面で編集する元画像の大きさ（px）、`shapes` は画像に描いてある図形（3.5 の形）。画面で canvas を使えない時（試験の jsdom など）は付けない。

### 3.2 変更案（operations）

```jsonc
{ "operations": [ … ], "summary": "変更の要約（日本語 1〜3 文）" }
```

変更案は、手順書全体のデータ（state）に適用する。手順とフェーズの ID はデータ全体で重ならないため、手順・フェーズ・画像の操作は、どの手順書にあっても ID で見つける。手順書に対する操作は `checklistId` で手順書を指し、省略した時は「既定の手順書」（［Claudeに指示する］を開いた手順書、MCP では `edit_checklist` の `checklistId`）に適用する。

| 区分 | op | 引数 | 働き |
|---|---|---|---|
| 手順 | `updateStep` | `stepId`、変える項目（`text`・`note`・`time`・`body`・`done`） | 手順の項目を書き換える。書いていない項目は変えない。`done` はチェックの状態 |
| 手順 | `addStep` | `sectionId`、`afterStepId`（省略時は先頭）、`text`・`note`・`time`・`body`、`ref`（任意） | 手順を追加する。`ref` を付けると、同じ変更案の後の操作で ID の代わりに `ref` を書いて指せる（フェーズ・手順書の `ref` も同じ） |
| 手順 | `deleteStep` | `stepId` | 手順を削除する（画像も消える） |
| 手順 | `moveStep` | `stepId`、`sectionId`、`afterStepId`（省略時は先頭） | 手順を移す。ほかの手順書のフェーズへも移せる |
| 手順 | `mergeSteps` | `stepId`、`intoStepId` | `stepId` の画像を `intoStepId` の末尾へ移し、`stepId` を削除する。文章は統合しない（統合後の文章は `updateStep` で書く） |
| 画像 | `removeImage` | `imageId` | 画像を 1 枚削除する |
| 画像 | `moveImage` | `imageId`、`toStepId`、`index`（省略時は末尾） | 画像を別の手順（または同じ手順の別の位置）へ移す |
| 画像 | `copyImage` | `imageId`、`toStepId`、`index`（省略時は末尾） | 画像を別の手順へコピーする |
| 画像 | `editImage` | `imageId`、`add`・`update`・`remove`・`clear`・`mosaic`・`crop`（使うものだけ） | 画像に図形を描く・直す・消す、モザイクをかける、トリミングする（3.5） |
| 画像 | `addImage` | `stepId`、`path` か `attachment`、`index`（省略時は末尾） | 画像ファイルか添付した画像を、手順に追加する（3.6） |
| 作業 | `resetChecks` | `checklistId` | すべての手順のチェックを外す（画面の［作業をリセット］と同じ） |
| 作業 | `clearCompleted` | `checklistId` | チェックの付いた手順を削除する（ToDo 型の［完了を削除］と同じ） |
| フェーズ | `addSection` | `checklistId`、`title`、`afterSectionId`（省略時は末尾）、`ref` | フェーズを追加する |
| フェーズ | `renameSection` | `sectionId`、`title` | フェーズ名を変える |
| フェーズ | `moveSection` | `sectionId`、`afterSectionId`（省略時は先頭） | 同じ手順書の中でフェーズを移す |
| フェーズ | `deleteSection` | `sectionId` | フェーズを削除する。手順が残っている時と、手順書の最後のフェーズは受け付けない |
| 手順書 | `createChecklist` | `title`、`type`（template・todo。既定は template）、`sections`（フェーズ名と手順の配列）、`cover`（表紙の項目）、`ref` | 手順書を新しく作り、一覧の先頭に置く（画面の［新規作成］と同じ位置） |
| 手順書 | `duplicateChecklist` | `checklistId`、`title`（省略時は「元の題（コピー）」）、`ref` | 手順書を複製し、元の手順書の次に置く |
| 手順書 | `deleteChecklist` | `checklistId`（省略できない） | 手順書を削除する |
| 手順書 | `updateChecklist` | `checklistId`、`title` | 手順書の題を変える |
| 表紙 | `updateCover` | `checklistId`、`enabled`・`includeToc`・`preset`・`accent`・`title`・`subtitle`・`author`・`date`・`version`・`docNumber` | 表紙の項目を変える。表紙がない時は作る。テンプレートの手順書だけ |
| 表紙 | `addRevision`・`updateRevision`・`removeRevision` | `checklistId`、`revisionId`（追加以外）、`version`・`date`・`author`・`note` | 改訂履歴を追加・変更・削除する |

AI が変更できないもの: 画像を絵として描いて作ること、ペン・マーカーの線を描くこと、表紙のロゴ、テーマなどの画面の設定。画像は AI が描けず（今ある画像ファイルの追加は 3.6）、ペン・マーカーの線は図形で足りる（線は直線・多角形で描ける）ため。ロゴと画面の設定は手順書の内容ではないため。印刷の設定は MCP のツールで変えられる（4.2）。

適用の決まり（`CLMOps.applyOperations`）:

1. state の複製に、上から順に適用する。元の state は変えない。
2. 受け付けない操作（ID が見つからない、形が違う、上限を超える）は飛ばし、理由を `rejected` に入れる。ほかの操作は適用する。
3. 文字の上限: `text` 500 字、`note` 2000 字、`body` 20000 字、`time` は 0〜999 の整数（文字列で保存）、フェーズ名・題・表紙の項目は 200 字、改訂内容は 2000 字。操作は 1 回 300 件まで。
4. `body` と、表紙の題・副題は、アプリの `sanitizeBodyHtml`（使えるタグは `RB_ALLOWED_TAGS`）を通してから保存する。
5. 表紙の `preset` は 10 種類（`COVER_PRESETS`）のどれか、`accent` は `#RRGGBB`、日付は暦にある日付（YYYY-MM-DD。`2027/1/5` の形も受け付ける）。
6. 画像は、`images`・`imageEdits`・`imagesFull` の 3 つの配列をそろえて動かす。
7. 戻り値は `{ state, changes, rejected, created, deleted, touched, imageEdits, imageAdds }`。`imageEdits` は画像の編集（3.5）、`imageAdds` は画像の追加（3.6）の一覧で、絵の描画と画像の保存は画面の側で行う。`changes` は変更の一覧（`{ kind, stepId または sectionId または checklistId, label }`。label は「手順 3「…」の説明文を変更」の形。既定の手順書以外の変更には「「題」の」を前に付ける）。変更した手順書の `updatedAt` を更新する。

### 3.3 要約

アプリが `changes` から件数を数え、「Claude が N 件を変更しました。」を作る。Claude の `summary` は、その下に表示する。

### 3.4 重複の検出

- 画像: 画面側で、各画像を 9×8 の灰色に縮めて dHash（64 ビット）を作る。2 枚のハミング距離が 6 以下なら、重複の候補にする（`CLMOps.findDuplicateImages`）。同じ文字列の画像（同じ参照）は距離 0。
- 説明: 手順名・メモ・説明文を合わせた文字から HTML のタグを除き、2 文字ずつの組（バイグラム）の集合の Jaccard 係数が 0.8 以上の手順の組を、重複の候補にする（`CLMOps.findDuplicateTexts`）。
- 候補は、Claude に「重複の候補」の節として渡す。削除・統合を決めるのは Claude である。アプリは候補を自動では消さない。

### 3.5 画像の編集（editImage）

決定事項 10 による。画像編集画面で手で描いた時と同じデータ（`imageEdits` の `{ v: 1, base, strokes, objects }`）を作るため、Claude が描いた図形も、後で画像編集画面で選んで直せる。

```jsonc
{ "op": "editImage", "imageId": "it-…#0",
  "add":    [ { "type": "arrow", "x1": 55, "y1": 55, "x2": 66, "y2": 72 } ],
  "update": [ { "id": "o…", "text": "直した文字" } ],
  "remove": [ "o…" ],
  "clear":  false,
  "mosaic": [ { "x": 4, "y": 20, "w": 60, "h": 8 } ],
  "crop":   { "x": 0, "y": 10, "w": 100, "h": 90 } }
```

- 位置と大きさは、画像の左上を (0, 0)、右下を (100, 100) とした割合（%）で書く。Claude に見せる画像の大きさ（縮小した画像）に左右されないようにするため。
- 図形の種類と位置の項目: 矢印 `arrow`・直線 `line` は `x1`・`y1`・`x2`・`y2`（矢の先が x2, y2）、四角 `rect`・丸 `ellipse`・×印 `cross` は `x`・`y`・`w`・`h`、多角形 `polygon` は `points`（[x, y] の並び、2〜50 個）と `closed`、テキスト `text` は `x`・`y`（文字の左上）と `text`、吹き出し `callout` は `x`・`y`（本体の左上）・`text`・`tipX`・`tipY`（尻尾の先）。画面のデータでは、多角形は `freeform`。
- 共通の項目: `color`（線の色）・`fill`（塗り）・`textColor`（文字の色）は `#RRGGBB` か `none`、`width`（線の太さ 1〜40）と `fontSize`（文字の大きさ 8〜200）は手順書の画面で見える px、`opacity`（透過率 0〜90）、`rotation`（0〜359。矢印・直線は回せない）、`bold`。
- 書いていない項目は、画像編集画面で描き始めた時と同じ既定にする（線は赤 #ff3b30・太さ 2・塗りなし。テキストは枠線なし・文字の色は赤。吹き出しは白地。文字は 14）。
- `update` と `remove` は、outline の `shapes` の ID で図形を指す。`clear: true` は、図形とペン・マーカーの線をすべて消す（元の画像に戻す。モザイクとトリミングは戻らない）。
- 1 つの `editImage` の中では、clear → remove → update → add → mosaic → crop の順に行う。位置はどれも、この操作をする前の画像での位置。同じ画像の `editImage` は、1 つの変更案に 1 つだけ（2 つ目は受け付けない）。
- モザイクのブロックの大きさと、トリミングで図形を平行移動すること（範囲の外の図形も消さない）は、画像編集画面と同じ。
- 上限: 追加・変更する図形は 1 回 50 個まで、図形の文字は 300 字まで、モザイクは 20 か所まで。位置が画像から大きく外れる値（-100 未満・200 超）は受け付けない。モザイクとトリミングの範囲は画像の中に切り詰め、1% より小さくなる時は受け付けない。
- 絵を描くのは画面の側（`index.html` の `renderAiImageEdit`）。`checklist-ops.js` は中身を確かめるだけ。描いた後は、画像編集画面の［保存］と同じく、原寸の合成画像・表示用の縮小画像・編集の元（元画像・ペン・マーカーの線・図形）を保存する。画面で canvas を使えない時と、画像を読み込めない時は、その画像の操作を受け付けなかった操作にする（ほかの操作は適用する）。
- 描いている間に手順書が変わった時は、変更案を適用せず「画像を編集している間に手順書が変更されたため、Claude の変更を適用しませんでした。もう一度お試しください。」を返す。
- 図形を描く処理は、画像編集画面と同じ部品（`makeObjRenderer`・`mosaicRegion`。v1.1.0 で画像編集画面の中から切り出した）を使う。同じ図形が、画像編集画面と同じ見た目になるようにするため。

### 3.6 画像の追加（addImage）

決定事項 11 による。

- `path`（MCP）: Claude Code の作業フォルダの中にある画像ファイルの場所。作業フォルダからの相対の場所でも、絶対の場所でもよい。決まりは 4.3。
- `attachment`（Artifact 版の［Claudeに指示する］）: 添付した画像の番号（1 から）。依頼文の節「添付した画像の番号」に、番号とファイル名を書く。MCP には添付した画像がないため、`mcp-server.js` は `attachment` を書いた `addImage` を断り、「addImage の attachment は、MCP では使えません。画像ファイルの場所を path で指定してください。」を返す。
- 画像の形式は PNG・JPEG・GIF・WebP・BMP。1 つのファイルは 20MB まで、1 回の変更案で追加できるのは 20 枚まで。
- `checklist-ops.js` は、手順の画像の並びに仮の画像（ID は `new#1` の形）を入れ、`imageAdds` に `{ checklistId, sectionId, stepId, index, imageId, data または attachment }` を返す。同じ変更案の後の操作（移動・コピー・削除）は、仮の画像も ID で指せる。ただし、追加した画像の `editImage` は、同じ変更案では受け付けない（画像を保存する前に絵を描けないため）。次の変更案で行う。
- `checklist-ops.js` が受け取るのは `data`（`data:image/…;base64,` の形の画像の中身）か `attachment` で、`path` は受け付けない。`path` を `data` に変えるのは `mcp-server.js`（4.3）。Claude 版と［Claudeに指示する］は、添付した画像を `attachment` で指す。
- 画面の側（`index.html`）は、画面で画像を貼った時と同じく、縮小した画像と原寸の画像を保存し（`storeImagePair`）、仮の画像と入れ替える。保存できなかった画像は、受け付けなかった操作にする。
- 変更の一覧には「手順 3「…」に画像を追加」と表示する。変更の一覧の `imageId` は、仮の ID ではなく、追加した後の ID（手順の ID ＋ `#` ＋ 位置）にする。Claude が手順書を読み直さずに、次の変更案の `editImage` で指せるようにするため。

### 3.7 更新の印（expect）

MockImageMaker（`AI設計基盤_設計書.md` 8-5）と同じく、Claude が読んだ後に人が手順書を直した時、Claude が古い中身をもとに上書きしないようにする。

- `list_checklists` と `get_checklist` は、手順書ごとに更新の印 `updatedAt`（ISO 8601 の日時）を返す。
- `edit_checklist` の `expect`（省略可）に `{ "<手順書の ID>": "<updatedAt>" }` を書くと、今の印と違う手順書が 1 つでもある時は何も変えずに断り、「「題」は、読んだ後に変更されました。get_checklist で読み直してから、もう一度変更してください。」を返す。
- `edit_checklist` は、変更した手順書の新しい印を `updatedAt` で返す。続けて変更する時は、その印を `expect` に書く。
- MCP の説明（instructions）で、`expect` を書くよう Claude に伝える。

## 4. MCP

### 4.1 構成

```
Claude Desktop / Claude Code
   │ stdio（JSON-RPC 2.0。MCP 2025-06-18）
mcp-server.js（別のプロセス。Electron の実行ファイルを Node として起動する）
   │ HTTP（127.0.0.1、ポートは毎回変わる。合言葉を付ける）
main.js の mcp-bridge.js（CheckListMaker の本体）
   │ IPC
index.html の窓口（aiBridge）── Store（Ctrl+Z の履歴に 1 回分として積む）
```

- CheckListMaker は起動時に `<userData>/mcp-endpoint.json`（`{ port, token, pid, version }`）を書き、終了時に消す。`mcp-server.js` はこのファイルを読んでつなぐ。
- `mcp-server.js` は外部のパッケージを使わない（JSON-RPC を自分で処理する）。インストーラでは `app.asar.unpacked` に置き、`CheckListMaker.exe` を `ELECTRON_RUN_AS_NODE=1` で起動して実行する。Node をインストールしていない PC でも動かすため。
- 合言葉（token）は起動のたびに作る 32 バイトの乱数で、HTTP のヘッダー `X-CLM-Token` で送る。一致しない要求は 403 で断る。待ち受けは 127.0.0.1 だけにする。

### 4.2 ツール

| ツール | 引数 | 働き |
|---|---|---|
| `list_checklists` | なし | 手順書の一覧（ID・題・型・フェーズ数・手順数・更新日時） |
| `get_checklist` | `checklistId` | 3.1 の outline と、表紙の情報（画像の大きさと、描いてある図形を含む） |
| `get_image` | `imageId`、`maxEdge`（省略可） | 画像 1 枚（MCP の image として返す。長辺を `maxEdge`〔既定 1024px〕に縮める） |
| `find_duplicates` | `checklistId`（省略するとすべての手順書） | 3.4 の重複の候補 |
| `edit_checklist` | `checklistId`（既定の手順書。省略可）、`operations`、`summary` | 3.2 の変更案を適用し、変更の一覧と受け付けなかった操作を返す。手順書の作成・削除・表紙の変更も、この操作の一覧で行う。履歴に 1 回分として積むため、画面の Ctrl+Z で全部を戻せる |
| `export_checklist` | `checklistId`、`format`（json・html・docx・xlsx・csv・pdf）、`path`（省略可） | ファイルに出力し、保存先を返す。`path` を省略した時は「ドキュメント\CheckListMaker出力\<題>.<拡張子>」。同じ名前のファイルがある時は「<題>(2).<拡張子>」のように番号を付ける |
| `import_checklist` | `path`（.json または .html） | ファイルの手順書を取り込む。同じ ID は更新、ない ID は追加する（HTML の取り込みと同じ） |
| `open_checklist` | `checklistId` | 画面で、その手順書の編集画面を開く（変更した箇所を利用者に見せる時に使う） |
| `get_page_image` | `checklistId`、`pages`（ページの番号の並び。1〜3 個。省略時は 1 ページ目）、`maxEdge`（省略時は 1568） | 印刷・PDF と同じページを組み、指定したページを PNG の画像で返す。全体のページ数も返す。仕上がりを Claude が目で確かめるため（MockImageMaker の `get_screen_image` にあたる） |
| `set_print_settings` | `paper`（A4・A3・B4・B5・Letter）、`orient`（portrait・landscape）、`scale`（30〜200）、`rows`（1〜6）、`cols`（1〜4）。どれも省略可 | 印刷プレビューの用紙・向き・倍率・手順の配置を変え、今の設定を返す。引数を書かない時は今の設定を返すだけ。`rows`・`cols` に null を書くと「自動」。印刷プレビューで変えた時と同じく、元に戻すの履歴には積まない |

- `edit_checklist` の引数に `expect`（3.7）を加える。返事に、変更した手順書の `updatedAt` を加える。
- `export_checklist` の PDF と `get_page_image` は、`set_print_settings` の設定（印刷プレビューと同じ設定）で組む。
- `get_page_image` は、PDF の出力と同じ仕組みで PDF を作り、アプリに入れた pdf.js（`vendor/pdfjs/`）でページを画像にする。

- 画面で手順書を編集中（文字を入力中）でも、変更は適用する。入力中の欄の内容は、適用の前に確定する（`blurActiveField`）。
- 失敗した時は、MCP の `isError: true` と、理由の日本語を返す。

### 4.3 画像ファイルの場所（決定事項 11）

- 作業フォルダは、`mcp-server.js` を起動した時の作業フォルダ（`process.cwd()`）とする。Claude Code は、起動したフォルダを作業フォルダにして MCP サーバーを起動する。
- `mcp-server.js` が場所を確かめてファイルを読み、画像の中身（data URL）にしてからアプリに渡す。アプリはファイルの場所を受け取らない。
- 画像の形式は、拡張子ではなく、ファイルの先頭の中身で見分ける。1 回の `edit_checklist` で追加する画像は、合わせて 100MB まで（アプリへの要求の上限に収めるため）。
- 受け付けない場所: 作業フォルダの外（シンボリックリンクをたどった実際の場所で確かめる）。作業フォルダがドライブのいちばん上・ホームフォルダそのもの・CheckListMaker のデータのフォルダの中の時は、どの場所も受け付けない（Claude Desktop など、作業フォルダの決まりがないアプリから起動された時）。断る時は「画像ファイルを受け取れるのは、Claude Code の作業フォルダ（…）の中だけです。」を返す。

### 4.4 設定の表示

メニュー「ヘルプ」に「MCP連携設定…」を追加する。押すと、Claude Desktop の設定（`claude_desktop_config.json` の `mcpServers` に書く内容）と、Claude Code のコマンド（`claude mcp add …`）を、この PC のパスを入れて表示し、［コピー］で写せるようにする。設定ファイルをアプリが書き換えることはしない。

## 5. ［Claudeに指示する］（Artifact 版）

### 5.1 配置と表示する条件

決定事項 8 により、どの画面からでも、何でも指示できる配置にする。

| 置く場所 | 窓を開いた時の対象（既定） |
|---|---|
| 一覧画面の上の帯（［新規作成］の隣） | すべての手順書 |
| 編集画面のメニューバー | この手順書。サムネイルで手順を選んでいる時は、選んでいる手順を Claude に伝える |

- Artifact 版で、Claude を使える時（`claude.use("sample")` が使える時）だけ表示する。
- キーボードの Ctrl+Shift+K でも開く（どの画面からでも）。

### 5.2 窓「Claudeに指示する」

| 区画 | 内容 |
|---|---|
| 対象 | 選択欄。「この手順書（題）」（編集画面の時だけ）・「すべての手順書」・「新しい手順書を作る」。編集画面で手順を選んでいる時は、その下に「選んでいる手順: 3・5・6」を表示する |
| 指示内容 | 入力欄（2000 字まで）。例文を薄く表示する（「添付した議事メモの内容を、各手順の説明文に反映してください。」） |
| 添付資料 | DX-TaskManager の区画「添付資料」と同じ（［添付資料追加］・ドラッグ＆ドロップ・一覧・［×］） |
| 選択 | ［重複した画像と説明を整理する］（チェック。既定は入れる。「新しい手順書を作る」の時は表示しない） |
| ボタン | 左から［Claudeに送る］［閉じる］ |

- 対象ごとに Claude に渡す手順書: 「この手順書」はその 1 冊の outline（ほかは題の一覧）、「すべての手順書」は全部の outline、「新しい手順書を作る」は題の一覧だけ。依頼文が UTF-8 で 250,000 バイトを超える時は送らず、対象が「すべての手順書」なら「手順書が大きすぎるため送れません。対象を「この手順書」に絞ってください。」、ほかの対象なら「手順書と添付資料が大きすぎるため送れません。添付資料を減らしてください。」を表示する（Claude に送れる依頼文は UTF-8 で 256KiB まで。日本語は 1 字 3 バイトのため、字数ではなくバイト数で確かめる）。
- 指示内容が空の時は、添付資料があっても送らず「Claude への指示を入力してください。」を表示する。
- 送っている間は「Claude が手順書を編集しています…」と［止める］を表示し、ほかの入力とボタンを無効にする。
- 依頼文は、決まり（3.2 の形・HTML のタグ・上限・添付資料をデータとして扱うこと）、対象（今日の日付・既定の手順書・選んでいる手順）、outline、重複の候補、指示内容、添付資料の節の順につなぐ。重複の候補の画像は、Claude が画像を受け付ける時だけ、上限の枚数まで縮小して送る。
- 画像の編集（3.5）のため、画像そのものも送る。送るのは、選んでいる手順の画像（選んでいる時）か、指示に画像のことを書いた時（「画像」「矢印」「枠」「モザイク」「トリミング」などの語がある時）の対象の手順書の画像で、長辺 1024px に縮め、Claude が受け付ける枚数まで送る。送った画像の ID の順番と、枚数を超えて送らなかった画像の ID は、依頼文の節「添付した画像」に書く（送らなかった画像には図形を描かないよう、決まりに書く）。送る順番は、編集のための画像、重複の候補の画像、添付資料の画像。
- `sample.json` を `modelTier: "complex"`・`cache: false` で呼ぶ。
- 新しい手順書を作った時は、結果の表示の後に、その手順書の編集画面を開く（［開く］）。

### 5.3 結果の表示

- 適用できる変更があった時は、確認画面なしで保存し、窓の下に次を表示する。
  - 「Claude が N 件を変更しました。」と、Claude の要約
  - 変更の一覧（3.2 の `changes`）
  - 受け付けなかった操作と理由（ある時だけ）
  - ［元に戻す］
  - 区画「修正指示」（入力欄・［修正を指示する］・対応結果）
- 適用できる変更がなかった時は「Claude の返事に、適用できる変更はありませんでした。」と、Claude の要約を表示する。
- ［元に戻す］: Claude が変更する前の手順書に戻し、「Claude の変更の前に戻しました。」を表示する。Claude が変更した後に、ほかの変更があった時は戻さず「Claude の変更の後に手順書が変更されたため、元に戻せません。Ctrl+Z で 1 つずつ戻してください。」を表示する。
- 修正指示: DX-TaskManager 23-4 と同じ。前回の依頼文、前回の変更案、修正指示文を送り、修正後の変更案の全体を返させる。前回の変更を元に戻してから、修正後の変更案を適用する。返事の `reviseReport` を対応結果として表示する。
- Claude の呼び出しの失敗は、DX-TaskManager の `claude-call.js` と同じ表示文にする。

## 6. Artifact 版のデータの保存

`window.storageAPI`（デスクトップ版の preload と同じ形）を `artifact/src/artifact-boot.js` で作る。`index.html` の `FileAdapter` と画像の参照（`img:<uuid>.<拡張子>`）の処理は、デスクトップ版と同じものが動く。保存先は、起動した時に次の順で決める（決定事項 13）。

| 開いた場所 | パソコンのファイルを使う許可 | 保存先 | 画面の上の表示 |
|---|---|---|---|
| アプリとしてインストールした画面 | ある | パソコンのフォルダ（6.1） | なし |
| 同上 | まだ求めていない | 許可を求める窓を表示し、使う人が選ぶ | ［許可しないで開く］を選んだ時は、データベースに保存していることと［許可する］ |
| 同上 | 断った | データベース（6.2） | データベースに保存していることと［許可を変更する］ |
| 同上 | 組織の設定などで設定できない | データベース | データベースに保存していること |
| ブラウザ・Claude の画面の中 | 使えない（Artifact の決まり） | データベース | アプリとしてインストールすると同じデータを使えることと、［アプリとしてインストール］か［アプリを開く］ |

- 許可は、Claude のデスクトップアプリが確かめる（`desktop` の機能の `"full-access"`。HTML の `claude-artifacts-manifest` で宣言する）。許可は、Artifact を新しい版に更新するたびに求め直される（Artifact の決まり）。
- 許可を求める窓は、何に使うかを示してから、使う人が［許可する］を押した時に Claude の確認の窓を開く（ボタンを押さずに求めると、Artifact の決まりで失敗するため）。窓の文言: 「デスクトップ版の CheckListMaker と同じデータ（手順書と画像）を、このパソコンのフォルダから読み書きします。［許可する］を押すと、Claude が許可を確かめる窓を開きます。」
- 画面の上の［許可する］［許可を変更する］で許可した時は、画面を読み込み直して、パソコンのフォルダに切り替える。
- インストールしたアプリには、チェックの印のアイコンを付ける。

### 6.1 パソコンのフォルダ

デスクトップ版（`storage.js`）と同じフォルダを、同じ形で読み書きする。

| OS | フォルダ |
|---|---|
| Windows | `%APPDATA%\CheckListMaker\data`（`%APPDATA%` は `echo %APPDATA%` で調べる。調べられない時は `<ホーム>\AppData\Roaming`） |
| macOS | `~/Library/Application Support/CheckListMaker/data` |
| Linux | `~/.config/CheckListMaker/data` |

- 手順書: `checklists.json`。書く時は、`checklists.json.tmp` に書き、今の `checklists.json` を `checklists.json.bak` に変え、`.tmp` を `checklists.json` に変える（デスクトップ版と同じ）。読む時は、`checklists.json` が壊れていれば `.bak` を読む。
- 画像: `images/<uuid>.jpg|png`。1 枚 1 ファイル。
- 起動した時、どの手順書からも参照されない画像を消す。ただし、保存してから 24 時間たっていない画像は消さない。デスクトップ版を同時に開いている時に、デスクトップ版が保存した直後でまだ手順書から参照していない画像を消さないため（デスクトップ版は起動した時に、すべての参照されない画像を消す）。

### 6.2 Artifact のデータベース

インストールしていない画面と、パソコンのファイルを使う許可がない時に使う。

| パス | 中身 |
|---|---|
| `meta/state` | `{ order: [手順書の ID], settings, savedAt }` |
| `checklists/<ID>` | `{ n, c0 }`。手順書 1 冊の JSON 文字列を、1 件が 200,000 バイト（JSON にした時の UTF-8）以内になるよう分けた 1 つ目 |
| `chunks/<ID>~<k>` | 2 つ目以降（k は 1 から） |
| `images/<uuid>.<拡張子>` | `{ mime, n, c0 }`。画像の base64 を、同じ決まりで分けた 1 つ目 |
| `chunks/<uuid>.<拡張子>~<k>` | 2 つ目以降 |

- データベースの権限は `rules: [{ path: "", read: "owner", write: "owner" }]`（所有者だけが読み書きする）。
- 保存は、前回保存した内容と比べて、変わった手順書だけを書く。削除した手順書の件は消す。
- 起動時、どの手順書からも参照されない画像の件を消す（デスクトップ版の `gcImages` と同じ）。画像の件が 1000 を超える時は、今回は消さず、次の起動で消す。
- データベースを使えない時（サインインしていないなど）は、画面の上に「データを保存できません。claude.ai にサインインしてから開き直してください。」を表示し、localStorage で続ける。
- パソコンのフォルダとデータベースの間で、データを移す機能は置かない。データベースの手順書をパソコンのフォルダに移す時は、データベースに保存している画面で JSON に出力し、アプリで読み込む。

### 6.3 同時に開いた時の保存（デスクトップ版と Artifact 版の両方）

デスクトップ版と Artifact 版は同じ `checklists.json` を使うため、両方を開いて編集すると、後から保存した方が、先に保存した方の変更を消す。そのため、両方の版で、保存の前に次を確かめる。

- 読み込んだ時と保存した時の `checklists.json` の更新日時を覚え、保存の前に変わっていたら（ほかのアプリが保存していたら）、書かずに `{ ok: false, conflict: true }` を返す。
- `index.html` の `FileAdapter` は、その後の保存も止め、画面の上に次を表示する。「この画面で読み込んだ後に、ほかのアプリ（CheckListMaker のデスクトップ版または Claude 版）が手順書のデータを保存したため、保存を止めました。［読み込み直す］を押すと、ほかのアプリが保存した内容を表示し、この画面で保存していない変更は消えます。［この画面の内容で上書きする］を押すと、ほかのアプリで保存した変更が消えます。」
- ［読み込み直す］は画面を読み込み直す。［この画面の内容で上書きする］は、止めている間の最新の内容を、確かめずに書く（`storageAPI.save(json, { force: true })`）。書いた後は、ふつうに保存する。
- 確かめてから書くまでの間に、ほかのアプリが保存した時は防げない（ごく短い間のため）。

## 7. Artifact 版の出力

デスクトップ版の `window.docxAPI`・`xlsxAPI`・`csvAPI`・`fileAPI.saveHtml` と同じ形の関数を、Artifact 版で作る（`artifact/src/artifact-export.js`）。画面のメニューと出力の内容（`renderDocxView`・`buildXlsxSheetData` など）は、デスクトップ版と同じものが動く。

| 形式 | 作り方 | 保存 |
|---|---|---|
| Word（.docx） | `html-to-docx` と `docx-postprocess.js` をブラウザ用にまとめた `lib/clm-export.js` | `downloads.save` |
| Excel（.xlsx） | `exceljs` と `xlsx-export.js`（同上） | 同上 |
| CSV | デスクトップ版と同じ文字列 | 同上 |
| HTML | デスクトップ版と同じ `buildStandaloneHtml` | 同上 |
| JSON | 全体の JSON（画像を dataURL にして含める） | 同上 |

- `lib/clm-export.js` は、最初に出力する時だけ読み込む（起動を遅くしないため）。
- `alert`・`confirm`・`prompt` は Artifact では使えないため、Artifact 版では画面の中の確認の窓に置き換える（`appAlert`・`appConfirm`・`appPrompt`）。デスクトップ版の動作は変えない。
- 印刷は、Artifact をインストールしたアプリでは `desktop.window.print()` を使う。ブラウザで［印刷］を押した時は、印刷せずに「この画面では印刷できません。Claude のデスクトップアプリで、この Artifact をアプリとしてインストールすると印刷できます。Word・Excel に出力して印刷することもできます。」を表示する（ブラウザかインストールしたアプリかは、押すまで分からないため）。

## 8. ファイル

| ファイル | 役割 |
|---|---|
| `checklist-ops.js` | 変更案の確認と適用、outline、重複の検出、依頼文の部品（UMD。Node の試験とブラウザの両方で読む） |
| `index.html` | 窓口 `aiBridge`、dHash の計算、`appAlert` など、Artifact 版の判定 |
| `mcp-server.js` | MCP サーバー（stdio） |
| `mcp-bridge.js` | 本体側の HTTP の窓口と、`mcp-endpoint.json` |
| `preload.js`・`main.js` | IPC（`ai:request`・`ai:response`・`ai:writeExport`）と、メニュー「MCP連携設定…」 |
| `artifact/src/artifact-boot.js` | 保存先をパソコンのフォルダか Artifact のデータベースにし（6 章）、出力・印刷を Artifact の機能で行う（7 章） |
| `artifact/src/claude-panel.js` | ［Claudeに指示する］の窓（5 章） |
| `artifact/src/dxtm/*` | DX-TaskManager から転記した添付資料・Claude の呼び出し・修正指示の部品（変更しない） |
| `artifact/src/lib/*` | Word・Excel の出力の部品を、esbuild でブラウザ用にまとめる入口 |
| `tools/build-artifact.js` | `artifact/dist/` を作る（`npm run artifact`） |
| `storage.js`・`preload.js` | デスクトップ版の保存。同時に開いた時の保存（6.3）を加えた |
| `test/checklistops.test.js`・`test/mcp.test.js`・`test/artifact.test.js`・`test/saveconflict.test.js` | 試験 |

## 9. 確かめていないこと

- Windows の実機で、`CheckListMaker.exe` を `ELECTRON_RUN_AS_NODE=1` で起動して `mcp-server.js` が動くこと。開発環境が Linux のコンテナで、Windows のインストーラを作れないため（`npm start` 相当の構成と、Node での試験までは確かめる）。
- Claude Desktop から実際につないだ時の動作。Claude Code（2.1.351）からつないだ時の動作は、Linux のコンテナで、開発用の Electron で起動したアプリに `claude -p` をつなぎ、手順書の作成・画像ファイルの追加・図形の描き込み・チェック・印刷の設定・印刷のページの画像まで確かめた（2026-12-17）。MCP サーバーが Claude Code の作業フォルダで起動すること（4.3）も、このとき確かめた。
- Artifact 版を claude.ai で開いた時の動作（データベース・ダウンロード・Claude の呼び出し・印刷）。開発環境では、同じ形の偽の窓口を使い、Chromium で確かめる。
- Artifact 版をアプリとしてインストールした時の動作（許可を求める窓、パソコンのフォルダの読み書き、Windows の `echo %APPDATA%`、許可した後の読み込み直し、アイコン）。開発環境では、`desktop` と同じ形の偽の窓口を Node のファイル操作につなぎ、デスクトップ版の保存（`storage.js`）が作ったフォルダを読み書きできることを試験で確かめた。
- Artifact 版の Word・Excel は、同じ手順書から作ったファイルの中身が、デスクトップ版と同じになることを確かめた（乱数で付く ID と日時だけが違う）。Word で開いた時の見た目は確かめていない。

## 10. デスクトップ版の［Claudeに指示する］（決定事項 12）

デスクトップ版には置かない。デスクトップ版で Claude に手順書を直させる時は、使う人が Claude Code・Claude Desktop に CheckListMaker の MCP（［MCP連携設定…］）をつなぎ、MCP のツールで操作する（4 章）。画面でできる操作は、MCP のツールで同じことができるようにする（決定事項 11 の前の段落）。
