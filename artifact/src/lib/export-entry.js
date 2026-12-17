// export-entry.js — Artifact 版の Word・Excel 出力の部品（v1.1.0。docs/spec-claude-edition-mcp.md 7 章）
// tools/build-artifact.js が esbuild でブラウザ用にまとめ、artifact/dist/lib/clm-export.js にする。
// 中身を作る処理は、デスクトップ版（main.js の buildDocxBuffer・buildXlsxBuffer）と同じ設定・同じ後処理を使う。
import HTMLtoDOCX from 'html-to-docx';
import ExcelJS from 'exceljs';
import { postProcessDocx } from '../../../docx-postprocess.js';
import { buildXlsxWorkbook } from '../../../xlsx-export.js';

const MM = 56.6929; // twip / mm（main.js の buildDocxBuffer と同じ）
const DOCX_OPTIONS = {
  orientation: 'portrait',
  pageSize: { width: Math.round(210 * MM), height: Math.round(297 * MM) },
  margins: { top: Math.round(15 * MM), right: Math.round(25 * MM), bottom: Math.round(15 * MM), left: Math.round(25 * MM), header: 720, footer: 720, gutter: 0 },
  table: { row: { cantSplit: true } },
  footer: true,
  pageNumber: true,
  font: '游ゴシック',
  fontSize: 21,
  complexScriptFontSize: 21,
  lang: 'ja-JP',
};

async function docx(html, meta) {
  const out = await HTMLtoDOCX(html, null, DOCX_OPTIONS);
  const input = out instanceof Blob ? new Uint8Array(await out.arrayBuffer()) : out;
  const processed = await postProcessDocx(input, meta || {});
  return new Blob([processed], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

async function xlsx(data) {
  const wb = buildXlsxWorkbook(ExcelJS, data);
  return wb.xlsx.writeBuffer();
}

window.CLMExport = { docx, xlsx, DOCX_OPTIONS };
