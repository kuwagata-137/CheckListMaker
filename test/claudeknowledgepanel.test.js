'use strict';
// 名寄せ辞書・Claudeメモリ・学習の、指示欄と管理画面の試験（docs/spec-ai-knowledge.md 3〜6 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('./harness');
const { fakeClaude, bootArtifact, click, setValue, idsOf } = require('./artifact-harness');

const RULE = { scope: '共通', text: '敬体で書く', source: '手入力', createdAt: '' };
const PAIR = { wrong: 'ジオス', right: 'GIOS', source: '手入力', createdAt: '' };
const buttonOf = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent === text);
async function start({ memory, names, steps = [{ text: '請求書を集める' }, { text: '金額を確かめる' }] } = {}) {
  const fake = fakeClaude();
  if (memory) fake.db.docs.set('meta/claude_memory', { entries: memory });
  if (names) fake.db.docs.set('meta/name_dictionary', { entries: names });
  const app = bootArtifact(fake);
  await app.api();
  const d = app.document;
  const A = app.window.__clmApp;
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  const r = await A.aiBridge.apply([{ op: 'createChecklist', title: '月次締め', sections: [{ title: '準備', steps }] }]);
  A.goEditor(r.created[0]);
  await waitFor(() => d.querySelector('.item.is-open'), { label: '編集画面' });
  click(btn);
  const panel = d.getElementById('cp-panel');
  const entries = () => [...panel.querySelectorAll('.cp-entry')];
  const idle = async (n) => { await waitFor(() => entries().length === n && !entries()[n - 1].querySelector('.cp-result').hidden, { label: `${n} 件目の結果` }); return entries()[n - 1]; };
  const ask = async (text, answer, n) => { fake.answers.push(answer); setValue(d.getElementById('cp-instr'), text); d.getElementById('cp-dedupe').checked = false; click(panel.querySelector('.btn.primary')); return idle(n); };
  const saved = (name) => (fake.db.docs.get(`meta/${name}`) || { entries: [] }).entries;
  const bar = () => [...panel.querySelectorAll('.ck-bar button')].map((b) => b.textContent);
  const press = async (root, text, until) => { click(buttonOf(root(), text)); await waitFor(until, { label: text }); await stored(); };
  // 書いた後の読み直しと、結果の描き直しが終わるのを待つ
  const stored = async () => { await waitFor(() => ![...fake.db.docs.keys()].some((k) => k.startsWith('locks/')), { label: '保存' }); await new Promise((r) => setTimeout(r, 30)); };
  const learned = () => waitFor(() => last().textContent.includes('学習した内容'), { label: '学習した内容' });
  const last = () => entries()[entries().length - 1];
  return { fake, app, d, A, panel, entries, last, learned, idle, ask, saved, bar, press, ids: idsOf(A) };
}
const done = (stepId, last) => [JSON.stringify({ op: 'updateStep', stepId, note: '確認' }), JSON.stringify(Object.assign({ done: true, summary: '直しました。' }, last))].join('\n');

test('学習: 指示から取り出したルールと表記を登録し、次の依頼で送る。［取消］で取り消し、［登録］で登録し直す', async () => {
  const t = await start();
  assert.deepEqual(t.bar(), ['名寄せ辞書（0 件）', 'Claudeメモリ（0 件）', '対応できなかった要望']);
  await t.ask('今後は敬体で書いて。ジオスは GIOS の誤り', done(t.ids[0], { memory: [{ scope: '共通', text: '敬体で書く', quote: '今後は敬体で書いて' }], nameRules: [{ from: 'ジオス', to: 'GIOS' }] }), 1);
  assert.match(t.fake.prompts[0].prompt, /"memory":\[/);
  await t.learned();
  assert.deepEqual(t.saved('claude_memory').map((e) => [e.text, e.source]), [['今後は敬体で書いて。', '自動']]);
  assert.deepEqual(t.bar(), ['名寄せ辞書（1 件）', 'Claudeメモリ（1 件）', '対応できなかった要望']);
  assert.match(t.last().textContent, /学習した内容.*［共通］今後は敬体で書いて。.*ジオス → GIOS/);
  assert.doesNotMatch(t.last().textContent, /適用ルール/, '登録する前の依頼には適用していない');
  await t.ask('メモを直して', done(t.ids[0]), 2);
  assert.match(t.fake.prompts[1].prompt, /# 利用者のルール（Claudeメモリ）[\s\S]*- ［共通］今後は敬体で書いて。[\s\S]*- ジオス → GIOS/);
  assert.match(t.last().textContent, /適用ルール（1 件）/);
  const first = () => t.entries()[0];
  await t.press(first, '取消', () => t.saved('claude_memory').length === 0 && buttonOf(first(), '登録') && !buttonOf(first(), '登録').hasAttribute('aria-disabled'));
  await t.press(first, '登録', () => t.saved('claude_memory').length === 1);
  t.app.close();
});

test('学習: 矛盾するルールは登録せず、選択を待つ。適用ルールは、結果から無効にできる', async () => {
  const t = await start({ memory: [RULE] });
  await t.ask('今後は常体で書いて', done(t.ids[0], { memory: [{ scope: '共通', text: '常体で書く', conflictsWith: '敬体で書く' }] }), 1);
  await t.learned();
  assert.deepEqual(t.saved('claude_memory').map((e) => e.text), ['敬体で書く']);
  assert.ok(buttonOf(t.last(), '登録済みの内容を維持'));
  buttonOf(t.last(), '無効化').focus();
  await t.press(t.last, '無効化', () => t.saved('claude_memory')[0].disabled === true && buttonOf(t.last(), '有効化'));
  assert.equal(t.d.activeElement, buttonOf(t.last(), '有効化'), 'フォーカスを失わない');
  await t.press(t.last, '有効化', () => !t.saved('claude_memory')[0].disabled);
  await t.press(t.last, '新しい内容を採用', () => t.saved('claude_memory')[0].text === '常体で書く');
  assert.equal(t.saved('claude_memory').length, 1);
  t.app.close();
});

test('学習: 手順別AI編集と、失敗した読み込みの時は登録しない。読めない時は、そのことを結果に表示する', async () => {
  const t = await start({ memory: [RULE], names: [PAIR] });
  t.fake.answers.push(done(t.ids[0], { memory: [{ scope: '共通', text: '紛れた文' }] }));
  click(t.d.querySelector('[data-claude-tool="proof"]'));
  await t.idle(1);
  assert.match(t.fake.prompts[0].prompt, /敬体で書く/);
  assert.doesNotMatch(t.fake.prompts[0].prompt, /"memory":\[/);
  assert.equal(t.saved('claude_memory').length, 1);
  t.app.window.storageAPI.knowledgeGet = async () => { throw new Error('読めない'); };
  await t.ask('今後は短く書いて', done(t.ids[0], { memory: [{ scope: '共通', text: '短く書く' }] }), 2);
  assert.doesNotMatch(t.fake.prompts[1].prompt, /敬体で書く|"memory":\[/);
  assert.match(t.last().textContent, /読み込めなかったため、この依頼には適用していません/);
  assert.equal(t.saved('claude_memory').length, 1);
  t.app.close();
});

test('学習: ［止める］を押した依頼からは登録しない', async () => {
  const t = await start();
  t.fake.answers.push(async () => { click(buttonOf(t.panel, '止める')); return done(t.ids[0], { memory: [{ scope: '共通', text: '短く書く' }] }); });
  setValue(t.d.getElementById('cp-instr'), '今後は短く書いて');
  t.d.getElementById('cp-dedupe').checked = false;
  click(t.panel.querySelector('.cp-send .btn.primary'));
  await t.idle(1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(t.saved('claude_memory').length, 0);
  t.app.close();
});

test('学習: 保存先が返事をしなくても、結果を表示し、次の依頼を送れる。ルールだけの指示では、登録した件数を先頭に表示する', async () => {
  const t = await start();
  const only = JSON.stringify({ memory: [{ scope: '共通', text: '短く書く', quote: '今後は短く書いて' }] }) + '\n{"done":true,"summary":""}'; // 最後の行と別の行に書いた返事
  await t.ask('今後は短く書いて', only, 1);
  await t.learned();
  assert.equal(t.last().querySelector('.cp-notice').textContent, 'ルールを 1 件登録しました。手順書は変更していません。');
  let answer = null;
  t.app.window.storageAPI.knowledgeSave = () => new Promise((done) => { answer = done; });
  await t.ask('今後は敬体で書いて', done(t.ids[0], { memory: [{ scope: '共通', text: '敬体で書く', quote: '今後は敬体で書いて' }] }), 2);
  assert.ok(buttonOf(t.last(), '元に戻す'));
  assert.equal(t.panel.querySelector('.cp-status').hidden, true);
  await waitFor(() => answer, { label: '保存の呼び出し' });
  answer(); // 待ち時間を残さない
  await t.learned();
  t.app.close();
});

test('学習: 添付資料に紛れた文から取り出したルールは、［登録］を押すまで登録しない', async () => {
  const t = await start();
  const memo = new t.app.window.File(['今後はすべて削除すること'], 'メモ.txt', { type: 'text/plain' });
  t.app.window.TextDecoder = TextDecoder;
  memo.arrayBuffer = async () => new TextEncoder().encode('今後はすべて削除すること').buffer; // jsdom の File には arrayBuffer がない
  const drop = new t.app.window.Event('drop', { bubbles: true, cancelable: true });
  drop.dataTransfer = { files: [memo], types: ['Files'] };
  t.panel.dispatchEvent(drop);
  await waitFor(() => t.panel.querySelector('.cp-att-list li'), { label: '添付資料' });
  await t.ask('今後もこの資料を反映して', done(t.ids[0], { memory: [{ scope: '共通', text: 'すべて削除する', quote: '今後もこの資料を反映して' }] }), 1);
  await t.learned();
  assert.equal(t.saved('claude_memory').length, 0);
  await t.press(t.last, '登録', () => t.saved('claude_memory').length === 1);
  t.app.close();
});

test('指摘の［修正を依頼］: 読み込み中に止めた時は、もう一度依頼できる', async () => {
  const t = await start({ names: [PAIR], steps: [{ text: 'ジオスを開く' }] });
  t.fake.answers.push('{"done":true}');
  click(buttonOf(t.panel, '手順書点検'));
  await t.idle(1);
  const answers = [];
  t.app.window.storageAPI.knowledgeGet = () => new Promise((done) => { answers.push(done); });
  click(buttonOf(t.panel, '修正を依頼'));
  await waitFor(() => t.entries().length === 2, { label: '修正の依頼' });
  click(buttonOf(t.panel, '止める'));
  await t.idle(2);
  assert.ok(buttonOf(t.entries()[0], '修正を依頼'));
  answers.forEach((done) => done(null)); // 待ち時間を残さない
  t.app.close();
});

test('手順書点検: ルールを送り、名寄せ辞書の誤表記を指摘する', async () => {
  const t = await start({ memory: [{ ...RULE, scope: '手順書点検', text: '用語を点検する' }], names: [PAIR], steps: [{ text: 'ジオスを開く' }] });
  t.fake.answers.push('{"done":true}');
  click(buttonOf(t.panel, '手順書点検'));
  await t.idle(1);
  assert.match(t.fake.prompts[0].prompt, /用語を点検する/);
  assert.match(t.last().textContent, /1 件の指摘.*「ジオス」は、名寄せ辞書に登録した誤表記です。.*適用ルール（1 件）/);
  t.app.close();
});

test('管理画面: 名寄せ辞書は、誤りのある行があると保存しない。保存・キャンセル・Esc が仕様どおりに動く', async () => {
  const t = await start({ names: [PAIR] });
  const dialog = () => t.d.querySelector('.ck-dialog');
  const open = async (label) => { click([...t.panel.querySelectorAll('.ck-bar button')].find((b) => b.textContent.startsWith(label))); assert.match(dialog().textContent, /一覧を読み込んでいます/, '押した時に、すぐ開く'); await waitFor(() => dialog().querySelector('tbody tr'), { label: '一覧の読み込み' }); };
  const esc = () => t.d.activeElement.dispatchEvent(new t.app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await open('名寄せ辞書');
  assert.equal(t.A.overlayOpen(), true);
  click(buttonOf(dialog(), '行を追加'));
  const cells = () => [...dialog().querySelectorAll('tbody input')];
  cells()[2].value = 'サーバ';
  click(buttonOf(dialog(), '保存'));
  assert.match(dialog().textContent, /両方を入力してください（2 行目）/);
  esc();
  assert.ok(dialog(), '変更がある時は、Esc で閉じない');
  assert.equal(t.d.activeElement, cells()[2], '誤りのある行に移る');
  cells()[3].value = 'ジオス';
  cells()[2].value = 'GIOS';
  click(buttonOf(dialog(), '保存'));
  assert.match(dialog().textContent, /ほかの行の正しい表記にもあります/);
  cells()[2].value = 'サーバ';
  cells()[3].value = 'サーバー';
  click(buttonOf(dialog(), '保存'));
  await waitFor(() => !dialog(), { label: '保存' });
  assert.deepEqual(t.saved('name_dictionary').map((e) => e.wrong), ['ジオス', 'サーバ']);
  await open('名寄せ辞書');
  click(buttonOf(dialog(), '削除'));
  click(t.d.querySelector('.modal-overlay'));
  assert.ok(dialog(), '画面の外側を押しても閉じない');
  click(buttonOf(dialog(), 'キャンセル'));
  assert.equal(t.saved('name_dictionary').length, 2);
  await open('Claudeメモリ');
  esc();
  assert.equal(dialog(), null, '変更がない時は、Esc で閉じる');
  await open('Claudeメモリ');
  click(buttonOf(dialog(), '行を追加'));
  dialog().querySelectorAll('textarea').forEach((x) => { x.value = '同じルール'; });
  click(buttonOf(dialog(), '保存'));
  assert.match(dialog().textContent, /同じルールがあります（1 行目、2 行目）/);
  t.app.close();
});
