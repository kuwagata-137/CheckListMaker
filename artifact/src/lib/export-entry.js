// export-entry.js — Artifact 版の Word・Excel 出力の部品（v1.1.0。docs/spec-claude-edition-mcp.md 7 章）
// tools/build-artifact.js が esbuild でブラウザ用にまとめ、artifact/dist/lib/clm-export.js にする。
// 中身を作る処理は、デスクトップ版（main.js の buildDocxBuffer・buildXlsxBuffer）と同じ設定・同じ後処理を使う。
import HTMLtoDOCX from 'html-to-docx';
import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';
import { postProcessDocx, cleanDocxInput } from '../../../docx-postprocess.js';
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

async function docx(rawHtml, rawMeta) {
  const { html, meta } = cleanDocxInput(rawHtml, rawMeta);
  const out = await HTMLtoDOCX(html, null, DOCX_OPTIONS);
  const input = out instanceof Blob ? new Uint8Array(await out.arrayBuffer()) : out;
  const processed = await postProcessDocx(input, meta || {});
  return new Blob([processed], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

async function xlsx(data) {
  const wb = buildXlsxWorkbook(ExcelJS, data);
  return wb.xlsx.writeBuffer();
}

// ［PDFに保存］のページ範囲（印刷プレビューの「ページ N 〜 M」。v1.1.1。7.1）。from・to は 1 始まり、to が null なら最後まで
async function pdfPages(bytes, from, to) {
  const src = await PDFDocument.load(bytes);
  const n = src.getPageCount();
  const a = Math.min(Math.max(1, from || 1), n);
  const b = Math.min(Math.max(a, to == null ? n : to), n);
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, Array.from({ length: b - a + 1 }, (_, i) => a - 1 + i));
  pages.forEach((pg) => out.addPage(pg));
  const t = src.getTitle();
  if (t) out.setTitle(t);
  return out.save();
}

window.CLMExport = { docx, xlsx, pdfPages, DOCX_OPTIONS };
