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
