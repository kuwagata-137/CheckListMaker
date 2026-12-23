'use strict';
// 手本と登録した指示を、指示欄につないだ画面を Chromium で動かす試験（基準 9-1〜9-5、docs/design-ai-editing.md 10.3 の組み合わせの表・15 章の場面 5・6）
//   部品だけの試験は claudeexamples.*・claudeshortcuts.*。CLM_SHOT=フォルダ を付けて実行すると、画面を保存する
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { browserPage, realClick } = require('./browser-harness');
const { row, DONE, note } = require('./panel-browser');
const { start } = require('./range-browser');

const browserTest = browserPage(test, []);
const COPY = '通報者の氏名と電話番号を聞き、漏れている場所と時刻を受付票に必ず書き写します';
const SECTION = /# 手本の手順書/;

// 手本にする手順書（c3）を加え、手本に登録する
async function begin(s, { example = true, shortcuts = [] } = {}) {
  const t = await start(s);
  await t.run(async ([copy, rows]) => {
    const A = window.__test__;
    A.store.commit((x) => {
      const it = (id, text, more) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', images: [], body: '' }, more);
      x.checklists.push({ id: 'c3', title: 'ガス漏れ通報の受付手順', type: 'template', createdAt: 1, updatedAt: 9, sections: [{ id: 'g1', title: '受付', items: [
        it('g', '電話を受けます', { body: `<p>${copy}。</p>`, images: ['data:image/png;base64,iVBORw0KGgo='], imagesFull: [null], imageEdits: [{ v: 1, objects: [{ id: 'q', type: 'rect', x: 1, y: 1, w: 9, h: 9, color: '#0055aa', size: 6, u: 1 }] }] }), it('h', '受付票を渡します')] }] });
    });
    if (rows.length) await window.storageAPI.knowledgeSave('claude_shortcuts', { entries: rows });
  }, [COPY, shortcuts]);
  if (example) await t.run(() => window.storageAPI.knowledgeSave('claude_examples', { entries: [{ checklistId: 'c3', title: 'ガス漏れ通報の受付手順', addedAt: '2026-12-23' }] }));
  await reload(t);
  Object.assign(t, {
    choose: (value) => t.page.selectOption('#cp-example', value),
    option: () => t.run(() => { const x = document.getElementById('cp-example'); return x.options[x.selectedIndex].textContent; }),
    bar: () => t.run(() => [...document.querySelectorAll('.cs-buttons .btn')].filter((b) => !b.hidden).map((b) => b.textContent)),
    status: () => t.run(() => document.querySelector('.cp-status-text').textContent),
    focus: () => t.run(() => { const a = document.activeElement; return a.id || a.dataset.action || a.className || a.tagName; }),
    all: () => t.run(() => JSON.stringify(window.__test__.store.state.checklists)),
  });
  return t;
}
// 画面を開き直した時と同じように、保存した記録を読み直す（指示欄は 1 回だけ作るため、ページごと開き直す）
async function reload(t) {
  await t.run(async () => { await window.__test__.store.flushPending(); sessionStorage.setItem('db', JSON.stringify([...window.testDb.docs])); });
  await t.page.addInitScript(() => { for (const [k, v] of JSON.parse(sessionStorage.getItem('db') || '[]')) window.testDb.docs.set(k, v); });
  await t.page.reload();
  await t.page.waitForFunction(() => window.__test__.store && window.__clmApp && document.getElementById('cp-panel') && window.__test__.store.state.checklists.some((c) => c.id === 'c3'));
  await t.run(() => { if (window.CLMCompare) window.CLMCompare.LIMITS.hold = 0; window.__clmApp.showStep('c1', 'a'); window.__clmClaudePanel.setOpen(true); document.getElementById('cp-dedupe').checked = false; });
  await t.page.waitForSelector('#app .item.is-open');
  await t.page.waitForTimeout(200);
}
const saved = (id, name, steps, target = 'checklist') => ({ id, name, target, steps, updatedAt: '2026-12-23' });

browserTest('手本: 登録・選択・依頼文・写しの書き直し・枠の色。手本の手順書は変わらず、開き直しても登録が残る（9-1・9-2・9-5）', async (s) => {
  const t = await begin(s, { example: false });
  assert.equal(await t.option(), '使わない');
  await t.choose('\u0000open');
  await t.page.waitForSelector('.cx-dialog');
  await t.page.fill('#cx-query', 'ガス');
  await realClick(t.page, () => [...document.querySelectorAll('.cx-dialog button')].find((b) => b.textContent === '手本に登録'));
  await t.page.waitForFunction(() => document.querySelectorAll('.cx-list li').length === 1);
  await realClick(t.page, () => document.querySelector('.cx-dialog .btn.primary'));
  await reload(t);
  assert.deepEqual(await t.run(() => [...document.getElementById('cp-example').options].map((o) => o.textContent)), ['使わない', 'ガス漏れ通報の受付手順', '手本の手順書を登録・外す…']);
  await t.choose('c3');
  const example = await t.run(() => JSON.stringify(window.__test__.store.state.checklists.find((c) => c.id === 'c3')));
  await t.order('手本にそろえてください。画像の青い所を枠で囲んでください。',
    row({ op: 'updateStep', stepId: 'a', text: '申請します' }, { op: 'updateStep', stepId: 'c', note: COPY }, { op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x: 49, y: 49, w: 12, h: 12 }] }, DONE),
    row({ op: 'updateStep', stepId: 'c', note: '起動に 1 分かかります' }, DONE), row({ image: 'a#0', ok: true }));
  const text = await t.idle();
  const sent = await t.sent();
  assert.equal(sent.length, 3);
  assert.match(sent[0].prompt, SECTION);
  assert.ok(!sent[0].prompt.includes(COPY.slice(0, 30)) || /文体の見本/.test(sent[0].prompt));
  assert.match(sent[1].prompt, /手本の文と同じ所があるため、まだ適用していません/);
  assert.match(sent[1].prompt, /----- 手本と同じ文がある操作 ここから（区切り記号 /);
  assert.match(text, /手本: ガス漏れ通報の受付手順/);
  assert.deepEqual([(await t.step('a')).text, (await t.step('c')).note], ['申請します', '起動に 1 分かかります']);
  const edit = (await t.step('a')).imageEdits[0].objects[0];
  assert.equal(edit.color.toLowerCase(), '#0055aa', '色を書かなかった枠は、手本の色');
  assert.equal(await t.run(() => JSON.stringify(window.__test__.store.state.checklists.find((c) => c.id === 'c3'))), example);
  assert.doesNotMatch(text, /受け付けなかった操作/);
  await t.page.close();
});

browserTest('手本: 直させても残った写しは断り、書き直さずに終えた時も、理由を結果に残す', async (s) => {
  const t = await begin(s);
  await t.choose('c3');
  await t.order('そろえて', row(note('c', COPY), DONE), row(note('c', COPY), note('d', '両面で印刷します'), DONE));
  assert.match(await t.idle(), /受け付けなかった操作:手順 3「旧システムを開く」: 手本の文と同じ所が残っていたため、反映しませんでした（「通報者/);
  assert.deepEqual([(await t.step('c')).note, (await t.step('d')).note], ['起動に 1 分かかる', '両面で印刷します']);
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); });
  await t.order('そろえて', row(note('c', COPY), note('d', '両面'), DONE), row(DONE));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  assert.match(await t.last(), /手順 3「旧システムを開く」: 手本の文と同じ所が残っていたため/);
  await t.page.close();
});

browserTest('手本と修正指示・代わりの方法・4 つのボタン・新しい手順書・編集中の手順書（10.3 の表）', async (s) => {
  const t = await begin(s);
  await t.choose('c3');
  await t.order('そろえて', row(note('c', '起動します'), { op: 'cannot', request: '動画', reason: '入れられません', alternative: '画像を入れる' }, DONE));
  await t.idle();
  const visible = (q) => t.run((x) => !!document.querySelector(x).getClientRects().length, q);
  assert.deepEqual([await visible('#cp-example'), await visible('.cs-buttons'), await visible('#cp-instr')], [false, true, true], '修正指示の間は、手本を隠す');
  await t.order('短くして', row(note('c', '起動'), DONE));
  await t.idle();
  assert.match((await t.sent())[0].prompt, SECTION, '修正指示は、前の指示と同じ手本を使う');
  assert.match(await t.last(), /手本: ガス漏れ通報の受付手順/);
  await t.run(([v]) => { window.sent.length = 0; window.answers.push(v); }, [row(note('d', '画像'), DONE)]);
  await realClick(t.page, () => [...document.querySelectorAll('.cp-log button')].find((b) => b.textContent === '代わりの方法で依頼'));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 3 && document.querySelector('.cp-status').hidden);
  assert.match((await t.sent())[0].prompt, SECTION);
  // 4 つのボタンは、指示欄の内容を使わない
  await t.run(([v]) => { window.sent.length = 0; window.answers.push(v); document.querySelector('.item.is-open [data-claude-tool]').click(); }, [row(DONE)]);
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 4 && document.querySelector('.cp-status').hidden);
  assert.doesNotMatch((await t.sent())[0].prompt, SECTION);
  assert.doesNotMatch(await t.last(), /手本:/);
  // 手本を開いている間は使わない。「新しい手順書を作る」の時は、開いている手順書も手本にできる
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); window.__clmApp.showStep('c3', 'g'); });
  assert.match(await t.run(() => document.getElementById('cp-example-note').textContent), /編集中の手順書のため、手本として使いません/);
  await t.page.selectOption('#cp-target', 'new');
  assert.equal(await t.run(() => document.getElementById('cp-example-note').hidden), true);
  await t.order('点検の手順書を作って', row({ op: 'createChecklist', title: '点検', sections: [{ title: '準備', steps: [{ text: '道具をそろえます' }] }] }, DONE));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 5 && document.querySelector('.cp-status').hidden);
  assert.match((await t.sent())[0].prompt, SECTION);
  // 手本を消した後の修正指示は、使わなかったことを書く
  await t.run(() => window.__test__.store.commit((x) => { x.checklists = x.checklists.filter((c) => c.id !== 'c3'); }));
  await t.order('題を短く', row(DONE));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 6 && document.querySelector('.cp-status').hidden);
  assert.doesNotMatch((await t.sent())[0].prompt, SECTION);
  assert.match(await t.last(), /手本: ガス漏れ通報の受付手順（削除されたため、使っていません）/);
  await t.page.close();
});

browserTest('手本と範囲・案の比較・質問: 範囲の中だけを変え、写した案は作り直させ、回答にある文は受け付ける', async (s) => {
  const t = await begin(s);
  await t.choose('c3');
  await t.pickField('edit-caution', '税込みで入力する');
  const fixed = { op: 'replaceRange', range: 'r1', text: '税込みで入力します' };
  await t.order('手本の調子に', row(fixed, note('c', 'x'), DONE), row(fixed, DONE));
  await t.idle();
  assert.match((await t.sent())[1].prompt, /範囲の外の変更が含まれていたため/);
  assert.match((await t.sent())[0].prompt, /# 選んだ範囲[^]*# 手本の手順書/);
  assert.deepEqual([(await t.step('a')).caution, (await t.step('c')).note], ['税込みで入力します', '起動に 1 分かかる']);
  // 案の比較
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); const c = document.getElementById('cp-compare'); if (!c.checked) c.click(); });
  const plan = (no, title, text, more = []) => ({ op: 'plan', place: 'p1', plan: no, title, operations: [note('d', text), ...more] });
  const frame = (id) => [{ op: 'editImage', imageId: 'a#0', add: [{ type: id, x: 49, y: 49, w: 12, h: 12 }] }];
  await t.order('メモを直して', row(plan(1, '写し', COPY), DONE), row(plan(1, '丁寧', '両面で印刷します', frame('rect')), plan(2, '短く', '両面印刷', frame('ellipse')), DONE), row({ image: 'place1-1:a#0', ok: true }, { image: 'place1-2:a#0', ok: true }));
  await t.page.waitForSelector('.cmp-dialog');
  const sent = await t.sent();
  assert.match(sent[0].prompt, /# 編集案で答える/);
  assert.match(sent[0].prompt, SECTION);
  assert.match(sent[1].prompt, /案「写し」は使えません: 手順 4「旧システムで印刷する」: 手本の文と同じ所が残っていた/);
  assert.ok((await t.run(() => document.querySelector('.cmp-dialog').textContent)).includes('両面で印刷します'));
  // ［別の案を作る］でも、同じ手本を使い、写した案は受け付けない
  await t.run(([v, w]) => { window.sent.length = 0; window.answers.push(v, w); }, [row(plan(1, '写し', COPY), DONE), row(plan(1, '写し', COPY), DONE)]);
  await t.press('別の案を作る', '.cmp-dialog');
  await t.page.waitForFunction(() => window.sent.length > 0 && [...document.querySelectorAll('.cmp-dialog .btn')].some((b) => b.textContent === '別の案を作る' && !b.disabled));
  assert.match((await t.sent())[0].prompt, SECTION);
  assert.ok(!(await t.run(() => document.querySelector('.cmp-dialog').textContent)).includes(COPY));
  await t.run(() => { window.answers.length = 0; });
  await realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary'));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  assert.equal((await t.step('d')).note, '両面で印刷します');
  assert.equal((await t.step('a')).imageEdits[0].objects[0].color.toLowerCase(), '#0055aa', '案の枠も、手本の色');
  // 質問の回答にある文は、写しとして扱わない
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); });
  await t.order('古い手順を直して', row({ op: 'ask', question: '何と書きますか？', options: [{ label: '空にする' }, { label: '短く' }] }, DONE), row(note('d', COPY), DONE));
  await t.card('.cc-card');
  await t.page.fill('.cc-card input[type=text]', COPY);
  await t.press('回答して編集を始める');
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 3 && document.querySelector('.cp-status').hidden);
  assert.equal((await t.step('d')).note, COPY);
  await t.page.close();
});

browserTest('手本と範囲: 写した操作を外すと範囲の文が消えるだけになる返事は、何も入れずに、全部を書き直させる。書き直しでも同じ時は、何も反映しない', async (s) => {
  const t = await begin(s);
  await t.choose('c3');
  await t.pickField('edit-caution', '税込みで');
  await t.pickField('edit-caution', '入力する');
  const gone = { op: 'replaceRange', range: 'r1', text: '' };
  const copy = { op: 'replaceRange', range: 'r2', text: COPY };
  await t.order('1 つ目を 2 つ目へ移して', row(gone, copy, DONE), row(gone, { op: 'replaceRange', range: 'r2', text: '税込みで打つ' }, DONE));
  let text = await t.idle();
  let sent = await t.sent();
  assert.equal(sent.length, 2);
  assert.match(sent[1].prompt, /範囲の文が消えるだけになるため、この返事の操作は、まだ何も適用していません/);
  assert.match(sent[1].prompt, /手本の文と同じ所が残っていた/);
  assert.doesNotMatch(sent[1].prompt, /ほかの操作は書き直さないでください/, '全部を書き直させる文と、食い違う文を送らない');
  assert.equal((await t.step('a')).caution, '税込みで打つ');
  assert.doesNotMatch(text, /受け付けなかった操作/);
  // 書き直しでも写した時
  await t.press('元に戻す');
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); window.CLMPanelRange.view.clear(); });
  await t.pickField('edit-caution', '税込みで');
  await t.pickField('edit-caution', '入力する');
  const ids = await t.run(() => window.CLMPanelRange.view.list().map((x) => x.id));
  const again = [Object.assign({}, gone, { range: ids[0] }), Object.assign({}, copy, { range: ids[1] })];
  const before = await t.all();
  await t.order('1 つ目を 2 つ目へ移して', row(...again, DONE), row(...again, DONE));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  text = await t.last();
  sent = await t.sent();
  assert.equal(sent.length, 2);
  assert.equal(await t.all(), before);
  assert.match(text, /選んだ範囲の文が消えるだけになるため、何も反映しませんでした/);
  assert.match(text, /手本の文と同じ所が残っていたため/);
  await t.page.close();
});

browserTest('手本と範囲の外の変更: ［対象を「この手順書」に変えて依頼］も、同じ手本を使い、［この指示を登録］を表示する', async (s) => {
  const t = await begin(s);
  await t.choose('c3');
  await t.pickField('edit-caution', '税込みで');
  const out = row(note('c', '起動します'), DONE);
  await t.order('メモも直して', out, out);
  await t.idle();
  await t.run(([v]) => { window.sent.length = 0; window.answers.push(v); }, [out]);
  await realClick(t.page, () => [...document.querySelectorAll('.cp-log button')].find((b) => b.textContent === '対象を「この手順書」に変えて依頼'));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  assert.match((await t.sent())[0].prompt, SECTION);
  assert.equal((await t.step('c')).note, '起動します');
  assert.match(await t.last(), /手本: ガス漏れ通報の受付手順/);
  await t.press('この指示を登録');
  await t.page.waitForSelector('#cs-step-0');
  assert.equal(await t.run(() => document.getElementById('cs-step-0').value), 'メモも直して');
  await t.page.close();
});

browserTest('登録した指示: 登録 → ボタン → 順番の実行 → ［すべて元に戻す］1 回。打ちかけの指示と添付資料は変わらない（9-3・9-4・9-5）', async (s) => {
  const t = await begin(s);
  await t.order('文末をそろえて', row(note('c', '起動します'), DONE));
  await t.idle();
  assert.deepEqual(await t.bar(), ['登録・編集…']);
  await realClick(t.page, () => [...document.querySelectorAll('.cp-result-actions button')].find((b) => b.textContent === 'この指示を登録'));
  await t.page.waitForSelector('#cs-step-0');
  assert.equal(await t.run(() => document.getElementById('cs-step-0').value), '文末をそろえて');
  await t.page.fill('#cs-name', '受付手順の仕上げ');
  await t.press('＋ 続けて行う指示を追加', '.cs-dialog');
  await t.page.keyboard.type('枠を付けて');
  await t.press('登録する', '.cs-dialog');
  await t.page.waitForFunction(() => !document.querySelector('.cs-dialog'));
  assert.match(await t.run(() => document.getElementById('toast-host').textContent), /指示を登録しました。/);
  await reload(t);
  assert.deepEqual(await t.bar(), ['受付手順の仕上げ', '登録・編集…']);
  await t.choose('c3');
  await t.page.fill('#cp-instr', '書きかけの指示');
  const before = await t.all();
  const undo = await t.run(() => window.__test__.store.undoStack.length);
  await t.run((list) => { window.sent.length = 0; window.answers.push(...list); }, [row(note('c', '起動しました'), { done: true, summary: '文末をそろえました。' }), { hang: true }].slice(0, 1));
  await t.run(() => { const real = window.answers; window.gate = null; window.answers = { shift() { if (window.sent.length === 2) return { hang: true, code: '' }; return real.shift(); }, push: (...x) => real.push(...x) }; });
  await realClick(t.page, () => document.querySelector('.cs-run'));
  await t.page.waitForFunction(() => window.sent.length === 2);
  assert.match(await t.status(), /^2 \/ 2 番目を処理中（ここまでに 1 件を編集）…/);
  assert.equal(await t.all(), before, '反映するまで、手順書は変わらない');
  await t.press('止める');
  assert.match(await t.idle(), /2 番目の指示の途中で止めました/);
  assert.equal(await t.all(), before);
  assert.equal(await t.run(() => document.getElementById('cp-instr').value), '書きかけの指示');
  // もう一度押して、最後まで行う
  await t.run((list) => { window.sent.length = 0; window.answers = list; }, [row(note('c', '起動しました'), { done: true, summary: '文末をそろえました。' }), row(note('d', '印刷しました'), { done: true, summary: '枠を付けました。' })]);
  await realClick(t.page, () => document.querySelector('.cs-run'));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  const text = await t.last();
  assert.match(text, /1\. 文末をそろえました。\n2\. 枠を付けました。/);
  assert.match(text, /手本: ガス漏れ通報の受付手順/);
  assert.doesNotMatch(text, /この指示を登録/, '登録した指示の結果には、［この指示を登録］を出さない');
  const sent = await t.sent();
  assert.equal(sent.length, 2);
  for (const x of sent) assert.match(x.prompt, SECTION);
  assert.match(sent[1].prompt, /起動しました/, '1 番目の結果を、2 番目に渡す');
  assert.equal(await t.run(() => document.getElementById('cp-instr').value), '書きかけの指示');
  assert.equal(await t.run(() => window.__test__.store.undoStack.length), undo + 1);
  assert.match(await t.focus(), /cp-log/, '入力の欄にもボタンにも、入力先を移さない');
  await t.press('すべて元に戻す');
  assert.deepEqual([(await t.step('c')).note, (await t.step('d')).note], ['起動します', '両面で印刷する']);
  await t.page.close();
});

browserTest('登録した指示: 2 番目で失敗した時は、どこまで済んだかを示し、選ぶまで変えない。修正指示の後は、合わせて登録できる', async (s) => {
  const t = await begin(s, { example: false, shortcuts: [saved('k', '仕上げ', ['一', '二'])] });
  const before = await t.all();
  await t.run((list) => { window.answers.push(...list); }, [row(note('c', '甲'), DONE), { code: 'rate_limited' }]);
  await realClick(t.page, () => document.querySelector('.cs-run'));
  await t.card('.cc-limit');
  assert.match(await t.run(() => document.querySelector('.cc-limit').textContent), /2 番目の指示で失敗しました。1 番目までは編集できています。/);
  assert.equal(await t.all(), before);
  await t.press('できた所までを反映する');
  assert.match(await t.idle(), /2\. 二（行っていません）/);
  assert.equal((await t.step('c')).note, '甲');
  assert.equal(await t.run(() => document.getElementById('cp-revise-mode').checked), true);
  await t.order('短く', row(note('c', '乙'), DONE));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  await t.press('この指示を登録');
  await t.page.waitForSelector('#cs-step-2');
  assert.deepEqual(await t.run(() => [0, 1, 2].map((i) => document.getElementById(`cs-step-${i}`).value)), ['一', '二', '短く']);
  await t.page.close();
});

browserTest('登録した指示: 「表示中の手順」の指示は、ほかの手順を変えない。手順書を開いていない時は押せない。範囲と案の比較は使わない', async (s) => {
  const t = await begin(s, { example: false, shortcuts: [saved('k', '1 件だけ', ['直す'], 'step'), saved('m', '全体', ['直す'])] });
  await t.pickField('edit-caution', '税込み');
  await t.run(() => { document.getElementById('cp-compare').click(); });
  await t.run((list) => { window.answers.push(...list); }, [row(note('a', '甲'), note('c', '乙'), DONE)]);
  await realClick(t.page, () => document.querySelector('.cs-run'));
  const text = await t.idle();
  const { prompt } = (await t.sent())[0];
  assert.doesNotMatch(prompt, /# 選んだ範囲|# 編集案で答える/);
  assert.match(text, /対象: 「経費精算」の手順 1/);
  assert.deepEqual([(await t.step('a')).note, (await t.step('c')).note, (await t.chips()).length], ['甲', '起動に 1 分かかる', 1]);
  await t.run(() => window.__clmApp.goHome && window.__clmApp.goHome());
  if (await t.run(() => !window.__clmApp.currentChecklist())) assert.deepEqual(await t.run(() => [...document.querySelectorAll('.cs-run')].map((b) => b.disabled)), [true, true]);
  await t.page.close();
});

browserTest('キーボードの入力: 登録した指示の処理中に手順書を直していても、入力先と打った文字が変わらない。記録が変わっても、指示内容の欄を作り直さない', async (s) => {
  const t = await begin(s, { shortcuts: [saved('k', '仕上げ', ['一', '二'])] });
  await t.show('d');
  await t.run((list) => {
    const real = list.slice();
    window.answers = { shift() { return real.shift(); }, push() {} };
    const sample = window.claude;
    window.release = [];
    void sample;
  }, [row(note('a', '甲'), DONE), row(note('b', '乙'), DONE)]);
  await realClick(t.page, () => document.querySelector('.cs-run'));
  await realClick(t.page, () => document.querySelector('#app .item.is-open [data-action="edit-note"]'));
  await t.page.keyboard.press('End');
  for (const c of 'ABCDEFGHIJ') { await t.page.keyboard.type(c); await t.page.waitForTimeout(120); }
  assert.equal(await t.focus(), 'edit-note');
  await t.idle();
  await t.page.keyboard.type('Z');
  assert.equal(await t.focus(), 'edit-note', '結果を表示しても、打っている欄に残る');
  assert.equal(await t.run(() => document.activeElement.value), '両面で印刷するABCDEFGHIJZ');
  assert.deepEqual([(await t.step('a')).note, (await t.step('b')).note], ['甲', '乙']);
  // 指示内容を打っている間に、手本と登録した指示の記録・手順書が変わる
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); });
  await realClick(t.page, () => document.getElementById('cp-instr'));
  await t.page.keyboard.type('abc');
  await t.run(() => { window.keep = document.getElementById('cp-instr'); window.__test__.store.commit((x) => { x.checklists.find((c) => c.id === 'c3').title = '新しい題'; x.checklists[0].sections[0].items[1].note = 'y'; }); document.dispatchEvent(new Event('clm:view')); window.dispatchEvent(new Event('resize')); });
  await t.page.keyboard.type('def');
  assert.deepEqual(await t.run(() => [window.keep === document.activeElement, window.keep.value]), [true, 'abcdef']);
  // 手本の窓: 保存を待つ間に検索の欄で打ち始めたら、入力先を移さない
  await t.choose('\u0000open');
  await t.page.waitForSelector('.cx-list li');
  await t.run(() => { const save = window.storageAPI.knowledgeSave; window.storageAPI.knowledgeSave = async (...a) => { await new Promise((r) => setTimeout(r, 400)); return save(...a); }; });
  await realClick(t.page, () => [...document.querySelectorAll('.cx-list button')][0]);
  await realClick(t.page, () => document.getElementById('cx-query'));
  await t.page.keyboard.type('経');
  await t.page.waitForFunction(() => /外しました/.test(document.querySelector('.cx-dialog').textContent));
  await t.page.keyboard.type('費');
  assert.deepEqual(await t.run(() => [document.activeElement.id, document.activeElement.value]), ['cx-query', '経費']);
  await t.page.close();
});

browserTest('高さ: 1366×768 で、手本・登録した指示・範囲 5 件・履歴がそろっても、［Claudeに送る］と［添付資料追加］が見える。一覧は 2 件分で、見出しに件数を書く', async (s) => {
  const t = await begin(s, { shortcuts: ['仕上げ', '月次の点検', '文末と枠の色をそろえる', '短くする'].map((n, i) => saved(`k${i}`, n, ['直す'])) });
  const look = () => t.run(() => {
    const r = (q) => document.querySelector(q).getBoundingClientRect();
    const list = document.querySelector('.crv-list');
    const rows = [...list.children].map((x) => x.getBoundingClientRect()).filter((x) => x.top >= r('.crv-list').top - 1 && x.bottom <= r('.crv-list').bottom + 1).length;
    const form = document.querySelector('.cp-form');
    const seen = (q) => { form.scrollTop = 0; document.querySelector(q).scrollIntoView({ block: 'nearest' }); const b = r(q); const f = r('.cp-form'); return b.top >= f.top - 1 && b.bottom <= f.bottom + 1; };
    const out = { head: document.querySelector('#crv-head span').textContent, clear: !!document.querySelector('#crv-head button').getClientRects().length, rows, list: list.clientHeight, buttons: [...document.querySelectorAll('.cp-send .btn')].filter((b) => b.getClientRects().length).map((b) => { const x = b.getBoundingClientRect(); return document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2) === b && x.bottom <= innerHeight; }),
      reach: ['#cp-target', '#cp-example', '#cp-instr', '#cp-compare', '.cs-buttons'].map(seen), log: document.querySelector('.cp-log').clientHeight, over: form.scrollHeight - form.clientHeight };
    form.scrollTop = 0;
    return out;
  });
  for (const w of ['往復', '付ける']) await t.pick('.rb-body', w);
  { const x = await look(); assert.deepEqual([x.head, x.clear], ['選んだ範囲 2 か所', true]); }
  for (const w of ['片道', '払った', '合計']) await t.pick('.rb-body', w);
  const shot = async (n) => { if (process.env.CLM_SHOT) await t.page.screenshot({ path: path.join(process.env.CLM_SHOT, `${n}.png`) }); };
  const check = async (where) => {
    const x = await look();
    if (process.env.CLM_SHOT) console.log(where, JSON.stringify(x));
    assert.equal(x.head, '選んだ範囲 5 か所', where);
    assert.deepEqual([x.rows, x.buttons, x.reach], [2, [true, true], Array(5).fill(true)], where);
    return x;
  };
  await check('履歴が空の時');
  await shot('高さ-空');
  await t.order('直して', row({ op: 'replaceRange', range: 'r1', text: '行き帰り' }, DONE));
  await t.idle();
  await t.run(() => window.CLMPanelRange.view.clear());
  for (const w of ['チェック', '付ける', '片道', '払った', '合計']) await t.pick('.rb-body', w);
  const x = await check('履歴がある時');
  assert.ok(x.log >= 80, `履歴の高さ ${x.log}`);
  await shot('高さ-履歴');
  await t.page.setViewportSize({ width: 1366, height: 600 });
  await t.page.waitForTimeout(200);
  await check('高さ 600px の時');
  await t.page.setViewportSize({ width: 1920, height: 1080 });
  await t.page.waitForTimeout(200);
  const big = await look();
  assert.ok(big.over <= 1, '1920×1080 では、入力の部分を送らずに、すべて見える');
  await t.page.close();
});
