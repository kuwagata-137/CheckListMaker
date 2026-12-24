'use strict';
// 選んだ範囲の指示を Chromium で動かす試験の共通部分。文字は実際のマウスで選び、画像は「範囲を囲む」の窓で囲む
const { realClick } = require('./browser-harness');
const { open } = require('./panel-browser');

// 欄の中の文字 text を、マウスで選ぶ
async function drag(page, selector, from, to = null) {
  const p = await page.evaluate(([selector, from, to]) => {
    const root = document.querySelector(`#app .item.is-open ${selector}`);
    root.focus(); // 書式のボタンを先に開き、押した時に文字の位置が動かないようにする
    root.scrollIntoView({ block: 'nearest' });
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let [a, b] = [null, null];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const r = document.createRange();
      const box = (i, len) => { r.setStart(n, i); r.setEnd(n, i + len); return r.getBoundingClientRect(); };
      if (!a && n.data.includes(from)) a = box(n.data.indexOf(from), 1);
      const last = to || from;
      if (a && !b && n.data.includes(last)) b = box(n.data.indexOf(last) + last.length - 1, 1);
    }
    return [a.left + 1, a.top + a.height / 2, b.right - 1, b.top + b.height / 2];
  }, [selector, from, to]);
  await page.mouse.move(p[0], p[1]);
  await page.mouse.down();
  await page.mouse.move((p[0] + p[2]) / 2, (p[1] + p[3]) / 2, { steps: 4 });
  await page.mouse.move(p[2], p[3], { steps: 4 });
  const held = await page.locator('.crv-add').count();
  await page.mouse.up();
  await page.waitForSelector('.crv-add');
  return held;
}
// 画像の上で、割合の位置 box（%）を囲む
async function circle(page, stepId, index, box) {
  await realClick(page, ([id, i]) => document.querySelector(`.item.is-open [data-range-image="${id}"][data-index="${i}"]`), [stepId, index]);
  // 画像は、読み込みの知らせ（load）が届いてから表示し、囲めるようになる。complete は、その前に true になるため見ない
  await page.waitForFunction(() => { const i = document.querySelector('.crv-stage img'); return i && i.getClientRects().length > 0; });
  const r = await page.evaluate(() => { const b = document.querySelector('.crv-stage img').getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; });
  const at = (x, y) => [r[0] + r[2] * x / 100, r[1] + r[3] * y / 100];
  await page.mouse.move(...at(box.x, box.y));
  await page.mouse.down();
  await page.mouse.move(...at(box.x + box.w, box.y + box.h), { steps: 5 });
  await page.mouse.up();
  await realClick(page, () => document.querySelector('.crv-dialog .btn.primary'));
  await page.waitForFunction(() => !document.querySelector('.crv-dialog'));
}

const BODY = '<p>往復の時はチェックを付ける。</p><p>金額は<b>片道</b>ではなく、払った合計を入れる。</p>';

// 手順 a〜d に本文などを入れ、範囲を選ぶ関数を加える
async function start(s) {
  const t = await open(s);
  await t.page.setViewportSize({ width: 1366, height: 768 });
  await t.run((BODY) => {
    window.__test__.store.commit((x) => {
      const [a, , c, d] = x.checklists[0].sections[0].items;
      Object.assign(a, { body: BODY, caution: '税込みで入力する' });
      c.note = '起動に 1 分かかる';
      d.note = '両面で印刷する';
      const copy = JSON.parse(JSON.stringify(a));
      x.checklists.push({ id: 'c2', title: '出張の手配', type: 'template', createdAt: 1, updatedAt: 5, sections: [{ id: 'z1', title: '章', items: [Object.assign(copy, { id: 'x', text: '宿を予約する', images: [], imagesFull: [], imageEdits: [], caution: '', body: '<p>一番安い宿を選ぶ。</p>' })] }] });
    });
    window.__clmApp.showStep('c1', 'a');
  }, BODY);
  Object.assign(t, {
    show: async (id, cid = 'c1') => { await t.run(([c, i]) => { window.__clmApp.showStep(c, i); }, [cid, id]); await t.page.waitForFunction((i) => { const x = document.querySelector('#app .item.is-open'); return x && x.dataset.item === i; }, id); },
    async pick(selector, from, to) { await drag(t.page, selector, from, to); await realClick(t.page, () => document.querySelector('.crv-add')); },
    // 1 行の欄（手順の内容・注意・メモ）の文字を選ぶ
    async pickField(action, text) {
      await realClick(t.page, (a) => document.querySelector(`#app .item.is-open [data-action="${a}"]`), action); // 欄へは、利用者の操作で移る（打っている欄から、プログラムでは移せないため）
      await t.run(([a, v]) => { const x = document.querySelector(`#app .item.is-open [data-action="${a}"]`); const i = x.value.indexOf(v); x.setSelectionRange(i, i + v.length); }, [action, text]);
      await t.page.waitForSelector('.crv-add');
      await realClick(t.page, () => document.querySelector('.crv-add'));
    },
    circle: (id, index, box) => circle(t.page, id, index, box),
    chips: () => t.run(() => [...document.querySelectorAll('#cp-panel .crv-list > li .crv-text')].map((x) => x.textContent)),
    target: () => t.run(() => document.getElementById('cp-target').value),
    dedupe: () => t.run(() => { const [x, y] = [document.getElementById('cp-dedupe'), document.getElementById('cp-dedupe-why')]; return [x.checked, x.disabled, y.hidden ? '' : y.textContent]; }),
    message: () => t.run(() => { const m = document.querySelector('.cp-foot > .cp-msg'); return m.hidden ? '' : m.textContent; }),
    last: () => t.run(() => [...document.querySelectorAll('.cp-entry')].pop().textContent),
    sent: () => t.run(() => window.sent),
    step: (id) => t.run((i) => window.__test__.store.state.checklists.flatMap((c) => c.sections[0].items).find((x) => x.id === i) || null, id),
    set: (id, more) => t.run(([i, m]) => { window.__test__.store.commit((x) => { Object.assign(x.checklists.flatMap((c) => c.sections[0].items).find((y) => y.id === i), m); }); }, [id, more]),
    // 入力欄に書いて、［Claudeに送る］を実際のマウスで押す
    async order(text, ...answers) {
      await t.run(([v, list]) => { window.sent.length = 0; window.answers.push(...list); const box = document.getElementById('cp-instr'); box.value = v; box.dispatchEvent(new Event('input', { bubbles: true })); }, [text, answers]);
      await realClick(t.page, () => document.querySelector('.cp-send .btn.primary'));
    },
    rid: () => t.run(() => (/"range":"(r\d+)"/.exec((window.sent[0] || {}).prompt || '') || [])[1]),
  });
  return t;
}

module.exports = { start, drag, circle, BODY };
