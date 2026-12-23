'use strict';
// 変更が多い時の反映の間と直後に、別の欄で打った文字が失われないことの試験（docs/spec-v1.3.0.md 0-7・0-8、docs/spec-ai-panel.md 8.1）。
// 反映の間は画面が 1 秒ほど止まる。その間もキーを送り、後で順番どおりに入ることを確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./keyboard-harness');
const { cpuClock } = require('./browser-harness');
const { wait, until } = H;

let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });
const click = (app, sel, label) => app.evaluate(([q, l]) => [...document.querySelectorAll(`${q} button`)].find((b) => b.textContent === l).click(), [sel, label]);

// n 件の手順のメモを変える返事を用意し、確認のカードが出るまで進める
async function many({ app, ids }, n) {
  await app.evaluate(([k, id]) => {
    const A = window.__clmApp;
    const list = A.currentChecklist().id;
    const section = (st) => st.checklists.find((c) => c.id === list).sections[0].items;
    A.store.commit((st) => {
      for (let i = 0; i < k; i += 1) section(st).push({ id: `L${i}`, text: `手順 ${i}`, done: false, caution: '', note: '', time: '', body: '', images: [] });
      const it = section(st).find((x) => x.id === id);
      it.note = 'あいう';
      it.body = '<p>あいう</p>';
    });
    A.showStep(list, id);
    window.pick = () => section(A.store.state);
    // 反映・元に戻すで、画面が止まっていた時間と、その間に押されて後から届いたキーの数
    window.stop = 0; window.late = 0;
    let last = performance.now();
    setInterval(() => { const now = performance.now(); window.stop = Math.max(window.stop, now - last); last = now; }, 10);
    window.addEventListener('keydown', (e) => { if (performance.now() - e.timeStamp > 150) window.late += 1; }, true);
  }, [n, ids[0]]);
  const reply = [...Array.from({ length: n }, (_, i) => ({ op: 'updateStep', stepId: `L${i}`, note: `直した ${i}` })), { done: true, summary: '直しました。' }].map((x) => JSON.stringify(x)).join('\n');
  await app.evaluate(([r]) => {
    const off = document.getElementById('cp-dedupe'); if (off.checked) off.click();
    window.__reply = [r];
    const x = document.getElementById('cp-instr'); x.value = 'メモを付けて'; x.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.cp-send .btn.primary').click();
  }, [reply]);
  await until(() => app.evaluate(() => !!document.querySelector('.cc-approval')), '確認のカード', 60000);
}
test('CSS に、画面の全体を調べる body:has(…)・html:has(…) を書かない（子だけを調べる :has(> …) は除く）', () => {
  const fs = require('fs');
  const path = require('path');
  const src = path.join(H.ROOT, 'artifact', 'src');
  for (const f of [path.join(H.ROOT, 'index.html'), ...fs.readdirSync(src).filter((x) => x.endsWith('.js')).map((x) => path.join(src, x))]) {
    assert.deepEqual(fs.readFileSync(f, 'utf8').split('\n').filter((x) => /^\s*(?:html|body|:root|#app)[^\s{]*:has\((?!>)[^{]*\{/.test(x)), [], path.basename(f));
  }
});
const WHOLE = (src, f) => (f === 'index.html' ? src.replace('html.is-toast-top #toast-host {', 'body:has([data-toast-top]) #toast-host {') : src);
for (const broken of [false, true]) {
  test(`${broken ? '壊した版: body:has(…) を使うと' : '1,000 件の変更のカードがある時も'}、1 字ごとの${broken ? '計算が長い' : '計算は短く、打つ速さが落ちない'}`, async (t) => {
    started = started || H.launch();
    const { browser, reason } = await started;
    if (!browser) { t.skip(reason); return; }
    const s = await H.openApp(browser, broken ? { edit: WHOLE } : {});
    try {
      const { page, app, ids } = s;
      await many(s, 1000);
      await app.click(`#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`);
      await wait(1500);
      const clock = await cpuClock(page); // CPU の時間で測る（ほかの処理の影響を受けない）
      const styles = () => clock('RecalcStyleDuration');
      const before = await styles();
      for (const ch of 'abcdefgh') await page.keyboard.type(ch);
      const each = (await styles() - before) / 8;
      t.diagnostic(`1 字あたり ${each.toFixed(1)} ミリ秒`);
      assert.ok(broken ? each > 60 : each < 40, `1 字あたり ${each} ミリ秒`);
    } finally { await s.close(); }
  });
}

for (const [n, where] of [[100, 'メモ'], [1000, 'メモ'], [1000, '本文'], [1000, '検索'], [1000, '枠の外']]) {
  test(`${n} 件の変更を反映して、すべて元に戻す間に、${where}で打っては止めるのを繰り返しても、文字も順番も変わらない`, async (t) => {
    started = started || H.launch();
    const { browser, reason } = await started;
    if (!browser) { t.skip(reason); return; }
    const s = await H.openApp(browser, { framed: where === '枠の外' });
    const { page, app, ids } = s;
    try {
      await many(s, n);
      const sel = { メモ: `#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`, 本文: `#app .item[data-item="${ids[0]}"] .rb-body`, 検索: '.tb-search input' }[where];
      const cdp = await (page.context && page.context().newCDPSession ? page.context().newCDPSession(page) : page.createCDPSession());
      let typed = '';
      const sent = [];
      const key = (ch) => { // 前のキーの返事を待たない（打つ速さは、画面が止まっても変わらないため）
        typed += ch;
        const common = { key: ch, code: `Key${ch.toUpperCase()}`, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) };
        sent.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, ...common }), cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common }));
      };
      let commits = 0; // 手順書の変更を始めた合図の数。画面が止まる前に届く
      page.on('console', (m) => { if (m.text() === 'clm-commit') commits += 1; });
      await app.evaluate(() => { const { store } = window.__clmApp; const real = store.commit; store.commit = function (...a) { console.debug('clm-commit'); return real.apply(this, a); }; });
      const during = async (done, label) => {
        let end = false;
        const watch = until(done, label, 90000).finally(() => { end = true; });
        for (let k = 0; !end; k += 1) {
          for (const ch of 'abcdefghijklmnop') { key(ch); await wait(60); }
          // 手を止めて、反映が始まるのを待つ。続きは、反映で画面が止まっている間に届く（時間の長さで決めると、パソコンが混んでいる時に、止まる前か後に届くため）
          const from = commits;
          for (const to = Date.now() + 4000; Date.now() < to && commits === from && !end;) await wait(5);
        }
        await watch;
        for (const ch of 'xyz') { key(ch); await wait(60); }
      };
      await click(app, '.cc-approval', 'すべて反映する');
      if (where === '枠の外') await page.click('#chat'); else await app.click(sel);
      if (sel && where !== '検索') await page.keyboard.press('End');
      await during(() => app.evaluate(() => window.pick().filter((x) => /^直した/.test(x.note)).length).then((k) => k === n), '反映');
      await until(() => app.evaluate(() => document.querySelector('.cp-status').hidden), '結果', 60000);
      const first = await app.evaluate(() => { const r = [Math.round(window.stop), window.late]; window.stop = 0; window.late = 0; return r; });
      setTimeout(() => { click(app, '.cp-entry', 'すべて元に戻す').catch(() => {}); }, 500);
      await during(() => app.evaluate(() => window.pick().filter((x) => /^直した/.test(x.note)).length).then((k) => k === 0), '元に戻す');
      await Promise.all(sent);
      await wait(1200);
      const got = where === '枠の外' ? await page.evaluate(() => document.querySelector('#chat').value) : await app.evaluate((q) => { const e = document.querySelector(q); return e.value === undefined ? e.textContent : e.value; }, sel);
      assert.equal(got, `${['メモ', '本文'].includes(where) ? 'あいう' : ''}${typed}`);
      if (where !== '枠の外') assert.equal(await app.evaluate((q) => document.activeElement === document.querySelector(q), sel), true, '入力先が残る');
      if (['メモ', '本文'].includes(where)) assert.equal(await app.evaluate(([id, f]) => { document.activeElement.blur(); return String(window.pick().find((x) => x.id === id)[f]).replace(/<[^>]*>/g, ''); }, [ids[0], where === 'メモ' ? 'note' : 'body']), got, '保存した内容');
      assert.deepEqual(s.errors, []);
      const second = await app.evaluate(() => [Math.round(window.stop), window.late]);
      t.diagnostic(`止まった時間 反映 ${first[0]} ミリ秒（その間のキー ${first[1]}）、元に戻す ${second[0]} ミリ秒（${second[1]}）、打った字 ${typed.length}`);
      if (n === 1000 && where !== '枠の外') assert.ok(first[1] + second[1] > 0, '止まっている間にも打っている');
    } finally { await s.close(); }
  });
}
