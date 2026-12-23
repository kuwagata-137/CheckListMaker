'use strict';
// 窓ごと止まっていた窓が、目を覚まして本体を書き換える時の試験（docs/spec-claude-edition-mcp.md 6.4「止まっていた窓」）。
// 止まった窓 A の書き込みを、後の保存の、すべての読み書きの直前に 1 回ずつ割り込ませ、保存できたと返した物が 1 つも消えないことを確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { waitFor } = require('./harness');
const { fakeDb, fakeClaude, bootArtifact } = require('./artifact-harness');
const { pause, checklist, stateOf, tempDir } = require('./save-harness');
const D = require('../data-files');

const SHORT = { stale: 400, beat: 100, wait: 8000 };
const OPS = ['readFile', 'writeFile', 'readdir', 'stat', 'mkdir', 'rm', 'rename'];
const DB = { stale: 700, beat: 200, wait: 8000 };

// 止められるファイル。freeze(試す処理) の後の、その処理の直前で止まる。thaw() で動き、その処理が終わるまで待つ
function gated() {
  let armed = null;
  let gate = null;
  let after = null;
  const io = (real, name) => async (...a) => {
    const hit = !gate && armed && armed(name, a);
    if (hit) { armed = null; gate = {}; gate.wait = new Promise((r) => { gate.open = r; }); after = {}; after.wait = new Promise((r) => { after.open = r; }); }
    if (gate) await gate.wait;
    try { return await real(...a); } finally { if (hit) after.open(); }
  };
  return { io, freeze(fn) { armed = fn; }, frozen: () => !!gate, thaw() { if (gate) { gate.open(); gate = null; } return after && after.wait; } };
}
// n 番目の読み書きの直前に、work を 1 回行う
function hooked(work) {
  let n = 0;
  let at = Infinity;
  return { from(k) { n = 0; at = k; }, count: () => n, io: (real) => async (...a) => { n += 1; if (n === at) await work(); return real(...a); } };
}
const wrap = (io) => Object.assign({}, fs.promises, Object.fromEntries(OPS.map((k) => [k, io(fs.promises[k], k)])));

// step: 'C' は別の窓の保存、'B' は同じ窓の 2 回目の保存
async function round(kind, step, k) {
  const dir = tempDir('clm-wake-');
  const slow = gated();
  const hook = hooked(() => slow.thaw());
  const A = D.createFiles(wrap(slow.io), path.sep, SHORT);
  const B = D.createFiles(wrap(hook.io), path.sep, SHORT);
  const C = step === 'C' ? D.createFiles(wrap(hook.io), path.sep, SHORT) : B;
  const file = path.join(dir, kind === 'state' ? 'checklists.json' : 'claude-knowledge.json');
  const ids = () => { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return (kind === 'state' ? v.checklists.map((c) => c.id) : v.m.entries.map((e) => e.id)).sort().join(); };
  const states = new Map();
  const add = async (x, id) => {
    if (kind === 'rows') { await x.update(file, (v) => Object.assign(v, { m: { entries: ((v.m || {}).entries || []).filter((e) => e.id !== id).concat({ id }) } })); return; }
    if (!states.has(x)) states.set(x, x.createState(dir));
    const st = states.get(x);
    for (let i = 0; i < 20; i++) { // 保存を止めた時は、読み込み直して、もう一度加える
      const v = JSON.parse((await st.load()).json || '{"checklists":[]}');
      if (v.checklists.some((c) => c.id === id)) return;
      v.checklists.push({ id });
      if ((await st.save(JSON.stringify(v))).ok) return;
    }
    throw new Error('保存できない');
  };
  await add(B, '0');
  slow.freeze((name, a) => name === 'rename' && a[1] === file);
  const first = add(A, 'A');
  await waitFor(slow.frozen, { label: '止まる' });
  await add(B, 'B');
  hook.from(k);
  await add(C, 'C');
  const count = hook.count();
  hook.from(Infinity);
  await slow.thaw(); // 割り込む前に終わった時
  await first;
  const got = ids();
  await add(C, 'D');
  const left = fs.readdirSync(path.join(dir, 'locks'));
  const end = ids();
  fs.rmSync(dir, { recursive: true, force: true });
  return { count, got, end, left };
}
for (const [kind, step] of [['rows', 'C'], ['rows', 'B'], ['state', 'C'], ['state', 'B']]) {
  test(`ファイル（${kind === 'rows' ? '登録' : '手順書'}・${step === 'C' ? '別の窓' : '同じ窓の 2 回目'}）: 止まっていた窓が、次の保存のどこで書いても、保存した物が消えない`, async () => {
    const { count } = await round(kind, step, Infinity);
    assert.ok(count > 15, `${count}`);
    const todo = Array.from({ length: count + 2 }, (_, i) => i + 1);
    const bad = [];
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (todo.length) {
        const k = todo.shift();
        const r = await round(kind, step, k);
        if (r.got !== '0,A,B,C' || r.end !== '0,A,B,C,D' || r.left.length) bad.push([k, r]);
      }
    }));
    assert.deepEqual(bad, []);
  });
}

test('止まっていた窓が書いた直後に閉じた時は、次に読む窓が、消えた内容を戻してから読む', async () => {
  const dir = tempDir('clm-wake-');
  const slow = gated();
  const A = D.createFiles(wrap(slow.io), path.sep, SHORT);
  const B = D.createFiles(fs.promises, path.sep, SHORT);
  const [a, b] = [A.createState(dir), B.createState(dir)];
  await b.save(stateOf(checklist('p', '元')));
  await a.load();
  slow.freeze((name, x) => name === 'rename' && x[1] === a.file);
  const late = a.save(stateOf(checklist('p', 'A'))).catch(() => {});
  await waitFor(slow.frozen, { label: '止まる' });
  assert.deepEqual(await b.save(stateOf(checklist('p', 'B'))), { ok: true });
  const [tmp] = fs.readdirSync(dir).filter((n) => /^checklists\.json\.[a-z0-9-]+\.tmp$/.test(n));
  fs.renameSync(path.join(dir, tmp), a.file); // A は、置き換えた後に閉じた
  assert.match(fs.readFileSync(a.file, 'utf8'), /"A"/);
  const C = D.createFiles(fs.promises, path.sep, SHORT).createState(dir);
  assert.match((await C.load()).json, /"title":"B"/);
  assert.deepEqual(await b.save(stateOf(checklist('p', 'B2'))), { ok: true }, 'B の保存は、控えから戻した内容の続きとして扱う');
  await slow.thaw();
  await late;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1 日より長く止まっていた窓は、控えがないため、黙って進まず、保存を止めて選んでもらう', async () => {
  const dir = tempDir('clm-wake-');
  const slow = gated();
  const A = D.createFiles(wrap(slow.io), path.sep, SHORT);
  const b = D.createFiles(fs.promises, path.sep, SHORT).createState(dir);
  const a = A.createState(dir);
  await b.save(stateOf(checklist('p', '元')));
  await a.load();
  slow.freeze((name, x) => name === 'rename' && x[1] === a.file);
  const late = a.save(stateOf(checklist('p', 'A')));
  await waitFor(slow.frozen, { label: '止まる' });
  await b.save(stateOf(checklist('p', 'B')));
  for (const n of fs.readdirSync(path.join(dir, 'locks'))) if (/^(taken|by)\./.test(n)) fs.rmSync(path.join(dir, 'locks', n)); // 24 時間の後に消した
  for (const n of fs.readdirSync(dir)) if (/\.safe~/.test(n)) fs.rmSync(path.join(dir, n));
  await slow.thaw();
  assert.equal((await late).conflict, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

// 鍵の待ちを短くした Claude 版の窓
const quick = (w) => { let v; Object.defineProperty(w, 'CLMDataFiles', { configurable: true, get: () => v, set: (x) => { v = Object.assign({}, x, { createLock: (o) => x.createLock(Object.assign({}, o, DB)) }); } }); };
const guarded = (db, io) => ({
  docs: db.docs,
  doc(p) { const x = db.doc(p); return { get: io(() => x.get(), 'get', p), set: io((v) => x.set(v), 'set', p), delete: io(() => x.delete(), 'delete', p), onSnapshot: (f, e) => { io(async () => x.onSnapshot(f, e), 'get', p)(); return () => {}; } }; },
  collection(n) { const c = db.collection(n); return { limit: (m) => ({ get: io(() => c.limit(m).get(), 'list', n) }) }; },
});
async function dbWindow(db) { const a = bootArtifact(fakeClaude({ db }), quick); await a.api(); return a; }
for (const kind of ['rows', 'state']) {
  test(`データベース（${kind === 'rows' ? '登録' : '手順書'}）: 止まっていた窓が、次の保存のどこで書いても、保存した物が消えない`, async () => {
    const run = async (pick) => {
      const raw = fakeDb();
      const slow = gated();
      const hook = hooked(() => slow.thaw());
      const first = await dbWindow(raw);
      first.window.__clmApp.store.commit((s) => { s.checklists = [checklist('p', '元')]; });
      await first.window.__clmApp.store.flushPending();
      const A = await dbWindow(guarded(raw, (fn, name, p) => slow.io(fn, name + p)));
      const C = await dbWindow(guarded(raw, (fn) => hook.io(fn)));
      const target = kind === 'rows' ? 'meta/claude_memory' : 'checklists/p';
      const ids = () => (kind === 'rows' ? raw.docs.get(target).entries.map((e) => e.id) : JSON.parse(raw.docs.get(target).c0).sections.map((e) => e.id)).sort().join();
      let n = 0;
      const add = async (w, id) => {
        if (kind === 'rows') {
          const merge = (now) => ({ entries: ((now && now.entries) || []).filter((e) => e.id !== id).concat({ id }) });
          const record = {};
          const { mergeOf } = w.window.CLMRecords;
          w.window.CLMRecords.mergeOf = (r) => (r === record ? merge : mergeOf(r));
          await w.window.storageAPI.knowledgeSave('claude_memory', record);
          return;
        }
        // 手順書は、保存を止めた時に、読み込み直して、もう一度加える
        for (let i = 0; i < 20; i++) {
          const c = JSON.parse((await w.window.storageAPI.load()).json);
          const p = c.checklists.find((x) => x.id === 'p');
          if (p.sections.some((x) => x.id === id)) return;
          p.sections.push({ id, title: id, items: [] });
          if ((await w.window.storageAPI.save(JSON.stringify(c))).ok) return;
        }
        throw new Error('保存できない');
      };
      const out = [];
      for (let k; (k = pick()) !== undefined; n += 1) {
        raw.docs.delete('meta/claude_memory');
        const now = [];
        const put = async (w, id) => { await add(w, id); now.push(id); };
        slow.freeze((name) => name === `set${target}`);
        const late = put(A, `A${n}`);
        await waitFor(slow.frozen, { label: '止まる' });
        await put(first, `B${n}`);
        hook.from(k);
        await put(C, `C${n}`);
        const count = hook.count();
        hook.from(Infinity);
        await slow.thaw();
        await late;
        const lost = now.filter((id) => !ids().split(',').includes(id));
        out.push({ k, count, lost });
      }
      [first, A, C].forEach((x) => x.close());
      return out;
    };
    const once = [Infinity];
    const [{ count }] = await run(() => once.shift());
    assert.ok(count > 8, `${count}`);
    const todo = Array.from({ length: count + 2 }, (_, i) => i + 1);
    const all = (await Promise.all([1, 2, 3, 4].map(() => run(() => todo.shift())))).flat();
    assert.equal(all.length, count + 2);
    assert.deepEqual(all.filter((x) => x.lost.length), []);
  });
}
