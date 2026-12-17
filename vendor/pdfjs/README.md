# pdf.js 3.11.174（Mozilla。Apache License 2.0）

npm の `pdfjs-dist@3.11.174` の `build/pdf.min.js`・`build/pdf.worker.min.js` と `LICENSE` を、変更せずに置いている。

デスクトップ版で次の 2 つに使う（docs/spec-claude-edition-mcp.md 4.2・10.3）。インターネットにつながらない PC でも動くよう、アプリに入れている。

- MCP の `get_page_image`: 印刷・PDF と同じページを PDF にしてから、ページを画像にする。
- ［Claudeに指示する］の添付資料: PDF から文字を取り出す。

Artifact 版（Claude 版）は、これまでどおり cdnjs の同じ版を使う。
