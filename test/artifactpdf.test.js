'use strict';
// Claude 版の［PDFに保存］（v1.1.1。docs/spec-claude-edition-mcp.md 7.1）の試験
//   - 印刷のページ（#print-root）と画面の CSS を 1 つの HTML にする
//   - Edge を画面に出さずに起動する引数・file: の URL・ページ範囲の読み取り
//   - 手順書の名称をファイル名にして保存し、作業用のフォルダを消す
//   - 使えない時（インストールしていない・Windows でない・Edge がない）の説明
// Edge と desktop は偽の窓口を使う。実物の Edge で PDF を作る確認は、開発の手元で別に行う（7.1）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const P = require('../artifact/src/artifact-pdf.js');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

function printDoc() {
  const dom = new JSDOM(`<!DOCTYPE html><html lang="ja" data-theme="dark"><head><style>@page { size: A4; margin: 15mm 25mm; }</style>
    <style id="print-page-style">@page { size: 210mm 297mm; }</style></head>
    <body class="has-thumbs"><div id="app">画面</div><div id="print-root"><div class="print-doc"><div class="print-page">手順 1</div></div></div></body></html>`);
  return dom.window.document;
}

// 偽の desktop。fs はメモリの上に置き、spawn は --print-to-pdf の場所に PDF を書いて終わる
function fakeDesktop({ platform = 'win32', edge = EDGE, exitCode = 0, writePdf = true } = {}) {
  const files = new Map();
  const calls = { spawn: [] };
  const listeners = () => ({ exit: [], error: [] });
  const desktop = {
    files,
    calls,
    os: {
      platform: async () => platform,
      tmpdir: async () => 'C:\\Users\\u\\AppData\\Local\\Temp\\',
      homedir: async () => 'C:\\Users\\u',
    },
    fs: {
      exists: async (p) => p === edge || [...files.keys()].some((k) => k === p || k.startsWith(p + '\\')),
      mkdir: async () => {},
      writeFile: async (p, data) => { files.set(p, data); },
      readFile: async (p) => { if (!files.has(p)) throw new Error('ENOENT: ' + p); return files.get(p); },
      rm: async (p) => { for (const k of [...files.keys()]) if (k === p || k.startsWith(p + '\\')) files.delete(k); },
    },
    childProcess: {
      spawn(exe, args) {
        calls.spawn.push({ exe, args });
        const on = listeners();
        const child = {
          stderr: { on() {} },
          on(ev, fn) { on[ev].push(fn); },
          kill: async () => {},
        };
        setTimeout(() => {
          const out = args.find((a) => a.startsWith('--print-to-pdf='));
          if (writePdf && out) files.set(out.slice('--print-to-pdf='.length), new Uint8Array([0x25, 0x50, 0x44, 0x46]));
          on.exit.forEach((fn) => fn(exitCode, null));
        }, 5);
        return child;
      },
    },
  };
  return desktop;
}

function saver(desktop, { doc = printDoc(), saved = [], pages = [] } = {}) {
  return P.create({
    getDesktop: () => desktop,
    needsApp: 'アプリとしてインストールしてください',
    download: async (filename, blob) => { saved.push({ filename, blob }); return { saved: true }; },
    fileName: (title, ext) => `${String(title).replace(/[\\/:*?"<>|]/g, '_')}.${ext}`,
    loadLib: async () => ({ pdfPages: async (bytes, from, to) => { pages.push([from, to]); return bytes; } }),
    doc,
  });
}

test('artifact-pdf: 印刷のページと画面の CSS を 1 つの HTML にする（画面の本体は入れない）', () => {
  const html = P.buildPrintHtml(printDoc(), '点検手順 <A&B>');
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<title>点検手順 &lt;A&amp;B&gt;<\/title>/);
  assert.match(html, /@page \{ size: A4; margin: 15mm 25mm; \}/);
  assert.match(html, /@page \{ size: 210mm 297mm; \}/, '用紙・向き・倍率の上書きも入れる');
  assert.match(html, /<div id="print-root">.*手順 1/s);
  assert.doesNotMatch(html, /画面/, '#app は入れない');
  assert.match(html, /<html lang="ja" data-theme="dark">/);
  assert.match(html, /<body class="has-thumbs">/);
});

test('artifact-pdf: 印刷のページが空の時は HTML を作らない', () => {
  const doc = printDoc();
  doc.getElementById('print-root').innerHTML = '';
  assert.equal(P.buildPrintHtml(doc, 't'), null);
});

test('artifact-pdf: file: の URL はドライブ名を残し、空白と日本語を符号化する', () => {
  assert.equal(P.fileUrl('C:\\Users\\山田 太郎\\Temp\\print.html'),
    'file:///C:/Users/%E5%B1%B1%E7%94%B0%20%E5%A4%AA%E9%83%8E/Temp/print.html');
});

test('artifact-pdf: ページ範囲は printToPDF と同じ形を読む', () => {
  assert.deepEqual(P.parsePageRange('2-5'), { from: 2, to: 5 });
  assert.deepEqual(P.parsePageRange('3-'), { from: 3, to: null });
  assert.deepEqual(P.parsePageRange('4'), { from: 4, to: 4 });
  assert.equal(P.parsePageRange(undefined), null);
  assert.equal(P.parsePageRange('abc'), null);
});

test('artifact-pdf: Edge を画面に出さずに起動し、手順書の名称をファイル名にして保存し、作業用のフォルダを消す', async () => {
  const desktop = fakeDesktop();
  const saved = [];
  const r = await saver(desktop, { saved }).savePdf({ title: '月次点検 手順書' });
  assert.deepEqual(r, { saved: true });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].filename, '月次点検 手順書.pdf');
  assert.equal(saved[0].blob.type, 'application/pdf');
  assert.equal(saved[0].blob.size, 4);
  const { exe, args } = desktop.calls.spawn[0];
  assert.equal(exe, EDGE);
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--no-pdf-header-footer'));
  const prof = args.find((a) => a.startsWith('--user-data-dir='));
  const out = args.find((a) => a.startsWith('--print-to-pdf='));
  assert.match(prof, /^--user-data-dir=C:\\Users\\u\\AppData\\Local\\Temp\\clm-pdf-[a-z0-9]+\\profile$/);
  assert.match(out, /\\print\.pdf$/);
  assert.match(args[args.length - 1], /^file:\/\/\/C:\/Users\/u\/AppData\/Local\/Temp\/clm-pdf-[a-z0-9]+\/print\.html$/);
  assert.equal(desktop.files.size, 0, 'HTML・PDF・一時プロファイルを消す');
});

test('artifact-pdf: ページ範囲がある時は、その範囲のページだけを残す', async () => {
  const pages = [];
  await saver(fakeDesktop(), { pages }).savePdf({ title: 't', pageRanges: '2-3' });
  await saver(fakeDesktop(), { pages }).savePdf({ title: 't', pageRanges: '4-' });
  await saver(fakeDesktop(), { pages }).savePdf({ title: 't' });
  assert.deepEqual(pages, [[2, 3], [4, null]]);
});

test('artifact-pdf: 使えない時は、理由を返す（保存しない）', async () => {
  const saved = [];
  const none = P.create({ getDesktop: () => null, needsApp: 'アプリとしてインストールしてください', download: async () => saved.push(1), fileName: (t) => t, loadLib: async () => ({}), doc: printDoc() });
  assert.deepEqual(await none.savePdf({ title: 't' }), { error: 'アプリとしてインストールしてください' });
  assert.deepEqual(await saver(fakeDesktop({ platform: 'darwin' }), { saved }).savePdf({ title: 't' }), { error: P.TEXT.needsWindows });
  assert.deepEqual(await saver(fakeDesktop({ edge: 'D:\\none.exe' }), { saved }).savePdf({ title: 't' }), { error: P.TEXT.noEdge });
  const failed = fakeDesktop({ exitCode: 1, writePdf: false });
  const r = await saver(failed, { saved }).savePdf({ title: 't' });
  assert.match(r.error, /PDF を作れませんでした（Edge の終了コード 1）/);
  assert.equal(failed.files.size, 0, '失敗した時も作業用のフォルダを消す');
  assert.equal(saved.length, 0);
});
