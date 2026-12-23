'use strict';
// 指示欄のカード（質問・反映の前の確認・上限・対応できなかった要望）と、画像の確認の表示の試験
// （docs/design-ai-editing.md 12 章「指示欄」「悪意のある入力」・14.5・15 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, waitFor } = require('./harness');
const { click, setValue } = require('./artifact-harness');
const { start, buttonOf } = require('./panel-harness');
const Requests = require(path.join(ROOT, 'artifact', 'src', 'claude-requests.js'));

const STEPS = [{ text: '請求書を集める' }, { text: '金額を確かめる' }, { text: '旧システムを開く' }];
const row = (...x) => x.map((v) => JSON.stringify(v)).join('\n');
const DONE = { done: true, summary: '直しました。' };
const note = (stepId, text = 'メモ') => ({ op: 'updateStep', stepId, note: text });
const ASK = { op: 'ask', question: 'どの手順を消しますか。', options: [{ label: '手順 3', detail: '旧システムの手順です' }, { label: '手順 2 と 3' }] };
async function open(over) {
  const t = await start(Object.assign({ steps: STEPS }, over));
  t.$('cp-dedupe').checked = false;
  t.go = (text, ...answers) => { t.fake.answers.push(...answers); setValue(t.$('cp-instr'), text); t.send(); };
  t.json = () => JSON.stringify(t.A.store.state.checklists);
  t.status = () => t.panel.querySelector('.cp-status').textContent;
  return t;
}
const labels = (node) => [...node.querySelectorAll('.cp-acts button')].map((b) => b.textContent);

test('質問のカード: 選択肢で答えると、答えを入れて送り、履歴に残す。待つ間は入力の部分を隠し、手順書は編集できる', async () => {
  const t = await open();
  t.go('古い手順を消して', row(ASK), row(note(t.ids[0]), DONE));
  const c = await t.card('.cc-question');
  assert.match(c.textContent, /編集の前に確認したいことがあります/);
  assert.deepEqual(labels(c), ['回答して編集を始める', 'おまかせで編集する']);
  assert.equal(c.querySelector('input[value="0"]').checked, true);
  assert.equal(t.panel.classList.contains('is-busy'), true);
  assert.equal(t.status(), '回答を待っています止める');
  assert.equal(t.d.querySelector('.modal-overlay'), null, '窓を開かず、手順書の編集を妨げない');
  t.A.store.commit((s) => { s.checklists.find((x) => x.id === t.A.currentChecklist().id).sections[0].items[1].note = '利用者の編集'; });
  assert.equal(t.panel.contains(c), true);
  c.querySelector('input[value="1"]').checked = true;
  click(buttonOf(c, '回答して編集を始める'));
  const e = await t.idle(1);
  assert.match(t.fake.prompts[1].prompt, /質問: どの手順を消しますか。\n回答: 手順 2 と 3/);
  assert.equal(e.querySelector('.cp-answer').textContent, '回答: 手順 2 と 3');
  assert.equal(e.querySelector('.cc-question'), null);
  assert.deepEqual([...t.items()].map((x) => x.note || ''), ['メモ', '利用者の編集', '']);
  assert.equal(t.panel.classList.contains('is-busy'), false);
  t.app.close();
});

test('質問のカード: 最初の返事の形に誤りがあっても、書き直しの返事で質問でき、回答に合わせて編集する', async () => {
  const t = await open();
  t.go('古い手順を消して', '古い手順を削除します。', row(ASK), row({ op: 'deleteStep', stepId: t.ids[2] }, DONE));
  const c = await t.card('.cc-question');
  assert.equal(t.fake.prompts.length, 2);
  assert.match(t.fake.prompts[1].prompt, /"op":"ask"/);
  click(c.querySelector('input[type="radio"]'));
  click(buttonOf(c, '回答して編集を始める'));
  await t.press('.cc-approval', 'すべて反映する');
  await t.idle(1);
  assert.doesNotMatch(t.fake.prompts[2].prompt, /"op":"ask"/);
  assert.equal(t.items().length, 2);
  t.app.close();
});

test('質問のカード: ほかの答えは、空なら送らない。おまかせと［止める］も使える', async () => {
  const t = await open();
  t.go('古い手順を消して', row(ASK), row(note(t.ids[0]), DONE));
  const c = await t.card('.cc-question');
  const free = c.querySelector('input[type="text"]');
  free.focus();
  assert.equal(c.querySelector('input[value="0"]').checked, true, 'フォーカスだけでは、選んだ答えを変えない');
  free.dispatchEvent(new t.w.Event('pointerdown', { bubbles: true }));
  assert.equal(c.querySelector('input[value="free"]').checked, true);
  click(buttonOf(c, '回答して編集を始める'));
  assert.equal(c.querySelector('.cp-errors').textContent, '答えを入力してください。');
  assert.ok(c.querySelector('.cp-acts').contains(c.querySelector('.cp-errors')), '下端に残すボタンの行の中に書く');
  assert.equal(t.fake.prompts.length, 1);
  free.value = '手順 1 だけ';
  free.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal((await t.idle(1)).querySelector('.cp-answer').textContent, '回答: 手順 1 だけ');
  t.$('cp-revise-mode').checked = false;
  t.go('古い手順を消して', row(ASK), row(note(t.ids[1]), DONE));
  await t.press('.cc-question', 'おまかせで編集する');
  assert.equal((await t.idle(2)).querySelector('.cp-answer').textContent, '回答: おまかせ');
  t.$('cp-revise-mode').checked = false;
  const before = t.json();
  t.go('古い手順を消して', row(ASK));
  await t.card('.cc-question');
  click(buttonOf(t.panel, '止める'));
  const e = await t.idle(3);
  assert.equal(e.querySelector('.cp-msg').textContent, '止めました。手順書は変更していません。');
  assert.equal(e.querySelector('.cc-card'), null);
  assert.equal(t.json(), before);
  assert.equal(t.$('cp-instr').value, '古い手順を消して');
  t.app.close();
});

test('確認のカード: 削除の件数と一覧を示す。変更箇所を表示し、答えるまで手順書を変えない', async () => {
  const t = await open();
  const before = t.json();
  const depth = t.A.store.undoStack.length;
  t.go('旧システムの手順を消して', row({ op: 'deleteStep', stepId: t.ids[2] }, note(t.ids[0]), DONE));
  const c = await t.card('.cc-approval');
  assert.equal(c.querySelector('.cc-delete').textContent, '手順を 1 件削除');
  assert.match(c.textContent, /・メモを 1 件変更します。/);
  assert.equal(c.querySelector('.cc-list').textContent, '手順 3　旧システムを開く');
  assert.deepEqual(labels(c), ['すべて反映する', '削除以外を反映する', '反映しない']);
  click(buttonOf(c, '1 件の変更を表示'));
  assert.match(c.querySelector('.cc-more').textContent, /メモ/);
  assert.ok(buttonOf(c, '変更を閉じる'));
  assert.equal(t.json(), before);
  assert.match(t.status(), /確認を待っています/);
  click(buttonOf(c, '削除以外を反映する'));
  const e = await t.idle(1);
  assert.equal(t.items().length, 3);
  assert.equal(t.items()[0].note, 'メモ');
  assert.match(e.querySelector('.cp-extra').textContent, /削除 1 件は反映していません。/);
  assert.match(e.querySelector('.cp-summary').textContent, /^編集案の要約（削除は反映していません）: 直しました。/);
  assert.equal(t.A.store.undoStack.length, depth + 1, '1 つの指示は、Ctrl+Z の 1 回で戻る');
  t.A.store.undo();
  assert.equal(t.json(), before);
  t.app.close();
});

test('確認のカード: 反映しないと、手順書は変わらず、指示を入力欄に戻す。削除だけの時は［削除以外を反映する］を押せない', async () => {
  const t = await open();
  const before = t.json();
  t.go('旧システムの手順を消して', row({ op: 'deleteStep', stepId: t.ids[2] }, DONE));
  const c = await t.card('.cc-approval');
  assert.equal(buttonOf(c, '削除以外を反映する').disabled, true);
  assert.match(c.textContent, /変更はすべて削除に関わるため/);
  click(buttonOf(c, '反映しない'));
  const e = await t.idle(1);
  assert.equal(e.querySelector('.cp-msg').textContent, '反映しませんでした。手順書は、指示を送る前のままです。');
  assert.equal(t.json(), before);
  assert.equal(t.$('cp-instr').value, '旧システムの手順を消して');
  t.app.close();
});

test('確認のカード: 指示欄を閉じている時は通知し、［表示］でカードを見せる', async () => {
  const t = await open();
  t.go('旧システムの手順を消して', async () => { click(buttonOf(t.panel, '閉じる')); return row({ op: 'deleteStep', stepId: t.ids[2] }, DONE); });
  await t.card('.cc-approval');
  const toast = await waitFor(() => [...t.d.querySelectorAll('.toast')].find((x) => /Claude の編集を反映する前に、確認が必要です。/.test(x.textContent)), { label: '通知' });
  // 通知が消えた後も、答えるまで［Claudeに指示する］に印を残し、「Claudeで編集」のボタンの説明に理由を書く
  const mark = () => { const b = t.d.getElementById('tb-claude'); return [b.querySelector('.tb-wait') && b.querySelector('.tb-wait').textContent, b.getAttribute('aria-label')]; };
  const tools = () => [...t.d.querySelectorAll('[data-claude-tool]')];
  assert.deepEqual(mark(), ['確認待ち', 'Claudeに指示する（確認待ち）']);
  assert.ok(tools().length && tools().every((b) => b.disabled && b.title === '指示欄で反映の前の確認に答え、処理が終わるまで使えません。'), tools().map((b) => b.title).join());
  click(buttonOf(toast, '表示'));
  assert.equal(t.panel.hidden, false);
  assert.equal(toast.isConnected, false);
  click(buttonOf(t.panel, '閉じる'));
  const again = [...t.d.querySelectorAll('.toast')].pop();
  click(t.d.getElementById('tb-claude'));
  assert.equal(again.isConnected, false, '指示欄を開いた時は、通知を消す');
  assert.equal(t.d.activeElement.classList.contains('cc-approval'), true);
  await t.press('.cc-approval', 'すべて反映する');
  await t.idle(1);
  assert.equal(t.items().length, 2);
  assert.deepEqual(mark(), [null, 'Claudeに指示する']);
  assert.match(tools()[0].title, /誤字脱字/);
  // 質問の時の印。止めると消える
  t.go('消して', row(ASK));
  await t.card('.cc-question');
  assert.equal(mark()[0], '回答待ち');
  click(buttonOf(t.panel, '止める'));
  await t.idle(2);
  assert.equal(mark()[0], null);
  t.app.close();
});

test('処理の状況: 経過した時間と動く印を表示し、回答を待つ間は止める', async () => {
  const t = await open();
  let seen = '';
  // 遅い計算機でも同じ結果になるように、決めた時間で確かめず、秒数が増えるまで待つ
  t.go('消して', async () => { seen = await waitFor(() => /[1-9]\d* 秒/.test(t.status()) && t.status(), { timeout: 15000, label: '経過の秒数' }); return row(ASK); });
  await waitFor(() => t.panel.querySelector('.cp-log .cc-question'), { timeout: 20000, label: '質問のカード' });
  assert.match(seen, /^Claude が手順書を編集しています…[1-9]\d* 秒止める$/);
  assert.ok(t.panel.querySelector('.cp-status .cp-spin'));
  assert.equal(t.panel.querySelector('.cp-status').classList.contains('is-waiting'), true);
  assert.equal(t.panel.querySelector('.cp-time').textContent, '');
  click(buttonOf(t.panel, '止める'));
  await t.idle(1);
  t.app.close();
});

test('確認のカード: 消える中身と、元に戻せることを書く。長い一覧は、続きの件数をボタンに書く。手順書ごと削除した時も［元に戻す］で戻る', async () => {
  const t = await open({ steps: Array.from({ length: 9 }, (_, i) => ({ text: `作業 ${i + 1}`, note: i ? '' : 'メモあり', body: i ? '' : '<p>本文</p>' })), images: true });
  t.go('消して', row(...t.ids.slice(0, 8).map((stepId) => ({ op: 'deleteStep', stepId })), DONE));
  const c = await t.card('.cc-approval');
  const shown = () => [...c.querySelectorAll('.cc-list li')].filter((x) => !x.hidden).map((x) => x.textContent);
  assert.equal(shown()[0], '手順 1　作業 1（画像 1 枚・メモ・本文あり）');
  assert.equal(shown()[1], '手順 2　作業 2（画像 1 枚）');
  assert.equal(shown().length, 5);
  click(buttonOf(c, 'ほか 3 件も表示'));
  assert.equal(shown().length, 8);
  assert.match(c.textContent, /反映した後も、アプリを閉じるまでは［元に戻す］で戻せます。/);
  await t.press('.cc-approval', '反映しない');
  await t.idle(1);
  // 移した画像は、消える物に書かない。空にした手順は、元の手順の内容で書く
  t.$('cp-revise-mode').checked = false;
  t.go('空にして', row({ op: 'updateStep', stepId: t.ids[1], text: '' }, { op: 'moveImage', imageId: `${t.ids[1]}#0`, toStepId: t.ids[2] }, DONE));
  const m = await t.card('.cc-approval');
  assert.equal(m.querySelector('.cc-list').textContent, '手順 2　作業 2（文字がすべて消え、空の手順が残ります。画像はほかの手順に残ります）');
  await t.press('.cc-approval', 'すべて反映する');
  const done = await t.idle(2);
  assert.match(done.querySelector('.cp-changes').textContent, /手順 2「作業 2」の手順の内容を変更/);
  assert.doesNotMatch(done.textContent, /手順 2「」/);
  t.A.store.undo();
  const r = await t.A.aiBridge.apply([{ op: 'createChecklist', title: '別の手順書', sections: [{ title: '準備', steps: [{ text: 'い' }, { text: 'ろ' }] }] }]);
  const before = t.json();
  t.$('cp-target').value = 'all';
  t.go('別の手順書を消して', row({ op: 'deleteChecklist', checklistId: r.created[0] }, DONE));
  const d = await t.card('.cc-approval');
  assert.equal(d.querySelector('.cc-delete').textContent, '手順書を 1 冊削除');
  assert.match(d.textContent, /別の手順書（手順 2 件）/);
  assert.doesNotMatch(d.textContent, /削除する手順(?!書)/, '手順書の中の手順を、二重に書かない');
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(3);
  assert.equal(e.querySelector('.cp-notice').textContent, 'Claude が 1 件を変更しました。');
  assert.notEqual(t.json(), before);
  click(buttonOf(e, '元に戻す'));
  assert.equal(t.json(), before);
  t.app.close();
});

// 開いている手順書のほかに、もう 1 冊（手順は「申請書を開く」「押印する」）を作る
async function twoLists() {
  const t = await open();
  const r = await t.A.aiBridge.apply([{ op: 'createChecklist', title: '旧・出張申請', sections: [{ title: '準備', steps: [{ text: '申請書を開く' }, { text: '押印する' }] }] }]);
  t.first = t.A.store.state.checklists.find((c) => c.id !== r.created[0]).id;
  t.other = r.created[0];
  t.otherIds = t.A.store.state.checklists.find((c) => c.id === t.other).sections[0].items.map((x) => x.id);
  t.firstTitle = t.A.store.state.checklists.find((c) => c.id === t.first).title;
  t.show = async (id) => { // 指示欄は、画面の切り替えの後の知らせ（clm:view）で合わせるため、それを待つ
    let shown = false;
    const see = () => { shown = ((t.A.currentChecklist() || {}).id || null) === id; };
    t.d.addEventListener('clm:view', see);
    t.w.__clmApp.goEditor(id);
    await waitFor(() => shown, { label: '画面の切り替え' });
    t.d.removeEventListener('clm:view', see);
  };
  t.toasts = () => [...t.d.querySelectorAll('.toast')].map((x) => x.textContent).join('/');
  return t;
}
const heads = (node) => [...node.querySelectorAll('.cp-diff-head')].map((x) => x.textContent);

test('手順書の題: 対象が「すべての手順書」の時は、確認・質問・上限・結果・通知に、どの手順書かを書く', async () => {
  const t = await twoLists();
  t.$('cp-target').value = 'all';
  t.go('古い手順を消して', row({ op: 'ask', question: 'どれですか。', options: [{ label: 'A' }, { label: 'B' }] }), row({ op: 'deleteStep', stepId: t.otherIds[0] }, note(t.otherIds[1]), note(t.ids[1]), DONE));
  const q = await t.card('.cc-question');
  assert.match(t.fake.prompts[0].prompt, /どの手順書の手順か分かるように/);
  assert.equal(q.querySelector('.cp-target-note').textContent, '対象: すべての手順書');
  click(buttonOf(t.panel, '閉じる'));
  assert.match(t.toasts(), /Claude から質問があります。回答すると、編集を始めます。（対象: すべての手順書）/);
  click(t.$('tb-claude'));
  await t.press('.cc-question', 'おまかせで編集する');
  const c = await t.card('.cc-approval');
  assert.equal(c.querySelector('.cc-list').textContent, '「旧・出張申請」の手順 1　申請書を開く');
  click(buttonOf(c, '2 件の変更を表示'));
  assert.deepEqual(heads(c), ['「旧・出張申請」の手順 2「押印する」のメモ', `「${t.firstTitle}」の手順 2「金額を確かめる」のメモ`]);
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(1);
  assert.ok([...e.querySelectorAll('.cp-label-line')].every((x) => /^「.+」の手順/.test(x.textContent)));
  t.$('cp-target').value = 'all';
  t.$('cp-revise-mode').checked = false;
  t.go('メモを書いて', row(note(t.otherIds[1], 'あ')), Object.assign(new Error('x'), { code: 'rate_limited' }), Object.assign(new Error('x'), { code: 'rate_limited' }));
  const l = await t.card('.cc-limit');
  assert.equal(l.querySelector('.cp-target-note').textContent, '対象: すべての手順書');
  t.app.close();
});

test('手順書の題: 1 冊を対象にした時は、別の手順書を開いている間だけ書く', async () => {
  const t = await twoLists();
  t.go('直して', row({ op: 'deleteStep', stepId: t.ids[2] }, note(t.ids[0]), DONE));
  const c = await t.card('.cc-approval');
  const line = () => c.querySelector('.cc-list').textContent;
  assert.equal(line(), '手順 3　旧システムを開く');
  await t.show(t.other);
  assert.equal(line(), `「${t.firstTitle}」の手順 3　旧システムを開く`);
  click(buttonOf(c, '1 件の変更を表示'));
  assert.deepEqual(heads(c), [`「${t.firstTitle}」の手順 1「請求書を集める」のメモ`]);
  click(buttonOf(t.panel, '閉じる'));
  assert.ok(t.toasts().includes(`（対象: ${t.firstTitle}）`));
  await t.show(t.first);
  assert.equal(line(), '手順 3　旧システムを開く');
  assert.deepEqual(heads(c), ['手順 1「請求書を集める」のメモ']);
  await t.show(t.other);
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(1);
  assert.match(t.toasts(), /Claude が 2 件を変更しました。（対象: /);
  const note2 = () => { const x = t.panel.querySelector('.cp-result .cp-target-note'); return x && x.textContent; };
  assert.equal(note2(), `対象: ${t.firstTitle}`);
  const rows = () => [...t.panel.querySelectorAll('.cp-label-line')].map((x) => x.textContent);
  assert.deepEqual(rows(), [`「${t.firstTitle}」の手順 3「旧システムを開く」を削除`, `「${t.firstTitle}」の手順 1「請求書を集める」のメモを変更`], '一覧の 1 件ずつにも題を書く');
  await t.show(t.first);
  assert.equal(note2(), null);
  assert.deepEqual(rows(), ['手順 3「旧システムを開く」を削除', '手順 1「請求書を集める」のメモを変更']);
  // 手順別AI編集の対象にも、手順書の題を書く
  t.fake.answers.push(row(DONE));
  click(t.d.querySelector('[data-claude-tool="proof"]'));
  assert.match((await t.idle(2)).querySelector('.cp-ask').textContent, new RegExp(`対象: 「${t.firstTitle}」の手順 1「請求書を集める」`));
  t.app.close();
});

test('手順書の題: 利用者が別の手順書へ移した手順には、移った先の題を付ける（確認のカード・変更の一覧・変更箇所・受け付けなかった操作）', async () => {
  const t = await twoLists();
  const move = (id) => { t.A.store.commit((s) => { const [from, to] = [t.first, t.other].map((x) => s.checklists.find((c) => c.id === x).sections[0].items); to.push(from.splice(from.findIndex((x) => x.id === id), 1)[0]); }); t.d.dispatchEvent(new t.w.CustomEvent('clm:view')); };
  const at = (id) => { const { items } = t.A.store.state.checklists.find((c) => c.id === t.other).sections[0]; return `「${t.A.store.state.checklists.find((c) => c.id === t.other).title}」の手順 ${items.findIndex((x) => x.id === id) + 1}`; };
  t.go('直して', row(note(t.ids[0]), note(t.ids[1]), { op: 'deleteStep', stepId: t.ids[2] }, DONE));
  const c = await t.card('.cc-approval');
  move(t.ids[2]);
  assert.equal(c.querySelector('.cc-list').textContent, `${at(t.ids[2])}　旧システムを開く`, '確認のカード');
  click(buttonOf(c, '2 件の変更を表示'));
  move(t.ids[1]);
  assert.deepEqual(heads(c), ['手順 1「請求書を集める」のメモ', `${at(t.ids[1])}「金額を確かめる」のメモ`]);
  t.A.store.commit((s) => { s.checklists.find((x) => x.id === t.other).sections[0].items.find((x) => x.id === t.ids[1]).note = '利用者'; });
  await t.press('.cc-approval', 'すべて反映する');
  await t.idle(1);
  assert.match(t.panel.querySelector('.cp-rejected').textContent, new RegExp(`${at(t.ids[1])}「金額を確かめる」のメモを変更: Claude に送った後に編集された`));
  move(t.ids[0]);
  const rows = () => [...t.panel.querySelectorAll('.cp-label-line')].map((x) => x.textContent);
  assert.ok(rows().includes(`${at(t.ids[0])}「請求書を集める」のメモを変更`), rows().join(' / '));
  click([...t.panel.querySelectorAll('.cp-changes > li')].find((x) => /請求書を集める/.test(x.textContent)).querySelector('button'));
  assert.ok(heads(t.panel).includes(`${at(t.ids[0])}「請求書を集める」のメモ`), heads(t.panel).join(' / '));
  await t.show(t.other);
  assert.ok(rows().some((x) => /^手順 \d+「請求書を集める」のメモを変更$/.test(x)), '移った先の手順書を開いている間は、題を書かない');
  t.app.close();
});

test('結果: 待つ間に利用者が変えた手順を反映しなかったことを、結果の上に書く', async () => {
  const t = await open();
  t.go('消して', row({ op: 'deleteStep', stepId: t.ids[2] }, note(t.ids[0]), note(t.ids[1]), DONE));
  await t.card('.cc-approval');
  t.A.store.commit((s) => { s.checklists.find((x) => x.id === t.A.currentChecklist().id).sections[0].items[0].note = '利用者'; });
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(1);
  assert.equal(e.querySelector('.cp-skipped').textContent, 'Claude に送った後に手順書が編集されたため、変更 1 件は反映していません。手順と理由は、下の「受け付けなかった操作」に表示しています。');
  assert.ok(e.querySelector('.cp-skipped').compareDocumentPosition(e.querySelector('.cp-changes')) & t.w.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.match(e.querySelector('.cp-notice').textContent, /2 件を変更/);
  t.app.close();
});

test('手順書の題: 1 冊を対象にした時は、「受け付けなかった操作」にも、別の手順書かホーム画面を開いている間だけ書く。番号は今の並びに合わせる', async () => {
  const t = await twoLists();
  t.go('直して', row(note(t.ids[0]), note(t.ids[1]), { op: 'mergeSteps', stepId: t.ids[2], intoStepId: t.ids[2] }, { op: 'deleteStep', stepId: t.ids[2] }, DONE));
  await t.card('.cc-approval');
  t.A.store.commit((s) => { s.checklists.find((x) => x.id === t.first).sections[0].items[1].note = '利用者'; });
  await t.show(t.other); // 反映する時に、別の手順書を開いている
  await t.press('.cc-approval', 'すべて反映する');
  await t.idle(1);
  const rows = () => [...t.panel.querySelectorAll('.cp-rejected li')].map((x) => x.textContent);
  const why = 'のメモを変更: Claude に送った後に編集されたため、反映しませんでした。';
  const same = '手順の統合: 同じ手順どうしは統合できません';
  assert.deepEqual(rows(), [same, `「${t.firstTitle}」の手順 2「金額を確かめる」${why}`]);
  await t.show(t.first);
  assert.deepEqual(rows(), [same, `手順 2「金額を確かめる」${why}`], '元の手順書に戻ると、題を消す');
  t.A.store.commit((s) => { const x = s.checklists.find((y) => y.id === t.first).sections[0]; x.items.push(x.items.shift()); });
  t.d.dispatchEvent(new t.w.CustomEvent('clm:view'));
  assert.equal(rows()[1], `手順 1「金額を確かめる」${why}`);
  await t.show(null); // ホーム画面
  assert.equal(rows()[1], `「${t.firstTitle}」の手順 1「金額を確かめる」${why}`);
  t.app.close();
});

test('対応できなかった要望: カードと記録に残し、代わりの方法を同じ対象の新しい指示として送る。記録は 1 件ずつもすべても消せる', async () => {
  const t = await open();
  const cannot = { op: 'cannot', request: '操作の動画を入れる', reason: '動画を扱えないため', alternative: '画像を順に並べます' };
  t.go('動画を入れて', row(note(t.ids[0]), cannot, DONE));
  const e = await t.idle(1);
  const c = e.querySelector('.cc-cannot');
  assert.match(c.textContent, /操作の動画を入れる理由: 動画を扱えないため代わりの方法: 画像を順に並べます/);
  t.fake.answers.push(row(note(t.ids[1], '並べた'), DONE));
  click(buttonOf(c, '代わりの方法で依頼'));
  await t.idle(2);
  assert.match(t.fake.prompts[1].prompt, /代わりの方法: 画像を順に並べます/);
  assert.doesNotMatch(t.fake.prompts[1].prompt, /学習した内容を|"learn/);
  assert.match(t.entries()[0].querySelector('.cc-cannot').textContent, /代わりの方法で依頼しました。/);
  assert.equal(t.items()[1].note, '並べた');
  // 記録の一覧
  click(buttonOf(t.panel, '対応できなかった要望'));
  const dlg = t.d.querySelector('.cr-dialog');
  assert.match(dlg.textContent, /記録を読み込んでいます/, '押した時に、すぐ開く');
  await waitFor(() => dlg.querySelector('li'), { label: '一覧' });
  assert.match(dlg.textContent, /操作の動画を入れる月次締め　2/);
  assert.equal(dlg.querySelectorAll('li').length, 1);
  click(buttonOf(dlg, 'すべて消す'));
  assert.match(dlg.textContent, /記録 1 件をすべて消します。/);
  click(buttonOf(dlg, '消さない'));
  assert.equal(dlg.querySelectorAll('li').length, 1);
  click(buttonOf(dlg, 'この記録を消す'));
  await waitFor(() => /記録はありません。/.test(dlg.textContent), { label: '削除' });
  click(buttonOf(dlg, '閉じる'));
  assert.equal(t.d.querySelector('.cr-dialog'), null);
  t.app.close();
});

test('対応できなかった要望の記録: 100 件までで、古い順に除く', async () => {
  const saved = {};
  const api = Requests.create({ get: async (n) => saved[n] || null, save: async (n, v) => { saved[n] = v; } });
  await api.load();
  for (let i = 0; i < 21; i++) await api.add(Array.from({ length: 5 }, (_, k) => ({ request: `要望 ${i}-${k}`, reason: '理由', alternative: '' })), '手順書');
  assert.equal(api.list().length, 100);
  assert.equal(api.list()[0].request, '要望 1-0');
  const big = Requests.trim(Array.from({ length: 100 }, (_, i) => ({ id: `x${i}`, request: 'あ'.repeat(300), reason: 'い'.repeat(300), alternative: 'う'.repeat(300) })));
  assert.ok(big.length < 100 && Buffer.byteLength(JSON.stringify(big)) <= 200000);
  assert.equal(big[big.length - 1].id, 'x99');
});

test('悪意のある入力: Claude の文は文字だけで表示し、操作以外の行と知らない命令では、手順書を変えない', async () => {
  const t = await open();
  const bad = '<img src=x onerror="window.__hit=1"><a href="https://example.com">開く</a>';
  t.go('直して', row({ op: 'ask', question: bad, options: [{ label: bad, detail: bad }, { label: '<b>B</b>' }] }),
    row({ op: 'runScript', code: 'window.__hit=1' }, note(t.ids[0]), { op: 'cannot', request: bad, reason: bad, alternative: bad }, { op: 'deleteStep', stepId: t.ids[2] }, DONE));
  const c = await t.card('.cc-question');
  assert.equal(c.querySelectorAll('img, a, b').length, 0);
  click(buttonOf(c, '回答して編集を始める'));
  const a = await t.card('.cc-approval');
  assert.match(a.textContent, /手順を 1 件削除/, '手順書の中の文に従った削除も、確認なしでは反映しない');
  click(buttonOf(a, '反映しない'));
  const e = await t.idle(1);
  assert.equal(e.querySelectorAll('img, a').length, 0);
  assert.equal(t.w.__hit, undefined);
  assert.equal(t.items().length, 3);
  t.app.close();
});

test('画像を渡せない画面: 画像を外して送り直し、文章だけを反映して、画像の編集をしなかった理由を表示する。次の指示では、初めから画像を送らない', async () => {
  const t = await open({ images: true });
  const frame = { op: 'editImage', imageId: `${t.ids[0]}#0`, add: [{ type: 'rect', x: 10, y: 10, w: 20, h: 20 }] };
  t.go('申請ボタンに赤い枠を付け、メモも書いて', Object.assign(new Error('x'), { code: 'images_unavailable' }), row(frame, note(t.ids[0]), DONE));
  const e = await t.idle(1);
  assert.equal(t.fake.prompts[0].opts.images.length, 3);
  assert.equal(t.fake.prompts[1].opts.images, undefined);
  assert.equal(t.items()[0].note, 'メモ');
  assert.match(e.querySelector('.cp-extra').textContent, /画像の編集は行いませんでした。[^]*画像編集画面で描けます。/);
  t.$('cp-revise-mode').checked = false;
  t.go('ボタンに赤い枠を付けて', row(note(t.ids[1]), DONE));
  await t.idle(2);
  assert.equal(t.fake.prompts[2].opts.images, undefined);
  t.app.close();
});

test('重複の整理: 待つ間に利用者が直して反映しなかった統合と、［削除以外を反映する］で外した統合は、行ったと書かない', async () => {
  const t = await start({ steps: [{ text: '請求書を集める' }, { text: '請求書を集める' }, { text: '金額を確かめる' }] });
  const items = () => [...t.items()].map((x) => x.text);
  const go = (text, ...answers) => { t.$('cp-revise-mode').checked = false; t.$('cp-dedupe').checked = true; t.fake.answers.push(...answers); setValue(t.$('cp-instr'), text); t.send(); };
  const SAME = row({ g: 1, same: true }, { done: true });
  const was = JSON.stringify(t.A.store.state.checklists);
  // 質問を待つ間に、統合される手順を直す
  go('メモを書いて', SAME, row(ASK), row(note(t.ids[2]), DONE));
  await t.card('.cc-question');
  t.A.store.commit((s) => { s.checklists.find((x) => x.id === t.A.currentChecklist().id).sections[0].items[1].text = '利用者が直した'; });
  await t.press('.cc-question', '回答して編集を始める');
  const a = await t.idle(1);
  assert.deepEqual(items(), ['請求書を集める', '利用者が直した', '金額を確かめる']);
  assert.match(a.querySelector('.cp-summary').textContent, /手順を 0 件統合しました。このほかの 1 件は、反映していません。/);
  assert.match(a.querySelector('.cp-skipped').textContent, /変更 1 件は反映していません。/);
  assert.match(a.querySelector('.cp-rejected').textContent, /手順 2「.*」を手順 1「請求書を集める」へ統合.*: Claude に送った後に編集されたため、反映しませんでした。/);
  assert.match(a.querySelector('.cp-notice').textContent, /1 件を変更/);
  // 削除以外を反映する
  t.A.store.commit((s) => { s.checklists = JSON.parse(was); });
  go('メモを書いて', SAME, row(note(t.ids[2]), DONE));
  await t.press('.cc-approval', '削除以外を反映する');
  const b = await t.idle(2);
  assert.equal(items().length, 3);
  assert.match(b.querySelector('.cp-summary').textContent, /手順を 0 件統合しました。このほかの 1 件は、反映していません。\n編集案の要約（削除は反映していません）: 直しました。/);
  // すべて反映する、反映しない
  t.A.store.commit((s) => { s.checklists = JSON.parse(was); });
  go('メモを書いて', SAME, row(note(t.ids[2]), DONE));
  await t.press('.cc-approval', '反映しない');
  const c = await t.idle(3);
  assert.doesNotMatch(c.textContent, /重複の整理:|編集案の要約/);
  go('メモを書いて', SAME, row(note(t.ids[2]), DONE));
  await t.press('.cc-approval', 'すべて反映する');
  assert.match((await t.idle(4)).querySelector('.cp-summary').textContent, /手順を 1 件統合しました。\n直しました。/);
  t.app.close();
});

test('確認のカード: どの手順も、今の手順一覧の番号で書く。待つ間に並びが変わった時は書き直し、反映した後の一覧は反映した後の番号にする', async () => {
  const t = await open({ steps: [...STEPS, { text: '印刷する' }, { text: '保管する' }] });
  const [a, b, c1, d, e1] = t.ids;
  const sid = t.A.currentChecklist().sections[0].id;
  t.go('直して', row({ op: 'deleteStep', stepId: b }, note(e1), { op: 'updateStep', stepId: d, text: '印刷して綴じる' }, { op: 'addStep', sectionId: sid, text: '確認印をもらう' }, { op: 'addSection', title: '後片付け', ref: 'x' },
    { op: 'moveStep', stepId: c1, sectionId: sid }, DONE));
  const c = await t.card('.cc-approval');
  const list = () => [...c.querySelectorAll('.cc-list li')].map((x) => x.textContent);
  assert.deepEqual(list(), ['手順 2　金額を確かめる']);
  click([...c.querySelectorAll('button')].find((x) => /件の変更を表示/.test(x.textContent)));
  assert.deepEqual(heads(c), ['手順 5「保管する」のメモ', '手順 4「印刷する」の手順の内容', '新しい手順「確認印をもらう」の手順の内容', 'フェーズ「後片付け」を追加', '手順 3「旧システムを開く」の位置']);
  assert.match(c.textContent, /手順の位置を変更します。/);
  // 待つ間に、利用者が手順 1 を削除した
  const cid = t.A.currentChecklist().id;
  const change = async (fn) => { t.A.store.commit((s) => fn(s.checklists.find((x) => x.id === cid).sections[0])); t.d.dispatchEvent(new t.w.CustomEvent('clm:view')); };
  await change((s) => { s.items = s.items.filter((x) => x.id !== a); });
  assert.deepEqual(list(), ['手順 1　金額を確かめる']);
  assert.deepEqual(heads(c).slice(0, 2), ['手順 4「保管する」のメモ', '手順 3「印刷する」の手順の内容']);
  // 削除する手順を、利用者が先に削除した
  await change((s) => { s.items = s.items.filter((x) => x.id !== b); });
  assert.deepEqual(list(), ['削除された手順　金額を確かめる']);
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(1);
  const rows = [...e.querySelectorAll('.cp-label-line')].map((x) => x.textContent);
  const now = t.A.currentChecklist().sections[0].items.map((x) => x.id);
  assert.ok(rows.includes(`手順 ${now.indexOf(e1) + 1}「保管する」のメモを変更`), rows.join('／'));
  assert.ok(rows.includes(`手順 ${now.indexOf(d) + 1}「印刷して綴じる」の手順の内容を変更`), rows.join('／'));
  assert.ok(rows.some((x) => /^手順 \d+「確認印をもらう」を追加$/.test(x)), rows.join('／'));
  t.app.close();
});

test('確認のカード: 統合先も今の番号で書く。手順書の題は切らず、削除をやめた時の文は「冊」で書く', async () => {
  const t = await twoLists();
  const long = '本社と各支店で使う出張旅費精算システムの申請と承認の手順書';
  const r = await t.A.aiBridge.apply(['（東京支店）', '（大阪支店）'].map((x) => ({ op: 'createChecklist', title: long + x, sections: [{ title: '準備', steps: [{ text: '申請書を開く' }, { text: '押印する' }] }] })));
  const [p, q] = r.created.map((id) => t.A.store.state.checklists.find((c) => c.id === id).sections[0].items.map((x) => x.id));
  t.$('cp-target').value = 'all';
  t.go('直して', row({ op: 'deleteStep', stepId: p[0] }, { op: 'mergeSteps', stepId: q[1], intoStepId: q[0] }, note(p[1]), note(t.ids[0]), DONE));
  const c = await t.card('.cc-approval');
  // 手順書の並びの順に書く（後で作った手順書が先）
  assert.deepEqual([...c.querySelectorAll('.cc-list li')].map((x) => x.textContent).sort(), [`「${long}（大阪支店）」の手順 2　押印する（手順 1 へ統合）`, `「${long}（東京支店）」の手順 1　申請書を開く`]);
  click([...c.querySelectorAll('button')].find((x) => /件の変更を表示/.test(x.textContent)));
  assert.ok(heads(c).includes(`「${long}（東京支店）」の手順 2「押印する」のメモ`), heads(c).join('／'));
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(1);
  const rows = [...e.querySelectorAll('.cp-label-line')].map((x) => x.textContent);
  assert.ok(rows.includes(`「${long}（東京支店）」の手順 1「押印する」のメモを変更`), '切ると同じになる題は、結果でも切らない');
  t.$('cp-target').value = 'all';
  t.$('cp-revise-mode').checked = false;
  t.go('消して', row({ op: 'deleteChecklist', checklistId: r.created[0] }, note(t.ids[1]), DONE));
  await t.press('.cc-approval', '削除以外を反映する');
  assert.deepEqual([...(await t.idle(2)).querySelectorAll('.cp-extra')].map((x) => x.textContent), ['削除 1 冊は反映していません。']);
  t.app.close();
});

test('確認のカード: フェーズごと削除する時は、フェーズも削除の一覧に入れる。フェーズの追加・名前の変更・移動は、変更として書く', async () => {
  const t = await open();
  const cid = t.A.currentChecklist().id;
  t.A.store.commit((s) => { const x = s.checklists.find((y) => y.id === cid); x.sections.push({ id: 'old', title: '④ 旧システム', items: [{ id: 'z1', text: '旧画面を開く', images: [] }, { id: 'z2', text: '印刷する', images: [] }] }, { id: 'last', title: '保管', items: [{ id: 'z3', text: 'しまう', images: [] }] }, { id: 'empty', title: '空', items: [] }); });
  const del = [{ op: 'deleteStep', stepId: 'z1' }, { op: 'deleteStep', stepId: 'z2' }, { op: 'deleteSection', sectionId: 'old' }];
  t.go('④のフェーズを丸ごと消して', row(...del, note(t.ids[0]), { op: 'addSection', title: '後片付け' }, { op: 'renameSection', sectionId: 'last', title: '保管する' }, { op: 'moveSection', sectionId: 'last' }, { op: 'deleteSection', sectionId: 'empty' }, DONE));
  const c = await t.card('.cc-approval');
  assert.match(c.textContent, /手順を 2 件削除・フェーズを 1 件削除・メモを 1 件変更・フェーズ名を 1 件変更・フェーズを 1 件追加・フェーズを 1 件移動・空のフェーズを 1 件削除します。/);
  assert.doesNotMatch(c.textContent, /手順を移して空になった/, '初めから空のフェーズには書かない');
  assert.equal(c.querySelector('.cc-delete').textContent, '手順を 2 件削除・フェーズを 1 件削除');
  assert.ok([...c.querySelectorAll('b')].some((x) => x.textContent === '削除する手順とフェーズ'));
  assert.deepEqual([...c.querySelectorAll('.cc-list li')].map((x) => x.textContent), ['フェーズ「④ 旧システム」', '手順 4　旧画面を開く', '手順 5　印刷する']);
  click(buttonOf(c, '4 件の変更を表示'));
  const units = [...c.querySelectorAll('.cc-unit')].map((x) => x.textContent);
  assert.equal(units.length, 4, units.join('／'));
  assert.ok(units.includes('フェーズ「後片付け」を追加') && units.includes('フェーズ「空」を削除'), units.join('／'));
  assert.ok(units.some((x) => /^フェーズ「保管」のフェーズ名変更前保管変更後保管する/.test(x) && /の位置先頭へ移動します。/.test(x)), units.join('／'));
  assert.doesNotMatch(units.join(), /旧システム/, '削除の一覧に出したフェーズは、もう一度書かない');
  await t.press('.cc-approval', 'すべて反映する');
  const e = await t.idle(1);
  assert.match(e.querySelector('.cp-notice').textContent, /7 件を変更/, '削除 3 件と変更 4 件');
  const li = [...e.querySelectorAll('.cp-changes > li')].find((x) => /旧システム/.test(x.textContent));
  click(buttonOf(li, '変更箇所を表示'));
  const open2 = [...t.panel.querySelectorAll('.cp-changes > li')].find((x) => /旧システム/.test(x.textContent));
  assert.ok(heads(open2).includes('フェーズ「④ 旧システム」を削除'), heads(open2).join('／'));
  assert.doesNotMatch(open2.textContent, /（削除）のフェーズ名/);
  t.app.close();
});

test('確認のカード: 手順を移して空になったフェーズを消す時は、［削除以外を反映する］でも削除することを書く', async () => {
  const t = await open();
  const cid = t.A.currentChecklist().id;
  const sections = () => t.A.store.state.checklists.find((x) => x.id === cid).sections;
  t.A.store.commit((s) => { s.checklists.find((y) => y.id === cid).sections.push({ id: 'old', title: '旧', items: [{ id: 'z1', text: '旧画面を開く', images: [] }] }); });
  const move = [{ op: 'moveStep', stepId: 'z1', sectionId: sections()[0].id }, { op: 'deleteSection', sectionId: 'old' }];
  const line = '手順を移して空になったフェーズは、［削除以外を反映する］でも削除します。';
  t.go('まとめて', row(...move, { op: 'deleteStep', stepId: t.ids[2] }, DONE));
  const c = await t.card('.cc-approval');
  assert.ok([...c.querySelectorAll('.cp-note')].some((x) => x.textContent === line), c.textContent);
  assert.match(c.textContent, /手順を 1 件削除・手順を 1 件移動・フェーズを 1 件削除します。/, 'フェーズの削除が 1 か所だけの時は「空の」を付けない');
  await t.press('.cc-approval', '削除以外を反映する');
  await t.idle(1);
  assert.equal(sections().some((x) => x.id === 'old'), false, '書いたとおりに、フェーズは消える');
  assert.ok(sections()[0].items.some((x) => x.id === t.ids[2]) && sections()[0].items.some((x) => x.id === 'z1'));
  t.app.close();
});

test('手順書の題: 待つ間に別の手順書へ移した手順を削除・統合した結果にも、番号と同じ手順書の題を付ける', async () => {
  for (const [op, tail] of [[(t) => ({ op: 'deleteStep', stepId: t.ids[2] }), () => 'を削除'], [(t) => ({ op: 'mergeSteps', stepId: t.ids[2], intoStepId: t.ids[0] }), (t, title) => `を${title(t.first)}手順 1「請求書を集める」へ統合`]]) {
    const t = await twoLists();
    const book = (id) => t.A.store.state.checklists.find((c) => c.id === id);
    const title = (id) => `「${book(id).title}」の`;
    t.go('直して', row(op(t), note(t.ids[1]), DONE));
    const c = await t.card('.cc-approval');
    t.A.store.commit((s) => { const [from, to] = [t.first, t.other].map((x) => s.checklists.find((y) => y.id === x).sections[0].items); to.unshift(from.splice(from.findIndex((x) => x.id === t.ids[2]), 1)[0]); });
    t.d.dispatchEvent(new t.w.CustomEvent('clm:view'));
    assert.ok(c.querySelector('.cc-list').textContent.startsWith(`${title(t.other)}手順 1　旧システムを開く`), c.querySelector('.cc-list').textContent);
    await t.press('.cc-approval', 'すべて反映する');
    await t.idle(1);
    const rows = () => [...t.panel.querySelectorAll('.cp-label-line')].map((x) => x.textContent);
    const want = `${title(t.other)}手順 1「旧システムを開く」${tail(t, title)}`;
    assert.ok(rows().some((x) => x === want || x === want.replace(`を${title(t.first)}`, 'を')), `${want} ← ${rows().join(' / ')}`);
    await t.show(t.other);
    assert.ok(rows().some((x) => x.startsWith('手順 1「旧システムを開く」')), rows().join(' / '));
    t.app.close();
  }
});

test('手順別AI編集: 対象の手順の番号も、並びが変わった時に今の番号に書き直す', async () => {
  const t = await open();
  t.fake.answers.push(row(note(t.ids[0], '読みやすいメモ'), DONE));
  click(t.d.querySelector('[data-claude-tool="proof"]'));
  await t.idle(1);
  const target = () => t.panel.querySelector('.cp-ask .cp-note').textContent;
  assert.match(target(), /の手順 1「請求書を集める」$/);
  const cid = t.A.currentChecklist().id;
  t.A.store.commit((s) => { const x = s.checklists.find((y) => y.id === cid).sections[0]; x.items.push(x.items.shift()); });
  t.d.dispatchEvent(new t.w.CustomEvent('clm:view'));
  assert.match(target(), /の手順 3「請求書を集める」$/);
  t.app.close();
});
