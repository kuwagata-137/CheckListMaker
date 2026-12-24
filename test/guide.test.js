'use strict';
// ガイド小窓（3-R6）のテスト。仕様は docs/spec-3-R6-guide-overlay.md 参照。
// ①ペイロード純関数 ②プレイヤーの小窓モード（guideAPI スタブ） ③guide.html の表示（jsdom）を検証する。
// 小窓の大きさと位置は、Electron で確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { bootApp, waitFor, ROOT, PX_JPEG, PX_PNG } = require('./harness');

// 記録用の guideAPI スタブ。onAction/onClosed のコールバックを取り出して
// 「小窓からの操作」をテストから直接発火できるようにする。
function stubGuideAPI() {
  const calls = { open: [], update: [], close: [] };
  const stub = {
    available: true,
    open: (p) => { calls.open.push(p); return Promise.resolve({ ok: true }); },
    update: (p) => { calls.update.push(p); return Promise.resolve({ ok: true }); },
    close: (o) => { calls.close.push(o || {}); return Promise.resolve({ ok: true }); },
    onAction: (cb) => { stub.actionCb = cb; },
    onClosed: (cb) => { stub.closedCb = cb; },
  };
  return { stub, calls };
}

test('guide — guideStepPayload（純関数）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M } = T;

  const c = M.createChecklist('template', '手順書');
  c.sections[0].title = '準備';
  const sid = c.sections[0].id;
  M.addItem(c, sid, '「保存」ボタンをクリック');
  c.sections[0].items[0].note = 'メモです';
  c.sections[0].items[0].time = '2';
  const steps = T.playerSteps(c);

  await t.test('フィールド一式（index は 1 始まり・stdMin は分・image は null）', () => {
    const p = T.guideStepPayload(c, steps, 0, [{ status: 'pending', seconds: 42 }]);
    assert.deepEqual([p.checklistId, p.stepId], [c.id, c.sections[0].items[0].id]);
    assert.equal(p.title, '手順書');
    assert.equal(p.sectionTitle, '準備');
    assert.equal(p.index, 1);
    assert.equal(p.total, 1);
    assert.equal(p.text, '「保存」ボタンをクリック');
    assert.equal(p.note, 'メモです');
    assert.equal(p.stdMin, 2);
    assert.equal(p.seconds, 42);
    assert.equal(p.image, null);
  });

  await t.test('境界: 範囲外 index・null は落ちずに null', () => {
    assert.equal(T.guideStepPayload(c, steps, 5, []), null);
    assert.equal(T.guideStepPayload(null, steps, 0, []), null);
    const p = T.guideStepPayload(c, steps, 0, null);
    assert.equal(p.seconds, 0, 'results 無しでも seconds は 0');
  });
});

test('guide — プレイヤーの小窓モード（guideAPI スタブ）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M, store } = T;
  const win = app.window;
  const doc = app.document;

  const c = M.createChecklist('template', '小窓テスト');
  const sid = c.sections[0].id;
  M.addItem(c, sid, '手順その1');
  M.addItem(c, sid, '手順その2');
  store.commit((s) => M.addChecklist(s, c));

  await t.test('「小窓で実行」起動: オーバーレイが隠れ open にペイロードが届く', async () => {
    const { stub, calls } = stubGuideAPI();
    win.guideAPI = stub;
    const overlay = T.openPlayer(c.id, null, { gadget: true });
    await waitFor(() => calls.open.length === 1, { label: 'guide open' });
    assert.equal(overlay.style.display, 'none', '全画面オーバーレイは隠れる');
    assert.equal(calls.open[0].index, 1);
    assert.equal(calls.open[0].total, 2);
    assert.equal(calls.open[0].text, '手順その1');

    // 小窓の「✓ 完了して次へ」→ 本体のチェックに同期し update が飛ぶ
    stub.actionCb('complete');
    await waitFor(() => calls.update.length === 1, { label: 'guide update' });
    assert.equal(M.findChecklist(store.state, c.id).sections[0].items[0].done, true);
    assert.equal(calls.update[0].index, 2);
    assert.deepEqual([calls.open[0].done, calls.update[0].done], [0, 1], '進み具合の線は、完了した件数で伸ばす');

    // 最後のステップを完了 → focusMain 付きで閉じ、全画面に戻ってサマリ表示（決定2）
    stub.actionCb('complete');
    await waitFor(() => calls.close.length === 1, { label: 'guide close' });
    assert.equal(calls.close[0].focusMain, true);
    await waitFor(() => overlay.style.display !== 'none' && /実行完了/.test(overlay.textContent),
      { label: 'サマリ表示' });
    overlay.querySelector('[data-pl="exit"]').click();
    assert.equal(doc.querySelector('.player-overlay'), null);
  });

  await t.test('本体で完了を元に戻すと、小窓の進み具合もすぐに変わる。最後の未実施が済むと、途中の手順でも結果を表示する', async () => {
    const d = M.createChecklist('template', '元に戻す');
    ['a', 'b', 'c'].forEach((x) => M.addItem(d, d.sections[0].id, x));
    store.commit((s) => M.addChecklist(s, d));
    const { stub, calls } = stubGuideAPI();
    win.guideAPI = stub;
    const overlay = T.openPlayer(d.id, null, { gadget: true });
    await waitFor(() => calls.open.length === 1, { label: 'guide open' });
    stub.actionCb('complete');
    await waitFor(() => calls.update.length === 1, { label: 'guide update' });
    store.undo();
    await waitFor(() => calls.update.length === 2, { label: '元に戻した後の update' });
    assert.deepEqual(calls.update.map((p) => [p.index, p.done]), [[2, 1], [2, 0]], '手順は移らず、件数だけが変わる');
    store.commit((s) => { M.findChecklist(s, d.id).title = '別の変更'; });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.update.length, 2, '完了の件数が変わらない変更では、送り直さない');
    store.commit((s) => { M.findChecklist(s, d.id).sections[0].items.forEach((x, i) => { x.done = i !== 1; }); });
    await waitFor(() => calls.update.length === 3, { label: '本体で完了にした後の update' });
    stub.actionCb('complete'); // 手順 2 / 3
    await waitFor(() => calls.close.length === 1 && /実行完了/.test(overlay.textContent), { label: '結果の表示' });
    assert.equal(calls.update.length, 3);
    overlay.querySelector('[data-pl="exit"]').click();
    store.undo();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.update.length, 3, '作業を終えた後は送らない');
  });

  await t.test('小窓の ✕（closed 通知）: 全画面の実行モードへ戻る', async () => {
    const cur = M.findChecklist(store.state, c.id);
    cur.sections[0].items.forEach((it) => (it.done = false));
    const { stub, calls } = stubGuideAPI();
    win.guideAPI = stub;
    const overlay = T.openPlayer(c.id, null, { gadget: true });
    await waitFor(() => calls.open.length === 1, { label: 'guide open' });
    stub.closedCb();
    assert.equal(overlay.style.display, '', 'オーバーレイが再表示される');
    assert.match(overlay.textContent, /手順 1 \/ 2/, '同じ位置から全画面で継続');
    overlay.querySelector('[data-pl="exit"]').click();
  });

  await t.test('全画面 →「🧭 小窓に切替」ボタンで途中から小窓モードへ', async () => {
    const { stub, calls } = stubGuideAPI();
    win.guideAPI = stub;
    const overlay = T.openPlayer(c.id);
    const btn = overlay.querySelector('[data-pl="guide"]');
    assert.ok(btn, 'guideAPI があるときは切替ボタンが出る');
    btn.click();
    await waitFor(() => calls.open.length === 1, { label: 'guide open' });
    assert.equal(overlay.style.display, 'none');
    // 実行モードを終了すると小窓も閉じる
    stub.closedCb && overlay.remove(); // 後片付け（close 経路は上のテストで検証済み）
  });

  await t.test('guideAPI が無い（ブラウザ/単体HTML）: 切替ボタン自体が出ない', () => {
    delete win.guideAPI;
    const overlay = T.openPlayer(c.id);
    assert.equal(overlay.querySelector('[data-pl="guide"]'), null);
    overlay.remove();
  });
});

test('guide — 本文と画像の枚数を小窓へ送る（v1.3.0 4-6）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M, store } = T;
  const c = M.createChecklist('template', '本文');
  M.addItem(c, c.sections[0].id, '手順その1');
  M.addItem(c, c.sections[0].id, '手順その2');
  const [a, b] = c.sections[0].items;
  a.images = [PX_JPEG, PX_PNG, PX_JPEG];
  a.body = '<p onclick="x()"><b>太字</b><a href="https://example.com/">リンク</a><img src="x" onerror="x()"></p><script>x()</script><ul><li>箇条</li></ul><table><tr><td style="background-color:#ffe0e0;position:fixed">表</td></tr></table>';
  b.body = '<p><br></p>';
  store.commit((s) => M.addChecklist(s, c));

  await t.test('本文は安全化した HTML にする。空の本文と、ToDo 型の本文は送らない', () => {
    const p = T.guideStepPayload(c, T.playerSteps(c), 0, []);
    assert.match(p.body, /<b>太字<\/b>リンク/);
    assert.match(p.body, /<ul><li>箇条<\/li><\/ul><table/);
    assert.match(p.body, /background-color/);
    assert.doesNotMatch(p.body, /<a|<img|<script|onclick|onerror|position/);
    assert.deepEqual([p.imageIndex, p.imageCount], [1, 3]);
    const q = T.guideStepPayload(c, T.playerSteps(c), 1, []);
    assert.deepEqual([q.body, q.imageCount], ['', 0]);
    const todo = M.createChecklist('todo', 'A');
    M.addItem(todo, todo.sections[0].id, 'x');
    todo.sections[0].items[0].body = '<p>本文</p>';
    assert.equal(T.guideStepPayload(todo, T.playerSteps(todo), 0, []).body, '');
    const overlay = T.openPlayer(c.id);
    assert.ok(overlay.querySelector('.pl-bodyview'), '全画面にも本文を表示する');
    overlay.querySelector('[data-pl="exit"]').click();
  });

  await t.test('小窓は、画像の読み込みを待たずに、押した時に開く。画像は、読み込んだ後に加える', async () => {
    const { stub, calls } = stubGuideAPI();
    app.window.guideAPI = stub;
    const overlay = T.openPlayer(c.id, null, { gadget: true });
    assert.deepEqual([calls.open.length, calls.open[0].image], [1, null], '押した時に開く');
    await waitFor(() => calls.update.length === 1, { label: '画像' });
    assert.deepEqual([calls.update[0].index, calls.update[0].image], [1, PX_JPEG]);
    stub.closedCb();
    overlay.querySelector('[data-pl="exit"]').click();
    delete app.window.guideAPI;
  });

  await t.test('小窓の［次の画像］［前の画像］で画像だけを切り替え、全画面に戻っても同じ画像を表示する', async () => {
    const { stub, calls } = stubGuideAPI();
    app.window.guideAPI = stub;
    const overlay = T.openPlayer(c.id, null, { gadget: true });
    await waitFor(() => calls.open.length === 1, { label: 'guide open' });
    stub.actionCb('image-prev'); // 先頭では動かない
    stub.actionCb('image-next');
    await waitFor(() => calls.update.length === 1, { label: 'guide update' });
    assert.deepEqual([calls.update[0].index, calls.update[0].imageIndex, calls.update[0].image], [1, 2, PX_PNG]);
    assert.equal(M.findChecklist(store.state, c.id).sections[0].items[0].done, false);
    stub.actionCb('image-next');
    stub.actionCb('image-next'); // 末尾では動かない
    await waitFor(() => calls.update.length === 2, { label: 'guide update' });
    assert.equal(calls.update[1].imageIndex, 3);
    stub.closedCb();
    assert.equal(overlay.querySelector('.pl-thumbs .active').dataset.plImg, '2');
    overlay.querySelector('[data-pl="exit"]').click();
    delete app.window.guideAPI;
  });
});

// guide.html を jsdom で開く
function openGuideHtml(t) {
  const sent = [];
  const sizes = [];
  const out = { sent, sizes, closed: 0 };
  let step;
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'guide.html'), 'utf8'), {
    runScripts: 'dangerously',
    beforeParse(w) { w.guideAPI = { onStep: (f) => { step = f; }, sendAction: (a) => sent.push(a), resize: (s) => sizes.push(s) }; },
  });
  const doc = dom.window.document;
  const $ = (id) => doc.getElementById(id);
  const key = (k, el = doc.body, over = {}) => el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over }));
  const real = dom.window.close.bind(dom.window);
  dom.window.close = () => { out.closed += 1; };
  t.after(real);
  const zoomed = () => $('card').classList.contains('zoomed');
  return Object.assign(out, { dom, doc, $, key, zoomed, step: (p) => step(p) });
}
const STEP = { checklistId: 'c1', stepId: 's1', title: 'A', word: '手順', index: 1, total: 3, text: '入力する', body: '<p>説明</p><table><tbody><tr><td>表</td></tr></tbody></table>', note: '', stdMin: 0, seconds: 0, image: PX_PNG, imageIndex: 1, imageCount: 2 };

test('guide.html — 本文・画像の切り替えの表示（v1.3.0 4-6）', (t) => {
  const { dom, doc, $, key, step, sent } = openGuideHtml(t);
  const base = STEP;

  step({ ...base, index: 3, done: 1 });
  assert.equal($('bar').style.width, '33%', '表示中の位置ではなく、完了した件数で伸ばす');
  step(base);
  assert.equal($('detail').hidden, false);
  assert.ok($('detail').querySelector('table td'));
  assert.equal($('imgnav').hidden, false);
  assert.equal($('imgCount').textContent, '1 / 2枚');
  assert.deepEqual([$('imgPrev').disabled, $('imgNext').disabled], [true, false]);
  assert.deepEqual(['imgPrev', 'imgNext'].map((i) => [$(i).textContent, $(i).getAttribute('aria-label')]), [['← 前', '前の画像'], ['次 →', '次の画像']]);

  $('body').scrollTop = 50;
  $('imgNext').click();
  assert.deepEqual(sent, ['image-next']);
  step({ ...base, imageIndex: 2 });
  assert.equal($('body').scrollTop, 50, '画像だけを切り替えた時は、読んでいた位置を変えない');
  assert.deepEqual([$('imgPrev').disabled, $('imgNext').disabled], [false, true]);
  key('Tab');
  $('imgPrev').focus();
  key('Enter', $('imgPrev'));
  key(' ', $('skip'));
  assert.deepEqual(sent, ['image-next'], 'Tab で移ったボタンの Enter・Space は、完了にしない');
  step(base);
  assert.equal(doc.activeElement.id, 'imgNext', '押せなくなった時は、反対のボタンへ移す');
  step({ ...base, imageIndex: 2 });
  doc.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
  key(' ', $('skip'));
  assert.deepEqual(sent.splice(1), ['complete'], 'マウスで押した後の Space は、完了にする');
  key('ArrowDown');
  assert.equal($('body').scrollTop, 90);
  assert.equal(sent.length, 1);
  key(' ');
  assert.deepEqual(sent, ['image-next', 'complete']);

  step({ ...base, stepId: 's2', index: 2, body: '', image: null, imageIndex: 1, imageCount: 0 });
  assert.equal($('body').scrollTop, 0);
  assert.deepEqual([$('detail').hidden, $('imgbar').hidden, $('shot').hidden], [true, true, true], '本文も画像もない手順では、欄を表示しない');
  step({ ...base, stepId: 's3', imageCount: 1 });
  assert.deepEqual([$('imgbar').hidden, $('imgnav').hidden, $('zoom').textContent], [false, true, '画像を拡大'], '画像が 1 枚の時も、［画像を拡大］を表示する');
});

test('guide.html — 画像の拡大（v1.3.0 4-6）', (t) => {
  const g = openGuideHtml(t);
  const { doc, $, key, step, sent, sizes, zoomed } = g;
  step(STEP);
  assert.equal($('size').hidden, true);
  $('zoom').click();
  assert.ok(zoomed());
  assert.deepEqual([$('zoom').textContent, $('size').textContent, $('size').hidden, sizes.at(-1).width], ['元の大きさに戻す', 'さらに大きく表示', false, 900]);
  assert.match($('hint').textContent, /画像を押すと、元の大きさに戻ります/);
  key('Escape');
  key('Escape', doc.body, { repeat: true });
  assert.deepEqual([zoomed(), g.closed, sizes.at(-1).height], [false, 0, 560], '拡大中の Esc は、元の大きさに戻すだけ');
  key('Escape');
  assert.equal(g.closed, 1, '拡大していない時の Esc は、小窓を閉じる');

  // 画像を押した時: 全体の表示なら元の大きさへ、さらに大きく表示なら全体の表示へ
  $('shot').click();
  $('size').click();
  assert.deepEqual([$('size').textContent, $('shot').classList.contains('is-large')], ['全体を表示', true]);
  $('shot').click();
  assert.deepEqual([zoomed(), $('size').textContent], [true, 'さらに大きく表示']);
  $('shot').click();
  assert.equal(zoomed(), false);

  // キー: さらに大きく表示の時は画像を、それ以外は文章を動かす
  $('zoom').click();
  $('size').click();
  $('shot').scrollTop = 0;
  key('ArrowDown', $('size'));
  key('ArrowRight', $('size'), { shiftKey: true });
  assert.deepEqual([$('shot').scrollTop, $('shot').scrollLeft, $('body').scrollTop, sent.length], [40, 40, 0, 0]);
  step({ ...STEP, imageIndex: 2 });
  assert.deepEqual([zoomed(), $('shot').classList.contains('is-large')], [true, true], '画像を切り替えた時は、大きさを変えない');

  // 手順を移っても、画像の拡大を続ける（v1.3.1）。［さらに大きく表示］は、全体の表示に戻す
  for (const [name, next] of Object.entries({
    次の手順: { stepId: 's2', index: 2 },
    前の手順: { stepId: 's1', index: 1 },
    '並べ替えで、同じ番号が別の手順になった時': { stepId: 's9', index: 1 },
    別の手順書: { checklistId: 'c2', stepId: 's9', index: 1 },
  })) {
    if (!zoomed()) $('zoom').click();
    if ($('size').textContent !== '全体を表示') $('size').click();
    step({ ...STEP, ...next });
    assert.deepEqual([zoomed(), $('shot').classList.contains('is-large'), $('size').hidden, sizes.at(-1).width], [true, false, false, 900], name);
  }
  // 画像がない手順では元の大きさに戻し、次に画像がある手順でまた拡大する。利用者が戻した時は、拡大しない
  step({ ...STEP, stepId: 'n1', index: 2, image: '' });
  assert.deepEqual([zoomed(), sizes.at(-1).width], [false, 320]);
  step({ ...STEP, stepId: 'n2', index: 3 });
  assert.deepEqual([zoomed(), sizes.at(-1).width], [true, 900]);
  $('zoom').click();
  step({ ...STEP, stepId: 'n3', index: 4 });
  assert.equal(zoomed(), false);

  // Tab で移ったボタンが消えた時は、対になるボタンへ移す（続けて押した Enter が、完了にならない）
  $('zoom').click();
  key('Tab');
  $('size').focus();
  key('Escape');
  assert.equal(doc.activeElement.id, 'zoom');
  $('zoom').click();
  $('toggle').click();
  assert.deepEqual([zoomed(), $('card').classList.contains('mini'), sizes.at(-1).height], [false, true, 56]);
  const e = new g.dom.window.KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
  $('zoom').dispatchEvent(e);
  assert.equal(e.defaultPrevented, true, 'Enter を押し続けても 1 回だけ');
});

test('guide.html — 手順書か手順が変わった時は、番号が同じでも全部を表示し直す（v1.3.0）', (t) => {
  const { $, step } = openGuideHtml(t);
  const shown = () => [$('title').textContent, $('text').textContent, $('detail').textContent, $('body').scrollTop, $('elapsed').textContent, $('imgCount').textContent];
  step({ ...STEP, seconds: 65, imageIndex: 2 });
  $('body').scrollTop = 70;
  step({ ...STEP, checklistId: 'c2', stepId: 't1', title: 'B', text: '電源を切る', body: '<p>赤いボタンを押す。</p>' });
  assert.deepEqual(shown(), ['B', '電源を切る', '赤いボタンを押す。', 0, '0:00', '1 / 2枚'], '別の手順書');
  $('body').scrollTop = 70;
  step({ ...STEP, checklistId: 'c2', stepId: 't1', title: 'B', text: '電源を入れる', body: '<p>青いボタンを押す。</p>' });
  assert.deepEqual(shown(), ['B', '電源を入れる', '青いボタンを押す。', 70, '0:00', '1 / 2枚'], '同じ手順の内容が変わった時は、読んでいた位置を保つ');
  step({ ...STEP, checklistId: 'c2', stepId: 't2', title: 'B', text: '片付ける', body: '<p>青いボタンを押す。</p>' });
  assert.deepEqual(shown().slice(1, 4), ['片付ける', '青いボタンを押す。', 0], '並べ替えで、同じ番号が別の手順になった時');
  step({ ...STEP, checklistId: 'c2', stepId: 't2', body: '' });
  assert.equal($('detail').hidden, true);
});

test('小窓で作業している間に別の手順書を始めると、前の作業を終えて、同じ小窓で続ける（v1.3.0）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M, store } = T;
  const { stub, calls } = stubGuideAPI();
  app.window.guideAPI = stub;
  const [a, b] = ['A', 'B'].map((x) => { const c = M.createChecklist('template', x); M.addItem(c, c.sections[0].id, x + '1'); M.addItem(c, c.sections[0].id, x + '2'); store.commit((s) => M.addChecklist(s, c)); return c; });
  const first = T.openPlayer(a.id, null, { gadget: true });
  await waitFor(() => calls.open.length === 1, { label: 'open' });
  const second = T.openPlayer(b.id, null, { gadget: true });
  await waitFor(() => calls.open.length === 2, { label: 'open 2' });
  assert.deepEqual([first.isConnected, second.isConnected, calls.close.length], [false, true, 0]);
  assert.deepEqual([calls.open[1].checklistId, calls.open[1].text], [b.id, 'B1']);
  stub.actionCb('complete');
  const done = (c) => [...M.findChecklist(store.state, c.id).sections[0].items].map((x) => x.done);
  assert.equal(JSON.stringify([done(a), done(b)]), '[[false,false],[true,false]]');
  T.openPlayer(a.id); // 全画面で始めた時は、小窓を閉じる
  assert.equal(calls.close.length, 1);
  app.document.querySelector('.player-overlay [data-pl="exit"]').click();
  assert.equal(app.document.querySelector('.player-overlay'), null);
});

test('画像の拡大の共通の処理は、index.html と guide.html で同じ内容', () => {
  const [a, b] = ['index.html', 'guide.html'].map((f) => {
    const m = /\/\/ ---- 画像の拡大の共通の処理（ここから[^]*?ここまで） ----/.exec(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    assert.ok(m, f);
    return m[0].replace(/^ +/gm, '');
  });
  assert.equal(a, b);
});

test('小窓の大きさと位置は、画面の作業領域に収める', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const code = /const GUIDE_SIZE[^]*?\n}\n/.exec(src)[0];
  const { GUIDE_SIZE, guideBounds } = new Function(`${code}; return { GUIDE_SIZE, guideBounds };`)();
  assert.match(fs.readFileSync(path.join(ROOT, 'guide.html'), 'utf8'), new RegExp(`normal: \\{ width: ${GUIDE_SIZE.width}, height: ${GUIDE_SIZE.height} \\}`));
  for (const area of [{ x: 0, y: 0, width: 1366, height: 728 }, { x: 60, y: 0, width: 1306, height: 768 }, { x: 0, y: 40, width: 911, height: 472 }, { x: -1920, y: 0, width: 1920, height: 1040 }]) {
    for (const anchor of [{ right: area.x + area.width - 24, top: area.y + 24 }, { right: area.x + 100, top: area.y - 50 }, { right: area.x + area.width + 200, top: area.y + area.height - 60 }]) {
      for (const size of [GUIDE_SIZE, { width: 540, height: 56 }, { width: 900, height: 700 }]) {
        const b = guideBounds(anchor, size, area);
        assert.ok(b.x >= area.x && b.y >= area.y && b.x + b.width <= area.x + area.width && b.y + b.height <= area.y + area.height, JSON.stringify([area, anchor, b]));
      }
    }
  }
});

test('小窓の画面を、別のページへ移さない', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(src, /guideWin\.webContents\.on\('will-navigate', \(e\) => e\.preventDefault\(\)\)/);
  assert.match(src, /guideWin\.webContents\.setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
});
