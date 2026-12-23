'use strict';
// 「手本の手順書」の窓と「手本」の選択欄を、Chromium の Claude 版の画面で動かす試験（docs/design-ai-editing.md 10 章・10.1、基準 9-1・9-2・9-5）
//   CLM_SHOT=フォルダ を付けて実行すると、1366×768 と 1920×1080 の明暗の画面を、そのフォルダに保存する
//   部品だけの試験。指示欄の「手本」の選択欄を、試験の中で作った物に入れ替えて動かす。つないだ画面は claudereuse.browser.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { browserPage, realClick } = require('./browser-harness');
const { LIMIT, fakeDb } = require('./artifact-harness');

const browserTest = browserPage(test, []);
const shot = async (page, name) => { if (process.env.CLM_SHOT) await page.screenshot({ path: path.join(process.env.CLM_SHOT, `${name}.png`) }); };
const NAMES = ['交通費を精算する手順', 'ガス漏れ通報の受付手順', '新しい職員の受け入れ', '月次の請求書を発行する', '社内ネットワークに接続できない時に、情報システム課へ連絡する前に利用者が確かめることと、連絡する時に伝えること', '備品を発注する'];

const setSize = (page, width, height) => (page.setViewportSize ? page.setViewportSize({ width, height }) : page.setViewport({ width, height }));
async function open(url, browser, { width = 1366, height = 768, theme = 'light', count = 6 } = {}) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  await setSize(page, width, height);
  await (page.emulateMedia ? page.emulateMedia({ colorScheme: theme }) : page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]));
  // データベースの中身は、開き直しても残るように sessionStorage に置く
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
  const ready = async () => {
    await page.waitForFunction(() => window.__test__ && window.__test__.store && window.__clmApp && window.CLMExamples && !document.getElementById('tb-claude')?.hidden);
  };
  await page.goto(url + '/');
  await ready();
  await page.evaluate(async ({ NAMES, count }) => {
    const S = window.__test__.store;
    const items = (id, n, end) => Array.from({ length: n }, (_, i) => ({ id: `${id}-${i}`, text: `画面を確かめ${end}`, done: false, caution: '', note: '', time: '', images: [], body: '' }));
    S.commit((s) => {
      s.checklists = Array.from({ length: count }, (_, i) => ({ id: `c${i}`, title: NAMES[i] || `業務の手順 ${i}`, type: 'template', category: i % 2 ? '総務' : '', createdAt: 1, updatedAt: 1000 - i,
        sections: [{ id: `c${i}-s`, title: '本編', items: items(`c${i}`, i === 0 ? 8 : 12, i === 1 ? 'ます' : 'る') }] }));
    });
    await S.flushPending();
  }, { NAMES, count });
  // 指示欄を表示し、「対象」の下に選択欄を差し込む
  const connect = () => page.evaluate(async () => {
    const A = window.__clmApp;
    const S = window.__test__.store;
    A.goEditor('c0');
    await new Promise((r) => setTimeout(r, 300));
    if (document.getElementById('cp-panel')?.hidden !== false) document.getElementById('tb-claude').click();
    const api = window.CLMExamples.create({ get: (n) => window.storageAPI.knowledgeGet(n), save: (n, r) => window.storageAPI.knowledgeSave(n, r), checklists: () => S.state.checklists });
    const picker = api.picker({ currentId: () => (A.currentChecklist() || {}).id });
    document.querySelectorAll('#cp-example').forEach((x) => x.closest('.cp-target-row').remove()); // 指示欄の選択欄は claudereuse.browser.test.js で確かめる。ここでは、部品の選択欄に入れ替える
    document.querySelector('#cp-panel .cp-target-row').after(picker.node);
    document.addEventListener('clm:view', picker.sync);
    await api.load();
    Object.assign(window, { exApi: api, exPicker: picker, exSaved: () => (window.testDb.docs.get('meta/claude_examples') || { entries: [] }).entries.map((e) => e.checklistId) });
  });
  await connect();
  const reopen = async () => {
    await page.evaluate(() => sessionStorage.setItem('db', JSON.stringify([...window.testDb.docs])));
    await page.reload();
    await ready();
    await connect();
  };
  return { page, errors, reopen,
    rows: () => page.evaluate(() => [...document.querySelectorAll('.cx-list li > span')].map((x) => x.textContent)),
    options: () => page.evaluate(() => [...document.getElementById('cp-example').options].map((x) => x.textContent)),
    openDialog: async () => {
      await page.evaluate(() => { const s = document.getElementById('cp-example'); s.focus(); s.value = s.options[s.options.length - 1].value; s.dispatchEvent(new Event('change', { bubbles: true })); });
      await page.waitForFunction(() => document.querySelector('.cx-dialog') && !document.getElementById('cx-query').disabled);
    },
    press: (label, at = 0) => realClick(page, (x) => [...document.querySelectorAll('.cx-dialog button')].filter((b) => b.textContent === x.label)[x.at], { label, at }),
    count: (n) => page.waitForFunction((k) => document.querySelectorAll('.cx-list li').length === k && !document.querySelector('.cx-said').textContent.includes('保存しています'), ...(page.setViewportSize ? [n] : [{}, n])),
    find: async (word) => { await page.click('#cx-query'); await page.evaluate(() => { document.getElementById('cx-query').value = ''; }); await page.keyboard.type(word); } };
}
// 窓が画面に収まり、部品が重ならず、横にはみ出さないこと
const layout = (page) => page.evaluate(() => {
  const box = document.querySelector('.cx-dialog');
  const b = box.getBoundingClientRect();
  const parts = [...box.children].filter((x) => x.getClientRects().length).map((x) => x.getBoundingClientRect());
  return { inside: b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth, overlap: parts.some((r, i) => i && r.top < parts[i - 1].bottom - 1),
    wide: [...box.querySelectorAll('*')].some((x) => x.tagName !== 'OPTION' && x.getBoundingClientRect().right > b.right + 1), last: parts[parts.length - 1].bottom <= b.bottom + 1 };
});
const FITS = { inside: true, overlap: false, wide: false, last: true };

browserTest('登録・選択・外す・消した後・開き直した後', async ({ url, browser }) => {
  const s = await open(url, browser);
  await s.openDialog();
  assert.equal(await s.page.evaluate(() => document.activeElement.id), 'cx-title');
  await s.find('ガス');
  await s.page.keyboard.press('Enter');
  await s.count(1);
  assert.equal(await s.page.evaluate(() => document.activeElement.id), 'cx-query', '続けて探せる');
  await s.find('全');
  assert.equal(await s.page.evaluate(() => document.querySelector('.cx-dialog select').options.length), 0, '手順の数の表示は、検索の対象にしない');
  await s.find('受け入れ');
  await s.page.keyboard.press('ArrowDown');
  await s.page.keyboard.press('Enter');
  await s.count(2);
  assert.deepEqual(await s.rows(), ['ガス漏れ通報の受付手順（全 12 手順）', '新しい職員の受け入れ（全 12 手順）']);
  assert.deepEqual(await layout(s.page), FITS);
  await s.page.keyboard.press('Escape'); // 登録した後は、検索の語が残る
  if (await s.page.evaluate(() => !!document.querySelector('.cx-dialog'))) await s.page.keyboard.press('Escape');
  assert.equal(await s.page.evaluate(() => document.activeElement === document.body), true, '閉じた後は、選択欄にもボタンにも、入力先を残さない');
  await s.page.keyboard.press('Shift+Tab'); await s.page.keyboard.press('Tab');
  assert.equal(await s.page.evaluate(() => document.activeElement.id), 'cp-example', 'Tab の続きの位置は、選択欄');
  assert.deepEqual(await s.options(), ['使わない', 'ガス漏れ通報の受付手順', '新しい職員の受け入れ', '手本の手順書を登録・外す…']);
  await s.page.evaluate(() => { const e = document.getElementById('cp-example'); e.value = 'c1'; e.dispatchEvent(new Event('change')); });
  assert.equal(await s.page.evaluate(() => window.exPicker.read().id), 'c1');

  await s.reopen();
  assert.deepEqual(await s.options(), ['使わない', 'ガス漏れ通報の受付手順', '新しい職員の受け入れ', '手本の手順書を登録・外す…'], '開き直した後も残る');
  await s.page.evaluate(() => { const e = document.getElementById('cp-example'); e.value = 'c1'; e.dispatchEvent(new Event('change')); });
  // 手本に選んだ手順書を消す
  await s.page.evaluate(() => { window.__test__.store.commit((st) => { st.checklists = st.checklists.filter((c) => c.id !== 'c1'); }); window.exPicker.sync(); });
  assert.equal(await s.page.evaluate(() => window.exPicker.read()), null);
  assert.equal(await s.page.evaluate(() => document.getElementById('cp-example-note').textContent), '手本「ガス漏れ通報の受付手順」が削除されたため、「使わない」に戻しました。');
  await shot(s.page, '消した後_選択欄_1366x768_明');
  await s.openDialog();
  assert.equal((await s.rows())[0], 'ガス漏れ通報の受付手順（削除された手順書）');
  await shot(s.page, '消した後_窓_1366x768_明');
  await s.press('外す');
  await s.count(1);
  assert.deepEqual(await s.page.evaluate(() => window.exSaved()), ['c2']);
  assert.equal(await s.page.evaluate(() => document.activeElement.tagName), 'LI', '続けて押した Enter で、次の手本を外さない');
  assert.deepEqual(s.errors, []);
  await s.page.close();
});

for (const [width, height] of [[1366, 768], [1920, 1080]]) for (const theme of ['light', 'dark']) {
  browserTest(`窓の見た目: ${width}×${height} ${theme}`, async ({ url, browser }) => {
    const tag = `${width}x${height}_${theme === 'light' ? '明' : '暗'}`;
    const s = await open(url, browser, { width, height, theme, count: 80 });
    await s.openDialog();
    assert.deepEqual(await layout(s.page), FITS);
    await shot(s.page, `窓_0冊登録_${tag}`);
    for (const [i, word] of ['ガス', '社内ネットワーク', '備品'].entries()) { await s.find(word); await s.press('手本に登録'); await s.count(i + 1); }
    await s.find('手順 7');
    await s.page.keyboard.press('ArrowDown');
    await s.page.keyboard.press('ArrowDown');
    assert.equal(await s.page.evaluate(() => document.querySelector('.cx-dialog select').value), 'c17', '検索の欄から ↓ で一覧へ移って選べる');
    assert.deepEqual(await layout(s.page), FITS);
    await shot(s.page, `窓_80冊から検索_${tag}`);
    await s.find('受け入れ'); // 1 冊に決まった時は、選んだ状態になる
    assert.equal(await s.page.evaluate(() => document.querySelector('.cx-dialog select').value), 'c2');
    await shot(s.page, `窓_1冊に決まった時_${tag}`);
    await s.find('手順 7');
    for (let i = 0; i < 17; i++) await s.page.evaluate((id) => window.exApi.add(id), `c${20 + i}`);
    await s.count(20);
    assert.deepEqual(await layout(s.page), FITS, '20 冊登録しても、閉じるボタンまで画面に収まる');
    assert.ok(await s.page.evaluate(() => document.querySelector('.cx-list').clientHeight) >= 72);
    await shot(s.page, `窓_20冊_${tag}`);
    await s.press('閉じる');
    await s.page.evaluate(() => { const e = document.getElementById('cp-example'); e.value = 'c1'; e.dispatchEvent(new Event('change')); });
    await shot(s.page, `選択欄_${tag}`);
    assert.deepEqual(s.errors, []);
    await s.page.close();
  });
}
