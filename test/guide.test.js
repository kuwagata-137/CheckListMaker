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

    // 最後のステップを完了 → focusMain 付きで閉じ、全画面に戻ってサマリ表示（決定2）
    stub.actionCb('complete');
    await waitFor(() => calls.close.length === 1, { label: 'guide close' });
    assert.equal(calls.close[0].focusMain, true);
    await waitFor(() => overlay.style.display !== 'none' && /実行完了/.test(overlay.textContent),
      { label: 'サマリ表示' });
    overlay.querySelector('[data-pl="exit"]').click();
    assert.equal(doc.querySelector('.player-overlay'), null);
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

test('guide.html — 本文・画像の切り替え・拡大の表示（v1.3.0 4-6）', async (t) => {
  const sent = [];
  const sizes = [];
  let step;
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'guide.html'), 'utf8'), {
    runScripts: 'dangerously',
    beforeParse(w) { w.guideAPI = { onStep: (f) => { step = f; }, sendAction: (a) => sent.push(a), resize: (s) => sizes.push(s) }; },
  });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const $ = (id) => doc.getElementById(id);
  const key = (k, el = doc.body) => el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const base = { title: 'A', word: '手順', index: 1, total: 3, text: '入力する', body: '<p>説明</p><table><tbody><tr><td>表</td></tr></tbody></table>', note: '', stdMin: 0, seconds: 0, image: PX_PNG, imageIndex: 1, imageCount: 2 };

  step(base);
  assert.equal($('detail').hidden, false);
  assert.ok($('detail').querySelector('table td'));
  assert.equal($('imgnav').hidden, false);
  assert.equal($('imgCount').textContent, '1 / 2枚');
  assert.deepEqual([$('imgPrev').disabled, $('imgNext').disabled], [true, false]);
  assert.match($('imgPrev').textContent + $('imgNext').textContent, /前の画像.*次の画像/);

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

  $('shot').click();
  assert.equal($('card').classList.contains('zoomed'), true);
  step({ ...base, index: 2, body: '', image: null, imageIndex: 1, imageCount: 0 });
  assert.equal($('body').scrollTop, 0);
  assert.deepEqual([$('detail').hidden, $('imgnav').hidden, $('shot').hidden], [true, true, true], '本文も画像もない手順は、前の版と同じ表示');
  assert.equal($('card').classList.contains('zoomed'), false, '画像のない手順では、元の大きさに戻す');
  assert.equal(sizes.at(-1).width, 320);
});

test('小窓の画面を、別のページへ移さない', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(src, /guideWin\.webContents\.on\('will-navigate', \(e\) => e\.preventDefault\(\)\)/);
  assert.match(src, /guideWin\.webContents\.setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
});
