'use strict';
// 画像編集の流れ（v1.3.0。docs/spec-image-editor-enhancements.md 27章）。
// 閉じる前の確認・描画設定の記憶・番号・前後の画像への移動と自動保存を、画像編集画面を開いて確かめる。
// jsdom には canvas が無いため、描画は何もしないスタブにする（見た目と画素の比較は実際のブラウザで確かめる）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor } = require('./harness');

const STORAGE_KEY = 'checklistmaker.v1';
const PIC = (n) => `data:image/jpeg;base64,PIC${n}`;
const item = (id, text, images = []) => ({ id, text, done: false, note: '', time: '', body: '', images });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(t, { settings = {} } = {}) {
  const state = {
    checklists: [{
      id: 'c1', title: '精算', type: 'template', createdAt: 1, updatedAt: 1,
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
    },
    isOpen: () => !!$('.ie-overlay'),
    dialog: () => { const m = $('.app-dialog-msg'); return m ? m.textContent : ''; },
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
    nav: async (cls, count) => { $(cls).click(); await waitFor(() => $('.ie-count') && $('.ie-count').textContent.startsWith(`${count} /`), { label: `${count} 枚目` }); },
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

test('2-1: 変更がある時は、キャンセル・Esc・背景のどれでも確認する。戻ると編集は残り、破棄すると手順書は変わらない', async (t) => {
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
    assert.equal(ed.dialog(), '変更を破棄しますか？');
    ed.press('編集に戻る');
    await wait(0);
    assert.ok(ed.isOpen() && !ed.dialog(), `${name}: 編集に戻る`);
  }
  ed.$('.ie-cancel').click();
  ed.press('破棄する');
  await waitFor(() => !ed.isOpen(), { label: '破棄で閉じる' });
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
  assert.equal(ed.dialog(), '変更を破棄しますか？');
  ed.press('編集に戻る');
  await wait(0);
  ed.$('.ie-undo').click();
  await wait(10);
  ed.$('.ie-cancel').click();
  await waitFor(() => !ed.isOpen(), { label: '確認なしで閉じる' });
  assert.equal(ed.dialog(), '');
});

test('2-2: 太さの変更を記憶し、ほかのツール・次に開いた画像・開き直しで使う。元に戻しても設定は戻らない', async (t) => {
  const ed = await boot(t);
  await ed.open();
  ed.tool('rect');
  ed.drag(50, 50, 150, 120); // 選択中の図形だけを変える
  const num = ed.$('.ie-size-num');
  num.value = '7';
  num.dispatchEvent(new ed.win.Event('input', { bubbles: true }));
  num.dispatchEvent(new ed.win.Event('change', { bubbles: true }));
  ed.tool('arrow');
  assert.equal(ed.$('.ie-size-num').value, '7', 'ほかのツールでも同じ値');
  await ed.save();
  assert.equal(ed.style().width, 7);
  assert.equal(ed.undoCount(), 1, '設定の記憶は「元に戻す」の回数に入らない');
  ed.api.store.undo();
  assert.equal(ed.objects('i1'), null, '画像の編集は 1 回で戻る');
  assert.equal(ed.style().width, 7, '設定は戻らない');
  await ed.open('i3', 0);
  assert.equal(ed.$('.ie-size-num').value, '7', '次に開いた画像でも同じ値');

  const again = await boot(t, { settings: { imageEditStyle: { ...ed.style() } } });
  await again.open();
  assert.equal(again.$('.ie-size-num').value, '7', '開き直した後も同じ値');
});

test('2-2: 記憶した値が壊れている時は、その項目だけ既定に戻す', async (t) => {
  const { api } = await boot(t);
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const def = plain(api.IE_STYLE_DEFAULT);
  for (const bad of [null, undefined, 'x', [], { width: -3, color: 'red', fill: 5, fontSize: '14', textColor: {} }]) {
    assert.deepEqual(plain(api.normalizeIeStyle(bad)), def);
  }
  assert.deepEqual(plain(api.normalizeIeStyle({ width: 5, color: 'url(x)', fill: '#00FF00' })), { ...def, width: 5, fill: '#00ff00' });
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
  assert.equal(api.nextNumber([{ type: 'number', n: 999 }]), 999);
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
  assert.match(ed.$('.ie-notice').textContent, /保存しました/);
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

test('2-5: Claude の番号と画面の番号を相互に変換する', async (t) => {
  const { api } = await boot(t);
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const o = api.aiShapeToObj({ type: 'number', x: 50, y: 50, fontSize: 14 }, 400, 300, 2, [{ type: 'number', n: 4 }]);
  assert.equal(o.n, 5, 'n を省くと最大値＋1');
  assert.deepEqual([o.x + o.w / 2, o.y + o.h / 2, o.w === o.h], [200, 150, true]);
  const s = plain(api.objToAiShape(Object.assign(o, { id: 'n1' }), 400, 300, 2));
  assert.deepEqual([s.type, s.n, s.x, s.y, s.fontSize], ['number', 5, 50, 50, 14]);
});
