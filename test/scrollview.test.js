'use strict';
// 全件表示（v1.3.1）。すべての手順を、フェーズごとに続けて表示する。仕様は docs/spec-split-view.md 2.7。
// 位置・送り方・見える件数は、本物の Chromium で確かめる（scrollview.browser.test.js）
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor } = require('./harness');

const item = (id, text, more = {}) => ({ id, text, done: false, note: '', time: '', body: '', images: [], ...more });
const seed = () => [{ id: 'c1', title: '交通費を精算する手順', type: 'template', createdAt: 1, updatedAt: 1, sections: [
  { id: 's1', title: '準備', items: [item('i1', '領収書を用意する'), item('i2', '利用日を確認する')] },
  { id: 's2', title: '入力', items: [item('i3', '金額を入力する'), item('i4', '申請を押す')] }] }];

async function boot(t, settings = {}) {
  const app = bootApp({ localStorage: { 'checklistmaker.v1': JSON.stringify({ checklists: seed(), settings }) } });
  t.after(() => app.close());
  const T = await app.api();
  app.window.location.hash = '#/c/c1';
  await waitFor(() => app.document.querySelector('#thumbs .tsb-card'), { label: '編集画面' });
  const $ = (s) => app.document.querySelector(s);
  return {
    T, $, win: app.window,
    shown: () => [...app.document.querySelectorAll('#app .item')].filter((e) => app.window.getComputedStyle(e).display !== 'none').map((e) => e.dataset.item),
    ids: () => T.store.state.checklists[0].sections.map((s) => s.items.map((x) => x.id).join()).join('|'),
    press: (el) => el.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true })),
  };
}

test('全件表示 — 既定で、すべてのフェーズ名と手順を表示する。行を押しても、ほかの手順を隠さない', async (t) => {
  const b = await boot(t);
  assert.deepEqual(b.shown(), ['i1', 'i2', 'i3', 'i4']);
  b.$('#thumbs .tsb-card[data-item="i3"]').click();
  assert.deepEqual(b.shown(), ['i1', 'i2', 'i3', 'i4']);
  assert.ok(b.$('#app .item[data-item="i3"]').classList.contains('is-open'), '最後に使った手順の印');
});

test('全件表示 — ［1件表示］で 1 件だけにし、［全件表示］で戻す。設定に保存し、元に戻すの履歴には積まない', async (t) => {
  const b = await boot(t);
  b.$('#thumbs .tsb-card[data-item="i4"]').click();
  b.$('[data-action="view-one"]').click();
  assert.deepEqual(b.shown(), ['i4']);
  assert.equal(b.T.store.state.settings.detailOne, true);
  assert.equal(b.T.store.undoStack.length, 0);
  b.$('[data-action="view-all"]').click();
  assert.deepEqual(b.shown(), ['i1', 'i2', 'i3', 'i4']);
});

test('全件表示 — 手順の間・末尾と、フェーズの間・末尾の［＋］で、その位置に追加する', async (t) => {
  const b = await boot(t);
  b.press(b.$('.item-add[data-section="s1"][data-index="1"]'));
  let secs = b.T.store.state.checklists[0].sections;
  assert.deepEqual([...secs[0].items].map((x) => x.text), ['領収書を用意する', '', '利用日を確認する']);
  assert.equal(b.win.document.activeElement.dataset.item, secs[0].items[1].id, '追加した手順の欄へ移る');
  b.win.document.activeElement.blur();
  b.$('.sec-add[data-index="1"]').click();
  b.$('.sec-add-tail').click();
  secs = b.T.store.state.checklists[0].sections;
  assert.deepEqual([...secs].map((s) => s.title), ['準備', '', '入力', '']);
});

test('全件表示 — 手順のボタンは、複数を選択していても、ボタンがある手順だけに働く', async (t) => {
  const b = await boot(t);
  const ctrl = (id) => b.$(`#thumbs .tsb-card[data-item="${id}"]`).dispatchEvent(new b.win.MouseEvent('click', { bubbles: true, ctrlKey: true }));
  ctrl('i1'); ctrl('i2');
  b.$('#app .item[data-item="i4"] [data-action="delete-item"]').click();
  assert.equal(b.ids(), 'i1,i2|i3');
});

test('全件表示 — 表示中でない手順でも、フェーズの端の［上へ移動］で隣のフェーズへ移せる。文書の先頭と末尾は押せない', async (t) => {
  const b = await boot(t);
  const op = (id, a) => b.$(`#app .item[data-item="${id}"] [data-action="${a}"]`);
  assert.deepEqual([op('i1', 'move-item-up').disabled, op('i3', 'move-item-up').disabled, op('i4', 'move-item-down').disabled], [true, false, true]);
  b.press(op('i3', 'move-item-up'));
  assert.equal(b.ids(), 'i1,i2,i3|i4');
});

const names = (b) => b.T.store.state.checklists[0].sections.map((s) => s.items.map((x) => x.text || '（空）').join()).join('|');

test('全件表示 — 開いた直後の［手順を追加］［フェーズを追加］は最後に、手順を選んだ後はそのすぐ下に入れる', async (t) => {
  const b = await boot(t);
  b.$('[data-action="add-step-here"]').click();
  assert.equal(names(b), '領収書を用意する,利用日を確認する|金額を入力する,申請を押す,（空）');
  const c = await boot(t);
  c.$('[data-action="add-section-here"]').click();
  assert.deepEqual([...c.T.store.state.checklists[0].sections].map((s) => s.title), ['準備', '入力', '']);
  const d = await boot(t);
  d.$('.tsb-card[data-item="i1"]').click();
  d.$('[data-action="add-step-here"]').click();
  assert.equal(names(d), '領収書を用意する,（空）,利用日を確認する|金額を入力する,申請を押す');
});

test('全件表示 — サムネイルを押すと、内容の欄が入力先になる。1件表示では、一覧が入力先のまま', async (t) => {
  const b = await boot(t);
  b.$('.tsb-card[data-item="i3"]').click();
  assert.equal(b.win.document.activeElement, b.$('.item[data-item="i3"] .item-text'));
  const c = await boot(t, { detailOne: true });
  c.$('.tsb-card[data-item="i3"]').click();
  assert.equal(c.win.document.activeElement, c.$('#thumbs'));
});

test('手順一覧 — 既定で画像を表示する。隠した設定は、開き直しても残る', async (t) => {
  assert.ok((await boot(t)).$('#thumbs').classList.contains('with-images'));
  assert.ok(!(await boot(t, { thumbsImages: false })).$('#thumbs').classList.contains('with-images'));
});

test('手順一覧を閉じても、完了数・総所要時間を表示し、完了を付けると更新する', async (t) => {
  const b = await boot(t);
  b.$('[data-action="toggle-thumbs"]').click();
  const text = () => b.$('.detail-progress').textContent;
  assert.notEqual(b.win.getComputedStyle(b.$('.detail-progress')).display, 'none');
  assert.match(text(), /^0 \/ 4 完了/);
  b.$('.item[data-item="i2"] .detail-done input').click();
  assert.match(text(), /^1 \/ 4 完了/);
});

test('PDF の保存 — 終わると自動で開く。文字の入力中と、ほかのアプリを使っている間は、通知の［開く］だけにする', async (t) => {
  for (const [name, typing, focus, opened] of [['何も入力していない時', false, true, 1], ['入力中', true, true, 0], ['ほかのアプリを使っている時', false, false, 0]]) {
    const b = await boot(t);
    let n = 0;
    b.win.saveAPI = { choose: async () => ({ ticket: 't' }), open: async () => { n++; return {}; }, drop: async () => {} };
    b.win.printAPI = { savePdf: async () => ({ saved: true, name: '手順.pdf', ticket: 't' }) };
    b.win.document.hasFocus = () => focus;
    b.win.CLMInput.owned = () => typing;
    await b.T.exportFile('pdf', 'PDF', '手順', () => b.win.printAPI.savePdf());
    assert.equal(n, opened, name);
    assert.ok([...b.win.document.querySelectorAll('.toast button')].some((x) => x.textContent === '開く'), `${name}: 通知の［開く］`);
    await b.T.exportFile('xlsx', 'Excel', '手順', () => b.win.printAPI.savePdf());
    assert.equal(n, opened, `${name}: Excel は、今までどおり自動で開かない`);
  }
});
