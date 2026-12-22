'use strict';
// ホーム画面の一覧に、作成日と最終更新日を表示する（v1.1.1。ユーザー指示 2026-12-21「ホーム画面の一覧では、作成日と最終更新日を記載するようにしてほしい」）
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor } = require('./harness');

const day = (y, m, d) => new Date(y, m - 1, d, 10, 0, 0).getTime();

test('ホーム画面の一覧: カードに作成日と最終更新日を表示する。日時がない古いデータは「—」', async () => {
  const state = {
    checklists: [
      { id: 'a', title: '月次点検', type: 'template', sections: [{ id: 's', title: '', items: [] }], createdAt: day(2026, 3, 5), updatedAt: day(2026, 12, 21) },
      { id: 'b', title: '古い手順書', type: 'todo', sections: [{ id: 't', title: '', items: [] }] },
    ],
    settings: { theme: 'auto' },
  };
  const app = bootApp({ localStorage: { 'checklistmaker.v1': JSON.stringify(state) } });
  const T = await app.api();
  assert.equal(T.store.state.checklists.length, 2);
  const d = app.document;
  const card = await waitFor(() => d.querySelector('.card[data-id="a"] .card-dates'), { label: 'カード' });
  assert.deepEqual([...card.children].map((e) => e.textContent), ['作成日 2026/03/05', '最終更新日 2026/12/21']);
  const old = d.querySelector('.card[data-id="b"] .card-dates');
  assert.deepEqual([...old.children].map((e) => e.textContent), ['作成日 —', '最終更新日 —']);
  app.close();
});

test('ホーム画面の一覧: 左上から作成日の新しい順に並べる（作成日がないものは最後。保存する順は変えない）', async () => {
  const mk = (id, created) => ({ id, title: id, type: 'todo', sections: [{ id: 's' + id, title: '', items: [] }], ...(created ? { createdAt: created, updatedAt: created } : {}) });
  const state = { checklists: [mk('new', day(2026, 12, 1)), mk('old', day(2025, 1, 10)), mk('none'), mk('mid', day(2026, 5, 20))], settings: { theme: 'auto' } };
  const app = bootApp({ localStorage: { 'checklistmaker.v1': JSON.stringify(state) } });
  const T = await app.api();
  const d = app.document;
  await waitFor(() => d.querySelectorAll('.card').length === 4, { label: 'カード' });
  assert.deepEqual([...d.querySelectorAll('.card')].map((c) => c.dataset.id), ['new', 'mid', 'old', 'none']);
  assert.equal(T.store.state.checklists.map((c) => c.id).join(','), 'new,old,none,mid', '保存している順序は変えない');
  app.close();
});

test('ホーム画面の一覧: ［並び順］で、作成日・最終更新日・名前の昇順と降順に並べ替え、設定に残す', async () => {
  const mk = (id, title, created, updated) => ({ id, title, type: 'todo', sections: [{ id: 's' + id, title: '', items: [] }],
    ...(created ? { createdAt: created } : {}), ...(updated ? { updatedAt: updated } : {}) });
  const state = { checklists: [
    mk('a', '請求書の確認', day(2026, 1, 1), day(2026, 12, 20)),
    mk('b', '月次点検', day(2026, 6, 1), day(2026, 7, 1)),
    mk('c', '交通費精算', day(2025, 3, 1), day(2026, 9, 1)),
    mk('d', '古い手順書'),
  ], settings: { theme: 'auto' } };
  const app = bootApp({ localStorage: { 'checklistmaker.v1': JSON.stringify(state) } });
  const T = await app.api();
  const d = app.document;
  const order = () => [...d.querySelectorAll('.card')].map((c) => c.dataset.id).join(',');
  const pick = async (key) => {
    const sel = d.querySelector('[data-home-sort]');
    sel.value = key;
    sel.dispatchEvent(new app.window.Event('change', { bubbles: true }));
    await waitFor(() => d.querySelector('[data-home-sort]').value === key, { label: key });
  };
  await waitFor(() => d.querySelectorAll('.card').length === 4, { label: 'カード' });
  const sel = d.querySelector('[data-home-sort]');
  assert.deepEqual([...sel.options].map((o) => o.textContent),
    ['作成日（新しい順）', '作成日（古い順）', '最終更新日（新しい順）', '最終更新日（古い順）', '名前（昇順）', '名前（降順）']);
  assert.equal(sel.value, 'created-desc', '既定は作成日の新しい順');
  assert.equal(order(), 'b,a,c,d');
  await pick('created-asc');
  assert.equal(order(), 'c,a,b,d', '日付がないものは、古い順でも最後');
  await pick('updated-desc');
  assert.equal(order(), 'a,c,b,d');
  await pick('updated-asc');
  assert.equal(order(), 'b,c,a,d');
  await pick('title-asc');
  assert.equal(order(), [...'abcd'].map((id) => ({ id, t: state.checklists.find((c) => c.id === id).title }))
    .sort((x, y) => x.t.localeCompare(y.t, 'ja', { numeric: true })).map((x) => x.id).join(','));
  await pick('title-desc');
  assert.equal(order().split(',').reverse().join(','), [...'abcd'].map((id) => ({ id, t: state.checklists.find((c) => c.id === id).title }))
    .sort((x, y) => x.t.localeCompare(y.t, 'ja', { numeric: true })).map((x) => x.id).join(','));
  assert.equal(T.store.state.settings.homeSort, 'title-desc', '設定に残す');
  assert.equal(T.store.undoStack.length, 0, '元に戻すの履歴には積まない');
  assert.equal(T.store.state.checklists.map((c) => c.id).join(','), 'a,b,c,d', '保存している順序は変えない');
  app.close();
});
