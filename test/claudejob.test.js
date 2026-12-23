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

// 縁をぼかした赤い枠（線の両側の 1px を、背景と混ぜた色にする。録画の印は、線の縁がぼける）
function softFrame(img, x, y, w, h, lw = 3) {
  const SOFT = [240, 150, 150];
  fill(img, x - 1, y - 1, w + 2, 1, SOFT); fill(img, x - 1, y + h, w + 2, 1, SOFT);
  fill(img, x - 1, y - 1, 1, h + 2, SOFT); fill(img, x + w, y - 1, 1, h + 2, SOFT);
  fill(img, x + lw, y + lw, w - lw * 2, 1, SOFT); fill(img, x + lw, y + h - lw - 1, w - lw * 2, 1, SOFT);
  fill(img, x + lw, y + lw, 1, h - lw * 2, SOFT); fill(img, x + w - lw - 1, y + lw, 1, h - lw * 2, SOFT);
  return frame(img, x, y, w, h, lw);
}
const sameOf = (a, b) => { const r = J.compareImages(a, b); return [r.same, r.reason]; };

test('compareImages: 違う所がない時と、クリックした位置の印だけが違う時は重複（12.7.2）', () => {
  const base = screen();
  assert.deepEqual(sameOf(base, copyImg(base)), [true, 'same']);
  // クリックした位置（赤い枠）だけが違う
  assert.deepEqual(sameOf(frame(copyImg(base), 95, 95, 210, 40), frame(copyImg(base), 395, 245, 130, 46)), [true, 'marker']);
  // 線の縁がぼけた枠
  assert.deepEqual(sameOf(softFrame(copyImg(base), 95, 95, 210, 40), softFrame(copyImg(base), 395, 245, 130, 46)), [true, 'marker']);
  // 太い枠（画面の拡大率が大きい時）
  assert.deepEqual(sameOf(frame(copyImg(base), 95, 95, 210, 40, 8), frame(copyImg(base), 395, 245, 130, 46, 8)), [true, 'marker']);
  // 印がない画像と、丸い印の画像
  assert.deepEqual(sameOf(base, ring(copyImg(base), 460, 268, 16)), [true, 'marker']);
  // 同じ所をクリックした（両方に同じ印がある）
  assert.deepEqual(sameOf(frame(copyImg(base), 95, 95, 210, 40), frame(copyImg(base), 95, 95, 210, 40)), [true, 'same']);
});

test('compareImages: 1 画素でも印のほかに違いがあれば残す（値の 1 字・印の近くの値・縦棒・時計）（12.7.2）', () => {
  const base = screen();
  const a = frame(copyImg(base), 95, 95, 210, 40);
  const moved = () => frame(copyImg(base), 395, 245, 130, 46);
  // 印の位置が違い、入力欄の値も違う
  assert.deepEqual(sameOf(a, fill(moved(), 108, 108, 40, 14, [30, 30, 30])), [false, 'changed']);
  // 値が 1 字だけ違う（幅 1px・高さ 7px の「1」や「l」）
  assert.deepEqual(sameOf(a, fill(moved(), 250, 112, 1, 7, [30, 30, 30])), [false, 'changed']);
  // 濁点だけの違い（2 画素）
  assert.deepEqual(sameOf(a, fill(moved(), 250, 110, 2, 1, [30, 30, 30])), [false, 'changed']);
  // 前の画像の印の線から 3px 下の値（隣のセルの値）
  assert.deepEqual(sameOf(a, fill(moved(), 140, 138, 6, 7, [30, 30, 30])), [false, 'changed']);
  // 後ろの画像の印の線から 3px 内側の値（同じ欄を 2 回クリックした時の 2 回目の値）
  const twice = frame(copyImg(base), 95, 95, 210, 40);
  assert.deepEqual(sameOf(a, fill(twice, 101, 108, 6, 7, [30, 30, 30])), [false, 'changed']);
  // 入力中に点滅する縦棒も、残す
  assert.deepEqual(sameOf(base, fill(copyImg(base), 110, 107, 1, 16, [0, 0, 0])), [false, 'changed']);
  // 画面の右下の時計も、残す
  assert.deepEqual(sameOf(base, fill(copyImg(base), 590, 342, 30, 10, [0, 0, 0])), [false, 'changed']);
  // 色が少しだけ違う（マウスを重ねた所の色など）
  assert.deepEqual(sameOf(base, fill(copyImg(base), 60, 200, 200, 20, [228, 236, 246])), [false, 'changed']);
});

test('compareImages: 録画の印でない赤は、印とみなさずに残す（12.7.2）', () => {
  const base = screen();
  const a = frame(copyImg(base), 95, 95, 210, 40);
  const moved = () => frame(copyImg(base), 395, 245, 130, 46);
  // 画像の編集で描いた赤い四角（#ff3b30）
  const annot = (img) => { const R2 = [255, 59, 48]; fill(img, 40, 160, 200, 4, R2); fill(img, 40, 196, 200, 4, R2); fill(img, 40, 160, 4, 40, R2); fill(img, 236, 160, 4, 40, R2); return img; };
  assert.deepEqual(sameOf(base, annot(copyImg(base))), [false, 'changed']);
  // 画像の編集をした画像は、印の色でも、印とみなさない
  const edited = Object.assign(moved(), { edited: true });
  assert.deepEqual(sameOf(a, edited), [false, 'changed']);
  // アプリのエラーの細い赤い枠（1px・2px）
  assert.deepEqual(sameOf(base, frame(copyImg(base), 99, 99, 202, 32, 1)), [false, 'changed']);
  assert.deepEqual(sameOf(base, frame(copyImg(base), 99, 99, 202, 32, 2)), [false, 'changed']);
  // 1 枚に印の形が 2 つある（どちらかは録画の印でない）
  assert.deepEqual(sameOf(a, frame(moved(), 60, 160, 160, 40)), [false, 'changed']);
  // 赤い文字・赤で塗りつぶした範囲
  assert.deepEqual(sameOf(base, fill(copyImg(base), 100, 150, 8, 12, RED)), [false, 'changed']);
  assert.deepEqual(sameOf(base, fill(copyImg(base), 100, 150, 60, 30, RED)), [false, 'changed']);
  // チェック・開いた項目（メニュー）
  assert.deepEqual(sameOf(base, fill(copyImg(base), 300, 200, 10, 10, [20, 20, 20])), [false, 'changed']);
  const menu = fill(copyImg(base), 300, 40, 120, 90, [252, 252, 252]);
  for (let i = 0; i < 4; i++) fill(menu, 310, 50 + i * 20, 60, 8, [60, 60, 60]);
  assert.deepEqual(sameOf(base, menu), [false, 'changed']);
  // 大きさが違う
  assert.deepEqual(sameOf(base, screen(320, 180)), [false, 'size']);
});

function dedupeState(names = ['手順1', '手順2', '手順3', '手順4']) {
  const items = ['st0', 'st1', 'st2', 'st3'].map((id, i) => ({ id, text: names[i], note: '', time: '', body: '', images: [`img-${id}`] }));
  return { checklists: [{ id: 'c1', title: '手順書', type: 'template', sections: [{ id: 'sec1', title: '準備', items }] }] };
}
function dedupePixels() {
  const base = screen();
  const typed = fill(copyImg(base), 108, 108, 40, 14, [30, 30, 30]); // 値を入力した後の画面
  return {
    'st0#0': frame(copyImg(base), 95, 95, 210, 40), // 入力欄をクリック
    'st1#0': frame(copyImg(base), 395, 245, 130, 46), // 同じ画面でボタンをクリック（値は同じ）→ 同じ
    'st2#0': frame(copyImg(typed), 95, 95, 210, 40), // 値を入力した → 違う所が小さい → Claude に聞く
    'st3#0': frame(copyImg(typed), 395, 245, 130, 46), // 入力した後に、ボタンをクリック（値は同じ）→ 同じ
  };
}
// 違う所を切り出した画像を、ファイルの代わりの値にする（画素も持たせ、試験で中を見る）
const encodeSheet = async (img) => ({ type: 'image/png', size: img.data.length, img });
// 依頼文の「# 画像と組」から、画像ごとの組の番号を読む
const pairsInPrompt = (p) => [...p.matchAll(/^画像 \d+: (.+)$/gm)].map((m) => m[1].split('・').map((x) => Number(x.slice(1))));
// 画像の組には kindOf(組の番号) の種類で答え、説明文の組には textAnswer で答える偽の Claude
function dedupeAsk(kindOf, calls, textAnswer = '{"done":true}') {
  return async (p, images, opts) => {
    calls.push({ p, images, opts });
    if (!images.length) return { text: textAnswer };
    const lines = pairsInPrompt(p).flat().map((n) => kindOf(n)).map((k, i, all) => k && JSON.stringify({ p: pairsInPrompt(p).flat()[i], kind: k })).filter(Boolean);
    return { text: lines.concat(['{"done":true}']).join('\n') };
  };
}
const imagesOf = (bridge) => bridge.state().checklists[0].sections[0].items.map((x) => x.images.length);
// 手順の ID と画像の枚数（「st1:1」の形）
const stepsOf = (bridge) => bridge.state().checklists.flatMap((c) => c.sections.flatMap((s) => s.items.map((x) => `${x.id}:${x.images.length}`)));
// 手順にメモを書く（画像の決まりで統合しない手順にする）
const withNote = (state, ids) => { for (const it of state.checklists[0].sections[0].items) if (ids.includes(it.id)) it.note = 'メモ'; return state; };

test('diffRegions: 違う所が小さい時だけ、まわりを広げた範囲を返す（12.7.2）', () => {
  const base = makeImg(1366, 768, 0);
  assert.deepEqual(J.diffRegions(base, copyImg(base)), []);
  // 1 か所の値（40×14）: 違う画素がある 8px の升（x 104〜151・y 104〜127）を、上下左右に 24px 広げた範囲
  const one = J.diffRegions(base, fill(copyImg(base), 108, 108, 40, 14, [30, 30, 30]));
  assert.deepEqual(one, [{ x: 80, y: 80, w: 96, h: 72 }]);
  // 16px 以内に近い違う所は 1 か所にまとめ、離れた違う所は別にする
  const near = J.diffRegions(base, fill(fill(copyImg(base), 100, 100, 8, 8, [0, 0, 0]), 120, 100, 8, 8, [0, 0, 0]));
  assert.equal(near.length, 1);
  const far = J.diffRegions(base, fill(fill(copyImg(base), 100, 100, 8, 8, [0, 0, 0]), 600, 400, 8, 8, [0, 0, 0]));
  assert.equal(far.length, 2);
  // 重なる範囲は 1 つにまとめる（升は 16px より離れているが、広げた範囲が重なる）
  const overlap = J.diffRegions(base, fill(fill(copyImg(base), 100, 100, 8, 8, [0, 0, 0]), 140, 100, 8, 8, [0, 0, 0]));
  assert.equal(overlap.length, 1);
  // 違う画素が 1% を超える
  assert.equal(J.diffRegions(base, fill(copyImg(base), 0, 0, 200, 60, [0, 0, 0])), null);
  // 11 か所
  const many = copyImg(base);
  for (let i = 0; i < 11; i++) fill(many, 20 + i * 120, 300, 4, 4, [0, 0, 0]);
  assert.equal(J.diffRegions(base, many), null);
  const ten = copyImg(base);
  for (let i = 0; i < 10; i++) fill(ten, 20 + i * 120, 300, 4, 4, [0, 0, 0]);
  assert.equal(J.diffRegions(base, ten).length, 10);
  // 1 か所の幅が 680px を超える（細い線でも）・高さが 300px を超える
  assert.equal(J.diffRegions(base, fill(copyImg(base), 10, 300, 660, 1, [0, 0, 0])), null);
  assert.equal(J.diffRegions(base, fill(copyImg(base), 10, 100, 1, 260, [0, 0, 0])), null);
  assert.equal(J.diffRegions(base, fill(copyImg(base), 10, 300, 600, 1, [0, 0, 0])).length, 1);
});

test('pairDiff: 同じ・印だけは same、小さい違いは ask、大きい違い・大きさ・編集した画像は change（12.7.2）', () => {
  const base = screen();
  const kind = (a, b) => J.pairDiff(a, b).kind;
  assert.equal(kind(base, copyImg(base)), 'same');
  assert.equal(kind(frame(copyImg(base), 95, 95, 210, 40), frame(copyImg(base), 395, 245, 130, 46)), 'same');
  // 値の違い（印も動いた）: 印の違いは数えず、値の所だけを切り出す
  const d = J.pairDiff(frame(copyImg(base), 95, 95, 210, 40), fill(frame(copyImg(base), 395, 245, 130, 46), 108, 108, 40, 14, [30, 30, 30]));
  assert.equal(d.kind, 'ask');
  assert.deepEqual(d.regions, [{ x: 80, y: 80, w: 96, h: 72 }]);
  // 入力中の縦棒・時計（アプリだけでは見分けない）
  assert.equal(kind(base, fill(copyImg(base), 110, 107, 1, 16, [0, 0, 0])), 'ask');
  // メニューを開いた（違う所が大きい）
  assert.equal(kind(base, fill(copyImg(base), 300, 40, 120, 90, [252, 252, 252])), 'change');
  assert.equal(kind(base, screen(320, 180)), 'change');
  // 画像の編集をした画像は、違う所が小さくても聞かない
  assert.equal(kind(base, Object.assign(fill(copyImg(base), 110, 107, 1, 16, [0, 0, 0]), { edited: true })), 'change');
});

test('makePanel・stackPanels: 組の番号の下に、前と後ろの同じ範囲を左右に並べる。小さい範囲は 2 倍にする（12.7.2）', () => {
  const a = makeImg(1366, 768, 0);
  const b = fill(copyImg(a), 108, 108, 40, 14, [30, 30, 30]);
  const small = J.makePanel(3, a, b, [{ x: 80, y: 80, w: 96, h: 64 }]);
  assert.equal(small.width, 96 * 2 * 2 + 24, '2 倍の前・間・2 倍の後ろ');
  assert.equal(small.height, 30 + 6 + 64 * 2);
  const at = (img, x, y) => Array.from(img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 3));
  assert.deepEqual(at(small, 2, 2), [255, 215, 0], '左上に組の番号の帯');
  assert.deepEqual(at(small, (108 - 80) * 2 + 5, 36 + (108 - 80) * 2 + 5), [240, 240, 240], '左は前の画像（値がない）');
  assert.deepEqual(at(small, 192 + 24 + (108 - 80) * 2 + 5, 36 + (108 - 80) * 2 + 5), [30, 30, 30], '右は後ろの画像（値がある）');
  // 大きい範囲は拡大しない。行ごとに、後ろの画像は同じ位置から並べる
  const two = J.makePanel(1, a, b, [{ x: 0, y: 0, w: 400, h: 100 }, { x: 80, y: 80, w: 96, h: 64 }]);
  assert.equal(two.width, 400 * 2 + 24);
  assert.equal(two.height, 30 + 6 + 100 + 6 + 128);
  // 拡大すると大きすぎる時は拡大せず、それでも大きすぎる時は作らない
  const tall = Array.from({ length: 10 }, (_, i) => ({ x: 0, y: i * 70, w: 300, h: 70 }));
  const noZoom = J.makePanel(1, a, b, tall);
  assert.equal(noZoom.width, 300 * 2 + 24, '2 倍にせずに作る');
  const huge = Array.from({ length: 10 }, (_, i) => ({ x: 0, y: 0, w: 680, h: 300 }));
  assert.equal(J.makePanel(1, a, b, huge), null);
  const sheet = J.stackPanels([small, two]);
  assert.equal(sheet.width, two.width);
  assert.equal(sheet.height, small.height + 16 + two.height);
});

test('parseKinds: 組の番号と種類を読み、知らない種類と壊れた行は読まない', () => {
  const r = J.parseKinds('{"p":1,"kind":"state"}\n{"p":2,"kind":"input"}\n{"p":3,"kind":"same"}\n{"p":4,"kind":"chan\n{"p":5,"kind":"change"}\n{"done":true}');
  assert.deepEqual([...r.kinds], [[1, 'state'], [2, 'input'], [5, 'change']]);
  assert.equal(r.done, true);
  assert.equal(J.parseKinds('{"p":1,"kind":"state"}').done, false);
});

test('run: 重複の整理だけの時、違う所が小さい組だけを切り出して標準のモデルに見せ、つながった画像は最後の 1 枚を残し、画像がなくなった手順は統合する', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0', 'st2#0', 'st3#0'], stepIds: ['st0', 'st1', 'st2', 'st3'] }], texts: [] };
  const bridge = fakeBridge(dedupeState(['手順1', '手順2', '手順3', '手順3']), dups);
  const calls = [];
  const progress = [];
  const sent = [];
  const applyOps = bridge.apply;
  bridge.apply = (operations, opts) => { sent.push(...operations); return applyOps(operations, opts); };
  const r = await J.run(jobOptions(bridge, dedupeAsk(() => 'input', calls, '{"g":1,"same":true}\n{"done":true}'), {
    dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id], encodeSheet, sheetMax: 20, onProgress: (x) => progress.push(x),
  }));
  assert.equal(r.error, null);
  assert.equal(r.dedupeOnly, true);
  assert.deepEqual(sent.filter((x) => x.op === 'removeImage').map((x) => x.keepStepId), ['st3', 'st3', 'st3'], '残す画像の手順を付ける');
  // 画像: st1 → st2 の 1 組だけを聞く（st0 → st1 と st2 → st3 は、クリックした位置の印だけが違う）
  assert.equal(calls.length, 1, '画像の組を 1 回聞く。説明文の組（st2 と st3）は、st2 を画像の決まりで統合するため聞かない');
  assert.equal(calls[0].opts.modelTier, 'default');
  assert.equal(calls[0].images.length, 1);
  assert.deepEqual(pairsInPrompt(calls[0].p), [[1]]);
  assert.match(calls[0].p, /"state"[\s\S]*"input"[\s\S]*"change"/);
  const sheet = calls[0].images[0].img;
  assert.ok(sheet.width < 640 && sheet.height < 360, '画像の全体は送らず、違う所だけを切り出す');
  assert.deepEqual(stepsOf(bridge), ['st3:1'], '同じ・input でつながった 4 枚は最後の 1 枚だけを残し、画像がなくなった手順は、最後の画像の手順へ統合する');
  assert.deepEqual(r.changes.filter((c) => c.kind === 'mergeSteps').map((c) => c.stepId), ['st3', 'st3', 'st3']);
  assert.equal(r.undoIds.length, 1, '［元に戻す］は 1 回');
  assert.match(r.summaries[0], /画像を 3 枚削除し、手順を 3 件統合しました。$/);
  assert.ok(progress.some((x) => /画像の重複を比べています/.test(x.label)));
  assert.ok(progress.some((x) => /画像の違う所 1 組を Claude が確認しています/.test(x.label)));
});

test('run: 画像がなくなった手順でも、メモ・説明文・標準時間がある手順は、文章が消えないよう統合せずに残す（12.7.2）', async () => {
  const base = screen();
  const v = (x) => fill(copyImg(base), 108 + x * 10, 108, 6, 14, [30, 30, 30]);
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const px = Object.fromEntries(ids.map((id, i) => [`${id}#0`, v(i)]));
  const items = ids.map((id) => ({ id, text: `手順${id}`, note: '', time: '', body: '', images: [`img-${id}`] }));
  items[1].note = '月末は締め日を確かめる';
  items[2].time = '1';
  items[3].body = '<p>確認画面が表示される。</p>';
  const state = { checklists: [{ id: 'c1', title: '手順書', type: 'template', sections: [{ id: 'sec1', title: '', items }] }] };
  const dups = { images: [{ imageIds: Object.keys(px), stepIds: ids }], texts: [] };
  const bridge = fakeBridge(state, dups);
  const r = await J.run(jobOptions(bridge, dedupeAsk(() => 'input', []), { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id], encodeSheet, sheetMax: 20 }));
  assert.equal(r.error, null);
  assert.deepEqual(stepsOf(bridge), ['b:0', 'c:0', 'd:0', 'f:1'], 'a と e を f へ統合し、メモの b・標準時間の c・説明文の d は残す');
  assert.match(r.summaries[0], /画像を 5 枚削除し、手順を 2 件統合しました。$/);
});

test('run: state・input は最後の 1 枚を残し、change と大きい違いは両方を残す。フェーズをまたいで比べない（12.7.2）', async () => {
  const base = screen();
  const v = (x) => fill(copyImg(base), 108 + x * 10, 108, 6, 14, [30, 30, 30]); // 値の 1 字ずつ違う画面
  const px = {
    'a#0': copyImg(base), 'b#0': v(0), 'c#0': v(1), 'd#0': v(2), 'e#0': copyImg(v(2)),
    'f#0': fill(copyImg(base), 300, 40, 120, 90, [252, 252, 252]), 'g#0': v(3), 'h#0': v(4),
  };
  const ids = Object.keys(px).map((x) => x[0]);
  const items = ids.map((id) => ({ id, text: `手順${id}`, note: '', time: '', body: '', images: [`img-${id}`] }));
  const state = { checklists: [{ id: 'c1', title: '手順書', type: 'template', sections: [
    { id: 'sec1', title: '1', items: items.slice(0, 7) }, { id: 'sec2', title: '2', items: items.slice(7) }] }] };
  const dups = { images: [{ imageIds: Object.keys(px), stepIds: ids }], texts: [] };
  // 組の番号: 1 a→b, 2 b→c, 3 c→d,（d→e は同じ）, （e→f は大きい違い）, 4 f→g は大きい違い…ではなく、下で確かめる
  const kinds = { 1: 'state', 2: 'input', 3: 'change' };
  const calls = [];
  const bridge = fakeBridge(state, dups);
  const r = await J.run(jobOptions(bridge, dedupeAsk((p) => kinds[p], calls), { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id], encodeSheet, sheetMax: 20 }));
  assert.equal(r.error, null);
  assert.deepEqual(pairsInPrompt(calls[0].p).flat(), [1, 2, 3], 'e → f（メニューを開いた）・f → g（大きい違い）は聞かない。別のフェーズの g → h は比べない');
  const all = bridge.state().checklists[0].sections.flatMap((s) => s.items.map((x) => `${x.id}:${x.images.length}`));
  assert.deepEqual(all, ['c:1', 'e:1', 'f:1', 'g:1', 'h:1'], 'a→b（state）・b→c（input）は c を、d→e（同じ）は e を残し、画像がなくなった a・b・d を統合する');
  assert.match(r.summaries[0], /画像を 3 枚削除し、手順を 3 件統合しました。$/);
});

test('run: Claude の判断を受け取れない組は 1 回だけ送り直し、それでも受け取れない組と画像を作れない組は残す（12.7.2）', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st1#0', 'st2#0'], stepIds: ['st1', 'st2'] }], texts: [] };
  // 返事が途中で切れる（組の行がない）
  const calls = [];
  const b1 = fakeBridge(dedupeState(), dups);
  const r1 = await J.run(jobOptions(b1, dedupeAsk(() => null, calls), { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id], encodeSheet, sheetMax: 20 }));
  assert.equal(r1.error, null);
  assert.equal(calls.length, 2, 'もう 1 回だけ送り直す');
  assert.deepEqual(imagesOf(b1), [1, 1, 1, 1]);
  assert.match(r1.summaries[0], /画像の 1 組は、Claude の判断を受け取れなかったため、残しています。/);
  // 送り直しで受け取れた時は、その判断で削除する
  let n = 0;
  const b2 = fakeBridge(dedupeState(), dups);
  await J.run(jobOptions(b2, dedupeAsk(() => (++n > 1 ? 'input' : null), []), { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id], encodeSheet, sheetMax: 20 }));
  assert.deepEqual(stepsOf(b2), ['st0:1', 'st2:1', 'st3:1']);
  // 画像を送れない画面（encodeSheet がない・sheetMax が 0）と、画像を作れない時は、Claude に聞かずに残す
  for (const extra of [{}, { encodeSheet, sheetMax: 0 }, { encodeSheet: async () => null, sheetMax: 20 }]) {
    const b = fakeBridge(dedupeState(), dups);
    const r = await J.run(jobOptions(b, async () => { throw new Error('送らない'); }, Object.assign({ dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id] }, extra)));
    assert.equal(r.error, null);
    assert.deepEqual(imagesOf(b), [1, 1, 1, 1]);
    assert.match(r.summaries[0], /画像の 1 組は、Claude の判断を受け取れなかったため/);
  }
});

test('run: 組が多い時は、1 枚に何組かをまとめ、1 回に 4 枚まで（images.maxCount 以下）を同時に 4 回まで送る（12.7.2）', async () => {
  const n = 120;
  const items = Array.from({ length: n }, (_, i) => ({ id: `s${i}`, text: `手順${i + 1}`, note: '', time: '', body: '', images: [`img-${i}`] }));
  const state = { checklists: [{ id: 'c1', title: '長い手順書', type: 'template', sections: [{ id: 'sec1', title: '', items }] }] };
  const ids = items.map((x) => `${x.id}#0`);
  const dups = { images: [{ imageIds: ids, stepIds: items.map((x) => x.id) }], texts: [] };
  const base = screen();
  const pics = new Map();
  const pic = (id) => { if (!pics.has(id)) { const i = Number(id.slice(1, -2)); pics.set(id, fill(copyImg(base), 100 + (i % 20) * 4, 108, 3, 14, [30, 30, 30])); } return pics.get(id); };
  let loads = 0;
  let running = 0;
  let most = 0;
  const calls = [];
  const ask = dedupeAsk(() => 'change', calls);
  const r = await J.run(jobOptions(fakeBridge(state, dups), async (p, images, opts) => {
    running += 1; most = Math.max(most, running);
    await new Promise((done) => setTimeout(done, 5));
    running -= 1;
    return ask(p, images, opts);
  }, { dedupe: true, dedupeOnly: true, loadPixels: async (id) => { loads += 1; return pic(id); }, encodeSheet, sheetMax: 20 }));
  assert.equal(r.error, null);
  assert.equal(loads, n, '1 枚は 1 回だけ読む');
  const asked = calls.flatMap((c) => pairsInPrompt(c.p).flat());
  assert.deepEqual(asked.sort((x, y) => x - y), Array.from({ length: n - 1 }, (_, i) => i + 1), 'どの組も 1 回だけ聞く');
  assert.ok(calls.every((c) => c.images.length <= 4), '1 回に 4 枚まで');
  assert.ok(calls.some((c) => pairsInPrompt(c.p)[0].length > 1), '1 枚に何組かをまとめる');
  for (const c of calls) for (const b of c.images) assert.ok(b.img.width <= 1400 && b.img.height <= 1400 && b.img.width * b.img.height <= 1150000);
  assert.ok(most > 1 && most <= 4, '同時に 4 回まで');
  assert.equal(r.changes.length, 0);
  // images.maxCount が 1 の時は、1 回に 1 枚
  const c1 = [];
  await J.run(jobOptions(fakeBridge(state, dups), dedupeAsk(() => 'change', c1), { dedupe: true, dedupeOnly: true, loadPixels: async (id) => pic(id), encodeSheet, sheetMax: 1 }));
  assert.ok(c1.every((c) => c.images.length === 1));
});

test('run: 重複の整理だけで聞く組がない時は、Claude に送らない。候補がない時は noDuplicates', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0'], stepIds: ['st0', 'st1'] }], texts: [] };
  const bridge = fakeBridge(dedupeState(), dups);
  const r = await J.run(jobOptions(bridge, async () => { throw new Error('送らない'); },
    { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id], encodeSheet, sheetMax: 20 }));
  assert.equal(r.error, null);
  assert.deepEqual(stepsOf(bridge), ['st1:1', 'st2:1', 'st3:1'], 'クリックした位置だけが違う 2 枚は、後ろを残し、画像がなくなった st0 を st1 へ統合する');
  const none = await J.run(jobOptions(fakeBridge(dedupeState()), async () => { throw new Error('送らない'); },
    { dedupe: true, dedupeOnly: true, loadPixels: async (id) => px[id] }));
  assert.equal(none.noDuplicates, true);
  // 読めない画像は残す
  const keep = fakeBridge(dedupeState(), dups);
  const k = await J.run(jobOptions(keep, async () => { throw new Error('送らない'); }, { dedupe: true, dedupeOnly: true, loadPixels: async () => null }));
  assert.deepEqual(imagesOf(keep), [1, 1, 1, 1]);
  assert.match(k.summaries[0], /画像 2 枚は読み込めなかったため、残しています。/);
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
  assert.deepEqual(stepsOf(bridge), ['st1:1', 'st2:1', 'st3:1']);
  assert.equal(r.summaries.length, 2);
});

test('run: 画像を比べている途中で［止める］を押すと、比べるのをやめ、Claude に聞かず、指示も送らない（12.7.4）', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0'], stepIds: ['st0', 'st1'] }, { imageIds: ['st2#0', 'st3#0'], stepIds: ['st2', 'st3'] }], texts: [{ stepIds: ['st3', 'st2'], similarity: 0.9 }] };
  const bridge = fakeBridge(dedupeState(), dups);
  const ctrl = new AbortController();
  const loaded = [];
  const r = await J.run(jobOptions(bridge, async () => { throw new Error('送らない'); }, {
    dedupe: true, signal: ctrl.signal, encodeSheet, sheetMax: 20,
    // 1 組目の 2 枚を読んだ所で［止める］を押す
    loadPixels: async (id) => { loaded.push(id); if (loaded.length === 2) ctrl.abort(); return px[id]; },
  }));
  assert.ok(r.error && r.error.code === 'cancelled' && r.error.name === 'AbortError', '画面が「止めました」と見分けられるエラー');
  assert.deepEqual(loaded, ['st0#0', 'st1#0'], '2 組目は比べない');
  assert.deepEqual(stepsOf(bridge), ['st1:1', 'st2:1', 'st3:1'], '止めるまでに決めた削除と、画像がなくなった手順の統合だけを適用する');
  assert.equal(r.undoIds.length, 1, '適用した分は［元に戻す］で戻せる');
  assert.match(r.summaries[0], /途中で止めたため、止めるまでに決めた分だけ、画像を 1 枚削除し、手順を 1 件統合しました。$/);
  // 1 枚目を読む前に止めた時は、何も変えない
  const ctrl2 = new AbortController();
  ctrl2.abort();
  const b2 = fakeBridge(dedupeState(), dups);
  const r2 = await J.run(jobOptions(b2, async () => { throw new Error('送らない'); }, { dedupe: true, dedupeOnly: true, signal: ctrl2.signal, loadPixels: async (id) => px[id] }));
  assert.equal(r2.error.code, 'cancelled');
  assert.equal(r2.undoIds.length, 0);
  assert.equal(r2.changes.length, 0);
});

test('run: 画像の違う所を聞いている途中で［止める］を押した時と失敗した時は、決まった削除だけを適用し、説明文は聞かない（12.7.4）', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0', 'st2#0'], stepIds: ['st0', 'st1', 'st2'] }], texts: [] };
  for (const fail of [Object.assign(new Error('aborted'), { name: 'AbortError' }), Object.assign(new Error('upstream'), { code: 'upstream_error' })]) {
    // st0 と st1 は同じ手順名・同じメモ（説明文の候補の組。メモがあるため、画像の決まりでは統合しない）
    const bridge = fakeBridge(withNote(dedupeState(['手順1', '手順1', '手順3', '手順4']), ['st0', 'st1']), dups);
    const ctrl = new AbortController();
    let asks = 0;
    const r = await J.run(jobOptions(bridge, async () => {
      asks += 1;
      if (fail.name === 'AbortError') ctrl.abort();
      throw fail;
    }, { dedupe: true, signal: ctrl.signal, loadPixels: async (id) => px[id], encodeSheet, sheetMax: 20 }));
    assert.equal(asks, 1, '説明文の組（st0 と st1）と指示は送らない');
    assert.equal(r.error, fail);
    const items = bridge.state().checklists[0].sections[0].items;
    assert.deepEqual(items.map((x) => x.images.length), [0, 1, 1, 1], 'st0 → st1（同じ）の削除だけを適用する');
    assert.equal(items.length, 4);
  }
});

test('run: 説明文を聞いている途中で［止める］を押すと、画像の削除を適用し、指示は送らない（12.7.4）', async () => {
  const px = dedupePixels();
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0'], stepIds: ['st0', 'st1'] }], texts: [{ stepIds: ['st3', 'st2'], similarity: 0.9 }] };
  const bridge = fakeBridge(withNote(dedupeState(['手順1', '手順1', '手順3', '手順4']), ['st0', 'st1']), dups);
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
  assert.deepEqual(items.map((x) => x.images.length), [0, 1, 1, 1]);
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

test('run: 画像は続いて並ぶ 2 枚だけを比べ、離れた位置の同じ画面は残す。1 枚は 1 回だけ読む（12.7.2）', async () => {
  const base = screen();
  const other = fill(copyImg(base), 300, 40, 120, 90, [252, 252, 252]); // メニューを開いた画面
  const px = {
    'st0#0': frame(copyImg(base), 95, 95, 210, 40),
    'st1#0': frame(copyImg(other), 395, 245, 130, 46),
    'st2#0': frame(copyImg(base), 395, 245, 130, 46), // st0 とはクリックした位置だけが違うが、続いて並んでいない → 残す
    'st3#0': frame(copyImg(base), 95, 95, 210, 40), // st2 とはクリックした位置だけが違う → st2 を削除し、st3 を残す
  };
  const dups = { images: [{ imageIds: ['st0#0', 'st1#0', 'st2#0', 'st3#0'], stepIds: ['st0', 'st1', 'st2', 'st3'] }], texts: [] };
  const bridge = fakeBridge(dedupeState(), dups);
  const loaded = [];
  const r = await J.run(jobOptions(bridge, async () => { throw new Error('送らない'); },
    { dedupe: true, dedupeOnly: true, encodeSheet, sheetMax: 20, loadPixels: async (id) => { loaded.push(id); return px[id]; } }));
  assert.equal(r.error, null);
  assert.deepEqual(stepsOf(bridge), ['st0:1', 'st1:1', 'st3:1'], 'st2 の画像を削除し、st2 を st3 へ統合する');
  assert.deepEqual(loaded, ['st0#0', 'st1#0', 'st2#0', 'st3#0'], '1 枚は 1 回だけ読む');
});

test('run: 同じ組に画像が 300 枚あっても、1 枚は 1 回だけ読み、手元に持つ画素は直前の 1 枚だけ（12.7.2）', async () => {
  const n = 300;
  const items = Array.from({ length: n }, (_, i) => ({ id: `s${i}`, text: `手順${i + 1}`, note: '', time: '', body: '', images: [`img-${i}`] }));
  const state = { checklists: [{ id: 'c1', title: '長い手順書', type: 'template', sections: [{ id: 'sec1', title: '', items }] }] };
  const ids = items.map((x) => `${x.id}#0`);
  const dups = { images: [{ imageIds: ids, stepIds: items.map((x) => x.id) }], texts: [] };
  const big = makeImg(320, 180, 0);
  let loads = 0;
  const r = await J.run(jobOptions(fakeBridge(state, dups), async () => { throw new Error('送らない'); }, {
    dedupe: true, dedupeOnly: true,
    // 毎回、違う所が大きい画面（すべて残す）
    loadPixels: async (id) => { loads += 1; const i = Number(id.slice(1, -2)); return fill(copyImg(big), 0, 0, 320, 60, [(i % 2) * 200, 0, 0]); },
  }));
  assert.equal(r.error, null);
  assert.equal(loads, n, '1 枚は 1 回だけ読む（比べる回数は n − 1）');
  assert.equal(r.changes.length, 0, '違う所が大きい画面は、すべて残す');
});

// 説明文の候補の組（12.7.3）を、手順の並びから作る
function textInfo(steps) {
  const sections = [];
  let no = 0;
  for (const st of steps) {
    const sec = st.sec || 'sec1';
    let s = sections.find((x) => x.id === sec);
    if (!s) { s = { id: sec, title: '', steps: [] }; sections.push(s); }
    no += 1;
    s.steps.push(Object.assign({ no, note: '', time: '', body: '', images: [] }, st));
  }
  return J.stepInfo({ checklists: [{ id: 'c1', sections }] });
}
const pairsOf = (steps) => J.textGroups(textInfo(steps)).map((g) => g.stepIds.join('+'));

test('textGroups: 同じフェーズで続いて並び、後ろの文章の行がすべて前の手順にもある組だけを候補にする（12.7.3）', () => {
  // 続いて並ぶ同じ手順名
  assert.deepEqual(pairsOf([{ id: 'a', text: '「登録」をクリック' }, { id: 'b', text: '「登録」をクリック' }]), ['a+b']);
  // 離れた位置の同じ手順名は、候補にしない
  assert.deepEqual(pairsOf([{ id: 'a', text: '「登録」をクリック' }, { id: 'x', text: '金額を入力' }, { id: 'b', text: '「登録」をクリック' }]), []);
  // 別のフェーズは、続いて並んでいても候補にしない
  assert.deepEqual(pairsOf([{ id: 'a', text: '保存する' }, { id: 'b', text: '保存する', sec: 'sec2' }]), []);
  // 後ろの説明文の行が、すべて前の説明文にある
  assert.deepEqual(pairsOf([{ id: 'a', text: '保存する', body: '<p>確認画面が表示される。</p><p>注意: 金額を確かめる</p>' }, { id: 'b', text: '保存する', body: '<p>確認画面が表示される。</p>' }]), ['a+b']);
  // 文字の一部だけが同じ行は、同じとみなさない（消すと、意味の違う文章が消える）
  for (const k of ['text', 'caution', 'note', 'body']) {
    const [x, y] = [{ id: 'a', text: '保存する' }, { id: 'b', text: '保存する' }];
    x[k] = '管理者の承認なしに削除しない'; y[k] = '削除しない';
    assert.deepEqual(pairsOf([x, y]), [], k);
    x[k] = k === 'body' ? '<ul><li>管理者の承認なしに削除しない</li><li>削除しない</li></ul>' : '管理者の承認なしに削除しない\n削除しない';
    assert.deepEqual(pairsOf([x, y]), ['a+b'], k);
  }
  // 後ろにだけある注意書き（統合すると消える文章）がある時は、候補にしない
  assert.deepEqual(pairsOf([{ id: 'a', text: '保存する', body: '確認画面が表示される。' }, { id: 'b', text: '保存する', body: '確認画面が表示される。注意: 金額を確かめる' }]), []);
  assert.deepEqual(pairsOf([{ id: 'a', text: '保存する' }, { id: 'b', text: '保存する', note: '月末は締め日を確かめる' }]), []);
  // 標準時間が違う時は、候補にしない（後ろが空なら候補）
  assert.deepEqual(pairsOf([{ id: 'a', text: '保存する', time: '1' }, { id: 'b', text: '保存する', time: '2' }]), []);
  assert.deepEqual(pairsOf([{ id: 'a', text: '保存する', time: '1' }, { id: 'b', text: '保存する' }]), ['a+b']);
  // 全角と半角・続く空白はそろえる。記号は除かない
  assert.deepEqual(pairsOf([{ id: 'a', text: '数量に １．５ を入力' }, { id: 'b', text: '数量に 1.5  を入力' }]), ['a+b']);
  assert.deepEqual(pairsOf([{ id: 'a', text: '数量に 1.5 を入力' }, { id: 'b', text: '数量に 15 を入力' }]), []);
  // 後ろの手順名が空の時は、候補にしない
  assert.deepEqual(pairsOf([{ id: 'a', text: '保存する' }, { id: 'b', text: '' }]), []);
  // 3 つ続く時は、前から 2 組
  assert.deepEqual(pairsOf([{ id: 'a', text: 'Tab キーを押す' }, { id: 'b', text: 'Tab キーを押す' }, { id: 'c', text: 'Tab キーを押す' }]), ['a+b', 'b+c']);
});

test('run: 説明文は、後ろの画像が前の画像と同じか見た目の状態だけが違う組を、全文を見せて聞く（12.7.3）', async () => {
  const px = dedupePixels();
  const long = 'あ'.repeat(300) + '末尾の注意書き';
  const items = [
    { id: 'st0', text: '「登録」をクリック', note: '', time: '', body: long, images: ['img-st0'] },
    { id: 'st1', text: '「登録」をクリック', note: '', time: '', body: long, images: ['img-st1'] }, // st0 とクリックした位置だけが違う → 聞く
    { id: 'st2', text: '値を入力', note: '', time: '', body: '', images: ['img-st2'] }, // 値を入力した（組 1: change）
    { id: 'st3', text: '値を入力', note: '', time: '', body: '', images: ['img-st3'] }, // 値を消した画面（組 2: input）→ 聞かない
    { id: 'st4', text: '保存する', note: '', time: '', body: 'メモ', images: ['img-st4'] }, // 組 3: state
    { id: 'st5', text: '保存する', note: '', time: '', body: 'メモ', images: ['img-st5'] }, // 前の画像と state（組 4）→ 聞く
  ];
  const state = { checklists: [{ id: 'c1', title: '手順書', type: 'template', sections: [{ id: 'sec1', title: '', items }] }] };
  const caret = fill(copyImg(px['st0#0']), 120, 107, 1, 16, [0, 0, 0]);
  const pics = { 'st0#0': px['st0#0'], 'st1#0': px['st1#0'], 'st2#0': px['st2#0'], 'st3#0': px['st0#0'], 'st4#0': caret, 'st5#0': px['st0#0'] };
  const dups = { images: [{ imageIds: Object.keys(pics), stepIds: items.map((x) => x.id) }], texts: [] };
  const bridge = fakeBridge(state, dups);
  const calls = [];
  const kinds = { 1: 'change', 2: 'input', 3: 'state', 4: 'state' };
  const r = await J.run(jobOptions(bridge, dedupeAsk((p) => kinds[p], calls, '{"g":1,"same":true}\n{"g":2,"same":true}\n{"g":3,"same":true}\n{"done":true}'),
    { dedupe: true, dedupeOnly: true, loadPixels: async (id) => pics[id], encodeSheet, sheetMax: 20 }));
  assert.equal(r.error, null);
  assert.equal(calls.length, 2);
  const text = calls[1].p;
  assert.match(text, /末尾の注意書き/, '説明文は先頭で切らずに全文を送る');
  assert.match(text, /"id":"st1"/);
  assert.match(text, /"id":"st5"/);
  assert.doesNotMatch(text, /"id":"st3"/, '画像の決まりで統合する手順（st2・st3）の組は聞かない');
  // 画像: st0（同じ）・st2（input）・st3・st4（state）を削除する。画像がなくなった st2・st3 は、最後の画像（st5）の手順へ統合する。
  // 説明文: st1 を st0 へ、st5 を st4 へ統合する（st5 の画像は st4 へ移る）
  assert.deepEqual(stepsOf(bridge), ['st0:1', 'st4:1']);
  assert.match(r.summaries[0], /画像を 4 枚削除し、手順を 4 件統合しました/);
});
