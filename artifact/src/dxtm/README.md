# DX-TaskManager から転記した部品

`ashikagagassoumu-cmd/DX-TaskManager` の `10_アプリ/共通/` から、次のファイルを変更せずに転記した
（2026-12-17。DX-TaskManager の main のコミット 0907817 時点・v1.6.2）。名前空間 `DXTM` もそのまま使う。

| ファイル | 役割 | 仕様（DX-TaskManager） |
|---|---|---|
| `attachment-zip.js`・`attachment-text.js`・`attachment-office.js`・`attachment-pdf.js` | 添付資料（Word・Excel・PowerPoint・PDF・html・テキスト）の文字の取り出し | `共通基盤_添付資料.md` 20 章 |
| `attachment-reader.js` | 添付資料の読み込み・上限 | 同上 |
| `attachment-prompt.js` | 依頼文に加える節「# 添付資料」 | 同上 |
| `claude-call.js` | Claude（sample）の呼び出しと、失敗した時の表示文 | `機能構成見直し.md` 11-13 |
| `claude-revise.js` | 修正指示（依頼文・対応結果） | `共通基盤_名寄せ・修正指示.md` 23-4 |

直す時は、DX-TaskManager 側の改修と食い違わないよう、DX-TaskManager の仕様書も確かめる。
CheckListMaker での使い方は `docs/spec-claude-edition-mcp.md` 5 章。
