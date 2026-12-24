'use strict';
// 表示と用語の統一（v1.3.0。docs/spec-v1.3.0.md 4.1）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootApp, waitFor } = require('./harness');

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
  const src = fs.readdirSync(path.join(ROOT, 'artifact/src')).filter((f) => f.endsWith('.js')).map((f) => `artifact/src/${f}`);
  for (const f of ['index.html', 'guide.html', 'main.js', 'checklist-ops.js', 'mcp-server.js', 'xlsx-export.js', 'マニュアル/作成ツール/manual-content.js', ...src]) {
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
  assert.equal(head(a), 'フェーズ,No,手順の内容,チェック,所要時間(分),メモ,本文,注意');
  assert.equal(head(b), 'セクション,No,項目の内容,チェック,所要時間(分),メモ,本文,注意');
  const cols = (c) => [...T.buildXlsxSheetData(c).columns].map((x) => x.header).join();
  assert.equal(cols(a), 'No,手順の内容,注意,チェック,所要時間(分),メモ,本文');
  assert.equal(cols(b), 'No,項目の内容,注意,チェック,所要時間(分),メモ,本文');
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

test('印刷プレビュー・作業のリセット・目次の用語は、型に合わせる', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.window.document;
  const todo = T.M.createChecklist('todo', 'A');
  todo.sections[0].items.push(T.M.createItem('x'));
  await T.openPrintPreview(todo);
  const text = doc.querySelector('.print-preview').textContent;
  assert.match(text, /項目の配置/);
  assert.doesNotMatch(text.replace(/手順書/g, ''), /手順/);
});

test('取り込み画面の用語は、取り込み先の型に合わせて切り替える', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.window.document;
  const ids = {};
  T.store.commit((s) => {
    s.checklists.length = 0;
    for (const type of ['template', 'todo']) {
      const c = T.M.createChecklist(type, type);
      c.sections[0].title = '';
      c.sections[0].items.push(T.M.createItem('x'));
      s.checklists.push(c);
      ids[type] = c.id;
    }
  });
  await T.openImportWizard({
    kind: 'files',
    load: async () => ({
      steps: [1, 2].map((n) => ({ text: '', shots: [{ seq: n, kind: 'file', image: `${n}.png`, zoomImage: null, choice: 'full', name: `${n}.png` }] })),
      defaultTitle: '画像', newListTitle: '画像の取り込み', headerHtml: '',
    }),
    read: async () => null, markImported() {}, openDir() {},
  });
  const sel = doc.querySelector('.iw-dest-select');
  const look = (id) => {
    sel.value = id;
    sel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
    doc.querySelector('[data-iw-mode="insert"]').click();
    const modal = doc.querySelector('.import-wiz');
    return { text: modal.textContent.replace(/手順書/g, ''), ph: modal.querySelector('.iw-text').placeholder, tip: modal.querySelector('[data-iw="merge"]').title };
  };
  const a = look(ids.todo);
  assert.doesNotMatch(a.text, /手順|フェーズ/);
  assert.match(a.text, /新しいセクションとして追加[\s\S]*既存のセクションに挿入[\s\S]*セクション 1/);
  assert.equal(a.ph, '項目の内容');
  assert.equal(a.tip, '上の項目と1つにまとめる');
  const b = look(ids.template);
  assert.doesNotMatch(b.text, /項目|セクション/);
  assert.match(b.text, /新しいフェーズとして追加[\s\S]*上の手順と統合|上の手順と統合[\s\S]*新しいフェーズとして追加/);
  assert.equal(b.ph, '手順の内容');
});

test('本文の表の操作ボタンは、セルに重ならない位置に表示し、押すと行と列が増減する', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { window } = app;
  const doc = window.document;
  let id;
  T.store.commit((s) => {
    const c = T.M.createChecklist('template', '表');
    const it = T.M.createItem('x');
    const row = (tag) => `<tr>${`<${tag}>a</${tag}>`.repeat(3)}</tr>`;
    it.body = `<table class="rb-table"><thead>${row('th')}</thead><tbody>${row('td').repeat(3)}</tbody></table>`;
    c.sections[0].items.push(it);
    s.checklists.push(c);
    id = c.id;
  });
  window.location.hash = `#/c/${id}`;
  const table = await waitFor(() => doc.querySelector('.rb-body table'), { label: '本文の表' });
  // 配置: 表の左上が (200, 200)、セルは幅 50・高さ 30
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
  const wire = () => {
    table.getBoundingClientRect = () => rect(200, 200, 50 * table.rows[0].children.length, 30 * table.rows.length);
    [...table.rows].forEach((r, i) => [...r.children].forEach((c, j) => { c.getBoundingClientRect = () => rect(200 + 50 * j, 200 + 30 * i, 50, 30); }));
  };
  const size = () => [table.rows.length, table.rows[0].children.length];
  const press = (row, col, fx, fy, act) => {
    wire();
    const cell = table.rows[row].children[col];
    cell.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 200 + 50 * (col + fx), clientY: 200 + 30 * (row + fy) }));
    const btn = doc.querySelector(`[data-rb-tctl="${act}"]`);
    assert.equal(btn.closest('#rb-tctl').hidden, false, act);
    assert.notEqual(btn.style.display, 'none', act);
    const left = parseFloat(btn.style.left), top = parseFloat(btn.style.top);
    assert.ok(left + (/row/.test(act) ? 42 : 76) <= 200 || top + 20 <= 200, `${act} はセルに重ならない（${left}, ${top}）`);
    btn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  };
  assert.deepEqual(size(), [4, 3]);
  press(2, 0, 0.3, 0.5, 'del-row');
  assert.deepEqual(size(), [3, 3]);
  press(1, 0, 0.3, 0.95, 'ins-row');
  assert.deepEqual(size(), [4, 3]);
  press(0, 1, 0.5, 0.5, 'del-col');
  assert.deepEqual(size(), [4, 2]);
  press(0, 0, 0.95, 0.5, 'ins-col');
  assert.deepEqual(size(), [4, 3]);
});

test('印刷の目次で、名前のないフェーズは手順一覧と同じ名前にする', () => {
  assert.doesNotMatch(read('index.html'), /（無題のセクション）/);
});

test('列の操作ボタンの場所（表の上の 26px）は、編集画面だけに空ける', () => {
  assert.match(read('index.html'), /\n  \[data-rb-edit\] table \{ margin-top: 26px; \}/);
});
