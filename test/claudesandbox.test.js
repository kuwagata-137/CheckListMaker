'use strict';
// プログラムの実行（claude-sandbox.js）の試験のうち、画面に依存しない処理。実行そのものは claudesandbox.browser.test.js（docs/design-ai-editing.md 8 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const { fakeClaude, bootArtifact } = require('./artifact-harness');
const Ops = require(path.join(ROOT, 'checklist-ops.js'));
const S = require(path.join(ROOT, 'artifact', 'src', 'claude-sandbox.js'));

const bad = (ops) => { const r = S.checkOperations(ops); assert.equal(r.ok, false, JSON.stringify(ops)); return r.message; };

test('結果の検証: 正しい操作の配列は、そのまま通す', () => {
  const ops = [
    { op: 'updateStep', stepId: 'a', time: 15, done: true }, { op: 'updateStep', stepId: 'a', time: '15', body: '<p>x</p>' },
    { op: 'addStep', sectionId: 's', afterStepId: null, text: 'x', ref: 'n1' }, { op: 'moveStep', stepId: 'a', sectionId: 's' },
    { op: 'editImage', imageId: 'a#0', add: [{ type: 'rect' }], crop: { x: 0 } }, { op: 'moveImage', imageId: 'a#0', toStepId: 'b', index: 0 },
    { op: 'createChecklist', title: '新', sections: [{ title: '準備', steps: [{ text: 'x', time: 1 }] }], cover: { enabled: true } },
    { op: 'updateRevision', revisionId: 'r', note: 'x' },
  ];
  assert.deepEqual(S.checkOperations(ops), { ok: true, operations: ops });
  assert.deepEqual(S.checkOperations([]), { ok: true, operations: [] });
});

test('結果の検証: 使えない操作・知らない項目・型の誤りを、件数の位置を付けて返す', () => {
  assert.match(bad({ checklists: [] }), /配列を return/);
  assert.match(bad(null), /配列を return/);
  for (const op of ['addImage', 'run', 'figure', 'compose', 'look', 'toString', '__proto__']) assert.match(bad([{ op }]), /1 件目: .*使えません/);
  assert.match(bad([{ op: 'updateStep', stepId: 'a' }, 'x']), /^2 件目: op/);
  assert.match(bad([{ op: 'updateStep', stepId: 'a', minutes: 5 }]), /"minutes" という項目は使えません（使える項目: stepId/);
  assert.match(bad(JSON.parse('[{"op":"updateStep","stepId":"a","__proto__":{"x":1}}]')), /__proto__/);
  assert.match(bad([{ op: 'updateStep', time: 5 }]), /stepId がありません/);
  assert.match(bad([{ op: 'updateStep', stepId: 7 }]), /stepId は/);
  assert.match(bad([{ op: 'updateStep', stepId: 'a', time: null }]), /NaN/); // NaN は JSON にすると null になる
  assert.match(bad([{ op: 'updateStep', stepId: 'a', text: { x: 1 } }]), /text は、文字/);
  assert.match(bad([{ op: 'moveImage', imageId: 'a#0', toStepId: 'b', index: 1.5 }]), /整数/);
  assert.match(bad([{ op: 'deleteChecklist' }]), /checklistId がありません/);
  assert.match(bad([{ op: 'createChecklist', title: 'x', sections: [{ steps: [{ text: 'x', images: ['data:'] }] }] }]), /sections の中: steps の中: "images"/);
  assert.match(bad(Array.from({ length: S.LIMITS.operations + 1 }, () => ({ op: 'deleteStep', stepId: 'a' }))), /5,000 件まで/);
  assert.equal(bad(Array.from({ length: 100 }, () => 1)).split('\n').length, 5, '誤りは 5 件まで');
});

test('結果の検証: 依頼文に書いた操作は、addImage を除いてすべて使える', () => {
  const named = new Set([...Ops.RULES.join('\n').matchAll(/^- \{"op":"(\w+)"/gm)].map((m) => m[1]));
  assert.ok(named.size > 20);
  for (const op of named) {
    const { message = '' } = S.checkOperations([{ op }]);
    assert.equal(/使えません/.test(message), op === 'addImage', op);
  }
});

test('誤りの文: 種類・行・文を書き、2,000 字までにする', () => {
  assert.equal(S.errorText({ kind: 'runtime', name: 'ReferenceError', message: 'x is not defined', line: 3 }), '実行中の誤り（3 行目） — ReferenceError: x is not defined');
  assert.equal(S.errorText({ kind: 'runtime', message: 'x'.repeat(9999) }).length, 2000);
  assert.match(S.errorText(null), /内容は分かりません/);
});

test('実行できない画面（Worker がない）では、プログラムを動かさずに理由を返す', async () => {
  const app = bootArtifact(fakeClaude());
  await app.api();
  const w = app.window;
  assert.equal((await w.CLMSandbox.available()).ok, false);
  const r = await w.CLMSandbox.run({ code: 'return []', data: {} });
  assert.equal(r.ok, false);
  assert.equal(r.error.kind, 'start');
  assert.equal(r.error.fixable, false);
  assert.equal(w.document.querySelectorAll('iframe[sandbox]').length, 0);
  app.close();
});

test('プログラムの結果: 操作の説明（editPrompt）にある項目は、すべて受け付ける。アプリの中だけの操作は受け付けない', () => {
  const S = require('../artifact/src/claude-sandbox.js');
  const good = [{ op: 'updateStep', stepId: 'a', caution: '注意' }, { op: 'addStep', sectionId: 's', text: 'x', caution: '' }, { op: 'updateChecklist', checklistId: 'c', category: '経理' },
    { op: 'createChecklist', title: 'x', category: '経理' }, { op: 'editImage', imageId: 'a#0', redo: true, mosaic: [] },
    { op: 'replaceRange', range: 'r1', text: '' }, { op: 'replaceRange', range: 'r1', html: '<b>x</b>', dropBlank: true }]; // 選んだ範囲の文は、replaceRange だけで書かせる（claude-range.js の rules）
  for (const x of good) assert.equal(S.checkOperations([x]).ok, true, JSON.stringify(x));
  for (const op of ['remakeImage', 'addImage', 'figure', 'compose', 'run', 'plan']) assert.equal(S.checkOperations([{ op, imageId: 'a#0' }]).ok, false, op);
});
