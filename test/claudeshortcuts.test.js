'use strict';
// 登録した指示（CLMShortcuts）の試験。docs/design-ai-editing.md 10 章・10.2、docs/spec-v1.3.0.md の基準 9-3・9-4・9-5
//   順番の実行は、偽の Claude と、本物の下書き（aiBridge.openDraft）・進行（CLMFlow）で通す
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, waitFor, PX_PNG } = require('./harness');
const { fakeClaude, bootArtifact, click, setValue, outlineOf } = require('./artifact-harness');
const R = require('./fake-random');
const S = require(path.join(ROOT, 'artifact', 'src', 'claude-shortcuts.js'));

const copy = (v) => JSON.parse(JSON.stringify(v));
const lines = (...x) => x.map((v) => JSON.stringify(v)).join('\n');
const done = (summary) => ({ done: true, summary });
const text = (stepId, t) => ({ op: 'updateStep', stepId, text: t });
const row = (id, more) => Object.assign({ id, name: `指示 ${id}`, target: 'checklist', steps: ['直す'], updatedAt: '' }, more);
function store(entries = []) {
  const db = { rec: { entries }, fail: '' };
  const api = S.create({
    get: async () => { if (db.fail === 'get') throw new Error('読めない'); return copy(db.rec); },
    save: async (name, r) => { if (db.fail === 'save') throw new Error('書けない'); assert.equal(name, 'claude_shortcuts'); db.rec = copy(r); },
    now: () => '2026-12-23T00:00:00.000Z', timeoutMs: 200,
  });
  return { db, api };
}

// ---- 記録 -------------------------------------------------------------------------------
test('記録: 登録・直す・並べ替え・消す。開き直した後も残る', async () => {
  const { db, api } = store();
  await api.add({ name: '', target: 'step', steps: ['  文末をそろえてください。さらに表記もそろえてください  ', '', '枠を付ける'] });
  await api.add({ name: '仕上げ', target: 'checklist', steps: ['a'] });
  await api.add({ name: '点検', target: 'x', steps: ['b'] });
  assert.deepEqual(db.rec.entries.map((e) => [e.name, e.target, e.steps]), [['文末をそろえてください。さらに表記もそろ', 'step', ['文末をそろえてください。さらに表記もそろえてください', '枠を付ける']], ['仕上げ', 'checklist', ['a']], ['点検', 'checklist', ['b']]]);
  const [a, b, c] = db.rec.entries.map((e) => e.id);
  assert.equal(new Set([a, b, c]).size, 3);
  await api.move(c, -1); await api.move(a, -1);
  assert.deepEqual(db.rec.entries.map((e) => e.id), [a, c, b]);
  await api.update(c, { name: '点検', target: 'step', steps: ['c'] });
  assert.deepEqual(db.rec.entries[1], { id: c, name: '点検', target: 'step', steps: ['c'], updatedAt: '2026-12-23T00:00:00.000Z' });
  await api.remove(a);
  const again = store(db.rec.entries).api;
  await again.load();
  assert.deepEqual(copy(again.list()).map((e) => e.name), ['点検', '仕上げ']);
  await assert.rejects(api.update(a, { name: 'x', steps: ['x'] }), /gone/);
});

test('記録: 入力の誤りと上限は、理由を示して登録しない。形の違う行は除く', async () => {
  const { db, api } = store(Array.from({ length: 29 }, (_, i) => row(`r${i}`)));
  assert.deepEqual(S.check({ name: 'a', steps: [' ', ''] }), { error: '指示 1 を入力してください。', field: 0 });
  assert.match(S.check({ name: 'a', steps: ['x', 'あ'.repeat(1001)] }).error, /^指示 2 は 1,000 字までです（今は 1,001 字）/);
  assert.match(S.check({ name: 'あ'.repeat(31), steps: ['x'] }).error, /30 字まで/);
  assert.match(S.check({ name: 'a', steps: ['1', '2', '3', '4', '5', '6'] }).error, /5 つまで/);
  await assert.rejects(api.add({ name: '指示　R0', steps: ['x'] }), (e) => e.field === 'name' && /登録されています/.test(e.text));
  await api.add({ name: '30 件目', steps: ['x'] });
  await assert.rejects(api.add({ name: '31 件目', steps: ['x'] }), (e) => e.code === 'full' && /30 件まで/.test(e.text));
  assert.equal(db.rec.entries.length, 30);
  assert.deepEqual(S.clean([null, { id: 'a' }, { id: 'a', name: 'n', steps: [] }, { id: 'a', name: 'n', steps: ['x', 3] }, { id: 'a', name: '2', steps: ['y'] }]), [{ id: 'a', name: 'n', target: 'checklist', steps: ['x'], updatedAt: '' }]);
});

test('［この指示を登録］の初めの値: 送った指示と修正指示を順に入れ、登録できない対象の時は、そのことを知らせる', () => {
  assert.deepEqual(S.initialOf({ texts: ['直す', '枠も付ける'], target: 'current' }), { name: '', target: 'checklist', steps: ['直す', '枠も付ける'], example: null, note: '' });
  assert.deepEqual(S.initialOf({ texts: ['直す'], example: { id: 'g', title: '題', unused: '' } }).example, { id: 'g', title: '題' });
  assert.match(S.initialOf({ texts: ['直す'], target: 'all' }).note, /「すべての手順書」でした/);
  assert.match(S.initialOf({ texts: ['直す'], target: 'current', selected: 2 }).note, /選択中の手順だけ/);
  assert.equal(S.initialOf({ texts: ['直す'], only: { ops: [] }, selected: 1 }).target, 'step');
  assert.deepEqual(S.initialOf({ texts: ['1', '2', '3', '4', '5', '6'] }).steps, ['1', '2', '3', '4', '5\n6'], '5 つを超えた分は、失わずに 5 つ目へまとめる');
  assert.deepEqual(S.initialOf({}).steps, ['']);
});

test('手本の項目: 使わない（null）・選んだ手本・項目がない古い登録を区別して残す', () => {
  const of = (example) => S.clean([Object.assign({ id: 'a', name: 'n', steps: ['x'] }, example === undefined ? {} : { example })])[0];
  assert.equal('example' in of(undefined), false);
  assert.equal(of(null).example, null);
  assert.deepEqual(of({ id: 'g', title: '題' }).example, { id: 'g', title: '題' });
  for (const bad of ['g', {}, { id: 3 }, { id: 'x'.repeat(201) }]) assert.equal('example' in of(bad), false);
  assert.deepEqual(S.check({ name: 'n', target: 'step', steps: ['x'], example: { id: 'g', title: '題' } }).value.example, { id: 'g', title: '題' });
  assert.equal('example' in S.check({ name: 'n', steps: ['x'] }).value, false);
});

test('対象: 一覧の画面と、手順を表示していない時は、使えない理由を返す', () => {
  assert.match(S.resolve(row('a'), {}).reason, /手順書を開くと使えます/);
  assert.match(S.resolve(row('a', { target: 'step' }), { checklistId: 'c1' }).reason, /手順を 1 件だけ表示/);
  assert.deepEqual(S.resolve(row('a', { target: 'step' }), { checklistId: 'c1', stepId: 'x' }).only.steps, ['x']);
  assert.equal(S.resolve(row('a'), { checklistId: 'c1', stepId: 'x' }).only, null);
  assert.equal(S.titleText(row('a', { steps: ['い', 'ろ'] })), '指示 a\n1. い\n2. ろ');
});

// ---- 順番の実行 ----------------------------------------------------------------------------
const LISTS = () => [{ id: 'c1', title: '経費精算', type: 'template', createdAt: 1, updatedAt: 1000, sections: [
  { id: 's1', title: '準備', items: [R.step('a', '領収書を集める'), R.step('b', '画面を開く', { images: [PX_PNG] }), R.step('c', '番号を控える')] }] },
{ id: 'c2', title: '別の手順書', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 't1', title: '', items: [R.step('p', '読む')] }] }];
async function boot(t, { answers = [], ui = {}, steps = ['文末をそろえる', '番号を付ける'], target = 'checklist', context = { checklistId: 'c1', stepId: 'a' }, jobOf, signal, limits } = {}) {
  const app = bootArtifact(fakeClaude());
  t.after(() => app.close());
  const A = await app.api();
  A.store.commit((s) => { s.checklists = LISTS(); });
  const W = app.window;
  const log = { prompts: [], progress: [], ui: [], blobs: [] };
  const reply = (kind) => async (info) => { log.ui.push([kind, info]); const a = ui[kind]; const v = typeof a === 'function' ? await a(info, log.ui.length) : a; if (v === undefined) throw new Error(`予定にない ${kind}: ${info.reason || info.question || ''}`); return v; };
  const s = { app, A, W, log, store: A.store, json: () => JSON.stringify(A.store.state.checklists), step: (id) => A.store.state.checklists.flatMap((c) => c.sections.flatMap((x) => x.items)).find((x) => x.id === id), undos: () => A.store.undoStack.length };
  s.before = s.json();
  s.undo0 = s.undos();
  s.run = async () => {
    const caps = await W.CLMFlow.capabilities({ imageLimits: null });
    const r = await W.CLMShortcuts.run({ shortcut: row('z', { steps, target }), context, jobOf, flow: {
      bridge: W.__clmApp.aiBridge, lists: ['c1'], caps, signal, limits, ready: async () => {},
      images: { prepare: async () => ({ blobs: [], ids: [], items: [] }), pixels: async () => null, encodeSheet: async () => null },
      ask: async (prompt) => { log.prompts.push(prompt); let a = answers.shift(); if (typeof a === 'function') a = await a(s); if (a instanceof Error) throw a; assert.ok(a !== undefined, '用意していない送信'); return { text: a, truncated: false }; },
      ui: { ask: reply('ask'), approve: reply('approve'), limit: reply('limit') }, errorText: (e) => (typeof e === 'string' ? e : `失敗: ${e.message}`), onProgress: (p) => log.progress.push(p),
      common: { ops: W.CLMOps, attachmentSection: () => '', maxPromptBytes: 262144, today: '2026-12-23', editEdge: 1024, mark: 'M4RK' } } });
    return copy(Object.assign({}, r, { error: r.error ? String(r.error.message || r.error) : null }));
  };
  return s;
}
const steps1 = (o) => o.checklists[0].sections.flatMap((x) => x.steps);

test('順番の実行: 1 番目の結果を 2 番目に渡し、反映は最後の 1 回だけ。［元に戻す］1 回で、すべての指示の前に戻る', async (t) => {
  let between = '';
  const s = await boot(t, { jobOf: ({ n }) => ({ knowledge: `# ルール ${n}` }), answers: [lines(text('a', '領収書を集めます'), text('b', '画面を開きます'), done('文末をそろえました。')),
    (x) => { between = x.json(); return lines(text('a', '1. 領収書を集めます'), done('番号を付けました。')); }] });
  const r = await s.run();
  assert.equal(r.ended, 'applied');
  assert.equal(between, s.before, '途中では手順書を変えない');
  const second = s.log.prompts[1];
  assert.deepEqual(steps1(outlineOf(second)).map((x) => x.text), ['領収書を集めます', '画面を開きます', '番号を控える']);
  assert.match(second, /# ルール 2\n\n# 続けて行う指示\n[^]*今は 2 番目です[^]*前の指示:\n1\. 文末をそろえる/);
  assert.doesNotMatch(s.log.prompts[0], /前の指示:/);
  assert.equal(s.step('a').text, '1. 領収書を集めます');
  assert.equal(s.undos(), s.undo0 + 1);
  assert.deepEqual(r.summaries, ['1. 文末をそろえました。', '2. 番号を付けました。']);
  assert.deepEqual(r.steps.map((x) => [x.state, x.changes]), [['done', 2], ['done', 1]]);
  const labels = s.log.progress.map((p) => p.label).filter(Boolean);
  assert.ok(labels.includes('1 / 2 番目を処理中'));
  assert.ok(labels.includes('2 / 2 番目を処理中（ここまでに 2 件を編集）'));
  s.store.undo();
  assert.equal(JSON.stringify(s.store.state.checklists.map((c) => c.sections)), JSON.stringify(JSON.parse(s.before).map((c) => c.sections)));
});

test('順番の実行: 指示が 1 つの時は、番号も「続けて行う指示」も付けない', async (t) => {
  const s = await boot(t, { steps: ['直す'], answers: [lines(text('a', '集める'), done('直しました。'))] });
  const r = await s.run();
  assert.deepEqual([r.ended, r.summaries], ['applied', ['直しました。']]);
  assert.doesNotMatch(s.log.prompts[0], /続けて行う指示/);
  assert.ok(!s.log.progress.some((p) => /番目/.test(p.label || '')));
});

test('順番の実行: 削除の確認は、最後に 1 回だけ、すべての指示の分をまとめて行う', async (t) => {
  const answers = () => [lines({ op: 'deleteStep', stepId: 'b' }, done('消しました。')), lines(text('a', '直した'), { op: 'deleteStep', stepId: 'c' }, done('消しました。'))];
  const yes = await boot(t, { answers: answers(), ui: { approve: 'all' } });
  assert.equal((await yes.run()).ended, 'applied');
  assert.deepEqual(yes.log.ui.map(([k, i]) => [k, i.measure.deletes.length]), [['approve', 2]]);
  assert.equal(yes.undos(), yes.undo0 + 1);
  const no = await boot(t, { answers: answers(), ui: { approve: 'discard' } });
  assert.equal((await no.run()).ended, 'discarded');
  assert.equal(no.json(), no.before);
  const part = await boot(t, { answers: answers(), ui: { approve: 'withoutDeletion' } });
  assert.equal((await part.run()).ended, 'applied');
  assert.deepEqual([part.step('a').text, !!part.step('b'), !!part.step('c')], ['直した', true, true]);
});

test('順番の実行: 2 番目で失敗した時は、どこまで済んだかを示す。選ぶまで手順書は変わらない', async (t) => {
  const answers = () => [lines(text('a', '集めます'), done('そろえました。')), new Error('通信できない')];
  const seen = [];
  const apply = await boot(t, { steps: ['い', 'ろ', 'は'], answers: answers(), ui: { limit: (i) => { seen.push([i.reason, apply.json() === apply.before]); return 'apply'; } } });
  const r = await apply.run();
  assert.deepEqual(seen, [['選ぶまで、手順書は変わりません。\n2 番目の指示で失敗しました。1 番目までは編集できています。\n失敗: 通信できない', true]]);
  assert.deepEqual([r.ended, r.partial, apply.step('a').text], ['applied', true, '集めます']);
  assert.deepEqual(r.summaries, ['1. そろえました。', '2. ろ（行っていません）', '3. は（行っていません）']);
  const discard = await boot(t, { answers: answers(), ui: { limit: 'discard' } });
  assert.equal((await discard.run()).ended, 'discarded');
  assert.equal(discard.json(), discard.before);
  const go = await boot(t, { answers: answers().concat(lines(text('b', '開きます'), done('2 も済み。'))), ui: { limit: 'continue' } });
  const g = await go.run();
  assert.deepEqual([g.ended, go.log.prompts.length, go.step('a').text, go.step('b').text], ['applied', 3, '集めます', '開きます'], '［続ける］は、失敗した指示から送る');
  assert.deepEqual(g.summaries, ['1. そろえました。', '2. 2 も済み。']);
});

test('順番の実行: まだ何も編集していない時の失敗は、何番目かを結果に残し、手順書を変えない', async (t) => {
  const s = await boot(t, { answers: [lines(done('変える所はありません。')), new Error('通信できない')] });
  const r = await s.run();
  assert.equal(r.ended, 'failed');
  assert.equal(r.place, '2 番目の指示で失敗しました。1 番目までは終わっていますが、変更はありません。');
  assert.equal(s.json(), s.before);
});

test('順番の実行: 途中で止めた時は、1 番目の結果も反映しない', async (t) => {
  const ctrl = new AbortController();
  const s = await boot(t, { signal: ctrl.signal, answers: [lines(text('a', '集めます'), done('そろえました。')), () => { ctrl.abort(); return new Promise(() => {}); }] });
  const r = await s.run();
  assert.equal(r.ended, 'cancelled');
  assert.equal(r.place, '2 番目の指示の途中で止めました。');
  assert.equal(s.json(), s.before);
  assert.equal(s.undos(), s.undo0);
});

test('順番の実行: 質問には、何番目の指示についてかを付ける。答えた後は、その指示から続ける', async (t) => {
  const s = await boot(t, { ui: { ask: { kind: 'option', index: 0 } }, answers: [lines(text('a', '集めます'), done('1')), lines({ op: 'ask', question: 'どれに付けますか。', options: [{ label: '全部' }, { label: '最初' }] }), lines(text('b', '2. 開く'), done('2'))] });
  const r = await s.run();
  assert.equal(r.ended, 'applied');
  assert.equal(s.log.ui[0][1].question, '2 番目の指示について: どれに付けますか。');
  assert.match(s.log.prompts[2], /回答: 全部/);
  assert.equal(s.step('b').text, '2. 開く');
});

test('順番の実行: 上限に達した時も、どこまで済んだかを示し、できた所までを反映できる', async (t) => {
  const s = await boot(t, { limits: { sends: 1 }, ui: { limit: 'apply' }, answers: [lines(text('a', '集めます'), done('1')), lines(text('zz', 'x'))] });
  const r = await s.run();
  assert.match(s.log.ui[0][1].reason, /^選ぶまで、手順書は変わりません。\n2 番目の指示の途中です。1 番目までは編集できています。\n1 つの指示で Claude に送る回数の上限/);
  assert.deepEqual([r.ended, r.partial, s.step('a').text], ['applied', true, '集めます']);
});

test('順番の実行: 対象が「表示中の手順」の時は、ほかの手順の変更と、手順の削除を断る', async (t) => {
  const s = await boot(t, { target: 'step', context: { checklistId: 'c1', stepId: 'a' }, answers: [lines(text('a', '集めます'), text('b', 'だめ'), { op: 'deleteStep', stepId: 'a' }, done('1')), lines(text('a', '集めました'), done('2'))] });
  const r = await s.run();
  assert.equal(r.ended, 'applied');
  assert.equal(r.rejected.length, 2);
  assert.deepEqual(['a', 'b'].map((id) => s.step(id).text), ['集めました', '画面を開く']);
  assert.deepEqual(steps1(outlineOf(s.log.prompts[1])).map((x) => x.text), ['集めます']);
});

test('順番の実行: 途中で利用者が対象の手順を消した時は、次の指示を送らず、選択を表示する', async (t) => {
  const s = await boot(t, { target: 'step', context: { checklistId: 'c1', stepId: 'a' }, ui: { limit: 'apply' },
    answers: [(x) => { x.store.commit((st) => { st.checklists[0].sections[0].items.shift(); }); return lines(text('a', '集めます'), done('1')); }] });
  const r = await s.run();
  assert.equal(s.log.prompts.length, 1, '2 番目は送らない');
  assert.equal(s.step('a'), undefined, '消した手順を復活させない');
  assert.notEqual(r.ended, 'applied');
  assert.match(JSON.stringify([r.error, r.notices, s.log.ui]), /対象の手順が削除されました/);
});

test('順番の実行: 指示の間に利用者が直した内容を、次の指示に渡し、上書きしない', async (t) => {
  const s = await boot(t, { answers: [(x) => { x.store.commit((st) => { st.checklists[0].sections[0].items[2].note = '利用者のメモ'; }); return lines(text('a', '集めます'), done('1')); }, lines(text('b', '開きます'), done('2'))] });
  const r = await s.run();
  assert.equal(steps1(outlineOf(s.log.prompts[1]))[2].note, '利用者のメモ');
  assert.deepEqual([r.ended, s.step('c').note, s.step('a').text], ['applied', '利用者のメモ', '集めます']);
});

test('順番の実行: 1 番目で作った手順書を、2 番目でも編集できる', async (t) => {
  const s = await boot(t, { answers: [lines({ op: 'createChecklist', title: '新しい手順書', sections: [{ title: '準備', steps: [{ text: '押す' }] }] }, done('1')),
    (x) => { const o = outlineOf(x.log.prompts[1]); return lines(text(o.checklists.find((c) => c.title === '新しい手順書').sections[0].steps[0].id, '押します'), done('2')); }] });
  const r = await s.run();
  assert.equal(r.ended, 'applied');
  assert.equal(s.store.state.checklists.find((c) => c.title === '新しい手順書').sections[0].items[0].text, '押します');
});

test('順番の実行: 対象がない画面では、送らずに理由を返す', async (t) => {
  const s = await boot(t, { context: { checklistId: null } });
  await assert.rejects(s.run(), (e) => e.code === 'no_target');
  assert.equal(s.log.prompts.length, 0);
});

// ---- 窓と、指示欄の行 --------------------------------------------------------------------------
async function screen(t, entries = []) {
  const app = bootArtifact(fakeClaude());
  t.after(() => app.close());
  await app.api();
  const W = app.window;
  const db = { rec: { entries: copy(entries) }, fail: '' };
  const api = W.CLMShortcuts.create({ get: async () => { if (db.fail === 'get') throw new Error('x'); return copy(db.rec); }, save: async (_, r) => { if (db.fail === 'save') throw new Error('x'); db.rec = copy(r); }, timeoutMs: 200 });
  const d = W.document;
  const g = { d, W, db, api, box: () => d.querySelector('.cs-dialog'), title: () => d.getElementById('cs-title').textContent, by: (label, n = 0) => [...d.querySelectorAll('.cs-dialog button')].filter((b) => b.textContent === label)[n],
    areas: () => [...d.querySelectorAll('.cs-dialog textarea')], alert: () => d.querySelector('.cs-dialog [role="alert"]'), names: () => [...d.querySelectorAll('.cs-list b')].map((x) => x.textContent), key: (k) => g.box().dispatchEvent(new W.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })) };
  return g;
}

test('窓: ［この指示を登録］から開くと、送った指示が入っている。続けて行う指示を足し、順番を変えて登録する', async (t) => {
  const g = await screen(t);
  let closed = 0;
  await g.api.open({ initial: S.initialOf({ texts: ['文末をそろえる'], target: 'all' }), onClose: () => { closed += 1; } });
  assert.equal(g.title(), '指示を登録する');
  assert.match(g.box().textContent, /「すべての手順書」でした/);
  assert.deepEqual(g.areas().map((x) => x.value), ['文末をそろえる']);
  setValue(g.d.getElementById('cs-name'), '仕上げ');
  click(g.by('＋ 続けて行う指示を追加'));
  assert.equal(g.d.activeElement, g.areas()[1]);
  setValue(g.areas()[1], '枠を付ける');
  click(g.by('上へ移動', 1));
  assert.deepEqual(g.areas().map((x) => x.value), ['枠を付ける', '文末をそろえる']);
  assert.equal(g.d.getElementById('cs-name').value, '仕上げ');
  for (let i = 0; i < 3; i++) click(g.by('＋ 続けて行う指示を追加'));
  assert.equal(g.by('＋ 続けて行う指示を追加').disabled, true);
  click(g.by('外す', 4));
  assert.equal(g.areas().length, 4);
  click(g.by('登録する'));
  await waitFor(() => !g.box());
  assert.equal(closed, 1);
  assert.deepEqual(g.db.rec.entries.map((e) => [e.name, e.target, e.steps]), [['仕上げ', 'checklist', ['枠を付ける', '文末をそろえる']]]);
});

test('窓: 登録がない時は、登録する欄から始める。空の指示は登録せず、入力がある時の Esc では閉じない', async (t) => {
  const g = await screen(t);
  await g.api.open();
  assert.equal(g.title(), '指示を登録する');
  click(g.by('登録する'));
  assert.equal(g.alert().textContent, '指示 1 を入力してください。');
  assert.equal(g.areas()[0].getAttribute('aria-invalid'), 'true');
  setValue(g.areas()[0], '直す');
  g.key('Escape');
  assert.match(g.alert().textContent, /保存していません/);
  g.db.fail = 'save';
  click(g.by('登録する'));
  await waitFor(() => /保存できませんでした/.test(g.alert().textContent));
  assert.equal(g.areas()[0].value, '直す', '失敗しても、入力した内容を残す');
  g.db.fail = '';
  click(g.by('登録する'));
  await waitFor(() => g.names().length === 1);
  g.key('Escape');
  assert.equal(g.box(), null);
});

test('窓: 一覧で直す・並べ替える・確かめてから削除する', async (t) => {
  const g = await screen(t, [row('a', { name: '<b>甲</b>' }), row('b', { name: '乙', steps: ['x', 'y'] })]);
  await g.api.open();
  assert.deepEqual(g.names(), ['<b>甲</b>', '乙']);
  assert.equal(g.by('上へ移動').disabled, true);
  click(g.by('下へ移動'));
  await waitFor(() => g.names()[0] === '乙');
  assert.deepEqual(g.db.rec.entries.map((e) => e.id), ['b', 'a']);
  click(g.by('直す'));
  setValue(g.d.getElementById('cs-name'), '丙');
  click(g.by('保存する'));
  await waitFor(() => g.names()[0] === '丙');
  click(g.by('削除'));
  assert.equal(g.d.activeElement.textContent, '削除しない');
  g.key('Escape');
  assert.equal(g.db.rec.entries.length, 2);
  click(g.by('削除'));
  click(g.by('指示を削除する'));
  await waitFor(() => g.names().length === 1);
  assert.deepEqual(g.db.rec.entries.map((e) => e.name), ['<b>甲</b>']);
});

test('窓: 読めない時は、登録済みの指示を消さず、読み直せる', async (t) => {
  const g = await screen(t, [row('a')]);
  g.db.fail = 'get';
  await g.api.open();
  assert.match(g.alert().textContent, /読めませんでした/);
  assert.equal(g.by('登録する'), undefined);
  g.db.fail = '';
  click(g.by('もう一度読み込む'));
  await waitFor(() => g.names().length === 1);
});

test('指示欄の行: 登録した順にボタンを並べる。対象が今の画面にない指示は押せず、理由を表示する', async (t) => {
  const g = await screen(t, [row('a', { name: '全体' }), row('b', { name: '1 件', target: 'step' })]);
  let at = { checklistId: 'c1', stepId: 'x' };
  const ran = [];
  const bar = g.api.bar({ context: () => at, onRun: (s) => ran.push(s.name) });
  g.d.body.append(bar.node);
  assert.deepEqual([...bar.node.querySelectorAll('button:not([hidden])')].map((b) => b.textContent), ['登録・編集…']);
  await g.api.load();
  const buttons = () => [...bar.node.querySelectorAll('.cs-run')];
  assert.deepEqual(buttons().map((b) => [b.textContent, b.disabled]), [['全体', false], ['1 件', false]]);
  click(buttons()[1]);
  at = { checklistId: 'c1', stepId: null }; bar.sync();
  assert.deepEqual(buttons().map((b) => b.disabled), [false, true]);
  assert.match(bar.node.querySelector('#cs-note').textContent, /手順を 1 件だけ表示/);
  at = {}; // 画面の移動を知る前に押された時も、送らない
  click(buttons()[0]);
  assert.deepEqual(ran, ['1 件']);
  assert.match(bar.node.querySelector('#cs-note').textContent, /手順書を開くと使えます/);
  at = { checklistId: 'c1', stepId: 'x', busy: true }; bar.sync();
  assert.ok(buttons().every((b) => b.disabled));
});
