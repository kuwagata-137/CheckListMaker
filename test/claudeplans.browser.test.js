'use strict';
// 編集案の部品の、画像・まとめ方・窓の操作の試験（docs/design-ai-editing.md 7 章）。検査で見つかった動きを、本物の下書きと Chromium で確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');
const { open, plan, set, draw, FRAME } = require('./plans-browser');

const browserTest = browserPage(test, []);
const MOVE = plan('p2', 1, '移す', draw('b#0'), { op: 'copyImage', imageId: 'b#0', toStepId: 'c' }, { op: 'removeImage', imageId: 'b#0' });

browserTest('同じ手順を直す別の案と合わせても、移した先を利用者が直した時に、画像を失わない', async (s) => {
  const t = await open(s);
  for (const commands of [[MOVE], [plan('p1', 1, '文', set('b', '新B')), MOVE]]) {
    const r = await t.run(async (c) => {
      const got = await I.first(c, () => I.edit('c', { note: '利用者' }));
      return { got, images: [I.step('b').images.length, I.step('c').images.length], note: I.step('c').note, text: I.step('b').text };
    }, commands);
    assert.deepEqual([r.images, r.note], [[1, 0], '利用者'], '元の画像を消す変更も、コピーと一緒に外す');
    assert.match(r.got.dropped.join(), /コピー[\s\S]*削除/);
    await t.reset();
  }
  await t.page.close();
});

browserTest('同じ手順の別の欄を直す 2 つの案は、どの欄も、選んだとおりに反映する', async (s) => {
  const t = await open(s);
  const FIELDS = { text: '新しい内容', caution: '新しい注意', note: '新しいメモ', time: '5', body: '<p>新しい本文</p>', done: true };
  for (const key of Object.keys(FIELDS)) for (const order of [0, 1]) {
    const other = key === 'text' ? 'note' : 'text';
    const commands = [plan('p1', 1, '一', set('b', FIELDS[other], other)), plan('p2', 1, '二', set('b', FIELDS[key], key))];
    if (order) commands.reverse();
    const r = await t.run(async ([c, k, o]) => { const got = await I.first(c); const it = I.step('b'); return [got.dropped, String(it[k]), String(it[o])]; }, [commands, key, other]);
    assert.deepEqual(r, [[], String(FIELDS[key]), String(FIELDS[other])], key);
    await t.reset();
  }
  // 送った後に利用者が付けたチェックは残す
  const kept = await t.run(async (c) => { await I.first(c, () => I.edit('b', { done: true })); return [I.step('b').done, I.step('b').text, I.step('b').note]; }, [plan('p1', 1, '一', set('b', 'B2')), plan('p2', 1, '二', set('b', 'N2', 'note'))]);
  assert.deepEqual(kept, [true, 'B2', 'N2']);
  await t.reset();
  // フェーズの名前と手順書の題も一緒に反映する
  await t.first([plan('p1', 1, '一', { op: 'renameSection', sectionId: 's1', title: '新フェーズ' }), plan('p2', 1, '二', { op: 'updateChecklist', checklistId: 'c1', title: '新しい題', category: '経理' }), plan('p3', 1, '三', set('b', 'B3'))]);
  assert.deepEqual(await t.run(() => { const c = window.__test__.store.state.checklists[0]; return [c.sections[0].title, c.title, c.category, I.step('b').text]; }), ['新フェーズ', '新しい題', '経理', 'B3']);
  await t.page.close();
});

browserTest('場所の名前: 開いていない手順書と、すべての手順書が対象の時は、手順書の題を書く', async (s) => {
  const t = await open(s);
  const names = (commands, more) => t.run(async ([c, o]) => { const S = I.make(o); await S.add(c); const r = S.places().map((p) => [p.name, S.view(p.id).rows[0].label]); S.dispose(); return r; }, [commands, more]);
  const two = [plan('1', 1, '一', set('a', 'A1')), plan('2', 1, '一', set('x', 'X1'))];
  assert.deepEqual(await names(two), [['手順 1 の内容', '手順 1 の内容'], ['「二冊目」の手順 1 の内容', '「二冊目」の手順 1 の内容']]);
  assert.deepEqual(await names(two, { here: null }), [['「一冊目」の手順 1 の内容', '「一冊目」の手順 1 の内容'], ['「二冊目」の手順 1 の内容', '「二冊目」の手順 1 の内容']]);
  assert.deepEqual((await names([plan('1', 1, '両方', set('a', 'A1'), set('x', 'X1')), plan('2', 1, '追加', { op: 'addStep', sectionId: 't1', afterStepId: 'y', text: '新' }), plan('3', 1, '章', { op: 'renameSection', sectionId: 't1', title: '新章' })])).map((x) => x[0]),
    ['手順 1 の内容と「二冊目」の手順 1 の内容', '「二冊目」の手順 2 の次に入れる新しい手順', '「二冊目」のフェーズ「章」']);
  await t.page.close();
});

browserTest('題と内容が食い違わない: 同じ番号の 2 行と、同じ欄を別の場所として返した時は、別の案にする。同じ画像の案は除く', async (s) => {
  const t = await open(s);
  const plansOf = (commands) => t.run(async (c) => { const S = I.make(); const added = await S.add(c); const r = S.places().map((p) => S.view(p.id).plans.map((x) => [x.title, Object.values(x.cells).map((v) => v.text || v.note || '画像').join()])); S.dispose(); return [added.errors, r]; }, commands);
  assert.deepEqual((await plansOf([plan('p', 1, '短く', set('b', '短い')), plan('p', 1, '丁寧に', set('b', '丁寧な文'))]))[1], [[['短く', '短い'], ['丁寧に', '丁寧な文']]]);
  assert.deepEqual((await plansOf([1, 2, 3].map((n) => plan(`p${n}`, 1, `題${n}`, set('b', `文${n}`)))))[1], [[['題1', '文1'], ['題2', '文2'], ['題3', '文3']]]);
  const four = await plansOf([1, 2, 3, 4].map((n) => plan(`p${n}`, 1, `題${n}`, set('b', `文${n}`))));
  assert.deepEqual([four[1][0].length, /「題4」は使えません/.test(four[0].join())], [3, true]);
  const pics = await plansOf([plan('p', 1, '囲む', draw('b#0')), plan('p', 2, '同じ囲み', draw('b#0')), plan('p', 3, '別の所', draw('b#0', { add: [Object.assign({}, FRAME, { x: 50 })] }))]);
  assert.deepEqual([pics[1][0].map((x) => x[0]), pics[0].length], [['囲む', '別の所'], 1]);
  await t.page.close();
});

browserTest('切り取った画像の案は、画像の全体を表示する。redo で描き直した時は、同じ範囲を拡大する', async (s) => {
  const t = await open(s);
  const crop = { x: 0, y: 0, w: 50, h: 50 };
  const zoom = (...ops) => t.run(async (c) => { const S = I.make(); await S.add(c); const v = S.view(S.places()[0].id); const areas = [v.rows[0].now, ...v.plans.map((p) => Object.values(p.cells)[0])].map((x) => x.images[0].area && 'area'); S.dispose(); return [v.zoom, areas]; }, [plan('p', 1, '一', ...ops), plan('p', 2, '二', draw('b#0', { add: [Object.assign({}, FRAME, { x: 30 })] }))]);
  assert.deepEqual(await zoom(draw('b#0')), ['changed', ['area', 'area', 'area']]);
  assert.deepEqual(await zoom(draw('b#0', { crop })), ['', [null, null, null]]);
  assert.deepEqual(await zoom({ op: 'editImage', imageId: 'b#0', crop }, draw('b#0')), ['', [null, null, null]], '切り取った後に描いた時');
  // 画像の確認で、切り取らずに描き直した時
  assert.equal(await t.run(async ([c, redo]) => {
    const S = I.make();
    await S.add(c);
    const { draft } = S.places()[0].plans[0];
    S.redrawn(draft, (await draft.apply([redo], { checklistId: 'c1' })).drawn);
    const { zoom: z } = S.view(S.places()[0].id);
    S.dispose();
    return z;
  }, [[plan('p', 1, '一', draw('b#0', { crop }))], draw('b#0', { redo: true })]), 'changed');
  await t.page.close();
});

browserTest('途中の誤りと中止: 開いた下書きを残さない。受け付けなかった範囲の置き換えは、案の内容に並べない', async (s) => {
  const t = await open(s);
  const left = await t.run(async (c) => {
    let opened = 0;
    const openOne = () => { const d = window.__clmApp.aiBridge.openDraft({}); const end = d.dispose; let live = true; opened += 1; d.dispose = () => { if (live) opened -= 1; live = false; end(); }; return d; };
    const out = [];
    for (let at = 1; at <= 4; at++) {
      let n = 0;
      const S = I.make({ open: openOne, apply: async (d, o) => { if ((n += 1) === at) throw Object.assign(new Error('満杯'), { code: 'draft_full' }); return d.apply(o, { checklistId: 'c1' }); } });
      let code = '';
      try { await S.add(c); } catch (e) { code = e.code; }
      out.push([code, opened]); // dispose を呼ぶ前に、閉じている
      S.dispose();
    }
    // 作っている途中で捨てた時
    const S = I.make({ open: openOne });
    const adding = S.add(c).catch((e) => e.code);
    S.dispose();
    out.push([await adding, opened]);
    return out;
  }, [plan('1', 1, '一', draw('a#0')), plan('2', 1, '二', draw('a#0', { add: [Object.assign({}, FRAME, { x: 40 })] }))]);
  assert.deepEqual(left, [['draft_full', 0], ['draft_full', 0], ['draft_full', 0], ['draft_full', 0], ['cancelled', 0]]);
  const rows = await t.run(async (c) => {
    const ranges = [{ id: 'r1', kind: 'text', checklistId: 'c1', stepId: 'b', field: 'text', quote: '手順B' }];
    const S = I.make({ ranges, apply: async (d, ops) => { const r = await d.apply(ops.filter((o) => o.op !== 'replaceRange'), { checklistId: 'c1' }); r.rejected.push('元の内容が変わりました'); return r; } });
    await S.add(c);
    const v = S.view(S.places()[0].id);
    S.dispose();
    return JSON.stringify(v, (k, x) => (k === 'draft' ? undefined : x));
  }, [plan('p', 1, '短く', { op: 'replaceRange', range: 'r1', text: '反映されない文' }, set('c', 'C 新'))]);
  assert.doesNotMatch(rows, /反映されない文/);
  assert.match(rows, /元の内容が変わりました/);
  await t.page.close();
});

browserTest('別の案を作る: その場所の手順と欄の外を変える案は、断って理由を返す', async (s) => {
  const t = await open(s);
  const r = await t.run(async ([first, tries]) => {
    const S = I.make();
    await S.add(first);
    const { id } = S.places()[0];
    const out = [];
    for (const c of tries) { const x = await S.replace(id, c); out.push([x.ok, x.reason, S.places()[0].plans.map((p) => p.title).join()]); }
    S.dispose();
    return out;
  }, [[plan('1', 1, '一', set('a', 'A1'))], [[plan('p1', 1, '別の手順', set('d', 'D'))], [plan('p1', 1, '別の欄', set('a', 'N', 'note'))], [plan('p1', 1, '消す', { op: 'deleteStep', stepId: 'a' })], [plan('p1', 1, '良い', set('a', 'A2')), plan('p1', 2, '広い', set('a', 'A3'), set('c', 'C'))]]]);
  assert.deepEqual(r.map((x) => [x[0], x[2]]), [[false, '一'], [false, '一'], [false, '一'], [true, '良い']]);
  assert.match(r[0][1], /この場所ではない所（手順 4 の内容）/);
  await t.page.close();
});

const dialog = (t) => t.run(() => { const d = document.querySelector('.cmp-dialog'); return d && { lead: d.querySelector('p').textContent.replace(/。.*/, ''), picked: Number(d.querySelector('input:checked').value), msg: d.querySelector('.cmp-msg').textContent, inside: d.contains(document.activeElement) }; });
const TWO = [plan('1', 1, '一', set('a', 'A1')), plan('1', 2, '二', set('a', 'A2')), plan('2', 1, '一', set('c', 'C1')), plan('2', 2, '二', set('c', 'C2')), plan('3', 1, '一', set('d', 'D1'))];

browserTest('待つ間に付けた完了のチェックは、手順を新しい手順書へ移す案でも残す', async (s) => {
  const t = await open(s);
  for (const checked of [true, false]) {
    await t.reset();
    const r = await t.run(async ([commands, on]) => {
      const x = await window.I.first(commands, () => { if (on) window.I.edit('c', { done: true }); });
      const list = window.__test__.store.state.checklists.find((c) => c.sections.some((q) => q.items.some((it) => it.id === 'c')));
      return [x.ok, x.dropped, list.title, window.I.step('c').done];
    }, [[plan('p1', 1, '分ける', { op: 'createChecklist', title: '新しい手順書', type: 'template', ref: 'L', sections: [{ title: '章', ref: 'S', steps: [{ text: '甲' }] }] }, { op: 'moveStep', stepId: 'c', sectionId: 'S' })], checked]);
    assert.deepEqual(r, [true, [], '新しい手順書', checked]);
  }
  await t.page.close();
});

// 窓がボタンを受け付けない時間は、画面の時計を試験が進めて確かめる（遅い計算機でも、同じ結果にするため）
const clock = (t) => t.run(() => { window.time = 1e6; performance.now = () => window.time; });
const pass = (t, ms = 550) => t.run((n) => { window.time += n; }, ms);

browserTest('窓の外と窓の字を押しても、後ろの手順書を編集できず、キーで選べる', async (s) => {
  const t = await open(s);
  // 画面が混んでいて、時間で動く処理が遅れる時も、同じに動く（Tab を押した印が残り、後ろの欄を、利用者が使っている欄と数えたことがあった）
  await t.run(() => { const later = window.setTimeout; window.setTimeout = (fn, ms, ...x) => later.call(window, fn, Math.max(ms || 0, 3000), ...x); });
  await clock(t);
  await t.run((c) => I.start(c), TWO);
  const before = await t.run(() => I.json());
  for (const [x, y] of [[5, 400], [683, 400], [500, 60]]) for (const key of ['Shift+Tab', 'Tab']) {
    await t.page.mouse.click(x, y);
    for (let i = 0; i < 6; i++) { await t.page.keyboard.press(key); assert.equal((await dialog(t)).inside, true); }
    await t.page.keyboard.type('zz');
  }
  // フォーカスが窓の外へ出た時も戻す
  await t.run(() => document.activeElement.blur());
  await t.page.keyboard.type('zz');
  assert.equal((await dialog(t)).inside, true);
  await t.run(() => document.querySelector('#app .item.is-open textarea').focus());
  assert.equal((await dialog(t)).inside, true);
  assert.equal(await t.run(() => I.json()), before);
  // 字を押した後も、矢印・Esc・Enter が働く
  await t.page.click('.cmp-card.is-now');
  await t.page.keyboard.press('ArrowDown');
  assert.equal((await dialog(t)).picked, 2);
  await t.page.click('.cmp-card.is-now');
  await t.page.keyboard.press('Escape');
  assert.match((await dialog(t)).msg, /やめる時は［すべて反映しない］を押してください/);
  await pass(t);
  await t.page.keyboard.press('Enter');
  assert.match((await dialog(t)).lead, /2 \/ 3 か所目/);
  await t.reset();
  await t.page.close();
});

browserTest('ダブルクリックと、Enter の押し続けでは、見ていない場所を決めない。前の場所の選択は残る', async (s) => {
  const t = await open(s);
  await clock(t);
  await t.run((c) => I.start(c), TWO);
  const wait = () => pass(t);
  const at = async () => /（(\d)/.exec((await dialog(t)).lead)[1];
  await t.page.keyboard.press('Enter'); // 開いた直後
  assert.equal(await at(), '1');
  await wait();
  await t.page.dblclick('.cmp-dialog .btn.primary');
  assert.equal(await at(), '2');
  await wait();
  await t.page.keyboard.down('Enter');
  for (let i = 0; i < 20; i++) { await t.page.keyboard.down('Enter'); await pass(t, 40); } // 押し続けた時の、繰り返しの keydown
  await t.page.keyboard.up('Enter');
  assert.equal(await at(), '3');
  assert.equal(await t.run(() => I.result), null);
  const push = (label) => t.page.dblclick(`.cmp-dialog button:text-is("${label}")`);
  await wait();
  await push('前の場所に戻る');
  assert.equal(await at(), '2');
  await wait();
  // 決める前に戻っても、選んだ案を残す
  await t.page.click('.cmp-dialog input[value="2"]');
  await push('前の場所に戻る');
  assert.equal(await at(), '1');
  await wait();
  await push('反映しない');
  assert.deepEqual([await at(), (await dialog(t)).picked], ['2', 2]);
  await wait();
  await push('前の場所に戻る');
  assert.match((await dialog(t)).msg, /［反映しない］を選んでいます/);
  assert.equal(await t.run(() => I.result), null);
  await t.reset();
  await t.page.close();
});
