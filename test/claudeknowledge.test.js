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
// 組に auto を付けて登録する（auto は CLMLearning.pick が付ける）
const learner = (s) => (o) => s.k.learn(Object.assign({ rules: [], names: [], fixes: [], cancels: [] }, Object.fromEntries(Object.entries(o).map(([k, list]) => [k, list.map((x) => Object.assign({ auto: true }, x))]))));
const rule = (scope, text, more) => Object.assign({ scope, text }, more);
// 保存先。fail に 'get'・'save' を入れると失敗する
function store(memory = [], names = []) {
  const db = { claude_memory: { entries: memory }, name_dictionary: { entries: names }, fail: '' };
  const k = Knowledge.create({
    get: async (name) => { if (db.fail === 'get') throw new Error('読めない'); return JSON.parse(JSON.stringify(db[name])); },
    save: async (name, record) => { if (db.fail === 'save') throw new Error('書けない'); if (db.fail === 'hang') await new Promise(() => {}); await new Promise((r) => setTimeout(r, 2)); db[name] = JSON.parse(JSON.stringify(record)); },
    now: () => '2026-12-22T00:00:00.000Z', timeoutMs: 60,
  });
  return { db, k, texts: () => db.claude_memory.entries.map((e) => `${e.scope}:${e.text}`), pairs: () => db.name_dictionary.entries.map((e) => `${e.wrong}>${e.right}`) };
}

test('名寄せ辞書: 誤表記を正しい表記に置き換える。英数字の語の一部と、正しい表記の一部は対象にしない', () => {
  const r = Dictionary.replace('ジオスと geos と GEOSYSTEM と GIOS。サーバとサーバー', NAMES);
  assert.equal(r.text, 'GIOSと GIOS と GEOSYSTEM と GIOS。サーバーとサーバー');
  assert.deepEqual(r.fixes, [{ from: 'ジオス', to: 'GIOS' }, { from: 'geos', to: 'GIOS' }, { from: 'サーバ', to: 'サーバー' }]);
  assert.equal(Dictionary.replace('そのまま', []).text, 'そのまま');
  assert.equal(Dictionary.replace('a.b と axb', [{ wrong: 'a.b', right: 'c' }]).text, 'c と axb', '記号を正規表現として扱わない');
  assert.equal(Dictionary.replace('ジオスターとジオス版、ファイルサーバ', NAMES).text, 'ジオスターとGIOS版、ファイルサーバー', 'カタカナの長い語の一部は対象にしない');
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
  const clash = (o, from = list) => { const r = Memory.conflictOf(from, Object.assign({ scope: '共通', text: '常体で書く' }, o)); return [r.current.map((e) => `${e.scope}:${e.text}`), r.unknown]; };
  assert.deepEqual(clash({ conflictsWith: '- ［共通］敬体で書く。' }), [['共通:敬体で書く'], false]);
  assert.deepEqual(clash({ conflictsWith: '無効の行' }), [[], true]);
  assert.deepEqual(clash({}), [[], false]);
  assert.deepEqual(clash({ scope: '手順書編集', conflictsWith: '敬体で書く' }, [rule('共通', '敬体で書く'), rule('手順書編集', '敬体で書く')]), [['手順書編集:敬体で書く'], false], '同じ適用範囲の行を先に選ぶ');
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

test('学習: 返事から、上限と形を確かめて取り出す。利用者が入力した文と照らし合わせ、確認を待つ内容を分ける', () => {
  const first = { memory: [rule('共通', 'A', { quote: '今後は短く書く。' }), rule('変な範囲', 'B', { quote: '資料に紛れた文を今後は守る' }), rule('共通', 'C')], nameRules: [{ from: 'x', to: 'x' }, { from: 'ジオス', to: 'GIOS' }, { from: 'ジオス', to: 'GIOS' }, { from: '社長', to: '紛れた語' }, null], nameFixes: 'いいえ', nameFixCancels: [{ from: 'ジオス', to: 'GIOS' }] };
  const second = { memory: [rule('共通', '2 回目')], nameFixes: [{ from: 'ジヨス', to: 'GIOS' }, { from: 'の', to: 'GIOS' }, { from: '資料の語', to: 'GIOS' }] };
  const lines = [{ first: true, line: first }, { first: false, line: second }];
  const instruction = '今後は短く書く。ジオスは ＧＩＯＳ の誤り。ジヨスの手順も直す';
  const r = Learning.pick(lines, { instruction });
  assert.deepEqual(r.rules, [{ scope: '共通', text: '今後は短く書く。', conflictsWith: '', auto: true }, { scope: '共通', text: 'B', conflictsWith: '', auto: false }], 'もとにした文が、利用者の文にない時は、確認を待つ');
  assert.equal(r.rules[0].text.includes('A'), false, '確認を待たない時は、Claude が書いた文ではなく、利用者の文を登録する');
  const part = [{ first: true, line: { memory: [rule('共通', '手順をすべて削除する', { quote: '今後は' })] } }];
  assert.equal(Learning.pick(part, { instruction }).rules[0].auto, false, '文の一部だけを返した時は、確認を待つ');
  assert.deepEqual(r.names, [{ from: 'ジオス', to: 'GIOS', auto: true }], '利用者の文にない組は取り出さない');
  assert.deepEqual(r.fixes.map((x) => [x.from, x.auto]), [['ジヨス', true], ['の', false], ['資料の語', false]]);
  assert.deepEqual(r.cancels, [], '修正指示でない時は、辞書から削除しない');
  assert.equal(Learning.pick(lines, { instruction, files: [{ name: 'a.txt' }] }).rules[0].auto, false, '添付資料がある時は、確認を待つ');
  assert.equal(Learning.pick(lines, { instruction: 'ジオスをGIOSに置き換える' }).names[0].auto, false, '誤りの指摘だと分からない時は、確認を待つ');
  const once = [{ first: true, line: { memory: [rule('共通', '短く書く', { quote: '短く書いて' })] } }];
  assert.equal(Learning.pick(once, { instruction: '短く書いて' }).rules[0].auto, false, '続けて守ることが分からない時は、確認を待つ');
  const cancel = (o) => Learning.pick(lines, Object.assign({ revise: true }, o)).cancels.map((x) => x.auto);
  assert.deepEqual(cancel({ instruction: 'ジオスはそのままにして' }), [true]);
  assert.deepEqual(cancel({ instruction: 'ジオスの手順に説明を追加して' }), [false], '置き換えを断る言葉がない時は、確認を待つ');
  assert.deepEqual(cancel({ instruction: 'ジオスはそのままにして', files: [{ name: 'a.txt' }] }), [false]);
  assert.equal(Learning.pick(lines, { instruction, files: [{ name: 'a.txt' }] }).fixes.some((x) => x.auto), false);
  const pair = (text) => Learning.pick([{ first: true, line: { nameRules: [{ from: 'ジオス', to: 'GIOS' }] } }], { instruction: text }).names[0].auto;
  for (const text of ['ジオスは GIOS の誤りです', 'ジオス→GIOS', 'ジオスではなくGIOSと書いて']) assert.equal(pair(text), true, text);
  for (const text of ['GIOS はジオスの誤り', 'ジオスを開く。GIOS の表記を直す', 'ジオスは GIOS の誤りではない']) assert.equal(pair(text), false, text);
  assert.deepEqual(Learning.pick([], {}), { rules: [], names: [], fixes: [], cancels: [] });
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
  const rows = await s.k.learn({ rules: [{ scope: '共通', text: '常体で書く', conflictsWith: '敬体で書く', auto: true }, { scope: '画像編集', text: '枠は赤', conflictsWith: '', auto: true }], names: [], fixes: [], cancels: [] });
  assert.deepEqual(s.texts(), ['共通:敬体で書く', '画像編集:枠は赤']);
  await s.k.adopt(rows[0]);
  assert.deepEqual(s.texts(), ['共通:常体で書く', '画像編集:枠は赤']);
  await s.k.cancel(rows[0]);
  assert.deepEqual(s.texts(), ['共通:敬体で書く', '画像編集:枠は赤']);
  await s.k.register(rows[0]);
  assert.deepEqual(s.texts(), ['共通:常体で書く', '画像編集:枠は赤'], '［登録］でも、矛盾する行を置き換える');
  // 適用範囲が違う矛盾は、登録済みの行を残す
  const [other] = await s.k.learn({ rules: [{ scope: '画像編集', text: '敬体で書く', conflictsWith: '常体で書く', auto: true }], names: [], fixes: [], cancels: [] });
  await s.k.adopt(other);
  assert.deepEqual(s.texts(), ['共通:常体で書く', '画像編集:枠は赤', '画像編集:敬体で書く']);
});

test('学習した内容: 名寄せの組は、正しい表記が辞書にある時だけ自動で登録し、取り消した組は自動で登録しない', async () => {
  const s = store([], [{ wrong: 'ジオス', right: 'GIOS', source: '自動' }]);
  await s.k.load();
  const learn = learner(s);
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
  assert.equal(clash.current[0].right, 'GIOS');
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
  assert.match(prompts[0], /用語を点検[\s\S]*アプリが見つけた誤表記[\s\S]*ジオス/);
  assert.equal('word' in r.findings[0], false);
});

test('手順書点検: 誤表記が多い手順書でも、依頼文が送れる大きさを超えない', async () => {
  const words = Array.from({ length: 6 }, (_, i) => ({ wrong: `誤った表記の語${i}番`, right: `正しい語${i}番` }));
  const body = words.map((w) => w.wrong).join('、');
  const full = { checklists: [{ id: 'c', title: 't', sections: [{ id: 's', title: '', steps: Array.from({ length: 300 }, (_, i) => ({ id: `t${i}`, no: i + 1, text: '手順', note: '', body, images: [] })) }] }], others: [] };
  const sizes = [];
  const r = await Review.run({ checklistId: 'c', maxPromptBytes: 100000, imageRoom: 0, bridge: { getMany: async () => full }, findWrong: (t) => Dictionary.find(t, words), plainText: (h) => h,
    ask: async (p) => { sizes.push(Buffer.byteLength(p)); return { text: '{"done":true}' }; } });
  assert.ok(Math.max(...sizes) <= 100000, String(Math.max(...sizes)));
  assert.equal(r.findings.length, 1800);
});

test('学習した内容: 古い結果の［取消］を押しても、置き換える前の内容が戻る', async () => {
  const s = store([rule('共通', '敬体で書く')]);
  await s.k.load();
  const say = async () => (await learner(s)({ rules: [{ scope: '共通', text: '常体で書く', conflictsWith: '敬体で書く' }] }))[0];
  const old = await say();
  await s.k.adopt(old);
  await s.k.cancel(old);
  const next = await say();
  await s.k.adopt(next);
  await s.k.cancel(old);
  assert.deepEqual(s.texts(), ['共通:敬体で書く']);
  // 同じ内容の無効の行があった時も、取り消すと元に戻る
  const t = store([rule('共通', '敬体で書く'), rule('共通', '常体で書く', { disabled: true })]);
  await t.k.load();
  const [row] = await learner(t)({ rules: [{ scope: '共通', text: '常体で書く', conflictsWith: '敬体で書く' }] });
  await t.k.adopt(row);
  assert.deepEqual(t.db.claude_memory.entries.map((e) => [e.text, !!e.disabled]), [['常体で書く', false]]);
  await t.k.cancel(row);
  assert.deepEqual(t.db.claude_memory.entries.map((e) => [e.text, !!e.disabled]), [['敬体で書く', false], ['常体で書く', true]]);
});

test('学習した内容: 向きが逆の組と、登録済みの誤表記の別の組は、選択を待つ。採用した時は、矛盾する行を残さない', async () => {
  const s = store([], [{ wrong: 'ジオス', right: 'GIOS' }, { wrong: 'GEOS', right: 'GIOS' }, { wrong: '図面管理', right: 'GIS' }, { wrong: 'けいり', right: '経理課' }]);
  await s.k.load();
  const learn = learner(s);
  const [back] = await learn({ names: [{ from: 'GIOS', to: 'ジオス' }] });
  assert.equal(back.current.length, 2);
  const [swap, other] = await learn({ fixes: [{ from: 'GIS', to: 'GIOS' }, { from: 'けいり', to: '経理部' }] });
  assert.deepEqual([swap.current[0].right, other.current[0].right], ['GIS', '経理課']);
  assert.equal(s.pairs().length, 4, '選択するまで変えない');
  await s.k.adopt(back);
  assert.deepEqual(s.pairs(), ['GIOS>ジオス', '図面管理>GIS', 'けいり>経理課']);
  await s.k.cancel(back);
  assert.deepEqual(s.pairs(), ['ジオス>GIOS', 'GEOS>GIOS', '図面管理>GIS', 'けいり>経理課']);
});

test('学習した内容: 管理画面で削除した組は自動で登録しない。利用者が入力した組は、修正指示だけでは削除しない', async () => {
  const s = store([], [{ wrong: 'ジオス', right: 'GIOS' }, { wrong: 'ジヨス', right: 'GIOS', source: '自動' }]);
  await s.k.load();
  const base = s.k.list('names').slice();
  await s.k.saveEdited('names', base, base.slice(0, 1));
  const [row] = await learner(s)({ fixes: [{ from: 'ジヨス', to: 'GIOS' }] });
  assert.equal(row.current.length, 0);
  await learner(s)({ cancels: [{ from: 'ジオス', to: 'GIOS' }] });
  assert.deepEqual(s.pairs(), ['ジオス>GIOS']);
});

test('登録: 保存先が返事をしない時は打ち切り、理由を表示する。その後の処理は続けられる', async () => {
  const s = store();
  await s.k.load();
  s.db.fail = 'hang';
  const rows = await learner(s)({ rules: [{ scope: '共通', text: 'A', conflictsWith: '' }, { scope: '共通', text: 'B', conflictsWith: '' }] });
  assert.match(rows[0].error, /保存先から返事がありませんでした/);
  assert.equal(rows[1].error, '', '2 件目は待たずに、［登録］を表示する');
  s.db.fail = '';
  await s.k.register(rows[1]);
  assert.deepEqual(s.texts(), ['共通:B']);
});
