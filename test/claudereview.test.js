'use strict';
// 手順書点検（claude-review.js）の試験。分けて送る処理・返事の読み取り・止めた時と失敗した時の扱い（docs/spec-ai-panel.md 6 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const Review = require(path.join(ROOT, 'artifact', 'src', 'claude-review.js'));
const Job = require(path.join(ROOT, 'artifact', 'src', 'claude-job.js'));

const manual = (n, images = 0, body = '') => ({ checklists: [{ id: 'c1', title: '手順書', sections: [{ id: 's1', title: '準備',
  steps: Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, no: i + 1, text: `手順${i + 1}`, note: '', body, images: Array.from({ length: images }, (_, k) => ({ id: `t${i + 1}#${k}` })) })) }] }], others: [] });
function options(full, answer, extra) {
  const calls = [];
  return Object.assign({ calls, checklistId: 'c1', maxPromptBytes: 262144, imageRoom: 5, imageEdge: 1024,
    bridge: { getMany: async () => full },
    prepareImages: async (ids, room) => ({ ids: ids.slice(0, room), blobs: ids.slice(0, room).map((id) => ({ id })) }),
    ask: async (prompt, blobs) => { calls.push({ prompt, images: blobs.map((b) => b.id) }); return { text: await answer(prompt, calls.length) }; } }, extra);
}
const DONE = '{"done":true}';
const line = (kind, stepId, problem = '問題') => JSON.stringify({ kind, stepId, problem, fix: '' });

test('手順書点検: 1 回で送れる時は、文章と画像の点検を 1 回にまとめる。指摘は種類と手順の順に並べ、重なりを除く', async () => {
  const o = options(manual(3, 1), async () => [line('wording', 't2'), line('privacy', 't3'), line('wording', 't1'), line('wording', 't2'), DONE].join('\n'));
  const r = await Review.run(o);
  assert.equal(o.calls.length, 1);
  assert.deepEqual(o.calls[0].images, ['t1#0', 't2#0', 't3#0']);
  assert.deepEqual(r.findings.map((f) => [f.kind, f.stepId]), [['privacy', 't3'], ['wording', 't1'], ['wording', 't2']]);
  assert.deepEqual([r.error, r.images, r.checkedImages], [null, 3, 3]);
});

test('手順書点検: 画像が多い時と手順書が長い時は、すべての手順と画像を、漏れなく分けて送る', async () => {
  const many = options(manual(12, 1), async () => DONE);
  const r1 = await Review.run(many);
  assert.deepEqual(many.calls.flatMap((c) => c.images).sort(), Array.from({ length: 12 }, (_, i) => `t${i + 1}#0`).sort());
  assert.ok(many.calls.every((c) => c.images.length <= 5));
  assert.equal(r1.checkedImages, 12);

  const long = options(manual(80, 0, '説明'.repeat(200)), async () => DONE, { maxPromptBytes: 40000 });
  await Review.run(long);
  assert.ok(long.calls.length > 1);
  assert.ok(long.calls.every((c) => Job.bytes(c.prompt) <= 40000), '1 回に送れる量を超えない');
  const all = long.calls.map((c) => c.prompt).join('\n');
  for (let i = 1; i <= 80; i++) assert.ok(all.includes(`"id":"t${i}"`), `手順 ${i} を送る`);
});

test('手順書点検: 画像を送れない画面では、文章だけを点検し、点検できなかった画像の枚数を返す', async () => {
  const o = options(manual(2, 1), async () => DONE, { imageRoom: 0 });
  const r = await Review.run(o);
  assert.doesNotMatch(o.calls[0].prompt, /"privacy"|"mismatch"/);
  assert.deepEqual([r.images, r.checkedImages], [2, 0]);
  const broken = options(manual(2, 1), async () => DONE, { prepareImages: async () => ({ ids: [], blobs: [] }) });
  const r2 = await Review.run(broken);
  assert.equal(r2.checkedImages, 0);
  assert.equal(broken.calls.length, 1, '画像を 1 枚も読めない時も、文章は点検する');
  assert.doesNotMatch(broken.calls[0].prompt, /"privacy"|"mismatch"/);
});

test('手順書点検: 返事が途中で切れた時は続きを頼み、続きがない時は、受け取った指摘とエラーを返す', async () => {
  const o = options(manual(2), async (p, n) => (n === 1 ? `${line('wording', 't1')}\n{"kind":"wor` : `${line('wording', 't2')}\n${DONE}`));
  const r = await Review.run(o);
  assert.match(o.calls[1].prompt, /# 前の返事で挙げた指摘/);
  assert.deepEqual(r.findings.map((f) => f.stepId), ['t1', 't2']);
  assert.equal(r.error, null);
  const cut = options(manual(2), async (p, n) => (n === 1 ? line('wording', 't1') : '点検しました。'));
  const r2 = await Review.run(cut);
  assert.equal(r2.findings.length, 1);
  assert.equal(r2.error, Job.TEXT.cutoff);
});

test('手順書点検: Claude の呼び出しに失敗した時は、残りを送らずに、それまでの指摘とエラーを返す', async () => {
  const failure = Object.assign(new Error('x'), { code: 'rate_limited' });
  const o = options(manual(100, 1), async (p, n) => { if (n > 4) throw failure; return `${line('wording', 't1')}\n${DONE}`; });
  const r = await Review.run(o);
  assert.equal(r.error, failure);
  assert.ok(r.findings.length > 0);
  assert.ok(o.calls.length < 21, '残りの依頼は送らない');
});

test('手順書点検: 修正の依頼は、指摘された手順と、指摘の種類に合う操作だけに限る。手順の不足がある時は、手順を追加できる', () => {
  const f = (kind, stepId) => ({ kind, stepId, problem: '問題', fix: '' });
  const a = Review.fixRequest([f('privacy', 't1'), f('wording', 't2')]);
  assert.deepEqual(a.only, { ops: ['editImage', 'updateStep'], steps: ['t1', 't2'] });
  assert.deepEqual(a.imageStepIds, ['t1']);
  assert.match(a.instruction, /モザイクをかけてください/);
  const b = Review.fixRequest([f('missing', 't1'), f('wording', 't2')]);
  assert.deepEqual(b.only, { ops: ['addStep', 'updateStep'], steps: null });
  assert.doesNotMatch(b.instruction, /モザイク/);
});
