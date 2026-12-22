# CheckListMaker の開発ルール

このファイルには、CheckListMaker だけに当てはまる事実と手順を書く。どのリポジトリでも守る決まり（日本語で書く、質問の絞り込み、用語、PR と受入検査とリリースの流れ、不要なファイルの削除など）は `~/.claude/CLAUDE.md` にあり、ここには繰り返さない。

2026-12-22 に、これまでの決まりとメモリを読み直し、矛盾する記述と古い記述を消して作り直した（ユーザー指示「総合的にClaudeの判断で0から解釈し直して情報を整理、再構築してください」）。前の版は Git の履歴にある。

## 1. リポジトリの構成

| 物 | 場所 | 要点 |
|---|---|---|
| デスクトップ版 | `main.js`・`preload.js`・`index.html` ほか | Electron 31（Chromium 126）。インストーラは `npm run dist` で `dist/` に作る |
| Claude 版 | `artifact/src/`（Claude 版だけの処理）、`tools/build-artifact.js` | デスクトップ版と同じ `index.html` から `npm run artifact` で `artifact/dist/` を作り、claude.ai の Artifact として公開する（仕様は `docs/spec-claude-edition-mcp.md`） |
| 仕様書 | `docs/spec-*.md` | 機能ごとに 1 ファイル。決めたことと、ユーザーの指示の原文と、Claude の判断を書く |
| 操作マニュアル | `マニュアル/`（原稿は `マニュアル/作成ツール/`） | `npm run manual:shoot` で画面を撮り、`npm run manual` で Word を作る（作り方は `docs/spec-manual.md`） |
| 試験 | `test/` | `npm test`（`node --test` と jsdom） |
| 用語 | `用語集.md` | 画面の名前と用語。質問・文書・画面の文言を書く前に読む |

## 2. 改修の進め方

1. **ブランチ**: `main` から `claude/<内容>` のブランチを切る。まだマージしていない PR があり、追加の依頼がその PR の続きなら、同じブランチと PR に入れる。`main` に直接コミット・push しない。force push しない。
2. **版**: 1 つの PR で、`package.json` の `version` を 1 段階だけ上げる（semver の 3 桁。ユーザーの言う「v1.01」は `1.0.1`）。同じ PR に追加の改修が入っても、上げ直さない。`package-lock.json` は Git で追跡していないが、手元の値を合わせる（先頭と `packages[""]` の 2 か所）。
3. **仕様**: 実装の前に、決めたことを `docs/spec-*.md` に書く。業務の動きが変わる事柄だけをユーザーに聞き、ほかは Claude が決めて「Claude の判断」と書く。
4. **実装と試験**: 試験を追加して `npm test` を流す。描画（配置・座標・印刷・PDF）は、jsdom の試験だけで済ませず、画面に表示しない Electron 31 で確かめる（手順はメモリ `verify-rendering-in-offscreen-electron.md`）。
5. **マニュアル**: 画面の見た目・操作・メニューを変えた時は、原稿を直して撮り直し、Word を作り直す。Word のファイル名と表紙には版が入るため、版を上げた PR でも作り直し、前の版の .docx を消す。
6. **Claude 版**: `index.html` か `artifact/src/` を変えた時は、`npm run artifact` で組み立てて、試験を流す。claude.ai の Artifact は、受入検査へ引き渡す前に更新する（Artifact は所有者だけが見られ、受入検査で Claude 版も確かめるため。ユーザーの言葉 2026-12-22「引き渡しの時にはartifactの更新はした後に受入検査を申し出てほしい」。手順はメモリ `claude-edition-artifact-publish.md`）。
7. **インストーラ**: 改修の途中（版を上げた時・自主検査の時）は作らない。開発が終わり、受入検査へ引き渡す時に作る。受入検査の指摘を直した時も、引き渡し直すために作る（ユーザーの言葉 2026-12-22「Claudeの開発が終わったら私に引き渡すためにインストーラを作って受入検査準備をするという手順は正しいです。」）。作った時は、`dist/` から前の版の `.exe` と `.exe.blockmap` を消し、何を残して何を消したかを報告する。ビルドがネイティブモジュール（`uiohook-napi`）で失敗した時は、先に `npm run rebuild` を流す。
8. **PR と受入検査**: 完了確認が済んだら、`gh pr create` で PR を作り、インストーラを作り、Claude 版の変更があれば Artifact を更新してから、受入検査へ引き渡す。受入検査は、完成品を引き渡す時にユーザーが行う最後の 1 回だけで、それまでの確認は Claude の自主検査で済ませる。引き渡しの報告には、変わった所の一覧と、インストーラの場所を書く。
9. **合格の後**: リリースの記録をコミットしてから、`gh pr merge <番号> --merge --delete-branch` でマージする。手元では、この操作でリモートブランチも消える（`git push --delete` はプロキシに拒まれるが、gh は通る）。Web・リモートの環境で消せない時は、ユーザーに GitHub の画面での削除を頼む。

## 3. 気を付けること

- リポジトリ直下の `CheckListMaker_操作マニュアル_v1.0.13.docx` は、Claude が作ったファイルではない（Git で追跡していない）。消さない。
- `.claude/hooks/dev-policy-gate.py` は、GitHub MCP で PR を作る操作と auto-merge を有効にする操作を、ユーザーの確認対象にする。PR は `gh pr create` で作るため、このフックには掛からない。auto-merge は、ユーザーの指示がない限り使わない。
- 試験の結果を報告する時は、前から不合格になる試験を、今回の変更による不合格と分けて書く（一覧はメモリ `known-failing-tests.md`）。
