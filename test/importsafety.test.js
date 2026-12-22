'use strict';
// 外から来た手順書（JSON・HTML・共有リンク・保存ファイル）に細工があっても、画面でスクリプトが動かないこと（v1.2.0・計画外作業）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor, PX_JPEG } = require('./harness');

const STORAGE_KEY = 'checklistmaker.v1';
const BAD = '"><img src=x onerror="window.__hacked=1">';
const evil = () => ({
  id: 'c' + BAD, title: BAD, type: 'todo' + BAD, createdAt: 1, updatedAt: 1,
  coverPage: { enabled: true, logo: 'data:image/png;base64,AA' + BAD, accent: 'red' + BAD, preset: 'centered' + BAD, revisions: [{ id: BAD }] },
  sections: [{ id: 's' + BAD, title: BAD, items: [
    { id: 'i' + BAD, text: '検索語', body: '本文 検索語 ' + BAD, note: BAD, time: '3', done: false,
      images: [PX_JPEG, 'data:image/png;base64,AA' + BAD, PX_JPEG], imagesFull: [null, null, 'x' + BAD], imageEdits: [null, { v: 1 }, null] },
  ] }, null],
});
const attrs = (doc) => [...doc.querySelectorAll('#app img, #thumbs img, #search-pop img')].filter((e) => e.hasAttribute('onerror'));

test('保存ファイルの細工された値は、読み込む時に直して表示する', async (t) => {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify({ checklists: [evil(), null], settings: {} }) } });
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.document;
  assert.equal(T.store.state.checklists.length, 1);
  const c = T.store.state.checklists[0];
  const it = c.sections[0].items[0];
  for (const id of [c.id, c.sections[0].id, it.id, c.coverPage.revisions[0].id]) assert.match(id, /^[A-Za-z0-9_.:#~-]+$/);
  assert.equal(c.type, 'todo');
  assert.equal(c.coverPage.logo, '');
  assert.equal(it.images.length, 2, '細工された画像だけを外す');
  assert.equal(it.imageEdits.length, 2, '編集の元データの並びもそろえる');
  assert.deepEqual([...it.imagesFull], [null, null]);
  assert.deepEqual(attrs(doc), []);
  // 検索は本文の HTML から文字を取り出す
  const input = doc.querySelector('#tb-search');
  input.value = '検索語';
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }));
  assert.ok(doc.querySelector('.hit'));
  app.window.location.hash = '#/c/' + c.id;
  await waitFor(() => doc.querySelector('#thumbs .tsb-card'), { label: '編集画面' });
  assert.deepEqual(attrs(doc), []);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(app.window.__hacked, undefined);
});

test('JSON・HTML・共有リンクから取り込む値も直す。正しい値は変えない', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  await T.aiBridge.importText('a.json', JSON.stringify({ checklists: [evil()] }));
  assert.match(T.store.state.checklists[0].id, /^[A-Za-z0-9_.:#~-]+$/);
  const html = T.buildStandaloneHtml(evil());
  assert.match(T.parseChecklistFromHtml(html).sections[0].id, /^[A-Za-z0-9_.:#~-]+$/);
  const hash = '#share=' + Buffer.from(JSON.stringify(evil()), 'utf8').toString('base64');
  assert.match(T.readShareFromHash(hash).sections[0].items[0].id, /^[A-Za-z0-9_.:#~-]+$/);

  const good = { id: 'c-1', title: 'a', type: 'template', coverPage: { enabled: true, logo: PX_JPEG, accent: '#3b6ea5', preset: 'doc-header', revisions: [{ id: 'r1' }] },
    sections: [{ id: 's1', title: '', items: [{ id: 'i1', text: '', images: ['img:abc-1.jpg', PX_JPEG], imagesFull: ['img:f.png', null], imageEdits: [null, null] }] }] };
  assert.deepEqual(JSON.parse(JSON.stringify(T.tidyChecklist(JSON.parse(JSON.stringify(good))))), good);
});

test('本文の文字の取り出しは、画像を読み込まない文書で行う', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const spy = [];
  const orig = app.document.createElement.bind(app.document);
  app.document.createElement = (n) => { const e = orig(n); spy.push(e); return e; };
  assert.equal(T.htmlToPlainText('<p>一<b>二</b></p><ul><li>三</li></ul><img src=x onerror=1>'), '一二\n三');
  assert.deepEqual(spy, [], '画面の document に要素を作らない');
});

test('画像は data:image と img: だけを認め、外部の URL は外す', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const tidy = (it, more = {}) => T.tidyChecklist({ id: 'c', type: 'todo', sections: [{ id: 's', items: [{ id: 'i', ...it }] }], ...more });
  const bad = ['https://example.com/a.png', 'http://example.com/a.png', 'data:text/html,x', 'a.png', 1];
  for (const src of bad) assert.equal(tidy({ images: [src] }).sections[0].items[0].images.length, 0, String(src));
  const edits = [{ v: 1, base: 'https://example.com/a.png' }, { v: 1, strokes: 'https://example.com/b.png' }, { v: 1, base: 'img:b-1.jpg', strokes: PX_JPEG }, { v: 1, base: '' }];
  const it = tidy({ images: edits.map(() => PX_JPEG), imageEdits: edits }).sections[0].items[0];
  assert.deepEqual([...it.imageEdits].map(Boolean), [false, false, true, true]);
  assert.equal(it.images.length, 4, '貼った画像は残す');
  // 画像より多い編集の元データは、後から足した画像の元データとして使われるため、切り詰める
  const extra = tidy({ images: [PX_JPEG], imagesFull: [null, 'https://example.com/a.png'], imageEdits: [null, edits[0]] }).sections[0].items[0];
  assert.deepEqual([extra.imagesFull.length, extra.imageEdits.length], [1, 1]);
  const none = tidy({ images: 'x', imagesFull: ['https://example.com/a.png'], imageEdits: [edits[0]] }).sections[0].items[0];
  assert.deepEqual([none.images.length, none.imagesFull.length, none.imageEdits.length], [0, 0, 0]);
  assert.equal(tidy({}, { coverPage: { logo: 'https://example.com/a.png' } }).coverPage.logo, '');
});
