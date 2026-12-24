'use strict';
// Claude 版のキャプチャ撮影の試験（v1.1.0。docs/spec-claude-edition-mcp.md 11 章）
//   - artifact/src/recorder/recorder-page.js（ページ側）を、偽の C# のプログラムにつなぐ。
//     偽のプログラムは Recorder.cs と同じ JSON を返し、保存の指示で小さな PNG を書く。
//   - できたセッションフォルダを、デスクトップ版の session.readSession で読めることを確かめる。
//   - Recorder.cs は、Mono（mcs）がある時だけ、C# 5 の文法として通ることと、描き込み・切り出し・保存を確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { createRecorder, launcherScript, asciiJson, spawnPowerShell } = require('../artifact/src/recorder/recorder-page');
const session = require('../session');

const ROOT = path.join(__dirname, '..');
const WIN_HOME = 'C:\\Users\\u';
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

// Windows のパスを、試験用の一時フォルダに置き換える偽の desktop
function fakeDesktop(root) {
  const real = (p) => {
    const s = String(p);
    if (!s.startsWith(WIN_HOME)) throw new Error('EACCES: outside home ' + s);
    return path.join(root, ...s.slice(WIN_HOME.length).split('\\').filter(Boolean));
  };
  const calls = { hide: 0, show: 0, opened: [], exec: [] };
  const desktop = {
    calls,
    real,
    fs: {
      async readFile(p, enc) { return fs.promises.readFile(real(p), enc === 'base64' ? 'base64' : 'utf8'); },
      async writeFile(p, data) { await fs.promises.mkdir(path.dirname(real(p)), { recursive: true }); return fs.promises.writeFile(real(p), data); },
      async readdir(p) {
        const ents = await fs.promises.readdir(real(p), { withFileTypes: true });
        return ents.map((e) => ({ name: e.name, isFile: e.isFile(), isDirectory: e.isDirectory(), isSymbolicLink: false }));
      },
      async exists(p) { return fs.existsSync(real(p)); },
      async stat(p) { const s = await fs.promises.stat(real(p)); return { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() }; },
      async rename(a, b) { return fs.promises.rename(real(a), real(b)); },
      async mkdir(p, o) { return fs.promises.mkdir(real(p), o); },
      async rm(p, o) { return fs.promises.rm(real(p), o); },
      async rmdir(p) { return fs.promises.rmdir(real(p)); },
    },
    window: { async hide() { calls.hide++; }, async show() { calls.show++; } },
    shell: { async openPath(p) { calls.opened.push(p); } },
    childProcess: {
      async exec(cmd) { calls.exec.push(cmd); if (!desktop.pictures) throw new Error('ENOSYS: not in this test'); return { stdout: [desktop.pictures, WIN_HOME + '\\AppData\\Roaming'].map((x) => Buffer.from(x).toString('base64')).join('|') + '\r\n', stderr: '', code: 0 }; },
    },
  };
  return desktop;
}

// 偽の C# のプログラム。page → host の指示を記録し、Recorder.cs と同じ形の返事をする。
function fakeHost(desktop) {
  const h = { sent: [], frames: new Set(), dropped: new Set(), nextFrame: 1, nextReq: 1000000, uiaFocus: null, alive: true };
  h.frame = (x = 0, y = 0) => {
    const id = h.nextFrame++;
    h.frames.add(id);
    return { id, w: 1920, h: 1080, ox: 0, oy: 0, scale: 1, age: x === 0 && y === 0 ? -1 : 40 };
  };
  h.spawn = (ctx) => {
    h.ctx = ctx;
    return {
      send(cmd) {
        h.sent.push(cmd);
        if (cmd.cmd === 'save') {
          setTimeout(async () => {
            if (!h.frames.has(cmd.frame) || h.dropped.has(cmd.frame)) {
              ctx.onMessage({ ev: 'saved', req: cmd.req, ok: false, error: 'frame not found' });
              return;
            }
            await desktop.fs.writeFile(cmd.path, PNG);
            if (cmd.zoom) await desktop.fs.writeFile(cmd.zoom.path, PNG);
            ctx.onMessage({ ev: 'saved', req: cmd.req, ok: true, zoom: !!cmd.zoom });
          }, 1);
        } else if (cmd.cmd === 'drop') {
          h.dropped.add(cmd.frame);
        } else if (cmd.cmd === 'grab') {
          setTimeout(() => ctx.onMessage({ ev: 'grabbed', req: cmd.req, frame: h.frame(cmd.x, cmd.y) }), 1);
        } else if (cmd.cmd === 'uiaFocus') {
          setTimeout(() => ctx.onMessage({ ev: 'uia', req: cmd.req, ...(h.uiaFocus || { ok: false }) }), 1);
        } else if (cmd.cmd === 'exit') {
          h.alive = false;
          setTimeout(() => ctx.onExit(0, null), 1);
        }
      },
      kill() { h.alive = false; },
    };
  };
  h.emit = (msg) => h.ctx.onMessage(msg);
  h.ready = () => h.emit({ ev: 'ready', pictures: WIN_HOME + '\\Pictures', dpiAware: true, pid: 1, appData: WIN_HOME + '\\AppData\\Roaming\\', window: h.window || 'none' });
  h.uia = (req, o) => h.emit({ ev: 'uia', req, ok: true, controlType: 50000, localizedType: '', className: '', frameworkId: 'Win32', windowTitle: 'メモ帳', appName: 'notepad.exe', elapsedMs: 3, error: '', ...o });
  // クリック（押す → UIA の返事 → 離す）
  h.click = (x, y, o = {}) => {
    const req = h.nextReq++;
    h.emit({ ev: 'down', button: o.button || 1, x, y, clicks: o.clicks || 1, own: !!o.own, frame: o.own ? null : h.frame(x, y), uiaReq: o.own ? null : req });
    if (!o.own && o.uia !== null) h.uia(req, o.uia || { name: '保存', controlTypeName: 'Button', rect: [x - 30, y - 10, 60, 20] });
    h.emit({ ev: 'up', button: o.button || 1, x: o.upX != null ? o.upX : x, y: o.upY != null ? o.upY : y, clicks: o.clicks || 1, own: !!o.own, frame: o.upFrame ? h.frame() : null, uiaReq: o.upUiaReq != null ? o.upUiaReq : null });
  };
  h.key = (scan, o = {}) => h.emit({
    ev: 'key', vk: o.vk || 0, scan, ext: !!o.ext, ctrl: !!o.ctrl, alt: !!o.alt, shift: !!o.shift, win: false,
    own: !!o.own, x: 500, y: 400, frame: o.frame ? h.frame(500, 400) : null, inputWait: o.inputWait == null ? null : o.inputWait,
  });
  // 入力の画像（C# が確定の後に送る 1 枚。src: 'input'、age は確定より後なので負）
  h.inputFrame = (req, o = {}) => {
    const fr = o.none ? null : { ...h.frame(), age: o.age != null ? o.age : -60, ...(o.preclick ? { age: 30 } : { src: 'input' }) };
    h.emit({ ev: 'inputFrame', req, frame: fr });
    return fr;
  };
  return h;
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-rec-'));
  const desktop = fakeDesktop(root);
  const host = fakeHost(desktop);
  let t = Date.parse('2026-12-17T10:00:00Z');
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const notices = [];
  const preparing = [];
  const shown = []; // 準備を始めた時に渡した「前に窓が表示されたか」と、窓が表示された知らせ
  const appData = [];
  const compiling = [];
  const open = () => createRecorder({
    desktop, sep: '\\', userDataDir: WIN_HOME + '\\AppData\\Roaming\\CheckListMaker', homeDir: WIN_HOME,
    csSource: '// cs', notify: (s) => notices.push(s), onPreparing: (on, w) => { preparing.push(on); if (on) shown.push(w); }, onShownWindow: () => shown.push('今回'), onAppData: (p) => appData.push(p), onCompiling: () => compiling.push(1), spawnHost: host.spawn, now: clock.now,
  });
  const api = open();
  const states = [];
  const done = [];
  api.onState((d) => states.push(d));
  api.onDone((d) => done.push(d));
  return { root, desktop, host, clock, api, open, states, done, notices, preparing, shown, appData, compiling };
}

const tick = () => new Promise((r) => setTimeout(r, 15));
async function settle(api) {
  for (let i = 0; i < 5; i++) {
    await tick();
    await api.__idle();
  }
}
// 終了・閉じる時の知らせ（onDone）は、セッションのファイルを書き終えてから届く。この書き込みは
// __idle の待ちに入らないため、決まった時間だけ待つと、遅いマシン（CI）では知らせが届く前に確かめてしまう。
// 知らせが n 件届くまで待つ（届かない時は 5 秒で打ち切り、続く assert で失敗させる）。
async function settleDone(api, done, n = 1) {
  await settle(api);
  const end = Date.now() + 5000;
  while (done.length < n && Date.now() < end) await tick();
}
function readSidecars(dir) {
  return fs.readdirSync(dir).filter((n) => /^\d{3}\.json$/.test(n)).sort().map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
}

test('録画ガジェットを開き、クリック・ダブルクリック・右クリック・入力・キー操作・ドラッグ・1枚撮影を手順として残す', async () => {
  const { desktop, host, clock, api, states, done } = setup();
  await api.startRecording('経費 精算/手順');
  assert.equal(host.ctx.workDir, WIN_HOME + '\\AppData\\Roaming\\CheckListMaker\\claude-recorder');
  assert.equal(states.at(-1).active, true);
  host.ready();
  const init = host.sent.find((c) => c.cmd === 'init');
  assert.equal(init.name, '経費_精算_手順');
  assert.equal(init.labels.mode_ready, '録画準備');
  assert.equal(desktop.calls.hide, 1, '本体の窓を最小化する');

  // 録画開始
  host.emit({ ev: 'button', id: 'toggle' });
  assert.deepEqual(host.sent.filter((c) => c.cmd === 'record').at(-1), { cmd: 'record', on: true });
  assert.equal(states.at(-1).recording, true);
  await settle(api);

  // 1) ボタンのクリック → 2) 同じ所をすぐもう一度（ダブルクリックへ昇格）
  host.click(300, 200);
  await settle(api);
  clock.advance(100);
  host.emit({ ev: 'down', button: 1, x: 301, y: 200, clicks: 2, own: false, frame: host.frame(), uiaReq: 999 });
  host.emit({ ev: 'up', button: 1, x: 301, y: 200, clicks: 2, own: false, frame: null, uiaReq: null });
  await settle(api);
  clock.advance(1000);
  // 3) 右クリック
  host.click(800, 600, { button: 2, uia: { name: 'ファイル', controlTypeName: 'ListItem', rect: [700, 590, 200, 20] } });
  await settle(api);
  clock.advance(1000);
  // 4) 文字入力（A）→ Tab で確定
  host.uiaFocus = { ok: true, name: '件名', controlTypeName: 'Edit', rect: [100, 100, 300, 24], windowTitle: 'メモ帳', appName: 'notepad.exe' };
  host.key(0x1e);
  host.key(0x30);
  host.key(0x0f, { frame: true });
  await settle(api);
  clock.advance(1000);
  // 5) Ctrl+S
  host.key(0x1f, { ctrl: true, frame: true });
  await settle(api);
  clock.advance(1000);
  // 6) Enter 単独
  host.key(0x1c, { frame: true });
  await settle(api);
  clock.advance(1000);
  // 7) ドラッグ（記録を ON にしてから）
  host.emit({ ev: 'button', id: 'drag', on: true });
  host.click(100, 100, { upX: 400, upY: 300, upFrame: true, uia: { name: 'a.txt', controlTypeName: 'ListItem', rect: [80, 90, 60, 20] }, upUiaReq: 555 });
  host.uia(555, { name: 'ごみ箱', controlTypeName: 'ListItem', rect: [380, 280, 60, 40] });
  await settle(api);
  clock.advance(1000);
  // 8) 自分の窓（録画ガジェット）のクリックは撮らない
  host.click(1500, 50, { own: true });
  await settle(api);
  // 9) 1枚撮影（F9）
  host.emit({ ev: 'button', id: 'snap', key: true });
  await settle(api);
  assert.ok(host.sent.some((c) => c.cmd === 'flash'), '撮れた時はボタンを光らせる');
  clock.advance(100);
  host.emit({ ev: 'button', id: 'snap', key: true }); // 押しっぱなし（400ms 以内）は間引く
  await settle(api);

  // 取り込みへ進む
  host.emit({ ev: 'button', id: 'finish' });
  await settleDone(api, done);
  assert.equal(done.length, 1);
  assert.equal(done[0].import, true);
  assert.equal(done[0].shots, 7);
  assert.equal(desktop.calls.show, 1, '本体の窓を戻す');
  assert.ok(host.sent.some((c) => c.cmd === 'exit'));
  assert.equal(states.at(-1).active, false);

  const dir = desktop.real(done[0].dir);
  assert.match(done[0].dir, /^C:\\Users\\u\\Pictures\\CheckListMaker\\経費_精算_手順_\d{8}_\d{6}$/);
  const sc = readSidecars(dir);
  assert.deepEqual(sc.map((s) => s.kind), ['click', 'click', 'input', 'key', 'key', 'drag', 'snap']);
  assert.equal(sc[0].text, '「保存」をダブルクリック');
  assert.equal(sc[0].click.clicks, 2);
  assert.equal(sc[0].marker.shape, 'rect');
  assert.equal(sc[0].zoom.image, '001z.png');
  assert.equal(sc[0].zoom.source, 'element');
  assert.equal(sc[0].capture.source, 'preclick');
  assert.equal(sc[0].capture.ageMs, 40, 'C# が撮り置いた画面からの経過時間');
  assert.equal(sc[0].version, 5);
  assert.equal(sc[1].text, '「ファイル」を右クリック');
  assert.equal(sc[2].text, '「件名」欄に入力');
  assert.deepEqual(sc[2].keys, { type: 'input', enter: false });
  assert.equal(sc[3].text, 'Ctrl+S で保存');
  assert.equal(sc[4].text, 'Enter キーを押す');
  assert.equal(sc[4].keys.combo, 'Enter');
  assert.equal(sc[5].text, '「a.txt」から「ごみ箱」へドラッグ');
  assert.equal(sc[5].drag.endImage, '006e.png');
  assert.ok(fs.existsSync(path.join(dir, '006e.png')));
  assert.equal(sc[6].kind, 'snap');
  assert.equal(sc[6].text, '');
  assert.equal(sc.length, 7, '自分の窓のクリックと、間引いた 1 枚撮影は残さない');

  // デスクトップ版の session.js で読める（取り込みの画面がそのまま動く）
  const read = session.readSession(dir);
  assert.equal(read.info.endedAt != null, true);
  assert.equal(read.info.shots, 7);
  assert.deepEqual(read.steps.map((s) => s.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(read.steps[0].zoomImage, '001z.png');
  assert.equal(read.steps[5].drag.endImage, '006e.png');

  // C# に渡した 1 枚は、すべて捨てる指示を出している（使い終わった画面を C# が持ち続けない）
  for (const id of host.frames) assert.ok(host.dropped.has(id), `frame ${id} が捨てられていない`);

  // 保存の指示: 赤枠は角丸の半径を添える、ASCII 以外は \u にする
  const save = host.sent.find((c) => c.cmd === 'save');
  assert.equal(save.marker.corner, 6);
  assert.ok(/^[\x00-\x7e]*$/.test(asciiJson(save)));
});

test('入力の画像の時機: C# が後から送る 1 枚（inputWait → inputFrame）を入力の画像にする', async () => {
  const { desktop, host, clock, api, done } = setup();
  await api.startRecording('入力');
  host.ready();
  host.emit({ ev: 'button', id: 'toggle' });
  await settle(api);
  host.uiaFocus = { ok: true, name: '件名', controlTypeName: 'Edit', rect: [100, 100, 300, 24], windowTitle: 'メモ帳', appName: 'notepad.exe' };

  // 1) Enter で確定。C# が待ち、後から最後の字が写った 1 枚を送る
  host.key(0x1e);
  host.key(0x30);
  host.key(0x1c, { frame: true, inputWait: 2000001 });
  const given1 = host.nextFrame - 1;
  await tick();
  const later1 = host.inputFrame(2000001, { age: -60 });
  await settle(api);
  clock.advance(1000);
  // 2) Tab で確定。後から届いた知らせに画像が無い（待ちきれなかった・録画を止めた）：確定の前の 1 枚
  host.key(0x1e);
  host.key(0x0f, { frame: true, inputWait: 2000002 });
  const given2 = host.nextFrame - 1;
  host.inputFrame(2000002, { none: true });
  await settle(api);
  clock.advance(1000);
  // 3) クリックで確定。C# が待たない時（inputWait なし）は今までどおりクリックの前の 1 枚
  host.key(0x1e);
  host.click(300, 200);
  await settle(api);
  clock.advance(1000);
  // 4) 待っていない番号の 1 枚は捨てる
  const stray = host.inputFrame(2000999);
  await settle(api);

  host.emit({ ev: 'button', id: 'finish' });
  await settleDone(api, done);
  const sc = readSidecars(desktop.real(done[0].dir));
  assert.deepEqual(sc.map((x) => x.kind), ['input', 'input', 'input', 'click']);
  assert.deepEqual(sc[0].capture, { source: 'input', ageMs: -60 });
  assert.deepEqual(sc[0].keys, { type: 'input', enter: true });
  assert.ok(host.sent.some((c) => c.cmd === 'save' && c.frame === later1.id), '後から届いた 1 枚を保存する');
  assert.ok(!host.sent.some((c) => c.cmd === 'save' && c.frame === given1), '確定の前の 1 枚は保存しない');
  assert.deepEqual(sc[1].capture, { source: 'preclick', ageMs: 40 });
  assert.ok(host.sent.some((c) => c.cmd === 'save' && c.frame === given2));
  assert.equal(sc[2].capture.source, 'preclick');
  assert.ok(host.dropped.has(stray.id));
  for (const id of host.frames) assert.ok(host.dropped.has(id), `frame ${id} が捨てられていない`);
});

test('入力の画像の時機: 後から送る 1 枚が届かない時は、1.5 秒で確定の前の 1 枚を使う', async () => {
  const { desktop, host, api, done } = setup();
  await api.startRecording('入力');
  host.ready();
  host.emit({ ev: 'button', id: 'toggle' });
  await settle(api);
  host.uiaFocus = { ok: true, name: '件名', controlTypeName: 'Edit', rect: [100, 100, 300, 24], windowTitle: 'メモ帳', appName: 'notepad.exe' };
  host.key(0x1e);
  host.key(0x1c, { frame: true, inputWait: 2000005 });
  await new Promise((r) => setTimeout(r, 1700));
  await settle(api);
  const late = host.inputFrame(2000005); // 待ちきった後に届いた 1 枚は捨てる
  await settle(api);
  host.emit({ ev: 'button', id: 'finish' });
  await settleDone(api, done);
  const sc = readSidecars(desktop.real(done[0].dir));
  assert.equal(sc.length, 1);
  assert.deepEqual(sc[0].capture, { source: 'preclick', ageMs: 40 });
  assert.ok(host.dropped.has(late.id));
});

test('取り込みの画面: 一覧・読み込み・画像・取り込み済み・フォルダを開く', async () => {
  const { desktop, host, api, done } = setup();
  await api.startRecording('手順');
  host.ready();
  host.emit({ ev: 'button', id: 'toggle' });
  await settle(api);
  host.click(10, 10);
  await settle(api);
  host.emit({ ev: 'button', id: 'finish' });
  await settleDone(api, done);
  const dir = done[0].dir;
  const list = await api.listSessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].dir, dir);
  assert.equal(list[0].shots, 1);
  const data = await api.loadSession(dir);
  assert.equal(data.steps.length, 1);
  assert.equal(data.steps[0].text, '「保存」ボタンをクリック');
  assert.match(await api.readImage(dir, '001.png'), /^data:image\/png;base64,iVBOR/);
  assert.equal(await api.readImage(dir, '../x.png'), null, 'セッションの画像以外は読まない');
  assert.equal(await api.loadSession(WIN_HOME + '\\Documents\\x'), null, 'ピクチャの CheckListMaker の直下以外は読まない');
  assert.equal(await api.markImported(dir), true);
  assert.ok((await api.listSessions())[0].importedAt);
  await api.openShotsDir(dir);
  assert.equal(desktop.calls.opened.at(-1), dir);
});

test('✕ の確認: 撮った画像がある時は窓で聞き、「取り込まずに閉じる」で取り込みの画面を開かない', async () => {
  const { host, api, done } = setup();
  await api.startRecording('手順');
  host.ready();
  host.emit({ ev: 'button', id: 'snap' });
  await settle(api);
  host.emit({ ev: 'button', id: 'close' });
  const ask = host.sent.find((c) => c.cmd === 'confirm');
  assert.equal(ask.message, '撮った画像が 1 枚あります。取り込みますか？');
  assert.deepEqual(ask.buttons, ['取り込む', '取り込まずに閉じる', 'やめる']);
  host.emit({ ev: 'confirm', answer: 2 }); // やめる
  await settle(api);
  assert.equal(done.length, 0);
  host.emit({ ev: 'button', id: 'close' });
  host.emit({ ev: 'confirm', answer: 1 });
  await settleDone(api, done);
  assert.equal(done.length, 1);
  assert.equal(done[0].import, false);
  assert.equal(done[0].shots, 1);
});

test('何も撮らずに閉じた時は、空のセッションフォルダを残さない', async () => {
  const { desktop, host, api, done } = setup();
  await api.startRecording('手順');
  host.ready();
  host.emit({ ev: 'button', id: 'toggle' });
  await settle(api);
  host.emit({ ev: 'button', id: 'close' });
  await settleDone(api, done);
  assert.deepEqual(done, [{ dir: null, shots: 0, import: false }]);
  assert.deepEqual(fs.readdirSync(desktop.real(WIN_HOME + '\\Pictures\\CheckListMaker')), []);
});

test('保存先: PowerShell を別に起動して調べるのは、覚えていない時の 1 回だけ。録画ガジェットを開いた時は、その返事を覚える', async () => {
  const file = WIN_HOME + '\\AppData\\Roaming\\CheckListMaker\\gadget-settings.json';
  const saved = (d) => JSON.parse(fs.readFileSync(d.real(file), 'utf8'));
  const a = setup();
  await tick();
  assert.deepEqual(a.desktop.calls.exec, [], '画面を開いただけでは、起動しない');
  a.desktop.pictures = WIN_HOME + '\\OneDrive\\画像';
  await Promise.all([a.api.listSessions(), a.api.listSessions()]); // ［画像インポート］を続けて押した時
  await settle(a.api);
  assert.equal(a.desktop.calls.exec.length, 1);
  assert.match(a.desktop.calls.exec[0], / -WindowStyle Hidden /);
  assert.equal(saved(a.desktop).picturesDir, a.desktop.pictures);
  assert.deepEqual(a.appData, [WIN_HOME + '\\AppData\\Roaming'], '本物の %APPDATA% も知らせる');
  await fs.promises.mkdir(a.desktop.real(a.desktop.pictures), { recursive: true });
  await a.open().listSessions(); // 画面を開き直した時
  assert.equal(a.desktop.calls.exec.length, 1, '覚えた場所を使う');
  fs.rmSync(a.desktop.real(a.desktop.pictures), { recursive: true });
  await a.open().listSessions();
  assert.equal(a.desktop.calls.exec.length, 2, '覚えた場所がなくなった時は、調べ直す');

  // 録画ガジェットを開いた時
  const b = setup();
  await b.api.startRecording('手順');
  await settle(b.api);
  b.host.ready();
  await settle(b.api);
  await fs.promises.mkdir(b.desktop.real(WIN_HOME + '\\Pictures'), { recursive: true });
  await b.api.listSessions();
  await b.open().listSessions();
  assert.deepEqual(b.desktop.calls.exec, []);
  // 読めない設定のファイル（書いている途中・壊れた時）は、自動では書き換えない
  fs.writeFileSync(b.desktop.real(file), '{"alwaysOnTop": fal');
  b.host.ready();
  await settle(b.api);
  assert.equal(fs.readFileSync(b.desktop.real(file), 'utf8'), '{"alwaysOnTop": fal');
});

test('窓の知らせ: PowerShell の窓が表示された時だけ知らせ、画面を開き直した後も、次の準備の間に知らせる', async () => {
  const { host, api, open, shown, appData } = setup();
  const once = async (a) => {
    await a.startRecording('手順');
    await settle(a);
    host.ready();
    host.emit({ ev: 'button', id: 'close' });
    await settle(a);
  };
  for (const w of ['none', 'hidden']) { host.window = w; await once(api); }
  assert.deepEqual(shown, [false, false]);
  assert.deepEqual(appData, [WIN_HOME + '\\AppData\\Roaming', WIN_HOME + '\\AppData\\Roaming']);
  host.window = 'window';
  await once(api);
  assert.deepEqual(shown.splice(0), [false, false, false, '今回']);
  const again = open();
  await tick();
  await once(again);
  assert.deepEqual(shown.splice(0), [true, '今回']);
  host.window = 'none'; // アプリの更新などで、窓を隠すようになった時
  await once(again);
  await once(again);
  assert.deepEqual(shown, [true, false]);
});

test('準備の間の通知: 起動した時に始め、録画ガジェットを表示した時と、失敗した時に終える', async () => {
  const { host, api, preparing, notices } = setup();
  await api.startRecording('手順');
  assert.deepEqual(preparing, [true]);
  await api.startRecording('手順'); // もう一度押した時
  assert.deepEqual(preparing, [true]);
  host.ready();
  assert.deepEqual(preparing, [true, false]);
  host.emit({ ev: 'button', id: 'close' });
  await settle(api);
  assert.deepEqual(preparing, [true, false]);
  await api.startRecording('手順');
  host.emit({ ev: 'fatal', b64: Buffer.from('誤り').toString('base64') });
  assert.deepEqual(preparing, [true, false, true, false]);
  assert.equal(notices.length, 1);
});

test('常に手前に表示する: 既定はオン。外すと gadget-settings.json に覚え、次に開く時はその状態で開く', async () => {
  const { desktop, host, api } = setup();
  const file = WIN_HOME + '\\AppData\\Roaming\\CheckListMaker\\gadget-settings.json';
  await api.startRecording('手順');
  await settle(api);
  host.ready();
  const init1 = host.sent.find((c) => c.cmd === 'init');
  assert.equal(init1.onTop, true, '設定のファイルがない時は、手前に表示する');
  assert.equal(init1.labels.ontop, '常に手前に表示する');
  assert.equal(init1.labels.title, '録画ガジェット');
  host.emit({ ev: 'button', id: 'ontop', on: false });
  await settle(api);
  assert.deepEqual(JSON.parse(fs.readFileSync(desktop.real(file), 'utf8')), { picturesDir: WIN_HOME + '\\Pictures', launchWindow: 'none', alwaysOnTop: false });
  host.emit({ ev: 'button', id: 'close' });
  await settle(api);

  // 開き直す: 前に選んだ状態（オフ）で開く
  host.sent.length = 0;
  await api.startRecording('手順');
  await settle(api);
  host.ready();
  assert.equal(host.sent.find((c) => c.cmd === 'init').onTop, false);
  host.emit({ ev: 'button', id: 'close' });
  await settle(api);

  // ほかの項目があるファイル（デスクトップ版が書いたもの）は、その項目を残して書き換える
  fs.writeFileSync(desktop.real(file), JSON.stringify({ alwaysOnTop: false, other: 1 }));
  await api.startRecording('手順');
  await settle(api);
  host.ready();
  host.emit({ ev: 'button', id: 'ontop', on: true });
  await settle(api);
  assert.deepEqual(JSON.parse(fs.readFileSync(desktop.real(file), 'utf8')), { alwaysOnTop: true, other: 1, picturesDir: WIN_HOME + '\\Pictures', launchWindow: 'none' });
  host.emit({ ev: 'button', id: 'close' });
  await settle(api);
});

test('PowerShell を起動できない時は、録画ガジェットを開かずに通知する', async () => {
  const { host, api, states, notices } = setup();
  await api.startRecording('手順');
  host.emit({ ev: 'fatal', b64: Buffer.from('Add-Type : 言語モードのため実行できません', 'utf8').toString('base64') });
  assert.equal(states.at(-1).active, false);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^キャプチャ撮影を始められませんでした。会社の設定で Windows PowerShell が使えないことがあります。（詳細: Add-Type : 言語モードのため実行できません）$/);
});

test('録画中にプログラムが終わった時は、セッションを確定して通知する', async () => {
  const { host, api, done, notices, desktop } = setup();
  await api.startRecording('手順');
  host.ready();
  host.emit({ ev: 'button', id: 'toggle' });
  await settle(api);
  host.click(10, 10);
  await settle(api);
  host.ctx.onExit(1, null);
  await settleDone(api, done);
  assert.equal(done.length, 1);
  assert.equal(done[0].import, false);
  assert.equal(done[0].shots, 1);
  assert.match(notices[0], /^録画ガジェットが終了しました。撮った画像（1枚）は保存しました。/);
  assert.equal(desktop.calls.show, 0, '利用者の操作でない時は、画面を手前に出さない（ほかの窓で打っている文字を奪わない）');
});

test('起動部: 保存した物を使い、なければコンパイルして動かし、失敗は fatal の行で返す', () => {
  const s = launcherScript("C:\\Users\\o'neil\\AppData\\Roaming\\CheckListMaker\\claude-recorder", '\\', '0123456789ABCDEF');
  assert.match(s, /\$d = 'C:\\Users\\o''neil\\AppData\\Roaming\\CheckListMaker\\claude-recorder\\'; \$key = '0123456789ABCDEF'/);
  assert.match(s, /Add-Type -TypeDefinition \$src -Language CSharp -ReferencedAssemblies \$refs/);
  assert.match(s, /"ev":"fatal","b64":"/);
  assert.doesNotMatch(s, /New-Object|Import-Module/, '速い道では、部品の読み込みが増えるコマンドを使わない');
  // cmd.exe を通して起動された時も、命令の長さの上限（8191 字）に収まる
  assert.ok(Math.ceil(s.length * 2 / 3) * 4 + 120 < 8191, `${s.length} 字`);
  const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$null'], { encoding: 'utf8' });
  if (pwsh.error) return; // pwsh が無い環境では文法の確認を省く
  const parse = spawnSync('pwsh', ['-NoProfile', '-Command',
    '$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); $e.Count'],
  { input: s, encoding: 'utf8' });
  assert.equal(parse.stdout.trim(), '0', parse.stdout + parse.stderr);
});

// 起動部を、本物の PowerShell 7 で動かす。録画のプログラムの代わりに、起動部から受け取った値を返すだけの物を使う。
// PowerShell 7 には、保存用のコンパイル（CSharpCodeProvider）がないため、そこは「保存できない計算機」と同じになる（Windows PowerShell 5.1 は recorder-windows.test.js）
const STUB = 'namespace ClmRecorder { public static class Program { public static void Run(string launch, string dir, string name, string file) { System.Console.WriteLine("{\\"ev\\":\\"ready\\",\\"launch\\":" + launch + ",\\"name\\":\\"" + name + "\\",\\"file\\":\\"" + System.IO.Path.GetFileName(file) + "\\"}"); } } }';
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex').slice(0, 16).toUpperCase();
function runLauncher(workDir, { source = STUB, write = null } = {}) {
  return new Promise((resolve) => {
    const got = { events: [], wrote: 0 };
    const desktop = {
      fs: { mkdir: (p, o) => fs.promises.mkdir(p, o), writeFile: async (p, d) => { got.wrote += 1; if (write) throw write; await fs.promises.writeFile(p, d); } },
      childProcess: { spawn(file, args) {
        assert.equal(file, 'powershell.exe');
        // PowerShell 7 では、文字を出力する部品（System.Console）が別のファイルにあるため、Add-Type の参照に加える
        const script = Buffer.from(args[args.length - 1], 'base64').toString('utf16le').replace("$names = @('System',", "$names = @('System.Console', 'System',");
        const c = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
        return { stdout: c.stdout, stderr: c.stderr, on: (...a) => c.on(...a), kill: async () => c.kill(), stdin: { write: async (x) => { c.stdin.write(x); } } };
      } },
    };
    spawnPowerShell({ desktop, csSource: source, csHash: sha(source), workDir, sep: path.sep, onMessage: (m) => got.events.push(m), onExit: (code, err) => { got.code = code; got.err = err; got.last = got.events[got.events.length - 1]; resolve(got); } });
  });
}
test('起動部: 壊れた物・読み込めない物・保存できない時は、必ずコンパイルに戻る。失敗を繰り返さない（pwsh と Mono がある時だけ）', async (t) => {
  if (spawnSync('pwsh', ['-NoProfile', '-Command', '$null']).error || spawnSync('mcs', ['--version']).error) { t.skip('pwsh か mcs がない'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-launch-'));
  const dir = path.join(root, "録画 o'neil"); // まだない
  const list = () => fs.readdirSync(dir).sort();
  try {
    const first = await runLauncher(dir);
    assert.deepEqual([first.events.map((x) => x.ev), first.last.launch.from, first.wrote, first.code], [['compile', 'ready'], 'addtype', 1, 0], JSON.stringify(first));
    for (const k of ['script', 'source', 'code']) assert.ok(first.last.launch[k] >= 0, k);
    const { name } = first.last;
    assert.match(name, new RegExp(`^recorder-${sha(STUB)}-[\\d.,]+$`));
    assert.deepEqual(list(), ['Recorder.cs', `${name}.skip`], '保存できなかった印を残す');
    // 印がある間は、保存した物があっても使わず、これまでどおりに動く。7 日たつと、もう一度試す
    fs.writeFileSync(path.join(root, 'a.cs'), STUB);
    execFileSync('mcs', ['-target:library', '-out:' + path.join(root, 'a.dll'), path.join(root, 'a.cs')]);
    const dll = fs.readFileSync(path.join(root, 'a.dll'));
    const good = `${name}-${sha(dll)}.dll`;
    fs.writeFileSync(path.join(dir, good), dll);
    assert.equal((await runLauncher(dir)).last.launch.from, 'addtype');
    const old = Date.now() / 1000 - 8 * 86400;
    fs.utimesSync(path.join(dir, `${name}.skip`), old, old);
    const saved = await runLauncher(dir);
    assert.deepEqual([saved.events.map((x) => x.ev), saved.last.launch.from, saved.last.file, saved.wrote], [['ready'], 'saved', good, 0], 'コンパイルもソースの書き出しもしない');
    fs.rmSync(path.join(dir, `${name}.skip`));
    // 途中までの物・名前と中身が違う物は、読み込まない
    fs.writeFileSync(path.join(dir, good), dll.subarray(0, dll.length / 2));
    const broken = await runLauncher(dir);
    assert.deepEqual([broken.events.map((x) => x.ev), broken.last.launch.from], [['compile', 'ready'], 'addtype']);
    for (const f of list()) if (f !== 'Recorder.cs') fs.rmSync(path.join(dir, f));
    fs.writeFileSync(path.join(dir, `${name}-${sha('別の物')}.dll`), dll);
    assert.equal((await runLauncher(dir)).last.launch.from, 'addtype', '読み込める物でも、名前と違えば使わない');
    // 中身は書いた時のままでも、読み込めない物（会社の設定で止められた時と同じ）
    for (const f of list()) if (f !== 'Recorder.cs') fs.rmSync(path.join(dir, f));
    fs.writeFileSync(path.join(dir, `${name}-${sha('junk')}.dll`), 'junk');
    assert.equal((await runLauncher(dir)).last.launch.from, 'addtype');
    assert.ok(list().includes(`${name}.skip`));
    // Recorder.cs が変わった時は、前の物を使わない
    const next = await runLauncher(dir, { source: `${STUB} // 2` });
    assert.notEqual(next.last.name, name);
    assert.equal(next.last.launch.from, 'addtype');
    // ソースを書き出せない時・C# の誤りは、理由を返して終わる
    const denied = await runLauncher(dir, { source: `${STUB} // 3`, write: new Error('EACCES') });
    assert.equal(denied.err.message, 'EACCES');
    const wrong = await runLauncher(dir, { source: 'x' });
    assert.equal(wrong.last.ev, 'fatal');
    assert.equal(wrong.code, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('準備の間の通知: コンパイルから始める時だけ、数秒かかることを知らせる', async () => {
  const { host, api, compiling } = setup();
  await api.startRecording('手順');
  host.ready();
  assert.equal(compiling.length, 0);
  host.emit({ ev: 'button', id: 'close' });
  await settle(api);
  await api.startRecording('手順');
  host.emit({ ev: 'compile' });
  assert.equal(compiling.length, 1);
  host.emit({ ev: 'fatal', b64: '' }); // 起動の時間切れのタイマーを残さない
});

test('Recorder.cs: 使わなくなった保存物だけを片付ける（Mono がある時だけ）', (t) => {
  const exe = compileSelfTest();
  if (!exe) { t.skip('mcs がない'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-clean-'));
  const put = (n, days = 0) => { fs.writeFileSync(path.join(dir, n), 'x'); const at = Date.now() / 1000 - days * 86400; fs.utimesSync(path.join(dir, n), at, at); };
  for (const n of ['Recorder.cs', 'recorder-A-4.8-1.dll', 'recorder-A-4.8-2.dll', 'recorder-B-4.8-1.dll', 'recorder-A-4.8.skip', 'recorder-B-4.8.skip', 'build-1.dll', 'ほかのファイル.dll']) put(n);
  put('build-2.dll', 2);
  const clean = (d, keep) => execFileSync('mono', [exe, 'clean', d, 'recorder-A-4.8', keep], { encoding: 'utf8', timeout: 60000 });
  clean(dir, path.join(dir, 'recorder-A-4.8-1.dll'));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Recorder.cs', 'build-1.dll', 'recorder-A-4.8-1.dll', 'recorder-A-4.8.skip', 'ほかのファイル.dll']);
  clean(path.join(dir, 'none'), ''); // フォルダがない時も、誤りにしない
  fs.rmSync(dir, { recursive: true, force: true });
});

// Recorder.cs を Mono でコンパイルする（mcs がない時は null）。1 回だけ作って使い回す。
let selftestExe;
function compileSelfTest() {
  if (selftestExe !== undefined) return selftestExe;
  const mcs = spawnSync('mcs', ['--version'], { encoding: 'utf8' });
  if (mcs.error) { selftestExe = null; return null; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-cs-'));
  const fx = path.join(ROOT, 'test', 'fixtures', 'recorder');
  execFileSync('mcs', ['-langversion:5', '-target:library', '-out:' + path.join(work, 'UIAutomationClient.dll'), '-r:WindowsBase', path.join(fx, 'UiaStub.cs')]);
  // -noconfig: 初めから付く参照を使わず、起動部と同じ参照だけで通ることも確かめる
  execFileSync('mcs', ['-noconfig', '-langversion:5', '-warnaserror+', '-nowarn:618', '-out:' + path.join(work, 'selftest.exe'),
    '-r:System', '-r:System.Core', '-r:System.Windows.Forms', '-r:System.Drawing', '-r:System.Web.Extensions', '-r:WindowsBase', '-r:' + path.join(work, 'UIAutomationClient.dll'),
    path.join(ROOT, 'artifact', 'src', 'recorder', 'Recorder.cs'), path.join(fx, 'SelfTestMain.cs')]);
  selftestExe = path.join(work, 'selftest.exe');
  return selftestExe;
}

test('Recorder.cs: 入力の画像の時機の判定（キーの分類・選び方の表）が、ページ（keys.js）・デスクトップ版（preclick-frames.js）と同じ（Mono がある時だけ）', (t) => {
  const exe = compileSelfTest();
  if (!exe) { t.skip('mcs がない'); return; }
  const { classifyKeydown, keycodeFromScan } = require('../keys');
  const { planInputShot, newInputBurst } = require('../preclick-frames');
  // キーの分類：すべてのスキャンコード（拡張・修飾キーの有無）と、スキャンコードが 0 の時の仮想キー
  const lines = execFileSync('mono', [exe, 'keys'], { encoding: 'utf8', timeout: 60000 }).trim().split('\n');
  assert.ok(lines.length > 1000);
  for (const line of lines) {
    const [scan, ext, vk, m, kind] = line.trim().split(' ');
    const ke = { keycode: keycodeFromScan(Number(scan), ext === '1', Number(vk)), ctrlKey: m === '1', altKey: m === '2', metaKey: m === '3', shiftKey: false };
    assert.equal(kind, classifyKeydown(ke).type, line);
  }
  // 選び方の表：乱数の場面 2000 件（ティックが一周をまたぐ場面を含む）
  let seed = 12345;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; }; // 下の桁は短い周期で繰り返すため、上の桁を使う
  const cases = [];
  for (let i = 0; i < 2000; i++) {
    const t1 = (i % 4 === 0 ? 0xffffff00 + rnd(200) : rnd(100000)) >>> 0;
    const tk = (t1 + rnd(800)) >>> 0;
    const te = (tk + rnd(400)) >>> 0;
    const now = (te + rnd(700)) >>> 0;
    const hasBase = rnd(5) !== 0;
    const lag = rnd(3) === 0 ? -1 : rnd(500);
    const gaveUp = rnd(10) === 0;
    cases.push({ t1, tk, hasBase, lag, gaveUp, te, now });
  }
  const input = cases.map((c) => [c.t1, c.tk, c.hasBase ? 1 : 0, c.lag, c.gaveUp ? 1 : 0, c.te, c.now].join(' ')).join('\n') + '\n';
  const out = execFileSync('mono', [exe, 'plan'], { input, encoding: 'utf8', timeout: 60000 }).trim().split('\n');
  assert.equal(out.length, cases.length);
  const KIND = { pick: '0', wait: '1', after: '2' };
  cases.forEach((c, i) => {
    const b = newInputBurst(c.t1, c.hasBase ? { start: 0, end: 0, rect: { x: 0, y: 0, w: 1, h: 1 } } : null);
    b.tk = c.tk;
    b.lag = c.lag < 0 ? null : c.lag;
    b.gaveUp = c.gaveUp;
    const p = planInputShot(b, c.te, c.now);
    const [kind, at] = out[i].split(' ');
    assert.equal(kind, KIND[p.kind], JSON.stringify(c));
    if (p.kind === 'after') assert.equal(Number(at), p.at, JSON.stringify(c));
  });
});

// 本物の監視はせず、Windows の関数を偽物（HookFake.c）に替えて、監視の付け外しだけを確かめる。csSource を書き換えて、壊した版も動かせる
function driveHooks(csSource) {
  const exe = compileSelfTest();
  if (!exe || spawnSync('gcc', ['--version']).error) return null;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-hook-'));
  const fx = path.join(ROOT, 'test', 'fixtures', 'recorder');
  const at = (f) => path.join(work, f);
  fs.copyFileSync(path.join(path.dirname(exe), 'UIAutomationClient.dll'), at('UIAutomationClient.dll'));
  fs.writeFileSync(at('Recorder.cs'), csSource);
  execFileSync('gcc', ['-shared', '-fPIC', '-pthread', '-w', '-o', at('libfake.so'), path.join(fx, 'HookFake.c')]);
  execFileSync('mcs', ['-langversion:5', '-nowarn:618', '-out:' + at('drive.exe'), '-main:HookDrive', '-r:System.Windows.Forms', '-r:System.Drawing',
    '-r:System.Web.Extensions', '-r:WindowsBase', '-r:' + at('UIAutomationClient.dll'), at('Recorder.cs'), path.join(fx, 'HookDrive.cs')]);
  fs.writeFileSync(at('drive.exe.config'), `<configuration>${['user32.dll', 'kernel32.dll', 'fake'].map((d) => `<dllmap dll="${d}" target="${at('libfake.so')}"/>`).join('')}</configuration>`);
  const out = execFileSync('mono', [at('drive.exe')], { encoding: 'utf8', timeout: 60000 });
  fs.rmSync(work, { recursive: true, force: true });
  return out;
}
const RECORDER_CS = path.join(ROOT, 'artifact', 'src', 'recorder', 'Recorder.cs');

test('Recorder.cs: キーの監視は録画している間だけで、F9 はホットキーで受け取る。ページの合図が 3 分途切れたら、監視も F9 も手放す（Mono と gcc がある時だけ）', (t) => {
  const src = fs.readFileSync(RECORDER_CS, 'utf8');
  const out = driveHooks(src);
  if (out == null) { t.skip('mcs か gcc がない'); return; }
  const said = Object.fromEntries([...out.matchAll(/^# (\w+) A=(-?\d+) F9=(-?\d+)/gm)].map((m) => [m[1], `${m[2]},${m[3]}`]));
  // -1: 監視していない、77: 監視しているが、キーはそのまま次のアプリへ渡す
  assert.deepEqual(said, { open: '-1,-1', recording: '77,77', quiet170: '77,77', quiet190: '-1,-1', heard: '77,77', paused: '-1,-1', gone: '-1,-1' });
  assert.equal(out.match(/"id":"snap"/g).length, 2, 'F9 は、録画していない間も録画している間も 1 枚撮影になる');
  assert.equal(out.match(/HOTKEY\+/g).length, out.match(/HOTKEY-/g).length, 'F9 の登録を残さない');
  assert.equal(out.match(/HOOK\+ key/g).length, out.match(/HOOK- key/g).length, 'キーの監視を残さない');
  assert.doesNotMatch(out, /"ev":"key"[^\n]*"vk":120/, 'F9 を記録しない');
  // 壊した版（一時停止しても監視を外さない）は、同じ確認で見つかる
  const broken = src.replace('if (!recording) Unhook(); continue;', 'continue;');
  assert.notEqual(broken, src);
  assert.match(driveHooks(broken), /^# paused A=77/m);
});

test('録画ガジェットは、利用者の操作でない時に、ほかの窓から入力先を奪わない', async () => {
  const src = fs.readFileSync(RECORDER_CS, 'utf8');
  assert.match(src, /override bool ShowWithoutActivation \{ get \{ return true; \} \}/);
  assert.equal(src.match(/\.Activate\(\)/g).length, 1, '手前に出すのは、もう一度［録画］を押した時（focus の指示）だけ');
  // 準備の間に、利用者が会話欄やほかのアプリへ移った時は、画面を最小化しない
  const run = async (focused) => {
    const { host, api, desktop, root } = setup();
    global.document = { hasFocus: () => focused };
    try { await api.startRecording('手順'); host.ready(); await tick(); } finally { delete global.document; }
    fs.rmSync(root, { recursive: true, force: true });
    return desktop.calls.hide;
  };
  assert.equal(await run(true), 1);
  assert.equal(await run(false), 0);
});

test('録画ガジェットが開いている間は 30 秒ごとに合図を送り、F9 を登録できない時は知らせる', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { host, api } = setup();
  await api.startRecording('手順');
  host.ready();
  t.mock.timers.tick(90000);
  assert.equal(host.sent.filter((m) => m.cmd === 'alive').length, 3);
  host.emit({ ev: 'hookError', kind: 'hotkey', code: 1409 });
  assert.match(host.sent.filter((m) => m.cmd === 'warn').pop().message, /^F9 キーを使えません/);
});

test('Recorder.cs: C# 5 の文法で通り、赤枠の描き込み・拡大の切り出し・PNG の保存ができる（Mono がある時だけ）', (t) => {
  const exe = compileSelfTest();
  if (!exe) { t.skip('mcs がない'); return; }
  const out = execFileSync('mono', [exe, path.join(path.dirname(exe), 'out')], { encoding: 'utf8', timeout: 60000 });
  assert.match(out, /SELFTEST OK/);
  // C# のソースは ASCII だけ（PowerShell が読む文字コードに左右されないため）
  assert.ok(/^[\x00-\x7e]*$/.test(fs.readFileSync(path.join(ROOT, 'artifact', 'src', 'recorder', 'Recorder.cs'), 'utf8')));
});
