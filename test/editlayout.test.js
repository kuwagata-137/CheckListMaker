'use strict';
// 編集画面の画像の横並び（4-1・4-2）と、手順書が 0 冊の時の案内（4-7）。v1.3.0。
// 仕様は docs/spec-split-view.md 2.5・3 章と docs/spec-v1.3.0.md 4.4。
// 実際の幅・位置・表のはみ出しは jsdom では確かめられないため、Playwright と、画面に表示しない Electron 31 で確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, PX_JPEG, bootApp, waitFor, settle } = require('./harness');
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
// ページ全体の寸法を決める（jsdom は配置を計算しない）
const onRoot = (w, name, get, set = () => {}) => Object.defineProperty(w.Element.prototype, name, {
  configurable: true, get() { return this === w.document.documentElement ? get() : 0; }, set(v) { if (this === w.document.documentElement) set(v); },
});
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

test('手順詳細 — 並べ方は、窓の幅ではなく手順詳細の幅（1080px 以上）で決める', () => {
  const css = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').split('</style>')[0];
  assert.match(css, /\.editor \{ container: detail \/ inline-size; \}/);
  const wide = css.slice(css.indexOf('@container detail (min-width: 1080px)'));
  assert.match(wide.slice(0, 700), /\.detail-cols \{ display: grid; grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1\.05fr\)/);
  assert.match(css, /\.item \.rb-body \{ overflow-x: auto; \}/, '収まらない表は、欄の中で送る');
  assert.match(css, /html:not\(\.ie-open, \.is-covered\):has\(> body\.has-thumbs\) \{ overflow-y: scroll; \}/, '縦のスクロールバーの有無で、手順詳細の幅を変えない');
});

test('手順詳細 — 幅が変わった時に描き直さず、入力中の欄を画面の同じ高さに残す', async (t) => {
  let resize = null, width = 900, top = 300;
  const watched = [], moved = [], frames = [];
  const b = await boot(t, { lists: seed(), id: 'c1', setup(w) {
    w.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe(el) { if (el.closest('.editor')) { resize = this.fn; watched.push(el.className); } } disconnect() {} };
    w.requestAnimationFrame = (fn) => frames.push(fn);
    onRoot(w, 'scrollTop', () => 500, (v) => moved.push(v - 500));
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
  assert.equal(moved[0], -120);
  const count = moved.length;
  assert.equal(b.$('.item.is-open .step-note-input'), note, '同じ要素のまま');
  assert.deepEqual([b.app.document.activeElement === note, note.value, note.selectionStart, note.selectionEnd], [true, '入力の途中', 2, 4]);

  fire(b.$('.editor'));
  assert.equal(moved.length, count, '幅が同じ時は動かさない');

  Object.defineProperty(b.win, 'scrollY', { value: 0, configurable: true });
  flush(); b.app.document.dispatchEvent(new b.win.Event('selectionchange')); flush();
  width = 900; top = 320;
  fire(b.$('.editor'));
  assert.equal(moved.length, count, 'ページの先頭を表示していて、入力中の欄が見えている時は、先頭のままにする');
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
  assert.equal(btn.style.left, '166px', '欄の左の端（210px）の外側');
  // 手順一覧の右の端（300px）には重ねない。収まらない時は、表の右の外側に表示する
  b.$('#thumbs').getBoundingClientRect = rect(0, 100, 300, 600);
  for (const [left, want] of [[336, '302px'], [330, '732px']]) {
    body.getBoundingClientRect = rect(left, 100, 400, 120);
    cell.dispatchEvent(new b.win.MouseEvent('mousemove', { bubbles: true, clientX: want === '302px' ? left + 12 : left + 395, clientY: 175 }));
    assert.equal(btn.style.left, want);
  }
});

// ---- 本文の書式ボタンの開閉（docs/spec-split-view.md 2.6）----
// 配置の見本: 帯は 0〜100px。手順の内容・本文・メモが縦に並び、書式ボタン（50px）を開くと、本文とメモがその分だけ下へ動く
async function bootTools(t, { y = 400, body = '<p>一行目</p><p>二行目</p>', max = 2000 } = {}) {
  let scroll = y;
  const lists = seed();
  lists[0].sections[0].items[0].body = body;
  const b = await boot(t, { lists, id: 'c1', setup(w) {
    onRoot(w, 'scrollTop', () => scroll, (v) => { scroll = Math.max(0, Math.min(v, w.document.documentElement.scrollHeight - 700)); });
    onRoot(w, 'clientHeight', () => 700);
    onRoot(w, 'scrollHeight', () => Math.max(700, max, parseFloat(w.document.body.style.minHeight) || 0));
    Object.defineProperty(w, 'scrollY', { get: () => scroll });
    w.Element.prototype.getClientRects = function () { return [this.getBoundingClientRect()]; };
    w.Element.prototype.getBoundingClientRect = function () {
      const box = (top, height) => ({ top, bottom: top + height, left: 0, right: 500, width: 500, height });
      if (this.id === 'topbar') return box(0, 100);
      const open = this.closest('.item') && this.closest('.item').querySelector('.is-tools') ? 50 : 0;
      if (this.matches('.item-text')) return box(500 - scroll, 30);
      if (this.matches('.rb-toolbar')) return open ? box(Math.max(100, 600 - scroll), 50) : box(0, 0);
      if (this.matches('.rb-body')) return box(600 + open - scroll, 300);
      if (this.closest('.rb-body')) return box(610 + open - scroll + 100 * [...this.closest('.rb-body').children].indexOf(this), 20);
      if (this.matches('.step-caution-input')) return box(550 - scroll, 30);
      if (this.matches('.step-note-input')) return box(950 + open - scroll, 30);
      return box(0, 0);
    };
  } });
  const el = (s) => b.$(`.item.is-open ${s}`);
  const fire = (target, type, more = {}) => target.dispatchEvent(Object.assign(new b.win.MouseEvent(type, { bubbles: true, buttons: 1 }), more));
  const tick = () => settle();
  return { ...b, el, fire, tick, open: () => b.all('.is-tools').length, top: (s) => el(s).getBoundingClientRect().top, y: (v) => { if (v !== undefined) scroll = v; return scroll; },
    press: async (s) => { fire(el(s), 'pointerdown'); el(s).focus(); }, release: async (s) => { fire(el(s), 'pointerup'); await tick(); } };
}

test('書式ボタン — マウスのボタンを押している間は開かず、離した後に開く。押した行は同じ高さに残る', async (t) => {
  const b = await bootTools(t);
  const at = b.top('.rb-body p');
  await b.press('.rb-body');
  await b.tick();
  assert.deepEqual([b.open(), b.top('.rb-body p')], [0, at], '押している間');
  await b.release('.rb-body');
  assert.deepEqual([b.open(), b.top('.rb-body p'), b.y()], [1, at, 450], '離した後');
  // 2 回目に押した時（ダブルクリック）も動かない
  await b.press('.rb-body'); await b.release('.rb-body');
  assert.deepEqual([b.open(), b.top('.rb-body p')], [1, at]);

  const note = b.top('.step-note-input');
  await b.press('.step-note-input');
  assert.deepEqual([b.open(), b.top('.step-note-input')], [1, note], '別の欄を押している間は閉じない');
  await b.release('.step-note-input');
  assert.deepEqual([b.open(), b.top('.step-note-input'), b.y()], [0, note, 400]);
});

test('書式ボタン — 送る余地がない短い手順でも、押した行を同じ高さに残す', async (t) => {
  const b = await bootTools(t, { y: 0, max: 700 });
  const at = b.top('.rb-body');
  await b.press('.rb-body'); await b.release('.rb-body');
  assert.deepEqual([b.open(), b.top('.rb-body'), b.app.document.body.style.minHeight], [1, at, '750px']);
  await b.press('.step-note-input'); await b.release('.step-note-input');
  assert.deepEqual([b.open(), b.y(), b.app.document.body.style.minHeight], [0, 0, ''], '閉じたら、足した高さも消す');
});

test('書式ボタン — ページの先頭で閉じると押した欄が動く時は、開いたままにする', async (t) => {
  const b = await bootTools(t);
  await b.press('.rb-body'); await b.release('.rb-body');
  b.y(0);
  const note = b.top('.step-note-input');
  await b.press('.step-note-input'); await b.release('.step-note-input');
  assert.deepEqual([b.open(), b.top('.step-note-input')], [1, note]);
  await b.press('.item-text'); await b.release('.item-text');
  assert.equal(b.open(), 0, '上の欄は動かないので閉じる');
});

test('書式ボタン — 帯のすぐ下の行を押した時は、行に重ねず、見えている範囲の下端に置く', async (t) => {
  const b = await bootTools(t, { y: 500 }); // 1 行目が 110px
  await b.press('.rb-body');
  b.win.getSelection().collapse(b.el('.rb-body p').firstChild, 0);
  await b.release('.rb-body');
  assert.ok(b.$('.rb.is-tools').classList.contains('is-low'));
  assert.equal(b.top('.rb-body p'), 110);
});

test('書式ボタン — キーボードで移った時はすぐに開き、画面の下の行は見える所まで送る', async (t) => {
  const b = await bootTools(t, { y: 0 });
  Object.defineProperty(b.win, 'innerHeight', { value: 620, configurable: true });
  b.el('.rb-body').focus();
  assert.equal(b.open(), 1);
  assert.ok(b.top('.rb-body') + 40 <= 620, `本文の上端 ${b.top('.rb-body')}`);
});

test('書式ボタン — 検索欄・置換・帯のボタン・手順一覧へ移っても、Esc で戻っても、入力していた行は動かない', async (t) => {
  const b = await bootTools(t, { y: 450 });
  const root = b.app.document.documentElement;
  const key = (k, more = {}) => b.app.document.activeElement.dispatchEvent(new b.win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more }));
  const moves = {
    'Ctrl+F': () => key('f', { ctrlKey: true }),
    'Ctrl+F で次の候補へ': () => { key('f', { ctrlKey: true }); key('ArrowDown'); key('ArrowDown'); },
    'Ctrl+H': () => key('h', { ctrlKey: true }),
    '帯のボタン': () => b.$('#topbar [data-action="cover"]').focus(),
    '手順一覧': () => b.$('#thumbs .tsb-fold').focus(),
  };
  for (const [name, move] of Object.entries(moves)) {
    await b.press('.rb-body'); await b.release('.rb-body');
    assert.equal(b.open(), 1, name);
    // html に余白を付けると、帯の中へ移った時にブラウザがページを送る（Chromium の動き。jsdom では起きないため、余白がないことを確かめる）
    assert.equal(root.style.scrollPaddingTop, '', name);
    const at = b.top('.rb-body p');
    move();
    await b.tick();
    assert.equal(b.el('.rb-body').contains(b.app.document.activeElement), false, `${name}: 移った`);
    assert.equal(b.top('.rb-body p'), at, name);
    key('Escape');
    await b.tick();
    assert.equal(b.top('.rb-body p'), at, `${name}: Esc の後`);
    b.all('.modal-overlay').forEach((x) => x.remove());
  }
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').split('</style>')[0], /(html|:root)[^{}]*\{[^}]*scroll-padding/);
});

test('書式ボタン — 矢印キーで移った行が書式ボタンの裏に入ったら、見える所まで送る。マウスで送っただけの時は送らない', async (t) => {
  const b = await bootTools(t);
  await b.press('.rb-body'); await b.release('.rb-body');
  b.y(600); // 1 行目が書式ボタン（100〜150px）の裏
  b.win.getSelection().collapse(b.el('.rb-body p').firstChild, 0);
  b.app.document.dispatchEvent(new b.win.Event('selectionchange'));
  assert.equal(b.y(), 600);
  b.el('.rb-body').dispatchEvent(new b.win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  b.app.document.dispatchEvent(new b.win.Event('selectionchange'));
  assert.ok(b.top('.rb-body p') >= 150, `行の上端 ${b.top('.rb-body p')}`);
});

test('入力中の行 — 帯や書式ボタンの裏まで送ってから、消す・切り取る・元に戻すと、見える所に戻す。見えている時は動かさない', async (t) => {
  const b = await bootTools(t);
  const input = (s, inputType, more = {}) => b.el(s).dispatchEvent(new b.win.InputEvent('input', { bubbles: true, inputType, ...more }));
  await b.press('.rb-body'); await b.release('.rb-body');
  b.win.getSelection().collapse(b.el('.rb-body p').firstChild, 1);
  for (const type of ['deleteContentBackward', 'deleteContentForward', 'deleteByCut', 'historyUndo', 'historyRedo']) {
    b.y(600); // 1 行目が書式ボタン（100〜150px）の裏
    input('.rb-body', type);
    assert.ok(b.top('.rb-body p') >= 150, `${type}: ${b.top('.rb-body p')}`);
  }
  const at = b.y();
  input('.rb-body', 'insertCompositionText', { isComposing: true });
  assert.equal(b.y(), at, '変換中');

  for (const s of ['.item-text', '.step-caution-input', '.step-note-input']) { // 書式ボタンのない欄は、帯（0〜100px）の裏に入れない
    b.el(s).focus();
    await b.tick();
    b.y(b.y() + b.top(s) - 40);
    input(s, 'deleteContentBackward');
    assert.ok(b.top(s) >= 100, `${s}: ${b.top(s)}`);
    const y = b.y();
    input(s, 'insertCompositionText', { isComposing: true });
    assert.equal(b.y(), y, `${s}: 変換中`);
  }
});

test('書式ボタン — 描き直しの後も、入力中の行の高さを変えない', async (t) => {
  const b = await bootTools(t);
  await b.press('.rb-body'); await b.release('.rb-body');
  const at = b.top('.rb-body p');
  b.T.store.commit((s) => { s.checklists[0].sections[0].items[1].text = '別の手順を変えた'; });
  assert.deepEqual([b.open(), b.top('.rb-body p')], [1, at]);
  await b.tick();
  assert.equal(b.open(), 1, '描き直しても、本文から入力先が外れない（v1.3.0）');
  b.el('.rb-body').ownerDocument.activeElement.blur();
  await b.tick();
  assert.equal(b.open(), 0, '本文を離れれば閉じる');
  assert.equal(b.top('.rb-body p'), at);
});

test('書式ボタン — 表紙の編集画面でも同じように開閉する', async (t) => {
  const b = await boot(t, { lists: seed(), id: 'c1' });
  b.$('[data-action="cover"]').click();
  await waitFor(() => b.$('.rb-cover'), { label: '表紙の編集画面' });
  const body = b.$('.rb-cover .rb-body');
  body.dispatchEvent(new b.win.MouseEvent('pointerdown', { bubbles: true, buttons: 1 }));
  body.focus();
  assert.equal(b.$('.is-tools'), null);
  body.dispatchEvent(new b.win.MouseEvent('pointerup', { bubbles: true }));
  await waitFor(() => b.$('.rb-cover.is-tools'), { label: '書式ボタン' });
});

// ---- 幅が変わった時の基準の行（docs/spec-split-view.md 2.5）----
for (const [name, body, pick] of [
  ['文字のある行', '<p>一行目</p><p>二行目</p>', (el) => [el.querySelectorAll('p')[1].firstChild, 1]],
  ['空の行', '<p>一行目</p><p><br></p>', (el) => [el.querySelectorAll('p')[1], 0]],
]) {
  test(`幅の変更 — 本文の${name}から指示欄などへ移った後も、同じ行を同じ高さに残す`, async (t) => {
    let resize = null, width = 900, extra = 0;
    const frames = [];
    const b = await bootTools(t, { body });
    b.win.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe(el) { if (el.classList.contains('editor')) resize = this.fn; } disconnect() {} };
    b.win.requestAnimationFrame = (fn) => frames.push(fn);
    const flush = () => { while (frames.length) frames.shift()(); };
    Object.defineProperty(b.win.HTMLElement.prototype, 'offsetWidth', { get: () => width });
    const rects = b.win.Element.prototype.getBoundingClientRect;
    // 幅が変わると、1 行目の折り返しが増え、2 行目が下へ動く（欄の上端は動かない）
    b.win.Element.prototype.getBoundingClientRect = function () {
      if (this.tagName === 'BR') return this.parentElement.getBoundingClientRect();
      const r = rects.call(this);
      const down = this.matches('.rb-body > p + p') ? extra : 0;
      return { ...r, top: r.top + down, bottom: r.bottom + down };
    };
    b.win.Range.prototype.getClientRects = function () {
      const p = this.startContainer.nodeType === 3 && this.startContainer.parentElement;
      return p ? [p.getBoundingClientRect()] : [];
    };
    b.T.store.commit((s) => { s.settings.x = 1; }); // 描き直して、上の見本で測り始める
    const line = () => b.el('.rb-body p + p').getBoundingClientRect().top;
    resize([{ target: b.$('.editor') }]);
    b.el('.rb-body').focus();
    b.win.getSelection().collapse(...pick(b.el('.rb-body')));
    b.app.document.dispatchEvent(new b.win.Event('selectionchange'));
    flush();
    const at = line();
    b.el('.rb-body').blur();
    const panel = b.app.document.body.appendChild(b.app.document.createElement('textarea'));
    panel.focus();
    b.win.getSelection().removeAllRanges();
    await b.tick();
    assert.equal(line(), at);
    width = 500; extra = 300;
    resize([{ target: b.$('.editor') }]);
    assert.equal(line(), at, '狭くなった後');
    flush();
    width = 900; extra = 0;
    resize([{ target: b.$('.editor') }]);
    assert.equal(line(), at, '元の幅に戻した後');
  });
}

test('幅の変更 — 複数行の欄では、欄の上端ではなくカーソルの行を同じ高さに残す。指示欄へ移った後も同じ', async (t) => {
  let resize = null, width = 900, wrap = 20;
  const frames = [];
  const b = await bootTools(t);
  b.win.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe(el) { if (el.classList.contains('editor')) resize = this.fn; } disconnect() {} };
  b.win.requestAnimationFrame = (fn) => frames.push(fn);
  const flush = () => { while (frames.length) frames.shift()(); };
  Object.defineProperty(b.win.HTMLElement.prototype, 'offsetWidth', { get: () => width });
  // 写した箱の中の印は、前にある改行の数だけ下にある。幅が狭いと 1 行の高さが増える（折り返しの見本）
  const rects = b.win.Element.prototype.getBoundingClientRect;
  b.win.Element.prototype.getBoundingClientRect = function () {
    const r = rects.call(this);
    if (this.tagName !== 'SPAN' || this.textContent !== '\u200b') return r;
    const top = r.top + wrap * (this.previousSibling || this.parentElement.firstChild).textContent.split('\n').length;
    return { ...r, top, bottom: top + 20, height: 20 };
  };
  b.T.store.commit((s) => { s.settings.x = 1; });
  resize([{ target: b.$('.editor') }]);
  const field = b.el('.item-text'); // 種類によらず、すべての複数行の欄に効く
  assert.equal(field.tagName, 'TEXTAREA');
  field.value = Array.from({ length: 10 }, (_, i) => `${i + 1}行目`).join('\n');
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);
  b.app.document.dispatchEvent(new b.win.Event('selectionchange'));
  flush();
  const before = b.top('.item-text');
  const panel = b.app.document.body.appendChild(b.app.document.createElement('textarea'));
  panel.focus();
  width = 500; wrap = 40;
  resize([{ target: b.$('.editor') }]);
  assert.equal(before - b.top('.item-text'), 200, '10 行目が下へ動いた分だけ、欄を上へ送る');
  assert.equal(b.el('.detail-main').querySelectorAll('div > span').length, 0, '測るための箱を残さない');
});

test('画面全体を覆う表示 — 開いている間だけ裏のスクロールバーを隠し、幅を余白で残す。普通の窓では隠さない', async (t) => {
  const b = await boot(t, { lists: seed(), id: 'c1' });
  const root = b.app.document.documentElement;
  root.getBoundingClientRect = () => ({ width: b.win.innerWidth - 15 });
  const covered = () => root.classList.contains('is-covered');
  const show = async (cls, inner = '') => {
    const el = b.app.document.createElement('div');
    el.className = cls; el.innerHTML = inner;
    b.app.document.body.appendChild(el);
    await Promise.resolve();
    return el;
  };
  for (const [cls, inner] of [['player-overlay'], ['img-zoom'], ['modal-overlay ie-overlay'], ['modal-overlay', '<div class="modal cover-editor"></div>']]) {
    const el = await show(cls, inner);
    assert.deepEqual([covered(), root.style.getPropertyValue('--bar-w')], [true, '15px'], cls);
    el.remove();
    await Promise.resolve();
    assert.equal(covered(), false, `${cls} を閉じた後`);
  }
  await show('modal-overlay', '<div class="modal"></div>');
  assert.equal(covered(), false, '普通の窓');
});

test('手順一覧 — 閉じれば画像が右に並ぶ幅の時だけ、［閉じる］の説明で伝える', async (t) => {
  let width = 1000;
  const b = await boot(t, { lists: seed(), id: 'c1', setup: (w) => Object.defineProperty(w.HTMLElement.prototype, 'offsetWidth', { get: () => width }) });
  const hint = (w) => { width = w; b.T.store.commit((s) => { s.settings.x = w; }); const f = b.$('.tsb-fold'); return [f.title, f.getAttribute('aria-label')]; };
  assert.deepEqual(hint(1000), ['一覧を閉じる。閉じると、画像が文章の右に並びます', '閉じる。閉じると、画像が文章の右に並びます']);
  assert.deepEqual(hint(1080), ['一覧を閉じる', null], 'すでに横に並んでいる');
  assert.deepEqual(hint(700), ['一覧を閉じる', null], '閉じても足りない');
});

test('窓の大きさ — 初めて開く時は 1440×900。画面の作業領域に収める', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const size = new Function(`${/function firstWindowSize[^]*?\n}\n/.exec(src)[0]}; return firstWindowSize;`)();
  for (const [w, h, want] of [[1366, 728, [1366, 728]], [1536, 816, [1440, 816]], [1920, 1032, [1440, 900]]]) {
    const { defaultWidth, defaultHeight } = size({ x: 0, y: 0, width: w, height: h });
    assert.deepEqual([defaultWidth, defaultHeight], want, `${w}×${h}`);
  }
  assert.match(src, /windowStateKeeper\(firstWindowSize\(/);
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
  const wait = b.$('.first-wait');
  assert.deepEqual([wait.hidden, wait.textContent], [false, 'キャプチャ撮影の途中です。撮影を終えると使えます。']);
  b.T.store.commit((s) => { s.settings.x = 1; }); // 描き直しの後も同じ
  assert.deepEqual(off(), [true, true, false]);
  log.state({ active: false, recording: false });
  assert.deepEqual(off(), [false, false, false]);
  assert.equal(b.$('.first-wait').hidden, true);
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
  assert.match(b.$('.mode-card[data-mode="template"]').textContent, /手順書は、こちらを選びます。/);
  b.$('.new-title').value = '備品の購入';
  b.$('.mode-card[data-mode="template"]').click();
  await waitFor(() => b.$('.editor'), { label: '編集画面' });
  assert.equal(b.T.store.state.checklists[0].title, '備品の購入');
});
