'use strict';
// 置換（v1.3.0）。仕様は docs/spec-replace.md。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor } = require('./harness');

const STORAGE_KEY = 'checklistmaker.v1';
const plain = (v) => JSON.parse(JSON.stringify(v));
const item = (id, text, more = {}) => Object.assign({ id, text, done: false, note: '', time: '', body: '', images: [] }, more);
const seed = () => [
  { id: 'c1', title: 'サーバー点検', type: 'template', createdAt: 1, updatedAt: 1, sections: [
    { id: 's1', title: 'サーバーの準備', items: [
      item('i1', 'サーバーを開き、サーバー名を見る', { note: '1行目\nサーバーは2行目', body: '<p>社内の<b>サー</b>バーに接続</p><p>Server と server</p>' }),
      item('i2', '［保存］(A+B) を押す'),
    ] },
  ] },
  { id: 'c2', title: '買い物', type: 'todo', createdAt: 1, updatedAt: 1, sections: [{ id: 't1', title: '', items: [item('j1', '電池', { note: '電池', body: '<p>電池</p>' })] }] },
];

async function boot(t, { id = 'c1', lists = seed() } = {}) {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify({ checklists: lists, settings: { theme: 'auto' } }) } });
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.document, win = app.window;
  win.location.hash = '#/c/' + id;
  await waitFor(() => doc.querySelector('#thumbs .tsb-card'), { label: '編集画面' });
  const $ = (s) => doc.querySelector(s), $$ = (s) => [...doc.querySelectorAll(s)];
  return {
    app, T, doc, win, $, $$,
    c: () => T.store.state.checklists.find((x) => x.id === id),
    input: (sel, v) => { $(sel).value = v; $(sel).dispatchEvent(new win.Event('input', { bubbles: true })); },
    check: (el, on) => { el.checked = on; el.dispatchEvent(new win.Event('change', { bubbles: true })); },
    key: (el, key, mods = {}) => el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods })),
    rows: () => $$('.rp-row:not(.rp-head)'),
    toast: () => $$('#toast-host .toast').pop(),
  };
}

test('replaceRanges — 入力した文字列どおりに探す', async (t) => {
  const { T } = await boot(t);
  const r = (...a) => plain(T.replaceRanges(...a));
  assert.deepEqual(r('サーバーとサーバー', 'サーバー'), [[0, 4], [5, 9]]);
  assert.deepEqual(r('ｻｰﾊﾞｰ', 'サーバー'), [], '全角と半角は区別する');
  assert.deepEqual(r('Server server', 'server'), [[7, 13]]);
  assert.deepEqual(r('Server server', 'server', false), [[0, 6], [7, 13]]);
  assert.deepEqual(r('aaa', 'aa'), [[0, 2]], '重ならない');
  assert.deepEqual(r('(A+B).*', '(A+B)'), [[0, 5]], '記号をそのまま探す');
  assert.deepEqual(r('a/b-c\\d', '-c\\'), [[3, 6]]);
  assert.deepEqual(r('abc', ''), []);
  assert.deepEqual(r('😀x', '\ud83d'), [], '文字の半分には該当しない');
});

test('本文の置換 — 装飾・表・改行を壊さない（replaceInBody）', async (t) => {
  const { T } = await boot(t);
  // 本文の全部の該当箇所を置き換える
  const run = (body, find, to) => {
    const c = { title: '', type: 'template', sections: [{ id: 's', title: '', items: [{ id: 'i', text: '', body }] }] };
    const hits = T.findReplacements(T.replaceTargets(c), find, true);
    return [hits.length, T.applyReplacements(c, hits, to).sections[0].items[0].body];
  };
  assert.deepEqual(run('<p>社内の<b>サー</b>バーに接続</p>', 'サーバー', 'PC'), [1, '<p>社内の<b>PC</b>に接続</p>'], '先頭の文字の装飾に合わせる');
  assert.deepEqual(run('<p>社内の<b>サー</b>バーに接続</p>', '社内のサーバー', 'PC'), [1, '<p>PCに接続</p>'], '空になった装飾を残さない');
  assert.deepEqual(run('<p>A<b><span style="color:#c00">B</span></b><i>C</i>D</p>', 'BC', 'x'), [1, '<p>A<b><span style="color: rgb(204, 0, 0);">x</span></b>D</p>']);
  assert.deepEqual(run('<p>あい</p><p>うえ</p>', 'いう', 'x')[0], 0, '段落をまたがない');
  assert.deepEqual(run('<p>あい<br>うえ</p>', 'いう', 'x')[0], 0, '改行をまたがない');
  assert.deepEqual(run('<ul><li>あ</li><li>い</li></ul>', 'あい', 'x')[0], 0);
  const table = (a, b) => `<table class="rb-table"><thead><tr><th>${a}</th></tr></thead><tbody><tr><td style="width: 80px;">${b}</td></tr></tbody></table>`;
  assert.deepEqual(run(table('値', '値と値'), '値', '金額'), [3, table('金額', '金額と金額')]);
  assert.deepEqual(run(table('値', '値'), '値', ''), [2, table('<br>', '<br>')], 'セルは残す');
  assert.deepEqual(run('<p>あ</p>', 'あ', ''), [1, ''], '文字がなくなった本文は空にする');
  assert.deepEqual(run('<p style="text-align: center;">p と style</p>', 'style', 'x'), [1, '<p style="text-align: center;">p と x</p>'], 'タグと属性は対象にしない');
  assert.deepEqual(run('<p>1 &lt; 2 &amp; 3</p>', '< 2 &', '<b>'), [1, '<p>1 &lt;b&gt; 3</p>'], 'HTML として扱わない');
  assert.deepEqual(run('<p>a&nbsp;b</p>', 'a b', 'c'), [1, '<p>c</p>'], '画面で空白に見える文字は、空白として探す');
  assert.deepEqual(run('<p>aXbXc</p>', 'X', 'XX'), [2, '<p>aXXbXXc</p>']);
  assert.deepEqual(run('<p>a</p>', 'a', '$& $1'), [1, '<p>$&amp; $1</p>'], '記号に特別な意味を持たせない');
});

test('対象の欄 — 題名・フェーズ名・手順の内容・本文・メモ。ToDo 型は、画面にない本文とメモを含めない', async (t) => {
  const { T } = await boot(t);
  const [a, b] = seed();
  assert.deepEqual(plain(T.replaceTargets(a).map((x) => x.where)), ['題名', 'フェーズ名', '手順 1 内容', '手順 1 本文', '手順 1 メモ', '手順 2 内容']);
  assert.deepEqual(plain(T.replaceTargets(b).map((x) => x.where)), ['題名', 'セクション名', '項目 1 内容']);
});

test('置換の窓 — 入力すると一覧がすぐ変わり、選んだ箇所だけを置き換える。元に戻す 1 回で戻る', async (t) => {
  const b = await boot(t);
  const btn = b.$('#topbar [data-action="replace"]');
  assert.equal(btn.textContent, '置換');
  assert.equal(btn.previousElementSibling, b.$('.tb-search'), '検索欄の右に置く');
  btn.click();
  const run = b.$('[data-rp="run"]');
  assert.equal(run.disabled, true, '検索する文字列が空');
  assert.equal(b.doc.activeElement, b.$('.rp-find'));

  b.input('.rp-find', 'ない言葉');
  assert.equal(run.disabled, true);
  assert.match(b.$('.rp-note').textContent, /該当する箇所はありません/);

  b.input('.rp-find', 'サーバー');
  assert.deepEqual(b.rows().map((r) => r.querySelector('.rp-where').textContent), ['題名', 'フェーズ名', '手順 1 内容', '手順 1 内容', '手順 1 本文', '手順 1 メモ']);
  assert.match(b.$('.rp-note').textContent, /空のため、選択した箇所の文字を削除します/);
  assert.equal(run.textContent, '6箇所を削除');

  b.input('.rp-to', 'PC<b>');
  assert.equal(b.$('.rp-note').hidden, true);
  const third = b.rows()[2];
  assert.equal(third.querySelector('del').textContent, 'サーバー');
  assert.equal(third.querySelector('.rp-after').textContent, 'PC<b>を開き、サーバー名を見る');
  assert.equal(b.rows()[5].querySelector('.rp-after').textContent, 'PC<b>は2行目', '該当した行だけを表示する');
  b.check(b.rows()[3].querySelector('input'), false);
  assert.equal(run.textContent, '5箇所を置換');
  b.input('.rp-to', 'PC');
  assert.equal(b.rows()[3].querySelector('input').checked, false, '置換後の文字列を変えても、選択は残る');
  b.check(b.rows()[0].querySelector('input'), false);
  b.$('[data-rp="none"]').click();
  assert.equal(run.disabled, true);
  b.$('[data-rp="all"]').click();
  b.check(b.rows()[3].querySelector('input'), false);

  const before = plain(b.c());
  run.click();
  assert.equal(b.$('.modal-overlay'), null);
  const c = b.c();
  assert.equal(c.title, 'PC点検');
  assert.equal(b.$('.title-input').value, 'PC点検');
  assert.equal(c.sections[0].title, 'PCの準備');
  assert.equal(c.sections[0].items[0].text, 'PCを開き、サーバー名を見る');
  assert.equal(c.sections[0].items[0].body, '<p>社内の<b>PC</b>に接続</p><p>Server と server</p>');
  assert.equal(c.sections[0].items[0].note, '1行目\nPCは2行目');
  assert.match(b.toast().textContent, /5箇所を置換しました/);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(plain(b.c()), before);
});

test('置換の窓 — 大文字と小文字の区別・検索欄の引き継ぎ・Ctrl+H・Esc・同じ文字列', async (t) => {
  const b = await boot(t);
  b.input('#tb-search', 'server');
  b.key(b.doc.body, 'h', { ctrlKey: true });
  assert.equal(b.$('.rp-find').value, 'server');
  assert.equal(b.doc.activeElement, b.$('.rp-to'));
  assert.equal(b.$('.rp-cs').checked, true, '既定は区別する');
  assert.equal(b.rows().length, 1);
  b.check(b.$('.rp-cs'), false);
  assert.equal(b.rows().length, 2);
  b.input('.rp-to', 'server');
  assert.equal(b.$('[data-rp="run"]').disabled, true);
  assert.match(b.$('.rp-note').textContent, /同じです/);
  b.key(b.doc.body, 'h', { ctrlKey: true });
  assert.equal(b.$$('.replace-dlg').length, 1, '窓を開いている間は重ねて開かない');
  b.$('.modal-overlay').dispatchEvent(new b.win.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.ok(b.$('.replace-dlg'), '背景では閉じない');
  b.key(b.$('.rp-to'), 'Escape');
  assert.equal(b.$('.replace-dlg'), null);
  assert.equal(b.T.store.canUndo(), false);
  b.win.location.hash = '#/';
  await waitFor(() => b.$('.home'));
  assert.equal(b.$('.tb-replace').hidden, true, 'ホーム画面では表示しない');
});

test('置換の窓 — 開いた後に手順書が変わった時は、置き換えずに探し直す', async (t) => {
  const b = await boot(t);
  b.$('[data-action="replace"]').click();
  b.input('.rp-find', 'サーバー');
  b.input('.rp-to', 'PC');
  b.T.store.commit((s) => { s.checklists[0].sections[0].items[0].text = 'サーバー'; });
  b.$('[data-rp="run"]').click();
  assert.equal(b.c().title, 'サーバー点検');
  assert.equal(b.rows().length, 5);
  assert.match(b.toast().textContent, /手順書が変更されたため/);
  b.$('[data-rp="run"]').click();
  assert.equal(b.c().sections[0].items[0].text, 'PC');
});
