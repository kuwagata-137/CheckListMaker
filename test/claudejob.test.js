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

// ---- 重複の整理（12.7） ----
// 試験用の画像（RGBA）。背景は白、圧縮のずれの代わりに ±noise の揺らぎを入れる
let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
function makeImg(w, h, noise = 8) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const n = Math.round((rand() - 0.5) * 2 * noise);
    data[i * 4] = 240 + n; data[i * 4 + 1] = 240 + n; data[i * 4 + 2] = 240 + n; data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}
const copyImg = (img, noise = 0) => {
  const out = makeImg(img.width, img.height, 0);
  for (let i = 0; i < img.data.length; i++) out.data[i] = (i % 4 === 3) ? 255 : Math.max(0, Math.min(255, img.data[i] + Math.round((rand() - 0.5) * 2 * noise)));
  return out;
};
function fill(img, x, y, w, h, [r, g, b]) {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) {
    const k = (yy * img.width + xx) * 4;
    img.data[k] = r; img.data[k + 1] = g; img.data[k + 2] = b;
  }
  return img;
}
// 赤い枠（#ef4444 の四角の線）
const RED = [239, 68, 68];
function frame(img, x, y, w, h, lw = 3) {
  fill(img, x, y, w, lw, RED); fill(img, x, y + h - lw, w, lw, RED);
  fill(img, x, y, lw, h, RED); fill(img, x + w - lw, y, lw, h, RED);
  return img;
}
// 赤い輪（クリック位置の丸い印）
function ring(img, cx, cy, r, lw = 3) {
  for (let y = cy - r - lw; y <= cy + r + lw; y++) for (let x = cx - r - lw; x <= cx + r + lw; x++) {
    const d = Math.hypot(x - cx, y - cy);
    if (d >= r - lw / 2 && d <= r + lw / 2) fill(img, x, y, 1, 1, RED);
  }
  return img;
}
// 画面らしい画像: 入力欄・ボタン・文字
function screen(w = 640, h = 360) {
  const img = makeImg(w, h);
  fill(img, 0, 0, w, 30, [30, 90, 160]); // 見出しの帯
  fill(img, 100, 100, 200, 30, [255, 255, 255]); fill(img, 100, 100, 200, 1, [120, 120, 120]); // 入力欄
  fill(img, 400, 250, 120, 36, [40, 120, 200]); // ボタン
  for (let i = 0; i < 8; i++) fill(img, 60 + i * 14, 60, 9, 12, [40, 40, 40]); // 文字
  return img;
}

test('compareImages: 違う所がない・赤い枠だけ・入力中の縦棒だけ・時計だけの時は重複', () => {
  const base = screen();
  assert.deepEqual([J.compareImages(base, copyImg(base)).same, J.compareImages(base, copyImg(base)).reason], [true, 'same']);
  // クリックした位置（赤い枠・赤い輪）だけが違う
  const a = frame(copyImg(base), 95, 95, 210, 40);
  const b = frame(copyImg(base), 395, 245, 130, 46);
  assert.deepEqual([J.compareImages(a, b).same, J.compareImages(a, b).reason], [true, 'marker']);
  assert.equal(J.compareImages(base, ring(copyImg(base), 460, 268, 16)).same, true, '印がない画像と、丸い印の画像');
  // 入力中に点滅する縦棒だけが違う
  const caret = fill(copyImg(base), 110, 107, 1, 16, [0, 0, 0]);
  assert.deepEqual([J.compareImages(base, caret).same, J.compareImages(base, caret).reason], [true, 'caret']);
  // 画面の右下の隅（時計）だけが違う
  const clock = fill(copyImg(base), 590, 342, 30, 10, [0, 0, 0]);
  assert.deepEqual([J.compareImages(base, clock).same, J.compareImages(base, clock).reason], [true, 'clock']);
});

test('compareImages: 入力した値・チェック・赤い文字・開いた項目が違う時は残す', () => {
  const base = screen();
  // 赤い枠の位置が違い、入力欄の値も違う
  const a = frame(copyImg(base), 95, 95, 210, 40);
  const b = fill(frame(copyImg(base), 395, 245, 130, 46), 108, 108, 40, 14, [30, 30, 30]);
  const r = J.compareImages(a, b);
  assert.equal(r.same, false);
  assert.equal(r.reason, 'changed');
  // チェックを 1 つ付けただけ
  assert.equal(J.compareImages(base, fill(copyImg(base), 300, 200, 10, 10, [20, 20, 20])).same, false);
  // 赤い文字（小さい赤は赤い枠ではない）
  assert.equal(J.compareImages(base, fill(copyImg(base), 100, 150, 8, 12, RED)).same, false);
  // 赤で塗りつぶした大きな範囲も、赤い枠ではない
  assert.equal(J.compareImages(base, fill(copyImg(base), 100, 150, 60, 30, RED)).same, false);
  // 開いた項目（メニュー）
  const menu = fill(copyImg(base), 300, 40, 120, 90, [252, 252, 252]);
  for (let i = 0; i < 4; i++) fill(menu, 310, 50 + i * 20, 60, 8, [60, 60, 60]);
  assert.equal(J.compareImages(base, menu).same, false);
  // 行を選んだ時の薄い色（マウスを重ねた時の色など）
  assert.equal(J.compareImages(base, fill(copyImg(base), 60, 200, 200, 20, [215, 232, 250])).same, false);
  // 画面全体でない画像（正方形）の右下の隅は、時計とみなさない
  const sq = screen(360, 360);
  assert.equal(J.compareImages(sq, fill(copyImg(sq), 330, 342, 20, 10, [0, 0, 0])).same, false);
  // 大きさが違う
  assert.equal(J.compareImages(base, screen(320, 180)).same, false);
});

function dedupeState() {
  const items = ['st0', 'st1', 'st2', 'st3'].map((id, i) => ({ id, text: `手順${i + 1}`, note: '', time: '', body: '', images: [`img-${id}`] }));
  return { checklists: [{ id: 'c1', title: '手順書', type: 'template', sections: [{ id: 'sec1', title: '準備', items }] }] };
}
function dedupePixels() {
  const base = screen();
  const typed = fill(copyImg(base), 108, 108, 40, 14, [30, 30, 30]); // 値を入力した後の画面
  return {
    'st0#0': frame(copyImg(base), 95, 95, 210, 40), // 入力欄をクリック
    'st1#0': frame(copyImg(base), 395, 245, 130, 46), // 同じ画面でボタンをクリック（値は同じ）→ 削除
    'st2#0': frame(copyImg(typed), 95, 95, 210, 40), // 値を入力した → 残す
    'st3#0': frame(copyImg(typed), 395, 245, 130, 46), // 入力した後に、ボタンをクリック（値は同じ）→ 削除
  };
}

test('run: 重複の整理だけの時、画像は Claude に聞かずに比べ、説明文の組だけを標準のモデルで聞く', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0', 'st2#0', 'st3#0'], stepIds: ['st0', 'st1', 'st2', 'st3'] }], texts: [{ stepIds: ['st3', 'st2'], similarity: 0.9 }] };
  const bridge = fakeBridge(dedupeState(), dups);
  const calls = [];
  const progress = [];
  const r = await J.run(jobOptions(bridge, async (p, images, opts) => {
    calls.push({ p, images, opts });
    return { text: '{"g":1,"same":true}\n{"done":true}' };
  }, { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id], onProgress: (x) => progress.push(x) }));
  assert.equal(r.error, null);
  assert.equal(r.dedupeOnly, true);
  assert.equal(calls.length, 1, '説明文の組だけを聞く');
  assert.equal(calls[0].opts.modelTier, 'default');
  assert.deepEqual(calls[0].images, []);
  assert.match(calls[0].p, /"prev":"2\. 手順2"/, '前後の手順も見せる');
  assert.doesNotMatch(calls[0].p, /# 手順書/, '手順書全体は送らない');
  const items = bridge.state().checklists[0].sections[0].items;
  assert.deepEqual(items.map((x) => x.id), ['st0', 'st1', 'st2'], '後ろの手順（st3）を前の手順（st2）へ統合');
  assert.deepEqual(items.map((x) => x.images.length), [1, 0, 1], 'クリックした位置だけが違う画像を削除し、値が変わった画像は残す');
  assert.equal(r.undoIds.length, 1, '［元に戻す］は 1 回');
  assert.match(r.summaries[0], /画像を 2 枚削除し、手順を 1 件統合しました/);
  assert.ok(progress.some((x) => /画像の重複を比べています/.test(x.label)));
});

test('run: 重複の整理だけで説明文の組がない時は、Claude に送らない。候補がない時は noDuplicates', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0'], stepIds: ['st0', 'st1'] }], texts: [] };
  const bridge = fakeBridge(dedupeState(), dups);
  const r = await J.run(jobOptions(bridge, async () => { throw new Error('送らない'); },
    { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id] }));
  assert.equal(r.error, null);
  assert.equal(bridge.state().checklists[0].sections[0].items[1].images.length, 0);
  const none = await J.run(jobOptions(fakeBridge(dedupeState()), async () => { throw new Error('送らない'); },
    { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id] }));
  assert.equal(none.noDuplicates, true);
  // 読めない画像は残す
  const keep = fakeBridge(dedupeState(), dups);
  await J.run(jobOptions(keep, async () => { throw new Error('送らない'); }, { dedupe: true, dedupeOnly: true, loadPixels: async () => null }));
  assert.equal(keep.state().checklists[0].sections[0].items[1].images.length, 1);
});

test('run: 指示内容がある時は、重複の整理を先に行い、指示の依頼文には重複の候補を入れない', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0'], stepIds: ['st0', 'st1'] }], texts: [] };
  const bridge = fakeBridge(dedupeState(), dups);
  const calls = [];
  const r = await J.run(jobOptions(bridge, async (p, images, opts) => { calls.push({ p, opts }); return { text: '{"done":true,"summary":"直しました。"}' }; },
    { dedupe: true, loadPixels: async (id) => px[id] }));
  assert.equal(r.error, null);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].p, /# 重複の候補/);
  assert.equal(bridge.state().checklists[0].sections[0].items[1].images.length, 0);
  assert.equal(r.summaries.length, 2);
});

test('run: 画像を比べている途中で［止める］を押すと、比べるのをやめ、Claude に聞かず、指示も送らない（12.7.4）', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0'], stepIds: ['st0', 'st1'] }, { imageIds: ['st2#0', 'st3#0'], stepIds: ['st2', 'st3'] }], texts: [{ stepIds: ['st3', 'st2'], similarity: 0.9 }] };
  const bridge = fakeBridge(dedupeState(), dups);
  const ctrl = new AbortController();
  const loaded = [];
  const r = await J.run(jobOptions(bridge, async () => { throw new Error('送らない'); }, {
    dedupe: true, signal: ctrl.signal,
    // 1 組目の 2 枚を読んだ所で［止める］を押す
    loadPixels: async (id) => { loaded.push(id); if (loaded.length === 2) ctrl.abort(); return px[id]; },
  }));
  assert.ok(r.error && r.error.code === 'cancelled' && r.error.name === 'AbortError', '画面が「止めました」と見分けられるエラー');
  assert.deepEqual(loaded, ['st0#0', 'st1#0'], '2 組目は比べない');
  const items = bridge.state().checklists[0].sections[0].items;
  assert.deepEqual(items.map((x) => x.images.length), [1, 0, 1, 1], '止めるまでに決めた削除だけを適用する');
  assert.equal(items.length, 4, '説明文の組は Claude に聞かず、統合しない');
  assert.equal(r.undoIds.length, 1, '適用した分は［元に戻す］で戻せる');
  assert.match(r.summaries[0], /途中で止めたため、止めるまでに決めた分だけ、画像を 1 枚削除し、手順を 0 件統合しました/);
  // 1 枚目を読む前に止めた時は、何も変えない
  const ctrl2 = new AbortController();
  ctrl2.abort();
  const b2 = fakeBridge(dedupeState(), dups);
  const r2 = await J.run(jobOptions(b2, async () => { throw new Error('送らない'); }, { dedupe: true, dedupeOnly: true, signal: ctrl2.signal, loadPixels: async (id) => px[id] }));
  assert.equal(r2.error.code, 'cancelled');
  assert.equal(r2.undoIds.length, 0);
  assert.equal(r2.changes.length, 0);
});

test('run: 説明文を聞いている途中で［止める］を押すと、画像の削除を適用し、指示は送らない（12.7.4）', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0'], stepIds: ['st0', 'st1'] }], texts: [{ stepIds: ['st3', 'st2'], similarity: 0.9 }] };
  const bridge = fakeBridge(dedupeState(), dups);
  const ctrl = new AbortController();
  let asks = 0;
  const r = await J.run(jobOptions(bridge, async () => {
    asks += 1;
    ctrl.abort();
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  }, { dedupe: true, signal: ctrl.signal, loadPixels: async (id) => px[id] }));
  assert.equal(asks, 1, '指示は送らない');
  assert.equal(r.error.name, 'AbortError');
  const items = bridge.state().checklists[0].sections[0].items;
  assert.deepEqual(items.map((x) => x.images.length), [1, 0, 1, 1]);
  assert.equal(items.length, 4);
  assert.match(r.summaries[0], /途中で止めたため/);
});

test('run: 指示の処理で［止める］が押されていたら、次の回を送らない', async () => {
  const bridge = fakeBridge(makeState(3, 10));
  const ctrl = new AbortController();
  ctrl.abort();
  let asks = 0;
  const r = await J.run(jobOptions(bridge, async () => { asks += 1; return { text: '{"done":true}' }; }, { signal: ctrl.signal }));
  assert.equal(asks, 0);
  assert.equal(r.error.code, 'cancelled');
});
