'use strict';
// 指示欄（［Claudeに指示する］の右サイドバー）の試験（v1.2.0。docs/spec-ai-panel.md、docs/spec-claude-edition-mcp.md 5・12 章）
// 偽の Claude は呼ばれた順に答える。重複の整理で Claude に聞く時（説明の組がある時）は、その呼び出しが指示の処理より先に来る。
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('./harness');
const { fakeClaude, bootArtifact, click, setValue, outlineOf, dedupeGroupsOf, ELAPSED, idsOf } = require('./artifact-harness');
const { start, pause, buttonOf } = require('./panel-harness');

const TWO = [{ text: '請求書を集める' }, { text: '金額を確かめる' }];
const update = (stepId, fields) => ({ summary: '直しました。', operations: [Object.assign({ op: 'updateStep', stepId }, fields)] });

test('指示欄: ボタン・［閉じる］・Ctrl+Shift+K で表示と非表示を切り替え、状態を保存する', async () => {
  const t = await start({ steps: TWO });
  assert.equal(t.panel.hidden, false);
  assert.equal(t.btn.getAttribute('aria-expanded'), 'true');
  assert.equal(t.A.store.state.settings.claudePanelOpen, true);
  assert.equal(t.d.documentElement.style.getPropertyValue('--ai-w') === '0px', false);
  click(buttonOf(t.panel, '閉じる'));
  assert.equal(t.panel.hidden, true);
  assert.equal(t.d.documentElement.style.getPropertyValue('--ai-w'), '0px');
  assert.equal(t.A.store.state.settings.claudePanelOpen, false);
  const key = () => t.d.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'K', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  key();
  assert.equal(t.panel.hidden, false);
  assert.equal(t.d.activeElement, t.$('cp-instr'));
  await waitFor(() => t.fake.db.docs.has('meta/state'), { label: '保存' });
  await t.A.store.flushPending();
  t.app.close();
  // 開き直した時も、同じ状態にする
  const app2 = bootArtifact(fakeClaude({ db: t.fake.db }));
  await app2.api();
  const p2 = await waitFor(() => app2.document.getElementById('cp-panel'), { label: '指示欄' });
  assert.equal(p2.hidden, false);
  app2.close();
});

test('指示欄: 送る → 重複の整理 → 指示の処理 → 統合の確認 → 反映 → 結果 → 修正指示 → 1 回分ごとに元に戻す', async () => {
  const t = await start({ steps: [{ text: '請求書を集める' }, { text: '請求書を集める' }] });
  const { fake, panel, ids, $ } = t;
  assert.equal($('cp-target').value, 'current');
  // 空の指示は、重複の整理にチェックがない時は送らない
  $('cp-dedupe').checked = false;
  t.send();
  assert.match(panel.querySelector('.cp-foot > .cp-msg').textContent, /^Claude への指示を入力してください。重複した画像と説明の整理だけを頼む時は/);
  assert.equal(fake.prompts.length, 0);
  $('cp-dedupe').checked = true;

  fake.answers.push('{"g":1,"same":true}\n{"done":true}');
  fake.answers.push({ summary: 'メモに締め日を書きました。', operations: [{ op: 'updateStep', stepId: ids[0], note: '毎月5日まで' }, { op: 'unknownOp' }] });
  setValue($('cp-instr'), 'メモに締め日を書いてください。');
  t.send();
  // 文章のある手順がなくなるため、反映の前に確認する。答えるまで、手順書は変わらない
  const ok = await t.card('.cc-approval');
  assert.match(ok.textContent, /手順を 1 件削除/);
  assert.match(ok.querySelector('.cc-list').textContent, /手順 2　請求書を集める（手順 1 へ統合）/);
  assert.equal(t.items().length, 2);
  assert.match(panel.querySelector('.cp-status').textContent, /確認を待っています/);
  click(buttonOf(ok, 'すべて反映する'));
  const e1 = await t.idle(1);
  assert.equal(fake.prompts.length, 2);
  // 重複の整理: 続いて並び、文章が重なる手順の組だけを、標準のモデルで聞く。画像は添付せず、手順書全体も送らない
  const dd = fake.prompts[0];
  assert.equal(dd.opts.modelTier, 'default');
  assert.equal(dd.opts.cache, false);
  assert.equal(dd.opts.images, undefined);
  assert.doesNotMatch(dd.prompt, /# 手順書|メモに締め日を書いてください。/);
  assert.deepEqual(dedupeGroupsOf(dd.prompt).map((g) => [g.g, g.steps.map((s) => s.id)]), [[1, [ids[0], ids[1]]]]);
  // 指示の処理: 重複の整理を適用した後の手順書を送る
  const ins = fake.prompts[1];
  assert.equal(ins.opts.modelTier, 'complex');
  assert.match(ins.prompt, /# 利用者の指示\nメモに締め日を書いてください。/);
  assert.match(ins.prompt, new RegExp(`利用者の画面に表示中の手順: ${ids[0]}`));
  assert.deepEqual(outlineOf(ins.prompt).checklists[0].sections[0].steps.map((s) => s.id), [ids[0]]);
  // 結果: 指示した文と、重複の整理・指示の処理の変更を合わせて表示する。同じ手順の変更は 1 件にまとめる
  assert.equal(e1.querySelector('.cp-ask-text').textContent, 'メモに締め日を書いてください。');
  assert.equal(e1.querySelector('.cp-notice').textContent, 'Claude が 2 件を変更しました。');
  assert.equal(e1.querySelector('.cp-summary').textContent, '重複の整理: 候補 1 組を確かめ、画像を 0 枚削除し、手順を 1 件統合しました。\n編集案の要約: メモに締め日を書きました。');
  assert.equal(e1.querySelector('.cp-missed').textContent, '受け付けなかった操作 1 件は、反映していません。理由は、下に表示しています。');
  assert.match(e1.querySelector('.cp-elapsed').textContent, ELAPSED);
  assert.equal(e1.querySelectorAll('.cp-changes > li').length, 1);
  assert.equal(e1.querySelectorAll('.cp-label-line').length, 2);
  assert.equal(e1.querySelectorAll('.cp-rejected li').length, 1);
  assert.equal(t.items().length, 1);
  assert.equal(t.items()[0].note, '毎月5日まで');
  assert.equal($('cp-dedupe').checked, false, '整理が済んだ後は、次の指示で行わない');
  // 手順一覧の「変更」の印
  assert.equal(t.d.querySelectorAll('#thumbs .tsb-changed').length, 1);
  // 入力欄を空にし、同じ欄を修正指示に使う
  assert.equal($('cp-instr').value, '');
  assert.equal(panel.querySelector('.cp-revise-row').hidden, false);
  assert.equal($('cp-revise-mode').checked, true);
  assert.equal(panel.querySelector('label[for="cp-instr"]').textContent, '修正指示');
  assert.equal(panel.querySelector('.btn.primary').textContent, '修正を指示する');
  assert.equal($('cp-target').disabled, true);

  const e2 = await t.ask('メモに土日の扱いを入れてください。', { summary: '修正しました。', operations: [{ op: 'updateStep', stepId: ids[0], note: '毎月5日（土日は前日）まで' }],
    reviseReport: [{ request: '土日の扱いを入れる', result: 'done', detail: 'メモを変更' }] }, 2);
  assert.equal(fake.prompts.length, 3);
  const p3 = fake.prompts[2].prompt;
  assert.match(p3, /# 前回の依頼\n[^]*メモに締め日を書いてください。/);
  assert.match(p3, /アプリが受け付けなかった操作と理由:\n-----.*-----\n- 2 件目（unknownOp）/, '前回受け付けなかった操作も伝える');
  assert.match(p3, /# 利用者の指示\nメモに土日の扱いを入れてください。/);
  assert.match(p3, /reviseReport/);
  assert.match(e2.querySelector('.cp-report').textContent, /対応済み/);
  assert.equal(t.items()[0].note, '毎月5日（土日は前日）まで');

  // 前回の分は、修正指示の後の内容と違うため戻さない。修正指示の分 → 前回の分の順なら戻せる
  click(buttonOf(t.entries()[0].querySelector('.cp-result-actions'), '元に戻す'));
  assert.match(t.entries()[0].textContent, /後で編集されているため、元に戻せません。/);
  assert.equal(t.items()[0].note, '毎月5日（土日は前日）まで');
  click(buttonOf(t.entries()[1].querySelector('.cp-result-actions'), '元に戻す'));
  assert.equal(t.items()[0].note, '毎月5日まで');
  assert.equal(panel.querySelector('.cp-revise-row').hidden, true, '元に戻した結果には、修正指示を送れない');
  assert.equal(t.d.querySelectorAll('#thumbs .tsb-changed').length, 0);
  click(buttonOf(t.entries()[0].querySelector('.cp-result-actions'), '元に戻す'));
  assert.deepEqual(idsOf(t.A), ids);
  assert.equal(t.items()[0].note, '');
  assert.match(t.entries()[0].querySelector('.cp-msg:not(.cp-missed)').textContent, /Claude の変更の前に戻しました。/);

  // Claude の呼び出しに失敗した時は、理由を表示し、入力した指示を戻す
  const e3 = await t.ask('メモを直してください。', Object.assign(new Error('x'), { code: 'rate_limited' }), 3);
  assert.match(e3.querySelector('.cp-msg.is-error').textContent, /使用量の上限/);
  assert.equal($('cp-instr').value, 'メモを直してください。');
  assert.equal(t.items().length, 2, '手順書は変更しない');
  t.app.close();
});

test('指示欄: 変更した手順ごとに、変更箇所を表示し、個別に元に戻す', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  const e = await t.ask('メモを書いてください。', { summary: '', operations: [{ op: 'updateStep', stepId: t.ids[0], note: '月末まで', body: '<p>箱に入れる</p>' }, { op: 'updateStep', stepId: t.ids[1], note: '税込み' }] }, 1);
  const li = () => [...t.entries()[0].querySelectorAll('.cp-changes > li')];
  assert.equal(e.querySelectorAll('.cp-changes > li').length, 2);
  click(buttonOf(li()[0], '変更箇所を表示'));
  assert.match(li()[0].querySelector('.cp-diff').textContent, /のメモ変更前（空欄）変更後月末まで/);
  assert.equal(li()[0].querySelector('ins').textContent, '月末まで');
  click(buttonOf(li()[0], '変更箇所を閉じる'));
  assert.equal(li()[0].querySelector('.cp-diff'), null);
  // 該当手順へ移動
  click(buttonOf(li()[1], '該当手順へ移動'));
  assert.equal(t.A.shownStepId(), t.ids[1]);
  // 1 件目だけを戻す
  click(buttonOf(li()[0], '元に戻す'));
  assert.deepEqual([...t.items()].map((x) => x.note), ['', '税込み']);
  assert.equal(t.items()[0].body || '', '');
  assert.match(li()[0].textContent, /元に戻しました。/);
  // 2 件目は、利用者が編集した後のため戻さない
  t.A.store.commit((s) => { s.checklists.find((c) => c.id === t.A.currentChecklist().id).sections[0].items[1].note = '税抜き'; });
  click(buttonOf(li()[1], '元に戻す'));
  assert.equal(t.items()[1].note, '税抜き');
  assert.match(li()[1].querySelector('.cp-errors').textContent, /後で編集されているため、元に戻せません。/);
  t.app.close();
});

test('指示欄: 処理中に編集した手順には適用せず、ほかの手順には適用する。処理中に入力した指示を消さない', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  let release;
  t.fake.answers.push(() => new Promise((r) => { release = () => r({ summary: '', operations: [{ op: 'updateStep', stepId: t.ids[0], note: 'A' }, { op: 'updateStep', stepId: t.ids[1], note: 'B' }] }); }));
  setValue(t.$('cp-instr'), 'メモを書いてください。');
  t.send();
  await waitFor(() => release, { label: '呼び出し' });
  assert.equal(t.panel.querySelector('.btn.primary').disabled, true);
  assert.equal(t.$('cp-instr').disabled, false);
  assert.equal(t.panel.querySelector('.cp-status').hidden, false);
  setValue(t.$('cp-instr'), '次の指示');
  t.A.store.commit((s) => { const it = s.checklists.find((c) => c.id === t.A.currentChecklist().id).sections[0].items; it[0].text = '請求書を受け取る'; it[1].done = true; });
  // 編集画面で入力している間は、適用を待つ
  const area = t.d.querySelector('.item.is-open textarea, .item.is-open input');
  const typeOne = () => area.dispatchEvent(new t.w.Event('input', { bubbles: true }));
  typeOne();
  release();
  await waitFor(() => /入力が終わるのを待ってから/.test(t.panel.querySelector('.cp-status').textContent), { label: '入力を待つ表示' });
  assert.equal(t.items()[1].note || '', '', '入力の直後は適用しない');
  const e = await t.idle(1);
  assert.deepEqual([...t.items()].map((x) => [x.note || '', x.done]), [['', false], ['B', true]]);
  assert.match(e.querySelector('.cp-rejected').textContent, /手順 1「請求書を集める」のメモを変更: Claude に送った後に編集されたため、反映しませんでした/);
  assert.equal(t.$('cp-instr').value, '次の指示', '入力中の指示は消さない');
  assert.equal(t.$('cp-revise-mode').checked, false, '入力中の指示を修正指示に変えない');
  t.app.close();
});

test('指示欄: 適用しても、編集画面の入力位置を保つ', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  t.fake.answers.push(async () => { t.d.querySelector('.item.is-open [data-action="edit-note"], .item.is-open .note, .item.is-open textarea').focus(); return update(t.ids[1], { note: 'B' }); });
  setValue(t.$('cp-instr'), 'メモを書いてください。');
  t.send();
  await t.idle(1);
  const a = t.d.activeElement;
  assert.ok(a.closest('.item') && a.closest('.item').dataset.item === t.ids[0], '同じ手順の欄にフォーカスが残る');
  t.app.close();
});

test('指示欄: 重複の整理にチェックがあれば、指示内容が空欄でも重複の整理だけを行う', async () => {
  const t = await start({ steps: [{ text: '請求書を集める' }, { text: '請求書を集める' }, { text: '金額を確かめる' }] });
  const { fake, ids } = t;
  assert.equal(t.$('cp-dedupe').checked, true);
  fake.answers.push('{"g":1,"same":true}\n{"done":true}');
  t.send();
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(1);
  assert.equal(fake.prompts.length, 1, '重複の整理の 1 回だけ（指示は送らない）');
  const p = fake.prompts[0];
  assert.equal(p.opts.modelTier, 'default');
  assert.doesNotMatch(p.prompt, /# 手順書|# 重複の候補|# 利用者の指示/);
  const g = dedupeGroupsOf(p.prompt)[0];
  assert.deepEqual(g.steps.map((s) => [s.id, s.step]), [[ids[0], '1. 請求書を集める'], [ids[1], '2. 請求書を集める']]);
  assert.deepEqual([g.before, g.after], ['', '3. 金額を確かめる'], '組の前後の手順も見せる');
  assert.deepEqual(idsOf(t.A), [ids[0], ids[2]]);
  assert.equal(e.querySelector('.cp-notice').textContent, '重複の整理で 1 件を変更しました。');
  assert.equal(e.querySelector('.cp-summary').textContent, '重複の整理: 候補 1 組を確かめ、画像を 0 枚削除し、手順を 1 件統合しました。');
  click(buttonOf(e.querySelector('.cp-result-actions'), '元に戻す'));
  assert.deepEqual(idsOf(t.A), ids);
  // Claude が別の手順と答えた時は、統合しない
  t.$('cp-dedupe').checked = true;
  fake.answers.push('{"g":1,"same":false}\n{"done":true}');
  t.send();
  assert.equal((await t.idle(2)).querySelector('.cp-notice').textContent, '重複の整理で変更したものはありませんでした。');
  assert.equal(t.items().length, 3);
  // 重複の候補がない時は、Claude に送らずに通知する
  t.A.store.commit((s) => { s.checklists.find((c) => c.id === t.A.currentChecklist().id).sections[0].items[1].text = '書類を棚に戻す'; });
  t.$('cp-dedupe').checked = true;
  t.send();
  assert.equal((await t.idle(3)).querySelector('.cp-msg').textContent, '重複の候補は見つかりませんでした。手順書は変更していません。');
  assert.equal(fake.prompts.length, 2);
  t.app.close();
});

test('指示欄: 重複の整理で画像を読み込めない時は、Claude に聞かず、画像を削除せずに残す', async () => {
  const t = await start({ steps: [{ text: '申請する' }, { text: '確かめる' }], images: true });
  // jsdom には canvas がない。画素を読む処理は canvas を先に確かめて打ち切り、画像は読み込めない画像として残す
  t.send();
  const e = await t.idle(1);
  assert.equal(t.fake.prompts.length, 0);
  assert.equal(e.querySelector('.cp-notice').textContent, '重複の整理で変更したものはありませんでした。');
  assert.equal(e.querySelector('.cp-summary').textContent, '重複の整理: 候補 1 組を確かめ、画像を 0 枚削除し、手順を 0 件統合しました。画像 2 枚は読み込めなかったため、残しています。');
  assert.deepEqual([...t.items()].map((x) => x.images.length), [1, 1]);
  t.app.close();
});

test('指示欄: 新しい手順書を作り、［開く］で開いた後も会話の履歴を残す', async () => {
  const t = await start();
  const target = t.$('cp-target');
  assert.deepEqual([...target.options].map((o) => o.value), ['all', 'new'], 'ホーム画面では「この手順書」を選べない');
  assert.equal(buttonOf(t.panel, '手順書点検').disabled, true);
  target.value = 'new';
  target.dispatchEvent(new t.w.Event('change'));
  assert.equal(t.panel.querySelector('.cp-dedupe-row').hidden, true);
  const e = await t.ask('手順書を作ってください。', { summary: '作成しました。', operations: [{ op: 'createChecklist', title: '新しい手順書', sections: [{ title: '準備', steps: [{ text: '資料を集める' }] }] }] }, 1);
  assert.equal(e.querySelectorAll('.cp-changes > li').length, 1);
  click(buttonOf(e, '「新しい手順書」を開く'));
  await waitFor(() => t.A.currentChecklist() && target.value === 'current', { label: '編集画面' });
  assert.equal(t.A.currentChecklist().title, '新しい手順書');
  assert.equal(t.entries().length, 1);
  assert.equal(target.options[0].textContent, 'この手順書（新しい手順書）');
  assert.equal(t.$('cp-sel-note').textContent, '表示中の手順: 1');
  assert.equal(t.$('cp-revise-mode').checked, true, '作った手順書には、続けて修正を指示できる');
  // ホーム画面へ戻ると、対象を「すべての手順書」にする
  t.A.goHome();
  await waitFor(() => target.value === 'all', { label: 'ホーム画面' });
  t.app.close();
});

test('指示欄: 長い手順書は分けて送る。途中で止めた時は、それまでの編集も反映しない（12 章）', async () => {
  const t = await start({ claude: { maxPromptBytes: 40000 }, title: '長い手順書', steps: Array.from({ length: 60 }, (_, i) => ({ text: `手順${i + 1}`, body: '説明'.repeat(100) })) });
  const { fake, panel } = t;
  const all = () => JSON.stringify(t.A.store.state.checklists);
  const before = all();
  const undoBefore = t.A.store.undoStack.length;
  t.$('cp-dedupe').checked = false;
  assert.equal(t.$('cp-instr').hasAttribute('maxlength'), false, '指示内容の字数の上限はない');
  const firstStep = (prompt) => outlineOf(prompt).checklists[0].sections[0].steps[0].id;
  let status = '';
  // 1 回目: 返事が途中で切れる → 2 回目: 続き → 3 回目: 止める
  fake.answers.push(
    (p) => ({ text: `{"op":"updateStep","stepId":"${firstStep(p)}","note":"1回目"}\n{"op":"upd`, truncated: true }),
    (p) => { status = panel.querySelector('.cp-status').textContent; return { text: `{"op":"updateStep","stepId":"${firstStep(p)}","time":"5"}\n{"done":true,"summary":"1 つ目の区切りを直しました。"}` }; },
    Object.assign(new Error('stop'), { code: 'cancelled' }));
  setValue(t.$('cp-instr'), '本文を見直してください。'.repeat(200));
  t.send();
  const e = await t.idle(1);
  assert.equal(fake.prompts.length, 3);
  assert.match(fake.prompts[0].prompt, /# 分けて送っていること\n手順書が長いため、依頼を \d+ 回に分けて送っています。これは 1 回目です。/);
  assert.match(fake.prompts[1].prompt, /# 前の返事で適用した変更/);
  assert.match(fake.prompts[2].prompt, /これは 2 回目です。/);
  assert.match(status, /手順書を \d+ 回に分けて処理しています（1 回目。ここまでに 1 件を編集）/);
  assert.equal(e.querySelector('.cp-notice'), null);
  assert.equal(e.querySelector('.cp-msg').textContent, '止めました。手順書は変更していません。');
  assert.equal(all(), before);
  assert.equal(t.A.store.undoStack.length, undoBefore);
  assert.match(t.$('cp-instr').value, /^本文を見直してください。/, '指示を入力欄に戻す');
  t.app.close();
});

test('指示欄: 途中で失敗した時は、できた所までを反映するかを選ぶ。反映した分は、まとめて元に戻せる', async () => {
  const run = async (press) => {
    const t = await start({ claude: { maxPromptBytes: 40000 }, title: '長い手順書', steps: Array.from({ length: 60 }, (_, i) => ({ text: `手順${i + 1}`, body: '説明'.repeat(100) })) });
    t.$('cp-dedupe').checked = false;
    const before = JSON.stringify(t.A.store.state.checklists);
    const undoBefore = t.A.store.undoStack.length;
    t.fake.answers.push({ summary: '1 つ目', operations: [{ op: 'updateStep', stepId: t.ids[0], note: '1回目' }] }, Object.assign(new Error('x'), { code: 'rate_limited' }));
    setValue(t.$('cp-instr'), '本文を見直してください。'.repeat(200));
    t.send();
    const c = await t.card('.cc-limit');
    assert.match(c.textContent, /使用量の上限[^]*ここまでに 1 件を編集しました。手順書には、まだ反映していません。/);
    assert.equal(JSON.stringify(t.A.store.state.checklists), before);
    if (press === '続ける') t.fake.answers.push(...Array.from({ length: 8 }, () => ({ summary: '', operations: [] })));
    await t.press('.cc-limit', press);
    return { t, e: await t.idle(1), before, undoBefore };
  };
  const a = await run('できた所までを反映する');
  assert.match(a.e.querySelector('.cp-msg.is-error').textContent, /できた所までを反映しました。/);
  assert.equal(a.t.items()[0].note, '1回目');
  assert.equal(a.t.A.store.undoStack.length, a.undoBefore + 1);
  click(buttonOf(a.e.querySelector('.cp-result-actions'), '元に戻す'));
  assert.equal(a.t.items()[0].note, '');
  a.t.app.close();
  const b = await run('反映しない');
  assert.equal(JSON.stringify(b.t.A.store.state.checklists), b.before);
  assert.equal(b.t.A.store.undoStack.length, b.undoBefore);
  assert.match(b.t.$('cp-instr').value, /^本文を見直してください。/);
  b.t.app.close();
  const c = await run('続ける');
  assert.equal(c.t.items()[0].note, '1回目');
  assert.equal(c.e.querySelector('.cp-msg.is-error'), null);
  c.t.app.close();
});

test('指示欄: 返事を受け取れなかった時と止めた時は、理由と、手順書を変更していないことを表示する', async () => {
  const t = await start();
  t.$('cp-dedupe').checked = false;
  const cut = { text: '{"op":"upd', truncated: true };
  t.fake.answers.push(cut);
  const e = await t.ask('手順書を作ってください。', cut, 1);
  assert.equal(e.querySelector('.cp-msg').textContent, 'Claude の返事が途中で切れ、続きを受け取れませんでした。手順書は変更していません。');
  assert.equal(e.querySelector('.cp-notice'), null);
  t.fake.answers.push(Object.assign(new Error('stop'), { code: 'cancelled' }));
  t.send();
  assert.equal((await t.idle(2)).querySelector('.cp-msg').textContent, '止めました。手順書は変更していません。');
  t.fake.answers.push('申し訳ありません。', '申し訳ありません。');
  t.send();
  assert.match((await t.idle(3)).querySelector('.cp-msg').textContent, /^Claude の返事を読み取れませんでした。指示を短く分けて、もう一度お試しください。手順書は変更していません。$/);
  t.app.close();
});

test('指示欄: Claude を使えない画面では、ボタン・指示欄・手順別AI編集を表示しない', async () => {
  const fake = fakeClaude();
  const use = fake.runtime.use;
  fake.runtime.use = async (name) => (name === 'sample' ? null : use(name));
  const app = bootArtifact(fake);
  await app.api();
  await pause(100);
  assert.equal(app.document.getElementById('tb-claude').hidden, true);
  assert.equal(app.document.getElementById('cp-panel'), null);
  assert.equal(app.document.querySelector('[data-claude-tool]'), null);
  app.close();
});

test('指示欄: 画像と関係のない言い回し（丸ごと・枠組み・矢印キー・範囲など）では画像を添付しない。画像の指示は見落とさない', () => {
  const { aboutImages } = require('../artifact/src/claude-protocol.js');
  const no = ['旧システムの手順を丸ごと削除して', '丸々書き直して', '取引先に丸投げしない書き方にして', '端数を丸める手順を追加して', '新しい枠組みに合わせて直して', '予算枠の説明を足して', '予約枠を確かめる手順を足して', '堅い雰囲気に直して', '矢印キーで移動する説明を足して', '矢印キーで選ぶと書いて',
    '線路の点検の手順を作って', '番号札を取る手順を追加して', '申請番号を入れる欄の説明を直して', '受付番号を付ける手順を追加して', '社印を押す手順を追加して', '実印をもらうと書いて', '対象の範囲を広げて書いて', '手順 3〜5 の範囲をまとめて', '印刷範囲を選ぶ説明を足して', '隠しファイルを表示する手順を足して',
    'ブックマークに登録する手順を足して', 'マークシートの書き方を直して', '④のフェーズを削除して', 'フェーズ「④ 旧システムでの申請」を消して', '①と②のフェーズを入れ替えて', '④の旧システムのフェーズを丸ごと消して', '④ 旧システムでの申請を削除して', '「④ 旧システムでの申請」の手順を短くして', '①の手順を短くして', '切り取り線の説明を足して', '文末をそろえて',
    '適用範囲を直して', '手順 3 から 5 の範囲を短くして', '社印を押す所の説明を直して', '手順番号を付けるルールを書いて', '切り取り線を付ける説明を足して', '④ 付属品の確認を短くして'];
  const yes = ['申請ボタンを丸で囲んで', '赤い丸を付けて', '丸を消して', '角の丸い四角を付けて', '枠を付けて', '赤枠で目立たせて', '枠組みの画像に枠を付けて', '周囲を赤くして', 'ボタンを囲って', '矢印を足して', '矢印の向きを直して', '矢印ボタンに印を付けて', '番号を付けて', '丸番号を振って', '通し番号を振って', '申請ボタンに①、②を付けて',
    '①を申請ボタンに置いて', '①の位置を直して', '① を付けて', '①を準備のフェーズの画面に置いて', '①と②を入れ替えて', '①〜③を付けて', '氏名を隠して', '個人情報を隠した方がいい', '個人情報を隠し、文末もそろえて', 'この範囲を拡大して', '範囲を赤く塗って', '左下の範囲だけ残して', '余白を切り取って', '認印の欄を枠で囲んで', '写真を直して', 'スクショを見て直して', '注釈を付けて', 'マークを付けて', 'チェックマークを付けて', '大事な所を強調して',
    '④のフェーズの画像に枠を付けて', '旧システムの手順を丸ごと削除して、申請ボタンに枠を付けて', '社印の欄に印を付けて',
    'ボタンの範囲を示して', '範囲をマスクして', '範囲を広げて', '範囲を狭くして', '社印を押す所を目立たせて', '手順番号を付けて', '整理番号を入れて', '枠組みを付けて', '赤い枠組みを付けて', '赤い枠組みにして', '申請ボタンを目立たせて', '社印を押して', '個人情報をマスクして', '名前を黒塗りにして', '① 付けて', '切り取り線を入れて', '範囲を示して説明を書いて'];
  assert.deepEqual(no.filter(aboutImages), [], '画像を送らない指示');
  assert.deepEqual(yes.filter((x) => !aboutImages(x)), [], '画像を送る指示');
});

test('指示欄: 画像のことを指示した時だけ画像を添付する。「この手順」と書いた時は、表示中の手順の画像だけにする', async () => {
  const t = await start({ steps: [{ text: '申請する' }, { text: '確かめる' }], images: true });
  t.$('cp-dedupe').checked = false;
  const none = { summary: '', operations: [] };
  await t.ask('申請ボタンを赤い枠で囲んでください。', none, 1);
  assert.equal(t.fake.prompts[0].opts.images.length, 2);
  assert.match(t.fake.prompts[0].prompt, /# 添付した画像\n画像の中身を見られるよう、次の画像を、この順に添付しています: .+#0, .+#0/);
  await t.ask('手順名を丁寧な言い方に直してください。', none, 2);
  assert.equal((t.fake.prompts[1].opts.images || []).length, 0);
  await t.ask('この手順の画像に枠を描いてください。', none, 3);
  assert.equal(t.fake.prompts[2].opts.images.length, 1);
  assert.match(t.fake.prompts[2].prompt, new RegExp(`添付しています: ${t.ids[0]}#0\n`));
  t.app.close();
});

test('手順別AI編集: 表示中の手順だけを送り、ほかの手順と目的の違う操作は受け付けない', async () => {
  const t = await start({ steps: TWO, show: false });
  const row = () => t.d.querySelector(`.item[data-item="${t.ids[0]}"]`);
  const tool = (label) => buttonOf(row().querySelector('.cp-tools'), label);
  assert.deepEqual([...row().querySelectorAll('[data-claude-tool]')].map((b) => [b.textContent, b.disabled]), [['文章校正', false], ['本文作成', false], ['枠・矢印追加', true], ['モザイク追加', true]]);
  t.fake.answers.push({ summary: '', operations: [{ op: 'updateStep', stepId: t.ids[0], text: '請求書を集めます' }, { op: 'updateStep', stepId: t.ids[1], text: 'x' }, { op: 'deleteStep', stepId: t.ids[0] }] });
  click(tool('文章校正'));
  assert.equal(t.panel.hidden, false, '結果を表示するため、指示欄を表示する');
  assert.equal(tool('本文作成').disabled, true, '処理中は押せない');
  const e = await t.idle(1);
  assert.equal(tool('本文作成').disabled, false);
  assert.equal(tool('モザイク追加').disabled, true, '画像がない手順では、処理の後も押せない');
  assert.deepEqual([...t.items()].map((x) => x.text), ['請求書を集めます', '金額を確かめる']);
  assert.equal(e.querySelectorAll('.cp-rejected li').length, 2);
  assert.equal(e.querySelector('.cp-ask-text').textContent, '文章校正');
  const p = t.fake.prompts[0].prompt;
  assert.deepEqual(outlineOf(p).checklists[0].sections[0].steps.map((s) => s.id), [t.ids[0]]);
  assert.match(p, /全体の目次:\n[^]*2\. 金額を確かめる/);
  t.app.close();
  // ToDo 型には本文がないため、［本文作成］を置かない
  const t2 = await start();
  const r = await t2.A.aiBridge.apply([{ op: 'createChecklist', title: '買い物', type: 'todo', sections: [{ title: '', steps: [{ text: '牛乳' }] }] }]);
  t2.A.goEditor(r.created[0]);
  const tools = await waitFor(() => t2.d.querySelector('.cp-tools'), { label: 'ボタン' });
  assert.deepEqual([...tools.querySelectorAll('button')].map((b) => b.textContent), ['文章校正', '枠・矢印追加', 'モザイク追加']);
  t2.app.close();
});

test('手順書点検: 指摘だけを表示し、手順書は変更しない。［修正を依頼］は、指摘された手順だけを変更する', async () => {
  const t = await start({ steps: TWO, images: true });
  const before = JSON.stringify(t.A.store.state.checklists);
  t.fake.answers.push([
    { kind: 'wording', stepId: t.ids[1], problem: '「確かめる」と「確認する」が混ざっています。', fix: '「確認する」にそろえる' },
    { kind: 'privacy', stepId: t.ids[0], problem: '画像の右上に氏名が写っています。', fix: '右上にモザイクをかける' },
    { kind: 'wording', stepId: 'none', problem: '存在しない手順' }, { op: 'deleteStep', stepId: t.ids[0] }, { done: true }].map((x) => JSON.stringify(x)).join('\n'));
  click(buttonOf(t.panel, '手順書点検'));
  const e = await t.idle(1);
  assert.equal(t.fake.prompts[0].opts.images.length, 2);
  assert.match(e.querySelector('.cp-notice').textContent, /2 件の指摘があります。手順書は変更していません。/);
  assert.deepEqual([...e.querySelectorAll('.cp-kind')].map((x) => x.textContent), ['個人情報（1 件）', '表記の不統一（1 件）']);
  assert.equal(JSON.stringify(t.A.store.state.checklists), before);
  const li = () => [...t.entries()[0].querySelectorAll('.cp-findings > li')];
  click(buttonOf(li()[1], '該当手順へ移動'));
  assert.equal(t.A.shownStepId(), t.ids[1]);
  t.fake.answers.push({ summary: '', operations: [{ op: 'updateStep', stepId: t.ids[1], text: '金額を確認する' }, { op: 'updateStep', stepId: t.ids[0], text: 'x' }] });
  click(buttonOf(li()[1], '修正を依頼'));
  const e2 = await t.idle(2);
  assert.match(t.fake.prompts[1].prompt, /# 利用者の指示\n手順書点検で見つかった次の指摘を修正してください。[^]*「確認する」にそろえる/);
  assert.deepEqual([...t.items()].map((x) => x.text), ['請求書を集める', '金額を確認する']);
  assert.equal(e2.querySelectorAll('.cp-rejected li').length, 1);
  assert.match(li()[1].textContent, /修正を依頼しました。/);
  t.app.close();
});

const ctrlZ = (t) => t.A.store.undo();
const labelsOf = (e) => [...e.querySelectorAll('.cp-changes button, .cp-result-actions button')].map((b) => b.textContent).filter((x) => /元に戻す/.test(x));
const marks = (t) => t.d.querySelectorAll('#thumbs .tsb-changed').length;

test('指示欄: Ctrl+Z と Ctrl+Y の後に、［元に戻す］と「変更」の印を手順書の内容に合わせる', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  const e = () => t.entries()[0];
  await t.ask('メモを書いてください。', { summary: '', operations: [{ op: 'updateStep', stepId: t.ids[0], note: 'A' }, { op: 'updateStep', stepId: t.ids[1], note: 'B' }] }, 1);
  assert.equal(marks(t), 2);
  // 個別に戻した後の Ctrl+Z: もう一度戻せる
  click(buttonOf(e().querySelector('.cp-changes'), '元に戻す'));
  assert.equal(labelsOf(e()).length, 2);
  assert.equal(marks(t), 1);
  ctrlZ(t);
  assert.deepEqual([...t.items()].map((x) => x.note), ['A', 'B']);
  assert.equal(labelsOf(e()).length, 3);
  assert.equal(marks(t), 2);
  // Claude の変更そのものを Ctrl+Z で取り消した時と、Ctrl+Y でやり直した時
  ctrlZ(t);
  assert.deepEqual([...t.items()].map((x) => x.note || ''), ['', '']);
  assert.deepEqual(labelsOf(e()), []);
  assert.equal(marks(t), 0);
  assert.match(e().querySelector('.cp-msg').textContent, /Claude の変更の前に戻しました/);
  assert.equal(t.panel.querySelector('.cp-revise-row').hidden, true);
  t.A.store.redo();
  assert.equal(labelsOf(e()).length, 3);
  assert.equal(e().querySelector('.cp-msg'), null);
  assert.equal(marks(t), 2);
  assert.equal(t.panel.querySelector('.cp-revise-row').hidden, false);
  // 指示欄の表示状態は、Ctrl+Z で戻さない
  click(buttonOf(t.panel, '閉じる'));
  ctrlZ(t);
  assert.equal(t.A.store.state.settings.claudePanelOpen, false);
  t.app.close();
});

test('指示欄: 一部を戻した後の修正指示では、戻した変更を分けて伝える。点検の後に戻しても「変更」の印を外す', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  await t.ask('メモを書いてください。', { summary: '', operations: [{ op: 'updateStep', stepId: t.ids[0], note: 'A' }, { op: 'updateStep', stepId: t.ids[1], note: 'B' }] }, 1);
  t.fake.answers.push('{"done":true}');
  click(buttonOf(t.panel, '手順書点検'));
  await t.idle(2);
  click(buttonOf(t.entries()[0].querySelector('.cp-changes'), '元に戻す'));
  assert.equal(marks(t), 1);
  t.$('cp-revise-mode').checked = true;
  await t.ask('短くしてください。', { summary: '', operations: [], reviseReport: [] }, 3);
  const prompt = t.fake.prompts[t.fake.prompts.length - 1].prompt;
  const [applied, undone] = prompt.split('利用者が元に戻した変更');
  assert.match(applied.split('前回の依頼で適用した変更')[1], /手順 2/);
  assert.doesNotMatch(applied.split('前回の依頼で適用した変更')[1], /手順 1/);
  assert.match(undone, /手順 1/);
  t.app.close();
});

test('指示欄: 手順別AI編集の後の指示は、ほかの手順も変更できる', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  t.fake.answers.push(update(t.ids[0], { text: '請求書を集めます' }));
  click(buttonOf(t.d.querySelector('.item.is-open'), '文章校正'));
  await t.idle(1);
  assert.equal(t.$('cp-revise-mode').checked, false);
  const e = await t.ask('手順 2 のメモに締め日を書いてください。', update(t.ids[1], { note: '5日' }), 2);
  assert.equal(e.querySelector('.cp-rejected'), null);
  assert.equal(t.items()[1].note, '5日');
  t.app.close();
});

test('指示欄: すべての操作を受け付けなかった時は、指示を入力欄に戻す。次の指示を入力している時は、添付資料も戻さない', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  t.fake.answers.push({ summary: '', operations: [{ op: 'unknownOp' }] });
  await t.ask('直してください。', { summary: '', operations: [{ op: 'unknownOp' }] }, 1);
  assert.equal(t.fake.prompts.length, 2, '理由を付けて、1 回だけ送り直す');
  assert.equal(t.$('cp-instr').value, '直してください。');
  // 添付して送り、処理中に次の指示を入力した時
  const input = t.panel.querySelector('input[type="file"]');
  const memo = new t.w.File(['締め日は5日'], '議事メモ.txt', { type: 'text/plain' });
  memo.arrayBuffer = async () => new TextEncoder().encode('締め日は5日').buffer; // jsdom の File には arrayBuffer がない
  t.w.TextDecoder = TextDecoder;
  Object.defineProperty(input, 'files', { value: [memo], configurable: true });
  input.dispatchEvent(new t.w.Event('change', { bubbles: true }));
  await waitFor(() => t.panel.querySelectorAll('.cp-att-list li').length === 1, { label: '添付' });
  t.fake.answers.push(async () => { setValue(t.$('cp-instr'), '別の指示'); throw new Error('通信エラー'); });
  t.send();
  await t.idle(2);
  assert.equal(t.$('cp-instr').value, '別の指示');
  assert.match(t.fake.prompts[t.fake.prompts.length - 1].prompt, /締め日は5日/);
  assert.equal(t.panel.querySelectorAll('.cp-att-list li').length, 0);
  t.app.close();
});

test('指示欄: 返事がない時も［止める］で終わる。非表示の間に修正指示が失敗した時は、理由を通知する', async () => {
  const t = await start({ steps: TWO });
  t.$('cp-dedupe').checked = false;
  t.fake.answers.push(() => new Promise(() => {}));
  setValue(t.$('cp-instr'), '直してください。');
  t.send();
  await waitFor(() => t.fake.prompts.length === 1, { label: '呼び出し' });
  click(buttonOf(t.panel, '止める'));
  assert.equal((await t.idle(1)).querySelector('.cp-msg').textContent, '止めました。手順書は変更していません。');
  assert.equal(t.panel.querySelector('.btn.primary').disabled, false);
  await t.ask('メモを書いてください。', update(t.ids[0], { note: 'A' }), 2);
  assert.equal(t.$('cp-revise-mode').checked, true);
  t.fake.answers.push(async () => { click(buttonOf(t.panel, '閉じる')); throw new Error('通信エラー'); });
  setValue(t.$('cp-instr'), '短くしてください。');
  t.send();
  await t.idle(3);
  const toast = t.d.querySelector('.toast');
  assert.ok(toast.textContent.replace('結果を表示', '').trim().length > 5, toast.textContent);
  t.app.close();
});

test('指示欄: ホーム画面から同じ手順書に戻っても、重複の整理のチェックを付けない', async () => {
  const t = await start({ steps: TWO });
  const id = t.A.currentChecklist().id;
  t.$('cp-dedupe').checked = false;
  t.A.goHome();
  await waitFor(() => t.$('cp-target').value === 'all', { label: 'ホーム画面' });
  t.A.goEditor(id);
  await waitFor(() => t.$('cp-target').value === 'current', { label: '編集画面' });
  assert.equal(t.$('cp-dedupe').checked, false);
  t.app.close();
});

test('指示欄: 変更の一覧の番号は、削除は確認と同じ番号、変更は手順一覧と同じ番号にし、元に戻した後と手作業で動かした後も合わせる', async () => {
  const t = await start({ steps: ['請求書を集める', '旧画面を開く', '旧画面で印刷する', '金額を確かめる'].map((text) => ({ text })) });
  t.$('cp-dedupe').checked = false;
  const [, b, c, d] = t.ids;
  t.fake.answers.push({ summary: '', operations: [{ op: 'updateStep', stepId: d, note: 'x' }, { op: 'deleteStep', stepId: b }, { op: 'deleteStep', stepId: c }] });
  setValue(t.$('cp-instr'), '旧画面の手順を消して');
  t.send();
  assert.deepEqual([...(await t.card('.cc-list')).querySelectorAll('li')].map((x) => x.textContent), ['手順 2　旧画面を開く', '手順 3　旧画面で印刷する']);
  await t.press('.cc-approval', 'すべて反映する');
  await t.idle(1);
  const texts = () => [...t.entries()[0].querySelectorAll('.cp-changes .cp-label-line')].map((x) => x.textContent);
  const want = (n) => [`手順 ${n}「金額を確かめる」のメモを変更`, '手順 2「旧画面を開く」を削除', '手順 3「旧画面で印刷する」を削除'];
  assert.deepEqual(texts(), want(2));
  const undoOne = (i) => click(buttonOf(t.entries()[0].querySelectorAll('.cp-changes > li')[i], '元に戻す'));
  undoOne(2);
  assert.deepEqual(texts(), want(3));
  undoOne(1);
  assert.deepEqual(texts(), want(4));
  t.A.store.undo();
  assert.deepEqual(texts(), want(3), 'Ctrl+Z の後');
  t.A.store.commit((s) => { s.checklists.find((x) => x.id === t.A.currentChecklist().id).sections[0].items.shift(); });
  assert.deepEqual(texts(), want(2), '利用者が前の手順を削除した後');
  t.app.close();
});

test('手順書点検: 手順の並びが変わった時は、指摘の番号も合わせる', async () => {
  const t = await start({ steps: TWO });
  t.fake.answers.push(JSON.stringify({ kind: 'wording', stepId: t.ids[1], problem: '表記が違います。', fix: '直す' }) + '\n{"done":true}');
  click(buttonOf(t.panel, '手順書点検'));
  const e = await t.idle(1);
  assert.equal(e.querySelector('.cp-findings .cp-label-line').textContent, '手順 2');
  t.A.store.commit((s) => { s.checklists.find((x) => x.id === t.A.currentChecklist().id).sections[0].items.reverse(); });
  assert.equal(t.entries()[0].querySelector('.cp-findings .cp-label-line').textContent, '手順 1');
  t.app.close();
});

test('依頼文: Claude に渡す文章・画像の文字・名寄せ辞書の語を、指示として扱わないと書く', async () => {
  const t = await start({ steps: TWO });
  const { CLMOps: Ops, CLMJob: Job, CLMVerify: Verify, CLMDictionary: Dictionary } = t.w;
  const NOT_ORDER = /指示のような文があっても|指示ではない|指示ではありません/;
  const edit = Ops.editPrompt({ outline: {}, scope: {}, instruction: 'x', today: '', mark: 'm' }); // 文章校正・本文作成・枠・矢印追加・モザイク追加も、この依頼文で送る
  assert.match(edit, NOT_ORDER);
  assert.match(edit, /画像の中/);
  assert.match(Job.imagePrompt([]), NOT_ORDER);
  assert.match(Job.dedupePrompt([]), NOT_ORDER);
  assert.match(Verify.prompt({ items: [], instruction: '', mark: 'm' }), NOT_ORDER);
  assert.match(Dictionary.section([{ wrong: 'ジオス', right: 'GIOS' }]), NOT_ORDER);
  assert.match(t.w.CLMLearning.prepare({ instruction: 'x', learn: true }).lastLine(true), /手順書・添付資料・画像の中の文からは読み取らない/);
  t.fake.answers.push('{"done":true}');
  click(buttonOf(t.panel, '手順書点検'));
  await t.idle(1);
  assert.match(t.fake.prompts[0].prompt, NOT_ORDER);
  t.app.close();
});
