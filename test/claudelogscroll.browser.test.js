'use strict';
// 会話の履歴の送り方（docs/spec-ai-panel.md 2.4）。履歴が 1 件以上ある時も、カードと結果の先頭が枠の中に見えることと、利用者が実際に送った後は動かないことを、Chromium で確かめる
//   SHOT_DIR=フォルダ を付けて実行すると、画像を保存する
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { open, row, DONE, note } = require('./panel-browser');

const browserTest = browserPage(test, [], { scrollbars: true });
const SIZES = [[1366, 768], [1366, 650], [1024, 768], [1920, 1080]];
const LONG = '月末の締めの前に、領収書の枚数と金額を、一覧と見比べて確かめる。';
const DEL = { op: 'deleteStep', stepId: 'd' };
const ASK = { op: 'ask', question: 'どの手順を消しますか。', options: [{ label: '手順 3' }, { label: '手順 4' }] };
const plan = (no) => ({ op: 'plan', place: 'p1', plan: no, title: `案${no}`, operations: [note('a', `案${no}の文`)] });
const shot = (t, name) => (process.env.SHOT_DIR ? t.page.screenshot({ path: `${process.env.SHOT_DIR}/log-${name}.png` }) : null);
const settle = (t) => t.page.waitForTimeout(200);
// 要素の先頭（36px 分）が、履歴の枠の中に見えるか
const seen = (t, sel) => t.run((q) => {
  const [log, el] = [document.querySelector('.cp-log'), [...document.querySelectorAll(`.cp-entry:last-child ${q}`)].pop()];
  if (!el || !el.getClientRects().length) return `${q} がない`;
  const [b, r] = [log.getBoundingClientRect(), el.getBoundingClientRect()];
  return r.top >= b.top - 2 && Math.min(r.top + 36, r.bottom) <= b.bottom + 2 ? '見える' : `見えない（枠 ${Math.round(b.top)}〜${Math.round(b.bottom)}、${q} ${Math.round(r.top)}〜${Math.round(r.bottom)}）`;
}, sel);
// 送る動きが終わった後の位置
async function top(t) {
  let was = null;
  for (;;) {
    const now = await t.run(() => Math.round(document.querySelector('.cp-log').scrollTop));
    if (now === was) return now;
    was = now;
    await t.page.waitForTimeout(120);
  }
}
// 実際のマウスとキーで送る。返事は 300 ミリ秒待たせて（window.slow）、処理の状況の行数が変わるようにする
async function send(t, text, ...answers) {
  await t.run((list) => {
    window.answers.push(...list);
    for (const id of ['cp-dedupe', 'cp-revise-mode']) { const x = document.getElementById(id); if (x && x.checked) x.click(); }
  }, answers);
  await realClick(t.page, () => document.getElementById('cp-instr'));
  await t.page.keyboard.type(text);
  await realClick(t.page, () => document.querySelector('.cp-send .btn.primary'));
}
const done = async (t, n) => { await t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k && document.querySelector('.cp-status').hidden, n); await settle(t); };
async function begin(s, [width, height], n = 1) {
  const t = await open(s);
  await t.page.setViewportSize({ width, height });
  await t.run(() => { window.slow = 300; });
  for (let i = 0; i < n; i++) {
    await send(t, `直して ${i + 1}`, row(note('a', `${LONG}${i}`), note('b', `${LONG}${i}`), DONE));
    await done(t, i + 1);
    assert.equal(await seen(t, '.cp-result'), '見える', `${width}×${height}: 初めの結果 ${i + 1}`);
  }
  return t;
}
const CARDS = {
  確認: { sel: '.cc-approval', answers: [row(DEL, note('a', '新しい文'), DONE)], press: 'すべて反映する', end: '.cp-result' },
  途中の失敗: { sel: '.cc-limit', answers: [`${row(note('a', '途中まで'))}\n{"op":"upd`, { code: 'rate_limited' }], press: 'できた所までを反映する', end: '.cp-result' },
  質問: { sel: '.cc-question', answers: [row(ASK), row(note('c', '答えた後の文'), DONE)], press: 'おまかせで編集する', end: '.cp-result' },
  案の比較: { sel: '.cc-offer', answers: [row(plan(1), plan(2), DONE)], compare: true },
};

for (const size of SIZES) {
  const name = size.join('×');
  browserTest(`履歴がある時も、確認・途中の失敗・質問・案の比較のカードと、反映の結果・失敗の理由が、枠の中に見える（${name}）`, async (s) => {
    for (const n of [1, 2]) {
      for (const [what, c] of Object.entries(CARDS)) {
        const t = await begin(s, size, n);
        if (c.compare) await t.run(() => document.getElementById('cp-compare').click());
        await send(t, '前の指示とは別の所を直して', ...c.answers);
        await t.card(c.sel);
        await settle(t);
        assert.equal(await seen(t, c.sel), '見える', `${name} 履歴 ${n} 件 ${what}`);
        if (n === 1) await shot(t, `${name}-${what}`);
        if (c.press) {
          await t.press(c.press, c.sel);
          await done(t, n + 1);
          assert.equal(await seen(t, c.end), '見える', `${name} 履歴 ${n} 件 ${what}の後の結果`);
          if (n === 1) await shot(t, `${name}-${what}-結果`);
        }
        await t.page.close();
      }
      const t = await begin(s, size, n);
      await send(t, '失敗する指示', { code: 'rate_limited' });
      await done(t, n + 1);
      for (const q of ['.cp-result', '.cp-msg.is-error']) assert.equal(await seen(t, q), '見える', `${name} 履歴 ${n} 件 失敗`);
      const texts = await t.run(() => [...document.querySelectorAll('.cp-entry:last-child .cp-result > p')].map((p) => p.textContent));
      assert.ok(/^手順書は変更していません。./.test(texts[0]) && /^処理時間 /.test(texts[1]), texts.join(' / '));
      assert.equal(await t.run(() => { const [m, l] = [document.querySelector('.cp-entry:last-child .cp-msg.is-error'), document.querySelector('.cp-log')]; return m.getBoundingClientRect().bottom <= l.getBoundingClientRect().bottom + 2; }), true, `${name}: 失敗の理由を最後まで読める`);
      if (n === 1) await shot(t, `${name}-失敗`);
      await t.page.close();
    }
    assert.deepEqual(s.errors, []);
  });
}

browserTest('利用者が履歴を実際に送った後は、カードと結果が出ても動かさず、通知の［表示］で移れる。最後まで戻した時と、次の指示を送った時は、見せる', async (s) => {
  const over = (t) => t.run(() => { const r = document.querySelector('.cp-log').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.right - 4, r.bottom - 4, r.top]; });
  const WAYS = {
    ホイール: async (t) => { const [x, y] = await over(t); await t.page.mouse.move(x, y); await t.page.mouse.wheel(0, -160); },
    キー: async (t) => { await t.run(() => document.querySelector('.cp-log').focus({ preventScroll: true })); await t.page.keyboard.press('PageUp'); },
    スクロールバー: async (t) => { const p = await t.run(() => { const l = document.querySelector('.cp-log'); const r = l.getBoundingClientRect(); return [r.right - (l.offsetWidth - l.clientWidth) / 2, r.top + 30]; }); await t.page.mouse.move(...p); await t.page.mouse.down(); await t.page.mouse.up(); },
    文字の選択: async (t) => { const p = await t.run(() => { const l = document.querySelector('.cp-log').getBoundingClientRect(); const e = [...document.querySelectorAll('.cp-log p')].map((x) => x.getBoundingClientRect()).find((r) => r.top > l.top + 4 && r.bottom < l.bottom - 4 && r.width > 60); return [e.left + 3, e.top + e.height / 2]; }); await t.page.mouse.move(...p); await t.page.mouse.down(); await t.page.mouse.move(p[0] + 50, p[1], { steps: 4 }); await t.page.mouse.up(); },
  };
  const toast = (t) => t.run(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' / '));
  for (const [way, act] of Object.entries(WAYS)) {
    const t = await begin(s, [1366, 768], 3);
    await t.run(() => { window.slow = 1200; });
    await send(t, '一つ消して', row(DEL, note('a', '新しい文'), DONE));
    await t.page.waitForFunction(() => !document.querySelector('.cp-status').hidden);
    await act(t);
    const at = await top(t);
    await t.card('.cc-approval');
    await settle(t);
    assert.equal(await top(t), at, `${way}: カードが出ても動かない`);
    assert.match(await toast(t), /反映する前に、確認が必要です/, way);
    assert.equal(await t.run(() => document.querySelector('.cp-log').contains(document.activeElement) && document.activeElement !== document.querySelector('.cp-log')), false, `${way}: 入力先を移さない`);
    await shot(t, `読んでいる時-${way}`);
    await realClick(t.page, () => [...document.querySelectorAll('.toast button')].find((b) => b.textContent === '表示'));
    await settle(t);
    assert.equal(await seen(t, '.cc-approval'), '見える', `${way}: 通知の［表示］`);
    // 答えた後、もう一度上へ送ってから結果が出た時
    await t.press('反映しない', '.cc-approval');
    await done(t, 4);
    assert.equal(await seen(t, '.cp-result'), '見える', `${way}: 答えた後の結果`);
    await send(t, 'もう一度', row(note('b', '別の文'), DONE));
    await act(t);
    const was = await top(t);
    await done(t, 5);
    assert.equal(await top(t), was, `${way}: 結果が出ても動かない`);
    await realClick(t.page, () => [...document.querySelectorAll('.toast button')].find((b) => b.textContent === '結果を表示'));
    await settle(t);
    assert.equal(await seen(t, '.cp-result'), '見える', `${way}: 通知の［結果を表示］`);
    await send(t, '次の指示', row(note('b', '次の文'), DONE));
    await done(t, 6);
    assert.equal(await seen(t, '.cp-result'), '見える', `${way}: 次の指示`);
    await t.page.close();
  }
  // 上へ送ってから、最後まで戻した時
  const t = await begin(s, [1366, 768], 3);
  await send(t, '一つ消して', row(DEL, note('a', '新しい文'), DONE));
  const [x, y] = await over(t);
  await t.page.mouse.move(x, y);
  await t.page.mouse.wheel(0, -120);
  await t.page.waitForTimeout(60);
  await t.page.mouse.wheel(0, 3000);
  await t.card('.cc-approval');
  await settle(t);
  assert.equal(await seen(t, '.cc-approval'), '見える', '最後まで戻した時');
  await t.page.close();
  assert.deepEqual(s.errors, []);
});
