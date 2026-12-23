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
  return { before, after: lists, changes, request, m, counts: Approval.countsOf(m) };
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
test('件数: 変更の一覧のどの行も 1 件以上で、すべての行を足すと、件数の文と同じになる。行がない時は、手順書も変わらない（無作為）', () => {
  let grouped = 0;
  let none = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const pick = R.rng(Math.imul(seed, 2654435761));
    const x = tidied(R.twoBooks(), Array.from({ length: 1 + pick(3) }, () => (lists) => R.randomOps(lists, pick, 7)));
    const memo = `seed ${seed}: ${x.request.units.map((u) => `${u.labels.join('／')} ${x.counts.get(u.id)}`).join('、')}`;
    for (const u of x.request.units) assert.ok(u.keys.length && u.labels.length && x.counts.get(u.id) >= 1, memo);
    assert.equal([...x.counts.values()].reduce((p, q) => p + q, 0), Approval.total(x.m), memo);
    assert.equal(x.counts.size, x.request.units.length, memo);
    if ([...x.counts.values()].some((n) => n > 1)) grouped++;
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

test('件数: 場面ごとの、行の数と 1 行の件数', () => {
  const rows = (batches) => { const x = tidied(R.twoBooks(), batches); return x.request.units.map((u) => `${u.labels.join('／')} ${x.counts.get(u.id)}`); };
  const go = (...ops) => rows([ops]);
  // 2 件以上をまとめた行。手順ごとに数え、行には何件分かを書く
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#0', toStepId: 'e' }), ['手順 1「領収書を集める」の画像を手順 5「申請する」へ移動 2']);
  assert.deepEqual(go({ op: 'mergeSteps', stepId: 'b', intoStepId: 'a' }), ['手順 2「画面を開く」を手順 1「領収書を集める」へ統合（画像 1 枚を移動） 2']);
  assert.deepEqual(go({ op: 'updateChecklist', checklistId: 'c1', title: '精算', category: '経理' }).length, 1);
  assert.match(go({ op: 'updateChecklist', checklistId: 'c1', title: '精算', category: '経理' })[0], / 2$/);
  // 前後で変わらない操作は、件数にも一覧にも入れない
  assert.deepEqual(go({ op: 'moveStep', stepId: 'b', sectionId: 's1', afterStepId: 'a' }), [], '同じ位置への移動');
  assert.deepEqual(go({ op: 'moveImage', imageId: 'b#0', toStepId: 'b' }), [], '1 枚だけの画像を、同じ手順の最後へ移動');
  assert.deepEqual(rows([[{ op: 'moveImage', imageId: 'a#0', toStepId: 'b' }], [{ op: 'moveImage', imageId: 'b#1', toStepId: 'a' }], [{ op: 'moveImage', imageId: 'a#0', toStepId: 'a' }]]), [], '移して戻した画像');
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#0', toStepId: 'a' }), ['手順 1「領収書を集める」の画像の順番を変更 1'], '順番が変わる時は書く');
  // 前の手順が同じでも、並びの中の位置が変わった手順は、1 件と数える
  assert.deepEqual(go({ op: 'moveStep', stepId: 'a', sectionId: 's1', afterStepId: 'c' }, { op: 'moveStep', stepId: 'b', sectionId: 's1', afterStepId: 'a' }), ['手順 2「領収書を集める」を移動 1', '手順 3「画面を開く」を移動 1']);
});

test('件数: 画像の移動だけの 10 行でも、変わる手順が 20 件なら、反映の前に確認する', () => {
  const before = many(20);
  const x = tidied(before, [Array.from({ length: 10 }, (_, i) => ({ op: 'moveImage', imageId: `L${i * 2}#0`, toStepId: `L${i * 2 + 1}` }))]);
  assert.deepEqual([x.request.units.length, Approval.total(x.m), x.m.needs], [10, 20, true]);
});

test('checklist-ops: outOfOrder は、両方の並びにあり、前後が入れ替わった物だけを返す', () => {
  const f = (a, b) => [...Ops.outOfOrder([...a], [...b])].sort().join('');
  assert.deepEqual([f('abc', 'abc'), f('abc', 'xabyc'), f('abcd', 'bacd'), f('abc', 'cab'), f('abc', 'ac'), f('', 'a')], ['', '', 'ab', 'abc', '', '']);
});
