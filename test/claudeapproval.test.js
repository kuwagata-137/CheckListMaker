'use strict';
// 反映の前の確認の件数と、［削除以外を反映する］の選び方（artifact/src/claude-approval.js。docs/design-ai-editing.md 5 章・14.6）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const Changes = require(path.join(ROOT, 'artifact', 'src', 'claude-changes.js'));
const Approval = require(path.join(ROOT, 'artifact', 'src', 'claude-approval.js'));
const R = require('./fake-random');

function previewOf(before, ops) {
  const r = R.applyOps(before, ops);
  assert.deepEqual(r.rejected, []);
  return { before, after: r.lists, changes: r.changes, request: Changes.build([{ before, after: r.lists, changes: r.changes }]) };
}
const measure = (before, ops) => Approval.measure(previewOf(before, ops));
const names = (m) => m.deletes.map((d) => `${d.no}${d.merged ? '→' + (d.into ? d.into.no : '新') : ''}`).join(' ');
const fields = (m) => m.fields.map((f) => `${f.label} ${f.n}`).join('・');

test('件数: 同じ手順の複数の欄は 1 件。欄ごとの内訳を返す', () => {
  const m = measure(R.twoBooks(), [
    { op: 'updateStep', stepId: 'a', body: '<p>x</p>', caution: 'y' }, { op: 'updateStep', stepId: 'a', text: 'z' }, { op: 'updateStep', stepId: 'b', body: '<p>w</p>' },
    { op: 'addStep', sectionId: 's1', text: '新しい手順' }, { op: 'moveStep', stepId: 'e', sectionId: 's1' }, { op: 'renameSection', sectionId: 's2', title: '送信' },
    { op: 'updateChecklist', title: '題', category: '総務' }, { op: 'updateCover', author: '総務課' }, { op: 'createChecklist', title: '別冊', sections: [{ title: 'x', steps: [{ text: '1' }, { text: '2' }] }] },
  ]);
  assert.equal(m.needs, false);
  assert.equal(m.changed, 9);
  assert.equal(fields(m), '手順の内容 1・注意 1・本文 2・手順の移動 1・手順の追加 1・フェーズ名 1・題 1・分類 1・表紙 1・手順書の作成 1');
  assert.deepEqual([m.deletes, m.deletedLists, m.deletingUnitIds], [[], [], []]);
});

test('件数: 削除は、番号・内容・手順書の題を返し、1 件でも確認する。文字のない手順の削除も数える', () => {
  const m = measure(R.twoBooks(), [{ op: 'deleteStep', stepId: 'e' }, { op: 'deleteStep', stepId: 'c' }, { op: 'updateStep', stepId: 'a', note: 'x' }]);
  assert.equal(m.needs, true);
  assert.equal(m.changed, 1);
  assert.deepEqual(m.deletes.map(({ unitId, ...d }) => d), [
    { stepId: 'c', no: 3, text: '', listId: 'c1', listTitle: '経費精算', merged: false, carried: '', into: null, lost: { images: 1, moved: 0, texts: [] } },
    { stepId: 'e', no: 5, text: '申請する', listId: 'c1', listTitle: '経費精算', merged: false, carried: '', into: null, lost: { images: 0, moved: 0, texts: ['本文'] } },
  ]);
  assert.equal(m.deletingUnitIds.length, 2);
});

test('件数: 統合で消える手順は、文字がある時だけ削除に数える。所要時間だけの手順も数える', () => {
  const go = (more, ops = [{ op: 'mergeSteps', stepId: 'c', intoStepId: 'b' }]) => {
    const before = R.twoBooks();
    Object.assign(before[0].sections[0].items[2], more);
    return measure(before, ops);
  };
  const none = go({});
  assert.deepEqual([none.needs, none.deletes.length, none.changed, fields(none)], [false, 0, 1, '文字のない手順の統合 1']);
  assert.equal(go({ text: ' \n', body: '<p><br></p>' }).deletes.length, 0, '空白と空の本文は、文字がないとみなす');
  for (const more of [{ text: 'x' }, { caution: 'x' }, { note: 'x' }, { time: '5' }, { body: '<p>x</p>' }]) {
    const m = go(more);
    assert.equal(m.needs, true, JSON.stringify(more));
    assert.equal(names(m), '3→2', JSON.stringify(more));
    assert.equal(m.deletes[0].into.text, '画面を開く');
    assert.deepEqual([m.changed, m.deletes[0].carried.startsWith('画像 1 枚')], [0, true], '統合先の画像は、統合の 1 件に含める');
  }
  // 続けて統合した時は、最後の統合先。新しい手順へ統合した時は null
  const chain = go({ text: 'x' }, [{ op: 'mergeSteps', stepId: 'c', intoStepId: 'b' }, { op: 'mergeSteps', stepId: 'b', intoStepId: 'e' }]);
  assert.equal(names(chain), '2→5 3→5');
  const made = go({ text: 'x' }, [{ op: 'addStep', sectionId: 's1', text: 'まとめ', ref: 'n' }, { op: 'mergeSteps', stepId: 'c', intoStepId: 'n' }]);
  assert.equal(names(made), '3→新');
  // 統合先も削除した時は、移した画像も失われるため、文字がなくても削除に数える
  const lost = go({}, [{ op: 'mergeSteps', stepId: 'c', intoStepId: 'b' }, { op: 'deleteStep', stepId: 'b' }]);
  assert.equal(names(lost), '2 3');
  // 先に文字を消してから統合しても、前にあった文字で数える
  assert.equal(names(go({ text: 'x' }, [{ op: 'updateStep', stepId: 'c', text: '' }, { op: 'mergeSteps', stepId: 'c', intoStepId: 'b' }])), '3→2');
});

test('件数: チェックの一括の解除は 1 件、付いた手順の一括の削除は手順の数。手順書の削除は、手順が 0 件でも確認する', () => {
  const before = R.twoBooks();
  before[0].sections[0].items[0].done = true;
  const reset = measure(before, [{ op: 'resetChecks' }]);
  assert.deepEqual([reset.needs, reset.changed, fields(reset)], [false, 1, 'チェック 1']);
  const mixed = measure(before, [{ op: 'updateStep', stepId: 'b', done: true }, { op: 'updateStep', stepId: 'e', done: true }]);
  assert.deepEqual([mixed.changed, fields(mixed)], [2, 'チェック 2'], '1 件ずつ変えた時は、手順の数');
  assert.equal(names(measure(before, [{ op: 'clearCompleted' }])), '1 4');
  const list = measure(before, [{ op: 'deleteChecklist', checklistId: 'c2' }]);
  assert.deepEqual([list.needs, list.deletes.length, list.changed, Approval.total(list)], [true, 0, 0, 1], '手順書は、中の手順を含めて 1 件');
  assert.deepEqual(list.deletedLists.map(({ id, title, steps }) => [id, title, steps]), [['c2', '二つ目', 2]]);
  assert.deepEqual(Approval.withoutDeletion(previewOf(before, [{ op: 'deleteChecklist', checklistId: 'c2' }]).request, list).excluded, { lists: 1, steps: 0, sections: 0, changes: 0 });
  // 移した手順と統合した手順は、手順書の中身に含めない
  const inC2 = R.stepsIn([before[1]]).map((it) => it.id);
  const part = measure(before, [{ op: 'moveStep', stepId: inC2[0], sectionId: 's1' }, { op: 'deleteChecklist', checklistId: 'c2' }]);
  assert.deepEqual([part.deletedLists[0].steps, part.deletes.length, fields(part)], [1, 0, '手順の移動 1']);
  // フェーズごと消した時は、手順とフェーズを 1 件ずつ数える。変更の一覧の文の数と同じになる
  const p = previewOf(before, [{ op: 'deleteStep', stepId: 'd' }, { op: 'deleteStep', stepId: 'e' }, { op: 'deleteSection', sectionId: 's2' }]);
  const sec = Approval.measure(p);
  assert.deepEqual([sec.deletes.length, fields(sec), Approval.total(sec), p.request.units.flatMap((u) => u.labels).length], [2, 'フェーズの削除 1', 3, 3]);
  assert.deepEqual(Approval.withoutDeletion(p.request, sec).excluded, { lists: 0, steps: 2, sections: 1, changes: 0 }, 'フェーズの削除も、削除に数える');
  assert.deepEqual(sec.goneSections.map((x) => [x.id, x.title]), [['s2', '申請']], '手順と一緒に消えるフェーズは、削除の一覧に出す');
  const moved = measure(before, [{ op: 'moveStep', stepId: 'd', sectionId: 's1' }, { op: 'moveStep', stepId: 'e', sectionId: 's1' }, { op: 'deleteSection', sectionId: 's2' }, { op: 'deleteStep', stepId: 'p' }]);
  assert.deepEqual([moved.deletes.length, moved.goneSections.length], [1, 0], '手順を移した後に消したフェーズは、［削除以外を反映する］でも消えるため、変更として書く');
  assert.equal(moved.emptiedSections, 1, '手順を移して空になったフェーズ');
  assert.equal(sec.emptiedSections, 0);
  before.push(R.book('c3', '空', [{ id: 'z1', title: '', items: [] }]));
  const empty = measure(before, [{ op: 'deleteChecklist', checklistId: 'c3' }]);
  assert.deepEqual([empty.needs, empty.deletes.length, empty.deletingUnitIds.length], [true, 0, 1]);
  before.push(R.book('c4', '二章', [{ id: 'y1', title: '', items: [] }, { id: 'y2', title: '空', items: [] }]));
  const none = measure(before, [{ op: 'deleteSection', sectionId: 'y2' }, { op: 'deleteStep', stepId: 'p' }]);
  assert.equal(none.emptiedSections, 0, '初めから空のフェーズは数えない');
});

test('件数: 手順の文字と画像をすべて消す操作は、手順の削除と同じに数え、確認する。画像だけを消す操作は数えない', () => {
  const lists = () => [R.book('c1', '見本', [{ id: 's1', title: '', items: [R.step('a', '押す', { note: 'メモ', images: ['p1'] }), R.step('b', '見る', { images: ['p2'] })] }])];
  const clear = { op: 'updateStep', stepId: 'a', text: '', note: '' };
  const all = [clear, { op: 'removeImage', imageId: 'a#0' }];
  const p = previewOf(lists(), all.concat({ op: 'updateStep', stepId: 'b', note: 'x' }));
  const m = Approval.measure(p);
  assert.deepEqual([m.needs, m.deletes.map((d) => [d.no, d.text, d.emptied, d.lost]), m.changed], [true, [[1, '押す', true, { images: 1, moved: 0, texts: ['メモ'] }]], 1]);
  assert.deepEqual(Approval.withoutDeletion(p.request, m).excluded, { lists: 0, steps: 1, sections: 0, changes: 0 });
  assert.equal(measure(lists(), [clear]).needs, false, '画像が残る');
  assert.equal(measure(lists(), [{ op: 'removeImage', imageId: 'b#0' }]).needs, false, '文字が残る');
});

test('件数: ほかの手順へ移した画像は、消える画像に数えない（空にした手順・削除・フェーズの削除・手順書の削除）', () => {
  const lists = () => [R.book('c1', '見本', [{ id: 's1', title: '', items: [R.step('a', '押す', { images: ['p1', 'p2'] }), R.step('b', '見る')] }, { id: 's2', title: '', items: [R.step('c', '', { images: ['p3'] })] }]), R.book('c2', '別', [{ id: 't1', title: '', items: [R.step('q', 'Q', { images: ['q1', 'q2'] })] }])];
  const move = (imageId, toStepId = 'b') => ({ op: 'moveImage', imageId, toStepId });
  const lost = (...ops) => measure(lists(), ops).deletes.map((d) => [d.stepId, d.lost.images, d.lost.moved]);
  assert.deepEqual(lost(move('a#0'), { op: 'deleteStep', stepId: 'a' }), [['a', 1, 1]]);
  assert.deepEqual(lost(move('a#0'), move('a#1'), { op: 'updateStep', stepId: 'a', text: '' }), [['a', 0, 2]]);
  assert.deepEqual(lost(move('c#0'), { op: 'deleteStep', stepId: 'c' }, { op: 'deleteSection', sectionId: 's2' }), [['c', 0, 1]]);
  assert.deepEqual(lost(move('c#0')), [], '画像だけの手順から移した時は、失われる物がない');
  assert.deepEqual(lost({ op: 'copyImage', imageId: 'a#0', toStepId: 'b' }, { op: 'deleteStep', stepId: 'a' }), [['a', 1, 1]], 'コピーが残る時');
  const list = measure(lists(), [move('q#0'), { op: 'deleteChecklist', checklistId: 'c2' }]);
  assert.deepEqual([list.deletedLists[0].images, list.deletes.length], [1, 0]);
  // 描き直してから移した画像
  const before = lists();
  const r = R.applyOps(before, [move('a#0'), { op: 'deleteStep', stepId: 'a' }]);
  R.stepsIn(r.lists).find((it) => it.id === 'b').images[0] = 'draft:1';
  const request = Changes.build([{ before, after: r.lists, changes: r.changes, sources: { 'draft:1': 'p1' } }]);
  assert.equal(Approval.measure({ before, after: r.lists, changes: r.changes, request }).deletes[0].lost.images, 1);
});

test('件数: 20 件以上の変更は、削除がなくても確認する', () => {
  const many = (n) => measure([R.book('c1', '長い', [{ id: 's1', title: '', items: Array.from({ length: 30 }, (_, i) => R.step(`x${i}`, `手順${i}`)) }])],
    Array.from({ length: n }, (_, i) => ({ op: 'updateStep', stepId: `x${i}`, body: `<p>${i}</p>` })));
  assert.deepEqual([many(19).needs, many(20).needs, many(20).changed], [false, true, 20]);
});

test('削除以外: 削除を含む変更を丸ごと外す。画像を移した先・フェーズに出入りした手順も一緒に外れる', () => {
  const p = previewOf(R.twoBooks(), [{ op: 'moveImage', imageId: 'a#0', toStepId: 'e' }, { op: 'updateStep', stepId: 'e', note: 'x' }, { op: 'deleteStep', stepId: 'a' }, { op: 'updateStep', stepId: 'b', text: 'y' }]);
  const m = Approval.measure(p);
  const w = Approval.withoutDeletion(p.request, m);
  assert.deepEqual(w.excluded, { lists: 0, steps: 1, sections: 0, changes: 2 }, '画像の移動と、移した先のメモ');
  assert.equal(w.unitIds.length, 1);
  const r = Changes.forward(p.before, p.request, w.unitIds).checklists;
  assert.deepEqual(r[0].sections[0].items.map((it) => it.text), ['領収書を集める', 'y', '']);
  assert.deepEqual(r[0].sections[1].items[1].images, []);
  const all = previewOf(R.twoBooks(), [{ op: 'deleteStep', stepId: 'a' }]);
  assert.deepEqual(Approval.withoutDeletion(all.request, Approval.measure(all)).unitIds, [], '残りがない時は空');
});

test('削除以外: 無作為な変更で、手順・手順書・画像が欠けない。数えた削除と、実際に消えた手順が一致する', () => {
  let n = 0;
  for (let seed = 1; seed <= 1200; seed++) {
    const pick = R.rng(seed * 3001);
    const before = R.twoBooks();
    const r = R.applyOps(before, R.randomOps(before, pick, 8));
    const p = { before, after: r.lists, changes: r.changes, request: Changes.build([{ before, after: r.lists, changes: r.changes }]) };
    const m = Approval.measure(p);
    const memo = `seed ${seed}: ${r.changes.map((c) => c.label).join('、')}`;
    assert.ok(m.deletes.concat(m.deletedLists).every((d) => d.unitId), memo);
    const kept = new Set(R.stepsIn(r.lists).map((it) => it.id));
    const gone = R.stepsIn(before).map((it) => it.id).filter((id) => !kept.has(id));
    const counted = m.deletes.map((d) => d.stepId);
    const empty = (m.fields.find((f) => f.label === '文字のない手順の統合') || { n: 0 }).n;
    const inLists = m.deletedLists.reduce((k, x) => k + x.steps, 0);
    assert.equal(counted.length + inLists - m.deletes.filter((d) => d.emptied).length + empty, gone.length, memo);
    assert.equal(Object.values(m.byUnit).reduce((a, b) => a + b, 0), m.changed, `どの変更も、どれかの unit に入る ${memo}`);
    if (!m.deletingUnitIds.length) continue;
    n++;
    const { unitIds } = Approval.withoutDeletion(p.request, m);
    const f = Changes.forward(before, p.request, unitIds, { now: 3000 });
    assert.deepEqual(f.failed, [], memo);
    const ids = R.stepsIn(f.checklists).map((it) => it.id);
    assert.equal(new Set(ids).size, ids.length, memo);
    for (const id of counted) assert.ok(ids.includes(id), `手順 ${id} ${memo}`);
    for (const c of before) assert.ok(f.checklists.some((x) => x.id === c.id), memo);
    // 前と、すべてを反映した後の両方にある画像は、欠けない
    const [was, all, now] = [before, r.lists, f.checklists].map(R.imagesIn);
    for (const src of was) if (all.has(src)) assert.ok(now.has(src), `画像 ${src} ${memo}`);
  }
  assert.ok(n > 400, `確かめた数 ${n}`);
});

test('件数: 統合と画像の移動は、一覧の文と同じ 1 件。同じ手順にほかの変更もある時は、その分を加える', () => {
  const lists = () => { const l = R.twoBooks(); const put = (id, more) => l.flatMap((c) => c.sections).flatMap((s) => s.items).filter((it) => it.id === id).forEach((it) => Object.assign(it, more));
    put('a', { images: ['data:x1', 'data:x2'], caution: '' }); put('b', { images: ['data:x3'], caution: '熱い', text: '乙' }); put('c', { images: [], caution: '', text: '丙' }); return l; };
  const go = (...ops) => {
    const p = previewOf(lists(), ops);
    const m = Approval.measure(p);
    const labels = p.request.units.flatMap((u) => u.labels);
    assert.equal(Approval.total(m), labels.length, labels.join(' / '));
    assert.equal(Object.values(m.byUnit).reduce((n, x) => n + x, 0), m.changed);
    Changes.foresee(p.request, lists());
    assert.deepEqual(Approval.measure(p), m, '反映の前の書き方に直した後も、同じ件数');
    return [Approval.total(m), fields(m), m.deletes.map((d) => d.carried).join()];
  };
  const merge = { op: 'mergeSteps', stepId: 'b', intoStepId: 'a' };
  assert.deepEqual(go(merge), [1, '', '画像 1 枚と注意']);
  assert.deepEqual(go(merge, { op: 'updateStep', stepId: 'a', note: 'x' }), [2, 'メモ 1', '画像 1 枚と注意']);
  assert.deepEqual(go(merge, { op: 'updateStep', stepId: 'a', caution: 'x' }), [2, '注意 1', '画像 1 枚と注意']);
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#0', toStepId: 'b' }), [1, '画像の移動 1', '']);
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#0', toStepId: 'b' }, { op: 'moveImage', imageId: 'a#1', toStepId: 'b' }), [1, '画像の移動 1', ''], '同じ文は 1 件');
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#0', toStepId: 'b' }, { op: 'moveImage', imageId: 'a#1', toStepId: 'c' }), [2, '画像の移動 2', '']);
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#0', toStepId: 'b' }, { op: 'removeImage', imageId: 'b#0' }, { op: 'updateStep', stepId: 'a', note: 'x' }), [3, 'メモ 1・画像 1・画像の移動 1', '']);
  assert.deepEqual(go({ op: 'moveImage', imageId: 'a#1', toStepId: 'a', index: 0 }), [1, '画像 1', ''], '同じ手順の中の並べ替え');
  assert.deepEqual(go({ op: 'copyImage', imageId: 'a#0', toStepId: 'b' }), [1, '画像 1', '']);
});
