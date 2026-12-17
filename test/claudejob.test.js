'use strict';
// claude-job.js（長い手順書を分けて送る処理。docs/spec-claude-edition-mcp.md 12 章）の試験
//   - 返事の読み方（1 行に 1 件・最後の行・3.2 の形・途中で切れた行）
//   - 区切り方（手順・文字・添付資料）
//   - run: 1 回で送れる時・分けて送る時・途中で切れた時の送り直し・進まない時に止める・失敗した時
// Claude と手順書の窓口（aiBridge）は、checklist-ops.js を使う偽の窓口にする。
const test = require('node:test');
const assert = require('node:assert/strict');
const ops = require('../checklist-ops.js');
const J = require('../artifact/src/claude-job.js');

test('parseLines: 1 行に 1 件の操作と最後の行を読む。途中で切れた行は読まない', () => {
  const r = J.parseLines([
    '{"op":"updateStep","stepId":"a","note":"x"}',
    '```',
    '{"op":"updateStep","stepId":"b","note":"y"}',
    '{"done":true,"summary":"要約"}',
  ].join('\n'));
  assert.equal(r.operations.length, 2);
  assert.equal(r.summary, '要約');
  assert.equal(r.done, true);
  const cut = J.parseLines('{"op":"updateStep","stepId":"a","note":"x"}\n{"op":"updateStep","stepId":"b","no');
  assert.equal(cut.operations.length, 1);
  assert.equal(cut.done, false);
  const rev = J.parseLines('{"done":true,"summary":"s","reviseReport":[{"request":"r","result":"done"}]}');
  assert.deepEqual(rev.reviseReport, [{ request: 'r', result: 'done' }]);
});

test('parseLines: 3.2 の形（operations の配列）で返した時も読む', () => {
  const r = J.parseLines('```json\n{"operations":[{"op":"updateStep","stepId":"a","note":"x"}],\n"summary":"要約"}\n```');
  assert.equal(r.operations.length, 1);
  assert.equal(r.summary, '要約');
  assert.equal(r.done, true);
  assert.equal(J.parseLines('').done, false);
});

test('splitSteps: 大きさと画像の枚数で前から区切る。1 件で超える手順は 1 件で 1 区切り', () => {
  const list = [
    { id: 'a', bytes: 40, images: [] }, { id: 'b', bytes: 40, images: ['b#0'] }, { id: 'c', bytes: 40, images: ['c#0', 'c#1'] },
    { id: 'd', bytes: 500, images: [] }, { id: 'e', bytes: 10, images: [] },
  ];
  assert.deepEqual(J.splitSteps(list, 100, Infinity), [['a', 'b'], ['c'], ['d'], ['e']]);
  assert.deepEqual(J.splitSteps(list, 1000, 2), [['a', 'b'], ['c', 'd', 'e']]);
  assert.deepEqual(J.splitSteps([], 100, Infinity), []);
});

test('splitText: 行の切れ目で区切り、1 行で超える時は字の切れ目で分ける。文字は欠けない', () => {
  const text = ['あいう', 'えおかきく', 'け'.repeat(10)].join('\n');
  const chunks = J.splitText(text, 12);
  for (const c of chunks) assert.ok(J.bytes(c) <= 12, c);
  assert.equal(chunks.join('').replace(/\n/g, ''), text.replace(/\n/g, ''));
  assert.deepEqual(J.splitText('', 10), ['']);
});

test('attachmentChunks: 収まる時は 1 組。収まらない時は文字を区切り、画像はどの組にも入れる', () => {
  const img = { name: 'a.png', image: { size: 1 } };
  const small = [{ name: 'm.txt', text: 'abc' }, img];
  assert.deepEqual(J.attachmentChunks(small, 100), [small]);
  const big = [{ name: 'm.txt', text: Array.from({ length: 50 }, (_, i) => `行${i}`).join('\n') }, img];
  const chunks = J.attachmentChunks(big, 60);
  assert.ok(chunks.length > 1);
  for (const c of chunks) {
    assert.ok(c.includes(img), '画像は毎回添付する');
    assert.ok(c.filter((x) => !x.image).every((x) => J.bytes(x.text) <= 60));
  }
  assert.match(chunks[0][0].name, /^m\.txt（1\/\d+）$/);
  const all = chunks.flatMap((c) => c.filter((x) => !x.image).map((x) => x.text)).join('\n');
  assert.equal(all, big[0].text);
});

test('tocText: 収まらない時はフェーズだけにする', () => {
  const full = { checklists: [{ id: 'c', title: '手順書', sections: [{ id: 's', title: '準備', steps: [{ id: 'a', no: 1, text: '手順A' }, { id: 'b', no: 2, text: '手順B' }] }] }] };
  assert.match(J.tocText(full, 10000), /1\. 手順A \(a\)/);
  const short = J.tocText(full, 100); // 全部は 108 バイト
  assert.match(short, /フェーズ「準備」\(s\) 手順 1〜2/);
  assert.doesNotMatch(short, /手順A/);
});

// ---- run ----------------------------------------------------------------------------
function makeState(n, bodyLen) {
  const items = Array.from({ length: n }, (_, i) => ({ id: `st${i}`, text: `手順${i + 1}`, note: '', time: '', body: '説明'.repeat(bodyLen), images: [] }));
  return { checklists: [{ id: 'c1', title: '長い手順書', type: 'template', sections: [{ id: 'sec1', title: '準備', items }] }] };
}
// checklist-ops.js で state に直接適用する偽の aiBridge（［元に戻す］の記録も持つ）
function fakeBridge(state, dups) {
  const undo = new Map();
  let seq = 0;
  const calls = [];
  return {
    state: () => state,
    calls,
    undo(id) {
      const u = undo.get(id);
      state = JSON.parse(u);
      undo.delete(id);
      return { ok: true };
    },
    async getMany(ids, opts) {
      calls.push({ kind: 'getMany', ids, stepIds: opts && opts.stepIds });
      return ops.outlineState(state, { checklistIds: ids });
    },
    async duplicates() { return dups || { images: [], texts: [] }; },
    async apply(list, o) {
      const before = JSON.stringify(state);
      const r = ops.applyOperations(state, list, { checklistId: o.checklistId, now: Date.now() });
      state = r.state;
      let undoId = null;
      if (r.changes.length) { undoId = ++seq; undo.set(undoId, before); }
      return { changes: r.changes, rejected: r.rejected, created: r.created || [], deleted: r.deleted || [], undoId };
    },
  };
}
const stepIdsOf = (prompt) => {
  const m = /\n# 手順書\n(.+)\n/.exec(prompt);
  return JSON.parse(m[1]).checklists.flatMap((c) => c.sections.flatMap((s) => s.steps.map((x) => x.id)));
};
function jobOptions(bridge, ask, extra) {
  return Object.assign({
    ask, bridge, ops,
    attachmentSection: (list) => (list.length ? `\n# 添付資料\n${list.map((a) => a.text || a.name).join('\n')}` : ''),
    prepareImages: async () => ({ blobs: [], ids: [] }),
    maxPromptBytes: 262144, imageRoom: 0, attachmentBlobs: [], attachedNames: [],
    scope: { target: 'current', checklistIds: ['c1'], checklistId: 'c1', selectedStepIds: [], label: 'この手順書' },
    instruction: '説明文を直してください。', dedupe: false, today: '2026-12-17', attachments: [],
  }, extra);
}

test('run: 1 回で送れる時は 1 回で送り、返事の操作を適用する', async () => {
  const bridge = fakeBridge(makeState(3, 10));
  const prompts = [];
  const r = await J.run(jobOptions(bridge, async (p) => {
    prompts.push(p);
    return { text: '{"op":"updateStep","stepId":"st1","note":"メモ"}\n{"done":true,"summary":"直しました。"}' };
  }));
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /# 分けて送っていること/);
  assert.match(prompts[0], /1 行に 1 件の操作/);
  assert.equal(r.changes.length, 1);
  assert.deepEqual(r.summaries, ['直しました。']);
  assert.equal(r.undoIds.length, 1);
  assert.equal(r.error, null);
  assert.equal(bridge.state().checklists[0].sections[0].items[1].note, 'メモ');
});

test('run: 長い手順書は手順を区切って前から送り、どの手順も 1 回だけ担当させる', async () => {
  const bridge = fakeBridge(makeState(60, 100)); // 1 手順 約 750 バイト
  const prompts = [];
  const progress = [];
  const r = await J.run(jobOptions(bridge, async (p) => {
    prompts.push(p);
    const ids = stepIdsOf(p);
    return { text: `{"op":"updateStep","stepId":"${ids[0]}","note":"担当 ${prompts.length}"}\n{"done":true,"summary":"${prompts.length} 回目"}` };
  }, { maxPromptBytes: 40000, onProgress: (x) => progress.push(x) }));
  assert.ok(prompts.length >= 3, `回数 ${prompts.length} ${r.error}`);
  for (const p of prompts) assert.ok(J.bytes(p) <= 40000, '1 回に送れる量に収まる');
  const seen = prompts.flatMap(stepIdsOf);
  assert.equal(new Set(seen).size, 60, 'すべての手順を送る');
  assert.equal(seen.length, 60, '同じ手順を 2 回送らない');
  assert.match(prompts[1], new RegExp(`依頼を ${prompts.length} 回に分けて送っています。これは 2 回目です。`));
  assert.match(prompts[1], /全体の目次:\n手順書「長い手順書」\(c1\)/);
  assert.equal(r.changes.length, prompts.length);
  assert.equal(r.undoIds.length, prompts.length);
  assert.equal(r.summaries.length, prompts.length);
  assert.deepEqual(progress.map((x) => x.round), prompts.map((_, i) => i + 1));
  assert.equal(progress[1].changed, 1, '前の回までに変更した件数');
  // ［元に戻す］: 後の回から戻すと、元の手順書に戻る
  for (const id of r.undoIds.slice().reverse()) bridge.undo(id);
  assert.ok(bridge.state().checklists[0].sections[0].items.every((x) => x.note === ''));
  // 画像の情報は、その回の手順の分だけ読む
  const partial = bridge.calls.filter((c) => c.stepIds);
  assert.ok(partial.every((c) => c.stepIds.length < 60));
});

test('run: 返事が途中で切れた時は、受け取れた操作を適用して同じ回を送り直す', async () => {
  const bridge = fakeBridge(makeState(3, 10));
  const prompts = [];
  const answers = [
    '{"op":"updateStep","stepId":"st0","note":"A"}\n{"op":"updateStep","stepId":"st1","no', // 切れた
    '{"op":"updateStep","stepId":"st1","note":"B"}\n{"done":true,"summary":"続きです。"}',
  ];
  const r = await J.run(jobOptions(bridge, async (p) => { prompts.push(p); return { text: answers.shift(), truncated: prompts.length === 1 }; }));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /# 前の返事で適用した変更\n前の返事で、次の変更を適用しました[^]*- 手順 1「手順1」のメモを変更/);
  assert.match(prompts[1], /"note":"A"/, '送り直す時は、適用した後の手順書を送る');
  assert.equal(r.changes.length, 2);
  assert.equal(r.undoIds.length, 2);
  assert.equal(r.error, null);
});

test('run: 送り直しても 1 件も受け取れない時は止める', async () => {
  const bridge = fakeBridge(makeState(3, 10));
  let n = 0;
  const r = await J.run(jobOptions(bridge, async () => { n += 1; return { text: '{"op":"upd', truncated: true }; }));
  assert.equal(n, 1);
  assert.equal(r.error, J.TEXT.cutoff);
  assert.equal(r.changes.length, 0);
});

test('run: 途中の回で失敗した時は、それまでの回の変更を残して止める', async () => {
  const bridge = fakeBridge(makeState(60, 100));
  let n = 0;
  const r = await J.run(jobOptions(bridge, async (p) => {
    n += 1;
    if (n === 2) throw Object.assign(new Error('stop'), { code: 'cancelled' });
    return { text: `{"op":"updateStep","stepId":"${stepIdsOf(p)[0]}","note":"x"}\n{"done":true,"summary":""}` };
  }, { maxPromptBytes: 40000 }));
  assert.equal(n, 2);
  assert.equal(r.error.code, 'cancelled');
  assert.equal(r.changes.length, 1);
  assert.equal(r.undoIds.length, 1);
});

test('run: 添付資料が長い時は、行の切れ目で区切って送る', async () => {
  const bridge = fakeBridge(makeState(3, 10));
  const text = Array.from({ length: 2000 }, (_, i) => `議事 ${i}: 決定事項を記録する。`).join('\n'); // 約 90KB
  const prompts = [];
  const r = await J.run(jobOptions(bridge, async (p) => { prompts.push(p); return { text: '{"done":true,"summary":""}' }; },
    { maxPromptBytes: 80000, attachments: [{ name: '議事メモ.txt', text }] }));
  assert.ok(prompts.length >= 2, `回数 ${prompts.length}`);
  for (const p of prompts) assert.ok(J.bytes(p) <= 80000);
  assert.match(prompts[0], /この回の添付資料は 1\/\d+ 番目の区切りです/);
  const sent = prompts.map((p) => p.slice(p.indexOf('# 添付資料'))).join('\n');
  for (const i of [0, 999, 1999]) assert.ok(sent.includes(`議事 ${i}: 決定事項を記録する。`), `行 ${i}`);
  assert.equal(r.error, null);
});

test('run: 重複の整理だけの時、候補がなければ送らず、長い手順書は候補のある区切りだけを送る', async () => {
  const none = await J.run(jobOptions(fakeBridge(makeState(3, 10)), async () => { throw new Error('送らない'); },
    { dedupe: true, dedupeOnly: true }));
  assert.equal(none.noDuplicates, true);
  assert.equal(none.rounds, 0);

  const dups = { images: [], texts: [{ stepIds: ['st50', 'st51'], similarity: 0.9 }] };
  const prompts = [];
  const r = await J.run(jobOptions(fakeBridge(makeState(60, 100), dups), async (p) => { prompts.push(p); return { text: '{"done":true,"summary":""}' }; },
    { maxPromptBytes: 40000, dedupe: true, dedupeOnly: true }));
  assert.equal(prompts.length, 1, '候補のある区切りだけ');
  assert.ok(stepIdsOf(prompts[0]).includes('st50'));
  assert.equal(r.error, null);
});
