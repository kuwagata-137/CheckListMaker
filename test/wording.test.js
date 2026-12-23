'use strict';
// 表示と用語の統一（v1.3.0。docs/spec-v1.3.0.md 4.1）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootApp } = require('./harness');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const WORD = /[ぁ-んァ-ヶ一-龠A-Za-z]/;
// 名称を表示しないと決めたボタン（docs/spec-v1.3.0.md 5 章）
const KEEP = /class="ocd-x"|rb-size-dd/;

test('記号だけのボタンがない', () => {
  for (const f of ['index.html', 'guide.html', 'gadget.html']) {
    const bad = [...read(f).matchAll(/<button\b(?:\$\{[^}]*\}|[^>`])*>([^<$]{0,6})<\/button>/g)]
      .filter((m) => !WORD.test(m[1]) && !KEEP.test(m[0])).map((m) => m[0]);
    assert.deepEqual(bad, [], f);
  }
  assert.doesNotMatch(read('artifact/src/claude-attachments.js'), /text: '×'/);
});

test('画面と出力の文言に「ステップ」「標準時間」が残っていない（コメントは除く）', () => {
  for (const f of ['index.html', 'guide.html', 'checklist-ops.js', 'mcp-server.js', 'xlsx-export.js']) {
    const lines = read(f).split('\n').map((l) => l.replace(/(^|[\s;,{}(])\/\/.*$/, '').replace(/\/\*.*?\*\/|<!--.*?-->/g, ''));
    assert.deepEqual(lines.filter((l) => /ステップ|標準時間/.test(l) && !/^\s*\*/.test(l)), [], f);
  }
});

test('CSV と Excel の列の見出しは、画面の欄名と同じ（ToDo 型はセクション・項目）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const a = T.M.createChecklist('template', 'A');
  const b = T.M.createChecklist('todo', 'B');
  const head = (c) => T.buildCsvText(c).replace(/^\uFEFF/, '').split('\r\n')[0];
  assert.equal(head(a), 'フェーズ,No,手順の内容,チェック,所要時間(分),メモ,本文');
  assert.equal(head(b), 'セクション,No,項目の内容,チェック,所要時間(分),メモ,本文');
  const cols = (c) => [...T.buildXlsxSheetData(c).columns].map((x) => x.header).join();
  assert.equal(cols(a), 'No,手順の内容,チェック,所要時間(分),メモ,本文');
  assert.equal(cols(b), 'No,項目の内容,チェック,所要時間(分),メモ,本文');
});

test('小窓へ送る内容に、型に合わせた呼び名を入れる', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  for (const [type, word] of [['template', '手順'], ['todo', '項目']]) {
    const c = T.M.createChecklist(type, 'A');
    c.sections[0].items.push(T.M.createItem('x'));
    assert.equal(T.guideStepPayload(c, T.playerSteps(c), 0, []).word, word);
  }
});

test('印刷プレビューの説明は、［説明を表示］を押した時だけ表示する', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const c = T.M.createChecklist('template', 'A');
  c.sections[0].items.push(T.M.createItem('x'));
  await T.openPrintPreview(c);
  const doc = app.window.document;
  const btn = doc.querySelector('[data-pp-help]');
  const help = doc.querySelector('.pp-help');
  assert.equal(help.hidden, true);
  assert.equal(doc.querySelector('.pp-over-hint').closest('.pp-help'), null, 'はみ出しの警告は、説明の中に入れない');
  btn.click();
  assert.equal(help.hidden, false);
  assert.equal(btn.textContent, '説明を隠す');
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  btn.click();
  assert.equal(help.hidden, true);
});
