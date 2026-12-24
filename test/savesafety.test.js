'use strict';
// 保存を待つ間・通信が遅い時・窓が止まった時にも、データが失われないことの試験
//（docs/spec-file-storage-migration.md「保存の失敗と、保存し直し」、docs/spec-claude-edition-mcp.md 6.4）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PX_PNG, waitFor, createMainStorage, bootApp } = require('./harness');
const { fakeDb, fakeClaude, bootArtifact } = require('./artifact-harness');
const { pause, lateDb, checklist, stateOf, age, tempDir } = require('./save-harness');
const { flushRenderer } = require('../save-before-close');
const D = require('../data-files');

const HOUR = 60 * 60 * 1000;
const imageId = (n) => `${String(n).padStart(8, '0')}-1111-2222-3333-444444444444.png`;
const keys = (db, head) => [...db.docs.keys()].filter((k) => k.startsWith(head));
const titleIn = (db, id) => { const v = db.docs.get(`checklists/${id}`); return v && JSON.parse(v.c0.match(/"title":("[^"]*")/)[1]); };
const toasts = (x) => [...x.d.querySelectorAll('.toast')].map((e) => e.textContent).join();
const open = async (db) => { const a = bootArtifact(fakeClaude({ db })); await a.api(); return { a, w: a.window, A: a.window.__clmApp, d: a.document }; };
const seeded = async (...lists) => { const db = fakeDb(); const s = await open(db); s.A.store.commit((x) => { x.checklists = lists; }); await s.A.store.flushPending(); s.a.close(); return db; };
const title = (w, id, t) => w.A.store.commit((s) => { s.checklists.find((c) => c.id === id).title = t; });
const button = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label);

// ---- 保存を待つ間の変更と、保存し直し --------------------------------------------------------
// 保存の結果を試験が決める保存先
function heldStorage() {
  const calls = [];
  const seed = stateOf(checklist('a', '元'));
  return {
    calls,
    titles: () => calls.map((c) => JSON.parse(c.json).checklists[0].title),
    ipc: (ch, json, opts) => (ch === 'storage:load' ? Promise.resolve({ ok: true, json: seed }) : ch === 'storage:save' ? new Promise((done) => { calls.push({ json, force: !!(opts && opts.force), done }); }) : Promise.resolve({ ok: false })),
  };
}
const boot = async (storage) => { const app = bootApp({ storage }); await app.api(); return { app, w: app.window, A: app.window.__clmApp, d: app.document }; };
const sent = (st, n) => waitFor(() => st.calls.length >= n && st.calls[n - 1], { label: `${n} 回目の保存` });

test('上書きの保存を待つ間に直した内容も、続けて保存する。終わるまで、保存できたとはしない', async () => {
  const st = heldStorage();
  const x = await boot(st);
  title(x, 'a', '1');
  (await sent(st, 1)).done({ ok: false, conflict: true });
  const bar = await waitFor(() => x.d.querySelector('.save-conflict-bar'), { label: '保存を止めた通知' });
  assert.deepEqual([...bar.querySelectorAll('button')].map((b) => b.textContent), ['読み込み直す', 'この画面の内容で上書きする', 'この画面の内容を JSON で出力する']);
  assert.match(bar.textContent, /^ほかのアプリが先に保存したため、保存を止めました。\n［読み込み直す］: .*消えます。\n［この画面の内容で上書きする］: ほかのアプリで保存した変更が消えます。/);
  title(x, 'a', '2');
  await pause(30);
  assert.equal(st.calls.length, 1, '選ぶまで書かない');
  button(bar, 'この画面の内容で上書きする').click();
  await sent(st, 2);
  title(x, 'a', '3');
  st.calls[1].done({ ok: true });
  await sent(st, 3);
  assert.deepEqual([st.titles().slice(1), st.calls.map((c) => c.force)], [['2', '3'], [false, true, false]]);
  assert.equal(x.d.querySelector('.save-conflict-bar') !== null, true, '最新の内容を書き終えるまで、通知を消さない');
  st.calls[2].done({ ok: true });
  await waitFor(() => !x.d.querySelector('.save-conflict-bar') && /この画面の内容で保存しました。/.test(toasts(x)), { label: '通知を消す' });
  // 上書きに失敗した時は、もう一度選べる
  title(x, 'a', '4');
  (await sent(st, 4)).done({ ok: false, conflict: true });
  const again = await waitFor(() => x.d.querySelector('.save-conflict-bar'), { label: '2 度目の通知' });
  button(again, 'この画面の内容で上書きする').click();
  (await sent(st, 5)).done({ ok: false, error: 'EBUSY' });
  await waitFor(() => /もう一度、［この画面の内容で上書きする］を押してください。/.test(toasts(x)), { label: '失敗の表示' });
  assert.equal(button(again, 'この画面の内容で上書きする').disabled, false);
  x.app.close();
});

test('右上の表示は、どの道筋で保存できても「保存できていません」から戻る（自動・上書き・閉じる前の確定・画面の移動・同じ内容の書き直し）', async () => {
  const st = heldStorage();
  const x = await boot(st);
  const saved = () => x.d.querySelector('.tb-saved').textContent;
  const NG = '保存できていません';
  const good = (why) => waitFor(() => /^保存済み/.test(saved()), { label: why });
  let n = 0;
  const change = () => title(x, 'a', `変更 ${(n += 1)}`);
  const next = async () => sent(st, st.calls.length + (st.calls.length && !st.calls[st.calls.length - 1].over ? 0 : 1));
  const answer = async (v) => { const c = await next(); c.over = true; c.done(v); await pause(20); };
  // 自動の保存し直し
  change();
  await answer({ ok: false, code: 'locked', error: 'x' });
  assert.equal(saved(), NG);
  await answer({ ok: true });
  await good('自動');
  // 上書き（保存を止めた後）
  change();
  await answer({ ok: false, conflict: true });
  assert.equal(saved(), NG);
  button(await waitFor(() => x.d.querySelector('.save-conflict-bar')), 'この画面の内容で上書きする').click();
  await answer({ ok: true });
  await good('上書き');
  assert.equal(x.w.clmUnsaved(), null);
  // 閉じる前と、読み込み直しの前の確定
  change();
  await answer({ ok: false, error: 'EBUSY' });
  assert.equal(saved(), NG);
  assert.deepEqual(JSON.parse(JSON.stringify(x.w.clmUnsaved())), { conflict: false, why: 'ほかのプログラムが、データのファイルを使用中です。ほかのプログラムで開いている時は、閉じてください。', kept: false });
  const flushed = x.w.clmFlushBeforeUnload();
  await answer({ ok: true });
  assert.equal(await flushed, true);
  await good('確定');
  // 画面の移動
  change();
  await answer({ ok: false, error: 'EBUSY' });
  assert.equal(saved(), NG);
  x.A.goEditor('a');
  x.A.store.flushPending();
  await answer({ ok: true });
  await good('画面の移動');
  x.A.goHome();
  await pause(30);
  assert.match(saved(), /^保存済み/);
  x.app.close();
});

test('保存を止めている時も、閉じる前の確定は「保存できていない」と答え、書かない', async () => {
  const st = heldStorage();
  const x = await boot(st);
  title(x, 'a', '1');
  (await sent(st, 1)).done({ ok: false, conflict: true });
  await waitFor(() => x.d.querySelector('.save-conflict-bar'));
  assert.equal(await x.w.clmFlushBeforeUnload(), false);
  assert.equal(x.w.clmUnsaved().conflict, true);
  assert.equal(st.calls.length, 1);
  // ［この画面の内容を JSON で出力する］を押しても、選ぶボタンは残る
  const files = [];
  x.w.saveAPI = { choose: async () => ({ ticket: 't' }), text: async ({ text }) => { files.push(text); return { saved: true, ticket: 't', name: 'a.json' }; }, drop: async () => {} };
  const out = button(x.d.querySelector('.save-conflict-bar'), 'この画面の内容を JSON で出力する');
  out.click();
  await waitFor(() => files.length && !out.disabled, { label: '出力' });
  assert.equal(JSON.parse(files[0]).checklists[0].title, '1', 'まだ保存していない変更も入る');
  assert.deepEqual([st.calls.length, !!x.d.querySelector('.save-conflict-bar')], [1, true]);
  assert.equal(await x.w.clmExportAll(), true);
  x.app.close();
});

test('保存が 3 秒を超えたら「保存しています…」、10 秒を超えたら、ほかの窓を待っているか、時間がかかっているかを右上に表示する。検索の欄にいる間は変えない', async () => {
  const st = heldStorage();
  const x = await boot(st);
  const saved = () => x.d.querySelector('.tb-saved').textContent;
  const { adapter } = x.A.store;
  title(x, 'a', '1');
  await sent(st, 1);
  assert.equal(saved(), '');
  await waitFor(() => saved() === '保存しています…', { timeout: 5000, label: '3 秒' });
  assert.ok(Date.now() - adapter.running >= 2990);
  adapter.set({ running: Date.now() - 9900 });
  await waitFor(() => saved() === '保存に時間がかかっています。', { label: '10 秒' });
  st.waiting(true);
  await waitFor(() => saved() === 'ほかの窓の保存が終わるのを待っています。', { label: 'ほかの窓の印がある時' });
  st.waiting(false);
  await waitFor(() => saved() === '保存に時間がかかっています。', { label: '印がなくなった後' });
  st.calls[0].done({ ok: true });
  await waitFor(() => /^保存済み/.test(saved()), { label: '終わり' });
  // 検索の欄に入力先がある間は、幅を変えない
  const before = saved();
  x.d.getElementById('tb-search').focus();
  title(x, 'a', '2');
  await sent(st, 2);
  adapter.set({ running: Date.now() - 11000 });
  await pause(300);
  assert.equal(saved(), before);
  x.d.getElementById('tb-search').blur();
  await waitFor(() => saved() === '保存に時間がかかっています。', { label: '欄を離れた後' });
  st.calls[1].done({ ok: true });
  await waitFor(() => /^保存済み/.test(saved()), { label: '2 回目の終わり' });
  // 登録（名寄せ辞書など）の保存も、同じ所に表示する
  let end;
  const real = x.w.Date.now;
  x.A.showSaving(new Promise((r) => { end = r; }));
  x.w.Date.now = () => real() + 3100;
  adapter.set({});
  assert.equal(saved(), '保存しています…');
  x.w.Date.now = real;
  end();
  await waitFor(() => /^保存済み/.test(saved()), { label: '登録の終わり' });
  x.app.close();
});

test('一番上の通知: 保存の問題をいつも一番上にし、データの場所の知らせは、それが終わってから出す。同時に出すのは 2 つまで', async () => {
  const x = await boot(heldStorage());
  const N = x.w.CLMNotice;
  const make = (name, rank) => { const b = Object.assign(x.d.createElement('div'), { className: 'app-notice-bar' }); const m = Object.assign(x.d.createElement('span'), { className: 'app-notice-text' }); N.text(m, `${name}\n説明`); b.append(m); b.name = name; N.show(b, { rank }); return b; };
  const seen = () => [...x.d.querySelectorAll('body > .app-notice-bar')].map((b) => b.name);
  const place = make('場所', 'place');
  const old = make('壊れた', 'urgent');
  assert.deepEqual(seen(), ['壊れた', '場所']);
  const save = make('保存', 'save');
  assert.deepEqual(seen(), ['保存', '壊れた']);
  const ready = make('準備', 'urgent');
  assert.deepEqual(seen(), ['保存', '準備']);
  N.drop(ready);
  assert.deepEqual(seen(), ['保存', '壊れた'], '待っていた物を出す');
  N.drop(old);
  assert.deepEqual(seen(), ['保存'], 'データの場所の知らせは、まだ出さない');
  N.drop(save);
  assert.deepEqual(seen(), ['場所']);
  // 打っている間は、重ねる帯に、急ぐ物だけを出す
  const field = x.d.getElementById('tb-search');
  field.focus();
  make('保存', 'save');
  assert.deepEqual([[...x.d.querySelectorAll('#notice-float .app-notice-bar')].map((b) => b.name), seen()], [['保存'], ['場所']]);
  assert.equal(x.d.querySelector('#notice-float .app-notice-rest').textContent, '\n説明');
  field.blur();
  await waitFor(() => seen().join() === '保存', { label: '欄を離れた後' });
  N.drop(place);
  x.app.close();
});

test('閉じる前の確定は、書いている間に変えた内容と、失敗した保存も、書き終えるまで待つ', async () => {
  const st = heldStorage();
  const x = await boot(st);
  title(x, 'a', '1');
  await sent(st, 1);
  title(x, 'a', '2');
  let over = null;
  x.w.clmFlushBeforeUnload().then((r) => { over = r; });
  assert.equal(x.w.clmSaving(), true);
  st.calls[0].done({ ok: true });
  await sent(st, 2);
  assert.equal(over, null, '最新の内容を書き終えるまで待つ');
  st.calls[1].done({ ok: false, error: '通信が切れた' }); // 失敗した時は、もう一度書く
  await sent(st, 3);
  st.calls[2].done({ ok: true });
  await waitFor(() => over !== null, { label: '確定' });
  assert.deepEqual([over, st.titles(), x.w.clmSaving()], [true, ['1', '2', '2'], false]);
  x.app.close();
});

test('保存に失敗した時は、直すまで待たずに自動で保存し直す。できるまで理由を表示し、できたら消す。入力の位置は変えない', async () => {
  const st = heldStorage();
  const x = await boot(st);
  x.A.goEditor('a');
  const field = await waitFor(() => x.d.querySelector('#app textarea, #app input[type=text]'), { label: '欄' });
  field.focus();
  title(x, 'a', '1');
  const here = x.d.activeElement;
  (await sent(st, 1)).done({ ok: false, code: 'locked', error: 'ほかの窓の保存が終わらないため、保存できませんでした。' });
  const bar = await waitFor(() => x.d.querySelector('.save-retry-bar'), { label: '保存できていない事の表示' });
  assert.match(bar.textContent, /^保存できていません。もう一度保存しています。\nほかの窓で開いている CheckListMaker が、手順書を保存しています。/);
  assert.equal(x.d.activeElement, here);
  assert.equal(x.d.querySelector('.tb-saved').textContent, '保存できていません');
  (await sent(st, 2)).done({ ok: false, error: 'ENOSPC: no space left on device' });
  await waitFor(() => /ディスクの空き容量が足りません。/.test(bar.textContent), { label: '原因に合わせた文' });
  (await sent(st, 3)).done({ ok: true });
  await waitFor(() => !x.d.querySelector('.save-retry-bar'), { label: '表示を消す' });
  assert.deepEqual([st.titles(), x.A.store.adapter.lastError, x.d.activeElement === here], [['1', '1', '1'], null, true]);
  assert.match(x.d.querySelector('.tb-saved').textContent, /^保存済み/);
  x.app.close();
});

test('窓を閉じる前: ページ側が保存の途中と答えた時は、いつもの待ち時間を過ぎても、書き終えるまで待つ', async () => {
  const win = (saving, ms) => ({ isDestroyed: () => false, webContents: { executeJavaScript: (s) => (/clmSaving/.test(s) ? Promise.resolve(saving) : pause(ms).then(() => true)) } });
  assert.equal(await flushRenderer(win(true, 150), 30, 2000), true);
  assert.equal(await flushRenderer(win(false, 150), 30, 2000), false);
  assert.equal(await flushRenderer(win(true, 500), 30, 60), false, '上限で打ち切る');
});

// ---- 通信が遅い時の取り合い ---------------------------------------------------------------
test('鍵: 往復が遅くても、全員が取れる。同時に 2 つが持つことはなく、待っている窓を、ほかの窓が何度も追い越さない', async () => {
  const tokens = new Set();
  const late = (fn) => async (...a) => { await pause(20 + Math.random() * 20); const r = fn(...a); await pause(20 + Math.random() * 20); return r; };
  const windows = Array.from({ length: 4 }, () => D.createLock({ put: late((t) => { tokens.add(t); }), list: late(() => [...tokens]), drop: late((t) => { tokens.delete(t); }), beat: 300, stale: 3000, later: true }));
  let inside = 0;
  let most = 0;
  let turns = 0;
  const passed = [];
  await Promise.all(windows.map(async (w) => {
    for (let i = 0; i < 4; i++) {
      const from = turns;
      await w.run('x', async (hold) => { inside += 1; most = Math.max(most, inside); passed.push(turns - from); turns += 1; await pause(60); await hold(); inside -= 1; });
    }
  }));
  assert.equal(most, 1);
  assert.equal(turns, 16);
  assert.ok(Math.max(...passed) <= 7, `待つ間に、ほかの窓が取った回数: ${passed}`);
  await waitFor(() => !tokens.size, { label: '印を残さない' });
});

test('鍵: ほかの窓の印がある間だけ、待っている事を知らせる。保存先が遅いだけの時は知らせず、待つのをやめた時も元に戻す', async () => {
  const tokens = new Set();
  const make = (more) => D.createLock({ put: async (x) => { await pause(40); tokens.add(x); }, list: async () => { await pause(40); return [...tokens]; }, drop: async (x) => { tokens.delete(x); }, beat: 100, stale: 5000, wait: 6000, ...more });
  const heard = [];
  D.onWait((on) => heard.push(on));
  await make().run('x', async (hold) => { await pause(300); await hold(); });
  assert.deepEqual(heard, [false], '1 つの窓だけの時');
  let go;
  let inside;
  const began = new Promise((r) => { inside = r; });
  const first = make().run('x', () => { inside(); return new Promise((r) => { go = r; }); });
  await began;
  const second = make().run('x', async () => { assert.equal(heard.at(-1), false, '鍵を取った後'); });
  await waitFor(() => heard.at(-1) === true, { label: '待ち始め' });
  await assert.rejects(make({ wait: 200, stale: 90000 }).run('x', async () => {}), /ほかの窓の保存が終わらない/);
  assert.equal(heard.at(-1), true, 'まだ待っている窓がある');
  go();
  await Promise.all([first, second]);
  assert.deepEqual(heard, [false, true, false]);
});

test('鍵: タイマーが動かない間（裏に回ったタブ）も、読み書きの間に印を新しくすれば、ほかの窓に外されない', async (t) => {
  const tokens = new Set();
  const make = () => D.createLock({ put: async (x) => { tokens.add(x); }, list: async () => [...tokens], drop: async (x) => { tokens.delete(x); }, beat: 100, stale: 400, wait: 6000 });
  const [a, b] = [make(), make()];
  const order = [];
  const real = global.setInterval;
  t.after(() => { global.setInterval = real; });
  global.setInterval = () => 0;
  let inside;
  const began = new Promise((r) => { inside = r; });
  const first = a.run('x', async (hold) => { inside(); for (let i = 0; i < 12; i++) { await pause(100); await hold.beat(); } await hold(); order.push('a'); });
  await began;
  global.setInterval = real;
  await b.run('x', async (hold) => { order.push(`b${hold.taken.length}`); });
  await first;
  assert.deepEqual(order, ['a', 'b0']);
});

test('通信が遅い時（往復 120 ミリ秒・3 つの窓）: 待つだけで、すべての手順書が保存される。1 つの窓の保存は、一覧を 1 回だけ読む', async () => {
  const raw = await seeded(...[0, 1, 2].map((i) => checklist(`c${i}`, '元')));
  const lists = { n: 0 };
  const db = lateDb(raw, 120, (what) => { if (what === 'list locks') lists.n += 1; });
  const ws = [await open(db), await open(db), await open(db)];
  for (let n = -1; n !== lists.n; await pause(500)) n = lists.n; // 開く時の読み込みが終わるまで
  lists.n = 0;
  title(ws[0], 'c0', '1 つだけ');
  await ws[0].A.store.flushPending();
  assert.deepEqual([titleIn(raw, 'c0'), lists.n], ['1 つだけ', 1]);
  await waitFor(() => !keys(raw, 'locks/').length, { label: '鍵を外す' });
  for (let r = 0; r < 2; r++) {
    ws.forEach((w, i) => title(w, `c${i}`, `w${i}r${r}`));
    await Promise.all(ws.map((w) => w.A.store.flushPending()));
    assert.deepEqual([0, 1, 2].map((i) => titleIn(raw, `c${i}`)), [0, 1, 2].map((i) => `w${i}r${r}`));
  }
  assert.equal(ws.some((w) => w.A.store.adapter.lastError || w.d.querySelector('.save-retry-bar')), false);
  ws.forEach((w) => w.a.close());
});

// ---- 窓が止まった時 --------------------------------------------------------------------
// 窓ごと止まる（鍵を新しくする処理も止まる）ファイルの代わり。freeze(名前) の後の、その名前の処理から止まる
function freezingFs() {
  let gate = null;
  let at = null;
  const out = { freeze(name) { at = name; }, frozen: () => !!gate, thaw() { gate.open(); gate = null; } };
  for (const k of ['readFile', 'writeFile', 'readdir', 'stat', 'mkdir', 'rm', 'rename']) {
    out[k] = async (...a) => {
      if (at && k === at.name && at.test(String(a[1] || a[0]))) { at = null; gate = {}; gate.wait = new Promise((r) => { gate.open = r; }); }
      if (gate) await gate.wait;
      return fs.promises[k](...a);
    };
  }
  return out;
}
const SHORT = { stale: 400, beat: 100, wait: 4000 };

test('鍵を持つ窓が置き換えの直前で止まり、ほかの窓が先に保存した時: 登録は両方残る。手順書は、ほかの窓の内容を戻して選んでもらう', async () => {
  const dir = tempDir('clm-freeze-');
  const slow = freezingFs();
  const [A, B] = [D.createFiles(slow, path.sep, SHORT), D.createFiles(fs.promises, path.sep, SHORT)];
  const file = path.join(dir, 'claude-knowledge.json');
  const add = (x, id) => x.update(file, (v) => Object.assign(v, { m: { entries: ((v.m || {}).entries || []).concat({ id }) } }));
  await add(B, '0');
  slow.freeze({ name: 'rename', test: (p) => p === file });
  const first = add(A, 'A');
  await waitFor(() => slow.frozen(), { label: '止まる' });
  await add(B, 'B');
  await add(B, 'C');
  slow.thaw();
  await first;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).m.entries.map((e) => e.id).sort(), ['0', 'A', 'B', 'C']);
  // 手順書
  const [a, b] = [A.createState(dir), B.createState(dir)];
  await b.save(stateOf(checklist('p', '元')));
  await a.load();
  await b.load();
  slow.freeze({ name: 'rename', test: (p) => p === a.file });
  const late = a.save(stateOf(checklist('p', 'A の変更')));
  await waitFor(() => slow.frozen(), { label: '止まる' });
  assert.deepEqual(await b.save(stateOf(checklist('p', 'B の変更'))), { ok: true });
  slow.thaw();
  assert.equal((await late).conflict, true, '止まっていた窓に、選んでもらう');
  assert.equal(JSON.parse(fs.readFileSync(a.file, 'utf8')).checklists[0].title, 'B の変更');
  assert.deepEqual(await a.save(stateOf(checklist('p', 'A の変更')), true), { ok: true });
  assert.equal(JSON.parse(fs.readFileSync(a.file, 'utf8')).checklists[0].title, 'A の変更');
  fs.rmSync(dir, { recursive: true });
});

test('データベースで、鍵を持つ窓が書く直前で止まり、ほかの窓が先に保存した時も、ほかの窓の変更を消さない', async () => {
  const raw = await seeded(checklist('p', '元'), checklist('q', 'Q'));
  let gate = null;
  let armed = null;
  const db = Object.assign({}, raw, {
    doc(p) {
      const x = raw.doc(p);
      const stop = (fn, set) => async (...a) => {
        if (set && armed === p) { armed = null; gate = {}; gate.wait = new Promise((r) => { gate.open = r; }); }
        if (gate) await gate.wait;
        return fn(...a);
      };
      return Object.assign({}, x, { get: stop(x.get), set: stop(x.set, true), delete: stop(x.delete) });
    },
    collection: (n) => ({ limit: (m) => ({ get: async () => { if (gate) await gate.wait; return raw.collection(n).limit(m).get(); } }) }),
  });
  const [x, y] = [await open(db), await open(raw)];
  armed = 'checklists/p';
  title(x, 'p', 'X の変更');
  await waitFor(() => gate, { label: '止まる' });
  title(y, 'p', 'Y の変更');
  y.A.store.commit((s) => { s.checklists.push(checklist('n', 'Y が加えた')); });
  await y.A.store.flushPending(); // 残った印とみなすまで、8 秒待つ
  assert.deepEqual([titleIn(raw, 'p'), y.A.store.adapter.lastError], ['Y の変更', null]);
  gate.open();
  gate = null;
  await x.A.store.flushPending();
  assert.equal(titleIn(raw, 'p'), 'Y の変更');
  assert.deepEqual([...raw.docs.get('meta/state').order].sort(), ['n', 'p', 'q']);
  const bar = await waitFor(() => x.d.querySelector('.save-conflict-bar'), { label: '選んでもらう' });
  button(bar, 'この画面の内容で上書きする').click();
  await waitFor(() => titleIn(raw, 'p') === 'X の変更', { label: '上書き' });
  [x, y].forEach((w) => w.a.close());
});

test('ファイル: 書けたのに失敗と返った時は、自分の内容と見分けて、ほかのアプリの保存とは扱わない', async () => {
  const dir = tempDir('clm-tried-');
  let bad = false;
  const slow = Object.assign({}, fs.promises, { readFile: async (p, e) => { if (bad && p.endsWith('checklists.json')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return fs.promises.readFile(p, e); }, rename: async (...a) => { await fs.promises.rename(...a); if (a[1].endsWith('checklists.json')) bad = true; } });
  const st = D.createFiles(slow, path.sep).createState(dir);
  await assert.rejects(st.save(stateOf(checklist('p', '1'))), { code: 'EBUSY' });
  bad = false;
  slow.rename = fs.promises.rename;
  const ok = D.createFiles(fs.promises, path.sep).createState(dir);
  assert.deepEqual(await st.save(stateOf(checklist('p', '2'))), { ok: true });
  assert.equal((await ok.save(stateOf(checklist('p', '3')))).conflict, true, 'ほかのアプリの保存は、見分ける');
  fs.rmSync(dir, { recursive: true });
});

// ---- 残った物の片付け --------------------------------------------------------------------
test('壊れて残したファイルの中の画像は、そのファイルを消すまで残す。中を読めない時は、1 枚も消さない', async () => {
  const st = createMainStorage();
  fs.mkdirSync(st.imageDir, { recursive: true });
  const put = (n) => { const f = path.join(st.imageDir, imageId(n)); fs.writeFileSync(f, 'x'); age(f, 48); return `img:${imageId(n)}`; };
  const left = () => fs.readdirSync(st.imageDir).map((n) => Number(n.slice(0, 8))).sort();
  const file = path.join(st.dataDir, 'checklists.json');
  const broken = path.join(st.dataDir, 'checklists.json.broken-20261223-010203');
  fs.writeFileSync(file, stateOf(checklist('a', '一')));
  [1, 2].forEach(put);
  fs.writeFileSync(broken, '\0'.repeat(300));
  await st.sweepImages();
  assert.deepEqual(left(), [1, 2], '文字として読めない時');
  fs.writeFileSync(broken, stateOf(checklist('b', '二', [`img:${imageId(1)}`])).slice(0, -30));
  await st.sweepImages();
  assert.deepEqual(left(), [1, 2], '途中で切れている時');
  fs.writeFileSync(broken, stateOf(checklist('b', '二', [`img:${imageId(1)}`])).replace('"title":"二"', '"title":二"'));
  await st.sweepImages();
  assert.deepEqual(left(), [1]);
  fs.rmSync(broken);
  await st.sweepImages();
  assert.deepEqual(left(), []);
  // 開いた時の知らせに、残した場所と、消すまで画像も残すことを書く
  fs.writeFileSync(file, '{ 壊れた');
  const x = await boot(st);
  const bar = await waitFor(() => x.d.querySelector('.data-notice-bar'), { label: '知らせ' });
  assert.match(bar.textContent, /消すまでは、その中の手順書の画像も残します。不要になったら消してください: .*checklists\.json\.broken-/);
  x.app.close();
  st.cleanup();
});

test('デスクトップ版の窓の記録: 終える時に、待たずに消す。残った記録は、同じパソコンで次に開いた時に消し、ほかの窓の記録は残す', async () => {
  const st = createMainStorage();
  const at = path.join(st.dataDir, 'open-windows');
  const records = () => fs.readdirSync(at).sort();
  await st.ipc('storage:load');
  assert.equal(records().length, 1);
  const own = JSON.parse(fs.readFileSync(path.join(at, records()[0]), 'utf8')).owner;
  st.close();
  assert.deepEqual(records(), []);
  const put = (name, owner) => fs.writeFileSync(path.join(at, `${name}.json`), JSON.stringify({ at: Date.now(), images: [], ...(owner ? { owner } : {}) }));
  put('dead', { ...own, pid: 2 ** 22 + 12345 });
  put('alive', { ...own, pid: process.ppid });
  put('other', { ...own, host: 'よそのパソコン', pid: 2 ** 22 + 12345 });
  put('claude');
  await st.ipc('storage:load');
  assert.deepEqual(records().filter((n) => /^[a-z]+\.json$/.test(n)), ['alive.json', 'claude.json', 'other.json']);
  st.close();
  st.cleanup();
});

test('データベース: 途中で失敗した保存が残した 2 件目以降を、保存できた時と、24 時間の後に片付ける', async () => {
  const big = (t) => Object.assign(checklist('p', t), { note: 'あ'.repeat(200000) });
  const db = await seeded(big('元'));
  const count = keys(db, 'chunks/').length;
  assert.ok(count > 1);
  const x = await open(db);
  const real = db.doc;
  db.doc = (p) => { const r = real(p); return p === 'checklists/p' ? Object.assign(r, { set: async () => { throw new Error('切れた'); } }) : r; };
  title(x, 'p', '1');
  await x.A.store.flushPending();
  await x.A.store.flushPending(); // 同じ内容の保存し直しでは、増やさない
  assert.equal(keys(db, 'chunks/').length, count * 2);
  title(x, 'p', '2');
  await x.A.store.flushPending();
  assert.equal(keys(db, 'chunks/').length, count * 3);
  db.doc = real;
  await x.A.store.flushPending();
  assert.equal(titleIn(db, 'p'), '2');
  await waitFor(() => keys(db, 'chunks/').length === count && !keys(db, 'writes/').length, { label: '片付け' });
  x.a.close();
  // 閉じた窓が残した物
  const live = keys(db, 'chunks/')[0].replace(/^chunks\//, '').replace(/~\d+$/, '');
  const note = (id, at, key) => db.docs.set(`writes/${id}`, { at, path: 'checklists/p', keys: [{ key, n: 3 }] });
  for (const k of ['p~old', 'p~new']) for (const i of [1, 2]) db.docs.set(`chunks/${k}~${i}`, { c: 'x' });
  note('a', Date.now() - 25 * HOUR, 'p~old');
  note('b', Date.now() - 23 * HOUR, 'p~new');
  note('c', Date.now() - 25 * HOUR, live); // 使っている物
  db.docs.set('safe/meta~state', { at: Date.now() - 25 * HOUR });
  const y = await open(db);
  // 書けたのに、失敗と返った時（返事だけが届かない）。元の内容に戻しても、保存先に、戻す前の内容を残さない
  db.doc = (p) => { const r = real(p); return p === 'checklists/p' ? Object.assign(r, { set: async (v) => { await real(p).set(v); throw new Error('返事が届かない'); } }) : r; };
  title(y, 'p', '取り消す変更');
  await y.A.store.flushPending();
  db.doc = real;
  title(y, 'p', '2');
  await y.A.store.flushPending();
  assert.deepEqual([titleIn(db, 'p'), y.A.store.adapter.conflict], ['2', false]);
  await waitFor(() => !db.docs.has('writes/a') && !db.docs.has('writes/c'), { timeout: 8000, label: '24 時間の後の片付け' });
  assert.deepEqual(keys(db, 'chunks/').filter((k) => /p~(old|new)/.test(k)), ['chunks/p~new~1', 'chunks/p~new~2']);
  await waitFor(() => keys(db, 'writes/').length === 1, { label: '書き直しの記録の片付け' });
  assert.deepEqual([keys(db, 'chunks/').length, keys(db, 'safe/').length], [count + 2, 0]);
  y.a.close();
});

test('データベース: 一部が欠けた手順書があっても、画像の片付けを続ける。読める部分を出力するか、このまま残すかを選べる', async () => {
  const saved = Date.now() - 100 * HOUR;
  const db = fakeDb();
  const list = checklist('p', '欠けた手順書', [`img:${imageId(1)}`]);
  list.sections[0].items.push({ id: 'p-2', text: '読める手順 2', images: [] });
  const text = JSON.stringify(list);
  db.docs.set('checklists/p', { id: 'p', n: 2, updatedAt: saved, c0: text.slice(0, -4) });
  db.docs.set('checklists/q', { id: 'q', n: 1, updatedAt: 1, c0: JSON.stringify(checklist('q', 'Q')) });
  db.docs.set('meta/state', { order: ['p', 'q'], settings: { theme: 'auto' } });
  const put = (n, v) => db.docs.set(`images/${imageId(n)}`, Object.assign({ mime: 'image/png', n: 1, c0: 'AAAA' }, v));
  put(1, { addedAt: saved - HOUR }); // 読める部分で使っている
  put(2, { addedAt: saved - HOUR }); // 欠けた部分で使っていたかもしれない
  put(3, { addedAt: saved + 40 * HOUR }); // 手順書を保存した後に加えた
  put(4, { addedAt: saved + 40 * HOUR, found: true }); // 加えた時刻が分からない
  const fake = fakeClaude({ db });
  const a = bootArtifact(fake);
  await a.api();
  await waitFor(() => !db.docs.has(`images/${imageId(3)}`), { timeout: 8000, label: '使っていない画像を消す' });
  assert.deepEqual([1, 2, 4].map((n) => db.docs.has(`images/${imageId(n)}`)), [true, true, true]);
  const bar = a.document.querySelector('.artifact-damaged-notice');
  assert.match(bar.textContent, /「欠けた手順書」: 読める手順 2 件\n［このまま残す］を押すと、次からは知らせません。/);
  button(bar, '読める部分を出力する').click();
  await waitFor(() => fake.saved.length, { label: '出力' });
  const out = JSON.parse(fake.saved[0].data).checklists[0];
  assert.equal(out.title, '欠けた手順書（読める部分）');
  assert.deepEqual(out.sections.flatMap((s) => s.items.map((i) => i.text)), ['手順', '読める手順 2']);
  assert.equal(out.sections.flatMap((s) => s.items)[0].images[0], 'data:image/png;base64,AAAA');
  await waitFor(() => /読める部分を出力しました。/.test(bar.textContent), { label: '出力した事の表示' });
  button(bar, 'このまま残す').click();
  await waitFor(() => !a.document.querySelector('.artifact-damaged-notice'), { label: '通知を消す' });
  a.close();
  const b = bootArtifact(fakeClaude({ db }));
  await b.api();
  assert.equal(b.document.querySelector('.artifact-damaged-notice'), null, '選んだ後は、知らせない');
  assert.ok(db.docs.has('checklists/p'), 'データベースからは消さない');
  b.close();
});

// ---- 見つからない画像の、HTML の出力と取り込み ------------------------------------------------
test('見つからない画像を HTML に出力して取り込み直しても、代わりの絵を手順書の画像にしない。元の参照に戻す', async () => {
  const st = createMainStorage();
  const gone = `img:${imageId(9)}`;
  await st.ipc('storage:load');
  const { ref } = await st.ipc('image:save', PX_PNG);
  await st.ipc('storage:save', stateOf(checklist('a', '一', [gone, ref])));
  const app = bootApp({ storage: st });
  const t = await app.api();
  const A = app.window.__clmApp;
  const { text } = await A.aiBridge.exportPayload('a', 'html');
  const back = t.parseChecklistFromHtml(text);
  const images = back.sections[0].items[0].images;
  assert.match(images[0], new RegExp(`^data:image/.+#${gone}$`), '出力では、代わりの絵を表示する');
  assert.equal(images[1], PX_PNG);
  const count = fs.readdirSync(st.imageDir).length;
  await t.absorbChecklistImages(back);
  assert.equal(images[0], gone);
  assert.match(images[1], /^img:/);
  assert.equal(fs.readdirSync(st.imageDir).length, count + 1, '代わりの絵を画像として保存しない');
  assert.doesNotMatch((await t.materializeChecklist(A.store.state.checklists[0])).sections[0].items[0].images[0], /#img:/, 'ほかの出力には付けない');
  app.close();
  st.cleanup();
});

test('データベース: 読める手順が 1 件もない手順書は、「読める手順はありません」と書く', async () => {
  const db = fakeDb();
  const text = JSON.stringify(checklist('p', '欠けた手順書'));
  db.docs.set('checklists/p', { id: 'p', n: 2, updatedAt: 1, c0: text.slice(0, text.indexOf('"sections"')) });
  db.docs.set('meta/state', { order: ['p'], settings: { theme: 'auto' } });
  const a = bootArtifact(fakeClaude({ db }));
  await a.api();
  const bar = await waitFor(() => a.document.querySelector('.artifact-damaged-notice'), { label: '知らせ' });
  assert.match(bar.textContent, /: 読める手順はありません\n/);
  assert.deepEqual([...bar.querySelectorAll('button')].map((b) => b.textContent).filter((x) => /出力/.test(x)), []);
  a.close();
});
