'use strict';
// ブラウザで開いた Claude 版: 保存できていない変更がある時だけ、閉じる前にブラウザの標準の確認を出す（docs/spec-claude-edition-mcp.md 6.3）。
// 本物の Chromium で、画面をそのまま開いた時と、別サイトの枠に入れた時に、タブを閉じて確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./keyboard-harness');
const { wait, until } = H;

let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });
const closeTest = (name, opts, fn) => test(name, async (t) => {
  started = started || H.launch();
  const { browser, reason } = await started;
  if (!browser) { t.skip(reason); return; }
  const s = await H.openApp(browser, opts);
  const asked = [];
  s.page.on('dialog', (d) => { asked.push(d.type()); d.dismiss().catch(() => {}); }); // ［キャンセル］
  // タブの✕と同じ。page.close() は、確認の窓を知らせずに閉じるため使わない
  const press = async () => {
    const page = await (s.page.createCDPSession ? s.page.createCDPSession() : s.page.context().newCDPSession(s.page));
    page.send('Page.close').catch(() => {});
    await wait(800);
    return [asked.splice(0), s.page.isClosed()];
  };
  try { await fn(Object.assign(s, { press, note: `#app .item[data-item="${s.ids[0]}"] [data-action="edit-note"]` })); assert.deepEqual(s.errors, []); } finally { await s.close().catch(() => {}); }
});
const store = (app, code) => app.evaluate((c) => { const { store: st } = window.__clmApp; new Function('st', c)(st); }, code);
const settled = (app) => until(() => app.evaluate(() => !window.clmUnsaved()), '保存の終わり');
const ASKED = [['beforeunload'], false];
const CLOSED = [[], true];

for (const framed of [false, true]) {
  const where = framed ? '別サイトの枠の中' : 'タブの全体';
  closeTest(`閉じる前の確認（${where}）: 打っている途中では出し、やめると字が残って保存される。保存済みの時は出さずに閉じる`, { framed }, async ({ app, page, press, note }) => {
    await settled(app);
    await app.click(note);
    await page.keyboard.press('Control+End');
    await page.keyboard.type('abc');
    assert.deepEqual(await press(), ASKED);
    await settled(app);
    assert.match(await app.evaluate((q) => document.querySelector(q).value, note), /abc$/);
    await app.click(note); // 欄にいるだけで、変えていない時
    assert.deepEqual(await press(), CLOSED);
  });
  closeTest(`閉じる前の確認（${where}）: 保存に失敗したまま・保存を止めたままの時は出す。［読み込み直す］では出さない`, { framed }, async ({ app, page, press, note }) => {
    await settled(app);
    await app.click(note);
    await app.evaluate(() => { window.__save = window.storageAPI.save; window.storageAPI.save = async () => ({ ok: false, error: '試験' }); });
    await store(app, "st.commit((s) => { s.checklists[0].title = '1'; });");
    await wait(200);
    assert.deepEqual(await press(), ASKED, '失敗');
    await app.evaluate(() => { window.storageAPI.save = window.__save; });
    await settled(app);
    await app.evaluate(() => { window.storageAPI.save = async () => ({ ok: false, conflict: true, error: '試験' }); });
    await store(app, "st.commit((s) => { s.checklists[0].title = '2'; });");
    await app.waitForSelector('.save-conflict-bar');
    assert.deepEqual(await press(), ASKED, '保存を止めた時');
    let asked = 0;
    page.on('dialog', () => { asked += 1; });
    await app.evaluate(() => { window.__old = true; });
    await app.click('.save-conflict-bar .btn');
    await until(() => app.evaluate(() => !window.__old && !!window.__clmApp).catch(() => false), '読み込み直した画面');
    assert.equal(asked, 0);
  });
}
closeTest('閉じる前の確認: 名寄せ辞書などの保存の途中でも出す。Claude のデスクトップアプリの中では出さない', {}, async ({ app, press, note }) => {
  await settled(app);
  await app.click(note);
  await app.evaluate(() => { window.__clmApp.showSaving(new Promise((done) => { window.__end = done; })); });
  assert.deepEqual(await press(), ASKED);
  await app.evaluate(() => { window.storageAPI.confirmClose = () => false; });
  assert.deepEqual(await press(), CLOSED);
});
