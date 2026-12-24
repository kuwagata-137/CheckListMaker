'use strict';
// 画像編集の流れ（v1.3.0。docs/spec-image-editor-enhancements.md 27章）。
// 閉じる前の確認・描画設定の記憶・番号・前後の画像への移動と自動保存を、画像編集画面を開いて確かめる。
// jsdom には canvas が無いため、描画は何もしないスタブにする（見た目と画素の比較は実際のブラウザで確かめる）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor, settle } = require('./harness');

const STORAGE_KEY = 'checklistmaker.v1';
const PIC = (n) => `data:image/jpeg;base64,PIC${n}`;
const item = (id, text, images = []) => ({ id, text, done: false, note: '', time: '', body: '', images });
const wait = settle;

// 層の中身を文字で持つ canvas のスタブ。画像を描くとその画像の中身になり、トリミングの切り出しは「>crop」、
// モザイクは「>mosaic」を足す。画素は比べられないが、どの層の中身を保存したかを確かめられる。
function trackPaint(win, ctx) {
  const srcText = (v) => (v && v._src !== undefined ? String(v._src).replace(/^data:image\/\w+;base64,/, '') : (v && v._paint) || '');
  win.HTMLCanvasElement.prototype.getContext = function () {
    const cv = this;
    return cv._ctx || (cv._ctx = new Proxy(ctx, {
      get: (o, k) => {
        if (k === 'drawImage') return (img, ...a) => {
          const text = srcText(img) + (a.length === 8 ? '>crop' : '');
          if (text && text !== '>crop' && !(cv._paint || '').startsWith(text)) cv._paint = (cv._paint || '') + text;
        };
        if (k === 'clearRect') return () => { cv._paint = ''; };
        if (k === 'getImageData') return (...a) => { cv._read = true; return o.getImageData(...a); };
        if (k === 'fillRect') return () => { if (cv._read) { cv._read = false; cv._paint = `${cv._paint || ''}>mosaic`; } }; // 読んでから塗るのはモザイクだけ
        return o[k];
      },
      set: (o, k, v) => { o[k] = v; return true; },
    }));
  };
  for (const k of ['width', 'height']) { // 大きさを決め直すと、中身は消える
    const d = Object.getOwnPropertyDescriptor(win.HTMLCanvasElement.prototype, k);
    Object.defineProperty(win.HTMLCanvasElement.prototype, k, { ...d, set(v) { this._paint = ''; d.set.call(this, v); } });
  }
  win.HTMLCanvasElement.prototype.toDataURL = function (type = 'image/png') { return `data:${type};base64,${this._paint || ''}`; };
}

async function boot(t, { settings = {}, type = 'template', paint = false } = {}) {
  const state = {
    checklists: [{
      id: 'c1', title: '精算', type, createdAt: 1, updatedAt: 1,
      sections: [
        { id: 's1', title: '準備', items: [item('i1', '開く', [PIC(1)]), item('i2', '画像なし')] },
        { id: 's2', title: '入力', items: [item('i3', '入力する', [PIC(2), PIC(3)])] },
      ],
    }],
    settings: { theme: 'auto', ...settings },
  };
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify(state) } });
  let closed = false;
  const later = (f) => setTimeout(() => { if (!closed) f(); }, 0); // 画面を閉じた後には動かさない
  t.after(() => { closed = true; app.close(); });
  const api = await app.api();
  const { window: win, document: doc } = app;
  win.Image = class {
    constructor() { this.naturalWidth = 400; this.naturalHeight = 300; }
    set src(v) { this._src = v; later(() => this.onload && this.onload()); }
    get src() { return this._src; }
  };
  const ctx = new Proxy({}, {
    get: (o, k) => {
      if (k in o) return o[k];
      if (k === 'measureText') return (s) => ({ width: String(s).length * 10 });
      if (k === 'getImageData') return (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(4) });
      return () => {};
    },
    set: (o, k, v) => { o[k] = v; return true; },
  });
  win.HTMLCanvasElement.prototype.getContext = () => ctx;
  win.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,EDITED';
  if (paint) trackPaint(win, ctx);
  win.HTMLCanvasElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 });
  win.requestAnimationFrame = later;
  win.cancelAnimationFrame = (id) => clearTimeout(id);
  win.HTMLElement.prototype.setPointerCapture = () => {};
  win.HTMLElement.prototype.releasePointerCapture = () => {};
  win.location.hash = '#/c/c1';
  await waitFor(() => doc.querySelector('#app .item[data-item="i1"] img.thumb'), { label: '編集画面' });

  const $ = (s) => doc.querySelector(s);
  const ed = {
    app, api, win, doc, $,
    open: async (id = 'i1', n = 0) => {
      doc.querySelectorAll(`#app .item[data-item="${id}"] img.thumb`)[n].dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      await waitFor(() => $('.ie-overlay .ie-count'), { label: '画像編集' });
      await wait(10); // 画像を読み込み終えるまで
    },
    isOpen: () => !!$('.ie-overlay'),
    dialog: () => { const m = $('.app-dialog-msg'); return m ? m.textContent : ''; },
    buttons: () => [...doc.querySelectorAll('.app-dialog-msg ~ .modal-actions button')].map((b) => b.textContent),
    press: (label) => [...doc.querySelectorAll('button')].filter((b) => b.textContent.trim() === label).pop().click(),
    tool: (name) => $(`.ie-tool[data-tool="${name}"]`).click(),
    pointer: (type, x, y, opt = {}) => {
      const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, detail: 1, ...opt });
      Object.defineProperty(ev, 'pointerId', { value: 1 });
      $('.ie-canvas').dispatchEvent(ev);
    },
    drag: (x1, y1, x2, y2, opt) => { ed.pointer('pointerdown', x1, y1, opt); ed.pointer('pointermove', x2, y2, opt); ed.pointer('pointerup', x2, y2, opt); },
    click: (x, y) => { ed.pointer('pointerdown', x, y); ed.pointer('pointerup', x, y); },
    dbl: (x, y) => $('.ie-canvas').dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: x, clientY: y })),
    key: (key, opt = {}) => (doc.activeElement || doc.body).dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opt })),
    nav: async (cls, count) => { $(cls).click(); await waitFor(() => $('.ie-count') && $('.ie-count').textContent.startsWith(`${count} /`), { label: `${count} 枚目` }); await wait(10); },
    save: async () => { $('.ie-save').click(); await waitFor(() => !ed.isOpen(), { label: '保存して閉じる' }); },
    item: (id) => api.store.state.checklists[0].sections.flatMap((s) => s.items).find((i) => i.id === id),
    objects: (id, n = 0) => { const e = (ed.item(id).imageEdits || [])[n]; return e ? JSON.parse(JSON.stringify(e.objects)) : null; },
    undoCount: () => api.store.undoStack.length,
    style: () => api.store.state.settings.imageEditStyle,
  };
  return ed;
}

test('2-1: 変更がない時は確認せずに閉じる', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.$('.ie-cancel').click();
  await waitFor(() => !ed.isOpen(), { label: 'キャンセルで閉じる' });
  await ed.open();
  ed.key('Escape');
  await waitFor(() => !ed.isOpen(), { label: 'Esc で閉じる' });
  await ed.open();
  ed.$('.ie-overlay').dispatchEvent(new ed.win.MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
  await waitFor(() => !ed.isOpen(), { label: '背景で閉じる' });
  assert.equal(ed.undoCount(), 0);
});

test('2-1: 変更がある時は、キャンセル・Esc・背景のどれでも確認する。戻ると編集は残り、保存せずに閉じると手順書は変わらない', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('number');
  ed.click(100, 100);
  const ways = {
    キャンセル: () => ed.$('.ie-cancel').click(),
    Esc: () => { ed.key('Escape'); if (!ed.dialog()) ed.key('Escape'); }, // 1 回目は図形の選択を外す
    背景: () => ed.$('.ie-overlay').dispatchEvent(new ed.win.MouseEvent('pointerdown', { bubbles: true, cancelable: true })),
  };
  for (const [name, close] of Object.entries(ways)) {
    close();
    await waitFor(() => ed.dialog(), { label: `${name}の確認` });
    assert.equal(ed.dialog(), 'この画像の変更を保存せずに閉じますか？');
    assert.deepEqual(ed.buttons(), ['編集に戻る', '保存して閉じる', '保存せずに閉じる']);
    assert.equal(ed.doc.activeElement.textContent, '編集に戻る', '最初に選ばれているボタン');
    ed.press('編集に戻る');
    await wait(0);
    assert.ok(ed.isOpen() && !ed.dialog(), `${name}: 編集に戻る`);
  }
  ed.$('.ie-cancel').click();
  ed.press('保存せずに閉じる');
  await waitFor(() => !ed.isOpen(), { label: '保存せずに閉じる' });
  assert.equal(ed.objects('i1'), null);
  assert.equal(ed.undoCount(), 0);
});

test('2-1: 元に戻して最初の状態になった時は確認しない。やり直すと確認する', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('rect');
  ed.drag(50, 50, 150, 120);
  ed.$('.ie-undo').click();
  await wait(10);
  ed.$('.ie-redo').click();
  await wait(10);
  ed.$('.ie-cancel').click();
  assert.equal(ed.dialog(), 'この画像の変更を保存せずに閉じますか？');
  ed.press('編集に戻る');
  await wait(0);
  ed.$('.ie-undo').click();
  await wait(10);
  ed.$('.ie-cancel').click();
  await waitFor(() => !ed.isOpen(), { label: '確認なしで閉じる' });
  assert.equal(ed.dialog(), '');
});

// 線の太さの数字の欄に入力する
function setWidth(ed, v) {
  const num = ed.$('.ie-size-num');
  num.value = String(v);
  num.dispatchEvent(new ed.win.Event('change', { bubbles: true }));
}
// 色のパレットを開き、「標準の色」の n 番目を押す
function pickColor(ed, box, n) {
  const btn = ed.$(`${box} .ie-color-btn`);
  btn.dispatchEvent(new ed.win.MouseEvent('mousedown', { bubbles: true }));
  btn.click();
  const title = [...ed.doc.querySelectorAll('#rb-palette .op-title')].find((e) => e.textContent === '標準の色');
  title.nextElementSibling.querySelectorAll('button')[n].dispatchEvent(new ed.win.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test('2-2: 別のツールへ切り替えても、前のツールの設定を持ち越さない。戻ると前の設定になる（要望31）', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('rect');
  setWidth(ed, 7);
  pickColor(ed, '.ie-color', 7);
  pickColor(ed, '.ie-fill', 3);
  const def = plain(ed.api.ieDefaultStyle('ellipse'));
  ed.tool('ellipse');
  assert.equal(ed.$('.ie-size-num').value, '2', '初めて使うツールは既定の太さ');
  ed.drag(200, 50, 280, 120);
  ed.tool('rect');
  assert.equal(ed.$('.ie-size-num').value, '7', '戻ると前の太さ');
  ed.drag(20, 50, 100, 120);
  await ed.save();
  const [ellipse, rect] = ed.objects('i1');
  assert.deepEqual([ellipse.color, ellipse.fill], [def.color, def.fill], '線色も塗りも持ち越さない');
  assert.notEqual(rect.color.toLowerCase(), def.color);
  assert.ok(rect.fill);
  assert.ok(rect.size > ellipse.size);
});

test('2-2: ツールごとの設定を記憶し、次に開いた画像・開き直しで使う。元に戻しても設定は戻らない', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('rect');
  ed.drag(50, 50, 150, 120); // 描いた直後の、選択中の図形を変える
  setWidth(ed, 7);
  await ed.save();
  assert.deepEqual(plain(ed.style()), { rect: { ...plain(ed.api.ieDefaultStyle('rect')), width: 7 } }, '使ったツールだけを保存する');
  assert.equal(ed.undoCount(), 1, '設定の記憶は「元に戻す」の回数に入らない');
  ed.api.store.undo();
  assert.equal(ed.objects('i1'), null, '画像の編集は 1 回で戻る');
  assert.equal(ed.style().rect.width, 7, '設定は戻らない');
  await ed.open('i3', 0);
  ed.tool('rect');
  assert.equal(ed.$('.ie-size-num').value, '7', '次に開いた画像でも同じ値');
  await ed.nav('.ie-next', 3);
  assert.equal(ed.$('.ie-size-num').value, '7', '前後の画像へ移っても同じ値');

  const again = await boot(t, { settings: { imageEditStyle: plain(ed.style()) } });
  await again.open();
  again.tool('rect');
  assert.equal(again.$('.ie-size-num').value, '7', '開き直した後も同じ値');
  again.tool('arrow');
  assert.equal(again.$('.ie-size-num').value, '2');
});

test('2-2: 選んだ図形を変えた時は、その種類のツールに記憶する。複数の種類を選んだ時は、それぞれに記憶する', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('rect'); ed.drag(20, 50, 100, 120);
  ed.tool('ellipse'); ed.drag(200, 50, 280, 120);
  ed.tool('arrow'); ed.drag(20, 200, 100, 250);
  ed.tool('select');
  assert.ok(ed.$('.ie-size-num').disabled && ed.$('.ie-color .ie-color-btn').disabled, '変える相手がない時は押せない');
  ed.click(20, 80); // 四角の線
  assert.ok(!ed.$('.ie-size-num').disabled);
  ed.pointer('pointerdown', 200, 85, { ctrlKey: true }); ed.pointer('pointerup', 200, 85, { ctrlKey: true }); // 丸を加える
  setWidth(ed, 9);
  const width = {};
  for (const name of ['rect', 'ellipse', 'arrow', 'pen']) { ed.tool(name); width[name] = ed.$('.ie-size-num').value; }
  assert.deepEqual(width, { rect: '9', ellipse: '9', arrow: '2', pen: '2' });
});

test('2-2: テキストは枠線なし、吹き出しは白地から始まる。記憶できない値は無視する', async (t) => {
  const { api } = await boot(t);
  assert.equal(api.ieDefaultStyle('text').color, null);
  assert.equal(api.ieDefaultStyle('callout').fill, '#ffffff');
  assert.deepEqual(plain(api.ieDrawStyle('callout', { ...api.ieDefaultStyle('callout'), fill: null })), { color: '#ff3b30', fill: null }, '「塗りつぶしなし」を選んだ吹き出し');
  assert.deepEqual(plain(api.ieDrawStyle('rect', { color: null, fill: null })), { color: '#ff3b30', fill: null }, '見えない四角は描かない');
  const st = plain(api.ieStylesWith({}, ['arrow', 'text', 'number', 'select'], { color: null }));
  assert.deepEqual(Object.keys(st), ['text'], '矢印と番号の色は「なし」にしない');
  assert.deepEqual(plain(api.ieStylesWith({}, ['arrow', 'rect'], { fill: '#00ff00' })), { rect: { width: 2, color: '#ff3b30', fill: '#00ff00' } });
});

test('2-2: 記憶した値が壊れている時は、その項目だけ既定に戻す', async (t) => {
  const { api } = await boot(t);
  const def = (tool) => plain(api.ieDefaultStyle(tool));
  for (const bad of [null, undefined, 'x', [], 5, { rect: null }, { rect: 'x' }, { rect: [] }, { width: 5, color: '#00ff00' }, { star: { width: 5 } }]) {
    assert.deepEqual(plain(api.normalizeIeStyles(bad)), {});
  }
  assert.deepEqual(plain(api.normalizeIeStyles({ text: { width: -3, color: 'red', fill: 5, fontSize: '14', textColor: null } })), { text: def('text') });
  assert.deepEqual(plain(api.normalizeIeStyles({ rect: { width: 5, color: 'url(x)', fill: '#00FF00', fontSize: 30 } })), { rect: { ...def('rect'), width: 5, fill: '#00ff00' } });
});

test('2-3・2-4: 押すたびに増える番号を置き、ダブルクリックで数を直し、移動・コピー・削除・元に戻すができる', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('number');
  ed.click(50, 50); ed.click(120, 50); ed.click(190, 50);
  ed.dbl(190, 50);
  const input = ed.$('.ie-number-input');
  assert.ok(input, '番号の入力欄');
  input.value = '２１';
  ed.key('Enter');
  assert.equal(ed.$('.ie-number-input'), null);
  ed.click(260, 50);
  ed.drag(50, 50, 50, 150); // 番号ツールのまま動かせる
  await ed.save();
  assert.deepEqual(ed.objects('i1').map((o) => [o.type, o.n]), [['number', 1], ['number', 2], ['number', 21], ['number', 22]]);
  const first = ed.objects('i1')[0];
  assert.equal(first.w, first.h);
  assert.equal(Math.round(first.y + first.h / 2), 150);
  assert.equal(ed.undoCount(), 1);

  await ed.open();
  ed.click(50, 150);
  ed.key('Delete');
  ed.$('.ie-undo').click();
  await wait(10);
  ed.click(120, 50);
  ed.key('Delete');
  ed.drag(190, 50, 190, 200, { ctrlKey: true }); // Ctrl＋ドラッグのコピーは同じ番号
  await ed.save();
  assert.deepEqual(ed.objects('i1').map((o) => o.n), [1, 21, 22, 21]);
});

test('2-3: 番号の数と色と大きさの部品', async (t) => {
  const { api } = await boot(t);
  assert.equal(api.nextNumber([]), 1);
  assert.equal(api.nextNumber([{ type: 'number', n: 3 }, { type: 'rect', n: 50 }, { type: 'number', n: 21 }]), 22);
  assert.equal(api.nextNumber([{ type: 'number', n: 999 }]), null, '999 の次は置けない');
  const cases = { 5: 5, '２１': 21, '③': 3, ' 120 ': 120, 0: null, '': null, 1000: null, '1.5': null, あ: null, '-1': null };
  for (const [k, v] of Object.entries(cases)) assert.equal(api.parseNumberText(k), v, k);
  assert.equal(api.numberTextColor('#ff3b30'), '#ffffff');
  assert.equal(api.numberTextColor('#ffff00'), '#202124');
  const o = { type: 'number', n: 1, x: 100, y: 100, w: 20, h: 20 };
  api.setNumberFs(o, 30);
  assert.deepEqual([o.x + o.w / 2, o.y + o.h / 2, o.w === o.h], [110, 110, true], '中心は動かない');
  assert.equal(Math.round(api.numberFs(o)), 30);
  assert.deepEqual([...api.objHandles(o)].map((h) => h.kind), ['nw', 'ne', 'sw', 'se']);
});

test('2-6・2-7: 前後の画像へ移り、変更がある時だけ自動で保存して知らせる。先頭と末尾では押せない', async (t) => {
  const ed = await boot(t);
  await ed.open();
  assert.equal(ed.$('.ie-count').textContent, '1 / 3枚');
  assert.match(ed.$('.ie-where').textContent, /手順 1「開く」/);
  assert.equal(ed.$('.ie-prev').disabled, true);
  assert.match(ed.$('.ie-prev').textContent, /前の画像/);
  assert.match(ed.$('.ie-next').textContent, /次の画像/);
  ed.tool('number');
  ed.click(100, 100);
  await ed.nav('.ie-next', 2);
  assert.equal(ed.doc.querySelectorAll('.ie-overlay').length, 1);
  assert.equal(ed.dialog(), '', '確認しない');
  assert.match(ed.$('.ie-where').textContent, /手順 3「入力する」の画像 1/);
  assert.equal(ed.$('.ie-notice').textContent, '手順 1 の画像を保存しました');
  assert.equal(ed.$('.ie-notice').nextElementSibling, ed.$('.ie-prev'), '知らせは［前の画像］のすぐ左');
  assert.equal(ed.objects('i1').length, 1);
  assert.equal(ed.undoCount(), 1);
  assert.ok(ed.$('.ie-tool[data-tool="number"]').classList.contains('active'), 'ツールを引き継ぐ');
  await ed.nav('.ie-next', 3);
  assert.equal(ed.$('.ie-notice').textContent, '', '変更がない時は知らせない');
  assert.equal(ed.undoCount(), 1, '変更がない時は保存しない');
  assert.equal(ed.$('.ie-next').disabled, true);
  ed.click(100, 100);
  await ed.nav('.ie-prev', 2);
  assert.equal(ed.objects('i3', 1)[0].n, 1, '番号は画像ごとに 1 から');
  assert.equal(ed.objects('i3', 0), null);
  ed.$('.ie-cancel').click();
  await waitFor(() => !ed.isOpen(), { label: '閉じる' });
  ed.api.store.undo();
  assert.equal(ed.objects('i3', 1), null, '画像 1 枚の変更は「元に戻す」1 回');
  assert.equal(ed.objects('i1').length, 1);
});

test('2-6: 端の画像で押せないボタンは、説明（title）で理由が分かる', async (t) => {
  const ed = await boot(t);
  await ed.open();
  assert.equal(ed.$('.ie-prev').title, '最初の画像です');
  assert.match(ed.$('.ie-next').title, /次の画像を編集します/);
  await ed.nav('.ie-next', 2);
  assert.match(ed.$('.ie-prev').title, /前の画像を編集します/);
  await ed.nav('.ie-next', 3);
  assert.equal(ed.$('.ie-next').title, '最後の画像です');
});

test('2-6: 引き継いだツールを押しても、そのまま描ける。描いた後にもう一度押すか、［選択］ボタンと右クリックで［選択］に戻る', async (t) => {
  const ed = await boot(t);
  const active = () => ed.$('.ie-tool.active').dataset.tool;
  await ed.open();
  ed.tool('rect');
  await ed.nav('.ie-next', 2);
  ed.tool('rect');
  assert.equal(active(), 'rect');
  ed.drag(50, 50, 150, 120);
  ed.tool('rect');
  assert.equal(active(), 'select', '同じツールをもう一度押すと［選択］へ戻る');
  ed.tool('rect');
  assert.equal(active(), 'rect');
  ed.tool('select');
  assert.equal(active(), 'select');
  ed.tool('number');
  ed.$('.ie-canvas').dispatchEvent(new ed.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 250 }));
  assert.equal(active(), 'select');
  await ed.save();
  assert.deepEqual(ed.objects('i3', 0).map((o) => o.type), ['rect']);
});

test('2-6: 知らせは対象を書く。1 件に画像が複数ある時は何枚目かも書き、ToDo では「項目」と書く', async (t) => {
  const ed = await boot(t, { type: 'todo' });
  await ed.open('i3', 0);
  ed.tool('number');
  ed.click(100, 100);
  await ed.nav('.ie-prev', 1);
  assert.equal(ed.$('.ie-notice').textContent, '項目 3 の 1 枚目の画像を保存しました');
});

test('2-1: 閉じる前の確認で「保存して閉じる」を選べる。前後の画像で保存した分があることも書く', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('number');
  ed.click(100, 100);
  await ed.nav('.ie-next', 2);
  ed.click(100, 100);
  ed.$('.ie-cancel').click();
  assert.equal(ed.dialog(), 'この画像の変更を保存せずに閉じますか？ほかの画像の変更は保存済みです。');
  ed.press('保存して閉じる');
  await waitFor(() => !ed.isOpen(), { label: '保存して閉じる' });
  assert.equal(ed.objects('i3', 0).length, 1);
  assert.equal(ed.undoCount(), 2);
});

test('確認の窓: これまでの呼び出しの戻り値は変わらない。ボタンを 3 つ渡すと、押したボタンの値を返す', async (t) => {
  const ed = await boot(t);
  const { appDialog } = ed.api;
  const answer = async (opt, act) => { const p = appDialog(opt); act(); return p; };
  const esc = () => ed.key('Escape');
  assert.equal(await answer({ message: 'a' }, () => ed.press('OK')), true);
  assert.equal(await answer({ message: 'a' }, esc), true);
  assert.equal(await answer({ message: 'a', cancel: 'やめる' }, () => ed.press('やめる')), false);
  assert.equal(await answer({ message: 'a', cancel: 'やめる' }, esc), false);
  assert.equal(await answer({ message: 'a', cancel: 'やめる', input: { value: 'x' } }, () => ed.press('OK')), 'x');
  assert.equal(await answer({ message: 'a', cancel: 'やめる', input: { value: 'x' } }, esc), null);
  const buttons = [{ value: 1, label: 'い' }, { value: 2, label: 'ろ' }, { value: 3, label: 'は', dismiss: true }];
  assert.equal(await answer({ message: 'a', buttons }, () => ed.press('ろ')), 2);
  assert.equal(await answer({ message: 'a', buttons }, esc), 3);
});

test('2-7: トリミングの範囲を変えてある時は、保存・移動の前に適用するかを聞く。全体のままなら聞かない', async (t) => {
  const ed = await boot(t, { paint: true });
  const cropMsg = 'トリミングを適用しますか？';
  const image = (id, n = 0) => ed.item(id).images[n];
  await ed.open();
  ed.tool('crop');
  await ed.nav('.ie-next', 2);
  assert.equal(ed.dialog(), '', '範囲が画像全体のまま');
  assert.equal(ed.undoCount(), 0);

  ed.tool('crop');
  ed.drag(50, 50, 200, 200);
  ed.$('.ie-next').click();
  assert.equal(ed.dialog(), cropMsg);
  assert.deepEqual(ed.buttons(), ['適用する', '適用しない', '編集に戻る']);
  ed.press('編集に戻る');
  await wait(10);
  assert.match(ed.$('.ie-count').textContent, /^2 /, '移らない');
  assert.ok(!ed.$('.ie-crop-actions').hidden, '範囲は残る');
  ed.$('.ie-next').click();
  ed.press('適用しない');
  await waitFor(() => ed.$('.ie-count').textContent.startsWith('3 /'), { label: '3 枚目' });
  assert.equal(ed.undoCount(), 0, '切り取らず、保存もしない');

  await wait(10);
  ed.tool('crop');
  ed.drag(50, 50, 200, 200);
  ed.$('.ie-save').click();
  ed.press('適用する');
  await waitFor(() => !ed.isOpen(), { label: '保存して閉じる' });
  assert.match(image('i3', 1), /PIC3>crop/);
  assert.equal(ed.undoCount(), 1);

  // 閉じる前の確認でも、範囲を変えてあれば「変更あり」とみなす
  await ed.open();
  ed.tool('crop');
  ed.$('.ie-cancel').click();
  await waitFor(() => !ed.isOpen(), { label: '全体のままなら確認しない' });
  await ed.open();
  ed.tool('crop');
  ed.drag(50, 50, 200, 200);
  ed.$('.ie-cancel').click();
  assert.match(ed.dialog(), /^この画像の変更を保存せずに閉じますか？/);
  ed.press('編集に戻る');
  await wait(0);
  ed.$('.ie-crop-apply').click();
  assert.ok(ed.$('.ie-crop-actions').hidden, '［適用］で切り取る');
  await ed.save();
  assert.match(image('i1'), /PIC1>crop/);
});

test('2-7: 自動保存した画像に戻っても、元に戻す・やり直すを続きから使える。戻した内容が保存され、閉じた後の元に戻すも働く', async (t) => {
  const ed = await boot(t, { paint: true });
  const undo = () => { ed.$('.ie-undo').click(); return wait(10); };
  const redo = () => { ed.$('.ie-redo').click(); return wait(10); };
  const image = () => ed.item('i1').images[0].replace(/^.*base64,/, '');
  await ed.open();
  ed.tool('mosaic'); ed.drag(50, 50, 150, 150);          // 1: モザイク
  ed.tool('number'); ed.click(200, 200);                 // 2: 番号
  await ed.nav('.ie-next', 2);
  assert.ok(ed.$('.ie-undo').disabled, '初めて開いた画像には履歴がない');
  assert.match(image(), /PIC1>mosaic/);
  await ed.nav('.ie-prev', 1);
  assert.ok(!ed.$('.ie-undo').disabled);
  ed.$('.ie-cancel').click();
  assert.equal(ed.dialog(), '', '戻っただけでは「変更あり」にしない');
  await waitFor(() => !ed.isOpen(), { label: '閉じる' });
  await ed.open();
  assert.ok(ed.$('.ie-undo').disabled, '画像編集を閉じると履歴はなくなる');
  await wait(10);

  ed.tool('mosaic'); ed.drag(50, 50, 150, 150);
  await ed.nav('.ie-next', 2);
  await ed.nav('.ie-prev', 1);
  const before = image();
  await undo(); await redo();
  await ed.nav('.ie-next', 2);
  assert.equal(image(), before, 'やり直して同じ状態に戻った時は保存しない');
  assert.equal(ed.undoCount(), 2);
  await ed.nav('.ie-prev', 1);
  await undo();
  await ed.nav('.ie-next', 2);
  assert.equal((image().match(/>mosaic/g) || []).length, 1, '2 回目のモザイクだけを戻した絵を保存する');
  assert.equal(ed.objects('i1').length, 1);
  await ed.nav('.ie-prev', 1);
  assert.ok(ed.$('.ie-undo').disabled);
  await redo();
  await ed.save();
  assert.equal((image().match(/>mosaic/g) || []).length, 2, 'やり直した絵を保存する');

  // 閉じた後の［元に戻す］は、保存した順にさかのぼる
  const count = [];
  while (ed.undoCount()) { ed.api.store.undo(); count.push((image().match(/>mosaic/g) || []).length); }
  assert.deepEqual(count, [1, 2, 1, 0]);
  assert.equal(image(), 'PIC1');
});

test('2-7: 離れている間に画像が変わっていた時は、前の履歴を使わない', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('number'); ed.click(100, 100);
  await ed.nav('.ie-next', 2);
  ed.api.store.commit((s) => { s.checklists[0].sections[0].items[0].images[0] = PIC(9); });
  await ed.nav('.ie-prev', 1);
  assert.ok(ed.$('.ie-undo').disabled);
});

test('2-7: 履歴のデータの合計が上限を超えたら、古い画像の古い操作から捨てる。今の画像の履歴は残す', async (t) => {
  const { api } = await boot(t);
  const snap = (rev, n) => ({ baseRev: rev, annoRev: 0, base: 'x'.repeat(n), anno: 'y' });
  const h = (...undo) => ({ undo, redo: [] });
  assert.equal(api.ieHistoryBytes(h(snap(1, 100), snap(1, 100), snap(2, 50))), 151, '同じ層は 1 回だけ数える');
  const map = new Map([['a', h(snap(1, 100), snap(2, 100))], ['b', h(snap(1, 100))], ['c', h(snap(1, 100), snap(2, 100))]]);
  const left = () => [...map].map(([k, v]) => k + v.undo.length).join(' ');
  api.trimIeHistories(map, 1000); assert.equal(left(), 'a2 b1 c2');
  api.trimIeHistories(map, 450); assert.equal(left(), 'a1 b1 c2');
  api.trimIeHistories(map, 320); assert.equal(left(), 'b1 c2');
  api.trimIeHistories(map, 10); assert.equal(left(), 'c2');
});

test('2-2: 太さと色を変えられない時は、理由を案内する。色の見本は「色なし」の斜線にしない', async (t) => {
  const ed = await boot(t);
  await ed.open();
  const hint = ed.$('.ie-style-hint'), chip = ed.$('.ie-color .ie-color-chip');
  for (const name of ['select', 'hand']) {
    ed.tool(name);
    assert.ok(!hint.hidden && ed.$('.ie-opacity').hidden, name);
    assert.match(hint.textContent, /図形か描画ツールを選ぶと、太さと色を変えられます/);
    assert.ok(chip.classList.contains('off') && !chip.classList.contains('none'));
  }
  ed.tool('rect');
  assert.ok(hint.hidden && !ed.$('.ie-opacity').hidden);
  assert.ok(!chip.classList.contains('off'));
  assert.ok(ed.$('.ie-fill .ie-color-chip').classList.contains('none'), '塗りつぶしなしは斜線のまま');
  ed.drag(50, 50, 150, 120);
  ed.tool('select');
  assert.ok(!hint.hidden);
  ed.click(50, 80);
  assert.ok(hint.hidden, '図形を選ぶと消える');
});

test('2-3: 番号の時は、色のボタンの名前を「色」にする', async (t) => {
  const ed = await boot(t);
  await ed.open();
  const name = () => ed.$('.ie-color .ie-toolname').textContent;
  ed.tool('rect'); assert.equal(name(), '線色');
  ed.tool('number'); assert.equal(name(), '色');
  assert.match(ed.$('.ie-color .ie-color-btn').title, /番号の丸の色/);
  ed.click(100, 100);
  ed.tool('select'); assert.equal(name(), '線色');
  ed.click(100, 100); assert.equal(name(), '色', '番号を選んだ時');
});

test('選択中の道具は、マウスを載せても選択中の配色のまま', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(css, /\.ie-tool\.active, \.ie-tool\.active:hover:not\(:disabled\) \{ background: var\(--primary\); color: var\(--primary-text\)/);
});

test('2-1: 頂点 1 個だけの多角形は「変更あり」にしない。2 個以上なら変更とみなし、確定して保存する', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('freeform');
  ed.click(100, 100);
  ed.click(101, 100); // 重なった頂点は 1 個と数える
  await ed.nav('.ie-next', 2);
  assert.equal(ed.$('.ie-notice').textContent, '');
  assert.equal(ed.undoCount(), 0);
  assert.equal(ed.objects('i1'), null);
  await wait(10);
  ed.click(100, 100); ed.click(200, 100);
  await ed.nav('.ie-prev', 1);
  assert.equal(ed.objects('i3', 0)[0].pts.length, 2);
  assert.equal(ed.undoCount(), 1);
});

test('2-3: 番号のすぐ隣（四隅のハンドルの当たり判定の中）にも続けて置ける。ドラッグすれば大きさが変わる', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('number');
  ed.click(100, 100);
  ed.click(118, 118);
  ed.click(118, 82);
  await ed.save();
  assert.deepEqual(ed.objects('i1').map((o) => o.n), [1, 2, 3]);
  await ed.open();
  ed.tool('number');
  ed.click(300, 200);
  ed.drag(318, 218, 340, 240);
  await ed.save();
  const list = ed.objects('i1');
  assert.equal(list.length, 4);
  assert.ok(list[3].w > list[0].w + 10, '四隅のドラッグで大きくなる');
});

test('2-3: 番号の欄の 1〜999 以外は元の数のまま。999 の次は置かずに知らせる', async (t) => {
  const ed = await boot(t);
  const type = (x, v) => { ed.dbl(x, 100); const f = ed.$('.ie-number-input'); assert.ok(f.maxLength > 3, '4 文字目を切り捨てない'); f.value = v; ed.key('Enter'); };
  await ed.open();
  ed.tool('number');
  ed.click(100, 100);
  for (const bad of ['1000', '0', 'あ', '']) {
    type(100, bad);
    assert.match(ed.$('.ie-notice').textContent, /1〜999 の数にしてください。1 のままにしました/, bad);
  }
  type(100, '999');
  ed.click(200, 200);
  assert.equal(ed.$('.ie-notice').textContent, '番号は 999 までです');
  await ed.save();
  assert.deepEqual(ed.objects('i1').map((o) => o.n), [999]);
});

test('2-7: 保存できない時は、描いた内容が画面に残っていることを知らせ、移らない', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('number');
  ed.click(100, 100);
  const store = ed.api.store, commit = store.commit;
  store.commit = function (...a) { const r = commit.apply(this, a); store.lastSaveOk = false; return r; };
  ed.$('.ie-next').click();
  await waitFor(() => ed.$('#toast-host .toast'), { label: '通知' });
  const text = ed.$('#toast-host .toast').textContent;
  assert.match(text, /描いた内容はこの画面に残っています/);
  assert.doesNotMatch(text, /取り消しました/);
  await wait(10);
  assert.match(ed.$('.ie-count').textContent, /^1 /);
  store.commit = commit;
  store.lastSaveOk = true;
  await ed.save();
  assert.equal(ed.objects('i1').length, 1);
});

test('2-7: 保存する画像を作れない時と、中身のない画像になった時は、手順の画像を変えず、描いた内容を画面に残す', async (t) => {
  for (const broken of [() => 'data:,', () => '', () => { throw new Error('描画の失敗'); }]) {
    const ed = await boot(t);
    await ed.open();
    ed.tool('number');
    ed.click(100, 100);
    const lists = () => JSON.stringify(ed.api.store.state.checklists);
    const before = lists();
    const proto = ed.win.HTMLCanvasElement.prototype;
    const { toDataURL } = proto;
    proto.toDataURL = broken;
    const told = [];
    ed.win.alert = (m) => told.push(m);
    ed.$('.ie-next').click();
    await waitFor(() => told.length, { label: '失敗の知らせ' });
    assert.match(told[0], /^画像の保存に失敗しました: ./);
    await wait(10);
    assert.equal(lists(), before);
    assert.match(ed.$('.ie-count').textContent, /^1 /, '前の画像のまま');
    proto.toDataURL = toDataURL;
    await ed.save();
    assert.equal(ed.objects('i1').length, 1, 'もう一度保存できる');
  }
});

const gone = /編集している間に手順書から削除されたため、保存できません/;
test('2-7: 編集中に画像や手順が消された時は、保存・移動の時に理由を知らせ、描いた内容の扱いを選べる', async (t) => {
  const ed = await boot(t);
  const drawThen = async (remove) => {
    await ed.open('i1');
    ed.tool('number');
    ed.click(100, 100);
    ed.api.store.commit(remove);
  };
  await drawThen((s) => { s.checklists[0].sections[0].items.shift(); }); // 手順を削除
  const before = JSON.stringify(ed.api.store.state.checklists);
  ed.$('.ie-next').click();
  await waitFor(() => ed.dialog(), { label: '確認' });
  assert.match(ed.dialog(), gone);
  assert.deepEqual(ed.buttons(), ['編集に戻る', '画像をコピーして閉じる', '保存せずに閉じる']);
  ed.press('編集に戻る');
  await wait(10);
  assert.ok(ed.isOpen(), '描いた内容は残る');
  let copied = 0;
  ed.win.HTMLCanvasElement.prototype.toBlob = (f) => f(new ed.win.Blob(['x']));
  ed.win.ClipboardItem = class {};
  Object.defineProperty(ed.win.navigator, 'clipboard', { configurable: true, value: { write: async () => { if (!copied++) throw new Error('x'); } } });
  ed.win.alert = () => {};
  const copy = async () => { ed.$('.ie-save').click(); await waitFor(() => ed.dialog(), { label: '確認' }); ed.press('画像をコピーして閉じる'); await wait(10); };
  await copy();
  assert.ok(ed.isOpen(), 'コピーできない時は閉じない');
  await copy();
  assert.ok(!ed.isOpen());
  assert.equal(JSON.stringify(ed.api.store.state.checklists), before, '手順書は変わらない');
});

test('2-7: 編集中に前の画像が消されて番号がずれても、編集していた画像に保存する。変更がなければ、消されたことを知らせて隣へ移る', async (t) => {
  const ed = await boot(t);
  await ed.open('i3', 1);
  ed.tool('number');
  ed.click(100, 100);
  ed.api.store.commit((s) => { s.checklists[0].sections[1].items[0].images.shift(); });
  await ed.save();
  assert.equal(ed.item('i3').images.length, 1);
  assert.equal(ed.objects('i3', 0).length, 1);

  await ed.open('i1');
  ed.api.store.commit((s) => { s.checklists[0].sections[0].items[0].images = []; });
  ed.$('.ie-next').click();
  await waitFor(() => /入力する/.test(ed.$('.ie-where').textContent), { label: '隣の画像' });
  assert.equal(ed.$('.ie-count').textContent, '1 / 1枚');
  assert.equal(ed.$('.ie-notice').textContent, '前の画像は、手順書から削除されていました');
});

test('2-7: 2 枚あるうちの 1 枚目を編集中に、その画像だけが消された時、残った画像を上書きしない', async (t) => {
  const ed = await boot(t);
  await ed.open('i3', 0);
  ed.tool('number');
  ed.click(100, 100);
  ed.api.store.commit((s) => { s.checklists[0].sections[1].items[0].images.shift(); });
  ed.$('.ie-save').click();
  await waitFor(() => ed.dialog(), { label: '確認' });
  assert.match(ed.dialog(), gone);
  ed.press('保存せずに閉じる');
  await waitFor(() => !ed.isOpen(), { label: '閉じる' });
  assert.deepEqual([...ed.item('i3').images], [PIC(3)]);
});

test('2-7: 同じ画像が何枚あっても、編集していた画像にだけ保存する。決められない時は保存しない', async (t) => {
  const A = PIC(2), B = PIC(3), NEW = PIC(7), v1 = { v: 1, base: A, strokes: '', objects: [{ id: 'x', type: 'rect', x: 1, y: 1, w: 9, h: 9 }] };
  // [名前, 開いた時の並び, 編集する位置, ほかの操作（手順の画像と編集の元を直接変える）, 保存される位置（null は保存しない）]
  const cases = [
    ['1 枚目を Claude が変えた', [A, A], 0, (i) => { i.images[0] = NEW; i.imageEdits = [v1, null]; }, 0],
    ['2 枚目を編集中に、2 枚目を変えた', [A, A], 1, (i) => { i.images[1] = NEW; i.imageEdits = [null, v1]; }, 1],
    ['もう 1 枚の方を変えた', [A, A], 0, (i) => { i.images[1] = NEW; i.imageEdits = [null, v1]; }, 0],
    ['どちらか 1 枚を消した', [A, A], 0, (i) => { i.images = [A]; }, null],
    ['1 枚を消して、別の画像を足した', [A, A], 0, (i) => { i.images = [A, NEW]; }, null],
    ['前にほかの画像を足した', [A, A], 1, (i) => { i.images = [NEW, A, A]; }, 2],
    ['消した後に、隣の画像が同じ位置に来た', [A, B], 0, (i) => { i.images = [B, NEW]; }, null],
    ['消した後に、新しい画像を同じ位置に足した', [A, B], 0, (i) => { i.images = [NEW, B]; }, null],
    ['中身が変わった（同じ画像なし）', [A, B], 0, (i) => { i.images[0] = NEW; i.imageEdits = [v1, null]; }, 0],
    ['コピーした後に、元の方を変えた', [A, B], 0, (i, s) => { s.checklists[0].sections[0].items[1].images = [A]; i.images[0] = NEW; i.imageEdits = [v1, null]; }, null],
    ['ほかの手順へ移した', [A, B], 0, (i, s) => { s.checklists[0].sections[0].items[1].images = [A]; i.images = [B]; }, 'i2'],
  ];
  for (const [name, images, n, change, want] of cases) {
    await t.test(name, async (t2) => {
      const ed = await boot(t2);
      ed.api.store.commit((s) => { s.checklists[0].sections[1].items[0].images = images; });
      await ed.open('i3', n);
      ed.tool('number');
      ed.click(100, 100);
      ed.api.store.commit((s) => change(s.checklists[0].sections[1].items[0], s));
      const before = JSON.stringify(ed.api.store.state.checklists);
      ed.$('.ie-save').click();
      await waitFor(() => !ed.isOpen() || ed.dialog(), { label: '保存か確認' });
      if (want === null) {
        const left = JSON.parse(before)[0].sections.flatMap((x) => x.items).some((i) => i.images.includes(A));
        assert.match(ed.dialog(), left ? /この画像がどれか決められないため、保存できません/ : gone);
        assert.equal(JSON.stringify(ed.api.store.state.checklists), before);
        return;
      }
      assert.ok(!ed.isOpen());
      const [id, at] = want === 'i2' ? ['i2', 0] : ['i3', want];
      const was = JSON.parse(before)[0].sections.flatMap((s) => s.items);
      for (const it of was) it.images.forEach((src, k) => assert.equal(ed.item(it.id).images[k] === src, !(it.id === id && k === at), `${it.id}#${k}`));
      assert.deepEqual(ed.objects(id, at).map((o) => o.type), ['number']);
    });
  }
});

test('トリミング: 画像を読み込み終える前に押しても、範囲は画像全体から始まる', async (t) => {
  const ed = await boot(t, { paint: true });
  const Img = ed.win.Image;
  let release = null;
  ed.win.Image = class extends Img { // 読み込みを、合図するまで待たせる
    set src(v) { this._src = v; release = () => this.onload(); }
    get src() { return this._src; }
  };
  await ed.open('i1');
  ed.tool('crop');
  assert.ok(ed.$('.ie-crop-actions').hidden, '読み込む前は始めない');
  release();
  assert.ok(!ed.$('.ie-crop-actions').hidden);
  assert.ok(ed.$('.ie-tool[data-tool="crop"]').classList.contains('active'));
  ed.$('.ie-crop-apply').click(); // 範囲が画像全体なら、何も切り取らない
  assert.ok(ed.$('.ie-undo').disabled);
  assert.equal(ed.$('.ie-canvas').width, 400);
});

test('2-5: Claude の update は、受け付けたどの項目と値でも図形が変わる', async (t) => {
  const { api } = await boot(t);
  const { normalizeImageEdit, SHAPE_TYPES } = require('../checklist-ops');
  const values = { x: 60, y: 60, w: 33, h: 33, x1: 60, y1: 60, x2: 70, y2: 5, tipX: 90, tipY: 90, points: [[1, 1], [50, 60], [9, 80]], closed: false, text: '別', bold: false, n: 7, fontSize: 40, width: 9, opacity: 50, rotation: 30 };
  const colors = ['#123456', 'none', null];
  const base = { x: 5, y: 5, w: 20, h: 20, x1: 5, y1: 5, x2: 20, y2: 20, tipX: 30, tipY: 30, points: [[5, 5], [20, 5], [20, 20]], text: '文字', n: 1 };
  let accepted = 0;
  for (const type of SHAPE_TYPES) {
    const made = normalizeImageEdit({ add: [{ type, ...base, color: '#ff0000', ...(type !== 'number' && { fill: '#00ff00', textColor: '#0000ff' }) }] }, []).edit.add[0];
    const tries = [...Object.entries(values), ...['color', 'fill', 'textColor'].flatMap((k) => colors.map((v) => [k, v]))];
    for (const [k, v] of tries) {
      const r = normalizeImageEdit({ update: [{ id: 'a', [k]: v }] }, [{ id: 'a', type }]);
      if (r.error) continue;
      const o = Object.assign(api.aiShapeToObj(made, 400, 300, 1, []), { id: 'a' });
      const was = JSON.stringify(o);
      api.applyAiShapeFields(o, r.edit.update[0], 400, 300, 1);
      assert.notEqual(JSON.stringify(o), was, `${type} の ${k}: ${v}`);
      accepted += 1;
    }
  }
  assert.ok(accepted > 70, `受け付けた組み合わせ ${accepted}`);
});

test('2-5: Claude の番号と画面の番号を相互に変換する', async (t) => {
  const { api } = await boot(t);
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const o = api.aiShapeToObj({ type: 'number', x: 50, y: 50, fontSize: 14 }, 400, 300, 2, [{ type: 'number', n: 4 }]);
  assert.equal(o.n, 5, 'n を省くと最大値＋1');
  assert.deepEqual([o.x + o.w / 2, o.y + o.h / 2, o.w === o.h], [200, 150, true]);
  const s = plain(api.objToAiShape(Object.assign(o, { id: 'n1' }), 400, 300, 2));
  assert.deepEqual([s.type, s.n, s.x, s.y, s.fontSize], ['number', 5, 50, 50, 14]);
});

test('2-5: Claude が読み取った図形を、そのまま update に書いても断らない（文字の色が「なし」のデータも）', async (t) => {
  const { api } = await boot(t);
  const { normalizeImageEdit } = require('../checklist-ops');
  for (const type of ['text', 'callout']) {
    for (const [textColor, color, shown] of [[null, null, '#ff3b30'], [null, '#0070c0', '#0070c0'], ['#112233', '#0070c0', '#112233']]) {
      const o = { id: 'a', type, x: 40, y: 30, w: 80, h: 40, text: '文字', fs: 16, textColor, color, fill: null, lw: 2, tip: { x: 20, y: 90 } };
      const read = JSON.parse(JSON.stringify(api.objToAiShape(o, 400, 300, 1)));
      assert.equal(read.textColor, shown, '画面に表示している色を返す');
      const r = normalizeImageEdit({ update: [read] }, [{ id: 'a', type }]);
      assert.equal(r.error, undefined, `${type}: ${r.error}`);
    }
  }
});
