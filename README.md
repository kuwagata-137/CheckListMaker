# CheckListMaker（チェックリストメーカー）

チェックリストを**簡単に作れる**デスクトップアプリです。アプリ本体は依存ゼロ・ビルド不要の
単一HTML（`index.html`）で動き、データは端末内（localStorage）に保存されます。操作手順を
**クリック連動で自動スクリーンショット**しながら記録できる「録画」機能まで含め、**起動する
アプリは CheckListMaker 1つ**に統一しています。

## 特長

- **2つのモードを入口で選択**
  - **テンプレート型** — 点検表・持ち物・手順など、繰り返し使うリスト。チェック後に
    **一括リセット**して再利用できます。
  - **ToDo型** — その都度追加して消化する使い捨てのリスト。
- **セクション分け** — 見出しで項目をグループ化できます。
- **進捗表示** — 全体／セクション別に完了数とパーセンテージを表示。
- **ドラッグ&ドロップ** — 項目もセクションも並べ替え可能（セクション間の移動も対応）。
- **自動保存 & Undo/Redo** — 変更は自動保存。直近50操作まで元に戻せます。
- **JSON エクスポート/インポート** — バックアップや別端末への移行に。
- **名前を付けて保存（HTML）** — 表示中のチェックリストを、**単体で開いてもフル編集できる
  自己完結HTML**として書き出し（画像も埋め込み）。編集後は「保存」で新しいHTMLを再ダウンロード。
- **HTML インポート** — 本アプリが書き出したHTMLを取り込み。**同一IDなら更新・無ければ追加**。
- **Word（.docx）出力** — デスクトップ版（Electron）でのみ、印刷ビューを .docx として保存。
- **URLリンク共有** — チェックリストをリンクに埋め込んで共有（サーバー不要）。
- **ダーク/ライトテーマ** — OS設定に追従、または手動切替（🌓ボタン）。
- **Claude と連携（v1.1.0）** — Claude Desktop・Claude Code から、起動中のアプリの手順書を
  読み書きできる（MCP連携）。claude.ai の中で使う **Claude 版** には［Claudeに指示する］があり、
  議事メモなどの資料を本文に反映する・重複した画像と説明を整理する・画像に枠や矢印を描き込む、
  といった編集を Claude に頼める（→「Claude と連携する」）。
- **レスポンシブ & 印刷対応**。

## 操作マニュアル

画面の図と手順で使い方を説明した **操作マニュアル（Word）** があります。インストーラにも入っていて、
アプリのメニューの **「ヘルプ」→「操作マニュアル」** で開けます:
[`マニュアル/CheckListMaker_操作マニュアル_v1.3.0.docx`](マニュアル/CheckListMaker_操作マニュアル_v1.3.0.docx)

マニュアルは本体と同じ版番号で管理しています。画面や操作を変えたとき・版を上げたときは、
リポジトリのルートで次の順に実行して作り直します（作り方は [`docs/spec-manual.md`](docs/spec-manual.md)）。

```bash
npm run manual:shoot   # screenshots/manual/ に画面を撮り直す（Git には入れない）
npm run manual         # マニュアル/CheckListMaker_操作マニュアル_v<版>.docx を作る（--preview で確認用の HTML も）
```

## すぐ使いたい人へ（ビルド済みインストーラ）

開発環境を用意せず、**ダウンロードしてインストールするだけ**で使い始められます。手順は
**[使い始めガイド（Windows）](docs/インストールと使い方ガイド.md)** にまとめています。
ダウンロードページのリンクもこのガイド内に記載しています。

## 使い方（起動 / 開発者向け）

CheckListMaker は **デスクトップアプリ（Electron）として起動する1つのアプリ**です。録画
機能まで含めてこの起動方法に一本化しています。

```bash
npm install          # 依存を取得
npm run rebuild      # ネイティブモジュール(uiohook-napi)を Electron 用に再ビルド
npm start            # CheckListMaker を起動
```

補足:
- Linux ではグローバル入力監視に X11 関連（`libxtst` など）、画面キャプチャに
  `scrot`/ImageMagick が必要な場合があります。
- macOS では初回に「画面収録」「アクセシビリティ」のOS許可が必要です。
- ガジェットを撮影から除外する仕組み（`setContentProtection`）は Windows 10(2004+)・
  macOS で有効です。

> 補足: 本体は単一HTMLなので `index.html` 単体をブラウザで開くこともできますが、その場合は
> OS連携が必要な録画機能だけが使えず（録画ボタンは無効表示）になります。混乱を避けるため、
> 通常は上記のデスクトップ起動を使ってください。

## 配布物（インストーラ）を作る — Windows

> 🔰 **パソコン初心者の方・1ステップずつ手順を追いたい方へ** →
> **[.exe（インストーラ）作成ガイド](docs/exe作成ガイド.md)** に、Node.js の導入から
> ビルド、成果物の確認まで画像つきで詳しくまとめています（PCに準備不要の
> **クラウドで作る方法**も載せています）。下記は要点のみの開発者向けメモです。

毎回 `npm start` せずに**ダブルクリックで起動できるインストーラ (.exe)** を作れます。
`electron-builder` を同梱しているので、**Windows 上で**以下を実行してください。

```bash
npm install          # 依存を取得（electron / electron-builder など）
npm run dist         # dist/ に CheckListMaker のインストーラ(.exe)を生成
```

- 出力先: **`dist/`**（例: `dist/CheckListMaker Setup 1.0.0.exe`）。
- インストール方式: 現在のユーザー向けワンクリック（管理者不要）。既定の導入先は
  `%LOCALAPPDATA%\Programs\CheckListMaker\` で、デスクトップとスタートメニューに
  ショートカットが作られます。
- 録画のスクリーンショットは、ユーザーの「ピクチャ」フォルダ直下の `CheckListMaker` に
  保存されます（`%USERPROFILE%\Pictures\CheckListMaker`。ユーザー書き込み可のため、
  管理者権限なしで保存できます）。

前提・注意:
- **ビルドは利用する OS と同じ OS 上で行うのが確実**です（録画用ネイティブモジュール
  `uiohook-napi` を含むため）。Windows 用インストーラは Windows 上で作成してください。
- `uiohook-napi` はプリビルドのネイティブバイナリを同梱しますが、環境によっては
  ビルドツール（Visual Studio Build Tools / Python）が必要になることがあります。その場合は
  先に `npm run rebuild` を実行してください。
- アイコンは未同梱のため既定の Electron アイコンになります。独自アイコンを使う場合は
  `build/icon.ico`（256x256 以上）を置けば自動採用されます。
- macOS / Linux 版が必要な場合は、それぞれの OS 上で `npx electron-builder --mac` /
  `--linux` を実行してください（`package.json` の `build` 設定は流用できます）。

## 録画（クリック連動スクリーンショット）

操作手順を記録したいとき向けの機能です。**録画ボタン（⏺）を押すと、以降クリックする
たびに画面全体のスクリーンショットを自動保存**します。録画中は画面右上に専用の
**ガジェット**（経過時間・撮影枚数・最後のプレビュー・停止ボタン）が表示され、この
ガジェット自体はスクリーンショットには写りません。

- 保存先: ユーザーの「ピクチャ」直下の **`CheckListMaker`**（無ければ自動作成。Windows なら
  `%USERPROFILE%\Pictures\CheckListMaker`。ピクチャを取得できない環境ではアプリのある
  フォルダ直下へフォールバック）。
- ファイル名: **`<リスト名>_yyyymmdd_<連番>.png`**（リスト名は開いているチェックリストのタイトル）。
- 停止: ガジェットの「■ 録画停止」ボタン、または録画ボタンの再押下。
- ガジェットの「常に手前に表示する」のチェックを外すと、ほかの窓の後ろに隠れるようになり、
  タスクバーの「録画ガジェット」で手前に戻せます。選んだ状態は `%APPDATA%\CheckListMaker\gadget-settings.json`
  に記録し、次に開いた時も同じ状態で開きます（Claude 版も同じ）。

撮影した画像は各手順の **🖼 画像** から貼り付け、サムネイルをクリックすると**注釈エディタ**
（矢印・四角・モザイク・トリミング等）で説明を描き込めます。手順に貼った画像は手順欄の幅
いっぱいに大きく表示されます。

## AI に手順書を作らせる（別プロジェクトでの利用）

別のプロジェクトで作業している AI（Claude）に、その作業内容から CheckListMaker で開ける
手順書データを書かせるための **Claude プラグイン**を同梱しています。

```shell
/plugin marketplace add kuwagata-137/CheckListMaker
/plugin install checklist-maker@checklistmaker
```

一度入れれば、どのプロジェクトで作業していても「この作業の手順書を作って」で使えます。
`/plugin` が使えない Web／クラウドセッションでは、対象プロジェクトの
`.claude/settings.json` に次を書いてください。

```json
{
  "extraKnownMarketplaces": {
    "checklistmaker": { "source": { "source": "github", "repo": "kuwagata-137/CheckListMaker" } }
  },
  "enabledPlugins": { "checklist-maker@checklistmaker": true }
}
```

- **プラグイン本体**: [`plugins/checklist-maker/`](plugins/checklist-maker/skills/checklist-maker/SKILL.md)
- **中身**: JSON スキーマの全仕様・手順書としての書き方・見本テンプレート2種・
  依存ゼロのバリデータ（`validate-checklist.mjs`）と取り込み用 HTML 生成（`json-to-html.mjs`）

MCP連携（次の節）を設定していないセッションでは、AI ができるのは **データを書くところまで**です
（CLI もライブラリ API も無いため、AI がアプリを起動したり `.docx` を直接生成したりはできません）。
生成物をホーム画面の「インポート」で取り込み、画像を貼り、Word / PDF / Excel に出すのは利用者の操作です。
MCP連携を設定していれば、スキルは JSON を書かずに MCP のツールで直接編集します。
設計判断は [`docs/spec-ai-usage-skill.md`](docs/spec-ai-usage-skill.md) に残しています。

> 受け渡しは **HTML** が既定です。HTML の取り込みは「同じ ID なら更新・無ければ追加」の
> マージなので、既存データは消えません。JSON を取り込むときは、ダイアログで
> 「追加・更新する」か「すべて置き換える」かを選べます
> （[`docs/spec-json-merge-import.md`](docs/spec-json-merge-import.md)）。

## Claude と連携する（v1.1.0）

仕様と決定事項は [`docs/spec-claude-edition-mcp.md`](docs/spec-claude-edition-mcp.md) にまとめています。

### MCP連携（デスクトップ版）

アプリのメニューの **「ヘルプ」→「MCP連携設定…」** で、Claude Desktop の設定と Claude Code のコマンドを
コピーできます。CheckListMaker を起動している間、Claude から次のことができます。

- 手順書の一覧・中身・画像を読む（`list_checklists`・`get_checklist`・`get_image`）
- 手順の内容・注意・本文・メモ・チェック・表紙・フェーズなどを直す、画像に図形・モザイク・トリミングを加える（`edit_checklist`）
- Claude Code の作業フォルダの中にある画像ファイルを、手順に追加する（`edit_checklist` の `addImage`）
- すべてのチェックを外す、チェックの付いた手順を削除する（`edit_checklist` の `resetChecks`・`clearCompleted`）
- 重複した画像と説明の候補を探す（`find_duplicates`）
- 印刷の用紙・向き・倍率・配置を変える、印刷のページを画像で見て仕上がりを確かめる
  （`set_print_settings`・`get_page_image`）
- Word・Excel・PDF・HTML・JSON に出力する、JSON を取り込む、手順書を画面に開く
  （`export_checklist`・`import_checklist`・`open_checklist`）

デスクトップ版には［Claudeに指示する］のボタンを置きません。Claude Code・Claude Desktop から、
これらのツールで操作します。Claude が読んだ後に人が手順書を直していた時は、Claude の変更を断って
読み直させます（`edit_checklist` の `expect`）。
大きい手順書は `get_checklist` が `part` で分けて返し、`edit_checklist` の操作の件数に上限はありません。
Claude の 1 回の編集は、アプリの「元に戻す」1 回でまとめて戻せます。サーバー本体は `mcp-server.js`
（標準入出力）で、アプリとはローカルの HTTP（`mcp-bridge.js`、トークン付き）でつながります。

### Claude 版（claude.ai の Artifact）

`npm run artifact` で `artifact/dist/` に Claude 版を作ります。`index.html` に、保存先・出力・
［Claudeに指示する］の指示欄（右サイドバー）・手順別AI編集・手順書点検・名寄せ辞書・Claudeメモリを
加えたものです（`docs/spec-ai-panel.md`・`docs/spec-ai-knowledge.md`）。名前は「CheckListMaker（Claude 版）v1.3.0」のように、
`package.json` の版を付けます。Claude のデスクトップアプリでアプリとしてインストールし、
パソコンのファイルを使う許可をすると、デスクトップ版と同じフォルダ（Windows では
`%APPDATA%\CheckListMaker\data`）に保存し、デスクトップ版の手順書と画像をそのまま使えます。
ブラウザで開いたときと許可しないときは、claude.ai の本人専用のデータベースに保存し、ほかの人には
見えません。両方の版を開いて編集したときは、後から保存しようとした方で保存を止め、読み込み直すか
上書きするかを選びます。出力は JSON・HTML・Word・Excel・CSV で、PDF はアプリとしてインストールした
ときの印刷から作ります。キャプチャ撮影は、Windows にアプリとしてインストールし、パソコンのファイルを
使う許可をしたときに使えます。Windows PowerShell の中で C# のプログラム（`artifact/src/recorder/Recorder.cs`）を
動かして、クリックとキーの検知と撮影をさせ、デスクトップ版と同じセッションフォルダに保存します
（`docs/spec-claude-edition-mcp.md` 11 章）。
［Claudeに指示する］の指示内容・添付資料・手順書の長さに上限はなく、1 回で Claude に送れない時は
`artifact/src/claude-job.js` が手順と添付資料を区切って何回かに分けて送ります（同 12 章）。
［重複した画像と説明を整理する］にチェックがある時は、指示を送る前に、決まった手順で重複を整理します。
画像は、アプリが同じフェーズの中で続いて並ぶ 2 枚を原寸の画素で比べます。違う所がないか、違う所がクリックした
位置の印（録画で描いた赤い枠・赤い輪）の線の上だけなら、同じ画像とみなします。違う所が小さい組だけ、
違う所を切り出した画像を Claude（標準のモデル）に見せ、見た目の状態だけの違いか、入力した値だけの違いか、
それ以外の違いかを判断させます。同じ画像、見た目の状態だけが違う画像、入力した値だけが違う画像が続く時は、
最後の 1 枚だけを残し、前の画像を削除します。画像がすべてなくなった手順は、最後に残した画像がある手順へ
統合します（統合した手順の「手順の内容」は残りません）。注意・メモ・本文・所要時間のどれかがある手順は、その文章が
消えないよう統合せずに残します。説明は、同じフェーズで続いて並ぶ 2 つの手順のうち、
後ろの手順の内容・注意・メモ・本文が前の手順と同じか前の手順に含まれ、後ろの手順の画面が前の手順の画面と
同じ組（後ろの手順に画像がない組を含む）だけを、Claude に全文で見せます。Claude が同じ作業を誤って重ねて
書いたものと判断した組だけ、後ろの手順を前の手順へ統合します。「Tab キーを押す」を 2 回行う手順のように
回数に意味がある手順と、離れた位置にある手順は統合しません。結果の欄には処理時間を表示します（同 12.7）。

## 構成

アプリ本体は `index.html` 1ファイルに収めています（外部依存ゼロ・ビルド不要・`file://` で
動作）。ファイル内のスクリプトは、保守しやすいよう以下のセクションに整理しています。

```
model     データモデルと純粋な操作関数
storage   永続化の抽象化(StorageAdapter)＋Undo/Redoストア（単体HTML用の MemoryAdapter 含む）
io        JSON入出力・HTML入出力（自己完結HTML生成/取り込み）・URL共有のエンコード/デコード
render    画面の描画
dragdrop  ドラッグ&ドロップ並べ替え
router    ハッシュベースのルーティング
app       エントリポイント（結線）
images    スクリーンショットの貼り付け・圧縮保存・ペイント編集
```

録画機能（デスクトップ版）のためのファイルは別途用意しています。`index.html` は
ブラウザでも Electron でも**同じものをそのまま**画面として使います。

```
package.json   Electron アプリ定義・依存・スクリプト
main.js        メインプロセス（録画制御・マウス監視・画面キャプチャ・保存・ガジェット）
preload.js     contextBridge で window.recorderAPI を安全に公開
checklist-ops.js  Claude の変更案の検査と適用（MCP連携と Claude 版で共通）
mcp-server.js  MCP サーバー（標準入出力）
mcp-bridge.js  アプリ側のローカル HTTP 窓口（MCP サーバーからの要求を画面へ渡す）
artifact/      Claude 版の部品（src/）と、tools/build-artifact.js で作る dist/
gadget.html    録画中オーバーレイ（経過時間・枚数・プレビュー・停止）
```

`StorageAdapter` は「アプリ全体の状態を読み書きする」薄いインターフェースです。今回は
`LocalStorageAdapter` のみ実装していますが、同じIFを満たすリモートアダプタ（サーバー同期）に
差し替えれば、将来グループウェア等での共用にも拡張できます。

## 着想元・クレジット

設計やUXの参考にした優れた先行プロジェクト（コードは引用せず新規実装しています）:

- [Nullboard](https://github.com/apankrat/nullboard) — 単一HTMLファイル・localStorage・
  JSON入出力・Undo/Redo・完全オフラインという構成の手本。
- [Checklist-Tools-Website](https://github.com/AlexisDanizan/Checklist-Tools-Website) —
  チェックリストをデータとして定義する発想。
- [Vikunja](https://vikunja.io/) — 進捗表示やテンプレート再利用といった機能発想。

## ライセンス

MIT License（[LICENSE](LICENSE) を参照）。
