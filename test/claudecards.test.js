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
  const toast = await waitFor(() => [...t.d.querySelectorAll('.toast')].find((x) => /確認が必要です。/.test(x.textContent)), { label: '通知' });
  click(buttonOf(toast, '表示'));
  assert.equal(t.panel.hidden, false);
  assert.equal(t.d.activeElement.classList.contains('cc-approval'), true);
  await t.press('.cc-approval', 'すべて反映する');
  await t.idle(1);
  assert.equal(t.items().length, 2);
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
  const dlg = await waitFor(() => t.d.querySelector('.cr-dialog'), { label: '一覧' });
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
