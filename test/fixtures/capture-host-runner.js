'use strict';
// capture-host.js を Windows の外で動かすための台（test/capturehost.test.js から fork する）。
// koffi を差し替え、64×32 の小さい画面を「キーを押してから lag ms 後に字が表示される」ように模す。
// 時計は、実際の時間では進めない。capture-host.js が使う時刻（Date.now・GetTickCount）と setTimeout を差し替え、
// 試験が { advance: ms } で進める。計算機が遅くても、キーの間隔・字の遅れ・撮る間隔はずれない。
// 親（試験）から { sim: {...} } で画面の決まりを受け取り（前の画面の字は消す）、{ msg, delay } は capture-host.js へ渡す。
// node --test は test/ の下の .js をすべて走らせるため、fork されていない時は何もしない。
if (!process.send) return;
// 親の試験が終わった時・途中で止められた時（強制終了も）は、親とのつながりが切れる。残らないよう、自分で終わる
process.on('disconnect', () => process.exit(0));

const Module = require('module');
const path = require('path');

const W = 64;
const H = 32;
const GRAB_MS = 4; // 1 枚を撮るのにかかる時間

// 試験が進める時計
let now = 1000000;
const tickNow = () => now >>> 0;
Date.now = () => now;
let timers = []; // { id, at, fn }
let timerId = 0;
global.setTimeout = (fn, ms) => { timers.push({ id: ++timerId, at: now + Math.max(1, Number(ms) || 0), fn }); return timerId; };
global.clearTimeout = (id) => { timers = timers.filter((t) => t.id !== id); };
// ms だけ進め、その間に時刻が来た処理を、時刻の順に動かす
function advance(ms) {
  const end = now + ms;
  for (;;) {
    const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!next) break;
    clearTimeout(next.id);
    now = Math.max(now, next.at);
    next.fn();
  }
  now = Math.max(now, end);
}

const SIM = { lag: 150, caretBlinkAfterFirst: null, enterLag: null, failAfterEnter: false }; // failAfterEnter は、確定の後に撮れなくなる時
let sim = SIM;
let events = []; // { at, kind: 'char'|'enter'|'caret' }
let charCount = 0;

// 今の画面（BGRA）。字 i は x = 4 + 6i の 4×8 の塊、確定（Enter など）の効果は右半分の全面。
function screenAt(t) {
  const b = Buffer.alloc(W * H * 4);
  const paint = (x0, y0, w, h, v) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
      const i = (y * W + x) * 4; b[i] = v; b[i + 1] = v; b[i + 2] = v;
    }
  };
  let shown = 0;
  let caretOn = true;
  let enter = false;
  for (const ev of events) {
    if (ev.at > t) continue;
    if (ev.kind === 'char') shown++;
    if (ev.kind === 'caret') caretOn = !caretOn;
    if (ev.kind === 'enter') enter = true;
  }
  for (let i = 0; i < shown; i++) paint(4 + 6 * i, 4, 4, 8, 200);
  if (caretOn) paint(4 + 6 * shown, 3, 1, 10, 90);
  if (enter) paint(32, 0, 32, 32, 50);
  return b;
}

let dib = Buffer.alloc(W * H * 4);
const impl = {
  SetProcessDpiAwarenessContext: () => true,
  SetProcessDPIAware: () => true,
  GetCursorPos: (pt) => { pt.x = 5; pt.y = 5; return true; },
  MonitorFromPoint: () => 'HMON',
  GetMonitorInfoW: (h, mi) => { mi.rcMonitor = { left: 0, top: 0, right: W, bottom: H }; return true; },
  GetDC: () => 'SCREEN',
  CreateCompatibleDC: () => 'MEM',
  CreateDIBSection: (dc, bmi, usage, bitsOut) => { bitsOut[0] = 'BITS'; return 'HBM'; },
  SelectObject: () => 'OLD',
  BitBlt: () => {
    if (sim.failAfterEnter && events.some((ev) => ev.kind === 'enter')) throw new Error('撮れない');
    dib = screenAt(tickNow());
    now += GRAB_MS;
    return true;
  },
  DeleteObject: () => true,
  GdiFlush: () => true,
  GetTickCount: () => tickNow(),
  RtlMoveMemory: (dst, src, len) => { dib.copy(dst, 0, 0, len); },
};
const koffiStub = {
  load: () => ({
    func: (sig) => {
      const m = /(\w+)\s*\(/.exec(sig.replace(/^.*__stdcall\s+\*?\s*/, ''));
      const fn = m && impl[m[1]];
      if (!fn) throw new Error('stub missing: ' + sig);
      return fn;
    },
  }),
  struct: (name) => ({ name }),
  sizeof: () => 40,
};

const orig = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'koffi') return koffiStub;
  return orig.apply(this, arguments);
};
Object.defineProperty(process, 'platform', { value: 'win32' });

let hostListener = null;
process.parentPort = {
  on: (ev, cb) => { if (ev === 'message') hostListener = cb; },
  postMessage: (msg) => {
    const out = { ...msg };
    if (msg.data) {
      // 画像の中身は、表示された字の数・確定の効果の有無に直して返す
      const d = msg.data;
      let chars = 0;
      for (let i = 0; i < 8; i++) { const p = (6 * W + 4 + 6 * i + 1) * 4; if (d[p] === 200) chars++; }
      out.chars = chars;
      out.enter = d[(20 * W + 60) * 4] === 50;
      delete out.data;
    }
    process.send({ reply: out, at: tickNow() });
  },
};

process.on('message', (m) => {
  if (m.sim) { sim = { ...SIM, ...m.sim }; events = []; charCount = 0; return; }
  if (m.advance) { advance(m.advance); process.send({ advanced: true }); return; }
  const msg = m.msg;
  const tick = tickNow();
  if (msg.type === 'typed') {
    msg.tick = tick;
    events.push({ at: tick + sim.lag, kind: 'char' });
    charCount++;
    if (sim.caretBlinkAfterFirst != null && charCount === 1) events.push({ at: tick + sim.caretBlinkAfterFirst, kind: 'caret' });
  } else if (msg.type === 'input' || msg.type === 'pick') {
    msg.tick = tick;
    events.push({ at: tick + (sim.enterLag == null ? sim.lag : sim.enterLag), kind: 'enter' });
  }
  if (msg.id) process.send({ asked: msg.id, at: tick });
  const tell = () => { if (hostListener) hostListener({ data: msg }); };
  if (m.delay) setTimeout(tell, m.delay); else tell(); // delay は、キーやクリックの後、知らせが届くまでの時間
});

require(path.join(__dirname, '..', '..', 'capture-host.js'));
process.send({ ready: true });
