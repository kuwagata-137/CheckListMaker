'use strict';
// 指示欄と、本物の下書き（aiBridge.openDraft）・承認の件数（CLMApproval）をつないだ試験（docs/design-ai-editing.md 12 章・14.9）
// 偽物は Claude とデータベースだけ。画像の描画を含むため、Chromium で動かす
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { open, row, DONE, GOOD, note } = require('./panel-browser');

const { start } = require('./range-browser');
const browserTest = browserPage(test, []);
const isRed = ([r, g, b]) => r > 200 && g < 130 && b < 130;
const frame = (area, id = 'a') => ({ op: 'editImage', imageId: `${id}#0`, add: [Object.assign({ type: 'rect' }, area)] });

browserTest('指示欄と本物の下書き: 枠を付け、確かめて位置を直し、1 回で反映する。元に戻すと、画像も元に戻る', async (s) => {
  const t = await open(s);
  const before = await t.state();
  await t.send('この手順の画像のボタンに枠を付けて', row(frame({ x: 20, y: 20, w: 12, h: 12 }), DONE),
    row({ op: 'editImage', imageId: 'a#0', update: [Object.assign({ id: '__SHAPE__' }, GOOD)] }, { done: true }), row({ image: 'a#0', ok: true }, { done: true }));
  const text = await t.idle();
  assert.match(text, /付けた枠を画像で確かめ、位置を 1 回直しました。/);
  assert.match(text, /Claude が 1 件を変更しました。/);
  assert.match(text, /手順 1「申請する」の画像を編集（四角 1 つを追加）/);
  assert.doesNotMatch(text, /図形 1 つを変更/, '自分で付けた枠を動かした分は、追加に含める');
  assert.deepEqual(await t.run(() => window.sent.map((x) => x.images)), [1, 2, 2]);
  const after = await t.state();
  assert.equal(after.depth, before.depth + 1);
  assert.equal(after.drafts, false, '下書きの画像の参照を残さない');
  assert.ok(isRed(await t.color('a', GOOD.x, 55)), '直した位置に枠がある');
  assert.ok(!isRed(await t.color('a', 20, 26)), '初めの位置の枠は残らない');
  await t.undo();
  assert.equal((await t.state()).json, before.json);
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 反映の前の確認で、変更箇所の画像を表示する。中止・反映しないでは、手順書と保存した画像を変えない', async (s) => {
  const t = await open(s);
  const before = await t.state();
  const answers = [row({ op: 'deleteStep', stepId: 'c' }, { op: 'deleteStep', stepId: 'd' }, frame(GOOD), note('b', 'メモ'), DONE), row({ image: 'a#0', ok: true }, { done: true })];
  await t.send('旧システムの手順を消し、画像のボタンに枠を付けて', ...answers);
  await t.card('.cc-approval');
  const card = await t.run(() => document.querySelector('.cc-approval').textContent);
  assert.match(card, /手順を 2 件削除・メモを 1 件変更・画像を 1 件変更します。/);
  assert.match(card, /手順 3　旧システムを開く[^]*手順 4　旧システムで印刷する/);
  await t.press('2 件の変更を表示', '.cc-approval');
  await t.page.waitForFunction(() => { const p = [...document.querySelectorAll('.cc-more img')]; return p.length === 2 && p.every((x) => x.naturalWidth > 0); });
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before), '答えるまで変えない');
  await t.press('反映しない', '.cc-approval');
  await t.idle();
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  // 確認を待っている間の［止める］
  await t.send('旧システムの手順を消して', ...answers);
  await t.card('.cc-approval');
  await t.press('止める');
  assert.match(await t.idle(), /止めました。手順書は変更していません。/);
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  // 削除以外を反映する
  await t.send('旧システムの手順を消して', ...answers);
  await t.card('.cc-approval');
  await t.press('削除以外を反映する', '.cc-approval');
  assert.match(await t.idle(), /削除 2 件は反映していません。/);
  assert.deepEqual((await t.items()).map((x) => [x.id, x.note]), [['a', ''], ['b', 'メモ'], ['c', ''], ['d', '']]);
  assert.ok(isRed(await t.color('a', GOOD.x, 55)));
  assert.equal((await t.state()).depth, before.depth + 1);
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 途中で失敗した時の、続ける・できた所までを反映する・反映しない', async (s) => {
  const t = await open(s);
  const before = await t.state();
  const start = async () => {
    const was = await t.state();
    await t.send('この手順の画像のボタンに枠を付け、メモも書いて', row(frame(GOOD), note('a', 'メモ'), DONE), { code: 'rate_limited' });
    await t.card('.cc-limit');
    assert.match(await t.run(() => document.querySelector('.cc-limit').textContent), /使用量の上限[^]*ここまでに 1 件を編集しました。/);
    assert.equal(JSON.stringify(await t.state()), JSON.stringify(was));
  };
  await start();
  await t.press('反映しない', '.cc-limit');
  await t.idle();
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  await start();
  await t.press('できた所までを反映する', '.cc-limit');
  const half = await t.idle();
  assert.match(half, /できた所までを反映しました。/);
  assert.match(half, /手順 1「[^」]+」の画像は、付けた枠の位置が合っていることを確かめられませんでした。/);
  assert.equal((await t.state()).depth, before.depth + 1);
  await t.undo();
  await start();
  await t.run((a) => { window.answers.push(a); }, row({ image: 'a#0', ok: true }, { done: true }));
  await t.press('続ける', '.cc-limit');
  assert.doesNotMatch(await t.idle(), /できた所までを反映/);
  assert.equal((await t.items())[0].note, 'メモ');
  // 送っている間の［止める］
  const now = await t.state();
  await t.send('メモを直して', row(note('b', '途中')).concat('\n{"op":"upd'), { hang: true });
  await t.page.waitForFunction(() => window.answers.length === 0);
  await t.press('止める');
  await t.idle();
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(now));
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 待っている間に利用者が直した手順は残し、ほかの手順だけを反映する', async (s) => {
  const t = await open(s);
  await t.send('旧システムを開く手順を消して', row({ op: 'deleteStep', stepId: 'c' }, note('a', 'Claude'), note('b', 'Claude'), DONE));
  await t.card('.cc-approval');
  await t.run(() => { window.__test__.store.commit((st) => { st.checklists[0].sections[0].items[1].text = '利用者が直した'; st.checklists[0].sections[0].items.push({ id: 'e', text: '利用者が足した', done: false, note: '', time: '', body: '', caution: '', images: [] }); }); });
  await t.press('すべて反映する', '.cc-approval');
  assert.match(await t.idle(), /Claude に送った後に編集されたため、反映しませんでした。/);
  assert.deepEqual((await t.items()).map((x) => [x.id, x.text, x.note]), [['a', '申請する', 'Claude'], ['b', '利用者が直した', ''], ['d', '旧システムで印刷する', ''], ['e', '利用者が足した', '']]);
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 保存に失敗した時は、手順書を変えず、もう一度反映できる', async (s) => {
  const t = await open(s);
  const before = await t.state();
  await t.run(() => { const api = window.storageAPI; const real = api.imageSave; let n = 0; api.imageSave = async (...a) => { n += 1; if (n <= 1) return { ok: false, error: '容量がありません。' }; return real(...a); }; });
  await t.send('この手順の画像のボタンに枠を付けて', row(frame(GOOD), DONE), row({ image: 'a#0', ok: true }, { done: true }));
  await t.card('.cc-limit');
  assert.match(await t.run(() => document.querySelector('.cc-limit').textContent), /反映しませんでした/);
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  await t.press('できた所までを反映する', '.cc-limit');
  await t.idle();
  assert.ok(isRed(await t.color('a', GOOD.x, 55)));
  assert.equal((await t.state()).depth, before.depth + 1);
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 確認のカードと結果の件数が合う。同じ手順を何度直しても 1 件と数える', async (s) => {
  const t = await open(s);
  const shape = (x) => ({ op: 'editImage', imageId: 'a#0', update: [Object.assign({ id: '__SHAPE__' }, GOOD, x)] });
  await t.send('画像のボタンに枠を付け、手順 3 を消して', row(frame({ x: 20, y: 20, w: 12, h: 12 }), note('b', '仮'), { op: 'addStep', ref: '@x', sectionId: 's1', afterStepId: 'd', text: '仮の手順' }, { op: 'updateStep', stepId: '@x', text: '控えを残す' },
    { op: 'updateStep', stepId: 'b', note: 'メモ' }, { op: 'deleteStep', stepId: 'c' }, DONE), row(shape(), { done: true }), row({ image: 'a#0', ok: true }, { done: true }));
  await t.card('.cc-approval');
  assert.match(await t.run(() => document.querySelector('.cc-approval').textContent), /手順を 1 件削除・メモを 1 件変更・画像を 1 件変更・手順を 1 件追加します。[^]*3 件の変更を表示/);
  await t.press('すべて反映する', '.cc-approval');
  assert.match(await t.idle(), /Claude が 4 件を変更しました。/);
  assert.deepEqual(await t.run(() => [...document.querySelectorAll('.cp-changes .cp-label-line')].map((x) => x.textContent).sort()),
    ['手順 1「申請する」の画像を編集（四角 1 つを追加）', '手順 2「確認する」のメモを変更', '手順 3「旧システムを開く」を削除', '手順 4「控えを残す」を追加']);
  await t.page.close();
});

browserTest('処理の終わりの入力先: 送った後に何もしていない時だけ、［指示内容］へ戻す。空いた所を押した時と、別の欄へ移った時は動かさない', async (s) => {
  const at = () => { const x = document.activeElement; return x === document.body ? '（なし）' : x.id || x.dataset.action || x.className; };
  const blank = () => { // 手順書の中の、押しても何も起きない所
    for (let y = 80; y < 760; y += 7) for (let x = 20; x < 900; x += 13) { const e = document.elementFromPoint(x, y); if (e && e.closest('#app') && !e.closest('button, input, textarea, img, a, label, summary, [tabindex], [data-action], [contenteditable], .item')) return [x, y]; }
    return null;
  };
  for (const [name, act, want] of [
    ['何もしない', async () => {}, 'cp-instr'],
    ['空いた所を押す', async (t) => t.page.mouse.click(...await t.run(blank)), '（なし）'],
    ['手順書の欄へ移る', (t) => realClick(t.page, () => document.querySelector('#app .item.is-open [data-action="edit-note"]')), 'edit-note'],
    ['［指示内容］へ移る', (t) => realClick(t.page, () => document.getElementById('cp-instr')), 'cp-instr'],
  ]) {
    const t = await start(s);
    await t.order('直して', { hang: true });
    await t.page.waitForFunction(() => window.sent.length === 1);
    await act(t);
    const before = await t.run(at);
    if (name !== '何もしない') assert.equal(before, want, name);
    await t.run(() => { window.moved = []; document.addEventListener('focusin', (e) => window.moved.push(e.target.id || e.target.className), true); [...document.querySelectorAll('.cp-status button')].find((b) => b.textContent === '止める').click(); });
    await t.page.waitForFunction(() => document.querySelector('.cp-status').hidden);
    await t.page.waitForTimeout(300);
    assert.deepEqual([await t.run(at), await t.run(() => window.moved)], [want, name === '何もしない' ? ['cp-instr'] : []], name);
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

browserTest('結果の文: 確認の返事と終わり方のどの組み合わせでも、反映していない枠と、確かめていない位置に触れない', async (s) => {
  let t = await open(s);
  const keepFirst = () => t.run(() => { window.first = JSON.stringify(window.__test__.store.state.checklists); });
  await keepFirst();
  const good = row({ image: 'a#0', ok: true }, { done: true });
  const looks = { ok: [good], ng: [row({ image: 'a#0', ok: false }, { done: true })], unread: ['わかりません'], rejected: [{ code: 'image_rejected' }], unavailable: [{ code: 'images_unavailable' }], failed: [{ code: 'rate_limited' }] };
  const edited = () => t.run(() => { window.__test__.store.commit((st) => { st.checklists[0].sections[0].items[0].text = '利用者'; }); });
  // 終わり方: 手順 d の削除を加えて、必ず確認のカードを表示する。外れる枠は、手順 b を a へ統合し、一緒に外す
  const ends = {
    all: { press: 'すべて反映する' }, without: { press: '削除以外を反映する' }, outside: { press: '削除以外を反映する', merge: true }, discard: { press: '反映しない' },
    stop: { press: '止める' }, part: { press: 'すべて反映する', before: edited },
  };
  const seen = [];
  let blocked = false;
  for (const [look, answers] of Object.entries(looks)) {
    for (const [end, how] of Object.entries(ends)) {
      await t.run(() => { window.__test__.store.commit((st) => { st.checklists = JSON.parse(window.first); }); });
      if (blocked) { await t.page.close(); t = await open(s); await keepFirst(); } // 画像を渡せないことは、画面を閉じるまで覚えるため
      blocked = look === 'unavailable';
      const n = await t.run(() => document.querySelectorAll('.cp-entry').length);
      const ops = [frame(GOOD), { op: 'deleteStep', stepId: 'd' }, note('c', 'メモ')].concat(how.merge ? { op: 'mergeSteps', stepId: 'b', intoStepId: 'a' } : []);
      await t.send('画像のボタンに枠を付けて', row(...ops, { done: true, summary: 'Claude の要約' }), ...answers);
      if (look === 'failed') { await t.card('.cc-limit'); await t.press('できた所までを反映する', '.cc-limit'); }
      await t.card('.cc-approval');
      if (how.before) await how.before();
      await t.press(how.press, how.press === '止める' ? '.cp-panel' : '.cc-approval');
      await t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k + 1 && document.querySelector('.cp-status').hidden, n);
      const text = await t.idle();
      const framed = await t.run(() => { const it = window.__test__.store.state.checklists[0].sections[0].items[0]; return !!((it.imageEdits || [])[0]); });
      const memo = `${look}・${end}: ${text}`;
      assert.equal(framed, ['all', 'without'].includes(end), memo);
      assert.equal(/を画像で確かめ(ました|、)/.test(text), framed && look === 'ok', memo);
      assert.equal(/確かめられませんでした/.test(text), framed && look !== 'ok', memo);
      assert.doesNotMatch(text, /画像の編集は行いませんでした/, memo);
      assert.equal(/反映していません/.test(text), ['without', 'outside', 'part'].includes(end), memo);
      assert.equal(/Claude の要約/.test(text), !['discard', 'stop'].includes(end), memo);
      if (end !== 'all' && look !== 'failed') assert.equal(/編集案の要約/.test(text), !['discard', 'stop'].includes(end), memo);
      seen.push(memo);
    }
  }
  assert.equal(seen.length, 36);
  await t.page.close();
});

browserTest('変更の一覧: 行の数が、一番上の件数と同じになる。画像を移した先にほかの変更もある時は、同じ枠の別の行に書く。前後で変わらない操作は書かない', async (s) => {
  const t = await open(s);
  const before = await t.state();
  await t.send('画像を移して', row({ op: 'moveImage', imageId: 'a#0', toStepId: 'c' }, note('c', '起動に 1 分かかる'), note('d', 'メモ'), { op: 'moveStep', stepId: 'b', sectionId: 's1', afterStepId: 'a' }, DONE));
  assert.match(await t.idle(), /Claude が 3 件を変更しました。/);
  const rows = await t.run(() => [...document.querySelectorAll('.cp-changes > li')].map((li) => [...li.querySelectorAll('p')].map((p) => p.textContent)));
  assert.deepEqual(rows, [['手順 1「申請する」の画像を手順 3「旧システムを開く」へ移動', '手順 3「旧システムを開く」のメモを変更'], ['手順 4「旧システムで印刷する」のメモを変更']]);
  if (process.env.SHOT_DIR) await t.page.screenshot({ path: `${process.env.SHOT_DIR}/count-rows.png` });
  await t.press('すべて元に戻す');
  assert.equal((await t.state()).json, before.json);
  await t.page.close();
});

browserTest('変更の一覧: 50 件を超える時も、見えていない行へ送ると表示し、［該当手順へ移動］と［元に戻す］を使える', async (s) => {
  const t = await open(s);
  const n = 120;
  await t.run((k) => window.__test__.store.commit((st) => { const it = st.checklists[0].sections[0].items; for (let i = 0; i < k; i++) it.push({ id: `L${i}`, text: `手順 ${i}`, done: false, caution: '', note: '', time: '', body: '', images: [] }); }), n);
  await t.send('メモを付けて', row(...Array.from({ length: n }, (_, i) => note(`L${i}`, `メモ ${i}`)), DONE));
  await t.card('.cc-approval');
  if (process.env.SHOT_DIR) await t.page.screenshot({ path: `${process.env.SHOT_DIR}/long-card.png` });
  await t.press(`${n} 件の変更を表示`, '.cc-approval');
  assert.equal(await t.run(() => document.querySelectorAll('.cc-more.is-long > .cc-unit').length), n);
  await t.page.waitForTimeout(100);
  if (process.env.SHOT_DIR) await t.page.screenshot({ path: `${process.env.SHOT_DIR}/long-card-open.png` });
  await t.press('すべて反映する');
  assert.match(await t.idle(), /Claude が 120 件を変更しました。/);
  // 結果の先頭が見えている
  const top = await t.run(() => { const [a, b] = ['.cp-result', '.cp-log'].map((q) => document.querySelector(q).getBoundingClientRect().top); return a - b; });
  assert.ok(top >= 0 && top < 60, `結果の先頭の位置 ${top}`);
  if (process.env.SHOT_DIR) await t.page.screenshot({ path: `${process.env.SHOT_DIR}/long-list-top.png` });
  await t.run(() => document.querySelectorAll('.cp-changes > li')[99].scrollIntoView({ block: 'center' }));
  await t.page.waitForTimeout(200);
  if (process.env.SHOT_DIR) await t.page.screenshot({ path: `${process.env.SHOT_DIR}/long-list-middle.png` });
  const seen = await t.run(() => { const li = document.querySelectorAll('.cp-changes > li')[99]; const [r, log] = [li, document.querySelector('.cp-log')].map((x) => x.getBoundingClientRect()); const b = [...li.querySelectorAll('button')].pop().getBoundingClientRect(); return { inside: r.top >= log.top && r.bottom <= log.bottom, hit: document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2).textContent }; });
  assert.deepEqual(seen, { inside: true, hit: '元に戻す' });
  await t.run(() => [...document.querySelectorAll('.cp-changes > li')[99].querySelectorAll('button')].pop().click());
  assert.deepEqual(await t.run(() => { const it = window.__test__.store.state.checklists[0].sections[0].items; return [it[102].note, it[103].note, it[104].note]; }), ['メモ 98', '', 'メモ 100']);
  await t.page.close();
});

browserTest('低い画面: 一番上の案内が 2 つ出ても、［Claudeに送る］と［指示内容］が画面の中に見える', async (s) => {
  const seen = (t) => t.run(() => {
    const box = (q) => document.querySelector(q).getBoundingClientRect();
    const [send, form, instr] = [box('.cp-send .btn.primary'), box('.cp-form'), box('#cp-instr')];
    return [send.bottom <= innerHeight, Math.round(Math.min(instr.bottom, form.bottom) - Math.max(instr.top, form.top)) >= 20];
  });
  const bars = (t) => t.run(() => {
    for (const name of ['一', '二']) {
      const b = Object.assign(document.createElement('div'), { className: 'app-notice-bar warn' });
      b.innerHTML = `<span class="app-notice-text">案内${name}。保存できていなかった文字があります（「経費精算」の手順 1「申請する」のメモ）。\n文字: あ\n今の内容: い</span><button class="btn">この文字に替える</button><button class="btn">文字をコピーする</button><button class="btn">消す</button>`;
      if (document.activeElement) document.activeElement.blur();
      window.CLMNotice.show(b, { rank: 'urgent' });
    }
    scrollTo(0, 0);
  });
  for (const [w, h] of [[1366, 768], [1366, 650], [1024, 650]]) {
    for (const range of [false, true]) {
      const t = await start(s);
      if (range) await t.pick('.rb-body', '金額は', '入れる。');
      await t.page.setViewportSize({ width: w, height: h });
      await bars(t);
      await t.page.waitForTimeout(400);
      assert.equal(await t.run(() => document.querySelectorAll('body > .app-notice-bar').length), 2);
      assert.deepEqual(await seen(t), [true, true], `履歴なし ${w}×${h} ${range ? '選んだ範囲' : ''}`);
      await t.order('直して', row(range ? { op: 'replaceRange', range: 'r1', text: '払った合計を入れる。' } : { op: 'updateStep', stepId: 'a', note: '直した' }, DONE));
      await t.page.waitForFunction(() => document.querySelector('.cp-entry') && document.querySelector('.cp-status').hidden);
      assert.deepEqual(await seen(t), [true, true], `履歴あり ${w}×${h} ${range ? '選んだ範囲' : ''}`);
      await t.page.close();
    }
  }
});
