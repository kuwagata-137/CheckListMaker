'use strict';
// 手順書の一覧の、スクロールの位置とフォーカスの試験と、画像の拡大の注意の帯の試験（docs/spec-category-caution.md 3・4 章）。
// jsdom には画面の配置がないため、Chromium で確かめる。Chromium が見つからない時は省略する。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP = pathToFileURL(path.join(__dirname, '..', 'index.html')).href;

async function launch() {
  const tried = [];
  for (const name of ['puppeteer', 'playwright', '/opt/node22/lib/node_modules/playwright']) {
    let lib;
    try { lib = require(name); } catch (_) { tried.push(`${name} がない`); continue; }
    try {
      return name === 'puppeteer' ? await lib.launch({ headless: true, args: ['--no-sandbox'] }) : await lib.chromium.launch();
    } catch (e) { tried.push(`${name} の Chromium を起動できない（${String(e.message).split('\n')[0]}）`); }
  }
  return { reason: `Chromium が見つからないため省略: ${tried.join('、')}` };
}

let ready = null;
test.after(async () => { const b = ready && await ready; if (b && b.close) await b.close(); });

// 手順書 60 冊（分類は 総務・経理・人事・分類なし、6 冊に 1 冊は ToDo 型）を入れた一覧を開く
function homeTest(name, fn) {
  test(name, async (t) => {
    ready = ready || launch();
    const browser = await ready;
    if (browser.reason) { t.skip(browser.reason); return; }
    const page = await browser.newPage();
    try {
      const size = { width: 1366, height: 768 };
      await (page.setViewportSize ? page.setViewportSize(size) : page.setViewport(size));
      await page.goto(APP);
      await (page.addInitScript ? page.addInitScript(() => { window.__test__ = {}; }) : page.evaluateOnNewDocument(() => { window.__test__ = {}; }));
      await page.reload();
      await page.waitForFunction(() => window.__test__ && window.__test__.store);
      await page.evaluate(() => {
        const { M, store } = window.__test__;
        store.commit((s) => {
          s.checklists.length = 0;
          for (let i = 0; i < 60; i++) {
            const c = M.setCategory(M.createChecklist(i % 6 === 5 ? 'todo' : 'template', `手順書 ${String(i + 1).padStart(2, '0')}`), ['総務', '経理', '人事', ''][i % 4]);
            Object.assign(c, { id: `k${i + 1}`, createdAt: 1e12 - i * 1e8, updatedAt: 1e12 - i * 1e8 });
            s.checklists.push(c);
          }
        });
        window.look = () => {
          const bar = document.getElementById('topbar').getBoundingClientRect().bottom;
          const first = document.querySelector('.cards > *').getBoundingClientRect();
          const el = document.activeElement;
          const card = el.closest('.card');
          const at = el.getBoundingClientRect();
          return { count: document.querySelectorAll('.card').length, top: first.top >= bar && first.bottom <= innerHeight, y: Math.round(scrollY),
            focus: card ? `${card.dataset.id} ${el.textContent}` : el.textContent.replace(/\s+/g, ' ').trim(), seen: at.top >= bar && at.bottom <= innerHeight };
        };
        window.press = (sel) => document.querySelector(sel).click();
      });
      await fn(page, {
        look: () => page.evaluate(() => window.look()),
        press: (sel) => page.evaluate((x) => window.press(x), sel),
        down: (y) => page.evaluate((v) => window.scrollTo(0, v), y),
      });
    } finally { await page.close(); }
  });
}

homeTest('一覧を下へスクロールした後でも、絞り込み・検索・並び順を変えると、一覧の先頭を表示する', async (page, { look, press, down }) => {
  const changes = [
    ['分類', () => press('.home-type[data-category="総務"]'), 15],
    ['種類', () => press('.home-type[data-type="todo"]'), 0], // 総務の ToDo は 0 冊。その旨の文が見える
    ['「すべて」に戻す', () => press('[data-action="home-show-all"]'), 60],
    ['検索', () => page.type('#tb-search', '手順書 0'), 15],
    ['検索で 0 冊', () => page.type('#tb-search', 'ない言葉'), 0],
    ['検索をやめる', () => page.keyboard.press('Escape'), 60],
    ['並び順', () => page.evaluate(() => { const s = document.querySelector('[data-home-sort]'); s.selectedIndex = 1; s.dispatchEvent(new Event('change', { bubbles: true })); }), 60],
  ];
  for (const [name, change, count] of changes) {
    await down(1200);
    await change();
    const r = await look();
    assert.deepEqual([r.count, r.top], [count, true], `${name}: ${JSON.stringify(r)}`);
  }
  // 言葉を変えずに検索欄へ移っただけの時は、位置を変えない
  await page.type('#tb-search', '手順書');
  await page.evaluate(() => document.activeElement.blur());
  await down(1200);
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control');
  assert.equal((await look()).y, 1200);
});

// 窓を閉じた後は、ボタンを入力先にしない（続けて押した Enter で、何も起きない。Space は test/windows.browser.test.js）。Tab の続きの位置だけが、そのボタンにある
async function resume(page, look) {
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true, 'ボタンを入力先にしない');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => !document.querySelector('.modal-overlay')), true, '続けて押しても、窓を開かない');
  await page.keyboard.press('Tab');
  await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 30))); // この後のプログラムの click を、Tab の続きと数えさせない
  return look();
}

homeTest('分類の変更と［元に戻す］では、今の位置を保つ', async (page, { look, press, down }) => {
  await down(1200);
  const id = await page.evaluate(() => [...document.querySelectorAll('.card')].find((c) => c.getBoundingClientRect().top > 300).dataset.id);
  await press(`.card[data-id="${id}"] [data-action="category"]`);
  await page.evaluate(() => { document.querySelector('.cat-name').value = '営業'; });
  await press('.modal-overlay [data-ok]');
  await page.waitForFunction(() => !document.querySelector('.modal-overlay'));
  assert.equal((await look()).y, 1200);
  assert.equal((await resume(page, look)).focus, `${id} 分類`);
  await press('[data-action="undo"]');
  assert.equal((await look()).y, 1200);
});

homeTest('絞り込んだまま分類を変えて行が消えた時は、次の行・前の行・一覧の先頭の順に、Tab の続きの位置を移す', async (page, { look, press }) => {
  const change = async (id) => {
    await press(`.card[data-id="${id}"] [data-action="category"]`);
    await press('.modal-overlay [data-cat="経理"]');
    assert.equal((await look()).focus, '変更', '使用中の分類を押すと、［変更］へ移る');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('.modal-overlay'));
    const r = await resume(page, look);
    assert.ok(r.seen, `${id}: 続きの位置にある物が見える ${JSON.stringify(r)}`);
    return r.focus;
  };
  await press('.home-type[data-category="人事"]');
  assert.equal(await change('k3'), 'k7 分類', '次の行');
  assert.equal(await change('k59'), 'k55 分類', '最後の行の時は、前の行');
  await press('.home-type[data-category=""]');
  await press('.home-type[data-type="todo"]');
  const left = await page.evaluate(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id));
  for (const id of left.slice(1)) await change(id);
  assert.equal(await change(left[0]), '種類と分類を「すべて」に戻す', '行がなくなった時は、一覧の先頭の操作できる物');
});

homeTest('画像の拡大の注意は 2 行までにし、入りきらない時だけ、閉じると読めることを書く', async (page) => {
  const show = (caution) => page.evaluate((text) => {
    const zoom = window.__test__.openImageZoom({ images: ['data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=='], caution: text });
    const [box, line, more] = ['.iz-caution', '.iz-caution-text', '.iz-caution-more'].map((x) => document.querySelector(x));
    const r = { lines: Math.round(line.clientHeight / parseFloat(getComputedStyle(line).lineHeight)), more: more.getClientRects().length > 0, wide: box.scrollWidth > box.clientWidth };
    zoom.close();
    return r;
  }, caution);
  assert.deepEqual(await show('申請した後は、金額を直せません'), { lines: 1, more: false, wide: false });
  assert.deepEqual(await show('申請した後は、金額を直せません。'.repeat(30)), { lines: 2, more: true, wide: false });
});

homeTest('左の欄は、一覧の先頭を表示している時も画面に収まり、選んだ分類のボタンが見える', async (page, { press, down }) => {
  await page.evaluate(() => {
    const { M, store } = window.__test__;
    store.commit((s) => s.checklists.forEach((c, i) => M.setCategory(c, i % 13 ? `分類 ${String(i % 13).padStart(2, '0')}` : '')));
  });
  const nav = () => page.evaluate(() => {
    const on = document.querySelector('.is-category [aria-pressed="true"]').getBoundingClientRect();
    const box = document.querySelector('.home-filter-list').getBoundingClientRect();
    return { y: Math.round(scrollY), fits: document.querySelector('.home-types').getBoundingClientRect().bottom <= innerHeight, seen: on.top >= box.top - 1 && on.bottom <= Math.min(box.bottom, innerHeight) + 1 };
  });
  for (const [width, height] of [[1366, 768], [1366, 680], [700, 680]]) {
    const size = { width, height };
    await (page.setViewportSize ? page.setViewportSize(size) : page.setViewport(size));
    for (const name of ['', '分類 01', '分類 12']) {
      await down(1200);
      await press(`.home-type[data-category="${name}"]`);
      assert.deepEqual(await nav(), { y: 0, fits: true, seen: true }, `${width}×${height} ${name || '分類なし'}`);
    }
  }
  // 選んだ後に窓を低くした時も、編集画面から戻った時も、見える
  await press('.home-type[data-category=""]');
  await (page.setViewportSize ? page.setViewportSize({ width: 1366, height: 600 }) : page.setViewport({ width: 1366, height: 600 }));
  await page.waitForFunction(() => document.querySelector('.home-types').getBoundingClientRect().bottom <= innerHeight);
  for (const end = Date.now() + 5000; !(await nav()).seen && Date.now() < end;) await new Promise((done) => setTimeout(done, 40)); // 分類の欄は、窓の大きさが変わった知らせの後に送るため、少し待つ
  assert.ok((await nav()).seen);
  await press('.card .card-open');
  await page.waitForFunction(() => document.querySelector('.title-input'));
  await page.evaluate(() => { location.hash = '#/'; });
  await page.waitForFunction(() => document.querySelector('.home-types'));
  assert.ok((await nav()).seen);
});
