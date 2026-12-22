'use strict';
// 名寄せ辞書・Claudeメモリ・学習の、画面に依存しない処理の試験（docs/spec-ai-knowledge.md）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const src = (name) => require(path.join(ROOT, 'artifact', 'src', name));
const Memory = src('claude-memory.js');
const Dictionary = src('claude-dictionary.js');
const Learning = src('claude-learning.js');
const Knowledge = src('claude-knowledge.js');
const Review = src('claude-review.js');

const NAMES = [{ wrong: 'ジオス', right: 'GIOS' }, { wrong: 'GEOS', right: 'GIOS' }, { wrong: 'サーバ', right: 'サーバー' }];
const rule = (scope, text, more) => Object.assign({ scope, text }, more);
// 保存先。fail に 'get'・'save' を入れると失敗する
function store(memory = [], names = []) {
  const db = { claude_memory: { entries: memory }, name_dictionary: { entries: names }, fail: '' };
  const k = Knowledge.create({
    get: async (name) => { if (db.fail === 'get') throw new Error('読めない'); return JSON.parse(JSON.stringify(db[name])); },
    save: async (name, record) => { if (db.fail === 'save') throw new Error('書けない'); await new Promise((r) => setTimeout(r, 2)); db[name] = JSON.parse(JSON.stringify(record)); },
    now: () => '2026-12-22T00:00:00.000Z',
  });
  return { db, k, texts: () => db.claude_memory.entries.map((e) => `${e.scope}:${e.text}`), pairs: () => db.name_dictionary.entries.map((e) => `${e.wrong}>${e.right}`) };
}

test('名寄せ辞書: 誤表記を正しい表記に置き換える。英数字の語の一部と、正しい表記の一部は対象にしない', () => {
  const r = Dictionary.replace('ジオスと geos と GEOSYSTEM と GIOS。サーバとサーバー', NAMES);
  assert.equal(r.text, 'GIOSと GIOS と GEOSYSTEM と GIOS。サーバーとサーバー');
  assert.deepEqual(r.fixes, [{ from: 'ジオス', to: 'GIOS' }, { from: 'geos', to: 'GIOS' }, { from: 'サーバ', to: 'サーバー' }]);
  assert.equal(Dictionary.replace('そのまま', []).text, 'そのまま');
  assert.equal(Dictionary.replace('a.b と axb', [{ wrong: 'a.b', right: 'c' }]).text, 'c と axb', '記号を正規表現として扱わない');
  // 大文字と小文字だけが違う組、置き換えた後の語が別の誤表記になる組
  assert.equal(Dictionary.replace('gios と GIOS', [{ wrong: 'gios', right: 'GIOS' }]).text, 'GIOS と GIOS');
  assert.equal(Dictionary.replace('甲', [{ wrong: '甲', right: '乙' }, { wrong: '乙', right: '丙' }]).text, '乙');
});

test('名寄せ辞書: 空の行・同じ語の行・重複した誤表記を除き、送る量の上限では、依頼に関係する行を優先する', () => {
  assert.deepEqual(Dictionary.clean([{ wrong: ' ', right: 'x' }, { wrong: 'a', right: 'a' }, { wrong: 'A', right: 'x' }, { wrong: 'a', right: 'y' }, null]).map((e) => e.right), ['x']);
  const many = Array.from({ length: 100 }, (_, i) => ({ wrong: `誤表記${i}番`, right: `正表記${i}番` }));
  const s = Dictionary.section(many, { text: '誤表記99番を使う', maxBytes: 200 });
  assert.match(s, /誤表記99番 → 正表記99番/);
  assert.ok(s.split('\n').filter((l) => l.startsWith('- ')).length < 10);
  assert.equal(Dictionary.section([], {}), '');
});

test('Claudeメモリ: 適用範囲に合う有効なルールだけを送る。矛盾の相手は、行の書き方が違っても見つける', () => {
  const list = [rule('共通', '敬体で書く'), rule('手順書編集', '短く書く'), rule('手順書点検', '用語を点検'), rule('画像編集', '枠は赤'), rule('共通', '無効の行', { disabled: true }), rule('不明', '範囲が不明')];
  assert.deepEqual(Memory.active(list, Learning.scopesOf(['updateStep'])).map((e) => e.text), ['敬体で書く', '短く書く', '範囲が不明']);
  assert.deepEqual(Memory.active(list, Learning.scopesOf(['editImage'])).map((e) => e.text), ['敬体で書く', '枠は赤', '範囲が不明']);
  assert.deepEqual(Memory.active(list, Learning.scopesOf(null)).length, 4);
  assert.equal(Memory.section([], false), '');
  assert.equal(Memory.conflictOf(list, { text: '常体で書く', conflictsWith: '- ［共通］敬体で書く' }).text, '敬体で書く');
  assert.equal(Memory.conflictOf(list, { text: '常体で書く', conflictsWith: '無効の行' }), null);
  assert.equal(Memory.conflictOf(list, { text: '常体で書く' }), null);
});

test('学習: 添付資料だけを置き換え、指示内容は変えない。学習しない依頼と 2 回目以降には、学習の説明を入れない', () => {
  const files = [{ name: 'a.txt', text: 'ジオスの資料' }, { name: 'b.png', image: {} }];
  const p = Learning.prepare({ memory: [rule('共通', '敬体で書く')], names: NAMES, instruction: '「ジオス」を「GIOS」に直す', files, learn: true, revise: true });
  assert.equal(p.files[0].text, 'GIOSの資料');
  assert.equal(files[0].text, 'ジオスの資料', '元の添付資料は変えない');
  assert.deepEqual(p.fixes, [{ from: 'ジオス', to: 'GIOS' }]);
  assert.match(p.section, /敬体で書く[\s\S]*ジオス → GIOS/);
  assert.match(p.lastLine(true), /"memory"[\s\S]*conflictsWith[\s\S]*nameRules[\s\S]*nameFixes[\s\S]*nameFixCancels/);
  assert.doesNotMatch(p.lastLine(false), /"memory"|nameRules|nameFixCancels/);
  const quiet = Learning.prepare({ names: NAMES, instruction: 'x' });
  assert.equal(quiet.lastLine(true), '');
  assert.doesNotMatch(quiet.section, /変換ミス/);
});

test('学習: 返事から、上限と形を確かめて取り出す', () => {
  const answer = Learning.merge({ memory: [rule('共通', 'A'), rule('変な範囲', 'B'), rule('共通', 'C')] }, { nameRules: [{ from: 'x', to: 'x' }, { from: 'ジオス', to: 'GIOS' }, { from: 'ジオス', to: 'GIOS' }, null], nameFixes: 'いいえ' });
  const r = Learning.pick(answer);
  assert.deepEqual(r.rules, [{ scope: '共通', text: 'A', conflictsWith: '' }, { scope: '共通', text: 'B', conflictsWith: '' }]);
  assert.deepEqual(r.names, [{ from: 'ジオス', to: 'GIOS' }]);
  assert.deepEqual([r.fixes, r.cancels], [[], []]);
  assert.deepEqual(Learning.pick(null), { rules: [], names: [], fixes: [], cancels: [] });
});

test('登録: 同時に登録しても失われない。管理画面を開いた後に登録された行は、保存しても残る', async () => {
  const s = store([rule('共通', 'A')]);
  await s.k.load();
  const base = s.k.list('memory').slice();
  await Promise.all(['B', 'C', 'D'].map((t) => s.k.put('memory', rule('共通', t))));
  assert.deepEqual(s.texts(), ['共通:A', '共通:B', '共通:C', '共通:D']);
  await s.k.saveEdited('memory', base, [rule('画像編集', 'A2')]);
  assert.deepEqual(s.texts(), ['画像編集:A2', '共通:B', '共通:C', '共通:D']);
});

test('登録: 読めない時と上限の時は、登録済みの内容を変えずに失敗する。その後の登録は続けられる', async () => {
  const s = store(Array.from({ length: 100 }, (_, i) => rule('共通', `ルール${i}`)));
  await s.k.load();
  await assert.rejects(s.k.put('memory', rule('共通', '101 件目')), { code: 'full' });
  await assert.rejects(s.k.saveEdited('memory', [], [rule('共通', '別の行')]), { code: 'full' });
  assert.equal(s.texts().length, 100);
  s.db.fail = 'get';
  await assert.rejects(s.k.put('names', { wrong: 'a', right: 'b' }));
  s.db.fail = '';
  await s.k.put('names', { wrong: 'a', right: 'b' });
  assert.deepEqual(s.pairs(), ['a>b']);
});

test('学習した内容: 矛盾がないルールを登録する。矛盾する時は登録せず、採用した時に置き換え、取り消すと元に戻る', async () => {
  const s = store([rule('共通', '敬体で書く')]);
  await s.k.load();
  const rows = await s.k.learn({ rules: [{ scope: '共通', text: '常体で書く', conflictsWith: '敬体で書く' }, { scope: '画像編集', text: '枠は赤', conflictsWith: '' }], names: [], fixes: [], cancels: [] });
  assert.deepEqual(s.texts(), ['共通:敬体で書く', '画像編集:枠は赤']);
  await s.k.adopt(rows[0]);
  assert.deepEqual(s.texts(), ['共通:常体で書く', '画像編集:枠は赤']);
  await s.k.cancel(rows[0]);
  assert.deepEqual(s.texts(), ['共通:敬体で書く', '画像編集:枠は赤']);
  await s.k.register(rows[0]);
  assert.deepEqual(s.texts(), ['共通:常体で書く', '画像編集:枠は赤'], '［登録］でも、矛盾する行を置き換える');
  // 適用範囲が違う矛盾は、登録済みの行を残す
  const [other] = await s.k.learn({ rules: [{ scope: '画像編集', text: '敬体で書く', conflictsWith: '常体で書く' }], names: [], fixes: [], cancels: [] });
  await s.k.adopt(other);
  assert.deepEqual(s.texts(), ['共通:常体で書く', '画像編集:枠は赤', '画像編集:敬体で書く']);
});

test('学習した内容: 名寄せの組は、正しい表記が辞書にある時だけ自動で登録し、取り消した組は自動で登録しない', async () => {
  const s = store([], [{ wrong: 'ジオス', right: 'GIOS' }]);
  await s.k.load();
  const learn = (o) => s.k.learn(Object.assign({ rules: [], names: [], fixes: [], cancels: [] }, o));
  const [auto, manual] = await learn({ fixes: [{ from: 'ジヨス', to: 'GIOS' }, { from: 'けいり部', to: '経理部' }] });
  assert.deepEqual(s.pairs(), ['ジオス>GIOS', 'ジヨス>GIOS']);
  assert.equal(s.k.has('names', manual.item), false);
  await s.k.cancel(auto);
  await learn({ fixes: [{ from: 'ジヨス', to: 'GIOS' }] });
  assert.deepEqual(s.pairs(), ['ジオス>GIOS']);
  // 修正指示で誤りだと指摘された組を削除する。同じ誤表記に別の正しい表記を登録する時は、選択を待つ
  await learn({ cancels: [{ from: 'ジオス', to: 'GIOS' }] });
  assert.deepEqual(s.pairs(), []);
  await learn({ names: [{ from: 'ジオス', to: 'GIOS' }] });
  const [clash] = await learn({ names: [{ from: 'ジオス', to: 'ZIOS' }] });
  assert.equal(clash.current.right, 'GIOS');
  assert.deepEqual(s.pairs(), ['ジオス>GIOS']);
});

test('手順書点検: 本文の誤表記をアプリが検出し、Claude には見つけた指摘とルールを送る', async () => {
  const step = (id, body) => ({ id, no: 1, text: id, note: '', body, images: [] });
  const full = { checklists: [{ id: 'c', title: 't', sections: [{ id: 's', title: '', steps: [step('t1', '<p>ジオスを開く</p>'), step('t2', '<p>GIOSを開く</p>')] }] }], others: [] };
  const prompts = [];
  const same = { kind: 'wording', stepId: 't1', problem: '「ジオス」は、名寄せ辞書に登録した誤表記です。', fix: '' };
  const r = await Review.run({ checklistId: 'c', maxPromptBytes: 262144, imageRoom: 0, bridge: { getMany: async () => full }, rules: Memory.section([rule('手順書点検', '用語を点検')], true),
    findWrong: (t) => Dictionary.find(t, NAMES), plainText: (h) => h.replace(/<[^>]*>/g, ''),
    ask: async (p) => { prompts.push(p); return { text: `${JSON.stringify(same)}\n{"done":true}` }; } });
  assert.deepEqual(r.findings.map((f) => [f.stepId, f.fix]), [['t1', '「GIOS」に直す。']]);
  assert.match(prompts[0], /用語を点検[\s\S]*名寄せ辞書に登録した誤表記/);
});
