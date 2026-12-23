'use strict';
// capture-host.js（撮影プロセス）の入力の画像の時機（v1.1.0・2026-12-21）を、Windows の外で確かめる。
// test/fixtures/capture-host-runner.js が koffi を差し替え、「キーを押してから lag ms 後に字が表示される」
// 画面を模す。返事の画像は、写っている字の数（chars）と確定の効果の有無（enter）に直して受け取る。
// 時計は、この試験が進める（h.wait）。実際の時間は使わないため、計算機が混んでいても同じ結果になる。
// 仕様は docs/spec-preclick-capture.md の「入力の画像の時機」と「検証」。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { fork, spawn } = require('child_process');

const RUNNER = path.join(__dirname, 'fixtures', 'capture-host-runner.js');
const INPUT = { type: 'input', x: 5, y: 5 };

async function startHost(t) {
  const child = fork(RUNNER, [], { windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => child.kill());
  const got = new Map(); // 返事（id → { reply, waited }）
  const asked = new Map(); // 頼んだ時刻（id → 時刻）
  const waiting = []; // 子の知らせ（用意ができた・時計を進めた）を待つ処理
  child.on('message', (m) => {
    if (m.asked) asked.set(m.asked, m.at);
    if (m.reply) got.set(m.reply.id, { reply: m.reply, waited: m.at - asked.get(m.reply.id) });
    if (m.ready || m.advanced) waiting.shift().resolve();
  });
  child.on('exit', (code) => waiting.splice(0).forEach((w) => w.reject(new Error(`撮影プロセスが終わった（${code}）`))));
  const told = () => new Promise((resolve, reject) => waiting.push({ resolve, reject }));
  await told();
  let nextId = 1;
  const h = {
    send: (msg) => child.send({ msg }),
    // 時計を ms だけ進める。戻る時には、その間の返事がすべて届いている
    wait: (ms) => { child.send({ advance: ms }); return told(); },
    // 画面の決まりを変え、前の入力の影響がなくなるまで（基準の 1 枚を撮り直すまで）進める
    screen: (sim) => { child.send({ sim }); return h.wait(2000); },
    // 戻り値の waited は、返事が届くまでの時間（ms）
    async request(msg, delay = 0) {
      const id = nextId++;
      child.send({ msg: { id, ...msg }, delay });
      await h.wait(1500);
      assert.ok(got.has(id), '1.5 秒たっても返事がない');
      return got.get(id);
    },
    async type(keys, gapMs) {
      for (let i = 0; i < keys; i++) {
        if (i) await h.wait(gapMs);
        h.send({ type: 'typed', first: i === 0 });
      }
    },
    async typeAndConfirm({ keys, gapMs, confirmAfterMs }) {
      await h.type(keys, gapMs);
      await h.wait(confirmAfterMs);
      return h.request(INPUT);
    },
  };
  return h;
}
const seen = ({ reply }) => ({ source: reply.source, chars: reply.chars, enter: reply.enter });

test('capture-host — 入力の画像の時機（模した画面）', { timeout: 60000 }, async (t) => {
  await t.test('字の表示が 150ms 遅れる画面（リモートデスクトップ）：最後の字が写り、確定の効果は写らない', async (t2) => {
    const h = await startHost(t2);
    await h.screen({ lag: 150 });
    const r = await h.typeAndConfirm({ keys: 3, gapMs: 60, confirmAfterMs: 50 });
    assert.deepEqual(seen(r), { source: 'input', chars: 3, enter: false }, '確定の後に撮った、3 字とも写っていて Enter の効果はまだ写っていない 1 枚');
    // 撮る間隔とキーの間隔がどうずれても同じ（確定は、最後の字から、撮る間隔 2 回分の 60ms より後）
    for (let lag = 100; lag <= 220; lag += 15) {
      for (const gapMs of [41, 60, 77]) {
        await h.screen({ lag });
        assert.deepEqual(seen(await h.typeAndConfirm({ keys: 3, gapMs, confirmAfterMs: 65 })), { source: 'input', chars: 3, enter: false }, `遅れ ${lag}ms・キーの間隔 ${gapMs}ms`);
      }
    }
  });

  await t.test('字の表示が 150ms 遅れ、1 字目の直後に縦棒が点滅しても、最後の字が写る', async (t2) => {
    const h = await startHost(t2);
    await h.screen({ lag: 150, caretBlinkAfterFirst: 20 });
    assert.deepEqual(seen(await h.typeAndConfirm({ keys: 3, gapMs: 60, confirmAfterMs: 50 })), { source: 'input', chars: 3, enter: false });
  });

  await t.test('手元のアプリ（遅れ 10ms）で、最後の字から 200ms 後に確定：今までどおり確定の前の1枚を、待たずに返す', async (t2) => {
    const h = await startHost(t2);
    await h.screen({ lag: 10 });
    const r = await h.typeAndConfirm({ keys: 3, gapMs: 60, confirmAfterMs: 200 });
    assert.deepEqual(seen(r), { source: 'preclick', chars: 3, enter: false });
    assert.equal(r.waited, 0);
  });

  await t.test('1 字目ですぐに撮り、撮る間隔を詰めるため、手元のアプリでは 50ms 後の確定でも待たない', async (t2) => {
    const h = await startHost(t2);
    for (let shift = 0; shift < 100; shift += 15) { // 1 字目が、ふだんの撮る間隔（0.1 秒）のどこに来ても同じ
      await h.screen({ lag: 10 });
      await h.wait(shift || 1);
      const r = await h.typeAndConfirm({ keys: 1, gapMs: 0, confirmAfterMs: 50 });
      assert.deepEqual([seen(r), r.waited], [{ source: 'preclick', chars: 1, enter: false }, 0], `ずれ ${shift}ms`);
    }
  });

  await t.test('入力しても画面が変わらない時は、1 字目から 0.5 秒で今までどおりの1枚', async (t2) => {
    const h = await startHost(t2);
    await h.screen({ lag: 100000 });
    const r = await h.typeAndConfirm({ keys: 2, gapMs: 50, confirmAfterMs: 50 });
    assert.deepEqual(seen(r), { source: 'preclick', chars: 0, enter: false });
    assert.ok(r.waited >= 400 && r.waited < 440, `確定は 1 字目の 100ms 後のため、あと 400ms と 1 枚分だけ待つ（${r.waited}ms）`);
  });

  await t.test('最後の字が表示されるのを待つのは、確定から 0.5 秒まで', async (t2) => {
    const h = await startHost(t2);
    await h.screen({ lag: 480 });
    await h.type(1, 0);
    await h.wait(600); // 1 字目の遅れを測り終えてから、続けて打つ
    h.send({ type: 'typed', first: false });
    const r = await h.request(INPUT);
    assert.equal(r.reply.source, 'input', '0.5 秒までに撮れた時は使う');
    assert.equal(r.reply.chars, 2);
    // 確定の後に撮れなくなった時（画面のロックなど）は、確定の前の 1 枚にする
    await h.screen({ lag: 150, failAfterEnter: true });
    const locked = await h.typeAndConfirm({ keys: 3, gapMs: 60, confirmAfterMs: 50 });
    assert.deepEqual(seen(locked), { source: 'preclick', chars: 1, enter: false });
    assert.ok(locked.waited >= 500 && locked.waited < 540, `${locked.waited}ms`);
    await h.screen({ lag: 498 }); // 遅れが 0.5 秒を超えて測れない時は、確定の前の 1 枚
    const late = await h.typeAndConfirm({ keys: 2, gapMs: 60, confirmAfterMs: 10 });
    assert.equal(late.reply.source, 'preclick');
    assert.ok(late.waited <= 540, `${late.waited}ms`);
  });

  await t.test('入力の知らせが無い確定・クリックの pick は今までどおり', async (t2) => {
    const h = await startHost(t2);
    await h.screen({ lag: 10 });
    assert.deepEqual(seen(await h.request(INPUT)), { source: 'preclick', chars: 0, enter: false });
    await h.screen({ lag: 10 });
    assert.deepEqual(seen(await h.request({ ...INPUT, type: 'pick' })), { source: 'preclick', chars: 0, enter: false });
    // 知らせが遅れて届き、その間に効果の写った 1 枚を撮っていても、クリックや確定の前の 1 枚を選ぶ
    for (const type of ['pick', 'input']) {
      await h.screen({ lag: 10 });
      assert.deepEqual(seen(await h.request({ ...INPUT, type }, 250)), { source: 'preclick', chars: 0, enter: false }, type);
    }
    await h.screen({ lag: 150 });
    await h.type(1, 0);
    await h.wait(30);
    h.send({ type: 'endTyping' });
    const r = await h.request(INPUT);
    assert.equal(r.reply.source, 'preclick', '打ち切った入力は使わない');
    assert.equal(r.waited, 0);
  });
});

test('capture-host の試験の台 — 親が強制終了されても、残らずに自分で終わる', { timeout: 60000 }, async (t) => {
  const code = `const c = require('child_process').fork(${JSON.stringify(RUNNER)}, [], { windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    c.on('message', (m) => { if (m.ready) console.log(c.pid); });`;
  const parent = spawn(process.execPath, ['-e', code], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let pid = 0;
  let closed = false;
  t.after(() => { parent.kill('SIGKILL'); if (pid && !closed) try { process.kill(pid, 'SIGKILL'); } catch (_) { /* もう終わっている */ } });
  pid = Number(await new Promise((done, no) => { parent.stdout.once('data', (d) => done(String(d))); parent.once('exit', () => no(new Error('親が先に終わった'))); }));
  assert.ok(pid > 0);
  // 子は、親の標準出力を受け継ぐ。親と子の両方が終わった時だけ、close が届く
  const end = new Promise((done) => parent.once('close', () => { closed = true; done(); }));
  parent.kill('SIGKILL');
  let timer;
  await Promise.race([end, new Promise((done) => { timer = setTimeout(done, 20000); })]);
  clearTimeout(timer);
  assert.ok(closed, '親を強制終了した後も、台が残っている');
});
