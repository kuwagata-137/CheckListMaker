'use strict';
// 選んだ範囲の一覧・知らせ・入力先と、「範囲を囲む」の窓の試験（docs/design-ai-editing.md 6 章）。Chromium で動かす
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { start } = require('./range-browser');
const { row, DONE } = require('./panel-browser');

const browserTest = browserPage(test, []);
const put = (range, text) => ({ op: 'replaceRange', range, text });
const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const imageButton = (t, i = 0) => t.page.locator('.item.is-open [data-range-image]').nth(i);
// 入力先のある所の名前
const at = (t) => t.run(() => { const a = document.activeElement; return a === document.body || !a ? 'どこにもない' : a.id || (a.matches('.crv-stage') ? '画像' : a.dataset.action || a.textContent.trim()); });
const loaded = (t) => t.page.waitForFunction(() => { const i = document.querySelector('.crv-stage img'); return i && i.naturalWidth && !i.parentNode.hidden; });
// 画像の読み込みを、window.release() を呼ぶまで待たせる
const slow = (t) => t.run(() => { const a = window.__clmApp; const real = a.takeImage; a.takeImage = async (...x) => { const got = await real(...x); await new Promise((r) => { window.release = r; }); return window.failImage ? null : got; }; });

browserTest('入力先: ボタンで加えた後は「指示内容」へ移る。Ctrl+Shift+Enter では欄に残る。外した後も、どこにもない状態にしない', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '片道');
  assert.equal(await at(t), 'cp-instr');
  await t.page.keyboard.type('123');
  assert.equal(await t.run(() => document.getElementById('cp-instr').value), '123', 'すぐ打てる');
  const select = async (from, to) => { await t.run(([a, b]) => { const x = document.querySelector('#app .item.is-open [data-action="edit-caution"]'); document.activeElement.blur(); x.focus(); x.setSelectionRange(a, b); }, [from, to]); /* blur: 利用者が打っている欄からは、プログラムの focus() では移れない */ await t.page.waitForSelector('.crv-add'); return t.run(() => document.scrollingElement.scrollTop); };
  const before = await select(0, 3);
  await realClick(t.page, () => document.querySelector('.crv-add'));
  assert.deepEqual([await at(t), await t.run(() => document.scrollingElement.scrollTop)], ['cp-instr', before], '入力先を移しても、スクロールは動かさない');
  const top = await select(3, 5);
  await t.page.keyboard.press('Control+Shift+Enter');
  assert.equal(await at(t), 'edit-caution');
  assert.equal(await t.run(() => document.scrollingElement.scrollTop), top, 'スクロールは動かさない');
  const chips = (await t.chips()).length;
  await t.page.locator('.crv-list .cp-x').first().click();
  assert.equal((await t.chips()).length, chips - 1);
  assert.equal(await at(t), '✕ 外す', '次の［✕ 外す］へ移る');
  while ((await t.chips()).length) await t.page.locator('.crv-list .cp-x').first().click();
  assert.equal(await at(t), 'cp-instr', '最後の 1 つを外した後は、指示内容へ移る');
  await t.pick('.rb-body', '片道');
  await t.pick('.rb-body', '往復');
  await t.press('すべて外す');
  assert.equal(await at(t), 'cp-instr');
  assert.equal(await t.run(() => document.getElementById('cp-instr').value), '123', '打った文を残す');
  await t.page.close();
});

browserTest('一覧の見出し: 2 か所以上の時に、件数と［すべて外す］を出す。表示中の手順に範囲がない時は、変更しない事を書く', async (s) => {
  const t = await start(s);
  const head = () => t.run(() => { const h = document.getElementById('crv-head'); return h.offsetParent ? h.textContent : ''; });
  const away = () => t.run(() => { const h = document.querySelector('.crv-away'); return h.offsetParent ? h.textContent : ''; });
  await t.pick('.rb-body', '片道');
  assert.deepEqual([await head(), await away()], ['', '']);
  await t.pickField('edit-caution', '税込み');
  assert.equal(await head(), '選んだ範囲 2 か所すべて外す');
  await t.show('c');
  assert.equal(await away(), '表示中の手順 3 は変更しません。');
  await t.pickField('edit-note', '起動');
  assert.deepEqual([await head(), await away()], ['選んだ範囲 3 か所すべて外す', '']);
  await t.show('d');
  assert.equal(await away(), '表示中の手順 4 は変更しません。');
  await t.page.selectOption('#cp-target', 'current');
  assert.equal(await away(), '', '「この手順書」では、範囲の外も変更する');
  await t.page.selectOption('#cp-target', 'range');
  await t.press('すべて外す');
  assert.deepEqual([await t.chips(), await head(), await away(), await t.target()], [[], '', '', 'current']);
  // 履歴が空の時の説明
  assert.match(await t.run(() => document.querySelector('.cp-log').textContent), /文章の一部を選ぶか、画像の［範囲を指示に加える］を押すと、そこだけを直せます。/);
  await t.page.close();
});

browserTest('範囲を囲む: キーボードだけで、動かし、大きさを変え、Enter で加える。同じ画像の 2 か所は、番号で見分ける', async (s) => {
  const t = await start(s);
  await imageButton(t).focus();
  await t.page.keyboard.press('Enter');
  await loaded(t);
  assert.equal(await at(t), '画像');
  assert.match(await t.run(() => document.querySelector('.crv-dialog').textContent), /キーボードでは、矢印キーで動かす、Shift\+矢印キーで大きさを変える、Enter キーで加えます。/);
  await t.page.keyboard.press('Enter');
  assert.equal(await t.page.locator('.crv-dialog').count(), 1, '範囲がない時は、加えない');
  const keys = async (...list) => { for (const k of list) await t.page.keyboard.press(k); };
  await keys('ArrowRight', 'ArrowRight', 'ArrowDown', 'Shift+ArrowLeft', 'Shift+ArrowUp', 'Shift+ArrowUp');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.run(() => window.CLMPanelRange.view.list()[0].rect), { x: 31, y: 31, w: 39, h: 38 });
  assert.equal(await at(t), 'cp-instr');
  assert.deepEqual(await t.chips(), ['手順 1 の画像 1 で囲んだ範囲']);
  // 画像の外へは出ない
  await imageButton(t).focus();
  await t.page.keyboard.press('Enter');
  await loaded(t);
  for (let i = 0; i < 45; i++) await keys('ArrowLeft', 'Shift+ArrowUp');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.run(() => { const { x, h } = window.CLMPanelRange.view.list()[1].rect; return [x, h]; }), [0, 1]);
  assert.deepEqual(await t.chips(), ['手順 1 の画像 1 で囲んだ範囲 1', '手順 1 の画像 1 で囲んだ範囲 2']);
  // ボタンに入力先がある時の Enter は、そのボタンを押す
  await imageButton(t).focus();
  await t.page.keyboard.press('Enter');
  await loaded(t);
  await keys('ArrowLeft', 'Tab', 'Enter');
  assert.deepEqual([await t.page.locator('.crv-dialog').count(), (await t.chips()).length], [0, 2], '［キャンセル］を押した');
  assert.deepEqual(s.errors, []);
  await t.page.close();
});

browserTest('範囲を囲む: 押した時にすぐ窓を開き、読み込みを待つ間の文を出す。読み込みの後に、窓を開かず、入力先を移さない', async (s) => {
  const t = await start(s);
  await slow(t);
  await imageButton(t).click();
  assert.equal(await t.page.locator('.crv-dialog').count(), 1, '読み込みを待たずに開く');
  const text = () => t.run(() => { const p = document.querySelector('.crv-stage > p'); return p.hidden ? '' : p.textContent; });
  assert.equal(await text(), '画像を読み込んでいます…');
  await t.page.waitForFunction(() => window.release);
  await t.page.keyboard.press('ArrowRight');
  assert.equal(await t.page.locator('.crv-dialog .btn.primary').isDisabled(), true, '画像が出るまでは、囲めない');
  await t.page.keyboard.press('Tab');
  assert.equal(await at(t), 'キャンセル');
  await t.run(() => window.release());
  await loaded(t);
  assert.deepEqual([await at(t), await text()], ['キャンセル', ''], '入力先を移さない');
  await t.page.keyboard.press('Escape');
  // 待つ間に閉じて、メモを打つ
  await t.run(() => { window.release = null; });
  await imageButton(t).click();
  await t.page.waitForFunction(() => window.release);
  await t.page.keyboard.press('Escape');
  await t.page.click('.item.is-open .step-note-input');
  await t.page.keyboard.type('12');
  await t.run(() => window.release());
  await t.page.keyboard.type('34');
  await t.run(() => new Promise((r) => setTimeout(r, 200)));
  await t.page.keyboard.type('56');
  assert.deepEqual([await t.run(() => document.querySelector('.item.is-open .step-note-input').value), await t.page.locator('.crv-dialog').count()], ['123456', 0]);
  // 読み込めない時は、窓の中に理由を出す
  await t.run(() => { window.release = null; window.failImage = true; });
  await imageButton(t).click();
  await t.page.waitForFunction(() => window.release);
  await t.run(() => window.release());
  await t.page.waitForSelector('.crv-stage > p.is-error');
  assert.equal(await text(), '画像を読み込めませんでした。［キャンセル］を押して、もう一度お試しください。');
  assert.equal(await t.page.locator('.crv-dialog .btn.primary').isDisabled(), true);
  assert.deepEqual(s.errors, []);
  await t.page.close();
});

browserTest('範囲の知らせ: 狭い画面で続けて加えても 1 つだけで、窓のボタンに重ならない', async (s) => {
  const t = await start(s);
  await t.page.setViewportSize({ width: 1000, height: 700 });
  await t.run(() => window.__clmClaudePanel.setOpen(false));
  const told = () => t.run(() => [...document.querySelectorAll('#toast-host > *')].map((x) => x.textContent).filter((x) => /指示の対象に加えました/.test(x)));
  for (const w of ['往復', '片道', '払った']) await t.pick('.rb-body', w);
  const list = await told();
  assert.equal(list.length, 1, String(list));
  assert.match(list[0], /（3 か所）/);
  await imageButton(t).click();
  await loaded(t);
  assert.deepEqual(await told(), [], '窓を開く時に消す');
  const clear = await t.run(() => {
    window.__clmApp.showToast('試験の知らせです。');
    const over = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const toast = [...document.querySelectorAll('#toast-host > *')].pop().getBoundingClientRect();
    return [toast.height > 0, [...document.querySelectorAll('.crv-dialog button')].some((b) => over(b.getBoundingClientRect(), toast))];
  });
  assert.deepEqual(clear, [true, false]);
  await t.page.close();
});

// 手順詳細は、ページの送りで表示する。Claude 版の一番上の案内がある時も、アプリの側からページを動かさない（打っている人の画面と、案内が動くため）
for (const from of [0, 25]) {
  browserTest(`ページの送り（${from}px 送った状態）: 範囲を加える・案を比べる・反映する・変更箇所の表示・元に戻す のどれでも、ページの全体は動かない`, async (s) => {
    const t = await start(s);
    const { page } = t;
    const y = () => t.run(() => window.scrollY);
    const middle = (sel) => t.run((q) => { const r = document.querySelector(q).getBoundingClientRect(); return [r.left, r.top + r.height / 2, r.width]; }, sel);
    assert.ok(await t.run(() => document.querySelector('.app-notice-bar').offsetHeight > 0 && document.scrollingElement.scrollHeight - window.innerHeight > 100), '案内があり、ページを送れる');
    await t.run(() => window.scrollTo(0, 0)); // 全件表示は、開いた手順の位置まで送る（v1.3.1）。試験の始まりの位置をそろえる
    await page.mouse.move(600, 450);
    if (from) { await page.mouse.wheel(0, from); await page.waitForFunction((n) => window.scrollY === n, from); }
    const [left, top] = await middle('#app .item.is-open [data-action="edit-caution"]');
    await page.mouse.move(left + 12, top);
    await page.mouse.down();
    await page.mouse.move(left + 58, top, { steps: 4 });
    await page.mouse.up();
    await page.waitForSelector('.crv-add');
    const seen = [['選んだ後', await y()]];
    const step = async (name, act) => { await act(); await page.waitForTimeout(100); seen.push([name, await y()]); };
    await step('加えた後', async () => { const [x, m, w] = await middle('.crv-add'); await page.mouse.click(x + w / 2, m); });
    const id = await t.run(() => { document.getElementById('cp-compare').click(); return window.CLMPanelRange.view.list()[0].id; });
    await step('カード', async () => { await t.order('直して', row(plan('p1', 1, '短く', put(id, '税込')), plan('p1', 2, '丁寧に', put(id, '消費税込み')), DONE)); await t.card('.cc-offer'); });
    await step('窓', async () => { await t.press('編集案を比べる'); await page.waitForSelector('.cmp-dialog'); await page.waitForTimeout(600); });
    await step('反映', async () => { await realClick(page, () => document.querySelector('.cmp-dialog .btn.primary')); await t.idle(); });
    await step('変更箇所', () => t.press('変更箇所を表示'));
    await step('元に戻す', () => t.press('元に戻す'));
    assert.deepEqual(seen, seen.map(([name]) => [name, from]));
    await page.close();
  });
}

browserTest('範囲の一覧: 上の案内と履歴があり、別の手順を表示していても、2 行の範囲 1 件が切れずに見える（1366×768 と 1920×1080）', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '金額は', '入れる。');
  await t.order('直して', row(put('r1', '電車の合計を書く。'), DONE));
  await t.idle();
  await t.pick('.rb-body', '往復の時は', '付ける。');
  await t.show('c');
  assert.ok(await t.run(() => !!document.querySelector('.app-notice-bar')), '上の案内がある');
  for (const [width, height] of [[1366, 768], [1366, 700], [1920, 1080]]) {
    await t.page.setViewportSize({ width, height });
    await t.page.waitForTimeout(150);
    const r = await t.run(() => { const [l, li, send, panel] = ['.crv-list', '.crv-list > li', '.cp-send .btn.primary', '#cp-panel'].map((q) => document.querySelector(q).getBoundingClientRect()); return { cut: [li.top < l.top - 1, li.bottom > l.bottom + 1], lines: li.height, send: send.bottom <= panel.bottom }; });
    assert.deepEqual([r.cut, r.send], [[false, false], true], `${width}×${height} ${JSON.stringify(r)}`);
    assert.ok(r.lines > 40, '2 行の範囲');
  }
  await t.page.close();
});

browserTest('変更の一覧: 同じ手順の本文を 2 か所変えても、「本文を変更」を 1 回だけ書く。件数と行の数は同じ', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '往復の時は', '付ける。');
  await t.pick('.rb-body', '金額は', '入れる。');
  await t.order('ていねいに', row(put('r1', '往復の時は、チェックを付けてください。'), put('r2', '払った合計をご記入ください。'), DONE));
  await t.idle();
  const list = await t.run(() => [...document.querySelectorAll('.cp-entry li')].map((x) => x.textContent).filter((x) => /本文を変更/.test(x)));
  assert.equal(list.length, 1);
  assert.equal(list[0].match(/本文を変更/g).length, 1, list[0]);
  assert.match(await t.last(), /1 件を変更しました/);
  await t.page.close();
});

browserTest('知らせ: 範囲を加えた直後に、案を比べる窓か「範囲を囲む」の窓を開くと、前の知らせを消す。誤りの知らせは残す', async (s) => {
  const t = await start(s);
  const toasts = () => t.run(() => [...document.querySelectorAll('#toast-host .toast')].map((x) => x.textContent));
  await t.pick('.rb-body', '金額は', '入れる。');
  await t.run(() => document.getElementById('cp-compare').click());
  await t.order('直して', row(plan('p1', 1, '短く', put('r1', '合計を書く。')), plan('p1', 2, '長く', put('r1', '払った合計を書く。')), DONE));
  await t.card('.cc-offer');
  await t.run(() => { window.__clmApp.showToast('指示の対象に加えました（1 か所）。'); window.__clmApp.showToast('保存に失敗しました。', { type: 'error' }); });
  await realClick(t.page, () => [...document.querySelectorAll('.cc-offer button')].find((b) => b.textContent === '編集案を比べる'));
  await t.page.waitForSelector('.cmp-dialog');
  assert.deepEqual(await toasts(), ['保存に失敗しました。']);
  await t.run(() => { document.querySelector('#toast-host').replaceChildren(); window.__clmApp.showToast('窓を開いた後の知らせ'); });
  await t.page.waitForTimeout(100);
  assert.deepEqual(await toasts(), ['窓を開いた後の知らせ']);
  await t.run(() => document.querySelector('#toast-host').replaceChildren());
  await realClick(t.page, () => [...document.querySelectorAll('.cmp-dialog button')].find((b) => b.textContent === '反映しない'));
  await t.idle();
  await t.run(() => window.__clmApp.showToast('指示の対象に加えました（1 か所）。'));
  await imageButton(t).click();
  await t.page.waitForSelector('.crv-dialog');
  assert.deepEqual(await toasts(), []);
  await t.page.close();
});
