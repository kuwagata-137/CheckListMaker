'use strict';
// プログラム・図・合成を指示の処理につなぐ部品（claude-flow-make.js）の試験（docs/design-ai-editing.md 8 章・9 章）。
// 隔離・図・合成の部品は、偽の物に替える。本物の画像での確認は claudeflowmake.browser.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const src = (name) => require(path.join(ROOT, 'artifact', 'src', name));
const Ops = require('../checklist-ops.js');
const Changes = src('claude-changes.js');
const Flow = src('claude-flow.js');
const Protocol = src('claude-protocol.js');
const ResultText = src('claude-result-text.js');
const Sandbox = src('claude-sandbox.js');
const Figure = src('claude-figure.js');
const Compose = src('claude-compose.js');
src('claude-flow-plans.js');
const Make = src('claude-flow-make.js');

const clone = (v) => JSON.parse(JSON.stringify(v));
const PX = 'data:image/png;base64,iVBORw0KGgo=';
const lines = (...rows) => rows.map((x) => JSON.stringify(x)).join('\n');
const DONE = { done: true, summary: '要約' };
const ON = { ok: true, reason: null };
const svg = (t = 'A') => `<svg width="400" height="300"><text>${t}</text></svg>`;
const step = (i, more) => Object.assign({ id: `s${i}`, text: `手順${i}`, done: false, note: '', caution: '', time: '10', body: '', images: [] }, more);

// 画像を、図の元と一緒に持つ下書き。本物（index.html の openDraft）と同じ決まりで、whole と印 MADE を扱う
function draftOf(store, log) {
  const before = clone(store.state.checklists);
  let state = clone(store.state);
  const changes = [];
  let n = 0;
  const all = () => state.checklists.flatMap((c) => c.sections.flatMap((s) => s.items));
  const at = (id) => { const m = /^(.*)#(\d+)$/.exec(id) || []; const it = all().find((x) => x.id === m[1]); return it && it.images[m[2]] ? { it, i: Number(m[2]) } : null; };
  const editOf = (made) => (made.kind === 'figure' ? { v: 1, base: '', strokes: '', objects: [], figure: { v: 1, title: made.title, svg: made.svg } } : null);
  return {
    rebase: () => ({ dropped: [] }), dispose() {}, snapshot: () => null, pixels: async () => null, duplicates: async () => ({ images: [], texts: [] }),
    getMany: async (ids) => Ops.outlineState(state, { checklistIds: ids }),
    imageIdOf(ref) { for (const it of all()) { const i = it.images.indexOf(ref); if (i >= 0) return `${it.id}#${i}`; } return null; },
    fullImage: async (id) => { const f = at(id); if (!f) throw new Error('ない'); log.read.push(f.it.images[f.i]); return { ref: f.it.images[f.i], url: f.it.images[f.i] }; },
    urlOf: async (ref) => { log.read.push(ref); return ref; },
    figureOf(id) { const f = at(id); const e = f && (f.it.imageEdits || [])[f.i]; return e && e.figure ? { title: e.figure.title, svg: e.figure.svg, marked: !!e.objects.length } : null; },
    figuresIn(ids) { return all().filter((it) => ids.includes(it.id)).flatMap((it) => it.images.map((_, i) => { const f = this.figureOf(`${it.id}#${i}`); return f && { imageId: `${it.id}#${i}`, ...f }; }).filter(Boolean)); },
    async apply(operations, o) {
      log.applied.push(operations);
      const r = Ops.applyOperations(state, operations, { checklistId: o.checklistId, only: o.only || null });
      if (o.whole && r.rejected.length) return { changes: [], rejected: r.rejected, created: [], deleted: [], drawn: [] };
      state = r.state;
      changes.push(...r.changes);
      const drawn = [];
      const put = (a, made, from) => {
        const it = all().find((x) => x.id === a.stepId);
        n += 1;
        it.images[a.index] = `${PX}${n}`;
        it.imageEdits = it.images.map((_, i) => (i === a.index ? editOf(made) : (it.imageEdits || [])[i] || null));
        drawn.push({ ref: it.images[a.index], from: from ? from(it) : null, stepId: it.id, area: null, made });
      };
      for (const m of r.imageRemakes || []) { const old = all().find((x) => x.id === m.stepId).images[m.index]; put(m, m.made, () => old); }
      for (const a of r.imageAdds || []) if (a.made) put(a, a.made);
      return { changes: r.changes, rejected: r.rejected, created: r.created, deleted: r.deleted, drawn };
    },
    preview() { const after = clone(state.checklists); return { before, after, changes, request: Changes.build([{ before, after, changes }]) }; },
    async commit({ request }) {
      store.state.checklists = clone(state.checklists);
      return { ok: true, record: { before, after: clone(state.checklists), changes }, request, changes, created: [], deleted: [], unapplied: [], images: all().flatMap((it) => it.images) };
    },
  };
}
function fake(t, target, name, value) { const old = target[name]; target[name] = value; t.after(() => { target[name] = old; }); }
const okFigure = async (s) => ({ ok: true, svg: s, width: 400, height: 300, dataUrl: `${PX}AAAA`, imageWidth: 800, imageHeight: 600, dropped: [], recolored: false, problems: [], poor: [] });
const okCompose = async (spec, load) => { for (const id of Compose.imageIds(spec)) await load(id); return { ok: true, dataUrl: `${PX}BBBB`, imageWidth: 10, imageHeight: 10, notes: [] }; };

async function run({ answers, steps = [step(1), step(2), step(3)], caps = {}, images = null, job = {}, approve = 'all', limits, signal, ...more }) {
  const store = { state: { settings: {}, checklists: [{ id: 'c1', title: '見本', type: 'template', sections: [{ id: 'p1', title: '準備', items: steps }] }] } };
  const log = { prompts: [], progress: [], applied: [], approved: [], read: [] };
  const result = await Flow.run({
    jobs: [{ scope: { target: 'current', checklistIds: ['c1'], checklistId: 'c1', selectedStepIds: [], label: 'この手順書' }, instruction: '直して', attachments: [], attachmentBlobs: [], attachedNames: [], ...job }],
    bridge: { openDraft: () => draftOf(store, log) }, lists: ['c1'], limits, signal,
    caps: { images: images || { ok: false, reason: 'unsupported', maxCount: 0 }, run: { ...ON }, figure: { ...ON }, compose: { ...ON }, ...caps },
    ask: async (prompt) => { log.prompts.push(prompt); assert.ok(answers.length, `返事を用意していない送信:\n${prompt.slice(-900)}`); const a = answers.shift(); return { text: typeof a === 'function' ? a(prompt) : a, truncated: false }; },
    images: { prepare: async (list, room) => { const items = list.slice(0, room).map((x) => ({ id: x.id || x, area: null })); return { blobs: items.map(() => ({})), ids: items.map((x) => x.id), items }; }, pixels: async () => null, encodeSheet: async () => null },
    ui: { ask: async () => ({ kind: 'auto' }), approve: async (x) => { log.approved.push(x); return approve; }, limit: async () => 'discard', choose: async (x) => { x.ready(); log.view = x.plans.places().map((p) => x.plans.view(p.id)); return Object.fromEntries(x.plans.places().map((p) => [p.id, 1])); } },
    onProgress: (p) => log.progress.push(p.label || ''),
    common: { ops: Ops, attachmentSection: () => '', maxPromptBytes: 262144, today: '2026-12-23', editEdge: 1024, mark: 'M4RK' }, ...more,
  });
  assert.equal(answers.length, 0, '用意した返事を使い切る');
  return { result, log, items: store.state.checklists[0].sections[0].items, labels: result.changes.map((c) => c.label) };
}
const SEE = { ok: true, reason: null, maxCount: 4 };
const program = (code = 'x', title = '時間を 2 倍') => ({ op: 'run', title, code });
const placeOf = () => ({ no: 1, where: '' });

// ---- プログラム（8-1・8-2） ----------------------------------------------------------
test('プログラム: 対象の手順書の全体を渡し、返った操作を確かめてから適用する。件数と見本を見せ、［変更の一覧］に題を残す', async (t) => {
  let given = null;
  fake(t, Sandbox, 'run', async (o) => { given = o; return { ok: true, ms: 1, operations: o.data.checklists[0].sections[0].steps.map((s) => ({ op: 'updateStep', stepId: s.id, time: String(s.time * 2) })) }; });
  const r = await run({ answers: [lines(program()), lines({ done: true, whole: true, summary: '時間を直しました。' })] });
  assert.deepEqual(Object.keys(given.data).sort(), ['checklistId', 'checklists', 'selectedStepIds', 'today']);
  assert.equal(given.data.checklists[0].sections[0].steps.length, 3);
  assert.deepEqual(r.items.map((x) => x.time), ['20', '20', '20']);
  assert.match(r.log.prompts[1], /プログラム「時間を 2 倍」: 受け付けました（3 件を変更）/);
  assert.match(r.log.prompts[1], /手順 1: 時間 「10」 → 「20」/);
  assert.match(r.log.prompts[1], /# 実行したプログラム\n/);
  assert.ok(r.result.changes.every((c) => c.program === '時間を 2 倍'));
  assert.equal(ResultText.summary(r.result), 'プログラム「時間を 2 倍」で 3 件をまとめて編集しました。\n時間を直しました。');
  assert.ok(r.log.progress.includes('プログラムで一括編集しています'));
});
test('プログラム: 1 件でも受け付けない操作があれば、何も適用せず、理由を渡して直させる', async (t) => {
  const replies = [[{ op: 'updateStep', stepId: 's1', note: 'A' }, { op: 'updateStep', stepId: 'ない', note: 'B' }], [{ op: 'updateStep', stepId: 's1', note: 'C' }]];
  fake(t, Sandbox, 'run', async () => ({ ok: true, ms: 1, operations: replies.shift() }));
  const r = await run({ answers: [lines(program(), DONE), (p) => { assert.match(p, /次の操作を受け付けませんでした。\n.*ない/); assert.match(p, /何も変わっていません/); return lines(program(), DONE); }, lines(DONE)] });
  assert.deepEqual(r.items.map((x) => x.note), ['C', '', '']);
  assert.deepEqual(r.result.rejected, []);
});
test('プログラム: 誤りは 2 回まで直させる。直らない時は、反映していないことを結果に書く', async (t) => {
  fake(t, Sandbox, 'run', async () => ({ ok: false, error: { kind: 'runtime', message: 'x is not defined', name: 'ReferenceError', line: 2, fixable: true } }));
  const r = await run({ answers: [lines(program()), (p) => { assert.match(p, /誤り — [^]*x is not defined/); return lines(program()); }, lines(program())] });
  assert.equal(r.log.prompts.length, 3);
  assert.deepEqual(r.result.rejected, ['プログラム「時間を 2 倍」は、誤りを直せなかったため、反映していません。']);
  assert.equal(r.result.ended, 'nothing');
});
test('プログラム: 同じ返事の操作を先に入れてから動かす。1 件も返らない時は知らせ、変える所がないと答えたら終わる', async (t) => {
  let note = '';
  fake(t, Sandbox, 'run', async (o) => { note = o.data.checklists[0].sections[0].steps[0].note; return { ok: true, ms: 1, operations: [] }; });
  const r = await run({ answers: [lines({ op: 'updateStep', stepId: 's1', note: '先' }, program()), (p) => { assert.match(p, /1 件も返りませんでした/); return lines(DONE); }] });
  assert.equal(note, '先');
  assert.equal(r.items[0].note, '先');
  assert.deepEqual(r.result.rejected, []);
});
test('プログラム: 20 件以上の変更と、手順の削除では、反映の前に確認する', async (t) => {
  const steps = Array.from({ length: 25 }, (_, i) => step(i));
  fake(t, Sandbox, 'run', async (o) => ({ ok: true, ms: 1, operations: o.data.checklists[0].sections[0].steps.map((s) => ({ op: 'updateStep', stepId: s.id, note: '新' })) }));
  const many = await run({ steps: clone(steps), approve: 'discard', answers: [lines(program()), lines(DONE)] });
  assert.equal(many.log.approved[0].measure.changed, 25);
  assert.equal(many.items[0].note, '');
  assert.match(many.log.prompts[1], /（略）/);
  fake(t, Sandbox, 'run', async () => ({ ok: true, ms: 1, operations: [{ op: 'deleteStep', stepId: 's1' }] }));
  const gone = await run({ steps: clone(steps), answers: [lines(program()), lines(DONE)] });
  assert.equal(gone.log.approved[0].measure.deletes.length, 1);
});
test('プログラム: 使えない画面では説明せず、使われても動かさない。必要だった時だけ、その文を表示する', async (t) => {
  fake(t, Sandbox, 'run', async () => assert.fail('動かさない'));
  const r = await run({ caps: { run: { ok: false, reason: 'unsupported' } }, answers: [lines(program(), DONE), lines({ op: 'updateStep', stepId: 's1', note: 'A' }, { ...DONE, wanted: ['run'] })] });
  assert.doesNotMatch(r.log.prompts[0], /"op":"run"/);
  assert.match(r.log.prompts[0], /プログラム（run）を使えません/);
  assert.match(r.result.notices.join(), /Claude が 1 件ずつ書き換えました/);
});
test('プログラム: 途中で止めた時は、何も反映しない', async (t) => {
  const ctl = new AbortController();
  fake(t, Sandbox, 'run', async ({ signal }) => { assert.equal(signal, ctl.signal); ctl.abort(); return { ok: false, error: { kind: 'aborted', message: '', fixable: false } }; });
  const r = await run({ signal: ctl.signal, answers: [lines({ op: 'updateStep', stepId: 's1', note: 'A' }, program())] });
  assert.equal(r.result.ended, 'cancelled');
  assert.equal(r.items[0].note, '');
});
test('手順別AI編集と指摘の修正（使える操作が決まっている指示）では、プログラム・図・合成を使わせない', async (t) => {
  fake(t, Sandbox, 'run', async () => assert.fail('動かさない'));
  fake(t, Figure, 'make', async () => assert.fail('作らない'));
  const r = await run({ images: SEE, job: { only: { ops: ['updateStep'], steps: ['s1'], fields: ['note'] } }, answers: [lines(program(), { op: 'figure', stepId: 's1', title: '流れ', svg: svg() }, DONE), lines(DONE)] });
  assert.doesNotMatch(r.log.prompts[0], /"op":"(run|figure|compose)"|プログラム（run）|図（figure）/);
  assert.equal(r.result.ended, 'nothing');
  assert.deepEqual(r.result.notices, []);
});

// ---- 図（8-3・8-5） --------------------------------------------------------------
test('図: 画像として追加し、元の SVG を残す。画像で確かめ、違う時は図の元を直させる', async (t) => {
  fake(t, Figure, 'make', okFigure);
  const r0 = {};
  const r = await run({ images: SEE, answers: [(p) => { r0.p = p; return lines({ op: 'figure', stepId: 's1', title: '流れ', svg: svg() }, DONE); },
    (p) => { assert.match(r0.p, /図は「命令」の figure、画像の合成は「命令」の compose で作る/); assert.match(p, /画像を確かめる担当者/); assert.match(p, /"figure":\{"title":"流れ","svg":"<svg/); assert.doesNotMatch(p, /"op":"editImage"/); return lines({ op: 'figure', imageId: 's1#0', svg: svg('B') }); },
    lines({ image: 's1#0', ok: true })] });
  assert.equal(r.items[0].images.length, 1);
  assert.deepEqual(r.items[0].imageEdits[0].figure, { v: 1, title: '流れ', svg: svg('B') });
  assert.match(r.labels[0], /手順 1.*に図「流れ」を追加/);
  assert.match(ResultText.summary(r.result), /作った図を画像で確かめ、1 回直しました。/);
  assert.ok(r.log.progress.includes('図を作成しています'));
  assert.ok(r.log.progress.some((x) => x.startsWith('作った図を画像で確かめています')));
});
test('図: 作れない時は、誤りを渡して直させる。直らない時は、作れなかったことを結果に書く', async (t) => {
  fake(t, Figure, 'make', async (s) => (/だめ/.test(s) ? { ok: false, error: { kind: 'format', message: 'SVG を読めません。' } } : okFigure(s)));
  const bad = { op: 'figure', stepId: 's1', title: '流れ', svg: svg('だめ') };
  const fixed = await run({ answers: [lines(bad, DONE), (p) => { assert.match(p, /figure「流れ」: 誤り — SVG を読めません。/); return lines({ ...bad, svg: svg() }, DONE); }] });
  assert.equal(fixed.items[0].images.length, 1);
  assert.deepEqual(fixed.result.rejected, []);
  const not = await run({ answers: [lines({ op: 'updateStep', stepId: 's2', note: 'A' }, bad, DONE), lines(bad, DONE), lines(bad, DONE)] });
  assert.deepEqual(not.result.rejected, ['図「流れ」を作れませんでした。内容を短くするか、言い方を変えて、もう一度指示してください。']);
  assert.equal(not.items[1].note, 'A', '図のほかの編集は残る');
});
test('図: 前に作った図は、元の SVG を渡してから直させる。見ていない図の書き直しは受け付けない', async (t) => {
  fake(t, Figure, 'make', okFigure);
  const steps = [step(1, { images: [`${PX}f`], imageEdits: [{ v: 1, base: '', strokes: '', objects: [], figure: { v: 1, title: '前の図', svg: svg('OLD') } }] }), step(2)];
  const fix = { op: 'figure', imageId: 's1#0', svg: svg('NEW') };
  const picked = await run({ steps: clone(steps), job: { scope: { target: 'current', checklistIds: ['c1'], checklistId: 'c1', selectedStepIds: ['s1'], label: '' } }, answers: [(p) => { assert.match(p, /# 図の元の SVG[^]*題: 前の図\n<svg[^]*OLD/); return lines(fix, DONE); }] });
  assert.equal(picked.items[0].imageEdits[0].figure.svg, svg('NEW'));
  assert.match(picked.labels[0], /の図「前の図」を変更/);
  const blind = await run({ steps: clone(steps), answers: [(p) => { assert.doesNotMatch(p, /OLD/); assert.match(p, /"figure":\{"title":"前の図"\}/); return lines(fix, DONE); }, (p) => { assert.match(p, /元の SVG を見ずに書いた図は使えません[^]*OLD/); return lines(fix, DONE); }] });
  assert.equal(blind.items[0].imageEdits[0].figure.svg, svg('NEW'));
  const look = await run({ steps: clone(steps), images: SEE, answers: [lines({ op: 'look', images: [{ id: 's1#0' }] }), (p) => { assert.match(p, /# 図の元の SVG[^]*OLD/); return lines(DONE); }] });
  assert.equal(look.result.ended, 'nothing');
});
test('図: 図でない画像の作り直しと、アプリの中だけの操作（remakeImage）は受け付けない', async (t) => {
  fake(t, Figure, 'make', okFigure);
  const steps = () => [step(1, { images: [`${PX}photo`] }), step(2)];
  const a = await run({ steps: steps(), answers: [lines({ op: 'figure', imageId: 's1#0', title: 'x', svg: svg() }, DONE), (p) => { assert.match(p, /figure で作った図ではない/); return lines(DONE); }] });
  assert.deepEqual(a.items[0].images, [`${PX}photo`]);
  const b = await run({ steps: steps(), answers: [lines({ op: 'remakeImage', imageId: 's1#0', made: { kind: 'figure', svg: svg() }, 'Symbol(made)': {} }, DONE), lines(DONE)] });
  assert.match(b.result.rejected.join() + b.log.prompts[1], /「remakeImage」という操作はありません/);
  assert.deepEqual(b.items[0].images, [`${PX}photo`]);
});
test('図: 読みにくい文字が残った時は、結果に書く。画像を見せられない画面では、できた所で直させる', async (t) => {
  fake(t, Figure, 'make', async (s) => ({ ...(await okFigure(s)), poor: ['薄い字'], problems: ['文字「薄い字」が、読みにくい色です。'] }));
  const op = { op: 'figure', stepId: 's1', title: '流れ', svg: svg() };
  const r = await run({ images: SEE, answers: [lines(op, DONE), (p) => { assert.match(p, /文字「薄い字」が、読みにくい色です。/); return lines({ image: 's1#0', ok: true }); }] });
  assert.match(ResultText.notes(r.result, placeOf).join('\n'), /手順 1 の図「流れ」に、読みにくい可能性がある文字があります（「薄い字」）/);
  const no = await run({ answers: [lines(op, DONE), (p) => { assert.match(p, /図「流れ」を作りましたが、読みにくい所があります/); return lines(DONE); }] });
  assert.equal(no.items[0].images.length, 1);
  assert.match(ResultText.notes(no.result, placeOf).join('\n'), /作った図は、正しくできていることを確かめられませんでした/);
});
test('図: 途中で使えないと分かった時は、それを Claude に伝え、使えない働きとして表示する', async (t) => {
  fake(t, Figure, 'make', async () => ({ ok: false, error: { kind: 'start', message: 'x' } }));
  const r = await run({ answers: [lines({ op: 'figure', stepId: 's1', title: '流れ', svg: svg() }, DONE), (p) => { assert.match(p, /図（figure）を作れません/); return lines(DONE); }] });
  assert.match(r.result.notices.join(), /この画面では図を作れません/);
});

// ---- 合成（8-4・8-5） ------------------------------------------------------------
test('合成: 元の画像を残し、そのすぐ後ろに追加する。確認で直す時は、変える項目だけを受け取り、同じ元の画像を使う', async (t) => {
  let spec = null;
  fake(t, Compose, 'make', async (s, load) => { spec = s; return okCompose(s, load); });
  const steps = [step(1, { images: [`${PX}x`, `${PX}y`, `${PX}z`] }), step(2)];
  const r = await run({ steps, images: SEE, answers: [lines({ op: 'compose', kind: 'join', images: ['s1#0', 's1#1'], direction: 'row' }, DONE),
    (p) => { assert.match(p, /"compose":\{"kind":"join"/); return lines({ op: 'compose', imageId: 's1#2', direction: 'column' }); }, lines({ image: 's1#2', ok: true })] });
  assert.deepEqual([r.items[0].images.length, r.items[0].images[0], r.items[0].images[1], r.items[0].images[3]], [4, `${PX}x`, `${PX}y`, `${PX}z`]);
  assert.deepEqual([spec.direction, spec.images], ['column', ['s1#0', 's1#1']]);
  assert.deepEqual(r.log.read, [`${PX}x`, `${PX}y`, `${PX}x`, `${PX}y`]);
  assert.match(r.labels[0], /に合成した画像を追加（画像 2 枚を/);
  assert.match(ResultText.summary(r.result), /合成した画像を画像で確かめ、1 回直しました。/);
});
test('合成: 画像を見せられない画面では使わせない。同じ返事で枠を付けた画像は、次の返事で合成させる', async (t) => {
  fake(t, Compose, 'make', okCompose);
  const steps = () => [step(1, { images: [`${PX}x`] })];
  const op = { op: 'compose', kind: 'pad', image: 's1#0', right: 30 };
  const no = await run({ steps: steps(), answers: [(p) => { assert.doesNotMatch(p, /"op":"compose"/); return lines({ ...DONE, wanted: ['compose'] }); }] });
  assert.match(no.result.notices.join(), /合成できません/);
  const r = await run({ steps: steps(), images: SEE, answers: [lines({ op: 'editImage', imageId: 's1#0', add: [{ type: 'rect', x: 1, y: 1, w: 5, h: 5 }] }, op, DONE), (p) => { assert.match(p, /同じ返事で変えた画像は、まだ使えません/); return lines(op, DONE); }, (p) => lines({ image: 's1#1', ok: true })] });
  assert.equal(r.items[0].images.length, 2);
  assert.deepEqual(r.result.rejected, []);
});
test('図と合成の操作も、範囲の指定などの確かめ（Protocol.filters）を、画像を作る前に通る', async (t) => {
  fake(t, Figure, 'make', async () => assert.fail('外した操作の図は作らない'));
  const filter = (operations) => ({ operations: operations.filter((x) => x.op !== 'figure'), rejected: operations.some((x) => x.op === 'figure') ? ['範囲の外です'] : [] });
  Protocol.filters.push(filter);
  t.after(() => Protocol.filters.splice(Protocol.filters.indexOf(filter), 1));
  const r = await run({ answers: [lines({ op: 'figure', stepId: 's1', title: '流れ', svg: svg() }, DONE)] });
  assert.deepEqual(r.result.rejected, ['範囲の外です']);
});

// ---- 案の比較 ------------------------------------------------------------------
test('案の比較: 図も案として比べられ、選んだ案だけを反映する。プログラムは説明しない', async (t) => {
  fake(t, Figure, 'make', okFigure);
  const plan = (no, title, s) => ({ op: 'plan', place: 'p1', plan: no, title, operations: [{ op: 'figure', stepId: 's1', title, svg: svg(s) }] });
  const r = await run({ compare: true, images: SEE, answers: [(p) => { assert.match(p, /図（figure）と画像の合成（compose）も/); assert.doesNotMatch(p, /"op":"run"/); return lines(plan(1, '横の流れ', 'A'), plan(2, '縦の流れ', 'B'), DONE); },
    (p) => { const ids = [...p.matchAll(/"image":"([^"]+)"|"imageId":"([^"]+-\d:[^"]+)"/g)].map((m) => m[1] || m[2]).filter((x) => /:/.test(x)); return lines(...[...new Set(ids)].map((image) => ({ image, ok: true }))); }] });
  assert.equal(r.log.view[0].plans.length, 2);
  assert.equal(r.items[0].images.length, 1);
  assert.equal(r.items[0].imageEdits[0].figure.title, '横の流れ');
});
test('案の比較: 作れない図だけの案は使わず、図の元の SVG や誤りの細かい文を、案の説明に出さない', async (t) => {
  fake(t, Figure, 'make', async (s) => (/だめ/.test(s) ? { ok: false, error: { kind: 'format', message: 'SVG を読めません。' } } : okFigure(s)));
  const plan = (no, title, ...operations) => ({ op: 'plan', place: 'p1', plan: no, title, operations });
  const r = await run({ compare: true, answers: [lines(plan(1, '図を付ける', { op: 'updateStep', stepId: 's1', note: 'A' }, { op: 'figure', stepId: 's1', title: '流れ', svg: svg('だめ') }), plan(2, '短く', { op: 'updateStep', stepId: 's1', note: 'B' }), DONE)] });
  assert.deepEqual(r.log.view[0].plans[0].notes, ['図「流れ」を作れませんでした']);
  assert.equal(r.items[0].note, 'A');
  const only = (s) => lines(plan(1, '図だけ', { op: 'figure', stepId: 's1', title: '流れ', svg: svg(s) }), DONE);
  const retry = await run({ compare: true, answers: [only('だめ'), (p) => { assert.match(p, /# 作れなかった図と合成\nfigure「流れ」: 誤り — SVG を読めません。/); return only('よい'); }] });
  assert.equal(retry.items[0].images.length, 1);
});
test('見本の文: 変わった所の前後を書き、追加・削除・移動も書く', () => {
  const st = (id, no, more) => ({ id, no, text: id, note: '', body: '', time: '', images: [], ...more });
  const list = (...steps) => [{ id: 'c', sections: [{ id: 's', steps }] }];
  const text = Make.sampleText(list(st('a', 1, { body: `${'あ'.repeat(400)}旧` }), st('b', 2)), list(st('a', 1, { body: `${'あ'.repeat(400)}新` }), st('n', 2)));
  assert.match(text, /^手順 1: 本文 「…あ+旧」 → 「…あ+新」\n手順 2（追加）: 「n」\n手順 2（変更前の番号。削除）: 「b」$/);
});
