'use strict';
// 保存したデータが失われないことの試験（docs/spec-file-storage-migration.md「同時の保存と画像の削除」、docs/spec-claude-edition-mcp.md 6.4）
//   - 使っていない画像の削除: 24 時間以内の画像、消す直前に使っている画像、ほかの窓で使っている画像を消さない
//   - 同時の保存: 名寄せ辞書などの記録、手順書、設定のファイル
//   - 壊れたファイル: 読める分を戻し、壊れたファイルを残し、知らせる
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PX_PNG, waitFor, createMainStorage, bootApp } = require('./harness');
const { fakeDb, fakeClaude, bootArtifact } = require('./artifact-harness');
const { pause, slowDb, slowFs, checklist, stateOf, age, tempDir } = require('./save-harness');
const D = require('../data-files');

const HOUR = 60 * 60 * 1000;
const imageId = (n) => `${String(n).padStart(8, '0')}-1111-2222-3333-444444444444.png`;
const putImage = (st, n, hours) => { const f = path.join(st.imageDir, imageId(n)); fs.mkdirSync(st.imageDir, { recursive: true }); fs.writeFileSync(f, 'x'); age(f, hours); return `img:${imageId(n)}`; };
const names = (dir) => fs.readdirSync(dir).sort();

test('画像の削除（ファイル）: 加えて 24 時間以内の画像と、消す直前の手順書・.bak・ほかの窓で使っている画像は消さない', async () => {
  const st = createMainStorage();
  const refs = [1, 2, 3, 4, 5].map((n) => putImage(st, n, n === 5 ? 23 : 25));
  await st.ipc('storage:save', stateOf(checklist('a', '一', [refs[0]])));
  await st.ipc('storage:save', stateOf(checklist('a', '二', [])));
  // ほかの窓: 保存していない内容で 3 を使っている
  const other = D.createFiles(fs.promises, path.sep).createImages(st.dataDir);
  await other.open();
  other.note(`"${refs[2]}"`, true);
  await waitFor(() => names(path.join(st.dataDir, 'open-windows')).some((n) => fs.readFileSync(path.join(st.dataDir, 'open-windows', n), 'utf8').includes(refs[2].slice(4))), { label: '窓の記録' });
  await st.sweepImages();
  assert.deepEqual(names(st.imageDir), [1, 3, 5].map(imageId), '.bak（1）・ほかの窓（3）・24 時間以内（5）を残す');
  await other.close();
  await st.ipc('storage:save', stateOf(checklist('a', '三', [])));
  await st.sweepImages();
  assert.deepEqual(names(st.imageDir), [1, 5].map(imageId), 'この窓で開いてから使った 1 は、元に戻すで戻ることがあるため残す');
  st.cleanup();
});

test('画像の削除（ファイル）: 確かめられない時は 1 枚も消さない', async () => {
  const st = createMainStorage();
  putImage(st, 1, 48);
  const state = path.join(st.dataDir, 'checklists.json');
  const windows = path.join(st.dataDir, 'open-windows');
  const left = async (why) => { await st.sweepImages(); assert.deepEqual(names(st.imageDir), [imageId(1)], why); };
  await left('手順書のファイルがない時');
  fs.writeFileSync(state, '{ 壊れた');
  await left('手順書のファイルが壊れている時');
  fs.writeFileSync(state, stateOf(checklist('a', '一')));
  fs.writeFileSync(`${state}.bak`, stateOf(checklist('a', '前', [`img:${imageId(1)}`])));
  await left('1 つ前の内容（.bak）で使っている時');
  fs.rmSync(`${state}.bak`);
  fs.mkdirSync(windows, { recursive: true });
  const w = path.join(windows, 'x.json');
  fs.writeFileSync(w, JSON.stringify({ at: 1, images: null }));
  await left('ほかの窓が読み込みの途中の時');
  fs.writeFileSync(w, '{');
  await left('ほかの窓の記録を読めない時');
  age(w, 24 * 8);
  await st.sweepImages();
  assert.deepEqual([names(st.imageDir), names(windows)], [[], []], '7 日より長く更新のない窓の記録は、閉じた窓の物とみなす');
  st.cleanup();
});

test('画像の削除: 消す直前に読み直し、途中で失敗した時はそこで止める', async () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ name: String(i), addedAt: Date.now() - 30 * HOUR }));
  let calls = 0;
  const removed = [];
  await D.sweepImages({ images: async () => items, remove: async (x) => { removed.push(x.name); }, used: async () => { calls += 1; return new Set(calls === 1 ? [] : ['0', '1']); } });
  assert.deepEqual([removed.length, removed.includes('0')], [23, false], '調べた後に使われた画像を残す');
  removed.length = 0;
  calls = 0;
  assert.equal(await D.sweepImages({ images: async () => items, remove: async (x) => { removed.push(x.name); }, used: async () => { calls += 1; return calls > 2 ? null : new Set(); } }), 10);
  assert.equal(removed.length, 10);
  await assert.rejects(D.sweepImages({ images: async () => items, remove: async () => { throw new Error('通信'); }, used: async () => new Set() }));
});

test('画像の削除（データベース）: 開いた直後と、ほかの窓を開いた直後に加えた画像を消さない。時刻のない画像は、見つけた時刻を書いて残す', async () => {
  const db = fakeDb();
  const old = Date.now() - 30 * HOUR;
  const put = (n, addedAt) => db.docs.set(`images/${imageId(n)}`, Object.assign({ mime: 'image/png', n: 1, c0: 'AAAA' }, addedAt ? { addedAt } : {}));
  put(1, old); // 手順書で使っている
  put(2, old); // どこでも使っていない
  put(3); // 時刻がない
  put(4, old); // 並びにない手順書だけが使っている
  const list = checklist('a', '一', [`img:${imageId(1)}`]);
  db.docs.set('checklists/a', { id: 'a', n: 1, updatedAt: 1, c0: JSON.stringify(list) });
  db.docs.set('checklists/lost', { id: 'lost', n: 1, updatedAt: 1, c0: JSON.stringify(checklist('lost', '並びにない', [`img:${imageId(4)}`])) });
  db.docs.set('meta/state', { order: ['a'], settings: { theme: 'auto' } });
  const a = bootArtifact(fakeClaude({ db }));
  await a.api();
  const [S, A] = [a.window.storageAPI, a.window.__clmApp];
  const early = await S.imageSave(PX_PNG); // 開いた直後
  A.store.commit((s) => { s.checklists[0].sections[0].items[0].images = [early.ref]; });
  await A.store.flushPending();
  const second = bootArtifact(fakeClaude({ db })); // ほかの窓
  await second.api();
  const later = await S.imageSave(PX_PNG); // 保存していない
  await pause(4300);
  const has = (ref) => db.docs.has(`images/${ref.replace('img:', '')}`);
  assert.deepEqual([has(early.ref), has(later.ref)], [true, true]);
  assert.deepEqual([1, 2, 3, 4].map((n) => has(imageId(n))), [true, false, true, true], '1 は、元に戻すで戻るため残す');
  assert.ok(Date.now() - db.docs.get(`images/${imageId(3)}`).addedAt < HOUR);
  assert.ok(Date.now() - db.docs.get(`images/${later.ref.slice(4)}`).addedAt < HOUR, '加えた時刻を書く');
  assert.equal([...db.docs.keys()].filter((k) => k.startsWith('windows/')).length, 2);
  a.close();
  second.close();
});

// ---- 同時の保存 ----------------------------------------------------------------------
const tableOf = (w) => w.CLMKnowledge.create({ get: (n) => w.storageAPI.knowledgeGet(n), save: (n, r) => w.storageAPI.knowledgeSave(n, r) });
test('同時の保存（データベース）: 2 つの窓で同じ記録へ登録しても、両方が残る', async () => {
  const db = slowDb(fakeDb());
  const apps = [bootArtifact(fakeClaude({ db })), bootArtifact(fakeClaude({ db }))];
  for (const a of apps) await a.api();
  const [A, B] = apps.map((a) => tableOf(a.window));
  for (let i = 0; i < 12; i++) await Promise.all([A.put('memory', { scope: '共通', text: `A${i}` }), B.put('memory', { scope: '共通', text: `B${i}` })]);
  assert.equal(db.docs.get('meta/claude_memory').entries.length, 24);
  await waitFor(() => ![...db.docs.keys()].some((k) => k.startsWith('locks/')), { label: '鍵の印を残さない' });
  apps.forEach((a) => a.close());
});

test('同時の保存（ファイル）: 3 か所から同じファイルへ書いても、すべて残り、.bak も読める', async () => {
  const dir = tempDir('clm-conc-');
  const file = path.join(dir, 'claude-knowledge.json');
  await Promise.all([0, 1, 2].map(async (w) => {
    const files = D.createFiles(slowFs(fs.promises, 2), path.sep); // 窓ごとに別
    for (let i = 0; i < 12; i++) {
      await files.update(file, (all) => Object.assign(all, { shared: { entries: ((all.shared || {}).entries || []).concat({ id: `${w}-${i}` }) }, [`own${w}`]: { entries: [{ id: String(i) }] } }));
    }
  }));
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(new Set(v.shared.entries.map((e) => e.id)).size, 36);
  assert.deepEqual([0, 1, 2].map((w) => v[`own${w}`].entries[0].id), ['11', '11', '11']);
  assert.ok(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).shared.entries.length === 35);
  assert.deepEqual([names(dir), names(path.join(dir, 'locks'))], [['claude-knowledge.json', 'claude-knowledge.json.bak', 'locks'], []]);
  fs.rmSync(dir, { recursive: true });
});

test('鍵: 閉じた窓が残した印は、時間で外す。鍵を失った時は書かない', async () => {
  const tokens = new Set(['x~old']);
  const lock = (beat = 40) => D.createLock({ put: async (t) => { tokens.add(t); }, list: async () => [...tokens], drop: async (t) => { tokens.delete(t); }, wait: 1500, stale: 200, beat });
  const t0 = Date.now();
  assert.equal(await lock().run('x', async () => 'ok'), 'ok');
  assert.ok(Date.now() - t0 >= 200);
  assert.equal(await lock().run('x', async (hold) => { const t = [...tokens]; await pause(300); await hold(); assert.ok(!t.some((x) => x.startsWith('x~') && tokens.has(x))); return 1; }), 1, '長い処理の間は、印を替えて持ち続ける');
  await assert.rejects(lock(5000).run('x', async (hold) => { tokens.clear(); await pause(150); await hold(); }), { code: 'lock_lost' });
  tokens.clear();
  const none = D.createLock({ put: async () => {}, list: async () => null, drop: async () => {}, wait: 100 });
  await assert.rejects(none.run('x', async () => 1), { code: 'locked' }, '保存先の答えを確かめられない時は、書かない');
  assert.equal(tokens.size, 0);
});

test('同時の保存（データベースの手順書）: 別々の手順書の変更と追加は両方残る。同じ手順書を変えた時は、保存を止めて選んでもらう', async () => {
  const db = slowDb(fakeDb());
  const open = async () => { const a = bootArtifact(fakeClaude({ db })); await a.api(); return { a, A: a.window.__clmApp, d: a.document }; };
  const first = await open();
  first.A.store.commit((s) => { s.checklists = [checklist('p', '手順書 P'), checklist('q', '手順書 Q')]; });
  await first.A.store.flushPending();
  first.a.close();
  const [x, y] = [await open(), await open()];
  const title = (w, id, t) => w.A.store.commit((s) => { s.checklists.find((c) => c.id === id).title = t; });
  const flush = () => Promise.all([x, y].map((w) => w.A.store.flushPending()));
  title(x, 'p', 'X が直した');
  title(y, 'q', 'Y が直した');
  x.A.store.commit((s) => { s.checklists.push(checklist('x1', 'X が加えた')); });
  y.A.store.commit((s) => { s.checklists.push(checklist('y1', 'Y が加えた')); });
  await flush();
  const z = await open();
  assert.deepEqual([...z.A.store.state.checklists.map((c) => c.title)].sort(), ['X が加えた', 'X が直した', 'Y が加えた', 'Y が直した'].sort());
  // 片方が消し、もう片方は別の物を直す
  x.A.store.commit((s) => { s.checklists = s.checklists.filter((c) => c.id !== 'x1'); });
  title(y, 'y1', 'Y がもう一度直した');
  await flush();
  assert.deepEqual([...db.docs.get('meta/state').order].sort(), ['p', 'q', 'y1']);
  assert.equal([x, y].some((w) => w.d.querySelector('.save-conflict-bar')), false);
  // 同じ手順書を両方で直す
  title(x, 'p', 'X の 2 回目');
  await flush();
  title(y, 'p', 'Y の 2 回目');
  await flush();
  assert.ok(y.d.querySelector('.save-conflict-bar'));
  assert.match(db.docs.get('checklists/p').c0, /X の 2 回目/);
  [...y.d.querySelectorAll('.save-conflict-bar button')].find((b) => b.textContent === 'この画面の内容で上書きする').click();
  await waitFor(() => /Y の 2 回目/.test(db.docs.get('checklists/p').c0) && !y.d.querySelector('.save-conflict-bar'), { label: '上書き' });
  assert.deepEqual([...db.docs.get('meta/state').order].sort(), ['p', 'q', 'y1'], 'ほかの窓が加えた手順書は、上書きでも残す');
  [x, y, z].forEach((w) => w.a.close());
});

test('データベースの手順書: 書いている途中で止まっても前の内容を読める。一部が欠けた手順書は飛ばして開き、消さない', async () => {
  const db = fakeDb();
  const big = (t) => Object.assign(checklist('p', t), { note: t + 'あ'.repeat(200000) + t });
  const open = async () => { const a = bootArtifact(fakeClaude({ db })); await a.api(); return { a, A: a.window.__clmApp, d: a.document }; };
  const x = await open();
  x.A.store.commit((s) => { s.checklists = [big('前の内容'), checklist('q', '短い')]; });
  await x.A.store.flushPending();
  // 2 件目以降を書いた後、1 件目を書く前に止まる
  const real = db.doc;
  db.doc = (p) => { const r = real(p); return p === 'checklists/p' ? Object.assign(r, { set: async () => { throw new Error('通信が切れた'); } }) : r; };
  x.A.store.commit((s) => { s.checklists[0] = big('新しい内容'); });
  await x.A.store.flushPending();
  db.doc = real;
  x.a.close();
  const y = await open();
  assert.equal(y.A.store.state.checklists[0].title, '前の内容');
  assert.ok(y.A.store.state.checklists[0].note.endsWith('あ前の内容'), '2 件目以降も前の内容');
  y.a.close();
  for (const k of [...db.docs.keys()]) if (k.startsWith('chunks/p~')) db.docs.delete(k);
  const z = await open();
  assert.deepEqual([...z.A.store.state.checklists.map((c) => c.id)], ['q']);
  assert.match(z.d.querySelector('.artifact-damaged-notice').textContent, /手順書 1 件は、保存したデータの一部が欠けているため、読み込めませんでした。/);
  z.A.store.commit((s) => { s.checklists.push(checklist('r', '後から')); });
  await z.A.store.flushPending();
  assert.deepEqual([...db.docs.get('meta/state').order], ['p', 'q', 'r'], '読めない手順書も、並びに残す');
  assert.ok(db.docs.has('checklists/p'));
  z.a.close();
});

// ---- 壊れたファイル ---------------------------------------------------------------------
test('壊れたファイル: 手順書のデータの両方が壊れていても、読める手順書を戻し、壊れた物を残して知らせる', async () => {
  const st = createMainStorage();
  const file = path.join(st.dataDir, 'checklists.json');
  fs.mkdirSync(st.dataDir, { recursive: true });
  const main = stateOf(checklist('a', '新しい A'), checklist('b', 'B'), checklist('c', 'C'));
  const bak = stateOf(checklist('a', '前の A'), checklist('d', 'D'), checklist('e', 'E'));
  fs.writeFileSync(file, main.slice(0, main.indexOf('"C"') + 1)); // c の途中で切れた
  fs.writeFileSync(`${file}.bak`, bak.replace('"title":"D"', '"title":D"')); // d だけが壊れた
  const app = bootApp({ storage: st });
  await app.api();
  const A = app.window.__clmApp;
  assert.deepEqual([...A.store.state.checklists.map((c) => c.title)], ['新しい A', 'E', 'B']);
  const bar = await waitFor(() => app.document.querySelector('.data-notice-bar'), { label: '知らせ' });
  assert.match(bar.textContent, /手順書のデータのファイルが壊れていたため、読めた手順書 3 件を戻しました。/);
  const kept = names(st.dataDir).filter((n) => n.includes('.broken-'));
  assert.equal(kept.length, 2);
  assert.equal(fs.readFileSync(path.join(st.dataDir, kept.find((n) => !n.includes('.bak'))), 'utf8'), main.slice(0, main.indexOf('"C"') + 1));
  A.store.commit((s) => { s.checklists[0].title = '続けて直す'; });
  await A.store.flushPending();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, '続けて直す');
  assert.equal(app.document.querySelector('.save-conflict-bar'), null);
  app.close();
  st.cleanup();
});

test('壊れたファイル: 本体だけが壊れている時は .bak に、本体の読める分を重ねる。壊れた内容で .bak を上書きしない', async () => {
  const dir = tempDir('clm-broken-');
  const file = path.join(dir, 'claude-knowledge.json');
  const files = D.createFiles(fs.promises, path.sep);
  const row = (id, text) => ({ id, text });
  const old = { claude_memory: { entries: [row('1', '前'), row('2', '残る')] }, name_dictionary: { entries: [{ wrong: 'x', right: 'y' }] } };
  const now = { claude_memory: { entries: [row('1', '後'), row('3', '加えた')] }, name_dictionary: { entries: [{ wrong: 'x', right: 'y' }] } };
  fs.writeFileSync(`${file}.bak`, JSON.stringify(old, null, 1));
  const text = JSON.stringify(now, null, 1);
  fs.writeFileSync(file, text.slice(0, text.indexOf('name_dictionary') + 30));
  let told = null;
  const { value } = await files.read(file, { rescue: D.rescueKnowledge, onBroken: (b) => { told = b; } });
  assert.deepEqual(value.claude_memory.entries.map((r) => r.text), ['後', '残る', '加えた']);
  assert.deepEqual(value.name_dictionary.entries, [{ wrong: 'x', right: 'y' }]);
  assert.deepEqual([told.count, told.kept.length], [4, 1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')), old);
  // 使用中のファイルは、待っても読めない時に失敗し、.bak を使わない
  const busy = D.createFiles(Object.assign({}, fs.promises, { readFile: async (p, e) => { if (p === file) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return fs.promises.readFile(p, e); } }), path.sep);
  await assert.rejects(busy.update(file, () => ({})));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).claude_memory.entries.length, 3);
  // 手順書: 開いた後に本体が壊れていた時の上書きでも、.bak は前の正しい内容のまま、壊れた物は残す
  const state = files.createState(dir);
  await state.save(stateOf(checklist('a', '1')));
  await state.save(stateOf(checklist('a', '2')));
  fs.writeFileSync(state.file, '{ 壊れた');
  assert.deepEqual([(await state.save(stateOf(checklist('a', '3')))).conflict, (await state.save(stateOf(checklist('a', '3')), true)).ok], [true, true]);
  assert.equal(JSON.parse(fs.readFileSync(`${state.file}.bak`, 'utf8')).checklists[0].title, '1');
  assert.equal(names(dir).filter((n) => n.startsWith('checklists.json.broken-')).length, 1);
  fs.rmSync(dir, { recursive: true });
});

test('手順書のデータを読めない時（使用中など）は、空のデータで始めず、知らせる（デスクトップ版）', async () => {
  const app = bootApp({ storage: { ipc: async (ch) => (ch === 'storage:load' ? { ok: false, error: 'EBUSY: 使用中' } : { ok: true }) } });
  await app.api();
  const bar = await waitFor(() => app.document.querySelector('.data-notice-bar'), { label: '知らせ' });
  assert.match(bar.textContent, /手順書のデータを読み込めませんでした（ほかのプログラムが使用中です）。いつものデータは、消さずに残しています。/);
  app.close();
});

// ---- 見つからない画像 --------------------------------------------------------------------
test('見つからない画像: 画面と出力では「画像が見つかりません」の絵にし、JSON と手順書では参照を残す。編集は開かない', async () => {
  const st = createMainStorage();
  const gone = `img:${imageId(9)}`;
  await st.ipc('storage:load');
  await st.ipc('storage:save', stateOf(checklist('a', '一', [gone])));
  const app = bootApp({ storage: st });
  const t = await app.api();
  const A = app.window.__clmApp;
  const words = (url) => decodeURIComponent(url);
  A.goEditor('a');
  const img = await waitFor(() => app.document.querySelector(`img[data-img-ref="${gone}"]`), { label: '画像' });
  await waitFor(() => /画像が見つかりません/.test(words(img.src)), { label: '代わりの絵' });
  const c = A.store.state.checklists[0];
  assert.match(words(t.resolveImageSync(gone)), /画像が見つかりません/, '描き直した時も、読み込み中の四角に戻さない');
  assert.match(words((await t.materializeChecklist(c)).sections[0].items[0].images[0]), /画像が見つかりません/);
  assert.equal((await t.materializeState(A.store.state)).checklists[0].sections[0].items[0].images[0], gone);
  assert.match((await A.aiBridge.exportPayload('a', 'json')).text, new RegExp(gone));
  img.dispatchEvent(new app.window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => /画像が見つからないため、編集できません。この画像を削除して、もう一度追加してください。/.test(app.document.body.textContent), { label: '編集できない理由' });
  assert.equal(app.document.querySelector('.ie-overlay, .ie-notice'), null);
  A.store.commit((s) => { s.checklists[0].title = '保存する'; });
  await A.store.flushPending();
  assert.match(fs.readFileSync(path.join(st.dataDir, 'checklists.json'), 'utf8'), new RegExp(gone), '保存しても参照は残る');
  app.close();
  st.cleanup();
});

test('画像を読めなかった時（通信など）は、少し待って読み直す。原寸だけがない時は、サムネを出力に使う', async () => {
  const st = createMainStorage();
  await st.ipc('storage:load');
  const { ref } = await st.ipc('image:save', PX_PNG);
  const list = checklist('a', '一', [ref]);
  list.sections[0].items[0].imagesFull = [`img:${imageId(9)}`];
  await st.ipc('storage:save', stateOf(list));
  let fails = 2;
  const app = bootApp({ storage: { ipc: (ch, ...a) => (ch === 'image:get' && a[0] === ref && fails-- > 0 ? Promise.resolve({ ok: false, error: '通信' }) : st.ipc(ch, ...a)) } });
  const t = await app.api();
  const out = await t.materializeChecklist(app.window.__clmApp.store.state.checklists[0]);
  assert.deepEqual([...out.sections[0].items[0].images], [PX_PNG]);
  app.close();
  st.cleanup();
});
