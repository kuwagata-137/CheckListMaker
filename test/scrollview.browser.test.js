'use strict';
// 全件表示（v1.3.1。docs/spec-split-view.md 2.7）を、本物の Chromium で確かめる。
// 続けて閲覧できること・送り方・画像の大きさ・サムネイルの件数・［＋］・つまみのドラッグ・狭い画面・出力した HTML
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { launch } = require('./browser-harness');

const pic = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675"><rect width="100%" height="100%" fill="#35577d"/></svg>').toString('base64')}`;
const seed = () => [{ id: 'c1', title: '交通費を精算する手順', type: 'template', createdAt: 1, updatedAt: 1,
  sections: ['準備', '入力', '提出'].map((title, s) => ({ id: `s${s + 1}`, title, items: [1, 2, 3, 4].map((n) => ({
    id: `i${s * 4 + n}`, text: `手順の内容 ${s * 4 + n}`, done: false, note: n === 1 ? '補足' : '', time: '2', body: '', images: n === 2 ? [pic] : [] })) })) }];

let ready = null;
test.after(async () => { const b = ready && await ready; if (b && b.browser) await b.browser.close(); });
async function open(t, { width = 1440, height = 900, file = path.join(__dirname, '..', 'index.html'), hash = '#/c/c1' } = {}) {
  const b = await (ready ||= launch());
  if (!b.browser) { t.skip(b.reason); return null; }
  const page = await b.browser.newPage();
  t.after(() => page.close());
  await (page.setViewport || ((v) => page.setViewportSize(v))).call(page, { width, height });
  const init = (d) => { window.__test__ = {}; try { if (!sessionStorage.seeded) { localStorage.setItem('checklistmaker.v1', d); sessionStorage.seeded = '1'; } } catch (_) { /* 保存できない画面では、見本を使わない */ } };
  await (page.evaluateOnNewDocument || page.addInitScript).call(page, init, JSON.stringify({ checklists: seed(), settings: {} }));
  await page.goto(pathToFileURL(file).href + hash);
  await page.waitForFunction(() => document.querySelector('.tsb-card'));
  const settle = () => page.evaluate(() => new Promise((r) => { setTimeout(r, 150); }));
  await settle();
  const box = (s) => page.evaluate((q) => { const r = document.querySelector(q).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, b: r.bottom }; }, s);
  const order = () => page.evaluate(() => window.__test__.store.state.checklists[0].sections.map((s) => s.items.map((x) => (x.text ? x.id : '空')).join()).join('|'));
  return { page, settle, box, order, height };
}
// ページを上から下まで送り、見えた手順の id を集める
const readAll = (page) => page.evaluate(async () => {
  const seen = new Set();
  for (let last = -1; last !== window.scrollY;) {
    last = window.scrollY;
    document.querySelectorAll('#app .item').forEach((e) => { const r = e.querySelector('.item-text').getBoundingClientRect(); if (r.height && r.top > 100 && r.bottom < window.innerHeight) seen.add(e.dataset.item); });
    window.scrollBy(0, 300);
    await new Promise((r) => { setTimeout(r, 20); });
  }
  return seen.size;
});

test('スクロールだけで、全フェーズの全手順を閲覧できる（窓の幅 1920・1440・1000・640px）', async (t) => {
  for (const [width, height] of [[1920, 1000], [1440, 900], [1000, 700], [640, 700]]) {
    const b = await open(t, { width, height });
    if (!b) return;
    assert.equal(await readAll(b.page), 12, `${width}px`);
    assert.ok(await b.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width}px: 横に送る必要がない`);
  }
});

test('画像は v1.1.1（幅 782px）より小さくしない。サムネイルは、既定の幅で高さ 94px', async (t) => {
  for (const width of [1440, 1600, 1920]) {
    const b = await open(t, { width });
    if (!b) return;
    const img = await b.box('.item[data-item="i2"] .item-images img');
    assert.ok(img.w >= 782, `${width}px: ${img.w}`);
    assert.equal(Math.round((await b.box('.tsb-shot')).h), 94);
    assert.ok((await b.box('.tsb-card[data-item="i2"]')).h <= 132);
  }
});

test('サムネイルを押すと、手順が見える位置へ送り、すぐに入力できる。Tab で次の手順へ続けて移れる', async (t) => {
  const b = await open(t);
  if (!b) return;
  await b.page.evaluate(() => document.querySelector('.tsb-card[data-item="i11"]').click());
  await b.settle();
  const at = await b.box('.item[data-item="i11"]');
  assert.ok(at.y > 90 && at.b <= b.height + 1, JSON.stringify(at));
  await b.page.keyboard.type('X');
  assert.equal(await b.page.evaluate(() => document.querySelector('.item[data-item="i11"] .item-text').value), '手順の内容 11X');
  const at12 = () => b.page.evaluate(() => document.activeElement.closest('.item')?.dataset.item === 'i12');
  for (let n = 0; n < 12 && !await at12(); n++) await b.page.keyboard.press('Tab');
  assert.ok(await at12(), 'Tab 12 回以内で、次の手順へ移る');
});

test('［＋］で手順の間に追加できる', async (t) => {
  const b = await open(t);
  if (!b) return;
  const add = await b.box('.section[data-section="s1"] .item-add[data-index="1"]');
  await b.page.mouse.move(add.x + add.w / 2, add.y + add.h / 2);
  await b.page.mouse.down();
  await b.page.mouse.up();
  await b.settle();
  assert.equal(await b.order(), 'i1,空,i2,i3,i4|i5,i6,i7,i8|i9,i10,i11,i12');
});

test('手順の左のつまみをドラッグして、並べ替えられる', async (t) => {
  const c = await open(t);
  if (!c) return;
  await c.page.evaluate(() => document.querySelector('.item[data-item="i3"]').scrollIntoView({ block: 'center' }));
  await c.settle();
  const from = await c.box('.item[data-item="i3"] .grip');
  const to = await c.box('.item[data-item="i4"]');
  await c.page.mouse.move(from.x + 4, from.y + 8);
  await c.page.mouse.down();
  await c.page.mouse.move(from.x + 20, from.y + 60, { steps: 4 });
  await c.page.mouse.move(to.x + 200, to.y + to.h * 0.8, { steps: 8 });
  await c.page.mouse.move(to.x + 202, to.y + to.h * 0.8, { steps: 2 }); // 実際のマウスと同じように、止めた所でも位置を送る
  await c.settle();
  await c.page.mouse.up();
  await c.settle();
  assert.equal(await c.order(), 'i1,i2,i4,i3|i5,i6,i7,i8|i9,i10,i11,i12');
});

test('幅 390px でも、題名がほかの部品に重ならず、手順の内容の欄に 100px 以上の幅がある', async (t) => {
  const b = await open(t, { width: 390, height: 844 });
  if (!b) return;
  const title = await b.box('.title-input');
  const search = await b.box('.tb-search');
  assert.ok(title.w >= 100 && (title.b <= search.y || title.x + title.w <= search.x), JSON.stringify({ title, search }));
  assert.ok((await b.box('.item[data-item="i1"] .item-text')).w >= 100);
});

test('出力した HTML でも、スクロールだけで全手順を閲覧できる', async (t) => {
  const b = await open(t);
  if (!b) return;
  const html = await b.page.evaluate(() => window.__test__.buildStandaloneHtml(window.__test__.store.state.checklists[0]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-scroll-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'out.html');
  fs.writeFileSync(file, html);
  const c = await open(t, { file, hash: '' });
  assert.equal(await readAll(c.page), 12);
});
