'use strict';
// v1.3.2 の修正（docs/spec-v1.3.2.md）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { bootApp, waitFor, PX_JPEG, PX_PNG } = require('./harness');
const { cleanDocxInput } = require('../docx-postprocess');
const B = require('../mcp-bridge');
const { createFiles } = require('../data-files');

const item = (id, text, more = {}) => ({ id, text, done: false, note: '', time: '', body: '', images: [], ...more });
const seed = (more = {}) => [{ id: 'c1', title: '精算の手順', type: 'template', createdAt: 1, updatedAt: 1, sections: [
  { id: 's1', title: '準備', items: [item('i1', '一', more), item('i2', '二', more)] },
  { id: 's2', title: '入力', items: [item('i3', '三', more), item('i4', '四', more)] }] }];
async function boot(t, checklists = seed()) {
  const app = bootApp({ localStorage: { 'checklistmaker.v1': JSON.stringify({ checklists, settings: {} }) } });
  t.after(() => app.close());
  const T = await app.api();
  app.window.location.hash = '#/c/c1';
  await waitFor(() => app.document.querySelector('#thumbs .tsb-card'), { label: '編集画面' });
  const $ = (s) => app.document.querySelector(s);
  const ids = () => JSON.parse(JSON.stringify(T.store.state.checklists[0].sections.map((s) => s.items.map((x) => x.id))));
  const key = (k, more = {}) => (app.document.activeElement || app.document.body).dispatchEvent(new app.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more }));
  // 手順ごとに 500px の高さを与え、窓（768px）を at まで送った状態にする
  const scrollTo = (at) => {
    app.document.querySelectorAll('#app .item').forEach((el) => {
      el.getBoundingClientRect = () => {
        const top = ['i1', 'i2', 'i3', 'i4'].indexOf(el.dataset.item) * 500 - at;
        return { top, bottom: top + 500, left: 0, right: 800, width: 800, height: 500, x: 0, y: top };
      };
    });
  };
  return { app, T, $, ids, key, scrollTo, doc: app.document, win: app.window };
}
const toast = (b) => [...b.doc.querySelectorAll('#toast-host .toast')].map((x) => x.textContent).join('|');

test('見えている手順 — 最後に使った手順が画面の外の時は、Claude 版の「表示中の手順」も、見えている手順になる', async (t) => {
  const b = await boot(t);
  b.$('#thumbs .tsb-card[data-item="i1"]').click();
  b.scrollTo(0);
  assert.equal(b.win.__clmApp.shownStepId(), 'i1');
  b.scrollTo(1000);
  assert.equal(b.win.__clmApp.shownStepId(), 'i3');
});

test('Ctrl+V — 見えていない手順には貼らず、見えている手順を対象にする。1 つも見えない時は知らせる', async (t) => {
  const b = await boot(t);
  b.$('#thumbs .tsb-card[data-item="i1"]').click();
  b.doc.activeElement.blur();
  const paste = () => {
    const e = new b.win.Event('paste', { bubbles: true, cancelable: true });
    e.clipboardData = { items: [{ kind: 'file', type: 'image/png', getAsFile: () => new b.win.Blob(['x'], { type: 'image/png' }) }], getData: () => '' };
    b.doc.body.dispatchEvent(e);
    return e;
  };
  b.scrollTo(9000);
  assert.ok(paste().defaultPrevented);
  assert.match(toast(b), /手順を押して選んでから/);
  assert.ok(b.T.store.state.checklists[0].sections.every((s) => s.items.every((x) => !x.images.length)));
});

test('手順を追加 — 基準の手順が画面の外の時は、見えている手順のすぐ下に入れる', async (t) => {
  const b = await boot(t);
  b.$('#thumbs .tsb-card[data-item="i1"]').click();
  b.scrollTo(1000);
  b.$('#topbar [data-action="add-step-here"]').click();
  assert.deepEqual(b.ids().map((x) => x.length), [2, 3]);
  assert.equal(b.ids()[1][0], 'i3');
  assert.equal(b.ids()[1][2], 'i4');
});

test('Alt+↓ — 見えていない手順は動かさない。見えていれば動かす', async (t) => {
  const b = await boot(t);
  b.$('#thumbs .tsb-card[data-item="i1"]').click();
  b.scrollTo(1000);
  b.key('ArrowDown', { altKey: true });
  assert.deepEqual(b.ids()[0], ['i1', 'i2']);
  b.scrollTo(0);
  b.key('ArrowDown', { altKey: true });
  assert.deepEqual(b.ids()[0], ['i2', 'i1']);
});

test('作業を開始 — すべて完了している時は尋ね、印を外すと 1 回の「元に戻す」で戻る', async (t) => {
  const b = await boot(t, seed({ done: true }));
  const done = () => JSON.parse(JSON.stringify(b.T.store.state.checklists[0].sections.flatMap((s) => s.items.map((x) => x.done))));
  b.$('[data-action="play-section"][data-section="s2"]').click();
  await waitFor(() => b.$('.app-dialog-choices'), { label: '確認の窓' });
  assert.equal(b.$('.player-overlay'), null);
  b.$('.app-dialog-choices [data-dlg="b0"]').click();
  await waitFor(() => b.$('.player-overlay'), { label: '作業中の画面' });
  assert.deepEqual(done(), [true, true, false, false], 'そのフェーズだけ');
  b.T.store.undo();
  assert.deepEqual(done(), [true, true, true, true]);
});

test('作業を開始 — キャンセルでは何も変えない。未完了があれば尋ねない', async (t) => {
  const b = await boot(t, seed({ done: true }));
  b.$('[data-action="play-section"][data-section="s1"]').click();
  await waitFor(() => b.$('.app-dialog-choices'), { label: '確認の窓' });
  b.key('Escape');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(b.$('.player-overlay'), null);
  assert.ok(b.T.store.state.checklists[0].sections[0].items[0].done);
  const c = await boot(t);
  c.$('[data-action="play-section"][data-section="s1"]').click();
  assert.ok(c.$('.player-overlay'));
});

test('Esc — 表紙の窓は、打った文字を保存してから閉じる。押し続けでは閉じない', async (t) => {
  const b = await boot(t);
  b.$('#topbar [data-action="cover"]').click();
  const field = b.$('[data-rb-cover="subtitle"]');
  field.focus();
  field.innerHTML = '第 2 版';
  b.key('Escape', { repeat: true });
  assert.ok(b.$('.cover-editor'));
  b.key('Escape');
  assert.equal(b.$('.cover-editor'), null);
  assert.match(b.T.store.state.checklists[0].coverPage.subtitle, /第 2 版/);
});

test('表紙 — 開いて閉じただけで付いた時は、［元に戻す］付きで知らせる', async (t) => {
  const b = await boot(t);
  b.$('#topbar [data-action="cover"]').click();
  b.$('.cover-editor .modal-actions [data-close]').click();
  assert.match(toast(b), /表紙を付けました/);
  b.$('#toast-host .toast-action').click();
  assert.ok(!b.T.store.state.checklists[0].coverPage);
});

test('画像を編集 — 名前の付いたボタンがあり、キーで移れる', async (t) => {
  const b = await boot(t, seed({ images: [PX_JPEG] }));
  const btn = b.$('.item[data-item="i1"] button[data-action="edit-image"]');
  assert.equal(btn.textContent, '画像を編集');
  assert.equal(btn.tabIndex, 0);
});

test('所要時間 — 小数を合計に含め、全角の数字を半角に直す', async (t) => {
  const b = await boot(t);
  const { sumMinutes, minutesOf } = b.T.M;
  assert.equal(sumMinutes([{ time: '0.5' }, { time: '0.5' }, { time: '1.5' }, { time: '' }, {}]), 2.5);
  assert.equal(minutesOf('１０'), 10);
  assert.equal(minutesOf('約5'), 0);
  const el = b.$('.item[data-item="i1"] [data-action="edit-time"]');
  el.value = '５';
  el.dispatchEvent(new b.win.Event('change', { bubbles: true }));
  assert.equal(el.value, '5');
  assert.equal(b.T.store.state.checklists[0].sections[0].items[0].time, '5');
});

test('HTML 出力 — <!-- と <script があっても、読み戻せる', async (t) => {
  const text = 'HTML の <!-- と <script> を消す </script> -->';
  const b = await boot(t, [{ ...seed()[0], sections: [{ id: 's1', title: '', items: [item('i1', text)] }] }]);
  const src = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.ok(src.includes("JSON.stringify(state).replace(/</g, '\\\\u003c')"));
  const json = JSON.stringify({ text }).replace(/</g, '\\u003c');
  const doc = new b.win.DOMParser().parseFromString(`<script id="d" type="application/json">${json}</script><p id="p"></p>`, 'text/html');
  assert.equal(JSON.parse(doc.getElementById('d').textContent).text, text);
  assert.ok(doc.getElementById('p'));
  const skill = fs.readFileSync(path.join(__dirname, '../plugins/checklist-maker/skills/checklist-maker/scripts/json-to-html.mjs'), 'utf8');
  assert.ok(skill.includes("replace(/</g, '\\\\u003c')"));
});

test('取り込み — 同じ ID の 2 冊目に新しい ID を付ける', async (t) => {
  const b = await boot(t);
  const list = b.T.M.splitSameIds([{ id: 'x', title: '甲' }, { id: 'x', title: '乙' }, { id: 'y' }]);
  assert.equal(list[0].id, 'x');
  assert.notEqual(list[1].id, 'x');
  assert.equal(list[2].id, 'y');
});

test('Word の前の点検 — 制御文字を除き、読めない画像を文字に替える', () => {
  const icns = Buffer.alloc(32); icns.write('icns', 0); icns.writeUInt32BE(32, 4); icns.write('ic07', 8);
  const bad = `<img src="data:image/png;base64,${icns.toString('base64')}" alt="x">`;
  const good = `<img src="${PX_PNG}"><img alt="a" src="${PX_JPEG}">`;
  const { html, meta } = cleanDocxInput(`<p>一\v二\u0001三😀\uD800</p>${good}${bad}`, { title: '題\u0008\v名', n: 1, list: [{ a: '\u0000b' }] });
  assert.equal(html, `<p>一<br />二三😀</p>${good}（表示できない画像）`);
  assert.deepEqual(meta, { title: '題 名', n: 1, list: [{ a: 'b' }] });
});

test('MCP の出力 — 指定がなければ上書きせず、失敗しても前の内容を残し、データのフォルダには書かない', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-out-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.json');
  fs.writeFileSync(file, '前');
  const run = (payload, more = {}) => B.writeExport({ payload: { format: 'json', title: 't', path: file, text: '新', ...payload }, documentsDir: dir, builders: {}, ...more });
  assert.equal((await run({})).filePath, path.join(dir, 'a(2).json'));
  assert.equal(fs.readFileSync(file, 'utf8'), '前');
  assert.equal((await run({ overwrite: true })).filePath, file);
  assert.equal(fs.readFileSync(file, 'utf8'), '新');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a(2).json', 'a.json'], '途中のファイルを残さない');
  const data = path.join(dir, 'Data');
  fs.mkdirSync(data);
  for (const p of [path.join(data, 'checklists.json'), path.join(data, 'sub', 'x.json')]) await assert.rejects(run({ path: p, overwrite: true }, { dataDir: data }), /データのフォルダ/);
});

test('checklists.json — 一覧がなく、控えにはある時は、控えから戻す。控えもなければ、そのまま使う', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-data-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'checklists.json');
  fs.writeFileSync(file, '{}');
  fs.writeFileSync(`${file}.bak`, JSON.stringify({ checklists: seed(), settings: {} }));
  const got = await createFiles(fs.promises, path.sep).createState(dir).load();
  assert.equal(JSON.parse(got.json).checklists.length, 1);
  assert.equal(got.broken.count, 1);
  fs.rmSync(`${file}.bak`);
  fs.writeFileSync(file, '{"settings":{"theme":"dark"}}');
  const alone = await createFiles(fs.promises, path.sep).createState(dir).load();
  assert.equal(JSON.parse(alone.json).settings.theme, 'dark');
  assert.equal(alone.broken, null);
});

test('本体の窓 — ほかのページへの移動は止め、同じページの読み込み直しは通す', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const code = src.match(/const pageOf = .*;\n[\s\S]*?webContents\.on\('will-navigate'.*\n/)[0];
  let handler;
  const mainWin = { webContents: { getURL: () => 'file:///app/index.html#/c/c1', on: (_n, f) => { handler = f; } } };
  new Function('mainWin', code)(mainWin); // eslint-disable-line no-new-func
  const stopped = (url) => { let n = 0; handler({ preventDefault: () => { n++; } }, url); return n === 1; };
  assert.equal(stopped('https://example.com/'), true);
  assert.equal(stopped('file:///other/index.html'), true);
  assert.equal(stopped('file:///app/index.html#/c/c1'), false);
});
