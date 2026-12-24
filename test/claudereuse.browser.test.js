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
const HELP = /^文体・説明の細かさ・枠の色と太さを、この手本にそろえます。$/;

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
    uses: () => t.run(() => { const x = document.getElementById('cs-uses'); return x.hidden ? '' : x.textContent; }),
    gate: () => t.run(() => { const x = document.querySelector('.cp-gate'); return x.hidden || x.style.visibility === 'hidden' ? '' : x.querySelector('.cp-gate-text').textContent; }),
    done: (n) => t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k && document.querySelector('.cp-status').hidden, n),
    status: () => t.run(() => document.querySelector('.cp-status-text').textContent),
    focus: () => t.run(() => { const a = document.activeElement; return a === document.body ? 'BODY' : a.id || a.dataset.action || a.className || a.tagName; }),
    all: () => t.run(() => JSON.stringify(window.__test__.store.state.checklists)),
  });
  return t;
}
// 画面を開き直した時と同じように、保存した記録を読み直す（指示欄は 1 回だけ作るため、ページごと開き直す）
async function reload(t) {
  await t.run(async () => { await window.__test__.store.flushPending(); sessionStorage.setItem('db', JSON.stringify([...window.testDb.docs])); });
  await t.page.addInitScript(() => { for (const [k, v] of JSON.parse((window === window.top && sessionStorage.getItem('db')) || '[]')) window.testDb.docs.set(k, v); });
  await t.page.reload();
  await t.page.waitForFunction(() => window.__test__.store && window.__clmApp && document.getElementById('cp-panel') && window.__test__.store.state.checklists.some((c) => c.id === 'c3'));
  await t.run(() => { window.__clmApp.showStep('c1', 'a'); window.__clmClaudePanel.setOpen(true); document.getElementById('cp-dedupe').checked = false; });
  await t.page.waitForSelector('#app .item.is-open');
  await t.page.waitForTimeout(200);
}
const saved = (id, name, steps, target = 'checklist', example) => Object.assign({ id, name, target, steps, updatedAt: '2026-12-23' }, example === undefined ? {} : { example });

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

browserTest('手本とまとめて編集: 結果に手本の写しが 1 件でもある時は、1 件も入れずに理由を伝えて直させる。直さずに終えた時は、手順書を変えず、理由を結果に残す', async (s) => {
  const t = await begin(s);
  await t.choose('c3');
  const run = (text) => ({ op: 'run', title: 'メモの追加', code: `return [{ op: "updateStep", stepId: "c", note: ${JSON.stringify(text)} }, { op: "updateStep", stepId: "d", time: "5" }];` });
  const before = await t.all();
  await t.order('メモを加えて', row(run(COPY)), row(DONE));
  await t.idle();
  assert.match((await t.sent())[1].prompt, /次の操作を受け付けませんでした。\n手順 3「旧システムを開く」: 手本の文と同じ所が残っていたため/);
  assert.equal(await t.all(), before);
  const last = await t.last();
  assert.match(last, /手本の文と同じ所が残っていたため/);
  assert.equal(last.split('手本の文と同じ所が残っていたため').length, 2, '理由は 1 回だけ書く');
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); });
  await t.order('メモを加えて', row(run(COPY)), row(run('起動に 1 分かかります')), row(DONE));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  assert.deepEqual([(await t.step('c')).note, (await t.step('d')).time], ['起動に 1 分かかります', '5']);
  assert.match(await t.last(), /2 件をまとめて編集しました（メモの追加）。/);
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
  assert.match(await t.run(() => document.getElementById('cp-example-note').textContent), HELP);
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
  await t.page.waitForFunction(() => [...document.querySelectorAll('.cp-panel button')].some((b) => b.textContent === '編集案を比べる'));
  await click(t, '編集案を比べる'); // 窓は、押した時にだけ開く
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
  assert.match(text, /手順 1「申請する」: 手本の文と同じ所が残っていたため/, '範囲のある手順の番号を書く');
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
  await t.choose('c3');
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
  assert.equal(await t.option(), '使わない');
  assert.equal(await t.uses(), '手本: ガス漏れ通報の受付手順 を使います', '手本も一緒に登録している。押す前に分かる');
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
  assert.match(await t.idle(), /手順書は変更していません。2 番目の指示の途中で止めました。処理時間 [\d.]+ 秒/, '手順書が変わったかを先に、処理時間を後に書く');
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

browserTest('登録した指示: 1 件も編集できずに失敗した時は、「手順書は変更していません。」・何番目か・理由・処理時間の順に書く', async (s) => {
  const t = await begin(s, { example: false, shortcuts: [saved('k', '仕上げ', ['一', '二'])] });
  await t.run(() => { window.answers.push({ code: 'rate_limited' }); });
  await realClick(t.page, () => document.querySelector('.cs-run'));
  await t.done(1);
  const text = await t.run(() => document.querySelector('.cp-result').innerText);
  assert.match(text, /^手順書は変更していません。1 番目の指示で失敗しました。\n[^\n]*もう一度お試しください。\s+処理時間/);
  assert.equal(text.split('手順書は変更していません。').length, 2);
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
      reach: ['#cp-target', '#cp-example', '#cp-instr', '#cp-compare'].map(seen), log: document.querySelector('.cp-log').clientHeight, over: form.scrollHeight - form.clientHeight };
    form.scrollTop = 0;
    return out;
  });
  for (const w of ['往復', '付ける']) await t.pick('.rb-body', w);
  { const x = await look(); assert.deepEqual([x.head, x.clear], ['選んだ範囲 2 か所', true]); }
  for (const w of ['片道', '払った', '合計']) await t.pick('.rb-body', w);
  const shot = async (n) => { if (process.env.CLM_SHOT) await t.page.screenshot({ path: path.join(process.env.CLM_SHOT, `${n}.png`) }); };
  const check = async (where, rows = 2) => {
    const x = await look();
    if (process.env.CLM_SHOT) console.log(where, JSON.stringify(x));
    assert.equal(x.head, '選んだ範囲 5 か所', where);
    assert.deepEqual([x.rows, x.buttons, x.reach], [rows, [true, true], Array(4).fill(true)], where);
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
  await check('高さ 600px の時', 1); // 指示内容の欄を隠さないよう、一覧をさらに縮める
  await t.page.setViewportSize({ width: 1920, height: 1080 });
  await t.page.waitForTimeout(200);
  const big = await look();
  assert.ok(big.over <= 1, '1920×1080 では、入力の部分を送らずに、すべて見える');
  await t.page.close();
});

const GAS = { id: 'c3', title: 'ガス漏れ通報の受付手順' };
const click = (t, text, root = '.cp-panel') => realClick(t.page, ([l, r]) => [...document.querySelectorAll(`${r} button`)].filter((b) => b.getClientRects().length && b.textContent === l).pop(), [text, root]);
browserTest('手本が「使わない」のまま、手本を使う指示を送らない: 止めて知らせ、［手本を選ぶ］［このまま送る］を選べる', async (s) => {
  const t = await begin(s, { example: false });
  await t.page.fill('#cp-instr', '手本にそろえてください');
  await click(t, 'Claudeに送る');
  assert.equal(await t.gate(), '手本が選ばれていません。');
  assert.equal((await t.sent()).length, 0);
  assert.equal(await t.run(() => document.querySelector('.cx-dialog')), null, '押すまで、窓を開かない');
  await realClick(t.page, () => document.getElementById('cp-instr'));
  await t.page.keyboard.press('Control+Enter');
  assert.equal(await t.focus(), 'cp-instr', '止めた時に、入力先を移さない');
  // 手本を登録していない時は、登録する窓を開く。1 冊登録すると、選んだ状態になる
  await click(t, '手本を選ぶ');
  await t.page.waitForFunction(() => document.querySelector('.cx-dialog') && !document.getElementById('cx-query').disabled);
  await t.page.fill('#cx-query', 'ガス');
  await click(t, '手本に登録', '.cx-dialog');
  await t.page.waitForFunction(() => document.querySelectorAll('.cx-list li').length === 1);
  await click(t, '閉じる', '.cx-dialog');
  assert.equal(await t.option(), 'ガス漏れ通報の受付手順');
  assert.match(await t.run(() => document.getElementById('cp-example-note').textContent), HELP);
  assert.equal(await t.focus(), 'BODY', '閉じた後に続けて押した Enter で、窓を開き直さない');
  assert.equal(await t.gate(), '', '手本を選ぶと、知らせを消す');
  assert.equal((await t.sent()).length, 0, '選んだだけでは送らない');
  await t.run((v) => { window.answers.push(v); }, row(note('c', '起動します'), DONE));
  await click(t, 'Claudeに送る');
  await t.done(1);
  assert.match((await t.sent())[0].prompt, SECTION);
  // このまま送る
  await t.run(() => { document.getElementById('cp-revise-mode').click(); window.sent.length = 0; });
  await t.choose('');
  await t.page.fill('#cp-instr', '手本と書いた所を直して');
  await click(t, 'Claudeに送る');
  assert.equal(await t.gate(), '手本が選ばれていません。');
  await t.page.fill('#cp-instr', '見本を直して');
  assert.equal(await t.gate(), '', '文を変えて、手本の指示でなくなった時');
  await t.page.fill('#cp-instr', '手本と書いた所を直して');
  await click(t, 'Claudeに送る');
  await t.run((v) => { window.answers.push(v); }, row(note('c', '起動する'), DONE));
  await click(t, 'このまま送る');
  await t.done(2);
  assert.doesNotMatch((await t.sent())[0].prompt, SECTION);
  assert.equal((await t.step('c')).note, '起動する');
  await t.page.close();
});

browserTest('手本の確かめ: 修正指示では「手本」の行を出して選べる。編集中の手順書を選んでいる時は、使えない理由を書く。4 つのボタンでは止めない', async (s) => {
  const t = await begin(s);
  await t.order('短くして', row(note('c', '起動します'), DONE));
  await t.idle();
  await t.run((v) => { window.sent.length = 0; window.answers.push(v); }, row(note('c', '起動しました'), DONE));
  await t.page.fill('#cp-instr', '手本の書き方にして');
  await click(t, '修正を指示する');
  assert.equal(await t.gate(), '手本が選ばれていません。');
  await click(t, '手本を選ぶ');
  assert.equal(await t.focus(), 'cp-example');
  assert.deepEqual(await t.run(() => ['#cp-example', '#cp-target'].map((q) => document.querySelector(q).getClientRects().length > 0)), [true, false]);
  await t.choose('c3');
  assert.equal(await t.gate(), '');
  await click(t, '修正を指示する');
  await t.done(2);
  assert.match((await t.sent())[0].prompt, SECTION);
  assert.match(await t.last(), /手本: ガス漏れ通報の受付手順/);
  assert.equal(await t.run(() => document.getElementById('cp-example').getClientRects().length), 0, '次の修正指示では、また隠す');
  // 4 つのボタン
  await t.run((v) => { window.sent.length = 0; window.answers.push(v); document.querySelector('.item.is-open [data-claude-tool]').click(); }, row(DONE));
  await t.done(3);
  // 編集中の手順書
  await t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); window.__clmApp.showStep('c3', 'g'); });
  await t.page.fill('#cp-instr', '手本にそろえて');
  await click(t, 'Claudeに送る');
  assert.equal(await t.gate(), '編集中の手順書のため、手本として使いません。');
  await t.page.close();
});

browserTest('登録した指示の手本: 登録した手本を使い、押す前に表示する。古い登録は今の選択を使う。手本が消えた時は送らない', async (s) => {
  const t = await begin(s, { shortcuts: [saved('a', '仕上げ', ['直す'], 'checklist', GAS), saved('b', '短く', ['短くする'], 'checklist', null), saved('c', '古い登録', ['手本にそろえる'])] });
  assert.equal(await t.uses(), '手本: ガス漏れ通報の受付手順 を使います（仕上げ）');
  const run = async (name, n, answer = row(DONE)) => { await t.run((v) => { window.sent.length = 0; window.answers.length = 0; window.answers.push(v); }, answer); await t.run((x) => { const b = [...document.querySelectorAll('.cs-buttons button')].find((y) => y.textContent === x); b.hidden = false; }, name); await click(t, name, '.cs-buttons'); if (n) await t.done(n); };
  await run('仕上げ', 1);
  assert.match((await t.sent())[0].prompt, SECTION);
  assert.match(await t.last(), /手本: ガス漏れ通報の受付手順/);
  // 古い登録: 今の選択を使う。「手本」とあるのに選んでいない時は止める
  await run('古い登録', 0);
  assert.equal(await t.gate(), '手本が選ばれていません。');
  await click(t, 'このまま送る');
  await t.done(2);
  assert.doesNotMatch((await t.sent())[0].prompt, SECTION);
  await t.choose('c3');
  assert.equal(await t.uses(), '手本: ガス漏れ通報の受付手順 を使います（仕上げ・古い登録）');
  await run('古い登録', 3);
  assert.match((await t.sent())[0].prompt, SECTION);
  await run('短く', 4);
  assert.doesNotMatch((await t.sent())[0].prompt, SECTION, '「使わない」で登録した指示は、選んである手本を使わない');
  // 直す窓: 項目がない登録は、選び直すまで、そのまま残す。「手本」とあるのに「使わない」の時は知らせる
  await click(t, '登録・編集…');
  await t.page.waitForSelector('.cs-list');
  assert.match(await t.run(() => document.querySelector('.cs-list').textContent), /手本: ガス漏れ通報の受付手順.*手本: 使わない.*手本: 押した時に選んでいる手本/);
  await t.run(() => [...document.querySelectorAll('.cs-list button')].filter((b) => b.textContent === '直す')[2].click());
  assert.equal(await t.run(() => document.getElementById('cs-example').selectedOptions[0].textContent), '押した時に、指示欄の「手本」で選んでいる手順書');
  await t.page.selectOption('#cs-example', '');
  assert.equal(await t.run(() => document.getElementById('cs-example-note').textContent), '指示に「手本」とあります。使う手本を選んでください。');
  await click(t, '保存する', '.cs-dialog');
  await t.page.waitForSelector('.cs-list');
  await click(t, '閉じる', '.cs-dialog');
  // 「使わない」で登録した、手本を使う指示: ［手本を選ぶ］で、登録した指示を直す
  await run('古い登録', 0);
  assert.equal(await t.gate(), '手本が選ばれていません。');
  await click(t, '手本を選ぶ');
  await t.page.waitForSelector('#cs-example');
  assert.equal(await t.focus(), 'cs-title');
  await t.page.selectOption('#cs-example', 'c3');
  await click(t, '保存する', '.cs-dialog');
  await t.page.waitForSelector('.cs-list');
  await click(t, '閉じる', '.cs-dialog');
  await run('古い登録', 5);
  assert.match((await t.sent())[0].prompt, SECTION);
  // 手本の手順書を開いている時は止め、消えた時は送らない
  await t.run(() => window.__clmApp.showStep('c3', 'g'));
  await run('仕上げ', 0);
  assert.equal(await t.gate(), '手本「ガス漏れ通報の受付手順」は、編集する手順書のため使えません。');
  await t.run(() => { window.__clmApp.showStep('c1', 'a'); window.__test__.store.commit((x) => { x.checklists = x.checklists.filter((c) => c.id !== 'c3'); }); });
  await run('仕上げ', 0);
  assert.equal((await t.sent()).length, 0);
  assert.match(await t.run(() => document.querySelector('.cp-foot > .cp-msg').textContent), /^登録した手本「ガス漏れ通報の受付手順」の手順書が削除されているため、送っていません。/);
  await t.page.close();
});

const TAIL = '受付票の右上にある受付番号を確かめ、台帳の番号と同じであることを二人で確認してから押印';
const EXTRA = '受付票を渡す前に、電話番号と住所の書き漏れがないかを、もう一度だけ声に出して確かめます';
// 手本に手順を足し、編集する手順書の手順 3 の内容を決める
const prepare = (t, text, mine) => t.run(([x, y]) => window.__test__.store.commit((s) => { const items = s.checklists.find((c) => c.id === 'c3').sections[0].items; items.push(Object.assign({}, items[items.length - 1], { id: 'm0', text: x, body: '', note: '', images: [], imagesFull: [], imageEdits: [] }));
  if (y) s.checklists[0].sections[0].items[2].text = y; }), [text, mine]);
const lists = (t) => t.run(() => JSON.stringify(window.__test__.store.state.checklists, (k, v) => (k === 'updatedAt' ? 0 : v)));
const plain = (t) => t.run(() => { const b = document.getElementById('cp-revise-mode'); if (b.checked) b.click(); window.sent.length = 0; window.answers.length = 0; });

browserTest('写しの検査: 元の文の文末を手本にそろえた直しは、書き直させずに反映する', async (s) => {
  const t = await begin(s);
  await prepare(t, `${TAIL}します`, `${TAIL}する`);
  await t.choose('c3');
  await t.order('文末を手本にそろえてください', row({ op: 'updateStep', stepId: 'c', text: `${TAIL}します` }, note('d', '印刷します'), DONE));
  await t.done(1);
  assert.equal((await t.sent()).length, 1);
  assert.deepEqual([(await t.step('c')).text, (await t.step('d')).note], [`${TAIL}します`, '印刷します']);
  assert.doesNotMatch(await t.last(), /受け付けなかった操作/);
  await t.page.close();
});

browserTest('写しの検査: 直させた操作の一部だけを書き直した時は、残りの理由を結果に書く', async (s) => {
  const t = await begin(s);
  await prepare(t, EXTRA);
  await t.choose('c3');
  const first = row(note('c', COPY), note('d', EXTRA), DONE);
  const why = (no) => new RegExp(`手順 ${no}「[^」]*」: 手本の文と同じ所が残っていたため、反映しませんでした`);
  let n = 0;
  for (const [answer, yes, no] of [
    [row(note('c', '起動します'), DONE), [4], [3]],
    [row(note('a', '丙'), DONE), [3, 4], []],
    [row(DONE), [3, 4], []],
    [row(note('c', '起動します'), note('d', '確かめます'), DONE), [], [3, 4]],
  ]) {
    await plain(t);
    await t.order('手本にそろえて', first, answer);
    await t.done(n += 1);
    const text = await t.last();
    for (const x of yes) assert.match(text, why(x), `${n} 回目`);
    for (const x of no) assert.doesNotMatch(text, why(x), `${n} 回目`);
  }
  // 同じ操作の、ほかの項目が残った時
  await plain(t);
  await t.order('手本にそろえて', row({ op: 'updateStep', stepId: 'c', note: COPY, caution: '電源を切らない' }, DONE), row(note('c', '起動'), DONE));
  await t.done(5);
  assert.match(await t.last(), /手順 3「[^」]*」: 注意は、書き直されなかったため、反映しませんでした/);
  await t.page.close();
});

browserTest('手本を選んでいる間は、対象が「すべての手順書」でも、手本の手順書を変えず、手本の画像・手順を写さない・移さない', async (s) => {
  const t = await begin(s);
  await t.choose('c3');
  const was = await lists(t);
  const reasons = /手本の手順と画像は写さないため、反映しませんでした/;
  let n = 0;
  for (const target of ['current', 'all']) {
    for (const op of [{ op: 'copyImage', imageId: 'g#0', toStepId: 'c' }, { op: 'moveStep', stepId: 'g', sectionId: 's1' }, { op: 'moveImage', imageId: 'g#0', toStepId: 'c' }, { op: 'duplicateChecklist', checklistId: 'c3' }]) {
      await plain(t);
      await t.page.selectOption('#cp-target', target);
      await t.order('そろえて', row(op, DONE));
      await t.done(n += 1);
      assert.match(await t.last(), reasons, `${target} ${op.op}`);
      assert.equal(await lists(t), was, `${target} ${op.op}`);
    }
  }
  await plain(t);
  await t.order('短くして', row({ op: 'updateStep', stepId: 'g', text: '電話' }, note('c', '起動'), DONE));
  await t.done(n += 1);
  assert.match(await t.last(), /手本の手順書は変更しないため、反映しませんでした/);
  assert.equal((await t.step('c')).note, '起動', 'ほかの手順書の変更は反映する');
  assert.equal(await t.run(() => window.__test__.store.state.checklists.find((c) => c.id === 'c3').sections[0].items[0].text), '電話を受けます');
  // 重複の整理も、手本の手順書には行わない
  await t.run(() => window.__test__.store.commit((x) => { const items = x.checklists.find((c) => c.id === 'c3').sections[0].items; items.splice(1, 0, Object.assign({}, items[0], { id: 'g9' })); }));
  const example = () => t.run(() => JSON.stringify(window.__test__.store.state.checklists.find((c) => c.id === 'c3').sections));
  const before = await example();
  await plain(t);
  await t.run(() => { const b = document.getElementById('cp-dedupe'); if (!b.checked) b.click(); });
  await t.order('短くして', row(DONE), row(DONE), row(DONE));
  await t.done(n += 1);
  assert.ok((await t.sent()).every((x) => !/"g9"/.test(x.prompt) || !/重複の組|同じ作業か/.test(x.prompt)));
  assert.equal(await example(), before);
  await t.page.close();
});

browserTest('残りの指示を続ける: どこまで済んだかを先に、理由を後に書く。反映した後の手順書から、終わっていない番号を始める', async (s) => {
  const t = await begin(s, { shortcuts: [saved('k', '仕上げ', ['一', '二', '三'], 'checklist', GAS)] });
  await t.run((list) => { window.answers.push(...list); }, [row(note('c', '甲'), DONE), { code: 'rate_limited' }]);
  await click(t, '仕上げ', '.cs-buttons');
  await t.card('.cc-limit');
  await t.press('できた所までを反映する');
  await t.done(1);
  const alert = await t.run(() => document.querySelector('.cp-alert').textContent);
  assert.match(alert, /^3 つの指示のうち、1 番目までを反映しました。\n短い時間に使いすぎたか/);
  // 失敗した時は、もう一度続けられる
  await t.page.fill('#cp-instr', '書きかけ');
  await t.run(() => { window.sent.length = 0; window.answers.length = 0; window.answers.push({ code: 'rate_limited' }); });
  await click(t, '残りの指示を続ける');
  await t.done(2);
  assert.match(await t.last(), /仕上げ（2 番目から）\n2\. 二\n3\. 三/);
  await t.run((list) => { window.sent.length = 0; window.answers.length = 0; window.answers.push(...list); window.__clmApp.showStep('c2'); }, [row(note('c', '乙'), DONE), row(note('d', '丙'), DONE)]);
  await click(t, '残りの指示を続ける');
  await t.done(3);
  const sent = await t.sent();
  assert.equal(sent.length, 2);
  assert.match(sent[0].prompt, /今は 2 番目です/);
  assert.match(sent[0].prompt, /前の指示:\n1\. 一/);
  assert.match(sent[0].prompt, /甲/, '反映した後の手順書を渡す');
  assert.match(sent[0].prompt, SECTION);
  assert.deepEqual([(await t.step('c')).note, (await t.step('d')).note], ['乙', '丙']);
  assert.doesNotMatch(await t.last(), /1\. 一/, '続けた分だけを書く');
  assert.match(await t.run(() => document.querySelector('.cp-entry').innerText), /残りの指示を続けました。/);
  assert.equal(await t.run(() => document.getElementById('cp-instr').value), '書きかけ');
  await t.page.close();
});

browserTest('残りの指示を続ける: 前の指示の結果を元に戻した時と、対象の手順書がない時は続けない。番号の途中まで反映した時は、残りだけを頼む', async (s) => {
  const t = await begin(s, { example: false, shortcuts: [saved('k', '仕上げ', ['一', '二'], 'checklist', null)] });
  const stop = async (n) => { await t.run((list) => { window.sent.length = 0; window.answers.length = 0; window.answers.push(...list); }, [row(note('c', `甲${n}`), DONE), row(note('d', `乙${n}`)), { code: 'rate_limited' }]);
    await click(t, '仕上げ', '.cs-buttons'); await t.card('.cc-limit'); await t.press('できた所までを反映する'); await t.done(n); };
  await stop(1);
  assert.match(await t.run(() => document.querySelector('.cp-alert').textContent), /^2 つの指示のうち、1 番目までと、2 番目の途中までを反映しました。/);
  assert.equal(await t.run(() => [...document.querySelectorAll('.cp-log button')].some((b) => b.textContent === '残りの指示を続ける')), true);
  await t.press('すべて元に戻す');
  assert.equal(await t.run(() => [...document.querySelectorAll('.cp-log button')].some((b) => b.textContent === '残りの指示を続ける')), false);
  await stop(2);
  await t.run((v) => { window.sent.length = 0; window.answers.length = 0; window.answers.push(v); }, row(DONE));
  await click(t, '残りの指示を続ける');
  await t.done(3);
  assert.match((await t.sent())[0].prompt, /済んでいる変更は繰り返さず、残りだけを行ってください/);
  await stop(4);
  await t.run(() => { window.sent.length = 0; window.__test__.store.commit((x) => { x.checklists = x.checklists.filter((c) => c.id !== 'c1'); }); });
  await click(t, '残りの指示を続ける');
  assert.equal((await t.sent()).length, 0);
  assert.match(await t.run(() => document.querySelector('.cp-foot > .cp-msg').textContent), /対象の手順書が削除されたため/);
  await t.page.close();
});

browserTest('書きかけの修正指示が新しい指示に変わる時は、1 行で知らせる。修正指示に戻すか、文を消すと、消える', async (s) => {
  const t = await begin(s, { example: false, shortcuts: [saved('k', '仕上げ', ['一'], 'checklist', null)] });
  const kept = () => t.run(() => { const x = document.getElementById('cp-draft-note'); return x.hidden || x.style.visibility ? '' : x.textContent; }); // 欄に入力先がある間は、欄が動かないように、見えなくするだけにする
  const answer = (n) => t.run((v) => { window.answers.push(v); }, row(note('c', `甲${n}`), DONE));
  await answer(1);
  await click(t, '仕上げ', '.cs-buttons');
  await t.done(1);
  assert.equal(await kept(), '');
  await t.page.fill('#cp-instr', 'もう少し短く');
  await answer(2);
  await click(t, '仕上げ', '.cs-buttons');
  await t.done(2);
  assert.deepEqual([await kept(), await t.run(() => document.getElementById('cp-instr').value), await t.run(() => document.querySelector('.cp-send .btn.primary').textContent)], ['書きかけの文は残しています。新しい指示として送ります。', 'もう少し短く', 'Claudeに送る']);
  await t.run(() => document.getElementById('cp-revise-mode').click());
  assert.equal(await kept(), '');
  // 4 つのボタンの後も同じ
  await t.run((v) => { window.answers.push(v); document.querySelector('.item.is-open [data-claude-tool]').click(); }, row({ op: 'updateStep', stepId: 'a', caution: '税込み' }, DONE));
  await t.done(3);
  assert.notEqual(await kept(), '');
  await t.page.fill('#cp-instr', '');
  assert.equal(await kept(), '');
  await t.page.close();
});

browserTest('高さ: 履歴がある時に修正指示の印を外しても、登録したボタン・指示内容の欄・［Claudeに送る］が、下へ送らなくても見える（案内あり・なし、768・700・650）。範囲を選んだ時と、すべてのボタンを開いた時も同じ', async (s) => {
  const t = await begin(s, { shortcuts: Array.from({ length: 10 }, (_, i) => saved(`k${i}`, i ? `業務 ${i} の点検` : '受付手順の仕上げ', ['直す'])) });
  const look = () => t.run(() => {
    const inside = (x, box) => { const [a, b] = [x.getBoundingClientRect(), box.getBoundingClientRect()]; return a.height > 0 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1; };
    const at = (x) => { const r = x.getBoundingClientRect(); return x.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
    const bar = [...document.querySelectorAll('.cs-buttons .btn')].filter((b) => !b.hidden);
    return { instr: inside(document.getElementById('cp-instr'), document.querySelector('.cp-form')), send: at(document.querySelector('.cp-send .btn.primary')), bar: at(bar[0]) && at(bar[1]), more: bar.some((b) => /^ほか \d+ 件を表示$/.test(b.textContent)),
      cut: [...document.querySelectorAll('.ck-bar .btn')].filter((b) => b.scrollWidth > b.clientWidth || b.getBoundingClientRect().right > innerWidth).map((b) => b.textContent) };
  });
  const shot = async (n) => { if (process.env.CLM_SHOT) await t.page.screenshot({ path: path.join(process.env.CLM_SHOT, `${n}.png`) }); };
  const OK = { instr: true, send: true, bar: true, more: true, cut: [] };
  const all = async (state) => {
    const wrong = [];
    for (const h of [768, 700, 650]) {
      await t.page.setViewportSize({ width: 1366, height: h });
      await t.page.waitForTimeout(200);
      await t.run(() => { document.querySelector('.cp-form').scrollTop = 0; document.querySelector('.cp-log').scrollTop = 0; });
      const got = await look();
      await shot(`登録行-${state}-${h}`);
      if (JSON.stringify(got) !== JSON.stringify(OK)) wrong.push([state, h, got]);
    }
    return wrong;
  };
  const wrong = [];
  for (const notice of ['案内あり', '案内なし']) {
    if (notice === '案内なし') { await t.run(() => { document.activeElement.blur(); document.querySelectorAll('.app-notice-bar').forEach(window.CLMNotice.drop); }); await t.page.waitForFunction(() => !document.querySelector('.app-notice-bar')); }
    else {
      wrong.push(...await all(`${notice}-空`));
      await t.order('直して', row(note('c', '起動します'), DONE));
      await t.idle();
      await t.run(() => document.getElementById('cp-revise-mode').click());
      await t.choose('c3');
    }
    wrong.push(...await all(`${notice}-次の指示`));
    await t.run(() => document.querySelector('.cs-toggle').click());
    const open = (await all(`${notice}-開く`)).filter(([, , g]) => !(g.instr && g.send && g.bar && !g.cut.length));
    wrong.push(...open);
    await t.run(() => document.querySelector('.cs-toggle').click());
    for (const w of ['往復', '付ける']) await t.pick('.rb-body', w);
    wrong.push(...await all(`${notice}-範囲`));
    await t.run(() => window.CLMPanelRange.view.clear());
  }
  assert.deepEqual(wrong, []);
  await t.page.close();
});

browserTest('高さ: 1366×768 の修正指示の状態では、登録した指示を 2 行まで出す。650px でも、入力の欄・送るボタン・手本の確かめが見える', async (s) => {
  const names = ['受付手順の仕上げ', '月次の点検', '文末と枠の色をそろえる', '注意を短くする', '題をそろえる'];
  const t = await begin(s, { shortcuts: names.map((n, i) => saved(`k${i}`, n, ['直す'])) });
  const lines = () => t.run(() => new Set([...document.querySelector('.cs-buttons').children].filter((b) => !b.hidden).map((b) => b.offsetTop)).size);
  const seen = () => t.run(() => { const form = document.querySelector('.cp-form').getBoundingClientRect(); const b = document.getElementById('cp-instr').getBoundingClientRect();
    const at = (x) => { const r = x.getBoundingClientRect(); return x.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
    return { instr: b.top >= form.top - 1 && b.bottom <= form.bottom + 1, send: [...document.querySelectorAll('.cp-send .btn')].filter((x) => x.getClientRects().length).every(at), gate: document.querySelector('.cp-gate').hidden || [...document.querySelectorAll('.cp-gate .btn')].every(at) }; });
  const shot = async (n) => { if (process.env.CLM_SHOT) await t.page.screenshot({ path: path.join(process.env.CLM_SHOT, `${n}.png`) }); };
  const OK = { instr: true, send: true, gate: true };
  const size = async (h) => { await t.page.setViewportSize({ width: 1366, height: h }); await t.page.waitForTimeout(200); };
  assert.equal(await lines(), 1);
  await t.choose('c3');
  for (const h of [650, 768]) { await size(h); assert.deepEqual(await seen(), OK, `手本を選んだ時 ${h}`); }
  await t.order('直して', row(note('c', '起動します'), DONE));
  await t.idle();
  assert.equal(await lines(), 2);
  await shot('修正指示-768');
  await size(650);
  assert.deepEqual(await seen(), OK, '修正指示 650');
  await shot('修正指示-650');
  await t.run(() => document.getElementById('cp-revise-mode').click());
  await size(768);
  assert.equal(await lines(), 1);
  for (const w of ['往復', '付ける', '片道']) await t.pick('.rb-body', w);
  for (const h of [768, 650]) { await size(h); await t.run(() => { document.querySelector('.cp-form').scrollTop = 0; }); await shot(`範囲と手本-${h}`); assert.deepEqual(await seen(), OK, `範囲と履歴と手本 ${h}`); }
  await t.choose('');
  await t.page.fill('#cp-instr', '手本にそろえて');
  await click(t, 'Claudeに送る');
  assert.notEqual(await t.gate(), '');
  await shot('確かめ-650');
  assert.deepEqual(await seen(), OK, '手本の確かめ 650');
  await t.page.close();
});
