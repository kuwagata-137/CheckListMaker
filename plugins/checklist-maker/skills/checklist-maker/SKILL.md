---
name: checklist-maker
description: CheckListMaker（デスクトップ版と Claude 版）で開ける手順書・チェックリストのデータ（.checklist.json）を作成・編集するときに必ず使用するスキル。「手順書を作って」「作業マニュアルにして」「この作業をチェックリスト化して」「運用手順をまとめて」「CheckListMaker で読める形式にして」「Word/PDF で配れる手順書にして」などの依頼が来たら迷わずこのスキルを使うこと。フェーズ→手順への分解、JSON スキーマ（分類・表紙・所要時間・注意・リッチ本文・画像）、依存ゼロのバリデータ、ユーザーへの受け渡しと Word/Excel/PDF 出力までをカバーする。checklistmaker の MCP ツール（list_checklists・edit_checklist など）で起動中のアプリの手順書を直すとき、画像に枠や矢印を描き込むときも、このスキルを使う。
---

# checklist-maker — CheckListMaker 用の手順書データを作る

CheckListMaker は、手順書・チェックリストを作って **Word / PDF / Excel** に出力できる
アプリ。デスクトップ版（Electron）と、claude.ai の中で開く Claude 版がある。操作しながらクリック連動でスクリーンショットを自動撮影する
「録画」機能を持つのが特徴。デスクトップ版のデータは端末から出ない。

このスキルは、**別のプロジェクトで作業している AI が、その作業内容から
CheckListMaker で開ける手順書データを起こす**ためのもの。

---

## 最初に — できること／できないこと

| | |
|---|---|
| ✅ **できる** | CheckListMaker が読み込める **state JSON** を書く。既存 JSON に手順書を追記する |
| ✅ MCP連携があればできる | 起動中のアプリの手順書を読み書きする。作業フォルダの中の画像ファイルを手順に追加する。画像に図形・モザイク・トリミングを加える。チェックを外す。印刷の設定を変え、印刷のページを画像で確かめる。Word・Excel・PDF・HTML・JSON・CSV に出力する |
| ❌ できない | アプリを起動する／コマンドで呼び出す |
| ❌ できない | MCP連携なしで `.docx` `.pdf` `.xlsx` を直接生成する（出力はアプリ内の保存ダイアログ経由） |
| ❌ できない | スクリーンショットを撮る・新しい画像を作る（録画はユーザーが手元で実行する機能） |

**v1.1.0 から、デスクトップ版に MCP連携（MCP サーバー `checklistmaker`）がある。**
このセッションに `list_checklists`・`get_checklist`・`edit_checklist`・`export_checklist` などの
`checklistmaker` のツールがあれば、JSON を書かずにそのツールで直接編集する。
使い方は各ツールの説明に従う。主な使い方は次のとおり。

- 変更する前に `get_checklist` で読み、`edit_checklist` の `expect` に読んだ時の `updatedAt` を書く（読んだ後に人が直していたら、断られるので読み直す）。
- 画像の編集は、`get_image` で画像を見てから `edit_checklist` の `editImage`。
- 画像の追加は、`edit_checklist` の `addImage` の `path` に、Claude Code の作業フォルダの中の画像ファイルの場所を書く。作業フォルダの外のファイルは使えない。
- 分類は `edit_checklist` の `updateChecklist` の `category`、手順の注意は `updateStep` の `caution` で変える。分類は、`list_checklists` の `category` にある使用中の名前に合うものがあれば、同じ名前を使う。
- 印刷・PDF の仕上がりは、`set_print_settings` で設定を変え、`get_page_image` でページを画像にして確かめる。
ツールが「CheckListMaker を起動してください」と返したら、ユーザーにアプリの起動を頼む。

ツールが無いときは、ユーザーがアプリでヘルプ → MCP連携設定… から設定できることを伝えたうえで、
このスキルの手順どおり `checklists` 配列を持つ JSON（と取り込み用 HTML）を書く。
CLI もライブラリ API も無いので、ツールが無ければ JSON が唯一の受け渡し手段になる。

---

## 手順

### 1. 素材を集めて、フェーズと手順に分解する

対象プロジェクトの README・`docs/`・CI 設定・`package.json` の scripts・
これまでの会話から、**実際に動く手順**を拾う。工程で切る（準備 / 実施 / 確認）。

素材に無い手順を想像で足さない。分からない項目（所要時間・担当者・文書番号・日付）は
空のままにして、あとでユーザーに聞く。

→ 書き方の詳細: **`references/authoring-guide.md`**

### 2. JSON を書く

`templates/minimal.checklist.json`（最小）か
`templates/procedure.checklist.json`（表紙・表つき）をコピーして書き換えるのが速い。

→ 全フィールド仕様: **`references/data-format.md`**

```jsonc
{
  "checklists": [{
    "id": "…",                 // ユニークな文字列
    "title": "…",
    "type": "template",        // 手順書は必ず template
    "category": "総務",        // 任意。部署や業務の分類（1冊に1つ。v1.3.0 から）
    "coverPage": { … },        // 任意（正式文書なら付ける）
    "sections": [{             // ＝フェーズ
      "id": "…", "title": "① 準備：…",
      "items": [{              // ＝手順
        "id": "…",
        "text": "設定画面を開く",     // 1手順1動作・動詞で終える
        "done": false,
        "caution": "間違えると困る点だけ（プレーンテキスト。v1.3.0 から）",
        "note": "補足（プレーンテキスト）",
        "time": "5",                 // 所要時間（分）を文字列で
        "images": [],                // AI は必ず空にする
        "body": "<p>本文。表も書ける</p>"   // 限定 HTML
      }]
    }]
  }],
  "settings": { "theme": "auto" }
}
```

### 3. 検証する

```bash
node <このスキル>/scripts/validate-checklist.mjs path/to/output.checklist.json
```

外部依存ゼロ（Node 標準のみ）なので、どのプロジェクトでもそのまま動く。
エラーが1件でもあれば終了コード 1。**エラーが消えるまで直してから渡すこと。**

### 4. 取り込み用 HTML も出す（既定の受け渡し形式）

```bash
node <このスキル>/scripts/json-to-html.mjs path/to/output.checklist.json
```

**JSON だけでなく、この HTML を主たる成果物として渡す。** 理由は取り込み時の安全性:

| 渡す形式 | 取り込みの挙動 |
|---|---|
| **HTML**（推奨） | **同一 `id` は更新、無ければ追加＝マージ。既存データは消えない** |
| JSON | 「追加・更新」か「すべて置き換える」をユーザーが選ぶ（選択を誤ると既存が消える） |

出力される HTML は、ブラウザで開けば手順書として読める静的ページでもある。
ただし**アプリの「自己完結HTML」ではないので編集はできない**（読むだけ）。
編集できる HTML が要るなら、取り込んだあとアプリの
「ファイルで出力 ▾」→「名前を付けて保存（HTML）」を使う。

### 5. ユーザーに渡し方を案内する

→ **`references/export-and-limits.md`** の手順をそのまま伝える。最低限これは必ず言う:

> - CheckListMaker の一覧の画面の「インポート」から、この **HTML** を選んでください。
>   同じ ID のチェックリストがあれば更新、無ければ追加されるので、**既存のデータは消えません**。
> - 画像は入れていません。メニューバーの「キャプチャ撮影」で操作を撮って各手順に貼るか、
>   「画像インポート」でフォルダ内の画像をまとめて取り込むか、各手順の「画像を追加」から貼れます。
> - 仕上げは編集画面の「ファイルで出力 ▾」から
>   「Word (.docx)」「Excel (.xlsx)」「PDF」。
>   Claude 版の「PDF」は、Windows にアプリとしてインストールし、パソコンのファイルを使う許可をした時に使えます。

JSON を渡す場合は、取り込み時に **「追加・更新する」** を選ぶよう必ず添える
（「すべて置き換える」を選ぶと既存データが消える）。

---

## 必ず守る規則

1. **`type` は `"template"`。** `"todo"` にすると `caution` / `note` / `time` / `body` / 表紙が
   Word・Excel のどの出力にも載らない。
2. **`id` は checklist / section / item を通してユニーク**にする。
3. **`images` は `[]`。** 手元に本物の画像が無いのに base64 をでっち上げない（MCP連携で既存の画像に描き込むこと、作業フォルダの画像ファイルを `addImage` で追加することは可）。
4. **`body` に使えるタグは20種の allowlist だけ** —
   `P BR STRONG B EM I U S STRIKE SPAN UL OL LI TABLE THEAD TBODY TR TH TD DIV`。
   `<img>` `<a>` `<h1>`〜`<h6>` `<script>` は削除される。
5. **`time` は半角数字の文字列**（`"5"`）。日付は ISO（`yyyy-mm-dd`）。
6. **値をでっち上げない。** 所要時間・文書番号・版数・日付・担当者・分類が不明なら空にして質問する（`category` は、不明なら書かない）。
   `caution` も、素材にない危険や禁止を推測で書かない。
7. **渡す前に必ずバリデータを通す。**

---

## このスキルの中身

| パス | 内容 |
|---|---|
| `references/data-format.md` | JSON スキーマの全仕様（フィールド・型・制約） |
| `references/authoring-guide.md` | 手順書として良い中身の書き方（分解・文体・並び順・画像運用） |
| `references/export-and-limits.md` | 受け渡し手順、Word/Excel/PDF 出力、既知の制約 |
| `templates/minimal.checklist.json` | 1フェーズ・3手順・画像なしの最小例 |
| `templates/procedure.checklist.json` | 表紙＋3フェーズ＋表つき本文の実用例 |
| `scripts/validate-checklist.mjs` | 依存ゼロのバリデータ |
| `scripts/json-to-html.mjs` | 依存ゼロの取り込み用 HTML 生成 |

---

## 他のプロジェクトへの導入

このスキルは **CheckListMaker リポジトリのプラグイン**として配布している。

```shell
/plugin marketplace add kuwagata-137/CheckListMaker
/plugin install checklist-maker@checklistmaker
```

一度入れれば全プロジェクトで使える。更新はリポジトリへの push で伝播する。

`/plugin` が使えない Web／クラウドセッションでは、対象プロジェクトの
`.claude/settings.json` に次を書く:

```json
{
  "extraKnownMarketplaces": {
    "checklistmaker": { "source": { "source": "github", "repo": "kuwagata-137/CheckListMaker" } }
  },
  "enabledPlugins": { "checklist-maker@checklistmaker": true }
}
```

設定ファイルを書き換えてコミットするかどうかは**ユーザーに確認する**。
勝手に PR を立てたりマージしたりしない。

---

## 出典（アプリ本体のどこを見て書いたか）

CheckListMaker リポジトリの以下に対応する。仕様を疑ったらここを読むこと。

- データモデル: `index.html` の `createItem` / `createSection` / `createCoverPage` /
  `createChecklist`
- 本文サニタイズの allowlist: `index.html` の `RB_ALLOWED_TAGS`
- JSON 取り込み（全置換）: `index.html` のファイル取り込みハンドラ
- 画像参照形式: `storage.js` の `IMG_REF_PREFIX` / `IMG_FILE_RE`
- MCP連携: `mcp-server.js`（ツールの定義と説明）、`checklist-ops.js`（`edit_checklist` の操作の検査）、
  `docs/spec-claude-edition-mcp.md`
- Word 出力: `index.html` の `renderDocxView` ＋ `docx-postprocess.js`
- Excel 出力: `xlsx-export.js`、`docs/spec-3-A-xlsx-csv.md`
  （CSV は `buildCsvText`。画面にボタンはなく、MCP連携の `export_checklist` だけで出力できる）
- 実物大の手順書データ: `docs/templates/exe作成手順.checklist.json`（1.5MB）
