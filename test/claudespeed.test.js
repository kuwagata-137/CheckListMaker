'use strict';
// 変更が多い時の時間と、件数の文と変更の一覧の数え方（docs/spec-ai-panel.md 3.1・8.1、docs/design-ai-editing.md 5 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const Ops = require('../checklist-ops.js');
const Changes = require(path.join(ROOT, 'artifact', 'src', 'claude-changes.js'));
const Approval = require(path.join(ROOT, 'artifact', 'src', 'claude-approval.js'));
const R = require('./fake-random');

// 何回かに分けた操作を、下書きと同じく 1 回分にまとめる
function tidied(before, batches) {
  let lists = before;
  const all = [];
  for (const ops of batches) {
    const r = R.applyOps(lists, typeof ops === 'function' ? ops(lists) : ops);
    lists = r.lists;
    all.push(...r.changes);
    if (!lists.length) break;
  }
  const changes = Changes.tidy(all, before, lists);
  const request = Changes.build([{ before, after: lists, changes }]);
  const m = Approval.measure({ request, changes, before, after: lists });
  return { before, after: lists, changes, request, m, rows: Approval.rowsOf(request, m) };
}
const plain = (lists) => JSON.stringify(lists.map(({ updatedAt, ...c }) => c));

// ---- 時間 --------------------------------------------------------------------------
// 直す前は、手順の数の 2 乗から 3 乗の時間がかかり、1,000 件の反映の準備だけで 7 秒を超えた。
// 計算機の混み具合で不合格にならないよう、上限は実際の時間（1,000 件で 0.2 秒）より大きくする
const LIMIT_MS = 5000;
const many = (n) => {
  const items = Array.from({ length: n }, (_, i) => ({ id: `L${i}`, text: `手順${i}`, done: false, caution: '', note: '', time: '', body: `<p>本文 ${i}</p>`, images: [`p${i}`] }));
  return [{ id: 'c1', title: '長い手順書', type: 'template', updatedAt: 1, sections: [{ id: 's1', title: '前半', items }, { id: 's2', title: '後半', items: [{ id: 'z', text: '終わり', done: false, note: '', time: '', body: '', images: [] }] }] }];
};
const KINDS = {
  'メモの変更': (i) => ({ op: 'updateStep', stepId: `L${i}`, note: `n${i}` }),
  '手順の追加': (i) => ({ op: 'addStep', sectionId: 's2', text: `追加${i}` }),
  '手順の削除': (i) => ({ op: 'deleteStep', stepId: `L${i}` }),
  'ほかのフェーズへの移動': (i) => ({ op: 'moveStep', stepId: `L${i}`, sectionId: 's2' }),
  '統合': (i) => (i % 2 ? { op: 'mergeSteps', stepId: `L${i}`, intoStepId: `L${i - 1}` } : { op: 'updateStep', stepId: `L${i}`, note: 'm' }),
};
for (const [name, make] of Object.entries(KINDS)) {
  test(`速さ: 1,000 件の${name}で、数える・反映の準備・元に戻す処理が、件数の 2 乗の時間にならない`, () => {
    const before = many(1000);
    const x = tidied(before, [Array.from({ length: 1000 }, (_, i) => make(i))]);
    const ids = x.request.units.map((u) => u.id);
    const t0 = performance.now();
    const r = Changes.carry(JSON.parse(JSON.stringify(before)), x.request, ids, { now: 3000 });
    const back = Changes.undo(x.after, x.request, ids, { now: 3000 });
    Changes.renumber(x.request, x.after, () => '');
    Changes.standing(x.after, x.request);
    Approval.measure({ request: x.request, changes: x.changes, before, after: x.after });
    const ms = performance.now() - t0;
    assert.ok(ms < LIMIT_MS, `${Math.round(ms)} ミリ秒`);
    assert.deepEqual([r.failed, back.failed], [[], []]);
    assert.equal(plain(r.checklists), plain(x.after));
    assert.deepEqual(back.checklists, before);
  });
}

// ---- 件数 --------------------------------------------------------------------------
test('件数: 変更の一覧の行の数は、件数と同じになる。1 件ずつ戻すと、その枠の行に書いた物だけが戻る。行がない時は、手順書も変わらない（無作為）', () => {
  let grouped = 0;
  let none = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const pick = R.rng(Math.imul(seed, 2654435761));
    const x = tidied(R.twoBooks(), Array.from({ length: 1 + pick(3) }, () => (lists) => R.randomOps(lists, pick, 7)));
    const all = [...x.rows.values()].flat();
    const memo = `seed ${seed}: ${all.map(Approval.rowText).join('、')}`;
    assert.equal(all.length, Approval.total(x.m), memo);
    assert.ok(all.every((row) => Approval.rowText(row)), `文のない行 ${memo}`);
    // 1 行の中に、同じ文が 2 回出てこない
    for (const row of all) { const texts = Approval.rowText(row).split('、').map((t) => t.replace(/^(?:「[^」]*」の)?手順 \d+「[^」]*」の(?=[^「]*$)/, '')); assert.equal(new Set(texts).size, texts.length, `${texts}`); }
    assert.deepEqual([...x.rows.keys()].sort(), x.request.units.map((u) => u.id).sort(), memo);
    if (all.length > x.rows.size) grouped++;
    // 書かないのは、反映した後に残らない手順への変更だけ
    const live = new Set(R.stepsIn(x.after).map((it) => it.id));
    const used = new Set(all.flatMap((row) => row.changes));
    for (const c of x.request.changes) if (!used.has(c)) assert.ok(c.stepId && !live.has(c.stepId), `${c.label} ${memo}`);
    // 残る手順の変更は、その手順の行に載る（統合や画像の移動の行に紛れない）
    for (const row of all) for (const c of row.changes) if (c.kind === 'updateStep' && live.has(c.stepId)) assert.equal(row.key, `step:${c.stepId}`, `${c.label} ${memo}`);
    // 内容が変わった手順は、行のどれかに出てくる
    const named = new Set(all.flatMap((row) => [row.key.replace(/^step:/, ''), ...row.changes.flatMap((c) => [c.stepId, c.fromStepId])]));
    const was = new Map(R.stepsIn(x.before).map((it) => [it.id, JSON.stringify(it)]));
    for (const it of R.stepsIn(x.after)) if (was.has(it.id) && was.get(it.id) !== JSON.stringify({ ...it, done: JSON.parse(was.get(it.id)).done })) assert.ok(named.has(it.id), `手順 ${it.id} の行がない ${memo}`);
    // 1 件だけ戻した時に変わる物を数え直すと、その枠の行と同じ
    const keys = (items) => items.map((i) => i.key).sort().join('、');
    for (const u of x.request.units) {
      const back = Changes.undo(x.after, x.request, [u.id], { now: 3000 }).checklists;
      const one = { request: Changes.build([{ before: back, after: x.after, changes: u.changes }]), changes: u.changes, before: back, after: x.after };
      assert.equal(keys(Approval.measure(one).items), keys(x.m.items.filter((i) => i.unitId === u.id)), memo);
    }
    if (!x.request.units.length) { none++; assert.equal(plain(x.after), plain(x.before), memo); }
    // 書かなかった操作があっても、無作為の順に 1 件ずつ戻すと、元の内容になる
    const undone = new Set();
    let lists = x.after;
    for (const ids = x.request.units.map((u) => u.id); ids.length;) {
      const [id] = ids.splice(pick(ids.length), 1);
      const r = Changes.undo(lists, x.request, [id], { now: 3000, undone });
      assert.deepEqual(r.failed, [], memo);
      lists = r.checklists;
      undone.add(id);
    }
    assert.equal(plain(lists), plain(x.before), memo);
  }
  assert.ok(grouped > 300 && none > 3, `${grouped} ${none}`);
});

test('変更の一覧: 1 行の中で同じ文を繰り返さない。欄の名前・画像の枚数・表紙の項目は 1 つの文にまとめ、分類は最後の物だけを書く', () => {
  const rows = (...batches) => { const x = tidied(R.twoBooks(), batches); assert.equal([...x.rows.values()].flat().length, Approval.total(x.m)); return x.request.units.map((u) => x.rows.get(u.id).map(Approval.rowText).join('／')); };
  const up = (stepId, more) => ({ op: 'updateStep', stepId, ...more });
  const merge = { op: 'mergeSteps', stepId: 'b', intoStepId: 'a' };
  // 反映の前の文（まとめる前の変更）でも同じ
  const change = (tail, kind = 'updateStep') => ({ kind, stepId: 'd', label: `手順 4「入力する」${tail}`, parts: [{ id: 'd', text: '入力する' }, tail] });
  assert.equal(Approval.rowText({ changes: [change('の本文を変更'), change('の本文を変更')] }), '手順 4「入力する」の本文を変更');
  assert.equal(Approval.rowText({ changes: [change('の画像を 1 枚削除', 'removeImage'), change('の本文を変更'), change('の画像を 1 枚削除', 'removeImage'), change('の注意・本文を変更'), change('を移動', 'moveStep')] }), '手順 4「入力する」の画像を 2 枚削除、本文・注意を変更、移動');
  assert.equal(Approval.rowText({ changes: [change('の画像を手順 5「送る」へコピー', 'copyImage'), change('の画像を手順 5「送る」へコピー', 'copyImage')] }), '手順 4「入力する」の画像 2 枚を手順 5「送る」へコピー');
  assert.deepEqual(rows([{ op: 'updateChecklist', checklistId: 'c1', category: '経理' }], [{ op: 'updateChecklist', checklistId: 'c1', category: '総務' }]), ['分類を「総務」に変更']);
  assert.deepEqual(rows([{ op: 'updateCover', checklistId: 'c1', author: '総務' }], [{ op: 'updateCover', checklistId: 'c1', author: '経理', version: '2', accent: '#112233' }]), ['表紙を変更（作成者・版数・差し色）']);
  assert.equal((rows([up('b', { caution: 'x' }), up('b', { caution: 'y' }), merge]).join().match(/の?注意を変更/g) || []).length <= 1, true);
});

test('件数: 場面ごとの、変更の一覧の行', () => {
  // 1 行が 1 件。［元に戻す］が 1 つの枠は、「／」でつなぐ
  const rows = (batches) => { const x = tidied(R.twoBooks(), batches); assert.equal([...x.rows.values()].flat().length, Approval.total(x.m)); return x.request.units.map((u) => x.rows.get(u.id).map(Approval.rowText).join('／')); };
  const go = (...ops) => rows([ops]);
  const move = { op: 'moveImage', imageId: 'a#0', toStepId: 'e' };
  const merge = { op: 'mergeSteps', stepId: 'b', intoStepId: 'a' };
  const note = (stepId) => ({ op: 'updateStep', stepId, note: '新しいメモ' });
  assert.deepEqual(go(note('a'), { op: 'updateStep', stepId: 'a', time: '5' }, { op: 'removeImage', imageId: 'a#0' }), ['手順 1「領収書を集める」のメモ・所要時間を変更（所要時間 なし → 5 分）、画像を 1 枚削除'], '手順 1 件の変更は、何か所でも 1 行。手順の名前は 1 回だけ書く');
  const timed = (tail, time, more) => ({ kind: 'updateStep', stepId: 'd', time, label: `手順 4「入力する」${tail}${more}`, parts: [{ id: 'd', text: '入力する' }, tail] });
  assert.equal(Approval.rowText({ changes: [timed('の所要時間を変更', '5 分 → 14 分', '（5 分 → 14 分）'), timed('の注意を変更', undefined, ''), timed('を移動', undefined, '')] }), '手順 4「入力する」の所要時間・注意を変更（所要時間 5 分 → 14 分）、移動', '欄を 1 つの文にまとめた時も、値を書く');
  // 1 つの文で書く変更は 1 件。関わる手順にほかの変更もある時は、その分の行を分ける
  assert.deepEqual(go(move), ['手順 1「領収書を集める」の画像を手順 5「申請する」へ移動']);
  assert.deepEqual(go(move, note('e')), ['手順 1「領収書を集める」の画像を手順 5「申請する」へ移動／手順 5「申請する」のメモを変更']);
  assert.deepEqual(go(move, note('e'), note('a')), ['手順 1「領収書を集める」の画像を手順 5「申請する」へ移動／手順 5「申請する」のメモを変更／手順 1「領収書を集める」のメモを変更']);
  assert.deepEqual(go(merge), ['手順 2「画面を開く」を手順 1「領収書を集める」へ統合（画像 1 枚を移動）']);
  assert.deepEqual(go(merge, note('a')), ['手順 2「画面を開く」を手順 1「領収書を集める」へ統合（画像 1 枚を移動）／手順 1「領収書を集める」のメモを変更']);
  assert.deepEqual(go(note('b'), { op: 'removeImage', imageId: 'b#0' }, merge), ['手順 2「画面を開く」の画像を 1 枚削除、手順 2「画面を開く」を手順 1「領収書を集める」へ統合'], '統合で残らないメモは書かず、消えた画像は書く');
  assert.deepEqual(go({ op: 'updateChecklist', checklistId: 'c1', title: '精算', category: '経理' }, { op: 'updateCover', checklistId: 'c1', author: '総務' }), ['手順書の題「経費精算」を「精算」に変更／分類を「経理」に変更／表紙を変更（作成者）']);
  // 一括の操作
  assert.deepEqual(go({ op: 'updateStep', stepId: 'a', done: true }, { op: 'clearCompleted', checklistId: 'c1' }), ['手順 1「領収書を集める」を削除（チェックの付いた手順の一括削除）／手順 4「金額を入力する」を削除（チェックの付いた手順の一括削除）']);
  assert.deepEqual(go({ op: 'resetChecks', checklistId: 'c1' }), ['すべての手順のチェックを外す（1 件）']);
  const check = (done) => ({ op: 'updateStep', stepId: 'd', done });
  assert.deepEqual(go({ op: 'resetChecks', checklistId: 'c1' }, check(true), check(false)), ['すべての手順のチェックを外す（1 件）'], '一括で外した手順のチェックを、もう一度書かない');
  // 画像だけの手順の画像を移し、移した先で消した時。空になる手順の行にも、文がある
  assert.deepEqual(go({ op: 'moveImage', imageId: 'c#0', toStepId: 'e' }, { op: 'copyImage', imageId: 'a#0', toStepId: 'e' }, { op: 'removeImage', imageId: 'e#0' }).join('／').split('／').filter((x) => !x || x === '（空）'), []);
  // 前後で変わらない操作は、件数にも一覧にも入れない
  assert.deepEqual(go({ op: 'moveStep', stepId: 'b', sectionId: 's1', afterStepId: 'a' }), [], '同じ位置への移動');
  assert.deepEqual(go({ op: 'moveImage', imageId: 'b#0', toStepId: 'b' }), [], '1 枚だけの画像を、同じ手順の最後へ移動');
  assert.deepEqual(rows([[{ op: 'moveImage', imageId: 'a#0', toStepId: 'b' }], [{ op: 'moveImage', imageId: 'b#1', toStepId: 'a' }], [{ op: 'moveImage', imageId: 'a#0', toStepId: 'a' }]]), [], '移して戻した画像');
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#0', toStepId: 'a' }), ['手順 1「領収書を集める」の画像の順番を変更'], '順番が変わる時は書く');
  // 前の手順が同じでも、並びの中の位置が変わった手順は、1 件と数える
  assert.deepEqual(go({ op: 'moveStep', stepId: 'a', sectionId: 's1', afterStepId: 'c' }, { op: 'moveStep', stepId: 'b', sectionId: 's1', afterStepId: 'a' }), ['手順 2「領収書を集める」を移動', '手順 3「画面を開く」を移動']);
});

test('件数: 20 件以上の確認は、変更の一覧の行の数で決める', () => {
  const before = many(40);
  const ask = (n, ...more) => { const x = tidied(before, [Array.from({ length: n }, (_, i) => ({ op: 'moveImage', imageId: `L${i * 2}#0`, toStepId: `L${i * 2 + 1}` })).concat(more)]); return [[...x.rows.values()].flat().length, Approval.total(x.m), x.m.needs]; };
  assert.deepEqual(ask(19), [19, 19, false]);
  assert.deepEqual(ask(20), [20, 20, true]);
  assert.deepEqual(ask(19, { op: 'updateStep', stepId: 'L1', note: 'メモ' }), [20, 20, true], '移した先の手順の、ほかの変更');
});

test('checklist-ops: movedItems は、移動の操作をした物のうち、位置が変わった物だけを返す', () => {
  const f = (a, b, given) => [...Ops.movedItems([...a], [...b], new Set(given))].sort().join('');
  assert.deepEqual([f('abc', 'abc', 'b'), f('abc', 'xabyc', 'abc'), f('abcd', 'bacd', 'a'), f('abc', 'cab', 'c'), f('abc', 'cab', 'ab'), f('abc', 'ac', 'c'), f('', 'a', 'a')], ['', '', 'a', 'c', 'ab', '', '']);
  // 返した物のほかは、前後の順番が変わらない。返した物を 1 件でも減らすと、順番が合わない
  for (let seed = 1; seed <= 500; seed++) {
    const pick = R.rng(Math.imul(seed, 2654435761));
    const was = Array.from({ length: 1 + pick(8) }, (_, i) => i);
    const given = new Set();
    const is = was.slice();
    for (let k = pick(4); k > 0; k--) { const [x] = is.splice(pick(is.length), 1); is.splice(pick(is.length + 1), 0, x); given.add(x); }
    const out = Ops.movedItems(was, is, given);
    const same = (gone) => is.filter((x) => !gone.has(x)).join() === was.filter((x) => !gone.has(x)).join();
    assert.ok([...out].every((x) => given.has(x)) && same(out), `seed ${seed}`);
    for (const x of out) assert.ok(!same(new Set([...out].filter((y) => y !== x))), `seed ${seed}`);
  }
});

test('1 行の文: 同じ手順の 2 か所を別々に変えた時（案の比較で 2 つの範囲を選んだ時など）は、同じ文を 1 回だけ書く。画像の編集にも、手順の名前を 2 回書かない', () => {
  const step = { id: 'a', text: '申請する', at: 'after' };
  const change = (...tail) => ({ kind: 'updateStep', stepId: 'a', parts: [step, ...tail], label: `手順 1「申請する」${tail.map((x) => x.screen || x).join('')}` });
  const text = (...changes) => Approval.rowText({ changes, deleted: null });
  const [body, image] = [change('の本文を変更'), change('の画像を編集（四角 1 つを追加', '）')];
  assert.equal(text(body, change('の本文を変更')), '手順 1「申請する」の本文を変更');
  assert.equal(text(body, image, change('の本文を変更')), '手順 1「申請する」の本文を変更、画像を編集（四角 1 つを追加）');
  assert.equal(text(body, change('の画像を編集（矢印 1 つを追加', { text: ' wide', screen: '。使えない項目は反映していません: 矢印の幅' }, '）')), '手順 1「申請する」の本文を変更、画像を編集（矢印 1 つを追加。使えない項目は反映していません: 矢印の幅）');
});

test('1 行の文: チェックの一括解除を待つ間に、利用者が手順を別の手順書へ移しても、文のない行を作らず、一括の 1 行と数える', () => {
  const before = R.twoBooks();
  before[1].sections[0].items.forEach((it) => { it.done = true; });
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const r = R.applyOps(before, [{ op: 'resetChecks', checklistId: before[1].id }]);
  const request = Changes.build([{ before, after: r.lists, changes: Changes.tidy(r.changes, before, r.lists) }]);
  for (const every of [false, true]) {
    const now = clone(before);
    now[0].sections[0].items.push(...now[1].sections[0].items.splice(0, every ? undefined : 1));
    const c = Changes.carry(clone(now), request, request.units.map((u) => u.id), { now: 3 });
    const q = Changes.build([{ before: now, after: c.checklists, changes: c.changes }]);
    const m = Approval.measure({ request: q, changes: c.changes, before: now, after: c.checklists });
    const rows = [...Approval.rowsOf(q, m).values()].flat().map((x) => Approval.rowText(x));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /のすべての手順のチェックを外す（\d+ 件）$/);
    assert.equal(Approval.total(m), 1);
    const back = Changes.undo(clone(c.checklists), q, q.units.map((u) => u.id), { now: 3 });
    assert.deepEqual(back.checklists.map((x) => x.sections), now.map((x) => x.sections));
  }
});
