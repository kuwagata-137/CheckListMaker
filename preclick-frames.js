// preclick-frames.js — クリック直前キャプチャ（v1.0.8 作業2）の純関数。
// 撮影プロセス（capture-host.js）が持つリングから「イベントより前に撮り終えた最新の1枚」を選ぶ
// 規則と、リングの大きさ・撮影の間隔の決め方をここにまとめる（test/preclickframes.test.js で検証）。
// 仕様は docs/spec-preclick-capture.md 参照。
'use strict';

const PRECLICK_INTERVAL_MS = 100;  // 撮る間隔（スパイクで決定。CPU は1コアの約 6%）
const PRECLICK_MIN_REST_MS = 30;   // 1枚が長いとき（大きいモニタ）でも次の撮影まで休む最短時間
const PRECLICK_MAX_AGE_MS = 1000;  // これより前に撮り終えた1枚は使わない（撮影が止まっていたとき）
const RING_BYTES_MAX = 64 * 1024 * 1024; // リング全体のメモリの上限
const RING_MIN = 2;
const RING_MAX = 5;

// GetTickCount（32bit・約 49.7 日で一周）の差 a − b を符号付き 32bit で返す。
function tickDiff(a, b) {
  return (Number(a) - Number(b)) | 0;
}

// frames: [{ start, end, rect: { x, y, w, h } }]（rect はモニタの物理 px）。
// イベント時刻 eventTick 以前に撮り終え（end）、古すぎず（maxAgeMs 以内）、イベントの座標 (x, y) が
// そのモニタの中にある1枚のうち、撮り終えが最も新しいものを返す。無ければ null。
function pickFrameBefore(frames, eventTick, x, y, maxAgeMs = PRECLICK_MAX_AGE_MS) {
  let best = null;
  for (const fr of Array.isArray(frames) ? frames : []) {
    if (!fr || !fr.rect) continue;
    const age = tickDiff(eventTick, fr.end);
    if (age < 0 || age > maxAgeMs) continue;
    const r = fr.rect;
    if (!(x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h)) continue;
    if (!best || tickDiff(fr.end, best.end) > 0) best = fr;
  }
  return best;
}

// GDI の 32bpp は BGRA のアルファが 0 のまま。PNG にすると透明になるので 255 に埋める（その場で書き換え）。
function fillAlpha(buf) {
  for (let i = 3; i < buf.length; i += 4) buf[i] = 255;
  return buf;
}

// リングの枚数：1枚（幅×高さ×4 バイト）の大きさから、合計 RING_BYTES_MAX 以内で 2〜5 枚。
function ringSizeFor(w, h) {
  const bytes = Number(w) * Number(h) * 4;
  if (!(bytes > 0)) return RING_MIN;
  return Math.max(RING_MIN, Math.min(RING_MAX, Math.floor(RING_BYTES_MAX / bytes)));
}

// 1枚の撮影にかかった時間から、次の撮影までの待ち時間を決める（間隔を守り、最低でも少し休む）。
function nextCaptureDelay(elapsedMs, intervalMs = PRECLICK_INTERVAL_MS, minRestMs = PRECLICK_MIN_REST_MS) {
  const e = Number(elapsedMs);
  if (!Number.isFinite(e)) return intervalMs;
  return Math.max(minRestMs, intervalMs - e);
}

// ── 入力の画像の時機（v1.1.0・2026-12-21）────────────────────────
// 確定（Enter・Tab・クリックなど）の前に撮り終えた1枚には、最後に打った字がまだ写っていないことがある
// （リモートデスクトップでは、字が画面に表示されるまで遅れるため）。1 字目を押してから画面が変わるまでの
// 時間（遅れ）を測り、最後のキーからその時間がたった後に撮り始めた1枚を入力の画像にする。
// 仕様は docs/spec-preclick-capture.md の「入力の画像の時機」。Claude 版（artifact/src/recorder/Recorder.cs）も同じ決まり。
const INPUT_DENSE_INTERVAL_MS = 30;  // 入力している間の撮る間隔
const INPUT_DENSE_MIN_REST_MS = 10;  // 入力している間でも、1枚ごとに最低これだけ休む
const INPUT_DENSE_HOLD_MS = 1000;    // 最後のキーからこの時間は、間隔を詰めたままにする
const INPUT_LAG_MAX_MS = 500;        // 1 字目からこの時間がたっても画面が変わらなければ、遅れは測れなかったとする
const INPUT_WAIT_MAX_MS = 500;       // 確定からこの時間を超えて待たない
const CARET_MAX_WIDTH = 3;           // 違う画素がこの幅（px）以下の縦の線だけなら、入力欄の縦棒の点滅とみなす
const CARET_MAX_HEIGHT = 200;

// 入力の基準にする1枚：1 字目を押した時刻 t1 以前に撮り終えた最新の1枚（maxAgeMs 以内）。無ければ null。
// 座標は問わない（リングには、カーソルのあるモニタの1枚しか入っていない）。
function inputBaseFrame(frames, t1, maxAgeMs = PRECLICK_MAX_AGE_MS) {
  let best = null;
  for (const fr of Array.isArray(frames) ? frames : []) {
    if (!fr || !fr.rect) continue;
    const age = tickDiff(t1, fr.end);
    if (age < 0 || age > maxAgeMs) continue;
    if (!best || tickDiff(fr.end, best.end) > 0) best = fr;
  }
  return best;
}

const sameRectOf = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

// 2 枚（BGRA・同じ幅と高さ）の違い：'same'（同じ）・'caret'（違う画素が幅 3px 以下・高さ 200px 以下の
// 縦の線だけ）・'change'（それ以外）。行ごとに比べて違う行の範囲を求め、その範囲だけ列を調べる。
function frameChange(a, b, width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!a || !b || a.length !== b.length || !(w > 0) || !(h > 0) || a.length < w * h * 4) return 'change';
  const row = w * 4;
  const rowSame = (y) => a.compare(b, y * row, (y + 1) * row, y * row, (y + 1) * row) === 0;
  let y0 = 0;
  while (y0 < h && rowSame(y0)) y0++;
  if (y0 === h) return 'same';
  let y1 = h - 1;
  while (y1 > y0 && rowSame(y1)) y1--;
  if (y1 - y0 + 1 > CARET_MAX_HEIGHT) return 'change';
  let x0 = w;
  let x1 = -1;
  for (let y = y0; y <= y1; y++) {
    const base = y * row;
    for (let x = 0; x < w; x++) {
      const i = base + x * 4;
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (x1 - x0 + 1 > CARET_MAX_WIDTH) return 'change';
      }
    }
  }
  return x1 < 0 ? 'same' : 'caret'; // x1 < 0：アルファだけが違った
}

// 入力（タイピングバースト）の状態。t1 = 1 字目の時刻、tk = 最後の印字キー・編集キーの時刻、
// base = 基準の1枚の { start, end, rect }（無ければ null）、lag = 遅れ（ms。測れるまで null）、
// gaveUp = 測るのをやめた（1 字目から INPUT_LAG_MAX_MS 画面が変わらなかった）。
function newInputBurst(tick, base) {
  return { t1: Number(tick) >>> 0, tk: Number(tick) >>> 0, base: base ? { start: base.start, end: base.end, rect: base.rect } : null, lag: null, gaveUp: false };
}

// 2 字目以降の印字キー・編集キー
function noteInputKey(burst, tick) {
  if (burst && tickDiff(tick, burst.tk) > 0) burst.tk = Number(tick) >>> 0;
  return burst;
}

// 遅れを測っている入力に、撮った1枚を見せる。change は frameChange（基準と比べた結果）。
// t1 より後に撮り始めた、基準と同じモニタの1枚で、'change' なら、その撮り始めまでを遅れとする。
// 遅れが INPUT_LAG_MAX_MS を超える1枚は、入力とは関係のない変化とみなし、測るのをやめる。
// 遅れを決めたら true。
function noteInputFrame(burst, frame, change) {
  if (!burst || !burst.base || burst.lag != null || burst.gaveUp || !frame) return false;
  const d = tickDiff(frame.start, burst.t1);
  if (d <= 0 || !sameRectOf(frame.rect, burst.base.rect)) return false;
  if (d > INPUT_LAG_MAX_MS) { burst.gaveUp = true; return false; }
  if (change !== 'change') return false;
  burst.lag = d;
  return true;
}

// 遅れを測るため、この1枚を基準と比べる必要があるか
function needsInputCompare(burst, frame) {
  if (!burst || !burst.base || burst.lag != null || burst.gaveUp || !frame) return false;
  return tickDiff(frame.start, burst.t1) > 0 && sameRectOf(frame.rect, burst.base.rect);
}

// 確定の時刻 te・今の時刻 now で、入力の画像をどう選ぶか。
//  { kind: 'pick' }  … 今までどおり、te より前に撮り終えた最新の1枚
//  { kind: 'wait' }  … 遅れがまだ測れていない。画面が変わるのを待つ
//  { kind: 'after', at } … at（= tk + 遅れ）以後に撮り始めた最初の1枚
function planInputShot(burst, te, now) {
  if (!burst || !burst.base || burst.gaveUp) return { kind: 'pick' };
  if (burst.lag == null) {
    return tickDiff(now, burst.t1) >= INPUT_LAG_MAX_MS ? { kind: 'pick' } : { kind: 'wait' };
  }
  const at = (burst.tk + burst.lag) >>> 0;
  if (tickDiff(at, te) <= 0) return { kind: 'pick' };
  return { kind: 'after', at };
}

// 確定から待てる時間を過ぎたか
function inputWaitExpired(te, now) {
  return tickDiff(now, te) >= INPUT_WAIT_MAX_MS;
}

// at 以後に撮り始めた1枚のうち、座標 (x, y) を含むモニタの、撮り始めが最も早いもの。無ければ null。
function pickFrameFrom(frames, at, x, y) {
  let best = null;
  for (const fr of Array.isArray(frames) ? frames : []) {
    if (!fr || !fr.rect) continue;
    if (tickDiff(fr.start, at) < 0) continue;
    const r = fr.rect;
    if (!(x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h)) continue;
    if (!best || tickDiff(fr.start, best.start) < 0) best = fr;
  }
  return best;
}

// 入力している間（最後のキーから INPUT_DENSE_HOLD_MS・入力の画像を待っている間）は間隔を詰める。
function captureDelayFor(elapsedMs, dense) {
  return dense
    ? nextCaptureDelay(elapsedMs, INPUT_DENSE_INTERVAL_MS, INPUT_DENSE_MIN_REST_MS)
    : nextCaptureDelay(elapsedMs);
}

module.exports = {
  PRECLICK_INTERVAL_MS, PRECLICK_MIN_REST_MS, PRECLICK_MAX_AGE_MS,
  INPUT_DENSE_INTERVAL_MS, INPUT_DENSE_MIN_REST_MS, INPUT_DENSE_HOLD_MS,
  INPUT_LAG_MAX_MS, INPUT_WAIT_MAX_MS, CARET_MAX_WIDTH, CARET_MAX_HEIGHT,
  tickDiff, pickFrameBefore, fillAlpha, ringSizeFor, nextCaptureDelay,
  inputBaseFrame, frameChange, newInputBurst, noteInputKey, noteInputFrame, needsInputCompare,
  planInputShot, inputWaitExpired, pickFrameFrom, captureDelayFor,
};
