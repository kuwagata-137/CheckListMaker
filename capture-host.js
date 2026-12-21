// capture-host.js — クリック直前キャプチャの撮影プロセス（v1.0.8 作業2）
// Electron の utilityProcess として録画中だけ起動される（親側は capture.js）。
// GDI（CreateDIBSection + BitBlt）でカーソルのあるモニタを約 100ms ごとに撮り、直近の数枚を
// リングに持つ。親から { id, type: 'pick', tick, x, y } を受けたら「tick より前に撮り終えた
// 最新の1枚」を、{ id, type: 'grab', x, y } ならその場で1枚撮って返す。
// 入力（v1.1.0）：{ type: 'typed', tick, first } で印字キー・編集キーを知らせ（返事なし）、
// { id, type: 'input', tick, x, y } で確定を知らせると、最後に打った字が画面に表示された後の1枚を返す
// （docs/spec-preclick-capture.md の「入力の画像の時機」）。{ type: 'endTyping' } は入力を打ち切る。
//
// FFI のクラッシュをアプリ本体から隔離するための分離で、このプロセスが死んでも録画は続く
// （親は従来の screenshot-desktop へ倒す）。uia-host.js と同じ作り。
// 仕様は docs/spec-preclick-capture.md 参照。
'use strict';

const port = process.parentPort;
if (!port) {
  console.error('capture-host: utilityProcess として起動されていません。');
  process.exit(2);
}
if (process.platform !== 'win32') {
  console.error('capture-host: Windows 専用です。');
  process.exit(2);
}

let koffi;
try {
  koffi = require('koffi');
} catch (err) {
  console.error('capture-host: koffi を読み込めません:', err);
  process.exit(2);
}
const P = require('./preclick-frames');
const { pickFrameBefore, fillAlpha, ringSizeFor, tickDiff } = P;

const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const kernel32 = koffi.load('kernel32.dll');

// uiohook（親側）の座標は物理 px。DPI 非対応のままだとモニタの矩形が仮想化されてずれるため、
// 最初に Per-Monitor V2 を宣言する（uia-host.js と同じ）。
try {
  const SetProcessDpiAwarenessContext = user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr_t ctx)');
  if (!SetProcessDpiAwarenessContext(-4 /* PER_MONITOR_AWARE_V2 */)) throw new Error('fallback');
} catch (_) {
  try { user32.func('bool __stdcall SetProcessDPIAware()')(); } catch (_) { /* そのまま続行 */ }
}

const POINT = koffi.struct('POINT', { x: 'long', y: 'long' });
const RECT = koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
const MONITORINFO = koffi.struct('MONITORINFO', { cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32' });

const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ POINT *pt)');
const MonitorFromPoint = user32.func('void * __stdcall MonitorFromPoint(POINT pt, uint32 flags)');
const GetMonitorInfoW = user32.func('bool __stdcall GetMonitorInfoW(void *hmon, _Inout_ MONITORINFO *mi)');
const GetDC = user32.func('void * __stdcall GetDC(void *hwnd)');
const CreateCompatibleDC = gdi32.func('void * __stdcall CreateCompatibleDC(void *hdc)');
const CreateDIBSection = gdi32.func('void * __stdcall CreateDIBSection(void *hdc, uint8 *bmi, uint32 usage, _Out_ void **bits, void *section, uint32 offset)');
const SelectObject = gdi32.func('void * __stdcall SelectObject(void *hdc, void *h)');
const BitBlt = gdi32.func('bool __stdcall BitBlt(void *hdc, int x, int y, int cx, int cy, void *hdcSrc, int x1, int y1, uint32 rop)');
const DeleteObject = gdi32.func('bool __stdcall DeleteObject(void *h)');
const GdiFlush = gdi32.func('bool __stdcall GdiFlush()');
const GetTickCount = kernel32.func('uint32 __stdcall GetTickCount()');
// DIB のメモリをリングの枠（Node の Buffer）へ写す。koffi.view で DIB のメモリを直接のぞく方法は、
// Electron の中では外部メモリの ArrayBuffer が禁止されていてプロセスごと落ちる（2026-09-29 に実測）。
const RtlMoveMemory = kernel32.func('void __stdcall RtlMoveMemory(uint8 *dst, void *src, size_t len)');

const SRCCOPY = 0x00cc0020; // CAPTUREBLT は付けない（撮るたびにカーソルがちらつくことがあるため）
const MONITOR_DEFAULTTONEAREST = 2;

// 物理 px の点を含むモニタの矩形
function monitorRectAt(x, y) {
  const hmon = MonitorFromPoint({ x, y }, MONITOR_DEFAULTTONEAREST);
  const mi = { cbSize: koffi.sizeof(MONITORINFO) };
  GetMonitorInfoW(hmon, mi);
  const r = mi.rcMonitor;
  return { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top };
}
function cursorMonitorRect() {
  const pt = {};
  GetCursorPos(pt);
  return monitorRectAt(pt.x, pt.y);
}
// 32bpp・上から下（biHeight を負）の BITMAPINFO（ヘッダ 40 バイト＋色表 4 バイト）
function bitmapInfo(w, h) {
  const b = Buffer.alloc(44);
  b.writeUInt32LE(40, 0);
  b.writeInt32LE(w, 4);
  b.writeInt32LE(-h, 8);
  b.writeUInt16LE(1, 12);
  b.writeUInt16LE(32, 14);
  return b;
}
const sameRect = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

const screenDC = GetDC(null);
const memDC = CreateCompatibleDC(screenDC);
// 今撮っているモニタ用の DIB とリング。モニタが変わったら作り直す（前のモニタの枚は捨てる）。
let surf = null; // { rect, hbm, old, bits, len, ring: [{ buf, start, end, rect, filled }], slot }

function surfaceFor(rect) {
  if (surf && sameRect(surf.rect, rect)) return surf;
  if (surf) {
    SelectObject(memDC, surf.old);
    DeleteObject(surf.hbm);
    surf = null;
  }
  const bitsOut = [null];
  const hbm = CreateDIBSection(memDC, bitmapInfo(rect.w, rect.h), 0 /* DIB_RGB_COLORS */, bitsOut, null, 0);
  if (!hbm || !bitsOut[0]) throw new Error('CreateDIBSection に失敗しました');
  const old = SelectObject(memDC, hbm);
  const len = rect.w * rect.h * 4;
  const ring = Array.from({ length: ringSizeFor(rect.w, rect.h) }, () => ({ buf: Buffer.alloc(len), start: 0, end: 0, rect, filled: false }));
  surf = { rect, hbm, old, bits: bitsOut[0], len, ring, slot: 0 };
  return surf;
}

// 1枚撮ってリングの次の枠に入れ、その枠を返す。
function captureInto(rect) {
  const s = surfaceFor(rect);
  const start = GetTickCount();
  BitBlt(memDC, 0, 0, rect.w, rect.h, screenDC, rect.x, rect.y, SRCCOPY);
  GdiFlush();
  const end = GetTickCount();
  const slot = s.ring[s.slot];
  RtlMoveMemory(slot.buf, s.bits, s.len);
  slot.start = start;
  slot.end = end;
  slot.rect = rect;
  slot.filled = true;
  s.slot = (s.slot + 1) % s.ring.length;
  return slot;
}

// ── 入力の画像の時機（v1.1.0）────────────────────────────────
let burst = null;      // 今の入力（印字キー・編集キーが続いている間）。preclick-frames.js の newInputBurst
let lastTyped = null;  // 最後の印字キー・編集キーの時刻（間隔を詰めるため）
let waiters = [];      // 入力の画像を待っている確定 [{ id, te, x, y, burst, fallback }]

const filledFrames = () => (surf ? surf.ring.filter((r) => r.filled) : []);

// 遅れを測っている入力に、撮った1枚を見せる（基準と比べるのは、遅れが決まるまでの数枚だけ）
function observe(b, slot) {
  if (!b || !P.needsInputCompare(b, slot)) return;
  const late = tickDiff(slot.start, b.t1) > P.INPUT_LAG_MAX_MS;
  const change = late ? 'same' : P.frameChange(b.baseBuf, slot.buf, slot.rect.w, slot.rect.h);
  P.noteInputFrame(b, slot, change);
  if (b.lag != null || b.gaveUp) b.baseBuf = null; // 基準の写しはもう要らない
}

function startBurst(tick) {
  const baseSlot = P.inputBaseFrame(filledFrames(), tick);
  const b = P.newInputBurst(tick, baseSlot);
  if (baseSlot) b.baseBuf = Buffer.from(baseSlot.buf);
  // 知らせが届くまでの間に撮った1枚も見る
  const later = filledFrames().filter((r) => tickDiff(r.start, tick) > 0)
    .sort((a, c) => tickDiff(a.start, c.start));
  for (const r of later) observe(b, r);
  return b;
}

function isDense() {
  if (waiters.length > 0) return true;
  if (lastTyped == null) return false;
  const d = tickDiff(GetTickCount(), lastTyped);
  return d > -P.INPUT_DENSE_HOLD_MS && d < P.INPUT_DENSE_HOLD_MS; // 時刻の基準が違っても詰めたままにしない
}

function fallbackReply(w) {
  const fb = w.fallback;
  if (!fb) return { id: w.id, ok: false };
  return {
    id: w.id, ok: true, source: 'preclick',
    width: fb.rect.w, height: fb.rect.h, rect: fb.rect,
    start: fb.start, end: fb.end,
    data: fillAlpha(fb.buf),
  };
}

// 待っている確定を1つ調べ、返せたら true
function settleWaiter(w, now) {
  const plan = P.planInputShot(w.burst, w.te, now);
  let reply = null;
  if (plan.kind === 'after') {
    const slot = P.pickFrameFrom(filledFrames(), plan.at, w.x, w.y);
    if (slot) reply = frameReply(w.id, slot, 'input');
  }
  if (!reply && (plan.kind === 'pick' || P.inputWaitExpired(w.te, now))) reply = fallbackReply(w);
  if (!reply) return false;
  try {
    port.postMessage(reply);
  } catch (_) { /* 親が先に終了した場合など。無視 */ }
  return true;
}

function settleWaiters() {
  if (!waiters.length) return;
  const now = GetTickCount();
  waiters = waiters.filter((w) => !settleWaiter(w, now));
}

// 撮った1枚を、遅れを測っている入力に見せ、待っている確定を調べる
function afterCapture(slot) {
  if (slot) {
    observe(burst, slot);
    for (const w of waiters) if (w.burst !== burst) observe(w.burst, slot);
  }
  settleWaiters();
}

// 確定の知らせ。待たずに選べるときは、今までどおりの1枚をすぐ返す。
function requestInput(msg) {
  const b = burst;
  burst = null;
  const te = Number(msg.tick) >>> 0;
  const now = GetTickCount();
  const plan = P.planInputShot(b, te, now);
  const before = pickFrameBefore(filledFrames(), te, msg.x, msg.y);
  if (plan.kind === 'pick') {
    return before ? frameReply(msg.id, before, 'preclick') : { id: msg.id, ok: false };
  }
  // 待つ間にリングが回るので、今までどおりの1枚を写しておく（待ちきれなかった時に使う）
  const fallback = before
    ? { buf: Buffer.from(before.buf), start: before.start, end: before.end, rect: before.rect }
    : null;
  const w = { id: msg.id, te, x: msg.x, y: msg.y, burst: b, fallback };
  if (settleWaiter(w, now)) return undefined;
  waiters.push(w);
  kick();
  return undefined;
}

function onTyped(msg) {
  if (!Number.isFinite(Number(msg.tick))) return;
  const tick = Number(msg.tick) >>> 0;
  lastTyped = tick;
  if (msg.first || !burst) {
    burst = startBurst(tick);
    kick(); // 1 字目を押した時は、すぐに 1 枚撮る
  } else {
    P.noteInputKey(burst, tick);
  }
}

// 撮り続けるループ（間隔を守り、大きいモニタで1枚が長いときも最低限休む。入力している間は間隔を詰める）
let loopTimer = null;
function schedule(delay) {
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(loop, delay);
}
function kick() {
  schedule(0);
}
function loop() {
  loopTimer = null;
  const t0 = Date.now();
  let slot = null;
  try {
    slot = captureInto(cursorMonitorRect());
  } catch (err) {
    // 一時的な失敗（画面ロック中など）は次の回に任せる
  }
  afterCapture(slot);
  schedule(P.captureDelayFor(Date.now() - t0, isDense()));
}

// 親へ返す形（BGRA・アルファ 255。リングの枠は使い回すので複製して送る）
function frameReply(id, slot, source) {
  return {
    id, ok: true, source,
    width: slot.rect.w, height: slot.rect.h, rect: slot.rect,
    start: slot.start, end: slot.end,
    data: fillAlpha(Buffer.from(slot.buf)),
  };
}

port.on('message', (e) => {
  const msg = e && e.data;
  if (!msg) return;
  // 返事の要らない知らせ（入力のキー・入力の打ち切り）
  if (typeof msg.id !== 'number') {
    try {
      if (msg.type === 'typed') onTyped(msg);
      else if (msg.type === 'endTyping') burst = null;
    } catch (_) { /* 知らせの失敗は、今までどおりの1枚になるだけ */ }
    return;
  }
  let reply;
  try {
    if (msg.type === 'pick') {
      const slot = pickFrameBefore(filledFrames(), msg.tick, msg.x, msg.y, msg.maxAge);
      reply = slot ? frameReply(msg.id, slot, 'preclick') : { id: msg.id, ok: false };
    } else if (msg.type === 'grab') {
      const slot = captureInto(monitorRectAt(msg.x, msg.y));
      reply = frameReply(msg.id, slot, 'grab');
      afterCapture(slot);
    } else if (msg.type === 'input') {
      reply = requestInput(msg);
      if (reply === undefined) return; // 待っている。返事は撮った後に送る
    } else {
      reply = { id: msg.id, ok: false, error: 'unknown type' };
    }
  } catch (err) {
    reply = { id: msg.id, ok: false, error: String((err && err.message) || err) };
  }
  try {
    port.postMessage(reply);
  } catch (_) { /* 親が先に終了した場合など。無視 */ }
});

loop();
