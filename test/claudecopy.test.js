'use strict';
// 手本の写しの検査（claude-copy.js・claude-examples.js）と、直させた操作の対応（CLMProtocol.unanswered）の試験。docs/design-ai-editing.md 10.4
const test = require('node:test');
const assert = require('node:assert/strict');
const X = require('../artifact/src/claude-examples.js');
const Protocol = require('../artifact/src/claude-protocol.js');
const { copies, fixes, booksOf } = require('./copy-cases');

function checkOf(more = {}, o = {}) {
  const b = booksOf(more);
  return X.createCheck(Object.assign({ example: b.gas, checklists: b.checklists, scopeIds: ['desk'], checklistId: 'desk', texts: more.texts || [], mark: 'M' }, o));
}
const passes = (op, more) => checkOf(more).run([op]).operations.length === 1;
const texts = () => booksOf().gas.sections.flatMap((s) => s.items).map((x) => x.text).filter((t) => t.length > 30);
// 元の文だけがある手順書（同じ文がある、ほかの手順は空にする）
const only = (text, more) => ({ desk: Object.assign({ d1: { text: '' }, d2: { text }, d3: { text: '', note: '' }, d5: { text: '', body: '' }, d6: { text: '' }, d7: { text: '', note: '' } }, more) });

test('写しの例は、すべて断る', () => {
  assert.ok(copies.length >= 30);
  for (const [name, op, more] of copies) assert.equal(passes(op, more), false, name);
});

test('正しい直しの例は、すべて受け付ける', () => {
  assert.ok(fixes.length >= 30);
  for (const [name, op, more] of fixes) assert.equal(passes(op, more), true, name);
});

test('元の文の 1 語が手本の語に替わった時は、その語がほかの手順にあっても断る', () => {
  const easy = ['時', '後', '次', '必', '確', '同', '前'];
  let n = 0;
  for (const t of texts()) {
    for (const m of t.matchAll(/[0-9]+|[ァ-ヶー]+|[一-龠々]+/g)) {
      if (easy.includes(m[0])) continue;
      const word = /[0-9]/.test(m[0]) ? '77' : /[ァ-ヶ]/.test(m[0]) ? 'ノート' : '別紙';
      const was = (t.slice(0, m.index) + word + t.slice(m.index + m[0].length)).replace(/ます$/, 'る');
      for (const d8 of [{}, { text: t.slice(m.index, m.index + m[0].length + 1), note: `${m[0]}を見る。棚の${m[0]}` }]) {
        n += 1;
        assert.equal(passes({ op: 'updateStep', stepId: 'd2', text: t }, only(was, { d8 })), false, `${was} → ${t}`);
      }
    }
  }
  assert.ok(n > 100, `${n} 件`);
});

test('文末・つなぎ・句読点だけの違いは受け付ける。打ち消しが反対になる時は断る', () => {
  for (const t of texts()) {
    const stem = t.replace(/ます$/, '');
    for (const [was, now] of [['る', 'ます'], ['た', 'ます'], ['ること', 'ます'], ['', 'ます'], ['ます', 'てください'], ['ない', 'ません']]) assert.equal(passes({ op: 'updateStep', stepId: 'd2', text: stem + now }, only(stem + was)), true, stem + was);
    for (const was of [t.replace(/、/g, ''), t.replace(/、/g, '。'), t.replace(/てから/g, 'た後に')]) assert.equal(passes({ op: 'updateStep', stepId: 'd2', text: t }, only(was)), true, was);
    for (const [was, now] of [['ない', 'ます'], ['る', 'ません']]) assert.equal(passes({ op: 'updateStep', stepId: 'd2', text: stem + now }, only(stem + was)), stem.length + 1 < 30, `${stem + was} → ${now}`);
  }
});

test('対象が「すべての手順書」の時は、手本にしかない長い URL を断る。元の文にある URL は受け付ける', () => {
  const url = 'https://portal.example.co.jp/reception/manual/index.html';
  const all = { scopeIds: ['desk', 'gas'], checklistId: null };
  const op = { op: 'updateStep', stepId: 'd4', note: `${url} を開く` };
  assert.equal(checkOf({}, all).run([op]).operations.length, 1);
  assert.equal(checkOf({ desk: { d3: { note: '' } } }, all).run([op]).operations.length, 0);
});

test('手本の手順書を変える操作と、手本の手順・画像を写す・移す操作は、書き直させずに断る', () => {
  const take = [{ op: 'copyImage', imageId: 'g1#0', toStepId: 'd1' }, { op: 'moveImage', imageId: 'g1#0', toStepId: 'd1' }, { op: 'moveStep', stepId: 'g1', sectionId: 'desk-s1' }, { op: 'mergeSteps', stepId: 'g1', intoStepId: 'd1' },
    { op: 'moveSection', sectionId: 'gas-s1' }, { op: 'duplicateChecklist', checklistId: 'gas' }, { op: 'copyImage', imageId: 'd1#0', toStepId: 'g1' }, { op: 'moveStep', stepId: 'd1', sectionId: 'gas-s1' }, { op: 'mergeSteps', stepId: 'd1', intoStepId: 'g1' }];
  const change = [{ op: 'updateStep', stepId: 'g1', text: '短い' }, { op: 'deleteStep', stepId: 'g1' }, { op: 'addStep', sectionId: 'gas-s1', text: '足す' }, { op: 'editImage', imageId: 'g1#0', add: [] }, { op: 'removeImage', imageId: 'g1#0' },
    { op: 'renameSection', sectionId: 'gas-s1', title: '題' }, { op: 'deleteSection', sectionId: 'gas-s1' }, { op: 'updateCover', checklistId: 'gas', title: '題' }, { op: 'deleteChecklist', checklistId: 'gas' }, { op: 'resetChecks', checklistId: 'gas' }, { op: 'addSection', checklistId: 'gas', title: '題' }];
  for (const scopeIds of [['desk'], ['desk', 'gas']]) {
    for (const [ops, why] of [[take, '手本の手順と画像は写さないため、反映しませんでした'], [change, '手本の手順書は変更しないため、反映しませんでした']]) {
      const r = checkOf({}, { scopeIds }).run(ops);
      assert.deepEqual([r.operations, r.feedback, r.held], [[], '', []]);
      assert.equal(r.rejected.length, ops.length);
      for (const text of r.rejected) assert.ok(text.endsWith(`: ${why}`), text);
    }
  }
  // 手本を開いていて、手順書を指定しない操作
  const open = { op: 'updateCover', title: '題' };
  assert.equal(checkOf({}, { scopeIds: ['desk', 'gas'], checklistId: 'gas' }).run([open]).operations.length, 0);
  assert.equal(checkOf().run([open]).operations.length, 1);
  // 断った操作が作る物を使う操作も断る。編集する手順書の中の操作は受け付ける
  const r = checkOf().run([{ op: 'duplicateChecklist', checklistId: 'gas', ref: 'n' }, { op: 'updateCover', checklistId: 'n', title: '題' }, { op: 'copyImage', imageId: 'd1#0', toStepId: 'd2' }]);
  assert.deepEqual(r.operations.map((x) => x.op), ['copyImage']);
  assert.match(r.rejected[1], /追加する先を反映しなかったため/);
});

test('同じ ID がほかの手順書にもある時は、手本の物とみなさない', () => {
  const b = booksOf();
  b.gas.sections[0].items[0].id = 'd1';
  assert.equal(X.createCheck({ example: b.gas, checklists: [b.desk, b.gas], scopeIds: ['desk'], mark: 'M' }).run([{ op: 'updateStep', stepId: 'd1', text: '短い' }]).operations.length, 1);
});

// ---- 直させた操作と、書き直した操作の対応 ------------------------------------------------------
const wait = (op, ...keys) => ({ op, keys, reason: JSON.stringify(op), left: (list) => [list.join(), {}] });
const left = (waiting, ops, ranges) => Protocol.unanswered(waiting, ops, ranges).map((w) => [w.op, w.rest || null]);
test('直させた操作: 場所と項目ごとに対応させ、書き直していない物だけを残す', () => {
  const c = { op: 'updateStep', stepId: 'c', note: 'x' };
  const d = { op: 'updateStep', stepId: 'd', note: 'x', text: 'y' };
  const both = [wait(c, 'note'), wait(d, 'note')];
  assert.deepEqual(left(both, []), [[c, null], [d, null]]);
  assert.deepEqual(left(both, [{ op: 'updateStep', stepId: 'b', note: '別' }]), [[c, null], [d, null]], '関係のない操作');
  assert.deepEqual(left(both, [{ op: 'updateStep', stepId: 'c', note: '別' }]), [[d, null]]);
  assert.deepEqual(left(both, [{ op: 'updateStep', stepId: 'c', text: '別' }, { op: 'updateStep', stepId: 'd', note: '別' }]), [[c, ['note']], [d, ['text']]], '違う項目だけを書いた時');
  assert.deepEqual(left(both, [{ op: 'updateStep', stepId: 'c', note: '別' }, { op: 'updateStep', stepId: 'd', note: '別' }, { op: 'updateStep', stepId: 'd', text: '別' }]), []);
  const once = Protocol.unanswered(both, [{ op: 'updateStep', stepId: 'd', note: '別' }]);
  assert.deepEqual(left(once, [{ op: 'updateStep', stepId: 'd', text: '別' }]), [[c, null]], '2 回に分けて書き直した時');
  assert.deepEqual(left(both, [{ op: 'deleteStep', stepId: 'c' }, { op: 'mergeSteps', stepId: 'd', intoStepId: 'c' }]), [], '手順がなくなった時');
  assert.deepEqual(left(both, [{ op: 'replaceRange', range: 'r1', text: '別' }], [{ id: 'r1', stepId: 'c', field: 'note' }]), [[d, null]], '範囲で書き直した時');
  const ranges = ['r1', 'r2'].map((id) => ({ id, stepId: 'c', field: 'note' }));
  const r2 = { op: 'replaceRange', range: 'r2', text: 'x' };
  assert.deepEqual(left([wait(r2, 'text')], [{ op: 'replaceRange', range: 'r1', text: '' }], ranges), [[r2, null]], '同じ欄の、別の範囲');
  assert.deepEqual(left([wait(r2, 'text')], [{ op: 'replaceRange', range: 'r2', text: '別' }], ranges), []);
  assert.deepEqual(left([wait(r2, 'text')], [{ op: 'updateStep', stepId: 'c', note: '別' }], ranges), []);
});

test('直させた操作: 追加の操作は 1 つずつ対応させる。ref がある時は ref で選ぶ', () => {
  const a = { op: 'addStep', sectionId: 's', text: 'x' };
  const b = { op: 'addStep', sectionId: 's', text: 'y' };
  assert.deepEqual(left([wait(a, 'text'), wait(b, 'text')], [{ op: 'addStep', sectionId: 's', text: '別' }]), [[b, null]]);
  assert.deepEqual(left([wait(a, 'text'), wait(b, 'text')], [{ op: 'addStep', sectionId: 't', text: '別' }]), [[a, null], [b, null]], '別のフェーズ');
  const [m, n] = [Object.assign({ ref: 'm' }, a), Object.assign({ ref: 'n' }, b)];
  assert.deepEqual(left([wait(m, 'text'), wait(n, 'text')], [{ op: 'addStep', sectionId: 's', ref: 'n', text: '別' }]), [[m, null]]);
});
