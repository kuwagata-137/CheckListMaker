'use strict';
// preclick-frames.js（クリック直前キャプチャのフレーム選び 2026-09-29 / v1.0.8 作業2）の単体テスト。
// 仕様は docs/spec-preclick-capture.md 参照。

const test = require('node:test');
const assert = require('node:assert/strict');
const { tickDiff, pickFrameBefore, fillAlpha, ringSizeFor, nextCaptureDelay } = require('../preclick-frames');

// モニタの矩形（物理 px）と、撮影の開始・撮り終えの時刻（GetTickCount の ms）を持つ1枚
const MON_A = { x: 0, y: 0, w: 1920, h: 1080 };
const MON_B = { x: 1920, y: 0, w: 2560, h: 1440 };
const f = (id, start, end, rect = MON_A) => ({ id, start, end, rect });

test('tickDiff — 32bit のティックの差（一周をまたいでも符号付きで正しい）', () => {
  assert.equal(tickDiff(1500, 1000), 500);
  assert.equal(tickDiff(1000, 1500), -500);
  assert.equal(tickDiff(100, 0xffffff00), 356, '一周（約49.7日）をまたいだ直後');
  assert.equal(tickDiff(0xffffff00, 100), -356);
});

test('pickFrameBefore — イベントより前に撮り終えた最新の1枚', async (t) => {
  const frames = [f(1, 1000, 1040), f(2, 1100, 1140), f(3, 1200, 1240)];

  await t.test('撮り終えがイベント以前のうち、いちばん新しいもの', () => {
    assert.equal(pickFrameBefore(frames, 1250, 10, 10).id, 3);
    assert.equal(pickFrameBefore(frames, 1239, 10, 10).id, 2, '撮影中（開始はイベント前・撮り終えは後）の1枚は使わない');
    assert.equal(pickFrameBefore(frames, 1240, 10, 10).id, 3, '撮り終えとイベントが同じ時刻なら使う');
  });
  await t.test('並び順に依らない（リングの書き込み位置が回っていても）', () => {
    const ring = [f(3, 1200, 1240), f(1, 1000, 1040), f(2, 1100, 1140)];
    assert.equal(pickFrameBefore(ring, 1150, 10, 10).id, 2);
  });
  await t.test('イベントより前の1枚が無ければ null（その場で撮る）', () => {
    assert.equal(pickFrameBefore(frames, 1030, 10, 10), null);
    assert.equal(pickFrameBefore([], 1030, 10, 10), null);
    assert.equal(pickFrameBefore(null, 1030, 10, 10), null);
  });
  await t.test('撮り終えから maxAge（既定 1000ms）を超えた古い1枚は使わない', () => {
    assert.equal(pickFrameBefore(frames, 2240, 10, 10).id, 3, 'ちょうど 1000ms 前は使う');
    assert.equal(pickFrameBefore(frames, 2241, 10, 10), null, '撮影が止まっていたときの古い画面は使わない');
    assert.equal(pickFrameBefore(frames, 1600, 10, 10, 300), null, 'maxAge を指定できる');
  });
  await t.test('イベントの座標がそのモニタの中にある1枚だけ', () => {
    const mixed = [f(1, 1000, 1040, MON_A), f(2, 1100, 1140, MON_B)];
    assert.equal(pickFrameBefore(mixed, 1200, 100, 100).id, 1, 'モニタ A のクリックは A の1枚');
    assert.equal(pickFrameBefore(mixed, 1200, 2000, 100).id, 2, 'モニタ B のクリックは B の1枚');
    assert.equal(pickFrameBefore(mixed, 1200, 5000, 100), null, 'どのモニタでもない');
    assert.equal(pickFrameBefore(mixed, 1200, 1920, 0).id, 2, '左上の端は含む');
    assert.equal(pickFrameBefore(mixed, 1200, 1919, 1079).id, 1, '右下の端（幅−1）は含む');
  });
  await t.test('ティックが一周をまたいでも選べる', () => {
    const wrap = [f(1, 0xffffff00, 0xffffff28), f(2, 30, 70)];
    assert.equal(pickFrameBefore(wrap, 80, 10, 10).id, 2);
    assert.equal(pickFrameBefore(wrap, 50, 10, 10).id, 1);
  });
});

test('fillAlpha — BGRA のアルファ（4バイトごと）を 255 に埋める', () => {
  const b = Buffer.from([10, 20, 30, 0, 40, 50, 60, 0, 70, 80, 90, 7]);
  assert.equal(fillAlpha(b), b, 'その場で書き換えて同じバッファを返す');
  assert.deepEqual([...b], [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255]);
});

test('ringSizeFor — 合計 64MB 以内・2〜5枚', () => {
  assert.equal(ringSizeFor(1920, 1080), 5, '1920×1080（約 8MB）は5枚');
  assert.equal(ringSizeFor(2560, 1440), 4, '2560×1440（約 14MB）は4枚');
  assert.equal(ringSizeFor(3840, 2160), 2, '4K（約 33MB）は2枚（下限）');
  assert.equal(ringSizeFor(7680, 4320), 2, '8K でも2枚');
  assert.equal(ringSizeFor(0, 0), 2, '壊れた入力でも2枚');
});

test('nextCaptureDelay — 間隔 100ms を守り、撮影が長いときは最低 30ms 休む', () => {
  assert.equal(nextCaptureDelay(40), 60, '40ms かかったら次は 60ms 後（100ms ごと）');
  assert.equal(nextCaptureDelay(95), 30, '間隔を使い切っても最低 30ms 休む');
  assert.equal(nextCaptureDelay(160), 30, '4K などで長くても 30ms 休む（間隔が延びる）');
  assert.equal(nextCaptureDelay(NaN), 100, '壊れた入力は間隔どおり');
});

// ── 入力の画像の時機（v1.1.0・2026-12-21。docs/spec-preclick-capture.md「入力の画像の時機」）──
const P = require('../preclick-frames');

// 幅 w・高さ h の BGRA（アルファ 0）。fill で一部の画素を塗る
function img(w, h, paint) {
  const b = Buffer.alloc(w * h * 4);
  if (paint) paint((x, y, v = 200) => { const i = (y * w + x) * 4; b[i] = v; b[i + 1] = v; b[i + 2] = v; });
  return b;
}

test('frameChange — 同じ・縦棒の点滅だけ・それ以外', async (t) => {
  const W = 40; const H = 30;
  const base = img(W, H);
  await t.test('同じなら same', () => {
    assert.equal(P.frameChange(base, img(W, H), W, H), 'same');
  });
  await t.test('アルファだけ違うなら same', () => {
    const b = img(W, H); b[3] = 255;
    assert.equal(P.frameChange(base, b, W, H), 'same');
  });
  await t.test('幅 1px・高さ 16px の縦の線（縦棒の点滅）は caret', () => {
    const b = img(W, H, (set) => { for (let y = 5; y < 21; y++) set(10, y); });
    assert.equal(P.frameChange(base, b, W, H), 'caret');
  });
  await t.test('幅 3px までは caret、4px は change', () => {
    const b3 = img(W, H, (set) => { for (let y = 5; y < 21; y++) for (let x = 10; x < 13; x++) set(x, y); });
    assert.equal(P.frameChange(base, b3, W, H), 'caret');
    const b4 = img(W, H, (set) => { for (let y = 5; y < 21; y++) for (let x = 10; x < 14; x++) set(x, y); });
    assert.equal(P.frameChange(base, b4, W, H), 'change');
  });
  await t.test('字が増えて縦棒が動いた（離れた 2 か所が違う）なら change', () => {
    const b = img(W, H, (set) => { for (let y = 5; y < 21; y++) { set(10, y); set(18, y); } set(14, 12); });
    assert.equal(P.frameChange(base, b, W, H), 'change');
  });
  await t.test('高さ 200px を超える縦の線は change', () => {
    const w = 8; const h = 260;
    const b = img(w, h, (set) => { for (let y = 10; y < 211; y++) set(3, y); });
    assert.equal(P.frameChange(img(w, h), b, w, h), 'change');
    const c = img(w, h, (set) => { for (let y = 10; y < 210; y++) set(3, y); });
    assert.equal(P.frameChange(img(w, h), c, w, h), 'caret', 'ちょうど 200px は caret');
  });
  await t.test('大きさが違う・足りないなら change', () => {
    assert.equal(P.frameChange(base, img(W, H + 1), W, H), 'change');
    assert.equal(P.frameChange(base, null, W, H), 'change');
  });
});

test('inputBaseFrame — 1 字目より前に撮り終えた最新の1枚（座標は問わない）', () => {
  const frames = [f(1, 1000, 1040), f(2, 1100, 1140, MON_B), f(3, 1200, 1240)];
  assert.equal(P.inputBaseFrame(frames, 1150).id, 2);
  assert.equal(P.inputBaseFrame(frames, 1239).id, 2, '撮影中の1枚は基準にしない');
  assert.equal(P.inputBaseFrame(frames, 1030), null);
  assert.equal(P.inputBaseFrame(frames, 2241), null, '1 秒より古い1枚は基準にしない');
});

test('noteInputFrame — 1 字目から画面が変わるまでの遅れを測る', async (t) => {
  const base = f(0, 960, 990);
  await t.test('t1 より後に撮り始めた、同じモニタの最初の change で決まる', () => {
    const b = P.newInputBurst(1000, base);
    assert.equal(P.needsInputCompare(b, f(1, 990, 1010)), false, 't1 以前に撮り始めた1枚は比べない');
    assert.equal(P.noteInputFrame(b, f(1, 990, 1010), 'change'), false);
    assert.equal(P.noteInputFrame(b, f(2, 1030, 1050), 'same'), false);
    assert.equal(P.noteInputFrame(b, f(3, 1060, 1080), 'caret'), false, '縦棒の点滅は数えない');
    assert.equal(P.needsInputCompare(b, f(4, 1150, 1170)), true);
    assert.equal(P.noteInputFrame(b, f(4, 1150, 1170), 'change'), true);
    assert.equal(b.lag, 150);
    assert.equal(P.needsInputCompare(b, f(5, 1200, 1220)), false, '決まった後は比べない');
    assert.equal(P.noteInputFrame(b, f(5, 1200, 1220), 'change'), false);
    assert.equal(b.lag, 150, '決まった遅れは変わらない');
  });
  await t.test('別のモニタの1枚は数えない', () => {
    const b = P.newInputBurst(1000, base);
    assert.equal(P.needsInputCompare(b, f(1, 1030, 1050, MON_B)), false);
    assert.equal(P.noteInputFrame(b, f(1, 1030, 1050, MON_B), 'change'), false);
    assert.equal(b.lag, null);
  });
  await t.test('1 字目から 500ms を超えた1枚が来たら、測るのをやめる', () => {
    const b = P.newInputBurst(1000, base);
    assert.equal(P.noteInputFrame(b, f(1, 1500, 1520), 'change'), true, 'ちょうど 500ms は測る');
    const c = P.newInputBurst(1000, base);
    assert.equal(P.noteInputFrame(c, f(1, 1501, 1520), 'change'), false);
    assert.equal(c.gaveUp, true);
  });
  await t.test('基準が無ければ測らない', () => {
    const b = P.newInputBurst(1000, null);
    assert.equal(P.needsInputCompare(b, f(1, 1030, 1050)), false);
    assert.equal(P.noteInputFrame(b, f(1, 1030, 1050), 'change'), false);
  });
  await t.test('noteInputKey は最後のキーの時刻を進める（戻さない）', () => {
    const b = P.newInputBurst(1000, base);
    P.noteInputKey(b, 1200);
    P.noteInputKey(b, 1100);
    assert.equal(b.tk, 1200);
  });
});

test('planInputShot — 確定の時に、どの1枚を使うか（仕様の表）', async (t) => {
  const base = f(0, 960, 990);
  const burst = (lag, tk = 1300) => { const b = P.newInputBurst(1000, base); b.lag = lag; b.tk = tk; return b; };
  await t.test('基準が無いなら今までどおり', () => {
    assert.deepEqual(P.planInputShot(P.newInputBurst(1000, null), 1400, 1400), { kind: 'pick' });
    assert.deepEqual(P.planInputShot(null, 1400, 1400), { kind: 'pick' });
  });
  await t.test('遅れがまだ測れていない：1 字目から 500ms 未満なら待つ、以上なら今までどおり', () => {
    assert.deepEqual(P.planInputShot(burst(null), 1400, 1499), { kind: 'wait' });
    assert.deepEqual(P.planInputShot(burst(null), 1400, 1500), { kind: 'pick' });
  });
  await t.test('測るのをやめたなら今までどおり', () => {
    const b = burst(null); b.gaveUp = true;
    assert.deepEqual(P.planInputShot(b, 1400, 1400), { kind: 'pick' });
  });
  await t.test('最後のキー＋遅れが確定以前なら今までどおり', () => {
    assert.deepEqual(P.planInputShot(burst(100), 1400, 1400), { kind: 'pick' });
    assert.deepEqual(P.planInputShot(burst(50), 1400, 1400), { kind: 'pick' });
  });
  await t.test('最後のキー＋遅れが確定より後なら、その時刻以後の1枚', () => {
    assert.deepEqual(P.planInputShot(burst(150), 1400, 1400), { kind: 'after', at: 1450 });
  });
  await t.test('ティックが一周をまたいでも正しい', () => {
    const b = P.newInputBurst(0xffffff00, base);
    b.tk = 0xffffff80; b.lag = 200;
    assert.deepEqual(P.planInputShot(b, 0xffffffa0, 0xffffffa0), { kind: 'after', at: 72 });
  });
});

test('pickFrameFrom — at 以後に撮り始めた最初の1枚', () => {
  const frames = [f(3, 1490, 1510), f(1, 1430, 1450), f(2, 1460, 1480), f(4, 1520, 1540, MON_B)];
  assert.equal(P.pickFrameFrom(frames, 1450, 10, 10).id, 2);
  assert.equal(P.pickFrameFrom(frames, 1460, 10, 10).id, 2, '撮り始めがちょうど at なら使う');
  assert.equal(P.pickFrameFrom(frames, 1491, 10, 10), null, '座標を含まないモニタの1枚は使わない');
  assert.equal(P.pickFrameFrom(frames, 1491, 1930, 10).id, 4);
});

test('inputWaitExpired・captureDelayFor', () => {
  assert.equal(P.inputWaitExpired(1000, 1499), false);
  assert.equal(P.inputWaitExpired(1000, 1500), true);
  assert.equal(P.captureDelayFor(10, true), 20, '入力している間は 30ms 間隔');
  assert.equal(P.captureDelayFor(25, true), 10, '最低 10ms 休む');
  assert.equal(P.captureDelayFor(10, false), 90, 'ふだんは 100ms 間隔');
});
