'use strict';
// capture-host.js（撮影プロセス）の入力の画像の時機（v1.1.0・2026-12-21）を、Windows の外で確かめる。
// test/fixtures/capture-host-runner.js が koffi を差し替え、「キーを押してから lag ms 後に字が表示される」
// 画面を模す。返事の画像は、写っている字の数（chars）と確定の効果の有無（enter）に直して受け取る。
// 仕様は docs/spec-preclick-capture.md の「入力の画像の時機」。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { fork } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startHost() {
  const child = fork(path.join(__dirname, 'fixtures', 'capture-host-runner.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const replies = new Map();
  const waits = new Map();
  let ready;
  const readyP = new Promise((r) => { ready = r; });
  let simOk = null;
  child.on('message', (m) => {
    if (m.ready) ready();
    if (m.simOk && simOk) { simOk(); simOk = null; }
    if (m.reply) {
      const w = waits.get(m.reply.id);
      if (w) { waits.delete(m.reply.id); w(m.reply); } else replies.set(m.reply.id, m.reply);
    }
  });
  let nextId = 1;
  return {
    ready: readyP,
    sim: (s) => new Promise((r) => { simOk = r; child.send({ sim: s }); }),
    send: (msg) => child.send({ msg }),
    request(msg) {
      const id = nextId++;
      const p = new Promise((r) => waits.set(id, r));
      child.send({ msg: { id, ...msg } });
      return p;
    },
    kill: () => child.kill(),
  };
}

async function typeAndConfirm(h, { keys, gapMs, confirmAfterMs }) {
  h.send({ type: 'typed', first: true });
  for (let i = 1; i < keys; i++) {
    await sleep(gapMs);
    h.send({ type: 'typed', first: false });
  }
  await sleep(confirmAfterMs);
  const t0 = Date.now();
  const reply = await h.request({ type: 'input', x: 5, y: 5 });
  return { reply, waited: Date.now() - t0 };
}

test('capture-host — 入力の画像の時機（模した画面）', { timeout: 30000 }, async (t) => {
  await t.test('字の表示が 150ms 遅れる画面（リモートデスクトップ）：最後の字が写り、確定の効果は写らない', async () => {
    const h = startHost();
    try {
      await h.ready;
      await h.sim({ lag: 150 });
      await sleep(300); // 基準の1枚を撮らせる
      const { reply } = await typeAndConfirm(h, { keys: 3, gapMs: 60, confirmAfterMs: 50 });
      assert.equal(reply.ok, true);
      assert.equal(reply.source, 'input', '確定の後に撮った1枚');
      assert.equal(reply.chars, 3, '3 字とも写っている');
      assert.equal(reply.enter, false, 'Enter の効果はまだ写っていない');
    } finally { h.kill(); }
  });

  await t.test('字の表示が 150ms 遅れ、1 字目の直後に縦棒が点滅しても、最後の字が写る', async () => {
    const h = startHost();
    try {
      await h.ready;
      await h.sim({ lag: 150, caretBlinkAfterFirst: 20 });
      await sleep(300);
      const { reply } = await typeAndConfirm(h, { keys: 3, gapMs: 60, confirmAfterMs: 50 });
      assert.equal(reply.source, 'input');
      assert.equal(reply.chars, 3);
      assert.equal(reply.enter, false);
    } finally { h.kill(); }
  });

  await t.test('手元のアプリ（遅れ 10ms）で、最後の字から 200ms 後に確定：今までどおり確定の前の1枚', async () => {
    const h = startHost();
    try {
      await h.ready;
      await h.sim({ lag: 10 });
      await sleep(300);
      const { reply, waited } = await typeAndConfirm(h, { keys: 3, gapMs: 60, confirmAfterMs: 200 });
      assert.equal(reply.source, 'preclick');
      assert.equal(reply.chars, 3);
      assert.equal(reply.enter, false);
      assert.ok(waited < 200, `待たずに返す（${waited}ms）`);
    } finally { h.kill(); }
  });

  await t.test('入力しても画面が変わらない時は、1 字目から 0.5 秒で今までどおりの1枚', async () => {
    const h = startHost();
    try {
      await h.ready;
      await h.sim({ lag: 100000 });
      await sleep(300);
      const { reply, waited } = await typeAndConfirm(h, { keys: 2, gapMs: 50, confirmAfterMs: 50 });
      assert.equal(reply.source, 'preclick');
      assert.equal(reply.chars, 0);
      assert.ok(waited >= 300 && waited < 900, `1 字目から約 0.5 秒待つ（確定から ${waited}ms）`);
    } finally { h.kill(); }
  });

  await t.test('入力の知らせが無い確定・クリックの pick は今までどおり', async () => {
    const h = startHost();
    try {
      await h.ready;
      await h.sim({ lag: 10 });
      await sleep(300);
      const r1 = await h.request({ type: 'input', x: 5, y: 5 });
      assert.equal(r1.source, 'preclick');
      const r2 = await h.request({ type: 'pick', x: 5, y: 5 });
      assert.equal(r2.source, 'preclick');
      h.send({ type: 'typed', first: true });
      await sleep(30);
      h.send({ type: 'endTyping' });
      const r3 = await h.request({ type: 'input', x: 5, y: 5 });
      assert.equal(r3.source, 'preclick', '打ち切った入力は使わない');
    } finally { h.kill(); }
  });
});
