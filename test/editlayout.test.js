'use strict';
// 編集画面の画像の横並び（4-1・4-2）と、手順書が 0 冊の時の案内（4-7）。v1.3.0。
// 仕様は docs/spec-split-view.md 2.5・3 章と docs/spec-v1.3.0.md 4.4。
// 実際の幅・位置・表のはみ出しは jsdom では確かめられないため、Playwright と、画面に表示しない Electron 31 で確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, PX_JPEG, bootApp, waitFor } = require('./harness');
const { fakeClaude, bootArtifact } = require('./artifact-harness');

const KEY = 'checklistmaker.v1';
const item = (id, more = {}) => Object.assign({ id, text: id, done: false, note: '', time: '', body: '', images: [] }, more);
const seed = () => [
  { id: 'c1', title: '交通費を精算する手順', type: 'template', createdAt: 1, updatedAt: 1, sections: [{ id: 's1', title: '準備', items: [item('i1', { images: [PX_JPEG], body: '<p>説明</p>' }), item('i2')] }] },
  { id: 'c2', title: '買い物', type: 'todo', createdAt: 2, updatedAt: 2, sections: [{ id: 't1', title: '', items: [item('j1', { images: [PX_JPEG] })] }] },
];
async function boot(t, { lists = [], id = null, ...opts } = {}) {
  const app = bootApp({ localStorage: { [KEY]: JSON.stringify({ checklists: lists, settings: { theme: 'auto' } }) }, ...opts });
  t.after(() => app.close());
  const T = await app.api();
  const $ = (s) => app.document.querySelector(s);
  if (id) app.window.location.hash = '#/c/' + id;
  await waitFor(() => $(id ? '.item.is-open' : '.home'), { label: '画面' });
  return { app, T, $, win: app.window, all: (s) => [...app.document.querySelectorAll(s)] };
}
const ways = (b) => b.all('.first-ways button').map((x) => x.querySelector('strong').textContent);
const recorder = (log = {}) => ({
  onState: (fn) => { log.state = fn; }, onDone: () => {}, startRecording: (name) => { log.name = name; }, stopRecording: () => {}, listSessions: async () => [],
});
const files = (result, log = {}) => (w) => {
  w.fileAPI = { available: true, pickImages: async () => { log.picked = (log.picked || 0) + 1; return result; }, readPickedImage: async () => PX_JPEG };
};

// ---- 4-1・4-2 画像の横並び ----
test('手順詳細 — 文章の欄と画像を、分けた 2 つの欄に入れる。ToDo 型も同じ', async (t) => {
  const b = await boot(t, { lists: seed(), id: 'c1' });
  const cols = (id) => [...b.$(`.item[data-item="${id}"] > .detail-cols`).children];
  const [texts, images] = cols('i1');
  assert.deepEqual([texts.className, images.className], ['detail-texts', 'detail-images']);
  for (const s of ['.item-text', '.step-time-input', '.rb-body', '.step-note-input']) assert.ok(texts.querySelector(s), s);
  assert.ok(images.querySelector('.item-images .thumb') && images.querySelector('.add-image'));
  assert.equal(b.$('.item[data-item="i1"] .detail-bar').parentElement, b.$('.item[data-item="i1"]'), '番号とボタンの列は、2 つの欄の上に全幅で置く');

  b.win.location.hash = '#/c/c2';
  await waitFor(() => b.$('.item[data-item="j1"]'));
  assert.ok(cols('j1')[0].querySelector('.item-text') && cols('j1')[1].querySelector('.thumb'));
});

test('手順詳細 — 画像がない時だけ、画像を追加する欄の説明を付ける', async (t) => {
  const b = await boot(t, { lists: seed(), id: 'c1' });
  const box = (id) => b.$(`.item[data-item="${id}"] .item-images`);
  assert.ok(!box('i1').classList.contains('no-images') && !box('i1').querySelector('.img-hint'));
  assert.ok(box('i2').classList.contains('no-images') && box('i2').querySelector('.add-image'));
  assert.match(box('i2').querySelector('.img-hint').textContent, /ドラッグ.*Ctrl\+V/);
});

test('手順詳細 — 並べ方は、窓の幅ではなく手順詳細の幅（1100px 以上）で決める', () => {
  const css = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').split('</style>')[0];
  assert.match(css, /\.editor \{ container: detail \/ inline-size; \}/);
  const wide = css.slice(css.indexOf('@container detail (min-width: 1100px)'));
  assert.match(wide.slice(0, 700), /\.detail-cols \{ display: grid; grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1\.05fr\)/);
  assert.match(css, /\.item \.rb-body \{ overflow-x: auto; \}/, '収まらない表は、欄の中で送る');
});

test('手順詳細 — 幅が変わった時に描き直さず、入力中の欄を画面の同じ高さに残す', async (t) => {
  let resize = null, width = 900, top = 300;
  const watched = [], moved = [], frames = [];
  const b = await boot(t, { lists: seed(), id: 'c1', setup(w) {
    w.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe(el) { if (el.closest('.editor')) { resize = this.fn; watched.push(el.className); } } disconnect() {} };
    w.requestAnimationFrame = (fn) => frames.push(fn);
    w.scrollBy = (o) => moved.push(o.top);
    w.scrollTo = () => {};
    Object.defineProperty(w.HTMLElement.prototype, 'offsetWidth', { get: () => width });
    Object.defineProperty(w.HTMLElement.prototype, 'offsetHeight', { get: () => 240 });
    w.Element.prototype.getClientRects = () => [{}];
    w.Element.prototype.getBoundingClientRect = function () {
      if (this.id === 'topbar') return { top: 0, bottom: 100, left: 0, right: 900, width: 900, height: 100 };
      const h = this.style && this.style.height === '100px' ? 100 : 30; // 100px は、表示ズームを測る箱
      return { top, bottom: top + h, left: 0, right: 500, width: 500, height: h };
    };
  } });
  const flush = () => { while (frames.length) frames.shift()(); };
  const fire = (target) => resize([{ target }]);
  assert.ok(watched.some((c) => c.startsWith('editor')) && watched.includes('detail-texts') && watched.includes('detail-images'));
  const texts = b.$('.item.is-open .detail-texts');
  fire(texts);
  assert.equal(texts.style.getPropertyValue('--col-h'), '240px');

  fire(b.$('.editor'));
  const note = b.$('.item.is-open .step-note-input');
  note.focus();
  note.value = '入力の途中';
  note.setSelectionRange(2, 4);
  Object.defineProperty(b.win, 'scrollY', { value: 500, configurable: true });
  flush();
  width = 1200; top = 180; // 横に並び、欄が 120px 上へ動いた
  fire(b.$('.editor'));
  assert.deepEqual(moved, [-120]);
  assert.equal(b.$('.item.is-open .step-note-input'), note, '同じ要素のまま');
  assert.deepEqual([b.app.document.activeElement === note, note.value, note.selectionStart, note.selectionEnd], [true, '入力の途中', 2, 4]);

  fire(b.$('.editor'));
  assert.equal(moved.length, 1, '幅が同じ時は動かさない');

  Object.defineProperty(b.win, 'scrollY', { value: 0, configurable: true });
  flush(); b.app.document.dispatchEvent(new b.win.Event('selectionchange')); flush();
  width = 900; top = 320;
  fire(b.$('.editor'));
  assert.equal(moved.length, 1, 'ページの先頭を表示していて、入力中の欄が見えている時は、先頭のままにする');
});

test('本文の表 — 欄の中で横に送った表では、見えている範囲の端に操作ボタンを表示する', async (t) => {
  const lists = seed();
  lists[0].sections[0].items[0].body = '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>c</td><td>d</td></tr></tbody></table>';
  const b = await boot(t, { lists, id: 'c1' });
  const rect = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height });
  const body = b.$('.item[data-item="i1"] .rb-body'), table = body.querySelector('table'), cell = table.querySelector('td');
  Object.defineProperty(body, 'scrollWidth', { value: 900 });
  Object.defineProperty(body, 'clientWidth', { value: 400 });
  body.getBoundingClientRect = rect(200, 100, 400, 120);
  table.getBoundingClientRect = rect(-50, 130, 900, 60); // 左へ 250px 送った
  cell.getBoundingClientRect = rect(-50, 160, 450, 30);
  cell.dispatchEvent(new b.win.MouseEvent('mousemove', { bubbles: true, clientX: 220, clientY: 175 }));
  const btn = b.$('[data-rb-tctl="del-row"]');
  assert.equal(b.$('#rb-tctl').hidden, false);
  assert.notEqual(btn.style.display, 'none');
  assert.equal(btn.style.left, '132px', '欄の左の端（210px）の外側');
});

// ---- 4-7 手順書が 0 冊の時の案内 ----
test('最初の画面 — 0 冊の時に、使える作り方だけとインポートの案内を表示する', async (t) => {
  const pc = await boot(t, { recorder: recorder(), setup: files({ files: [] }) });
  assert.deepEqual(ways(pc), ['キャプチャ撮影から作成', '画像から作成', '空の手順書を作成']);
  assert.match(pc.$('.first-guide').textContent, /作り方を選んでください。/);
  assert.match(pc.$('.first-guide').textContent, /ほかのパソコンで作った手順書は、右上の［インポート］で読み込めます。/);
  assert.equal(pc.$('.home-types'), null, '種類の欄と一覧は表示しない');
  assert.ok(pc.$('.home-actions [data-action="import"]'));

  assert.deepEqual(ways(await boot(t, { setup: files({ files: [] }) })), ['画像から作成', '空の手順書を作成'], '録画に対応しない環境');
  const web = await boot(t);
  assert.deepEqual(ways(web), ['空の手順書を作成'], '単体のブラウザ');
  assert.doesNotMatch(web.$('.first-guide').textContent, /作り方を選んでください/, '1 つだけの時は、選ぶように書かない');
});

test('最初の画面 — Claude 版で、キャプチャ撮影と画像の選択を使えない時は、空の手順書を作成だけを表示する', async (t) => {
  const app = bootArtifact(fakeClaude());
  t.after(() => app.close());
  await app.api();
  await waitFor(() => app.document.querySelector('.first-ways'), { label: '案内' });
  assert.deepEqual([...app.document.querySelectorAll('.first-ways strong')].map((x) => x.textContent), ['空の手順書を作成']);
});

test('最初の画面 — 絞り込みと検索の結果が 0 件の時は、案内ではなく、該当がない文を表示する', async (t) => {
  const b = await boot(t, { lists: seed().slice(0, 1) });
  b.$('.home-type[data-type="todo"]').click();
  assert.match(b.$('.cards').textContent, /選択した種類と分類に当てはまるチェックリストはありません。/);
  assert.equal(b.$('.first-guide'), null);
  b.$('#tb-search').value = 'どこにもない語';
  b.$('#tb-search').dispatchEvent(new b.win.Event('input', { bubbles: true }));
  await waitFor(() => /該当する/.test(b.$('.cards').textContent), { label: '検索' });
  assert.equal(b.$('.first-guide'), null);
});

test('最初の画面 — 最後の 1 冊を消すと案内を表示し、元に戻すと一覧に戻る', async (t) => {
  const b = await boot(t, { lists: seed().slice(0, 1) });
  b.$('.home-type[data-type="template"]').click();
  b.$('.card [data-action="delete"]').click();
  assert.ok(b.$('.first-guide'));
  assert.equal(b.$('.card'), null);
  b.$('[data-action="undo"]').click();
  assert.equal(b.$('.first-guide'), null);
  assert.ok(b.$('.card'));
});

test('最初の画面 — キャプチャ撮影から作成は録画ガジェットを開き、撮影の間は押せない', async (t) => {
  const log = {};
  const b = await boot(t, { recorder: recorder(log), setup: files({ files: [] }) });
  b.$('[data-action="first-record"]').click();
  assert.equal(log.name, '記録');
  log.state({ active: true, recording: false });
  const off = () => b.all('.first-ways button').map((x) => x.disabled);
  assert.deepEqual(off(), [true, true, false]);
  assert.match(b.$('[data-action="first-record"]').title, /撮影を終えると使えます/);
  b.T.store.commit((s) => { s.settings.x = 1; }); // 描き直しの後も同じ
  assert.deepEqual(off(), [true, true, false]);
  log.state({ active: false, recording: false });
  assert.deepEqual(off(), [false, false, false]);
});

test('最初の画面 — 画像から作成は、画像を選ぶ窓を直接開き、新しい手順書に取り込む', async (t) => {
  const log = {};
  const b = await boot(t, { setup: files({ files: [{ path: 'a.png', name: 'a.png' }, { path: 'b.png', name: 'b.png' }] }, log) });
  b.$('[data-action="first-images"]').click();
  await waitFor(() => b.$('.import-wiz'), { label: '取り込み画面' });
  assert.equal(log.picked, 1);
  assert.equal(b.$('.iw-dest-select').value, '__new__');

  const cancel = {};
  const c = await boot(t, { setup: files({ canceled: true }, cancel) });
  c.$('[data-action="first-images"]').click();
  await waitFor(() => cancel.picked && !c.$('[data-action="first-images"]').disabled, { label: '選ぶのをやめる' });
  assert.equal(c.$('.import-wiz'), null);
  assert.ok(c.$('.first-guide'), '案内のまま');
});

test('最初の画面 — 空の手順書を作成は、題名と種類を決める窓を開く', async (t) => {
  const b = await boot(t);
  b.$('.first-ways [data-action="new"]').click();
  b.$('.new-title').value = '備品の購入';
  b.$('.mode-card[data-mode="template"]').click();
  await waitFor(() => b.$('.editor'), { label: '編集画面' });
  assert.equal(b.T.store.state.checklists[0].title, '備品の購入');
});
