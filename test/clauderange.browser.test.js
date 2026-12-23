'use strict';
// 範囲を選ぶ・囲む操作と、画像の範囲の外の変更を外す処理を、Chromium で動かす試験（docs/design-ai-editing.md 6 章・15 章の場面 4）
//   CLM_SEEDS=数 を付けて実行すると、画像の無作為の試験の回数を変える
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');
const { LIMIT, fakeDb } = require('./artifact-harness');

const browserTest = browserPage(test, []);
const UL = '<ul><li>往復のときは「往復」にチェックを付ける</li><li>金額は<b>片道</b>ではなく、実際に払った合計を入れる</li></ul>';
const TABLE = '<p>前の段落</p><table class="rb-table"><thead><tr><th>項目</th><th>値</th></tr></thead><tbody><tr><td>金額</td><td>2,640 円</td></tr></tbody></table><p>後の段落</p>';

// Claude 版の画面を、偽の Claude とデータベースで開き、指示欄の「対象」に範囲の部品をつなぐ（つなぎ方は claude-panel.js と同じにする）
async function open({ url, browser }) {
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.addInitScript(`{
    const LIMIT = ${LIMIT};
    window.__test__ = {};
    window.testDb = (${fakeDb})();
    const sample = async () => ({ text: '{"done":true}', truncated: false });
    sample.json = async () => ({});
    sample.limits = async () => ({ maxPromptBytes: 262144, images: { mediaTypes: ['image/jpeg'], maxCount: 4, maxInputBytes: 5000000 } });
    window.claude = { use: async (name) => ({ db: window.testDb, sample })[name] || null };
  }`);
  await page.goto(url + '/');
  await page.waitForFunction(() => window.__test__ && window.__test__.store && window.__clmApp && document.getElementById('cp-panel'));
  await page.evaluate(async ([UL, TABLE]) => {
    const A = window.__test__;
    const cv = Object.assign(document.createElement('canvas'), { width: 1200, height: 750 });
    const g = cv.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, 1200, 750);
for (let x = 0; x < 1200; x += 8) { const v = 120 + Math.round(x / 10); g.fillStyle = `rgb(${v}, ${v}, 255)`; g.fillRect(x, 0, 8, 750); } // なだらかな色（描き直した時の JPEG のにじみを出さず、モザイクは分かる）
    const url = cv.toDataURL('image/png');
    const [p, q] = [await A.storeImagePair(url), await A.storeImagePair(url)];
    const item = (id, text, more) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', images: [], body: '' }, more);
    A.store.commit((s) => { s.checklists = [{ id: 'c1', title: '交通費', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 's1', title: '入力', items: [
      item('a', '金額を入力して「確認へ進む」を押す', { body: UL, caution: '税込みで入力する', note: 'わからない時は、上長に聞く。\n総務課にも聞ける。', images: [p.thumb, q.thumb], imagesFull: [p.full, q.full], imageEdits: [null, null] }),
      item('b', '表を見る', { body: TABLE })] }] }, { id: 'c2', title: '別の手順書', type: 'template', createdAt: 1, updatedAt: 900, sections: [{ id: 's2', title: '', items: [item('z', '別の手順', {})] }] }]; });
    const sync = () => rv.syncTarget(document.getElementById('cp-target'));
    const rv = window.CLMRangeView.create({ onAdd: () => { window.__clmClaudePanel.setOpen(true); sync(); }, onChange: sync, narrow: () => !!window.isNarrow });
    sync();
    document.querySelector('.cp-target-row').append(rv.box);
    Object.assign(window, { rv, step: (id) => A.store.state.checklists.find((c) => c.id === 'c1').sections[0].items.find((x) => x.id === id), show: (id) => { window.__clmApp.goEditor('c1'); window.__clmApp.showStep('c1', id); } });
    window.show('a');
    window.__clmClaudePanel.setOpen(true);
  }, [UL, TABLE]);
  await page.waitForSelector('.item.is-open [data-range-image]');
  return page;
}
// 欄の中の文字 text を、マウスで選ぶ
async function drag(page, selector, from, to = null) {
  const p = await page.evaluate(([selector, from, to]) => {
    const root = document.querySelector(`#app .item.is-open ${selector}`);
    root.focus(); // 書式のボタンを先に開き、押した時に文字の位置が動かないようにする
    root.scrollIntoView({ block: 'center' });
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
  const held = await page.locator('.cr-add').count();
  await page.mouse.up();
  await page.waitForSelector('.cr-add');
  return held;
}
const chips = (page) => page.locator('.cr-list > li .cr-text').allTextContents();
const target = (page) => page.evaluate(() => { const s = document.getElementById('cp-target'); return [s.value, [...s.options].map((o) => o.textContent)]; });
const ranges = (page) => page.evaluate(() => window.rv.list().map(({ field, quote, value, start, end }) => ({ field, quote, same: (field === 'body' ? window.__clmApp.rangeTools.text(value) : value).slice(start, end) === quote })));

browserTest('範囲を選ぶ: 本文・手順の内容・注意・メモで選ぶと、ボタンを文字の下に出し、対象に加えて［✕ 外す］で外せる（7-1）', async (s) => {
  const page = await open(s);
  assert.equal(await drag(page, '.rb-body', '金額', '払った'), 0, 'マウスを押している間は、ボタンを出さない');
  const near = await page.evaluate(() => { const [b, r] = [document.querySelector('.cr-add').getBoundingClientRect(), getSelection().getRangeAt(0).getBoundingClientRect()]; return [b.top - r.bottom, Math.abs(b.left - r.left)]; });
  assert.ok(near[0] >= 0 && near[0] < 12 && near[1] < 2, `選んだ文字のすぐ下: ${near}`);
  await page.click('.cr-add');
  assert.deepEqual(await page.evaluate(() => [getSelection().toString(), document.querySelectorAll('.cr-add').length, document.activeElement.matches('[contenteditable]')]), ['', 0, false], '選択を解除し、ボタンを消す（15 章の 5）');
  assert.deepEqual(await chips(page), ['手順 1 の本文「金額は片道ではなく、実際に払った」']);
  assert.equal((await target(page))[0], 'range');
  await page.evaluate(() => window.__test__.store.commit((st) => { st.checklists.find((c) => c.id === 'c1').title = '交通費の申請'; }));
  assert.deepEqual(await target(page), ['range', ['この手順書（交通費の申請）', 'すべての手順書', '新しい手順書を作る', '選んだ範囲']], '指示欄が選択肢を作り直しても、選んだまま');
  // 入力欄（textarea）。キーでも選べる
  for (const [cls, keys] of [['.item-text', 2], ['.step-caution-input', 3], ['.step-note-input', 30]]) {
    await page.click(`.item.is-open ${cls}`);
    await page.keyboard.press('Control+Home');
    for (let i = 0; i < keys; i++) await page.keyboard.press('Shift+ArrowRight');
    await page.waitForSelector('.cr-add');
    const at = await page.evaluate((cls) => { const [b, f] = [document.querySelector('.cr-add').getBoundingClientRect(), document.querySelector(`.item.is-open ${cls}`).getBoundingClientRect()]; return b.top > f.top && b.top < f.bottom + 12 && b.left < f.left + 40; }, cls);
    assert.ok(at, `${cls} の近くに出す`);
    await page.click('.cr-add');
  }
  const all = await ranges(page);
  assert.deepEqual(all.map((r) => [r.field, r.quote, r.same]), [['body', '金額は片道ではなく、実際に払った', true], ['text', '金額', true], ['caution', '税込み', true], ['note', 'わからない時は、上長に聞く。\n総務課にも聞ける。', true]]);
  await page.locator('.cr-list .cp-x').first().click();
  assert.equal((await chips(page)).length, 3);
  for (let i = 0; i < 3; i++) await page.locator('.cr-list .cp-x').first().click();
  assert.deepEqual(await target(page).then(([v, o]) => [v !== 'range', o.includes('選んだ範囲')]), [true, false], '範囲がなくなったら、対象の選択肢も外す');
  assert.equal(await page.locator('.cr-list').isVisible(), false);
  assert.deepEqual(s.errors, []);
  await page.close();
});

browserTest('範囲を選ぶ: 入力中の文・表のセル・複数の段落と箇条書きにまたがる選択', async (s) => {
  const page = await open(s);
  // 入力して、欄を離れないまま選ぶ
  await page.click('.item.is-open .rb-body li >> nth=0');
  await page.keyboard.press('End');
  await page.keyboard.type('。入力中の文');
  await drag(page, '.rb-body', '入力中', '入力中');
  await page.click('.cr-add');
  assert.ok((await page.evaluate(() => window.step('a').body)).includes('付ける。入力中の文'), '入力中の欄を先に保存する');
  await drag(page, '.rb-body', '往復', '合計');
  await page.click('.cr-add');
  assert.deepEqual((await ranges(page)).map((r) => [r.quote, r.same]), [['往復のときは「往復」にチェックを付ける。入力中の文\n金額は片道ではなく、実際に払った合計', true]], '重なる範囲は 1 つにする');
  await page.evaluate(() => { window.rv.clear(); window.show('b'); });
  await drag(page, '.rb-body', '2,640', '640');
  await page.click('.cr-add');
  await drag(page, '.rb-body', '項目', '金額');
  await page.click('.cr-add');
  await drag(page, '.rb-body', '段落', '金額');
  assert.equal(await page.locator('.cr-add').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 400);
  await page.waitForSelector('.cr-add', { state: 'detached' });
  assert.deepEqual((await ranges(page)).map((r) => [r.quote, r.same]), [['2,640', true], ['項目\n値\n金額', true]]);
  assert.deepEqual(s.errors, []);
  await page.close();
});

browserTest('元の文が変わった範囲は、選び直すように表示し、選び直すと入れ替わる。元に戻すと、また使える（7-3）', async (s) => {
  const page = await open(s);
  await drag(page, '.rb-body', '片道', '片道');
  await page.click('.cr-add');
  await page.click('.item.is-open .rb-body li >> nth=0');
  await page.keyboard.type('追加');
  await page.click('.item.is-open .step-note-input');
  assert.deepEqual(await chips(page), ['手順 1 の本文「片道」元の内容が変わりました。もう一度選んでください。']);
  assert.equal(await page.evaluate(() => window.rv.refresh()), 1);
  await page.evaluate(() => window.__test__.store.undo());
  assert.deepEqual(await chips(page), ['手順 1 の本文「片道」']);
  await page.evaluate(() => window.__test__.store.redo());
  await drag(page, '.rb-body', '片道', '片道');
  await page.click('.cr-add');
  assert.deepEqual(await chips(page), ['手順 1 の本文「片道」'], '無効な範囲と入れ替える');
  assert.deepEqual(s.errors, []);
  await page.close();
});

browserTest('画像の範囲を囲む: 画像の幅・高さの割合で記録し、画像を編集すると無効になる（7-1・7-3）', async (s) => {
  const page = await open(s);
  const btn = page.locator('.item.is-open [data-range-image]').nth(1);
  await btn.scrollIntoViewIfNeeded();
  const place = await page.evaluate(() => { const w = document.querySelectorAll('.item.is-open .thumb-wrap')[1]; const [a, d, i] = ['[data-range-image]', '.thumb-del', '.thumb'].map((q) => w.querySelector(q).getBoundingClientRect()); return [Math.abs(a.left - i.left) < 2, Math.abs(d.right - i.right) < 2, a.bottom <= i.top && d.bottom <= i.top, Math.abs(a.top - d.top) < 6]; });
  assert.deepEqual(place, [true, true, true, true], '画像の上の行の左に［範囲を指示に加える］、右に［画像を削除］');
  await btn.click();
  await page.waitForFunction(() => { const i = document.querySelector('.cr-stage img'); return i && i.complete && i.naturalWidth; });
  assert.equal(await page.locator('.cr-dialog .btn.primary').isDisabled(), true);
  const b = await page.locator('.cr-stage img').boundingBox();
  const at = (x, y) => [b.x + b.width * x / 100, b.y + b.height * y / 100];
  const box = async (p, q) => { await page.mouse.move(...at(...p)); await page.mouse.down(); await page.mouse.move(...at(...q), { steps: 5 }); await page.mouse.up(); };
  await box([10, 10], [10.2, 10.2]);
  assert.equal(await page.locator('.cr-dialog .btn.primary').isDisabled(), true, '小さすぎる範囲は加えられない');
  await box([72, 72], [58, 58]); // 右下から左上へ
  await page.click('.cr-dialog .btn.primary');
  const r = await page.evaluate(() => window.rv.list()[0]);
  for (const [k, v] of [['x', 58], ['y', 58], ['w', 14], ['h', 14]]) assert.ok(Math.abs(r.rect[k] - v) < 0.4, `${k}: ${r.rect[k]}`);
  assert.deepEqual([r.stepId, r.index], ['a', 1]);
  assert.deepEqual(await chips(page), ['手順 1 の画像 2 で囲んだ範囲']);
  assert.equal(await page.locator('.cr-list canvas').count(), 1);
  // Esc で閉じると、加えない
  await page.locator('.item.is-open [data-range-image]').first().click();
  await page.waitForSelector('.cr-dialog');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.cr-dialog').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.index), '0', '元のボタンにフォーカスを戻す');
  assert.equal((await chips(page)).length, 1);
  // 画像を編集すると、無効になる
  await page.evaluate(() => window.__clmApp.aiBridge.apply([{ op: 'editImage', imageId: 'a#1', add: [{ type: 'rect', x: 5, y: 5, w: 10, h: 10 }] }], { checklistId: 'c1' }));
  assert.deepEqual(await chips(page), ['手順 1 の画像 2 で囲んだ範囲元の内容が変わりました。もう一度選んでください。']);
  // 処理中は、ボタンを隠す
  await page.evaluate(() => window.rv.setEnabled(false));
  assert.equal(await page.locator('.item.is-open [data-range-image]').first().isVisible(), false);
  assert.deepEqual(s.errors, []);
  await page.close();
});

browserTest('範囲の部品をつなぐまでは、範囲のボタンを表示しない（15 章の 7）', async ({ url, browser }) => {
  const page = await browser.newPage();
  await page.goto(url + '/');
  await page.waitForFunction(() => window.__clmApp);
  assert.deepEqual(await page.evaluate(() => [typeof window.CLMRangeView.create, document.querySelectorAll('[data-range-image], .cr-add').length]), ['function', 0]);
  await page.close();
});

// 囲んだ範囲から 2% を超えて外の画素が、変わっていないことを、描いた後の画像で確かめる
browserTest('画像の無作為の試験: どの図形・モザイクを頼まれても、囲んだ範囲の外の画素は変わらない（7-2）', async (s) => {
  const page = await open(s);
  const out = await page.evaluate(async (seeds) => {
    const { aiBridge, resolveImageAsync } = window.__clmApp;
    // 囲む範囲の外と境に、前からある図形
    await aiBridge.apply([{ op: 'editImage', imageId: 'a#1', add: [{ type: 'rect', x: 3, y: 3, w: 10, h: 8, color: '#008800' }, { type: 'callout', x: 80, y: 88, tipX: 70, tipY: 85, text: '前の' }, { type: 'line', x1: 30, y1: 35, x2: 40, y2: 45, color: '#880088', width: 3 }] }], { checklistId: 'c1' });
    const it = window.step('a');
    const pixels = async (ref) => { const img = new Image(); img.src = await resolveImageAsync(ref); await img.decode(); const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d'); c.drawImage(img, 0, 0); return c.getImageData(0, 0, c.canvas.width, c.canvas.height); };
    const base = await pixels(it.imagesFull[1]);
    const out = { shapes: it.imageEdits[1].objects.length, drawn: 0, updates: 0, refused: 0, bad: [], edge: 0 };
    for (let seed = 1; seed <= seeds; seed++) {
      let x = seed * 7919;
      const n = (k) => { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; return (x >> 8) % k; };
      const rect = { x: 20 + n(30), y: 20 + n(30), w: 10 + n(25), h: 10 + n(25) };
      const ranges = [{ id: 'r1', kind: 'image', checklistId: 'c1', stepId: 'a', index: 1, rect, src: it.images[1], full: it.imagesFull[1], edit: JSON.stringify(it.imageEdits[1]), images: it.images.slice() }];
      const px = (k) => rect.x + n(rect.w * 10) / 10 - (n(5) ? 0 : k), py = (k) => rect.y + n(rect.h * 10) / 10 - (n(5) ? 0 : k);
      const shape = () => {
        const type = ['arrow', 'line', 'rect', 'ellipse', 'cross', 'polygon', 'text', 'number', 'callout', 'callout', 'callout'][n(11)];
        const o = { type, color: '#ff0000', width: 1 + n(12) };
        if (type === 'arrow' || type === 'line') Object.assign(o, { x1: px(9), y1: py(9), x2: px(9), y2: py(9) });
        else if (type === 'polygon') Object.assign(o, { points: [0, 1, 2].map(() => [px(9), py(9)]), fill: '#00aa00' });
        else Object.assign(o, { x: px(9), y: py(9) });
        if (['rect', 'ellipse', 'cross'].includes(type)) Object.assign(o, { w: 1 + n(rect.w), h: 1 + n(rect.h) });
        if (['rect', 'ellipse', 'text', 'callout'].includes(type) && !n(3)) o.rotation = n(360);
        if (type === 'text' || type === 'callout') Object.assign(o, { text: ['確認', '押す\nここ', 'ここを押すと次の画面へ進む'][n(3)], fontSize: 8 + n(16), fill: '#ffff00' });
        if (type === 'callout') Object.assign(o, { tipX: px(9), tipY: py(9) });
        if (type === 'number') { delete o.width; o.fontSize = 8 + n(20); }
        return o;
      };
      const d = aiBridge.openDraft({ lists: ['c1'] });
      for (let round = 1 + n(3); round > 0; round--) {
        const shapes = (await d.getMany(['c1'])).checklists[0].sections[0].steps[0].images[1].shapes || [];
        const op = { op: 'editImage', imageId: 'a#1', add: Array.from({ length: 1 + n(3) }, shape) };
        if (shapes.length && n(2)) {
          const { id, type } = shapes[n(shapes.length)];
          const to = { arrow: { x2: px(9), y1: py(9) }, line: { x2: px(9), y1: py(9) }, polygon: { points: [0, 1, 2].map(() => [px(9), py(9)]) }, callout: { x: px(9), tipY: py(9) } }[type] || { x: px(9), y: py(9) };
          const keys = Object.keys(to);
          if (n(4) === 0) op.update = [{ id, w: 1 + n(rect.w), color: '#0000aa' }, { id, text: 'ここを押すと次へ進む', x: px(9) }, { id, fontSize: 8 + n(24), rotation: n(360) }, ...keys.map((key) => ({ id, [key]: to[key] }))]; // 同じ図形の変更を分けて送る
          else if (n(3)) op.update = [Object.assign({ id, color: '#0000aa' }, n(3) ? to : {})]; else op.remove = [id];
        }
        if (!n(4)) op.mosaic = [{ x: px(5), y: py(5), w: 2 + n(20), h: 2 + n(20) }];
        if (!n(5)) op.redo = true;
        if (!n(6)) op.clear = true;
        if (!n(6)) op.crop = { x: 5, y: 5, w: 50, h: 50 };
        if (op.redo) { delete op.update; delete op.remove; }
        const r = await d.apply([op, { op: 'editImage', imageId: 'a#0', add: [shape()] }], { checklistId: 'c1', ranges });
        out.drawn += r.changes.length;
        out.updates += op.update || op.remove ? 1 : 0;
        out.refused += r.rejected.length;
      }
      const after = d.preview().after[0].sections[0].items[0];
      if (after.images[0] !== it.images[0]) out.bad.push(`${seed}: 別の画像`);
      const now = await pixels(after.imagesFull[1]);
      if (now.width !== base.width || now.height !== base.height) { out.bad.push(`${seed}: 大きさ`); d.dispose(); continue; }
      const [W, H] = [base.width, base.height];
      const m = 2.7; // 2% と、JPEG の 8 画素のにじみ
      const lim = [(rect.x - m) / 100 * W, (rect.y - m) / 100 * H - 5, (rect.x + rect.w + m) / 100 * W, (rect.y + rect.h + m) / 100 * H + 5];
      let [far, spot] = [0, null];
      for (let y = 0; y < H; y++) for (let q = 0; q < W; q++) {
        if (q >= lim[0] && q <= lim[2] && y >= lim[1] && y <= lim[3]) continue;
        const i = (y * W + q) * 4;
        if (Math.abs(now.data[i] - base.data[i]) + Math.abs(now.data[i + 1] - base.data[i + 1]) + Math.abs(now.data[i + 2] - base.data[i + 2]) > 90) { far += 1; if (!spot) spot = [q, y]; }
      }
      if (far) out.bad.push(`${seed}: 範囲の外が ${far} 画素変わった （${spot}）範囲 ${JSON.stringify(rect)} ${JSON.stringify(after.imageEdits[1].objects)}`);
      d.dispose();
    }
    return out;
  }, Number(process.env.CLM_SEEDS || 40));
  assert.equal(out.shapes, 3);
  assert.deepEqual(out.bad, []);
  assert.ok(out.drawn > 15 && out.refused > 15 && out.updates > 15, JSON.stringify(out));
  assert.deepEqual(s.errors, []);
  await page.close();
});

browserTest('図形の外接の四角に、矢印の先・線の太さ・回した吹き出しと尻尾を含める', async (s) => {
  const page = await open(s);
  const b = await page.evaluate(async () => (await window.__clmApp.rangeTools.boxes(window.step('a'), 0, { add: [{ type: 'arrow', x1: 40, y1: 50, x2: 60, y2: 50, width: 6 }, { type: 'callout', x: 40, y: 40, tipX: 40, tipY: 70, text: '確認', rotation: 180 }] })).add.map(([x]) => x));
  assert.ok(b[0].h > 3.5 && b[0].y < 48.3 && b[0].y + b[0].h > 51.7, `矢印の先: ${JSON.stringify(b[0])}`);
  const [split, turned] = await page.evaluate(async () => {
    const { aiBridge, rangeTools } = window.__clmApp;
    await aiBridge.apply([{ op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x: 42, y: 42, w: 6, h: 6 }, { type: 'text', x: 45, y: 50, text: '元の文' }] }], { checklistId: 'c1' });
    const it = window.step('a');
    const [rect, text] = it.imageEdits[0].objects.map((o) => o.id);
    const range = { id: 'r1', kind: 'image', checklistId: 'c1', stepId: 'a', index: 0, rect: { x: 40, y: 40, w: 20, h: 20 }, src: it.images[0], full: it.imagesFull[0], edit: JSON.stringify(it.imageEdits[0]), images: it.images.slice() };
    const d = aiBridge.openDraft({ lists: ['c1'], ranges: [range] });
    const r = await d.apply([{ op: 'editImage', imageId: 'a#0', update: [{ id: rect, w: 16 }, { id: rect, x: 53 }, { id: text, text: 'ながい文字ですねえ' }, { id: text, fontSize: 30 }] }], { checklistId: 'c1' });
    d.dispose();
    const area = await rangeTools.boxes(it, 0, { add: [{ type: 'polygon', points: [[50, 40], [60, 50], [50, 60], [40, 50]], rotation: 45, width: 1 }, { type: 'ellipse', x: 40, y: 40, w: 20, h: 20, rotation: 45, width: 1 }] });
    return [[r.changes.length, r.rejected], area.error || area.add.map(([x]) => [x.w, x.h])];
  });
  assert.deepEqual(split, [0, ['1 件目（editImage）: 図形 4 つは、囲んだ範囲の外にあるか、外に出るため、変更しませんでした']], '同じ図形の変更を分けても、最後の状態で確かめる');
  assert.ok(Array.isArray(turned) && turned[0][0] < 20 && turned[1][0] < 20, `回した多角形と丸は、描く大きさで測る: ${JSON.stringify(turned)}`);
  assert.ok(b[1].y < 20 && b[1].y + b[1].h < 50, `180 度回した尻尾は上へ出る: ${JSON.stringify(b[1])}`);
  await page.close();
});

browserTest('元の画像を読めない時は、その画像だけを断り、文章の変更は続ける', async (s) => {
  const page = await open(s);
  const out = await page.evaluate(async () => {
    const { aiBridge, store } = window.__clmApp;
    store.commit((st) => { st.checklists.find((c) => c.id === 'c1').sections[0].items[0].imageEdits[0] = { v: 1, base: 'img:nashi.jpg', strokes: '', objects: [] }; });
    const it = window.step('a');
    const ranges = [{ id: 'r1', kind: 'text', checklistId: 'c1', stepId: 'a', field: 'text', start: 0, end: 2, quote: '金額', value: it.text },
      { id: 'r2', kind: 'image', checklistId: 'c1', stepId: 'a', index: 0, rect: { x: 40, y: 40, w: 20, h: 20 }, src: it.images[0], full: it.imagesFull[0], edit: JSON.stringify(it.imageEdits[0]), images: it.images.slice() }];
    const d = aiBridge.openDraft({ lists: ['c1'], ranges });
    const r = await d.apply([{ op: 'replaceRange', range: 'r1', text: '費用' }, { op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x: 45, y: 45, w: 5, h: 5 }] }], { checklistId: 'c1' });
    d.dispose();
    return [r.changes.map((c) => c.kind), r.rejected];
  });
  assert.deepEqual(out, [['updateStep'], ['2 件目（editImage）: 画像「a#0」を編集できませんでした: 画像を読み込めませんでした']]);
  await page.close();
});

browserTest('キーボードだけで加える: 選んで Ctrl+Shift+Enter を押すと加わり、カーソルが残る。変換中は表示も追加もしない', async (s) => {
  const page = await open(s);
  await page.focus('.item.is-open .rb-body');
  await page.keyboard.press('Control+Home');
  for (let i = 0; i < 2; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.waitForSelector('.cr-add');
  await page.keyboard.press('Control+Shift+Enter');
  assert.deepEqual(await page.evaluate(() => [document.activeElement.className.includes('rb-body'), getSelection().isCollapsed, document.querySelectorAll('.cr-add').length]), [true, true, 0]);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Control+Shift+Enter');
  await page.click('.item.is-open .step-note-input');
  await page.keyboard.press('Control+Home');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Control+Shift+Enter');
  assert.deepEqual((await ranges(page)).map((r) => [r.field, r.quote, r.same]), [['body', '往復', true], ['body', 'のとき', true], ['note', 'わから', true]]);
  assert.deepEqual(await page.evaluate(() => [document.activeElement.className.includes('step-note-input'), document.activeElement.selectionStart, document.activeElement.selectionEnd]), [true, 3, 3]);
  const before = await page.evaluate(() => JSON.stringify([window.step('a').body, window.step('a').note]));
  await page.keyboard.press('Control+Shift+Enter'); // 選んでいない時は、何も加えない
  assert.equal((await chips(page)).length, 3);
  // 変換中
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'にほんご', selectionStart: 0, selectionEnd: 4 });
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.cr-add').count(), 0, '変換中は表示しない');
  await page.keyboard.press('Control+Shift+Enter');
  assert.equal((await chips(page)).length, 3);
  await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  assert.ok(before);
  assert.deepEqual(s.errors, []);
  await page.close();
});

browserTest('別の手順書を開くと、表示名に手順書の題が付き、対象は「選んだ範囲」のまま', async (s) => {
  const page = await open(s);
  await drag(page, '.rb-body', '片道', '片道');
  await page.click('.cr-add');
  await page.evaluate(() => { window.__clmApp.goEditor('c2'); window.__clmApp.showStep('c2', 'z'); });
  await page.waitForTimeout(100);
  assert.deepEqual(await chips(page), ['「交通費」の手順 1 の本文「片道」']);
  assert.equal((await target(page))[0], 'range', '指示欄が選択肢を作り直しても、制限のある対象のまま');
  await page.evaluate(() => window.show('a'));
  await page.waitForTimeout(100);
  assert.deepEqual([await chips(page), (await target(page))[0]], [['手順 1 の本文「片道」'], 'range']);
  await page.click('#topbar button:has-text("一覧")');
  await page.waitForTimeout(200);
  assert.deepEqual(await chips(page), ['「交通費」の手順 1 の本文「片道」'], '一覧の画面でも、どの手順書か分かる');
  await page.selectOption('#cp-target', 'all');
  await page.evaluate(() => { window.__clmApp.goEditor('c2'); });
  await page.waitForTimeout(100);
  assert.notEqual((await target(page))[0], 'range', '利用者がほかの対象を選んだ時は、変えない');
  await page.close();
});

browserTest('幅の狭い画面: 範囲を加えても指示欄を開かず、件数を知らせて、続けて選べる', async (s) => {
  const page = await open(s);
  await page.setViewportSize({ width: 800, height: 768 });
  await page.evaluate(() => { window.isNarrow = true; window.__clmClaudePanel.setOpen(false); });
  for (const [i, word] of ['片道', '往復'].entries()) {
    await drag(page, '.rb-body', word, word);
    await page.click('.cr-add');
    assert.ok((await page.locator('body').innerText()).includes(`指示の対象に加えました（${i + 1} か所）`));
    assert.equal(await page.locator('#cp-panel').isVisible(), false);
  }
  await page.click('.item.is-open [data-range-image]');
  await page.waitForFunction(() => { const i = document.querySelector('.cr-stage img'); return i && i.complete && i.naturalWidth; });
  const b = await page.locator('.cr-dialog').boundingBox();
  assert.ok(b.x >= 0 && b.x + b.width <= 800, `窓が画面に収まる: ${JSON.stringify(b)}`);
  // 窓の中だけを Tab で移り、フォーカスが外れても Esc で閉じる
  const focused = async () => page.evaluate(() => document.activeElement.textContent.slice(0, 12));
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'キャンセル');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'キャンセル', '押せないボタンには移らず、窓の外にも出ない');
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'キャンセル');
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.cr-dialog').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.index), '0');
  assert.deepEqual(s.errors, []);
  await page.close();
});

browserTest('表示を拡大・縮小した時も、選んだ文字のすぐ下に表示する', async (s) => {
  const page = await open(s);
  for (const zoom of ['1.5', '0.7']) {
    await page.evaluate((z) => document.documentElement.style.setProperty('--editor-zoom', z), zoom);
    await page.waitForTimeout(400); // 大きさが変わった後の、位置の合わせ直しを待つ
    await drag(page, '.rb-body', '片道', '片道');
    const near = await page.evaluate(() => { const [b, r] = [document.querySelector('.cr-add').getBoundingClientRect(), getSelection().getRangeAt(0).getBoundingClientRect()]; return [b.top - r.bottom, b.left - r.left]; });
    assert.ok(near[0] >= 0 && near[0] < 12 && Math.abs(near[1]) < 2, `本文 ${zoom}: ${near}`);
    await page.click('.item.is-open .item-text');
    await page.keyboard.press('Control+Home');
    for (let i = 0; i < 2; i++) await page.keyboard.press('Shift+ArrowRight');
    await page.waitForSelector('.cr-add');
    const at = await page.evaluate(() => { const [b, f] = [document.querySelector('.cr-add').getBoundingClientRect(), document.querySelector('.item.is-open .item-text').getBoundingClientRect()]; return [b.top - f.top, f.height, b.left - f.left]; });
    assert.ok(at[0] > 0 && at[0] < at[1] + 12 && at[2] >= 0 && at[2] < 40, `手順の内容 ${zoom}: ${at}`);
  }
  await page.close();
});

browserTest('範囲だけを変えた下書きを反映する: 選んだ文と囲んだ範囲だけが変わり、［元に戻す］1 回で戻る', async (s) => {
  const page = await open(s);
  const out = await page.evaluate(async () => {
    const { aiBridge, rangeTools, store } = window.__clmApp;
    const it = window.step('a');
    const text = rangeTools.text(it.body);
    const quote = '金額は片道ではなく、実際に払った合計を入れる';
    const start = text.indexOf(quote);
    const ranges = [{ id: 'r1', kind: 'text', checklistId: 'c1', stepId: 'a', field: 'body', start, end: start + quote.length, quote, value: it.body },
      { id: 'r2', kind: 'image', checklistId: 'c1', stepId: 'a', index: 0, rect: { x: 58, y: 58, w: 14, h: 14 }, src: it.images[0], full: it.imagesFull[0], edit: 'null', images: it.images.slice() }];
    const before = JSON.stringify(store.state.checklists);
    const d = aiBridge.openDraft({ lists: ['c1'] });
    const r = await d.apply([{ op: 'replaceRange', range: 'r1', text: '往復で払った合計の金額を入力する。' }, { op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x: 59, y: 59, w: 12, h: 12 }] }, { op: 'updateStep', stepId: 'a', note: '外' }], { checklistId: 'c1', ranges });
    const { request } = d.preview();
    const keep = window.CLMRange.keepUnits(request, window.CLMApproval.allUnits(request), ranges, store.state.checklists);
    const c = await d.commit({ request, unitIds: keep.unitIds });
    d.dispose();
    const now = window.step('a');
    const res = { rejected: r.rejected, ok: c.ok, body: now.body, note: now.note === it.note, shapes: now.imageEdits[0].objects.length, other: now.images[1] === it.images[1] };
    store.undo();
    return Object.assign(res, { back: JSON.stringify(store.state.checklists) === before });
  });
  assert.deepEqual(out, { rejected: ['3 件目（updateStep）: 選んだ範囲の外の変更のため、反映しませんでした'], ok: true, body: '<ul><li>往復のときは「往復」にチェックを付ける</li><li>往復で払った合計の金額を入力する。</li></ul>',
    note: true, shapes: 1, other: true, back: true });
  await page.close();
});
