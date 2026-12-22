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
  const press = async (root, text, until) => { click(buttonOf(root(), text)); await waitFor(until, { label: text }); };
  const last = () => entries()[entries().length - 1];
  return { fake, app, d, A, panel, entries, last, idle, ask, saved, bar, press, ids: idsOf(A) };
}
const done = (stepId, last) => [JSON.stringify({ op: 'updateStep', stepId, note: '確認' }), JSON.stringify(Object.assign({ done: true, summary: '直しました。' }, last))].join('\n');

test('学習: 指示から取り出したルールと表記を登録し、次の依頼で送る。［取消］で取り消し、［登録］で登録し直す', async () => {
  const t = await start();
  assert.deepEqual(t.bar(), ['名寄せ辞書（0 件）', 'Claudeメモリ（0 件）']);
  await t.ask('今後は敬体で書いて。ジオスは GIOS の誤り', done(t.ids[0], { memory: [{ scope: '共通', text: '敬体で書く' }], nameRules: [{ from: 'ジオス', to: 'GIOS' }] }), 1);
  assert.match(t.fake.prompts[0].prompt, /"memory":\[/);
  assert.deepEqual(t.saved('claude_memory').map((e) => [e.text, e.source]), [['敬体で書く', '自動']]);
  assert.deepEqual(t.bar(), ['名寄せ辞書（1 件）', 'Claudeメモリ（1 件）']);
  assert.match(t.last().textContent, /学習した内容.*［共通］敬体で書く.*ジオス → GIOS/);
  assert.doesNotMatch(t.last().textContent, /適用ルール/, '登録する前の依頼には適用していない');
  await t.ask('メモを直して', done(t.ids[0]), 2);
  assert.match(t.fake.prompts[1].prompt, /# 利用者のルール（Claudeメモリ）[\s\S]*- ［共通］敬体で書く[\s\S]*- ジオス → GIOS/);
  assert.match(t.last().textContent, /適用ルール（1 件）/);
  const first = () => t.entries()[0];
  await t.press(first, '取消', () => t.saved('claude_memory').length === 0 && buttonOf(first(), '登録') && !buttonOf(first(), '登録').disabled);
  await t.press(first, '登録', () => t.saved('claude_memory').length === 1);
  t.app.close();
});

test('学習: 矛盾するルールは登録せず、選択を待つ。適用ルールは、結果から無効にできる', async () => {
  const t = await start({ memory: [RULE] });
  await t.ask('今後は常体で書いて', done(t.ids[0], { memory: [{ scope: '共通', text: '常体で書く', conflictsWith: '敬体で書く' }] }), 1);
  assert.deepEqual(t.saved('claude_memory').map((e) => e.text), ['敬体で書く']);
  assert.ok(buttonOf(t.last(), '登録済みの内容を維持'));
  await t.press(t.last, '無効化', () => t.saved('claude_memory')[0].disabled === true);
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
  assert.equal(t.saved('claude_memory').length, 0);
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
  const open = async (label) => { click([...t.panel.querySelectorAll('.ck-bar button')].find((b) => b.textContent.startsWith(label))); await waitFor(dialog, { label: '管理画面' }); };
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
  t.app.close();
});
