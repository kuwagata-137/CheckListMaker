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
  assert.equal(b.$('.rp-note').textContent, '置換後の文字列を入力してください。');
  assert.equal(run.disabled, true);
  assert.equal(run.textContent, '置換');
  assert.equal(b.rows()[0].querySelector('.rp-after').textContent, '（未入力）');
  assert.equal(b.$('.rp-scope').textContent, '画像の中の文字は、置換の対象外です。');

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

test('置換の窓 — 文字を消す時は［検索した文字列を削除する］を選ぶ', async (t) => {
  const b = await boot(t);
  b.$('[data-action="replace"]').click();
  b.input('.rp-find', 'サーバー');
  b.input('.rp-to', 'サーバー');
  b.check(b.$('.rp-del'), true);
  const run = b.$('[data-rp="run"]');
  assert.equal(b.$('.rp-to').disabled, true);
  assert.equal(run.textContent, '6箇所を削除');
  assert.equal(b.$('.rp-note').textContent, '選択した箇所の文字列を削除します。');
  assert.equal(b.rows()[0].querySelector('.rp-after').textContent, '点検');
  b.check(b.$('.rp-del'), false);
  assert.equal(run.disabled, true, '同じ文字列');
  b.check(b.$('.rp-del'), true);
  run.click();
  assert.equal(b.c().title, '点検');
  assert.match(b.toast().textContent, /6箇所を削除しました/);
});

test('置換 — 表紙の文字の欄を対象にする。改訂履歴と、無効にした表紙は対象にしない', async (t) => {
  const lists = seed();
  const cover = { enabled: true, preset: 'centered', accent: '#3b6ea5', title: '<b>総務</b>部の手順', subtitle: '総務部', author: '<span style="font-size: 20px;">総務部</span>',
    version: '総務部 第1版', docNumber: '総務部-01', date: '2026-01-01', logo: '', revisions: [{ version: '1', date: '', author: '総務部', note: '総務部で作成' }] };
  lists[0].coverPage = cover;
  const b = await boot(t, { lists });
  b.$('[data-action="replace"]').click();
  assert.equal(b.$('.rp-scope').textContent, '表紙の改訂履歴と、画像の中の文字は、置換の対象外です。');
  b.input('.rp-find', '総務部');
  b.input('.rp-to', '管理部');
  assert.deepEqual(b.rows().map((r) => r.querySelector('.rp-where').textContent),
    ['表紙 タイトル', '表紙 サブタイトル・説明', '表紙 作成者・組織名', '表紙 バージョン / 版数', '表紙 文書番号']);
  const before = plain(b.c());
  b.$('[data-rp="run"]').click();
  const c = b.c().coverPage;
  assert.deepEqual([c.title, c.subtitle, c.author, c.version, c.docNumber],
    ['<b>管理部</b>の手順', '管理部', '<span style="font-size: 20px;">管理部</span>', '管理部 第1版', '管理部-01']);
  assert.deepEqual(plain(c.revisions), before.coverPage.revisions);
  assert.match(b.$('.cover-card .cover').textContent, /管理部の手順/, '表紙の表示も変わる');
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(plain(b.c()), before);
  // 場所の名前が、表紙の編集画面の欄名と同じ
  b.$('[data-action="cover"]').click();
  assert.deepEqual(b.$$('.cover-editor [data-rb-cover]').map((x) => x.dataset.placeholder), ['タイトル（大見出し）', 'サブタイトル・説明', '作成者・組織名', 'バージョン / 版数', '文書番号（任意）']);

  const off = { ...plain(b.c()), coverPage: { ...cover, enabled: false } };
  assert.ok(!b.T.replaceTargets(off).some((x) => x.field === 'cover'));
});

test('置換の窓 — 全角・半角だけが違う文字列の数を、該当があっても知らせる', async (t) => {
  const lists = seed();
  Object.assign(lists[0].sections[0].items[1], { text: 'PC と ＰＣ と pc', note: 'ﾃﾞｰﾀとデータ', body: '<p>Ｐ<b>Ｃ</b>①</p>' });
  const b = await boot(t, { lists });
  b.$('[data-action="replace"]').click();
  const width = () => (b.$('.rp-width').hidden ? '' : b.$('.rp-width').textContent);
  b.input('.rp-find', 'PC');
  assert.equal(b.rows().length, 1);
  assert.equal(width(), '全角・半角が違う文字列が、ほかに 2箇所あります。その文字列でもう一度検索してください。');
  b.input('.rp-find', 'データ');
  assert.equal(width(), '全角・半角が違う文字列が、ほかに 1箇所あります。その文字列でもう一度検索してください。', '濁点の付いた半角カナ');
  b.input('.rp-find', 'ﾃﾞｰﾀ');
  assert.equal(b.rows().length, 1);
  assert.match(width(), /1箇所/);
  b.input('.rp-find', '1');
  assert.equal(width(), '', '「①」は、全角・半角の違いとして数えない（メモの 1行目 は i1 の該当箇所）');
  b.input('.rp-find', '');
  assert.equal(width(), '');
});

test('置換 — 改行しない空白（U+00A0）を、普通の空白として探す。置き換えない部分は元のまま残す', async (t) => {
  const N = '\u00a0';
  const lists = seed();
  Object.assign(lists[0], { title: `A${N}B と C${N}D`, coverPage: { enabled: true, preset: 'centered', accent: '#3b6ea5', title: '', subtitle: '', author: `A${N}B${N}課`, version: '', docNumber: '', date: '', logo: '', revisions: [] } });
  Object.assign(lists[0].sections[0], { title: `A${N}B${N}`, items: [item('i1', `${N}A${N}B`, { note: `A B と${N}E`, body: `<p>A${N}B${N}F</p>` })] });
  const b = await boot(t, { lists });
  const run = (find) => { const targets = b.T.replaceTargets(b.c()); return b.T.findReplacements(targets, find, true); };
  assert.equal(run('A B').length, 6);
  assert.equal(run(`A${N}B`).length, 6, '検索する文字列に入っていても同じ');
  assert.equal(b.T.countWidthVariants(b.T.replaceTargets(b.c()), 'Ａ Ｂ', true, []), 6, '全角・半角の違いを数える時も同じ');
  b.T.store.commit((s) => { const c = s.checklists[0]; b.T.applyReplacements(c, b.T.findReplacements(b.T.replaceTargets(c), 'A B', true), 'X'); });
  const c = b.c(), it = c.sections[0].items[0];
  assert.deepEqual([c.title, c.sections[0].title, it.text, it.note, it.body, c.coverPage.author],
    [`X と C${N}D`, `X${N}`, `${N}X`, `X と${N}E`, '<p>X&nbsp;F</p>', 'X&nbsp;課']);
});
