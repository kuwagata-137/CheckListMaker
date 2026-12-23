'use strict';
// Claude の変更の記録と個別の取り消し（artifact/src/claude-changes.js）の試験（v1.2.0。docs/spec-ai-panel.md 3・4 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const Ops = require('../checklist-ops.js');
const Changes = require(path.join(ROOT, 'artifact', 'src', 'claude-changes.js'));
const Rows = require(path.join(ROOT, 'artifact', 'src', 'claude-change-rows.js'));

const clone = (v) => JSON.parse(JSON.stringify(v));
const step = (id, text, more) => Object.assign({ id, text, done: false, note: '', time: '', images: [], body: '' }, more);
const book = (id, title, sections) => ({ id, title, type: 'template', updatedAt: 1000, sections });
const sample = () => [book('c1', '経費精算', [
  { id: 's1', title: '準備', items: [step('a', '領収書を集める', { images: ['p1', 'p2'] }), step('b', '画面を開く', { note: '社内のみ', images: ['p3'] }), step('c', '番号を控える')] },
  { id: 's2', title: '申請', items: [step('d', '金額を入力する', { done: true }), step('e', '申請する')] },
])];
let seq = 0;
// 操作を適用し、aiBridge.apply と同じ形の記録を作る
function apply(lists, operations, opts) {
  const r = Ops.applyOperations({ checklists: clone(lists) }, operations, Object.assign({ checklistId: 'c1', newId: () => `n${++seq}`, today: '2026-12-22', now: 2000 }, opts));
  return { lists: clone(r.state.checklists), record: { before: clone(lists), after: clone(r.state.checklists), changes: r.changes }, rejected: r.rejected };
}
const stepIds = (lists) => lists.map((c) => c.sections.map((s) => s.items.map((x) => x.id).join('')).join('|')).join('/');
const undoAll = (lists, req) => Changes.undo(lists, req, req.units.map((u) => u.id), { now: 3000 });

test('claude-changes: 同じ手順の変更は 1 件にまとめ、その手順だけを元に戻す', () => {
  const before = sample();
  const r = apply(before, [{ op: 'updateStep', stepId: 'a', note: '月末まで' }, { op: 'updateStep', stepId: 'e', text: '申請を送る' }, { op: 'updateStep', stepId: 'a', time: '5' }]);
  const req = Changes.build([r.record]);
  assert.equal(req.units.length, 2);
  assert.equal(req.units[0].labels.length, 2);
  assert.deepEqual(req.units.map((u) => u.stepIds), [['a'], ['e']]);
  const u = Changes.undo(r.lists, req, [req.units[0].id], { now: 3000 });
  assert.deepEqual(u.failed, []);
  assert.deepEqual(u.checklists[0].sections[0].items[0], before[0].sections[0].items[0]);
  assert.equal(u.checklists[0].sections[1].items[1].text, '申請を送る', 'ほかの手順の変更は残す');
  assert.equal(u.checklists[0].updatedAt, 3000);
  const rest = undoAll(u.checklists, { ...req, units: [req.units[1]] });
  assert.deepEqual(rest.checklists, before, '残りも戻すと、最終更新日も含めて元の内容になる');
});

test('claude-changes: 統合した手順と画像の移動は、関係する手順をまとめて戻す', () => {
  const before = sample();
  const r = apply(before, [{ op: 'mergeSteps', stepId: 'b', intoStepId: 'a' }, { op: 'moveImage', imageId: 'a#0', toStepId: 'e' }]);
  assert.equal(stepIds(r.lists), 'ac|de');
  const req = Changes.build([r.record]);
  assert.equal(req.units.length, 1);
  const u = undoAll(r.lists, req);
  assert.deepEqual(u.checklists, before);
});

test('claude-changes: 後で編集された手順は戻さず、理由を返す。完了のチェックは編集とみなさず、今の状態を残す', () => {
  const r = apply(sample(), [{ op: 'updateStep', stepId: 'a', note: '月末まで' }, { op: 'updateStep', stepId: 'e', note: '忘れずに' }]);
  const req = Changes.build([r.record]);
  const now = clone(r.lists);
  now[0].sections[0].items[0].text = '利用者が直した';
  now[0].sections[1].items[1].done = true;
  const u = undoAll(now, req);
  assert.deepEqual(u.failed, [{ id: req.units[0].id, reason: Changes.TEXT.edited }]);
  assert.equal(u.checklists[0].sections[0].items[0].note, '月末まで');
  assert.equal(u.checklists[0].sections[1].items[1].note, '');
  assert.equal(u.checklists[0].sections[1].items[1].done, true);
});

test('claude-changes: 送信の途中で利用者が編集した手順は、続きの回の変更を適用しない（guard）', () => {
  const before = sample();
  const base = Ops.fingerprint({ checklists: before });
  const now = clone(before);
  now[0].sections[0].items[0].text = '利用者が直した';
  now[0].sections[0].items[2].done = true;
  const guard = Ops.editedSince(base, { checklists: now });
  const r = apply(now, [{ op: 'updateStep', stepId: 'a', note: 'x' }, { op: 'updateStep', stepId: 'c', note: 'y' }, { op: 'removeImage', imageId: 'a#0' },
    { op: 'mergeSteps', stepId: 'b', intoStepId: 'a' }, { op: 'deleteChecklist', checklistId: 'c1' }, { op: 'updateChecklist', title: '新しい題' }], { guard });
  assert.deepEqual(r.record.changes.map((c) => c.kind), ['updateStep', 'updateChecklist'], 'チェックだけを変えた手順には適用する');
  assert.equal(r.rejected.length, 4);
  assert.match(r.rejected[0], /手順 1「利用者が直した」は、Claude に送った後に編集されたため/);
  assert.equal(r.lists[0].sections[0].items[0].note, '');
});

test('claude-changes: 変更できる手順と操作を限る（only）', () => {
  const only = { steps: ['a'], ops: ['updateStep'] };
  const r = apply(sample(), [{ op: 'updateStep', stepId: 'a', note: 'x' }, { op: 'updateStep', stepId: 'b', note: 'y' }, { op: 'deleteStep', stepId: 'a' }], { only });
  assert.equal(r.record.changes.length, 1);
  assert.match(r.rejected[0], /この依頼の対象ではない手順です/);
  assert.match(r.rejected[1], /この依頼では使えない操作です/);
});

test('claude-changes: フェーズの追加と削除は、出入りした手順とまとめて戻す', () => {
  const before = sample();
  const r = apply(before, [{ op: 'addSection', title: '確認', ref: 'x' }, { op: 'moveStep', stepId: 'd', sectionId: 'x' }, { op: 'moveStep', stepId: 'e', sectionId: 'x', afterStepId: 'd' }, { op: 'deleteSection', sectionId: 's2' }]);
  assert.deepEqual(r.rejected, []);
  const req = Changes.build([r.record]);
  assert.equal(req.units.length, 1);
  assert.deepEqual(undoAll(r.lists, req).checklists, before);
  // 追加したフェーズに利用者が手順を入れた時は戻さない
  const now = clone(r.lists);
  now[0].sections[1].items.push(step('z', '利用者の手順'));
  const u = undoAll(now, req);
  assert.equal(u.done.length, 0);
  assert.equal(u.failed[0].reason, Changes.TEXT.edited);
  assert.deepEqual(u.checklists, now, '戻せない時は何も変えない');
});

test('claude-changes: 作成・削除した手順書と、題・表紙の変更を戻す', () => {
  const before = sample().concat(book('c2', '古い手順書', [{ id: 's9', title: '', items: [step('q', '確認する')] }]));
  const r1 = apply(before, [{ op: 'createChecklist', title: '新規', sections: [{ title: '準備', steps: [{ text: '集める' }] }] }, { op: 'deleteChecklist', checklistId: 'c2' }, { op: 'updateChecklist', title: '経費' }, { op: 'updateCover', author: '総務課' }]);
  const made = r1.lists.find((c) => c.title === '新規');
  const r2 = apply(r1.lists, [{ op: 'addStep', sectionId: made.sections[0].id, text: '提出する' }], { checklistId: made.id });
  const req = Changes.build([r1.record, r2.record]);
  assert.equal(req.units.length, 3, '作成（追加した手順を含む）・削除・題と表紙');
  const meta = req.units.find((u) => u.labels.some((l) => l.includes('題')));
  assert.deepEqual(Rows.describe(req, meta.id).map((x) => x.field).slice(0, 1), ['題']);
  assert.ok(Rows.describe(req, meta.id).some((x) => x.field === '作成者' && x.after === '総務課'));
  assert.deepEqual(undoAll(r2.lists, req).checklists, before);
});

test('claude-changes: チェックの一括解除と、チェックの付いた手順の一括削除は、1 件として戻す', () => {
  const before = sample();
  before[0].sections[0].items[1].done = true;
  const r = apply(before, [{ op: 'resetChecks' }]);
  const req = Changes.build([r.record]);
  assert.equal(req.units.length, 1);
  assert.deepEqual(undoAll(r.lists, req).checklists, before);
  const r2 = apply(before, [{ op: 'clearCompleted' }]);
  const req2 = Changes.build([r2.record]);
  assert.equal(req2.units.length, 1);
  assert.deepEqual(undoAll(r2.lists, req2).checklists, before);
});

test('claude-changes: 変更箇所は、変更前と変更後を項目ごとに返し、違う語に印を付ける', () => {
  const before = sample();
  before[0].sections[0].items[0].body = '<p>領収書を箱に入れる</p>';
  const r = apply(before, [{ op: 'updateStep', stepId: 'a', body: '<p>領収書を封筒に入れる</p>', note: '月末まで' }, { op: 'removeImage', imageId: 'a#1' }]);
  const req = Changes.build([r.record]);
  const rows = Rows.describe(req, req.units[0].id);
  assert.deepEqual(rows.map((x) => x.field), ['メモ', '本文', '画像']);
  assert.deepEqual([rows[1].before, rows[1].after], ['領収書を箱に入れる', '領収書を封筒に入れる']);
  assert.deepEqual(rows[2].images, { before: ['p1', 'p2'], after: ['p1'] });
  const d = Rows.diffText(rows[1].before, rows[1].after);
  assert.deepEqual(d.before.filter((x) => x.hit).map((x) => x.text), ['箱']);
  assert.deepEqual(d.after.filter((x) => x.hit).map((x) => x.text), ['封筒']);
  for (const [a, b] of [['', 'あ'], ['同じ', '同じ'], ['', ''], ['あいう', 'かきく'], ['1. 開く\n2. 閉じる', '1. 開く\n2. 保存する\n3. 閉じる']]) {
    const x = Rows.diffText(a, b);
    assert.equal(x.before.map((p) => p.text).join(''), a);
    assert.equal(x.after.map((p) => p.text).join(''), b);
    assert.equal([...x.before, ...x.after].some((p) => p.hit), a !== b);
  }
});

// 決まった種の乱数（失敗した時に、同じ操作で確かめられるように）
function rng(seed) { let s = seed; return (n) => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return (s >> 8) % n; }; }
const imagesIn = (lists) => new Set(lists.flatMap((c) => c.sections.flatMap((s) => s.items.flatMap((it) => it.images || []))));
function randomOps(lists, pick) {
  const cs = lists;
  const c = cs[pick(cs.length)];
  const all = cs.flatMap((x) => x.sections.flatMap((s) => s.items));
  const secs = cs.flatMap((x) => x.sections);
  const any = (l) => (l.length ? l[pick(l.length)].id : 'none');
  const one = () => {
    const withImage = all.filter((x) => (x.images || []).length);
    const img = () => { const it = withImage[pick(withImage.length || 1)]; return it ? `${it.id}#${pick(it.images.length)}` : 'none#0'; };
    return [
      () => ({ op: 'updateStep', stepId: any(all), note: `n${pick(99)}` }),
      () => ({ op: 'updateStep', stepId: any(all), done: pick(2) === 1 }),
      () => ({ op: 'addStep', sectionId: any(secs), afterStepId: undefined, text: `追加${pick(99)}` }),
      () => ({ op: 'deleteStep', stepId: any(all) }),
      () => ({ op: 'moveStep', stepId: any(all), sectionId: any(secs) }),
      () => ({ op: 'mergeSteps', stepId: any(all), intoStepId: any(all) }),
      () => ({ op: 'removeImage', imageId: img() }),
      () => ({ op: 'moveImage', imageId: img(), toStepId: any(all) }),
      () => ({ op: 'copyImage', imageId: img(), toStepId: any(all) }),
      () => ({ op: 'addSection', checklistId: c.id, title: `F${pick(99)}` }),
      () => ({ op: 'renameSection', sectionId: any(secs), title: `R${pick(99)}` }),
      () => ({ op: 'moveSection', sectionId: any(secs) }),
      () => ({ op: 'deleteSection', sectionId: any(secs) }),
      () => ({ op: 'updateChecklist', checklistId: c.id, title: `T${pick(99)}` }),
      () => ({ op: 'updateCover', checklistId: c.id, author: `A${pick(99)}` }),
      () => ({ op: 'resetChecks', checklistId: c.id }),
      () => ({ op: 'clearCompleted', checklistId: c.id }),
      () => ({ op: 'duplicateChecklist', checklistId: c.id }),
      () => ({ op: 'deleteChecklist', checklistId: c.id }),
      () => ({ op: 'createChecklist', title: `C${pick(99)}`, sections: [{ title: 'x', steps: [{ text: 'y' }] }] }),
    ][pick(cs.length > 1 ? 20 : 18)]();
  };
  return Array.from({ length: 1 + pick(5) }, one);
}

test('claude-changes: 無作為に作った操作を何回か適用しても、すべて戻すと元の内容と一致する', () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const pick = rng(seed * 7919);
    const before = sample().concat(book('c2', '二つ目', [{ id: 't1', title: 'A', items: [step('p', 'P', { images: ['q1'] }), step('q', 'Q', { done: true })] }]));
    let lists = before;
    const records = [];
    for (let k = 1 + pick(3); k > 0 && lists.length; k--) {
      const r = apply(lists, randomOps(lists, pick));
      if (r.record.changes.length) records.push(r.record);
      lists = r.lists;
    }
    if (!records.length) continue;
    const req = Changes.build(records);
    if (!req.units.some((u) => u.keys.length)) continue; // 同じ位置への移動など、内容が変わらない操作だけの時は、戻す物がない
    const memo = `seed ${seed}: ${records.map((r) => r.changes.map((c) => c.label).join('、')).join(' / ')}`;
    const u = undoAll(lists, req);
    assert.deepEqual(u.failed, [], memo);
    assert.deepEqual(u.checklists, before, memo);
    for (const x of req.units) Rows.describe(req, x.id);
    // 1 件だけを戻しても、同じ手順が 2 か所に現れたり、ほかの件の手順が消えたりしない
    const x = req.units[pick(req.units.length)];
    const one = Changes.undo(lists, req, [x.id], { now: 3000 });
    const ids = one.checklists.flatMap((c) => c.sections.flatMap((s) => s.items.map((it) => it.id)));
    assert.equal(new Set(ids).size, ids.length, memo);
    // 変更前と適用した後の両方にある画像は、1 件だけを戻しても消えない
    const [was, is, now] = [before, lists, one.checklists].map(imagesIn);
    for (const src of was) if (is.has(src)) assert.ok(now.has(src), `${memo} 画像 ${src}`);
    // 1 件ずつ、どの順に戻しても、元の内容と並びに戻る
    const undone = new Set();
    let cur = lists;
    const rest = req.units.filter((q) => q.keys.length);
    while (rest.length) {
      const [q] = rest.splice(pick(rest.length), 1);
      const back = Changes.undo(cur, req, [q.id], { undone, now: 3000 });
      assert.deepEqual(back.failed, [], memo);
      undone.add(q.id);
      cur = back.checklists;
    }
    assert.deepEqual(cur, before, `1 件ずつ: ${memo}`);
    for (const side of Changes.standing(cur, req).values()) assert.notEqual(side, 'after', memo);
    for (const side of Changes.standing(lists, req).values()) assert.notEqual(side, 'before', memo);
  }
});

test('claude-changes: 作成した手順書へ画像を移した時・統合した時・コピーした後に元を削除した時は、1 件にまとめる', () => {
  const make = { op: 'createChecklist', title: '別冊', sections: [{ title: 'x', steps: [{ ref: 'new', text: 'y' }] }] };
  const cases = [
    [make, { op: 'moveImage', imageId: 'a#0', toStepId: 'new' }],
    [make, { op: 'mergeSteps', stepId: 'b', intoStepId: 'new' }],
    [{ op: 'copyImage', imageId: 'a#0', toStepId: 'e' }, { op: 'removeImage', imageId: 'a#0' }],
    // 途中で追加した手順を経由した時
    [{ op: 'addStep', sectionId: 's1', ref: 'tmp', text: '途中' }, { op: 'moveImage', imageId: 'a#0', toStepId: 'tmp' }, { op: 'mergeSteps', stepId: 'tmp', intoStepId: 'e' }],
  ];
  for (const ops of cases) {
    const before = sample();
    const r = apply(before, ops);
    assert.deepEqual(r.rejected, []);
    const req = Changes.build([r.record]);
    assert.equal(req.units.filter((u) => u.keys.length).length, 1, JSON.stringify(ops));
    // 移動元が後で編集されている時は、作成した手順書も残す（画像を失わない）
    const now = clone(r.lists);
    const src = now[0].sections[0].items[0];
    if (src.images.length === 2) continue; // 移動元が a ではない
    src.note = '利用者が書いた';
    const u = undoAll(now, req);
    assert.equal(u.failed.length, 1);
    assert.deepEqual([...imagesIn(u.checklists)].sort(), ['p1', 'p2', 'p3']);
  }
});

test('claude-changes: 移動と削除は、どの順に戻しても元の並びになる', () => {
  const before = sample();
  const r1 = apply(before, [{ op: 'moveStep', stepId: 'b', sectionId: 's1' }, { op: 'deleteStep', stepId: 'c' }]);
  assert.equal(stepIds(r1.lists), 'ba|de');
  const req = Changes.build([r1.record]);
  const idOf = (id) => req.units.find((u) => u.keys.includes(`step:${id}`)).id;
  const c = Changes.undo(r1.lists, req, [idOf('c')]);
  const b = Changes.undo(c.checklists, req, [idOf('b')], { undone: new Set([idOf('c')]) });
  assert.equal(stepIds(b.checklists), 'abc|de');
  // 2 回に分けて適用した削除
  const d1 = apply(before, [{ op: 'deleteStep', stepId: 'a' }]);
  const d2 = apply(d1.lists, [{ op: 'deleteStep', stepId: 'b' }]);
  const two = Changes.build([d1.record, d2.record]);
  const x = Changes.undo(d2.lists, two, [two.units[0].id]);
  const y = Changes.undo(x.checklists, two, [two.units[1].id], { undone: new Set([two.units[0].id]) });
  assert.equal(stepIds(y.checklists), 'abc|de');
});

test('claude-changes: 送信の後に利用者が移動した手順・チェックを付けた手順・残す画像を失った手順を、Claude の操作から守る（guard）', () => {
  const base = Ops.fingerprint({ checklists: sample() });
  const run = (change, operations) => {
    const now = sample();
    change(now[0].sections);
    return apply(now, operations, { guard: Ops.editedSince(base, { checklists: now }) });
  };
  // 移動: 利用者が移動した手順だけを守る。前の手順を削除されて位置がずれた手順は、移動できる
  const moved = run((s) => { s[1].items.push(...s[0].items.splice(1, 1)); }, [{ op: 'moveStep', stepId: 'b', sectionId: 's1' }, { op: 'moveStep', stepId: 'c', sectionId: 's1' }]);
  assert.equal(stepIds(moved.lists), 'ca|deb');
  assert.match(moved.rejected.join(), /手順 5「画面を開く」は、Claude に送った後に移動されたため、移動しませんでした/);
  const swapped = run((s) => { s[0].items.reverse(); }, [{ op: 'moveStep', stepId: 'a', sectionId: 's2' }]);
  assert.equal(stepIds(swapped.lists), 'cba|de');
  const shifted = run((s) => { s[0].items.shift(); }, [{ op: 'moveStep', stepId: 'b', sectionId: 's2' }]);
  assert.equal(stepIds(shifted.lists), 'c|bde');
  // チェック: 送った時に付いていた手順だけを、まとめて削除・解除する
  const check = (s) => { s[0].items[0].done = true; };
  assert.equal(stepIds(run(check, [{ op: 'clearCompleted', checklistId: 'c1' }]).lists), 'abc|e');
  const reset = run(check, [{ op: 'resetChecks', checklistId: 'c1' }]).lists[0].sections;
  assert.deepEqual([reset[0].items[0].done, reset[1].items[0].done], [true, false]);
  // 重複の整理: 残す画像の手順が編集・削除された時は、もう一方の画像を削除しない
  const remove = [{ op: 'removeImage', imageId: 'a#0', keepStepId: 'b' }];
  assert.equal(run(() => {}, remove).lists[0].sections[0].items[0].images.length, 1);
  for (const change of [(s) => { s[0].items[1].images = []; }, (s) => { s[0].items.splice(1, 1); }]) {
    const r = run(change, remove);
    assert.equal(r.lists[0].sections[0].items[0].images.length, 2);
    assert.match(r.rejected.join(), /同じ画像を残す手順が、Claude に送った後に編集されたため、画像を削除しませんでした/);
  }
});

// ---- 下書きの変更を、今の手順書に入れる（forward・carry。docs/design-ai-editing.md 4.2・14.6） ----
const R = require('./fake-random');
const idsOf = (req) => req.units.map((u) => u.id);
const record = (before, after, changes) => ({ before, after, changes });
// 何回かに分けて適用した変更を、1 層の記録にまとめる（下書きの preview と同じ）
function draftOf(before, batches) {
  let lists = before;
  const changes = [];
  for (const ops of batches) {
    const r = R.applyOps(lists, typeof ops === 'function' ? ops(lists) : ops);
    lists = r.lists;
    changes.push(...r.changes);
  }
  return { after: lists, changes, req: Changes.build([record(before, lists, changes)]) };
}

test('claude-changes: forward は、1 層にまとめた変更を今の手順書に入れると、下書きと同じ内容になり、元に戻すと元の内容になる（無作為）', () => {
  let n = 0;
  for (let seed = 1; seed <= 1200; seed++) {
    const pick = R.rng(seed * 6007);
    const before = R.twoBooks();
    const { after, changes, req } = draftOf(before, Array.from({ length: 1 + pick(4) }, () => (lists) => (lists.length ? R.randomOps(lists, pick, 4) : [])));
    if (!req.units.some((u) => u.keys.length)) continue;
    n++;
    const memo = `seed ${seed}: ${changes.map((c) => c.label).join('、')}`;
    const now = R.clone(before);
    const f = Changes.carry(now, req, idsOf(req), { now: 3000 });
    assert.deepEqual(now, before, `渡した手順書は変えない ${memo}`);
    assert.deepEqual(f.failed, [], memo);
    assert.deepEqual(R.contentOf(f.checklists), R.contentOf(after), memo);
    assert.deepEqual(f.changes, changes.filter((c) => f.changes.includes(c)), `変更は、適用した順に返す ${memo}`);
    // 反映の前後から作り直した記録で、元に戻せる
    const back = Changes.build([record(before, R.clone(f.checklists), f.changes)]);
    const u = undoAll(f.checklists, back);
    assert.deepEqual(u.failed, [], memo);
    assert.deepEqual(u.checklists, before, memo);
  }
  assert.ok(n > 1100, `確かめた数 ${n}`);
});

test('claude-changes: carry を 3 回はさみ、その間に利用者が手順を直しても、利用者の内容を失わず、ID も重ならない（無作為）', () => {
  let refused = 0;
  for (let seed = 1; seed <= 1200; seed++) {
    const pick = R.rng(seed * 4001);
    let base = R.twoBooks();
    let draft = R.clone(base);
    let changes = [];
    const memo = () => `seed ${seed}: ${changes.map((c) => c.label).join('、')}`;
    for (let round = 0; round < 4; round++) {
      for (let k = 1 + pick(2); k > 0 && draft.length; k--) {
        const r = R.applyOps(draft, R.randomOps(draft, pick, 3));
        draft = r.lists;
        changes.push(...r.changes);
      }
      const now = R.clone(base);
      const mine = R.userEdit(now, pick);
      const req = Changes.build([record(base, draft, changes)]);
      const r = Changes.carry(now, req, idsOf(req), { now: 3000 });
      refused += r.failed.length;
      const [was, is] = [R.contentOf(now), R.contentOf(r.checklists)];
      for (const id of mine) {
        assert.ok(is.steps[id], `利用者の手順 ${id} が残る ${memo()}`);
        for (const k of ['text', 'note', 'caution', 'body', 'time']) assert.equal(is.steps[id][k], was.steps[id][k], `${id} の ${k} ${memo()}`);
      }
      const ids = R.stepsIn(r.checklists).map((it) => it.id);
      assert.equal(new Set(ids).size, ids.length, memo());
      // 前にも、入れた後の下書きにもある画像は、入れた後の手順書にもある
      const [p, q, z] = [now, draft, r.checklists].map(R.imagesIn);
      for (const src of p) if (q.has(src)) assert.ok(z.has(src), `画像 ${src} ${memo()}`);
      base = now;
      draft = R.clone(r.checklists);
      changes = r.changes;
    }
  }
  assert.ok(refused > 200, `入れなかった変更 ${refused}`);
});

test('claude-changes: forward は、利用者が後で直した手順・消した入れ先・並べ替え・外したチェックには入れず、理由を返す', () => {
  const before = sample();
  const run = (ops, change) => {
    const { req } = draftOf(before, [ops]);
    const now = clone(before);
    change(now[0].sections);
    return { r: Changes.carry(now, req, idsOf(req)), now };
  };
  const edited = run([{ op: 'updateStep', stepId: 'a', note: 'x' }, { op: 'updateStep', stepId: 'e', note: 'y' }], (s) => { s[0].items[0].text = '利用者'; });
  assert.deepEqual(edited.r.unapplied.map((u) => u.reason), ['Claude に送った後に編集されたため、反映しませんでした。']);
  assert.match(edited.r.unapplied[0].labels[0], /手順 1「領収書を集める」のメモを変更/);
  assert.equal(edited.r.changes.length, 1);
  assert.equal(edited.r.checklists[0].sections[1].items[1].note, 'y', 'ほかの手順には入れる');
  const gone = run([{ op: 'addStep', sectionId: 's2', text: '追加' }], (s) => { s.pop(); });
  assert.deepEqual(gone.r.unapplied.map((u) => u.reason), ['入れる先のフェーズか手順書が削除されているため、反映しませんでした。']);
  assert.deepEqual(gone.r.checklists, gone.now);
  const moved = run([{ op: 'moveStep', stepId: 'a', sectionId: 's2' }], (s) => { s[0].items.reverse(); });
  assert.equal(moved.r.failed.length, 1);
  assert.equal(stepIds(moved.r.checklists), 'cba|de');
  const cleared = run([{ op: 'clearCompleted' }], (s) => { s[1].items[0].done = false; });
  assert.equal(cleared.r.failed.length, 1);
  assert.equal(stepIds(cleared.r.checklists), 'abc|de');
});

test('claude-changes: forward は、分類だけを変えた手順書の最終更新日を変えない', () => {
  const before = sample();
  const go = (ops) => { const { req } = draftOf(before, [ops]); return Changes.forward(before, req, idsOf(req), { now: 3000 }).checklists[0]; };
  const c = go([{ op: 'updateChecklist', category: '総務' }]);
  assert.deepEqual([c.category, c.updatedAt], ['総務', 1000]);
  assert.equal(go([{ op: 'updateChecklist', category: '総務', title: '経費' }]).updatedAt, 3000);
});

test('claude-changes: コピーした画像に描いた後に元の画像を消した時も、1 件にまとめる（sources）', () => {
  const before = sample();
  const { after, changes } = draftOf(before, [[{ op: 'copyImage', imageId: 'b#0', toStepId: 'e' }, { op: 'deleteStep', stepId: 'b' }]]);
  after[0].sections[1].items[1].images[0] = 'draft:1'; // コピーした画像に描いた
  assert.equal(Changes.build([record(before, after, changes)]).units.length, 2);
  const req = Changes.build([Object.assign(record(before, after, changes), { sources: { 'draft:1': 'p3' } })]);
  assert.equal(req.units.length, 1);
  assert.equal(req.units[0].changes.length, 2);
  const now = clone(before);
  now[0].sections[1].items[1].note = '利用者';
  const r = Changes.carry(now, req, idsOf(req));
  assert.deepEqual(r.checklists, now, 'コピー先に入れられない時は、元の手順も消さない');
});

// ---- 変更の文の手順の番号（docs/spec-ai-panel.md 3.1） ----
const labelsOf = (req) => req.units.flatMap((u) => u.labels);

test('claude-changes: 手順の番号は、何回かに分けて適用しても、削除は最初の前、変更は最後の後の番号にする', () => {
  const one = apply(sample(), [{ op: 'updateStep', stepId: 'e', note: 'x' }, { op: 'deleteStep', stepId: 'b' }]);
  const two = apply(one.lists, [{ op: 'deleteStep', stepId: 'c' }, { op: 'addStep', sectionId: 's1', text: '新' }]);
  const req = Changes.build([one.record, two.record]);
  assert.deepEqual(labelsOf(req), ['手順 4「申請する」のメモを変更', '手順 2「画面を開く」を削除（画像 1 枚を含む）', '手順 3「番号を控える」を削除', '手順 1「新」を追加']);
});

test('claude-changes: renumber は、1 件ずつ戻した後の手順書に番号を合わせる。削除は指示の前の番号のまま、なくなった手順は反映した時の番号のままにする', () => {
  const r = apply(sample(), [{ op: 'updateStep', stepId: 'e', note: 'x' }, { op: 'deleteStep', stepId: 'b' }, { op: 'deleteStep', stepId: 'c' }, { op: 'addStep', sectionId: 's2', text: '新' }]);
  const req = Changes.build([r.record]);
  const texts = (e, n) => [`手順 ${e}「申請する」のメモを変更`, '手順 2「画面を開く」を削除（画像 1 枚を含む）', '手順 3「番号を控える」を削除', `手順 ${n}「新」を追加`];
  assert.deepEqual(labelsOf(req), texts(4, 2));
  assert.equal(Changes.renumber(req, r.lists), false);
  let lists = r.lists;
  const undone = new Set();
  const undo = (i) => { const u = Changes.undo(lists, req, [req.units[i].id], { undone }); assert.deepEqual(u.failed, []); undone.add(req.units[i].id); lists = u.checklists; return Changes.renumber(req, lists); };
  assert.equal(undo(2), true);
  assert.deepEqual(labelsOf(req), texts(5, 3));
  undo(3);
  assert.deepEqual(labelsOf(req), texts(4, 2), '追加を戻した手順は、反映した時の番号を残す');
  undo(1);
  assert.deepEqual(labelsOf(req), texts(5, 2));
  assert.equal(stepIds(lists), 'abc|de');
});

test('claude-changes: 無作為に作った操作でも、残った手順の番号は今の手順書、消えた手順の番号は指示の前の手順書と一致する', () => {
  let checked = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const pick = rng(seed);
    const before = sample();
    let lists = before;
    const records = [];
    for (let k = 0; k < 3; k++) { const r = apply(lists, randomOps(lists, pick)); records.push(r.record); lists = r.lists; }
    const req = Changes.build(records);
    const check = (now) => {
      const [old, cur] = [Ops.stepNumbers(before), Ops.stepNumbers(now)];
      for (const c of req.changes) {
        if (!['updateStep', 'addStep', 'moveStep', 'deleteStep'].includes(c.kind)) continue;
        const no = Number((/手順 (\d+)「/.exec(c.label) || [])[1]) || undefined;
        const want = c.kind === 'deleteStep' ? old.get(c.stepId) : cur.has(c.stepId) ? cur.get(c.stepId) : old.get(c.stepId);
        if (c.kind !== 'deleteStep' && !cur.has(c.stepId) && now !== lists) continue; // 戻して消えた手順は、反映した時の番号
        if (c.kind === 'deleteStep' && !old.has(c.stepId) && now !== lists) continue;
        assert.equal(no, want, `種 ${seed} ${c.label}`);
        checked += 1;
      }
    };
    check(lists);
    const u = Changes.undo(lists, req, req.units.slice(0, 1).map((x) => x.id));
    Changes.renumber(req, u.checklists);
    check(u.checklists);
  }
  assert.ok(checked > 1000, `確かめた数 ${checked}`);
});

test('claude-changes: 反映しなかった変更の番号も、反映した後の手順書に合わせる', () => {
  const r = apply(sample(), [{ op: 'deleteStep', stepId: 'a' }, { op: 'updateStep', stepId: 'e', note: 'x' }]);
  const req = Changes.build([r.record]);
  const now = sample();
  now[0].sections[1].items[1].note = '利用者';
  const c = Changes.carry(now, req, req.units.map((u) => u.id));
  assert.deepEqual(c.unapplied.map((u) => u.labels), [['手順 4「申請する」のメモを変更']]);
});

test('claude-changes: 同じ指示の中で Claude が自分で直した分は、1 件にまとめる（tidy）', () => {
  // refs で前の操作の手順・フェーズを指す
  const run = (operations) => {
    const r = apply(sample(), operations).record;
    const changes = Changes.tidy(r.changes, r.before, r.after);
    return Changes.build([Object.assign({}, r, { changes })]).units.map((u) => u.labels);
  };
  const add = { op: 'addStep', ref: '@x', sectionId: 's1', text: '仮の名前' };
  assert.deepEqual(run([add, { op: 'updateStep', stepId: '@x', text: '押印する', note: 'メモ' }, { op: 'moveStep', stepId: '@x', sectionId: 's1', afterStepId: 'a' }]), [['手順 2「押印する」を追加']]);
  assert.deepEqual(run([add, { op: 'deleteStep', stepId: '@x' }, { op: 'updateStep', stepId: 'b', note: '社外も可' }]), [['手順 2「画面を開く」のメモを変更']]);
  assert.deepEqual(run([{ op: 'updateStep', stepId: 'b', text: '画面', note: '1' }, { op: 'updateStep', stepId: 'b', note: '2', body: '<p>本文</p>' }]), [['手順 2「画面」の手順の内容・メモ・本文を変更']]);
  assert.deepEqual(run([{ op: 'updateStep', stepId: 'b', note: '1', time: '5' }, { op: 'updateStep', stepId: 'b', note: '社内のみ' }]), [['手順 2「画面を開く」の所要時間を変更']], '元に戻した欄は書かない');
  assert.deepEqual(run([{ op: 'updateStep', stepId: 'b', text: '別の名前' }, { op: 'deleteStep', stepId: 'b' }]), [['手順 2「画面を開く」を削除（画像 1 枚を含む）']]);
  assert.deepEqual(run([{ op: 'moveStep', stepId: 'b', sectionId: 's2' }, { op: 'moveStep', stepId: 'b', sectionId: 's2', afterStepId: 'd' }]), [['手順 4「画面を開く」を移動']]);
  assert.deepEqual(run([{ op: 'renameSection', sectionId: 's1', title: '準備 1' }, { op: 'renameSection', sectionId: 's1', title: '事前の準備' }]), [['フェーズ名「準備」を「事前の準備」に変更']]);
  assert.deepEqual(run([{ op: 'renameSection', sectionId: 's1', title: '準備 1' }, { op: 'renameSection', sectionId: 's1', title: '準備' }]), []);
  assert.deepEqual(run([{ op: 'updateChecklist', checklistId: 'c1', title: '精算 1' }, { op: 'updateChecklist', checklistId: 'c1', title: '経費の精算' }]), [['手順書の題「経費精算」を「経費の精算」に変更']]);
  // 統合は、内容が移るため、まとめない
  assert.deepEqual(run([add, { op: 'mergeSteps', stepId: '@x', intoStepId: 'a' }]).flat().length, 2);
});
