'use strict';
// 読み込むファイルが、配布する物に入っていることの試験。入れ忘れると、開発中は動き、配布した物だけが動かない。
//   - インストーラ: package.json の build.files
//   - Claude 版: tools/build-artifact.js が artifact/dist に写すファイル
// 部品を加えた時に一覧を直さなくて済むよう、読み込む側のプログラムからたどる
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildHtml, DXTM, PANEL } = require('../tools/build-artifact');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
// プログラムか画面のファイルが読み込む、自作のファイル（リポジトリの直下からの相対パス）
function usesOf(file, src) {
  const dir = path.posix.dirname(file);
  const found = file.endsWith('.html')
    ? [...src.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)="([^":#$]+)"/g), ...src.matchAll(/'(vendor\/[\w./-]+)'/g)].map((m) => m[1])
    : [...src.matchAll(/require\('(\.{1,2}\/[^']+)'\)/g), ...src.matchAll(/path\.join\(__dirname, '([\w./-]+\.(?:js|html))'\)/g), ...src.matchAll(/\.loadFile\('([^']+)'/g)].map((m) => m[1]);
  return found.map((x) => path.posix.join(dir, x)).map((x) => (path.extname(x) ? x : `${x}.js`));
}
function reach(start) {
  const seen = new Map([[start, '']]);
  for (const [file] of seen) if (/\.(js|html)$/.test(file) && !file.startsWith('vendor/')) for (const x of usesOf(file, read(file))) if (!seen.has(x)) seen.set(x, file);
  return seen;
}
const missing = (files) => [...reach('main.js')].filter(([f]) => !files.includes(f)).map(([f, by]) => `${f}（${by} が読み込む）`);

test('インストーラ: デスクトップ版が読み込む自作のファイルは、すべて package.json の build.files に入っている', () => {
  const { files } = require('../package.json').build;
  const seen = [...reach('main.js').keys()];
  for (const f of ['preload.js', 'storage.js', 'capture-host.js', 'mcp-server.js', 'index.html', 'gadget.html', 'guide.html', 'checklist-ops.js', 'vendor/pdfjs/pdf.min.js']) assert.ok(seen.includes(f), `${f} をたどれる`);
  assert.deepEqual(missing(files), []);
  assert.deepEqual(files.filter((f) => !fs.existsSync(path.join(ROOT, f))), [], '一覧のファイルがある');
  // 一覧から 1 つ外すと、見つけられる
  for (const f of ['storage.js', 'preclick-frames.js', 'checklist-ops.js']) assert.equal(missing(files.filter((x) => x !== f)).length, 1, f);
});

test('Claude 版: 画面が読み込むファイルは、すべて artifact/dist に写す。artifact/src の部品は、すべて画面が読み込む', () => {
  const loaded = [...buildHtml().matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  const build = read('tools/build-artifact.js');
  // リポジトリの直下から写すファイル
  const root = build.split('\n').filter((l) => /copyFileSync\(path\.join\(ROOT/.test(l)).flatMap((l) => [...l.matchAll(/'([\w-]+\.js)'/g)].map((m) => m[1]));
  const copied = new Set([...root, 'artifact-pdf.js', 'artifact-boot.js', 'recorder.js', ...PANEL, ...DXTM.map((f) => `dxtm/${f}`)]);
  assert.deepEqual(loaded.filter((f) => !copied.has(f)), []);
  assert.deepEqual(root.filter((f) => !loaded.includes(f)), [], '写したファイルを、画面が読み込む');
  for (const f of ['claude-sandbox.js', 'claude-figure.js', 'claude-compose.js']) assert.ok(loaded.includes(f), f);
  const parts = ['', 'dxtm/'].flatMap((d) => fs.readdirSync(path.join(ROOT, 'artifact', 'src', d)).filter((f) => f.endsWith('.js')).map((f) => d + f));
  assert.deepEqual(parts.filter((f) => !loaded.includes(f)), [], '組み立ての一覧（PANEL）に入れ忘れた部品');
});
