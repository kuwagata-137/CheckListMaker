'use strict';
// 実行モード（3-R5）のテスト。仕様は docs/spec-3-R5-player.md 参照。
// 前半は純関数、後半はブラウザモード起動でのプレイヤー動作（DOM）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, PX_JPEG, PX_PNG, waitFor } = require('./harness');

// steps: [{done, time, text}] の略記からチェックリストを組む
function buildChecklist(M, spec) {
  const c = M.createChecklist('template', 'テスト手順');
  const sid = c.sections[0].id;
  spec.forEach((over, i) => {
    const it = M.createItem(over.text || `手順${i + 1}`);
    Object.assign(it, over);
    c.sections[0].items.push(it);
  });
  M.addSection(c, '後半');
  return { c, sid };
}

test('player — 実行モードの純関数', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M } = T;

  await t.test('playerSteps — 全セクションの項目を平坦化・セクション指定で絞る', () => {
    const { c, sid } = buildChecklist(M, [{}, {}]);
    const s2 = c.sections[1];
    s2.items.push(M.createItem('後半の手順'));
    const all = T.playerSteps(c);
    assert.equal(all.length, 3);
    assert.equal(all[0].sectionId, sid);
    assert.equal(all[2].sectionTitle, '後半');
    const only = T.playerSteps(c, s2.id);
    assert.equal(only.length, 1);
    assert.equal(only[0].item.text, '後半の手順');
    assert.equal(T.playerSteps(null).length, 0, 'null でも落ちない');
  });

  await t.test('playerStartIndex — 最初の未チェックから再開・全部済みなら先頭', () => {
    const { c } = buildChecklist(M, [{ done: true }, { done: false }, { done: false }]);
    assert.equal(T.playerStartIndex(T.playerSteps(c)), 1);
    c.sections[0].items.forEach((it) => (it.done = true));
    assert.equal(T.playerStartIndex(T.playerSteps(c)), 0);
    assert.equal(T.playerStartIndex([]), 0);
  });

  await t.test('formatPlayerTime — m:ss 形式・不正値は 0:00', () => {
    assert.equal(T.formatPlayerTime(0), '0:00');
    assert.equal(T.formatPlayerTime(9), '0:09');
    assert.equal(T.formatPlayerTime(75), '1:15');
    assert.equal(T.formatPlayerTime(600), '10:00');
    assert.equal(T.formatPlayerTime(-5), '0:00');
    assert.equal(T.formatPlayerTime('x'), '0:00');
  });

  await t.test('playerSummary — 完了/スキップ/合計実測/合計標準（time は分）', () => {
    const { c } = buildChecklist(M, [{ time: '1' }, { time: '2' }, { time: '' }]);
    const steps = T.playerSteps(c);
    const results = [{ skipped: false, seconds: 30 }, { skipped: true, seconds: 15 }, { skipped: false, seconds: 0 }];
    steps[0].item.done = true;
    const sum = T.playerSummary(steps, results);
    assert.deepEqual(
      JSON.parse(JSON.stringify(sum)),
      { total: 3, done: 1, skipped: 1, pending: 1, seconds: 45, stdSeconds: 180 }
    );
    steps[0].item.done = false; // 完了は、手順書の今の状態で数える
    steps[1].item.done = true;
    const now = T.playerSummary(steps, results);
    assert.deepEqual([now.done, now.skipped, now.pending], [1, 0, 2]);
    const empty = T.playerSummary([], []);
    assert.equal(empty.total, 0);
    assert.equal(empty.stdSeconds, 0);
  });
});

test('player — プレイヤーの DOM 動作（チェック同期・キーボード・サマリ）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M, store } = T;
  const doc = app.document;
  const win = app.window;

  const key = (k) =>
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

  // 2手順のリストをストアに用意
  const c = M.createChecklist('template', 'DOMテスト');
  const sid = c.sections[0].id;
  M.addItem(c, sid, '「保存」ボタンをクリック');
  M.addItem(c, sid, '「閉じる」をクリック');
  c.sections[0].items[0].note = '上書き確認は「はい」';
  c.sections[0].items[0].time = '1';
  store.commit((s) => M.addChecklist(s, c));

  await t.test('開く → 1手順目が表示される（文・メモ・所要時間）', () => {
    const overlay = T.openPlayer(c.id);
    assert.ok(doc.querySelector('.player-overlay'), 'オーバーレイが開く');
    assert.match(overlay.querySelector('.pl-text').textContent, /保存/);
    assert.match(overlay.querySelector('.pl-note').textContent, /上書き確認/);
    assert.match(overlay.textContent, /手順 1 \/ 2/);
    assert.match(overlay.querySelector('.pl-times').textContent, /1:00/, '所要時間 1分 = 1:00');
    overlay.remove(); // 後片付け（次のサブテストで開き直す）
  });

  await t.test('Space で完了 → 本体の done に同期して次のステップへ', () => {
    const overlay = T.openPlayer(c.id);
    key(' ');
    const cur = M.findChecklist(store.state, c.id);
    assert.equal(cur.sections[0].items[0].done, true, '本体のチェックと同期（決定1）');
    assert.match(overlay.textContent, /手順 2 \/ 2/, '次のステップへ進む');
    assert.ok(store.canUndo(), '通常 commit なので Undo できる');
    key('Escape');
    assert.equal(doc.querySelector('.player-overlay'), null, 'Esc で閉じる');
  });

  await t.test('→ はスキップ（チェックなし）で、最後まで進むとサマリ', () => {
    const cur = M.findChecklist(store.state, c.id);
    cur.sections[0].items.forEach((it) => (it.done = false));
    const overlay = T.openPlayer(c.id);
    key('ArrowRight'); // 手順1をスキップ
    key('ArrowRight'); // 手順2をスキップ → サマリ
    assert.equal(cur.sections[0].items[0].done, false, 'スキップはチェックを付けない（決定4）');
    assert.match(overlay.textContent, /実行完了/, 'サマリ表示');
    assert.match(overlay.textContent, /スキップ/);
    const stats = [...overlay.querySelectorAll('.pl-stat .v')].map((el) => el.textContent.trim());
    assert.equal(stats[0], '0 / 2', '完了 0');
    assert.equal(stats[1], '2', 'スキップ 2');
    overlay.querySelector('[data-pl="exit"]').click();
    assert.equal(doc.querySelector('.player-overlay'), null, 'リストに戻るで閉じる');
  });

  await t.test('チェック済みから再開・完了済みは「完了」扱いで開始', async () => {
    const cur = M.findChecklist(store.state, c.id);
    cur.sections[0].items[0].done = true;
    cur.sections[0].items[1].done = false;
    const overlay = T.openPlayer(c.id);
    assert.match(overlay.textContent, /手順 2 \/ 2/, '未チェックの最初から再開（決定3）');
    key('Enter'); // Enter でも完了できる → サマリ
    assert.match(overlay.textContent, /実行完了/);
    const stats = [...overlay.querySelectorAll('.pl-stat .v')].map((el) => el.textContent.trim());
    assert.equal(stats[0], '2 / 2', '事前チェック分も完了に数える');
    // もう一度実行 → ステップ表示に戻る
    overlay.querySelector('[data-pl="again"]').click();
    await waitFor(() => doc.querySelector('.app-dialog-choices'), { label: '完了の印を外すかの確認' }); // v1.3.2
    doc.querySelector('.app-dialog-choices [data-dlg="b1"]').click(); // 印を付けたまま見る
    await waitFor(() => /手順 1 \/ 2/.test(overlay.textContent), { label: '全部チェック済みなら先頭から' });
    key('Escape');
  });

  await t.test('セクション単位の実行と、空リストではトースト', () => {
    const c2 = M.createChecklist('todo', 'セクション実行');
    M.addSection(c2, '対象');
    const s2 = c2.sections[1];
    s2.items.push(M.createItem('対象セクションの項目'));
    store.commit((s) => M.addChecklist(s, c2));
    const overlay = T.openPlayer(c2.id, s2.id);
    assert.match(overlay.textContent, /項目 1 \/ 1/, '対象セクションだけを実行');
    assert.match(overlay.querySelector('.pl-text').textContent, /対象セクションの項目/);
    key('Escape');
    assert.equal(T.openPlayer(c2.id, c2.sections[0].id), undefined, '空セクションは開かない');
    assert.ok(doc.querySelector('#toast-host .toast'), '案内トーストが出る');
  });
});

test('player — 画像の拡大（v1.3.0 4-5）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M, store } = T;
  const doc = app.document;
  const key = (k, over = {}, el = doc.activeElement || doc.body) =>
    el.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over }));
  const zoom = () => doc.querySelector('.img-zoom');
  const $z = (op) => zoom().querySelector(`[data-iz="${op}"]`);
  const open = (type, images) => {
    const c = M.createChecklist(type, 'A');
    for (const im of [images, []]) {
      const it = M.createItem('x');
      it.images = im;
      c.sections[0].items.push(it);
    }
    store.commit((s) => M.addChecklist(s, c));
    const overlay = T.openPlayer(c.id);
    return { overlay, items: () => M.findChecklist(store.state, c.id).sections[0].items, step: () => overlay.querySelector('.pl-counter').textContent };
  };

  await t.test('画像か［画像を拡大］を押すと開き、もう一度押すか、Esc か［閉じる］で戻る', () => {
    const p = open('template', [PX_JPEG]);
    const button = () => p.overlay.querySelector('button[data-pl="zoom"]');
    assert.equal(button().textContent, '画像を拡大');
    p.overlay.querySelector('.pl-img').click();
    assert.equal(zoom().parentElement, doc.body, '作業中の画面の構成に左右されない位置に置く');
    assert.equal(zoom().getAttribute('role'), 'dialog');
    assert.equal($z('prev'), null, '画像が 1 枚の時は、前後のボタンを表示しない');
    zoom().querySelector('.iz-img').click();
    assert.equal(zoom(), null);
    button().click();
    $z('close').click();
    assert.equal(zoom(), null);
    button().click();
    key('Escape');
    assert.equal(zoom(), null);
    assert.ok(p.overlay.isConnected, '拡大中の Esc では、作業を終了しない');
    key('Escape', { repeat: true });
    assert.ok(p.overlay.isConnected, 'Esc を押し続けても、作業を終了しない');
    key('Escape');
    assert.equal(p.overlay.isConnected, false);
  });

  await t.test('← → で画像を切り替え、手順は進めない。完了のキーも働かせない', () => {
    const p = open('template', [PX_JPEG, PX_PNG, PX_JPEG]);
    p.overlay.querySelector('.pl-img').click();
    const count = () => zoom().querySelector('.iz-count').textContent;
    assert.equal(count(), '1 / 3枚');
    assert.equal($z('prev').disabled, true);
    key('ArrowLeft');
    assert.equal(count(), '1 / 3枚');
    $z('size').click();
    key('ArrowRight');
    assert.equal(count(), '2 / 3枚');
    assert.equal(zoom().querySelector('.iz-img').getAttribute('src'), PX_PNG);
    assert.ok(zoom().querySelector('.iz-stage').classList.contains('is-large'), '大きさは、画像を切り替えても変えない');
    $z('next').click();
    assert.equal(count(), '3 / 3枚');
    assert.equal($z('next').disabled, true);
    key(' ', {}, zoom().querySelector('.iz-stage'));
    key('Enter', {}, zoom().querySelector('.iz-stage'));
    assert.match(p.step(), /手順 1 \/ 2/);
    assert.equal(p.items()[0].done, false);
    key('Escape');
    assert.equal(p.overlay.querySelector('.pl-thumbs .active').dataset.plImg, '2', '最後に見た画像を表示する');
    key('ArrowRight');
    assert.match(p.step(), /手順 2 \/ 2/, '閉じた後は、キー操作が元に戻る');
    assert.equal(p.overlay.querySelector('[data-pl="zoom"]'), null, '画像のない手順には、ボタンを表示しない');
    key('Escape');
  });

  await t.test('［さらに大きく表示］と［全体を表示］で切り替える', () => {
    const p = open('todo', [PX_JPEG]);
    p.overlay.querySelector('.pl-img').click();
    const img = zoom().querySelector('.iz-img');
    const stage = zoom().querySelector('.iz-stage');
    Object.defineProperty(img, 'naturalWidth', { value: 2000 });
    Object.defineProperty(img, 'naturalHeight', { value: 1000 });
    Object.defineProperty(stage, 'clientWidth', { value: 1200, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 700 });
    assert.equal(img.alt, '項目の画像 1', 'ToDo 型は「項目」');
    assert.equal($z('size').textContent, 'さらに大きく表示');
    $z('size').click();
    assert.equal(img.style.width, '2400px', '全体表示の 2 倍');
    assert.equal($z('size').textContent, '全体を表示');
    Object.defineProperty(stage, 'clientWidth', { value: 400, configurable: true });
    app.window.dispatchEvent(new app.window.Event('resize'));
    assert.equal(img.style.width, '2000px', '元の大きさより小さくしない');
    $z('size').click();
    assert.equal(img.style.width, '');
    key('Escape');
    key('Escape');
  });

  await t.test('［さらに大きく表示］の時に画像を押すと、閉じずに全体の表示へ戻る。ドラッグして離した時は何もしない', () => {
    const p = open('template', [PX_JPEG]);
    p.overlay.querySelector('.pl-img').click();
    const stage = zoom().querySelector('.iz-stage');
    const img = zoom().querySelector('.iz-img');
    const hint = () => zoom().querySelector('.iz-hint').textContent;
    assert.match(hint(), /元の画面に戻ります/);
    $z('size').click();
    assert.match(hint(), /画像を押すと、全体を表示します/);
    const at = (type, x) => img.dispatchEvent(Object.assign(new app.window.MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: -5 }), { pointerType: 'mouse' }));
    stage.setPointerCapture = () => {};
    at('pointerdown', -90);
    at('pointermove', -40);
    at('pointerup', -40);
    img.click();
    assert.equal($z('size').textContent, '全体を表示', 'ドラッグして離した時は、何もしない');
    at('pointerdown', -90);
    at('pointerup', -90);
    img.click();
    assert.equal($z('size').textContent, 'さらに大きく表示');
    assert.ok(zoom(), '拡大の画面は閉じない');
    img.click();
    assert.equal(zoom(), null);
    key('Escape');
  });

  await t.test('拡大の画面のキー: フォーカスがボタンにあっても画像を動かす。Enter・Space は押し続けても 1 回だけ', () => {
    const p = open('template', [PX_JPEG, PX_PNG]);
    p.overlay.querySelector('.pl-img').click();
    const stage = zoom().querySelector('.iz-stage');
    for (const [k, v] of [['clientHeight', 100], ['scrollHeight', 1000]]) Object.defineProperty(stage, k, { value: v });
    $z('size').focus();
    const moved = (k, over) => { const [x, y] = [stage.scrollLeft, stage.scrollTop]; key(k, over, $z('size')); return [stage.scrollLeft - x, stage.scrollTop - y]; };
    assert.deepEqual(moved('ArrowDown'), [0, 40]);
    assert.deepEqual(moved('ArrowDown', { repeat: true }), [0, 40], '動かすキーは、押し続けで続けて動く');
    assert.deepEqual(moved('ArrowUp'), [0, -40]);
    assert.deepEqual(moved('PageDown'), [0, 90]);
    assert.deepEqual(moved('PageUp'), [0, -90]);
    assert.deepEqual(moved('ArrowRight', { shiftKey: true }), [40, 0]);
    assert.deepEqual(moved('ArrowLeft', { shiftKey: true }), [-40, 0]);
    assert.equal(zoom().querySelector('.iz-count').textContent, '1 / 2枚', 'Shift を押した ←・→ では、画像を切り替えない');
    for (const k of ['Enter', ' ']) {
      const press = (repeat) => { const e = new app.window.KeyboardEvent('keydown', { key: k, repeat, bubbles: true, cancelable: true }); $z('size').dispatchEvent(e); return e.defaultPrevented; };
      assert.deepEqual([press(false), press(true)], [false, true]);
    }
    key('Escape');
    key('Escape');
  });

  await t.test('後ろの編集画面へ、キーを渡さない（完了の画面・拡大の画面）', () => {
    const back = doc.createElement('button');
    let clicks = 0;
    let keys = 0;
    back.addEventListener('click', () => { clicks += 1; });
    back.addEventListener('keydown', () => { keys += 1; });
    doc.body.appendChild(back);
    back.focus();
    const p = open('template', [PX_JPEG]);
    assert.equal(doc.activeElement, p.overlay, '後ろのボタンに、フォーカスを残さない');
    const press = (k) => { const e = new app.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }); back.dispatchEvent(e); if (!e.defaultPrevented && (k === ' ' || k === 'Enter')) back.click(); };
    key('ArrowRight');
    key('ArrowRight');
    assert.match(p.overlay.textContent, /実行完了/);
    for (const k of [' ', 'Enter', 'Delete', 'ArrowDown']) press(k);
    assert.ok(p.overlay.isConnected && /実行完了/.test(p.overlay.textContent));
    p.overlay.querySelector('[data-pl="prev"]').click();
    key('ArrowLeft');
    p.overlay.querySelector('.pl-img').click();
    for (const k of [' ', 'Enter', 'ArrowDown']) press(k);
    assert.deepEqual([clicks, keys], [0, 0]);
    // 手前に確認の窓がある時は、その操作を優先する
    const modal = doc.createElement('div');
    modal.className = 'modal-overlay';
    doc.body.appendChild(modal);
    press('Enter');
    assert.deepEqual([clicks, keys], [1, 1]);
    modal.remove();
    key('Escape');
    key('Escape');
    assert.equal(doc.activeElement, doc.body, 'Esc で終えた時は、ボタンを入力先にしない（続けて押した Enter で、もう一度始めないため）');
    back.remove();
  });

  await t.test('作業中の画面は 1 つだけにする', () => {
    const a = open('template', [PX_JPEG]);
    const b = open('template', [PX_JPEG]);
    assert.deepEqual([a.overlay.isConnected, b.overlay.isConnected], [false, true]);
    key('Escape');
    assert.equal(doc.querySelector('.player-overlay'), null);
  });

  await t.test('作業中に手順書が外から変わっても、番号ではなく ID で、同じ手順と画像を扱う', () => {
    const c = M.createChecklist('template', '外からの変更');
    M.addSection(c, '2');
    for (const [i, x] of ['A', 'B', 'C'].entries()) { const it = M.createItem(x); it.images = i ? [] : [PX_JPEG, PX_PNG]; c.sections[0].items.push(it); }
    store.commit((s) => M.addChecklist(s, c));
    const overlay = T.openPlayer(c.id);
    const now = () => M.findChecklist(store.state, c.id);
    const item = (x) => now().sections.flatMap((s) => s.items).find((it) => it.text.startsWith(x));
    const text = () => overlay.querySelector('.pl-text').textContent;
    key('ArrowRight'); // B を表示
    // C を先頭へ、B を 2 つ目のフェーズへ移し、内容を変え、D を足す
    store.commit(() => { const [a, b, cc] = now().sections[0].items; b.text = 'B を直した'; now().sections[0].items = [cc, M.createItem('D'), a]; now().sections[1].items.push(b); });
    key(' ');
    assert.deepEqual(['A', 'B', 'C', 'D'].map((x) => item(x).done), [false, true, false, false], '表示していた手順だけを完了にする');
    assert.equal(text(), 'C', '次は、始めた時の並びの次の手順');
    key('ArrowLeft');
    assert.equal(text(), 'B を直した', '内容は、今の物を表示する');
    // 元に戻した後（手順書のデータが丸ごと替わる）でも、もう一度完了にできる
    store.undo();
    assert.equal(item('B').done, false);
    key(' ');
    assert.equal(item('B').done, true);
    // 画像の並べ替え: 拡大で見ていた画像を、閉じた後も表示する
    key('ArrowLeft');
    key('ArrowLeft');
    overlay.querySelector('.pl-img').click();
    key('ArrowRight');
    store.commit(() => item('A').images.reverse());
    assert.equal(zoom().querySelector('.iz-img').getAttribute('src'), PX_PNG);
    key('Escape');
    assert.equal(overlay.querySelector('.pl-img').getAttribute('src'), PX_PNG);
    // 手順を消した時は、消した手順を完了にしても、ほかの手順は変わらない
    store.commit(() => { now().sections[0].items = now().sections[0].items.filter((x) => x.text !== 'A'); });
    key(' ');
    assert.deepEqual(['C', 'D'].map((x) => item(x).done), [false, false]);
    key('Escape');
  });

  await t.test('Tab で移ったボタンでは、Enter・Space でそのボタンを押す。マウスで押した後は、完了にする', () => {
    const p = open('template', [PX_JPEG]);
    const op = () => doc.activeElement.dataset.pl;
    const press = (k) => { // ブラウザは、止められていない Enter・Space の後に click を送る
      const el = doc.activeElement;
      const e = new app.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      if (!e.defaultPrevented && el.matches('button')) el.click();
    };
    const tabTo = (name) => { for (let i = 0; i < 9 && op() !== name; i++) key('Tab'); };
    key('Tab');
    assert.equal(op(), 'list', '最初の Tab で、作業中の画面のボタンへ移る');
    key('Tab', { shiftKey: true });
    assert.equal(op(), 'skip', 'Tab は、作業中の画面の中を回る');
    press('Enter');
    assert.match(p.step(), /手順 2 \/ 2/);
    assert.equal(p.items()[0].done, false, '［スキップ］を押した Enter は、完了にしない');
    assert.equal(op(), 'skip', '表示が変わっても、同じボタンにフォーカスを残す');
    tabTo('prev');
    press(' ');
    assert.match(p.step(), /手順 1 \/ 2/);
    assert.equal(op(), 'complete', '［戻る］を押せなくなった時は［完了して次へ］へ移す');
    // マウスで押したボタンにフォーカスが残っていても、Space は完了にする
    doc.dispatchEvent(new app.window.Event('pointerdown', { bubbles: true }));
    p.overlay.querySelector('button[data-pl="skip"]').focus();
    press(' ');
    assert.equal(p.items()[0].done, true);
    p.overlay.querySelector('[data-pl="exit"]').click();
  });

  await t.test('［画像を拡大］へ移って Enter を押した時は、完了にしない', () => {
    const p = open('template', [PX_JPEG]);
    const b = p.overlay.querySelector('button[data-pl="zoom"]');
    key('Tab');
    b.focus();
    key('Enter', {}, b);
    assert.equal(p.items()[0].done, false);
    b.click(); // ブラウザは、Enter の後に click を送る
    key('Escape');
    assert.equal(doc.activeElement, b, '閉じた後は、元のボタンへ戻す');
    p.overlay.querySelector('[data-pl="exit"]').click();
  });

  await t.test('単体の HTML でも、拡大できる', async (t2) => {
    const c = M.createChecklist('template', '単体');
    const it = M.createItem('x');
    it.images = [PX_JPEG, PX_PNG];
    c.sections[0].items.push(it);
    const solo = bootApp({ html: T.buildStandaloneHtml(c) });
    t2.after(() => solo.close());
    await solo.api();
    solo.document.querySelector('[data-action="play"]').click();
    solo.document.querySelector('.player-overlay .pl-img').click();
    assert.equal(solo.document.querySelector('.iz-count').textContent, '1 / 2枚');
  });
});
