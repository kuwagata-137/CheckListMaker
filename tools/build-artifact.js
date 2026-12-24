#!/usr/bin/env node
// build-artifact.js — Claude 版（Artifact 版）を artifact/dist に組み立てる（v1.1.0。docs/spec-claude-edition-mcp.md 8 章）
//
//   npm run artifact
//
// デスクトップ版の index.html をそのまま使い、次を加える:
//   - <title> を「CheckListMaker（Claude 版）v1.1.0」（版は package.json の version）にし、直後に <meta name="claude:search"> と、
//     パソコンのファイルを使う許可の宣言（claude-artifacts-manifest）を置く
//   - checklist-ops.js より前に recorder.js（キャプチャ撮影）・artifact-pdf.js（PDF に保存。v1.1.1）・data-files.js（保存の共用の処理）と artifact-boot.js（保存先をパソコンのファイルか Artifact の db にする・出力の代わり）を読み込む
//   - </body> の前に、DX-TaskManager から転記した部品（artifact/src/dxtm）と、［Claudeに指示する］の処理（PANEL）を読み込む
// Word・Excel の出力の部品（html-to-docx・exceljs）は esbuild でブラウザ用にまとめ、lib/clm-export.js にする。
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'artifact', 'src');
const OUT = path.join(ROOT, 'artifact', 'dist');
// 題（claude.ai の一覧・タブ・インストールしたアプリの名前）。版は package.json から入れる。
// Artifact を更新する時は、この題も渡す（版を上げた時に、Artifact の題が古い版のまま残らないように）
const VERSION = require(path.join(ROOT, 'package.json')).version;
const TITLE = `CheckListMaker（Claude 版）v${VERSION}`;
const SEARCH = '手順書・チェックリストを作成・編集するアプリ。議事メモなどの資料を Claude に渡して、手順の本文に反映できる。Word・Excel・html・JSON に出力できる。';
// アプリとしてインストールした画面で、パソコンのファイル（デスクトップ版と同じデータのフォルダ）を読み書きする許可（6.1）
const MANIFEST = '<script type="application/json" id="claude-artifacts-manifest">{"permissions": ["full-access"]}</script>';
// DX-TaskManager の部品は、この順で読み込む（後の部品が前の部品を使う）
const DXTM = [
  'attachment-zip.js', 'attachment-text.js', 'attachment-office.js', 'attachment-pdf.js',
  'attachment-reader.js', 'attachment-prompt.js', 'claude-call.js', 'claude-revise.js',
];

// ［Claudeに指示する］の処理。この順で読み込む（後の処理が前の処理を使う。docs/spec-ai-panel.md 8 章）
const PANEL = [
  'claude-memory.js', 'claude-dictionary.js', 'claude-learning.js', 'claude-records.js', 'claude-knowledge.js',
  'claude-range.js', 'claude-job.js', 'claude-changes.js', 'claude-approval.js', 'claude-protocol.js', 'claude-verify.js', 'claude-flow.js', 'claude-result-text.js',
  'claude-change-rows.js', 'claude-plans.js', 'claude-flow-plans.js', 'claude-flow-range.js', 'claude-flow-make.js', 'claude-review.js', 'claude-step-edit.js',
  'claude-images.js', 'claude-sandbox.js', 'claude-figure.js', 'claude-compose.js', 'claude-attachments.js', 'claude-panel-view.js', 'claude-compare.js', 'claude-cards.js', 'claude-requests.js', 'claude-copy.js', 'claude-examples.js', 'claude-flow-examples.js', 'claude-shortcuts.js',
  'claude-range-view.js', 'claude-knowledge-view.js', 'claude-knowledge-editor.js', 'claude-panel-plans.js', 'claude-panel-range.js', 'claude-panel-examples.js', 'claude-panel-shortcuts.js', 'claude-panel.js',
];

function replaceOnce(text, find, repl, label) {
  const i = text.indexOf(find);
  if (i < 0 || text.indexOf(find, i + find.length) >= 0) {
    throw new Error(`index.html の「${label}」が 1 か所に決まりません。build-artifact.js を index.html に合わせて直してください。`);
  }
  return text.slice(0, i) + repl + text.slice(i + find.length);
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function buildHtml() {
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  html = replaceOnce(html, '<title>CheckListMaker</title>',
    `<title>${TITLE}</title>\n  <meta name="claude:search" content="${escapeAttr(SEARCH)}" />\n  ${MANIFEST}`, 'title');
  html = replaceOnce(html, '<script src="checklist-ops.js"></script>',
    '<script src="recorder.js"></script>\n  <script src="artifact-pdf.js"></script>\n  <script src="data-files.js"></script>\n  <script src="artifact-boot.js"></script>\n  <script src="checklist-ops.js"></script>', 'checklist-ops.js の読み込み');
  const tail = DXTM.map((f) => `  <script src="dxtm/${f}"></script>`).concat(PANEL.map((f) => `  <script src="${f}"></script>`)).join('\n');
  // アプリ本体の </body> は最後の 1 つ（本体の中の文字列にも '</body>' がある）
  const at = html.lastIndexOf('</body>');
  if (at < 0) throw new Error('index.html に </body> がありません。');
  return html.slice(0, at) + tail + '\n' + html.slice(at);
}

async function buildExportLib() {
  const esbuild = require('esbuild');
  const lib = path.join(SRC, 'lib');
  await esbuild.build({
    entryPoints: [path.join(lib, 'export-entry.js')],
    outfile: path.join(OUT, 'lib', 'clm-export.js'),
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['chrome110'],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
    nodePaths: [path.join(ROOT, 'node_modules')],
    inject: [path.join(lib, 'node-globals.js')],
    define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' },
    alias: {
      events: 'events', util: 'util', path: 'path-browserify', stream: 'stream-browserify', url: 'url', punycode: 'punycode',
      crypto: path.join(lib, 'crypto-shim.js'),
      fs: path.join(lib, 'stub.js'), http: path.join(lib, 'stub.js'), https: path.join(lib, 'stub.js'), zlib: path.join(lib, 'stub.js'),
    },
  });
}

// Claude 版のキャプチャ撮影（docs/spec-claude-edition-mcp.md 11 章）。recorder-page.js と、デスクトップ版と同じ
// steptext.js・keys.js・zoomcrop.js をまとめ、Recorder.cs を文字列として埋め込む。
const recorderHash = (cs) => require('crypto').createHash('sha256').update(cs).digest('hex').slice(0, 16).toUpperCase();
async function buildRecorder(outfile = path.join(OUT, 'recorder.js')) {
  const esbuild = require('esbuild');
  await esbuild.build({
    entryPoints: [path.join(SRC, 'recorder', 'recorder-entry.js')],
    outfile,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['chrome110'],
    charset: 'utf8',
    legalComments: 'none',
    logLevel: 'warning',
    loader: { '.cs': 'text' },
    define: { CLM_RECORDER_HASH: JSON.stringify(recorderHash(fs.readFileSync(path.join(SRC, 'recorder', 'Recorder.cs')))) },
  });
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'dxtm'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'index.html'), buildHtml());
  for (const f of ['checklist-ops.js', 'data-files.js']) fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f));
  for (const f of ['artifact-pdf.js', 'artifact-boot.js', ...PANEL]) fs.copyFileSync(path.join(SRC, f), path.join(OUT, f));
  for (const f of DXTM) fs.copyFileSync(path.join(SRC, 'dxtm', f), path.join(OUT, 'dxtm', f));
  await buildExportLib();
  await buildRecorder();
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else files.push([path.relative(OUT, p).split(path.sep).join('/'), fs.statSync(p).size]);
    }
  })(OUT);
  console.log(`artifact/dist に ${files.length} 件のファイルを作成しました。題: ${TITLE}`);
  for (const [f, size] of files) console.log(`  ${f}  ${(size / 1024).toFixed(1)} KB`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message || e); process.exit(1); });
}

module.exports = { buildHtml, buildRecorder, recorderHash, DXTM, PANEL, TITLE, MANIFEST };
