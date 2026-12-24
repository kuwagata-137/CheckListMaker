'use strict';
// 録画のプログラム（Recorder.cs）を本物の Windows で動かし、ほかのアプリのキー入力を妨げないことを確かめる（docs/spec-claude-edition-mcp.md 11.5）。
// キーとマウスの操作を実際に送るため、自動チェック（GitHub Actions）の Windows だけで動かす。利用者のパソコンでは、npm test で動かない。
// 手順と判定は fixtures/recorder/windows-checks.js。ここの最初の試験は、偽の Windows で、判定が不具合を見つけることを確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { runChecks, difference } = require('./fixtures/recorder/windows-checks');
const { recorderHash } = require('../tools/build-artifact');

const FX = path.join(__dirname, 'fixtures', 'recorder');
const ON_CI = process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' && process.env.CLM_WINDOWS_INPUT === '1';

// ---- 偽の Windows ------------------------------------------------------------------------
// bad: 起こす不具合。時間は、待たずに進める
function fakeWindows(bad = {}) {
  let clock = 0;
  const w = { f9: 0, hooks: 0, text: '', changes: [], focused: true, alive: new Set(), typing: false, deaf: null };
  const now = () => clock;
  const sleep = async (ms) => { clock += ms; await null; };
  const SELF = { self: true, process: 'InputWindow', title: '', cls: '', pid: 1 };
  const OTHER = { self: false, process: 'powershell', title: 'gadget', cls: 'WindowsForms10', pid: 9 };
  const steal = (x) => { w.focused = false; w.changes.push(Object.assign({ kind: 'foreground', ms: 5 }, x)); };
  // 隠さずに起動すると、しばらくほかの窓が手前に出て、その間の字を失う
  const deaf = () => { if (w.deaf === null) return false; if (clock < w.deaf) return true; w.deaf = null; w.changes.push(Object.assign({ kind: 'foreground', ms: clock }, SELF)); return false; };
  const put = (s) => { if (deaf()) return; w.text += bad.lose && w.hooks ? s.replace('d', '') : bad.swap && w.hooks ? s.replace('ab', 'ba') : s; if (w.hooks) w.recorder.push(...[...s].map(() => ({ ev: 'key' }))); };
  const calls = {
    env: () => ({ interactive: true, desktop: !bad.noDesktop }),
    front: () => { w.focused = !bad.noFront; return { ok: w.focused, foreground: OTHER, under: OTHER }; },
    type: async ({ text, loop }) => {
      if (!loop) { if (!bad.noInput) put(text); return { text, sent: text.length * 2, want: text.length * 2 }; }
      w.typing = true;
      let all = '';
      while (w.typing) { put(text); all += text; await sleep(5); }
      return { text: all, sent: 0, want: 0 };
    },
    stopTyping: () => { w.typing = false; return {}; },
    take: () => { const { text } = w; w.text = ''; return { text, maxMs: 1, avgMs: 1 }; },
    changes: () => ({ list: w.changes.splice(0), focused: w.focused, foreground: w.focused ? SELF : OTHER }),
    probe: ({ pid }) => { const ms = pid && w.hooks && !bad.noDelay ? 300 : 2; if (ms > 2 && w.hooks) w.recorder.push({ ev: 'key' }); return { keys: [ms, ms], mouse: [ms, bad.mouseOnly ? 300 : ms] }; },
    f9: () => ({ free: !w.f9, code: w.f9 ? 1409 : 0 }),
    press: ({ vk }) => { if (vk === 0x78 && w.f9) { w.recorder.push({ ev: 'button', id: 'snap' }); return { arrived: !!bad.f9Leaks }; } if (w.hooks) w.recorder.push({ ev: 'key' }); return { arrived: true }; },
    windows: ({ pid }) => ({ list: w.alive.has(pid) && !bad.noWindow ? [OTHER] : [] }),
    alive: ({ pid }) => ({ alive: w.alive.has(pid) }),
  };
  let pid = 100;
  let made = 0;
  const store = new Set();
  const good = new Set();
  let skip = false;
  const saved = {
    list: () => [...store],
    cut: (n) => { good.delete(n); },
    junk: (n) => { store.clear(); good.clear(); store.add(n); skip = true; },
    add: (n) => { store.add(n); },
    clear: () => { store.clear(); good.clear(); skip = false; },
  };
  // 起動部のまね: 使える物があれば使い、なければコンパイルして保存する
  function fromSaved() {
    if (skip) { store.clear(); return bad.usesJunk ? 'saved' : 'addtype'; }
    if (!bad.neverUses && [...store].some((n) => good.has(n) || bad.usesBroken)) return 'saved';
    made += 1;
    if (!bad.neverClean) store.clear();
    const name = `recorder-A-4.8-${made}.dll`;
    store.add(name);
    good.add(name);
    return 'compiled';
  }
  const shownBy = (hide) => { if (hide || bad.quiet) return; w.changes.push(Object.assign({ kind: 'foreground', ms: clock }, OTHER)); w.deaf = clock + 400; };
  async function once(kind, hide) {
    if (kind !== 'pdf' || bad.edgeWindow) shownBy(hide);
    await sleep(900);
    return kind === 'pdf' && bad.noPdf ? { exit: 1, error: 'Edge が見つからない' } : { exit: 0, error: '', detail: kind === 'places' ? 'C:\\A' : '' };
  }
  function launch(hide) {
    pid += 1;
    shownBy(hide);
    const me = pid;
    const events = [];
    w.recorder = events;
    const rec = { events, exited: null };
    if (bad.fatal) { events.push({ ev: 'fatal', b64: Buffer.from('コンパイルの誤り').toString('base64') }); rec.exited = { exit: 1 }; } else {
      w.alive.add(me);
      w.f9 = 1;
      if (bad.alwaysHooked) w.hooks = 1;
      if (bad.steal) steal(OTHER);
      events.push({ ev: 'ready', pid: me, dpiAware: true, appData: bad.wrongPlace ? 'C:\\B' : 'C:\\A', window: bad.noReport ? '' : hide ? 'none' : 'window', at: 900, ms: 800, launch: { from: fromSaved(), script: 200, code: 500 } });
    }
    const end = (leave) => { if (leave) return; w.alive.delete(me); w.hooks = 0; w.f9 = bad.f9Stays ? 1 : 0; rec.exited = { exit: 0 }; };
    rec.send = (o) => { if (o.cmd === 'init') events.push({ ev: 'shown', ms: 850 }); if (o.cmd === 'record') w.hooks = o.on && !bad.neverHooked ? 1 : bad.keepsHook ? w.hooks : 0; if (o.cmd === 'exit') { end(false); if (bad.stealAtExit) steal(OTHER); } };
    rec.closeStdin = () => end(bad.staysAfterStdin);
    rec.killParent = () => end(bad.staysAfterParent);
    rec.dispose = () => w.alive.delete(me);
    return rec;
  }
  return { win: { call: async (name, args = {}) => calls[name](args) }, launch, once, saved, now, sleep, log: () => {} };
}

test('録画の Windows での試験: 判定は、起動・監視・入力先・文字・F9 の不具合を見つけ、確かめられない時は合格にしない', async () => {
  const judge = async (bad) => Object.fromEntries((await runChecks(fakeWindows(bad))).map((x) => [x.id, x]));
  const states = async (bad) => Object.fromEntries(Object.values(await judge(bad)).map((x) => [x.id, x.state]));
  const good = { start: 'ok', hooks: 'ok', focus: 'ok', typing: 'ok', f9: 'ok', saved: 'ok', pdf: 'ok', shown: 'risk' };
  const usual = await judge();
  assert.deepEqual(await states(), good, '窓を隠さない時に字を失うことは、合格にも不合格にもしない');
  assert.match(usual.shown.lines[0], /^録画のプログラム: Claude のアプリが窓を隠さない時に起きる。\d+ 字のうち \d+ 字を失った。手前に出た窓: powershell（\d+ ミリ秒）$|^cmd/);
  assert.equal(usual.shown.lines.length, 3);
  assert.deepEqual(await states({ quiet: true }), Object.assign({}, good, { shown: 'ok' }), '防げた時は合格にする');
  for (const [bad, id] of [[{ alwaysHooked: true }, 'hooks'], [{ keepsHook: true }, 'hooks'], [{ neverHooked: true }, 'hooks'], [{ staysAfterStdin: true }, 'hooks'], [{ staysAfterParent: true }, 'hooks'],
    [{ steal: true }, 'focus'], [{ stealAtExit: true }, 'focus'], [{ lose: true }, 'typing'], [{ swap: true }, 'typing'], [{ f9Stays: true }, 'f9'], [{ f9Leaks: true }, 'f9'], [{ noWindow: true }, 'start'], [{ noReport: true }, 'start'], [{ wrongPlace: true }, 'start'], [{ noReport: true }, 'shown'], [{ edgeWindow: true }, 'pdf'], [{ noPdf: true }, 'pdf'],
    [{ neverUses: true }, 'saved'], [{ usesBroken: true }, 'saved'], [{ usesJunk: true }, 'saved'], [{ neverClean: true }, 'saved']]) {
    const r = await judge(bad);
    assert.equal(r[id].state, 'ng', `${JSON.stringify(bad)}: ${JSON.stringify(r[id])}`);
    assert.ok(r[id].lines[0].length > 5);
  }
  // 確かめられない時
  for (const bad of [{ noDesktop: true }, { noFront: true }, { noInput: true }]) assert.deepEqual(await states(bad), { start: 'ok', hooks: 'unverified', focus: 'unverified', typing: 'unverified', f9: 'unverified', saved: 'ok', pdf: 'unverified', shown: 'unverified' }, JSON.stringify(bad));
  const blind = await judge({ noDelay: true });
  assert.equal(blind.hooks.state, 'unverified');
  assert.match(blind.hooks.lines.join('\n'), /この計算機では、監視があるかを外から調べられない/);
  assert.equal((await states({ mouseOnly: true })).hooks, 'ok');
  const fatal = await judge({ fatal: true });
  assert.equal(fatal.start.state, 'ng');
  assert.match(fatal.start.lines[0], /コンパイルの誤り/);
  for (const id of ['hooks', 'focus', 'typing', 'f9', 'saved', 'pdf', 'shown']) assert.equal(fatal[id].state, 'unverified', id);
  assert.match(difference('abc', 'ac'), /2 字目から違う/);
  // 起動の時間の内訳。合計は、内訳の和と同じになる
  const { times } = await runChecks(fakeWindows({}));
  assert.deepEqual(times[0], { label: '1 回目（計算機を動かした直後）', from: 'コンパイルして保存する', total: 900, script: 300, source: 0, compile: 0, load: 300, window: 300, text: 50 });
  assert.equal(timeTable(times)[2], '| 1 回目（計算機を動かした直後） | コンパイルして保存する | 900 | 300 | 0 | 0 | 300 | 300 | 50 |');
});

// 起動の時間の表（job のまとめに出す）
const timeTable = (times) => ['| 起動 | 仕方 | 合計 | PowerShell が動くまで | ソースの受け取り | コンパイル | 読み込み | 窓の作成 | 文字の表示（合計の後） |', '|---|---|---|---|---|---|---|---|---|',
  ...times.map((x) => `| ${[x.label, x.from, x.total, x.script, x.source, x.compile, x.load, x.window, x.text].join(' | ')} |`)];

// ---- 本物の Windows ----------------------------------------------------------------------
const begin = Date.now();
const log = (s) => console.log(`[${((Date.now() - begin) / 1000).toFixed(1).padStart(6)} 秒] ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function lines(stream, on) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => { buf += d; for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { const s = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (s) on(s); } });
}

// 試験の窓を作り、動かす
async function openWindow(dir) {
  const exe = path.join(dir, 'InputWindow.exe');
  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  try {
    execFileSync(csc, ['/nologo', '/codepage:65001', '/target:winexe', `/out:${exe}`, '/r:System.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll', path.join(FX, 'InputWindow.cs')], { encoding: 'utf8', timeout: 60000 });
  } catch (e) { throw new Error(`試験の窓をコンパイルできない: ${e.stdout || e.message}`); }
  const p = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let seq = 0;
  let ended = '';
  const fail = (why) => { ended = why; for (const x of waiting.values()) x.no(new Error(why)); waiting.clear(); };
  p.on('error', (e) => fail(`試験の窓を動かせない: ${e.message}`));
  p.on('exit', (code) => fail(`試験の窓が終わった（終了コード ${code}）`));
  p.stdin.on('error', () => {});
  lines(p.stderr, (s) => log(`試験の窓の誤り: ${s}`));
  const wait = (id, name, ms) => new Promise((yes, no) => {
    if (ended) { no(new Error(ended)); return; }
    const timer = setTimeout(() => { waiting.delete(id); no(new Error(`試験の窓から返事がない: ${name}`)); }, ms);
    waiting.set(id, { yes: (v) => { clearTimeout(timer); yes(v); }, no: (e) => { clearTimeout(timer); no(e); } });
  });
  lines(p.stdout, (s) => {
    const o = JSON.parse(s);
    const id = o.ready ? 0 : o.id;
    const x = waiting.get(id);
    waiting.delete(id);
    if (x) { if (o.error) x.no(new Error(`試験の窓: ${o.error}`)); else x.yes(o); }
  });
  await wait(0, '表示', 20000);
  return {
    call(cmd, args = {}) { seq += 1; const r = wait(seq, cmd, args.loop ? 100000 : 20000); p.stdin.write(`${JSON.stringify(Object.assign({}, args, { id: seq, cmd }))}\n`); return r; },
    close() { p.kill(); },
  };
}

// 録画のプログラムを、間に立つプログラム（windows-host.js）から起動する。間に立つプログラムは、画面のない（コンソールのない）
// プログラムとして動かす。Claude のアプリと同じように、PowerShell が自分の窓を新しく作る状態にするためである
const openHost = (mode, workDir, hide) => spawn(process.execPath, [path.join(FX, 'windows-host.js'), mode, workDir, hide ? 'hide' : 'show'], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
function runOnce(mode, workDir, hide) {
  return new Promise((resolve) => {
    const p = openHost(mode, workDir, hide);
    const timer = setTimeout(() => { p.kill(); resolve({ exit: 1, error: '40 秒以内に終わらない' }); }, 40000);
    const done = (o) => { clearTimeout(timer); resolve(o); };
    p.on('error', (e) => done({ exit: 1, error: e.message }));
    p.on('close', (code) => done({ exit: 1, error: `返事がないまま終わった（終了コード ${code}）` }));
    lines(p.stderr, (s) => log(`間に立つプログラムの誤り: ${s}`));
    lines(p.stdout, (s) => done(JSON.parse(s)));
  });
}
function launchRecorder(workDir, hide) {
  const p = openHost('host', workDir, hide);
  const rec = { events: [], exited: null };
  p.stdin.on('error', () => {});
  p.on('error', (e) => { rec.exited = { exit: null, error: e.message }; });
  p.on('exit', (code) => { if (!rec.exited) rec.exited = { exit: null, error: `間に立つプログラムが終わった（${code}）` }; });
  lines(p.stderr, (s) => log(`間に立つプログラムの誤り: ${s}`));
  lines(p.stdout, (s) => {
    const o = JSON.parse(s);
    if (o.msg) rec.events.push(o.msg);
    else if (o.stderr) log(`録画のプログラムの誤り: ${o.stderr.trim()}`);
    else rec.exited = o;
  });
  const say = (o) => p.stdin.write(`${JSON.stringify(o)}\n`);
  rec.send = (o) => say({ send: o });
  rec.closeStdin = () => say({ closeStdin: true });
  rec.killParent = () => p.kill();
  rec.dispose = () => { p.kill(); if (rec.pid) try { process.kill(rec.pid); } catch (_) { /* もう終わっている */ } };
  return rec;
}

test('録画の Windows での試験（自動チェックの Windows だけ）', { skip: ON_CI ? false : '自動チェック（GitHub Actions）の Windows だけで動かす', timeout: 240000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-rec-'));
  log(`Windows PowerShell: ${execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[string]$PSVersionTable.PSVersion + \' / \' + $PSVersionTable.PSEdition + \' / \' + $ExecutionContext.SessionState.LanguageMode'], { encoding: 'utf8', timeout: 60000 }).trim()}`);
  const win = await openWindow(dir);
  let results;
  // 終わらない時は、窓を閉じて止め、そこまでの結果を出す（自動チェックの上限は 5 分）
  const limit = setTimeout(() => { log('170 秒を超えたため止める'); win.close(); }, 170000);
  const work = path.join(dir, "録画 o'neil");
  const list = () => (fs.existsSync(work) ? fs.readdirSync(work) : []);
  const saved = {
    list,
    cut: (n) => fs.truncateSync(path.join(work, n), Math.floor(fs.statSync(path.join(work, n)).size / 2)),
    junk: (n) => { fs.rmSync(path.join(work, n)); fs.writeFileSync(path.join(work, n.replace(/-[0-9A-F]+\.dll$/, `-${recorderHash('junk')}.dll`)), 'junk'); },
    add: (n) => fs.writeFileSync(path.join(work, n), 'x'),
    clear: () => list().filter((n) => /^recorder-.*\.(dll|skip)$/.test(n)).forEach((n) => fs.rmSync(path.join(work, n))),
  };
  try { results = await runChecks({ win, launch: (hide) => launchRecorder(work, hide), saved, once: (mode, hide) => runOnce(mode, dir, hide), log, sleep, now: () => performance.now() }); } finally { clearTimeout(limit); win.close(); }

  const MARK = { ok: '合格', ng: '不合格', unverified: '確かめていない', risk: '防げていない' };
  const table = results.flatMap((x) => [`- ${MARK[x.state]}: ${x.title}`, ...x.lines.map((s) => `  - ${s.replace(/\r?\n/g, ' ')}`), ...(x.state !== 'ok' && x.checked.length ? [`  - 確かめた所: ${x.checked.join('、')}`] : [])]);
  const spent = ['### 起動にかかった時間（ミリ秒。合否には使わない）', '', ...timeTable(results.times)];
  console.log(['', '===== 結果 =====', ...table, '', ...spent, ''].join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## 録画が、ほかのアプリのキー入力を妨げないこと（Windows）\n\n${table.join('\n')}\n\n${spent.join('\n')}\n`);
  for (const x of results) {
    const open = x.state === 'unverified' || x.state === 'risk';
    if (open) console.log(`::warning title=${MARK[x.state]}::${x.title}。${x.lines.join(' / ').replace(/\r?\n/g, ' ')}`);
    await t.test(x.title, (s) => { if (open) s.skip(`${MARK[x.state]}: ${x.lines.join(' / ')}`); else assert.equal(x.state, 'ok', x.lines.join('\n')); });
  }
});
