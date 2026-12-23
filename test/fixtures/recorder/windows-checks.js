'use strict';
// 録画のプログラム（Recorder.cs）が、ほかのアプリのキー入力を妨げないことを確かめる手順と判定（docs/spec-claude-edition-mcp.md 11.5）。
// 本物の Windows では recorder-windows.test.js が、試験の窓（InputWindow.cs）と録画のプログラムを渡す。
// Linux では、偽の Windows を渡して、判定が不具合を見つけることを確かめる。
//
// runChecks({ win, launch, log, sleep, now }) → [{ id, title, state: 'ok'|'ng'|'unverified', lines: [文] }]
//   win.call(指示, 値)   試験の窓への指示（InputWindow.cs の Do）
//   launch()             録画のプログラムを起動する。{ events, send, closeStdin, killParent, dispose, exited（終わった時の値か null） }
// 確かめる所（need）が 1 つでも残っていれば、合格にしない。

const ITEMS = [
  { id: 'start', title: '起動: Windows PowerShell でコンパイルでき、録画ガジェットを表示して、終了できる', need: { ready: '起動', window: '録画ガジェットの表示', exit: '終了の指示での終了' } },
  { id: 'hooks', title: '監視: キーとマウスの監視は、録画している間だけある', need: { idle: '録画を始める前', recording: '録画中', stopped: '録画を止めた後', exit: '終了した後', stdin: '標準入力が閉じた時', parent: '親のプログラムが終わった時' } },
  { id: 'focus', title: '入力先: 録画のプログラムが動いても、前に入力していた窓が、手前の窓・入力先のままである', need: { start: '起動と表示の間', recording: '録画の開始と停止の間', exit: '終了の間' } },
  { id: 'typing', title: '文字: 送った字が 1 字も失われず、順番も変わらない', need: { start: '起動の間', idle: '録画していない時', recording: '録画中', toggle: '録画の開始と停止を繰り返す間', exit: '標準入力が閉じて終わる間' } },
  { id: 'f9', title: 'F9 キー: 録画ガジェットが開いている間だけ登録する', need: { open: '開いている間', press: '押した時', exit: '終了した後', stdin: '標準入力が閉じた後', parent: '親のプログラムが終わった後' } },
];
const ABC = 'abcdefghijklmnopqrstuvwxy0123456789'; // z は、監視を調べる時に使う
const SLOW = 150; // 止めたプログラムの監視があると、キーが届くまでの時間がこれより長い（Windows の初期値は 300 ミリ秒）
const LIMIT = { ready: 60000, exit: 10000 };

const textOf = (n) => ABC.repeat(Math.ceil(n / ABC.length)).slice(0, n);
const where = (d) => (d ? `${d.process || '不明'}「${d.title || '題なし'}」（${d.cls || '-'}、番号 ${d.pid}）` : '不明');
// 送った字と届いた字の、最初に違う所
function difference(want, got) {
  if (want === got) return '';
  let i = 0;
  while (i < want.length && want[i] === got[i]) i += 1;
  return `送った字 ${want.length}、届いた字 ${got.length}。${i + 1} 字目から違う（送った字「${want.slice(i, i + 12)}」、届いた字「${got.slice(i, i + 12)}」）`;
}

async function runChecks({ win, launch, log, sleep, now }) {
  const items = new Map(ITEMS.map((x) => [x.id, { ng: [], open: [], ok: new Set() }]));
  const nameOf = (id, key) => ITEMS.find((x) => x.id === id).need[key];
  const note = (id, key, good, detail) => {
    log(`${good ? '確かめた' : '不合格'}: ${id} / ${nameOf(id, key)}${detail ? `: ${detail}` : ''}`);
    if (good) items.get(id).ok.add(key); else items.get(id).ng.push(`${nameOf(id, key)}: ${detail}`);
  };
  const skip = (id, key, why) => { log(`確かめていない: ${id} / ${nameOf(id, key)}: ${why}`); items.get(id).open.push([key, why]); };
  const until = async (test, ms) => { const end = now() + ms; for (;;) { const v = await test(); if (v || now() > end) return v; await sleep(50); } };

  let gui = ''; // 対話の画面で確かめられない理由
  let probing = ''; // 監視を外から調べられない理由
  let f9Used = ''; // F9 を確かめられない理由
  let stopped = '';
  const recorders = [];

  const type = async (n, more) => { const s = await win.call('type', Object.assign({ text: textOf(n) }, more)); if (s.sent !== s.want) log(`送れなかったキーがある: ${s.sent} / ${s.want}`); return s; };
  const received = async (want) => { const r = await win.call('take', { expect: want.length }); return Object.assign(r, { bad: difference(want, r.text) }); };
  const speed = (r) => (r.maxMs >= 0 ? `届くまで 平均 ${r.avgMs} ミリ秒・最大 ${r.maxMs} ミリ秒` : '');
  const checkText = async (key, sends) => {
    if (gui) { skip('typing', key, gui); return; }
    let total = 0;
    for (const more of sends) {
      const s = await type(more.n, more);
      const r = await received(s.text);
      if (r.bad) { note('typing', key, false, `${more.burst ? '一度に送る' : `${more.gap || 0} ミリ秒ごと`}: ${r.bad}`); return; }
      log(`  ${s.text.length} 字（${more.burst ? '一度に送る' : `${more.gap || 0} ミリ秒ごと`}）: 一致。${speed(r)}`);
      total += s.text.length;
    }
    note('typing', key, true, `${total} 字が一致`);
  };
  // 続けて字を送りながら、act を行う
  const whileTyping = async (key, act) => {
    if (gui) { skip('typing', key, gui); return act(); }
    const typing = win.call('type', { text: ABC, gap: 12, loop: true });
    let v;
    try { v = await act(); } finally { await win.call('stopTyping'); }
    const s = await typing;
    const r = await received(s.text);
    note('typing', key, !r.bad, r.bad || `${s.text.length} 字が一致。${speed(r)}`);
    return v;
  };
  const checkFocus = async (key) => {
    if (gui) { skip('focus', key, gui); return; }
    const c = await win.call('changes');
    const others = c.list.filter((x) => !x.self);
    const good = c.focused && !c.list.some((x) => x.kind === 'lostFocus' || !x.self);
    note('focus', key, good, good ? '' : `手前に出た窓: ${others.map((x) => `${where(x)} ${x.ms} ミリ秒`).join('、') || 'なし'}。今の手前の窓: ${where(c.foreground)}。入力先は、試験の窓${c.focused ? 'である' : 'ではない'}`);
    if (!c.focused) { const f = await win.call('front'); if (!f.ok) gui = `試験の窓を手前に戻せない（手前の窓: ${where(f.foreground)}）`; await win.call('changes'); }
  };
  // 監視があるか。true・false。調べられない時は null
  const hooked = async (pid) => {
    const r = await win.call('probe', { pid, times: 2 });
    log(`  プログラムを止めて送ったキーとマウスが届くまで: キー ${r.keys.join('・')} ミリ秒、マウス ${r.mouse.join('・')} ミリ秒`);
    await win.call('take', {});
    const slow = (list) => list.every((x) => x < 0 || x >= SLOW);
    const fast = (list) => list.some((x) => x >= 0 && x < SLOW);
    return { key: slow(r.keys), mouse: slow(r.mouse), none: fast(r.keys) && fast(r.mouse), text: `キー ${r.keys.join('・')}、マウス ${r.mouse.join('・')} ミリ秒` };
  };
  const f9 = async (key, free) => {
    if (f9Used) { skip('f9', key, f9Used); return; }
    const r = await win.call('f9');
    note('f9', key, r.free === free, r.free === free ? '' : (free ? `F9 の登録が残っている（${r.code}）` : 'F9 が登録されていない'));
  };
  const started = async (key) => {
    const t = now();
    const rec = launch();
    recorders.push(rec);
    const find = (ev) => rec.events.find((x) => x.ev === ev);
    const ready = await until(() => find('ready') || find('fatal') || rec.exited, LIMIT.ready);
    if (!find('ready')) {
      const fatal = find('fatal');
      const why = fatal ? Buffer.from(fatal.b64, 'base64').toString('utf8').trim() : ready ? `終了した（${JSON.stringify(rec.exited)}）` : `${LIMIT.ready / 1000} 秒以内に起動しない`;
      if (key) note('start', 'ready', false, why);
      throw new Error(`録画のプログラムが起動しない: ${why}`);
    }
    rec.pid = find('ready').pid;
    log(`起動した（${((now() - t) / 1000).toFixed(1)} 秒。番号 ${rec.pid}。DPI の設定 ${find('ready').dpiAware}）`);
    if (key) note('start', 'ready', true, `${((now() - t) / 1000).toFixed(1)} 秒`);
    rec.send({ cmd: 'init', labels: { title: 'CheckListMaker' }, name: '試験', markerOn: true, dragOn: false, onTop: true, count: 0 });
    rec.send({ cmd: 'state', mode: 'ready', elapsedMs: 0, count: 0 });
    return rec;
  };
  const shown = (rec) => until(async () => (await win.call('windows', { pid: rec.pid })).list.find((w) => /^WindowsForms/.test(w.cls)), 5000);
  const gone = async (rec) => { const t = now(); const ok = await until(async () => !(await win.call('alive', { pid: rec.pid })).alive, LIMIT.exit); return ok ? now() - t : -1; };
  const record = async (rec, on) => { rec.send({ cmd: 'record', on }); rec.send({ cmd: 'state', mode: on ? 'recording' : 'paused', elapsedMs: 0, sinceStartMs: 0 }); await sleep(500); };
  const keysOf = (rec) => rec.events.filter((x) => x.ev === 'key').length;
  const errorsOf = (rec) => rec.events.filter((x) => x.ev === 'hookError' || x.ev === 'log').map((x) => JSON.stringify(x));

  try {
    // ---- 準備: 録画のプログラムがない時に、試験の窓へ字が届くか
    const env = await win.call('env');
    log(`計算機: ${env.os}、画面 ${env.screen}、セッション ${env.session}、対話 ${env.interactive}、入力の画面 ${env.desktop}（${env.desktopCode}）、配列 ${env.layout}、監視の返事を待つ時間の設定 ${env.hooksTimeout == null ? '初期値' : env.hooksTimeout}`);
    const front = await win.call('front');
    if (!env.desktop) gui = '対話の画面を使えない';
    else if (!front.ok) gui = `試験の窓を手前に出せない（手前の窓: ${where(front.foreground)}、窓の位置にある物: ${where(front.under)}）`;
    if (!gui) {
      for (const more of [{ n: 200, burst: true }, { n: 200, gap: 0 }]) {
        const s = await type(more.n, more);
        const r = await received(s.text);
        if (r.bad) { gui = `録画のプログラムがなくても、字が届かない（${r.bad}）`; break; }
        log(`  準備: ${more.n} 字が一致。${speed(r)}`);
      }
    }
    if (gui) { probing = gui; log(`対話の画面で確かめられない: ${gui}`); }
    else {
      const p = await hooked(0);
      if (!p.none) probing = `録画のプログラムがなくても、キーかマウスが遅れるか、届かない（${p.text}）`;
    }
    const free = await win.call('f9');
    if (!free.free) f9Used = `録画のプログラムがなくても、F9 を登録できない（${free.code}）`;
    else if (!gui && !(await win.call('press', { vk: 0x78 })).arrived) log('準備: F9 が試験の窓に届かない');
    await win.call('changes');

    // ---- 1 回目: 起動 → 録画 → 停止 → 録画 → 終了の指示
    let rec = await whileTyping('start', async () => { const r = await started(true); const w = await shown(r); const all = (await win.call('windows', { pid: r.pid })).list.map(where).join('、') || 'なし'; note('start', 'window', !!w, w ? `位置と大きさ ${w.rect}` : `表示された窓: ${all}`); log(`  録画のプログラムの、表示中の窓: ${all}`); await sleep(1000); return r; });
    await checkFocus('start');
    await f9('open', false);
    if (gui || f9Used) skip('f9', 'press', gui || f9Used);
    else {
      const p = await win.call('press', { vk: 0x78 });
      const got = await until(() => rec.events.some((x) => x.ev === 'button' && x.id === 'snap'), 3000);
      note('f9', 'press', got && !p.arrived, got ? (p.arrived ? '試験の窓にも届いた' : '1枚撮影になる') : '1枚撮影の知らせが届かない');
    }
    let early = null;
    if (!probing) early = await hooked(rec.pid);
    await checkText('idle', [{ n: 300, burst: true }, { n: 300, gap: 0 }]);

    await record(rec, true);
    let seen = keysOf(rec);
    await checkText('recording', [{ n: 300, burst: true }, { n: 300, gap: 0 }, { n: 100, gap: 15 }]);
    await sleep(500);
    seen = keysOf(rec) - seen;
    log(`録画中に、録画のプログラムが受け取ったキー: ${seen}`);
    if (!gui) {
      const p = probing ? null : await hooked(rec.pid);
      if (!seen) note('hooks', 'recording', false, `録画中に、キーを受け取らない。${errorsOf(rec).join(' ')}`);
      else if (p && !(p.key && p.mouse)) probing = `録画中でも、止めたプログラムの監視を待たない（${p.text}）。この計算機では、監視があるかを外から調べられない`;
      else if (p) note('hooks', 'recording', true, `監視がある（${p.text}）`);
    }
    // 録画中に遅れることを確かめられた時だけ、「遅れない」を「監視がない」と読める
    if (probing) for (const k of ['idle', 'recording']) skip('hooks', k, probing);
    else note('hooks', 'idle', early.none, early.none ? `監視がない（${early.text}）` : `録画を始める前から、監視がある（${early.text}）`);

    await whileTyping('toggle', async () => { for (let i = 0; i < 6; i++) { rec.send({ cmd: 'record', on: i % 2 === 1 }); await sleep(350); } rec.send({ cmd: 'record', on: false }); await sleep(500); });
    if (probing) skip('hooks', 'stopped', probing);
    else {
      const p = await hooked(rec.pid);
      const before = keysOf(rec);
      await win.call('press', { vk: 0x41 });
      await win.call('take', {});
      const extra = keysOf(rec) - before;
      note('hooks', 'stopped', p.none && !extra, p.none ? (extra ? `止めた後も、キーを ${extra} 件受け取った` : `監視がない（${p.text}）`) : `止めた後も、監視がある（${p.text}）`);
    }
    await checkFocus('recording');

    await record(rec, true);
    rec.send({ cmd: 'exit' });
    let ms = await gone(rec);
    await until(() => rec.exited, 3000);
    note('start', 'exit', ms >= 0 && !!rec.exited && rec.exited.exit === 0, ms < 0 ? `${LIMIT.exit / 1000} 秒以内に終わらない` : `${Math.round(ms)} ミリ秒。終了コード ${rec.exited && rec.exited.exit}`);
    note('hooks', 'exit', ms >= 0, ms < 0 ? 'プログラムが残っている' : 'プログラムが終わり、監視も残らない');
    await f9('exit', true);
    await checkFocus('exit');
    if (errorsOf(rec).length) log(`録画のプログラムの記録: ${errorsOf(rec).join(' ')}`);

    // ---- 2 回目: 録画中に、標準入力が閉じる
    rec = await started(false);
    await record(rec, true);
    ms = await whileTyping('exit', async () => { rec.closeStdin(); const v = await gone(rec); await sleep(300); return v; });
    note('hooks', 'stdin', ms >= 0, ms < 0 ? `${LIMIT.exit / 1000} 秒以内に終わらない` : `${Math.round(ms)} ミリ秒で終わり、監視も残らない`);
    await f9('stdin', true);

    // ---- 3 回目: 録画中に、親のプログラムが終わる
    rec = await started(false);
    await record(rec, true);
    rec.killParent(); // Node が子のプログラムを一緒に終わらせる場合もある。ここで見るのは、残らないことだけ
    ms = await gone(rec);
    note('hooks', 'parent', ms >= 0, ms < 0 ? `${LIMIT.exit / 1000} 秒以内に終わらない` : `${Math.round(ms)} ミリ秒で終わり、監視も残らない`);
    await f9('parent', true);
  } catch (e) {
    stopped = `試験が途中で止まった（${String((e && e.message) || e).split('\n')[0]}）`;
    log(`${stopped}\n${e && e.stack}`);
    try { log(`表示中の窓: ${(await win.call('windows', { pid: 0 })).list.map(where).join('、')}`); } catch (_) { /* 試験の窓も終わっている */ }
  } finally {
    for (const r of recorders) r.dispose();
  }

  return ITEMS.map(({ id, title, need }) => {
    const x = items.get(id);
    const open = Object.keys(need).filter((k) => !x.ok.has(k) && !x.ng.some((s) => s.startsWith(`${need[k]}: `)));
    const lines = [...x.ng, ...open.map((k) => `${need[k]}: 確かめていない。${(x.open.find(([key]) => key === k) || [])[1] || stopped || '試験がここまで進まなかった'}`)];
    return { id, title, state: x.ng.length ? 'ng' : open.length ? 'unverified' : 'ok', lines, checked: [...x.ok].map((k) => need[k]) };
  });
}

module.exports = { runChecks, ITEMS, difference };
