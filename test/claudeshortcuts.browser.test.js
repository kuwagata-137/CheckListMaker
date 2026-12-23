'use strict';
// 登録した指示の窓・指示欄の行・順番の実行を、Chromium の Claude 版の画面で動かす試験（docs/design-ai-editing.md 10.2、基準 9-3・9-4・9-5）
//   CLM_SHOT=フォルダ を付けて実行すると、1366×768 と 1920×1080 の明暗の画面を、そのフォルダに保存する
//   部品だけの試験。指示欄の「登録した指示」の行を、試験の中で作った行に入れ替えて動かす。つないだ画面は claudereuse.browser.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { browserPage, realClick } = require('./browser-harness');
const { LIMIT, fakeDb } = require('./artifact-harness');

const browserTest = browserPage(test, []);
const shot = async (page, name) => { if (process.env.CLM_SHOT) await page.screenshot({ path: path.join(process.env.CLM_SHOT, `${name}.png`) }); };
const setSize = (page, width, height) => (page.setViewportSize ? page.setViewportSize({ width, height }) : page.setViewport({ width, height }));
const LONG = '月次の請求書と領収書の手順の文末と枠の色と注意をまとめて整える';

async function open(url, browser, { width = 1366, height = 768, theme = 'light' } = {}) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  await setSize(page, width, height);
  await (page.emulateMedia ? page.emulateMedia({ colorScheme: theme }) : page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]));
  await (page.addInitScript || page.evaluateOnNewDocument).call(page, `{
    const LIMIT = ${LIMIT};
    window.__test__ = {};
    window.testDb = (${fakeDb})();
    for (const [k, v] of JSON.parse((window === window.top && sessionStorage.getItem('db')) || '[]')) window.testDb.docs.set(k, v);
    const sample = async () => ({ text: '{"done":true,"summary":""}', truncated: false });
    sample.json = async () => ({});
    sample.limits = async () => ({ maxPromptBytes: 262144, images: { mediaTypes: ['image/jpeg'], maxCount: 5, maxInputBytes: 5000000 } });
    window.claude = { use: async (name) => (name === 'db' ? window.testDb : name === 'sample' ? sample : null) };
  }`);
  const connect = async () => {
    await page.waitForFunction(() => window.__test__ && window.__test__.store && window.__clmApp && window.CLMShortcuts && !document.getElementById('tb-claude')?.hidden);
    await page.evaluate(async () => {
      const A = window.__clmApp;
      const T = window.__test__;
      if (!T.store.state.checklists.some((c) => c.id === 'c1')) {
        const cv = Object.assign(document.createElement('canvas'), { width: 800, height: 450 });
        const g = cv.getContext('2d');
        g.fillStyle = '#ffffff'; g.fillRect(0, 0, 800, 450); g.fillStyle = '#0f766e'; g.fillRect(0, 0, 800, 60); g.fillRect(600, 360, 140, 48);
        const pair = await T.storeImagePair(cv.toDataURL('image/png'));
        const item = (id, text, more) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', images: [], body: '' }, more);
        T.store.commit((s) => { s.checklists = [{ id: 'c1', title: '交通費を精算する手順', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 's1', title: '入力', items: [
          item('a', '利用日を入力して「確認へ進む」を押す', { images: [pair.thumb], imagesFull: [pair.full], imageEdits: [null] }), item('b', '申請番号を控える')] }] }]; });
        await T.store.flushPending();
      }
      A.goEditor('c1');
      await new Promise((r) => setTimeout(r, 300));
      if (document.getElementById('cp-panel')?.hidden !== false) document.getElementById('tb-claude').click();
      const api = window.CLMShortcuts.create({ get: (n) => window.storageAPI.knowledgeGet(n), save: (n, r) => window.storageAPI.knowledgeSave(n, r) });
      const context = () => ({ checklistId: (A.currentChecklist() || {}).id || null, stepId: A.shownStepId(), busy: false });
      window.scRan = [];
      const bar = api.bar({ context, onRun: (s) => window.scRan.push(s.name) });
      document.querySelectorAll('#cp-panel .cs-row').forEach((x) => x.remove()); // 指示欄の行は claudereuse.browser.test.js で確かめる。ここでは、部品の行に入れ替える
      document.getElementById('cp-instr-row').after(bar.node);
      document.addEventListener('clm:view', bar.sync);
      await api.load();
      bar.sync();
      Object.assign(window, { scApi: api, scBar: bar, scContext: context });
    });
  };
  await page.goto(url + '/');
  await connect();
  return { page, errors,
    reopen: async () => { await page.evaluate(async () => { await window.__test__.store.flushPending(); sessionStorage.setItem('db', JSON.stringify([...window.testDb.docs])); }); await page.reload(); await connect(); },
    press: (label, root = '.cs-dialog', at = 0) => realClick(page, ([l, r, n]) => [...document.querySelectorAll(`${r} button`)].filter((b) => b.textContent === l)[n], [label, root, at]),
    dialog: async () => { await page.evaluate(() => { document.querySelector('.cs-edit').focus(); document.querySelector('.cs-edit').click(); }); await page.waitForSelector('.cs-dialog #cs-name, .cs-dialog .cs-list'); },
    bar: () => page.evaluate(() => [...document.querySelectorAll('.cs-buttons button')].filter((b) => b.offsetParent).map((b) => b.textContent)) };
}
const layout = (page) => page.evaluate(() => {
  const box = document.querySelector('.cs-dialog');
  const b = box.getBoundingClientRect();
  const parts = [...box.children].filter((x) => x.getClientRects().length).map((x) => x.getBoundingClientRect());
  return { inside: b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth, overlap: parts.some((r, i) => i && r.top < parts[i - 1].bottom - 1),
    wide: [...box.querySelectorAll('*')].some((x) => x.tagName !== 'OPTION' && x.getBoundingClientRect().right > b.right + 1), last: parts[parts.length - 1].bottom <= b.bottom + 1 };
});
const FITS = { inside: true, overlap: false, wide: false, last: true };

browserTest('登録し、ボタンを押し、開き直した後も残る', async ({ url, browser }) => {
  const s = await open(url, browser);
  assert.deepEqual(await s.bar(), ['登録・編集…']);
  await s.dialog();
  await s.page.click('#cs-name'); await s.page.keyboard.type('受付手順の仕上げ');
  await s.page.click('#cs-step-0'); await s.page.keyboard.type('手順の文末を「〜ます」にそろえてください。');
  await s.press('＋ 続けて行う指示を追加');
  await s.page.keyboard.type('押すボタンに赤い枠を付けてください。');
  assert.deepEqual(await layout(s.page), FITS);
  await s.press('登録する');
  await s.page.waitForSelector('.cs-list');
  await s.press('閉じる');
  assert.equal(await s.page.evaluate(() => document.activeElement === document.body), true);
  await s.page.keyboard.press('Shift+Tab'); await s.page.keyboard.press('Tab');
  assert.equal(await s.page.evaluate(() => document.activeElement.textContent), '登録・編集…', 'Tab の続きの位置は、開いたボタン');
  assert.deepEqual(await s.bar(), ['受付手順の仕上げ', '登録・編集…']);
  await s.reopen();
  assert.deepEqual(await s.bar(), ['受付手順の仕上げ', '登録・編集…']);
  await s.press('受付手順の仕上げ', '.cs-buttons');
  assert.deepEqual(await s.page.evaluate(() => window.scRan), ['受付手順の仕上げ']);
  // 一覧の画面では押せない
  await s.page.evaluate(() => { location.hash = ''; });
  await s.page.waitForFunction(() => !window.__clmApp.currentChecklist());
  await s.page.evaluate(() => window.scBar.sync());
  assert.equal(await s.page.evaluate(() => document.querySelector('.cs-run').disabled), true);
  await shot(s.page, '登録_一覧の画面では押せない_1366x768_明');
  assert.deepEqual(s.errors, []);
  await s.page.close();
});

browserTest('順番の実行: 文章の指示と枠の指示を 1 回で反映し、［元に戻す］1 回で両方を戻す', async ({ url, browser }) => {
  const s = await open(url, browser);
  const r = await s.page.evaluate(async () => {
    const S = window.__test__.store;
    const pick = () => { const it = S.state.checklists[0].sections[0].items[0]; return { text: it.text, shapes: ((it.imageEdits || [])[0] || {}).objects?.length || 0, image: it.images[0] }; };
    const line = (...x) => x.map((v) => JSON.stringify(v)).join('\n');
    const answers = [line({ op: 'updateStep', stepId: 'a', text: '押します' }, { done: true, summary: 'そろえました。' }),
      line({ op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x: 74, y: 79, w: 20, h: 13 }] }, { done: true, summary: '枠を付けました。' }), line({ image: 'a#0', ok: true }, { done: true })];
    const before = pick();
    const undos = S.undoStack.length;
    const prompts = [];
    const middle = [];
    const images = { on: (d) => ({ prepare: async (list) => { const ids = list.map((x) => (typeof x === 'string' ? x : x.id)); for (const id of ids) await d.pixels(id); return { blobs: ids.map(() => new Blob()), ids, items: list.map((x) => (typeof x === 'string' ? { id: x, area: null } : { id: x.id, area: x.area || null })) }; }, pixels: d.pixels, encodeSheet: async () => null }) };
    const result = await window.CLMShortcuts.run({ shortcut: { id: 'z', name: '仕上げ', target: 'checklist', steps: ['文末をそろえる', '枠を付ける'] }, context: window.scContext(), jobOf: ({ n }) => ({ wantsImages: n === 2 }), flow: {
      bridge: window.__clmApp.aiBridge, lists: ['c1'], images, caps: await window.CLMFlow.capabilities({ imageLimits: { maxCount: 5, mediaTypes: ['image/jpeg'], maxInputBytes: 5e6 } }), ready: async () => {},
      ask: async (p) => { prompts.push(p); middle.push(JSON.stringify(pick()) === JSON.stringify(before)); return { text: answers.shift(), truncated: false }; },
      ui: { ask: async () => null, approve: async () => 'all', limit: async () => 'discard' },
      common: { ops: window.CLMOps, attachmentSection: () => '', maxPromptBytes: 262144, today: '2026-12-23', editEdge: 1024, mark: 'M4RK' } } });
    const after = pick();
    const n = S.undoStack.length - undos;
    S.undo();
    return { ended: result.ended, error: result.error && String(result.error.message || result.error), summaries: result.summaries, verified: result.verify.ok, before, after, back: pick(), n, middle, check: prompts[2] };
  });
  assert.equal(r.error, null);
  assert.equal(r.ended, 'applied');
  assert.deepEqual(r.summaries, ['1. そろえました。', '2. 枠を付けました。']);
  assert.deepEqual([r.after.text, r.after.shapes, r.n, r.verified], ['押します', 1, 1, 1]);
  assert.notEqual(r.after.image, r.before.image);
  assert.deepEqual(r.back, r.before);
  assert.deepEqual(r.middle, [true, true, true], '反映までは、手順書を変えない');
  assert.match(r.check, /1\. 文末をそろえる\n2\. 枠を付ける/, '枠の確認は、すべての指示を見て行う');
  await s.page.close();
});

for (const [width, height] of [[1366, 768], [1920, 1080]]) for (const theme of ['light', 'dark']) {
  browserTest(`登録した指示の見た目: ${width}×${height} ${theme}`, async ({ url, browser }) => {
    const tag = `${width}x${height}_${theme === 'light' ? '明' : '暗'}`;
    const s = await open(url, browser, { width, height, theme });
    await s.page.evaluate(() => { window.scApi.open({ initial: window.CLMShortcuts.initialOf({ texts: ['手順の文末を「〜ます」にそろえてください。', '押すボタンに赤い枠を付けてください。'] }) }); });
    await s.page.waitForSelector('#cs-name');
    await s.page.click('#cs-name');
    await s.page.keyboard.type('受付手順の仕上げ');
    assert.deepEqual(await layout(s.page), FITS);
    await shot(s.page, `登録_登録する欄_${tag}`);
    for (let i = 0; i < 3; i++) await s.press('＋ 続けて行う指示を追加');
    assert.deepEqual(await layout(s.page), FITS, '指示が 5 つでも、［登録する］まで画面に収まる');
    await shot(s.page, `登録_指示5つ_${tag}`);
    await s.press('登録する');
    await s.page.waitForFunction(() => !document.querySelector('.cs-dialog'));
    await shot(s.page, `登録_ボタン1つ_${tag}`);
    await s.page.evaluate(async (long) => {
      await window.scApi.add({ name: long, target: 'step', steps: [`${long}。`.repeat(6), '次'] });
      for (let i = 0; i < 12; i++) await window.scApi.add({ name: `業務 ${i} の点検`, target: 'checklist', steps: ['点検する'] });
    }, LONG.slice(0, 30));
    const bar = await s.page.evaluate(() => { const p = document.getElementById('cp-panel').getBoundingClientRect(); const all = [...document.querySelectorAll('.cs-buttons button')].filter((b) => b.offsetParent);
      return { wide: all.some((b) => b.getBoundingClientRect().right > p.right), lines: new Set(all.map((b) => b.offsetTop)).size, last: all.map((b) => b.textContent).slice(-2) }; });
    assert.equal(bar.wide, false);
    assert.ok(bar.lines <= (height < 800 ? 1 : 2), `${bar.lines} 行`);
    assert.match(bar.last[0], /^ほか \d+ 件を表示$/);
    assert.equal(bar.last[1], '登録・編集…');
    await shot(s.page, `登録_ボタン14個_${tag}`);
    await s.page.evaluate(() => { const b = document.querySelector('.cs-toggle'); b.focus(); b.click(); });
    assert.equal((await s.bar()).length, 16);
    assert.equal(await s.page.evaluate(() => { const p = document.querySelector('.cs-buttons').getBoundingClientRect(); return [...document.querySelectorAll('.cs-buttons button')].some((b) => b.getBoundingClientRect().right > p.right + 1); }), false, '長い名前のボタンも、欄からはみ出さない');
    assert.equal((await s.bar())[0], 'ボタンをたたむ');
    assert.ok(await s.page.evaluate(() => document.querySelector('.cp-send').getBoundingClientRect().bottom <= innerHeight), 'すべてのボタンを開いても、［Claudeに送る］が画面に収まる');
    await shot(s.page, `登録_ボタン14個を開く_${tag}`);
    await s.page.evaluate(() => { document.querySelector('.cs-toggle').click(); });
    assert.equal((await s.bar()).pop(), '登録・編集…');
    const focused = () => s.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(() => done(document.activeElement.className), 50))));
    assert.equal(await focused(), 'btn cs-toggle');
    await setSize(s.page, width - 60, height);
    assert.equal(await focused(), 'btn cs-toggle', '窓の大きさを変えても、フォーカスが外れない');
    await setSize(s.page, width, height);
    await s.dialog();
    assert.deepEqual(await layout(s.page), FITS);
    await shot(s.page, `登録_一覧_${tag}`);
    assert.deepEqual(await s.page.evaluate(() => [...document.querySelectorAll('.cs-list li:first-child p')].map((x) => x.textContent)), ['手順の文末を「〜ます」にそろえてください。　ほか 1 つの指示', '対象: 手順書全体　手本: 使わない'], '指示の文を先に書く');
    await s.press('削除', '.cs-dialog', 1);
    assert.deepEqual(await layout(s.page), FITS);
    await shot(s.page, `登録_削除の確認_${tag}`);
    assert.deepEqual(s.errors, []);
    await s.page.close();
  });
}
