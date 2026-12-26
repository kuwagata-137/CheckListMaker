'use strict';
// Claude 版（Artifact 版）の試験（v1.1.0。docs/spec-claude-edition-mcp.md 5〜8 章）
//   - tools/build-artifact.js が作る index.html の形
//   - artifact-boot.js の保存（Artifact のデータベースに分けて保存し、読み戻す）と出力
// Claude（sample）・データベース（db）・ダウンロード（downloads）は、同じ形の偽の窓口を使う。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { TextEncoder } = require('util');
const { ROOT, waitFor } = require('./harness');
const { buildHtml, DXTM, PANEL, TITLE } = require('../tools/build-artifact');
const { LIMIT, fakeClaude, bootArtifact, click } = require('./artifact-harness');

test('build-artifact: 題・検索用の説明・部品の読み込み順', () => {
  const html = buildHtml();
  // 題には、package.json の版を付ける
  const version = require('../package.json').version;
  assert.equal(TITLE, `CheckListMaker（Claude 版）v${version}`);
  assert.ok(html.includes(`<title>${TITLE}</title>`));
  assert.match(html, /<title>CheckListMaker（Claude 版）v\d+\.\d+\.\d+<\/title>\s*<meta name="claude:search" content="[^"]+" \/>/);
  // パソコンのファイルを使う許可の宣言（6.1）
  const m = /<script type="application\/json" id="claude-artifacts-manifest">([^<]+)<\/script>/.exec(html);
  assert.ok(m, '許可の宣言');
  assert.deepEqual(JSON.parse(m[1]), { permissions: ['full-access'] });
  const boot = html.indexOf('<script src="artifact-boot.js"></script>');
  const ops = html.indexOf('<script src="checklist-ops.js"></script>');
  assert.ok(boot > 0 && boot < ops, 'artifact-boot.js は checklist-ops.js より前');
  const tail = html.slice(html.lastIndexOf('</body>') - 3000);
  let at = -1;
  for (const f of DXTM.map((x) => `dxtm/${x}`).concat(PANEL)) {
    const i = tail.indexOf(`<script src="${f}"></script>`);
    assert.ok(i > at, `${f} の順序`);
    at = i;
  }
});

test('artifact-boot: 大きな手順書を 256KiB 以内に分けて保存し、開き直すと同じ内容で読み戻す', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  const t = await app.api();
  const w = app.window;
  assert.equal(w.__CLM_ARTIFACT__, true);
  // 日本語の長い本文の手順を 20 個（1 字 3 バイト。合わせて約 110 万バイト）
  const long = '<p>' + '議事メモの内容を手順の本文に反映する。'.repeat(900) + '</p>';
  const stepsSpec = Array.from({ length: 20 }, (_, i) => ({ text: `手順 ${i + 1}`, body: long }));
  const r = await w.__clmApp.aiBridge.apply([{ op: 'createChecklist', title: '大きな手順書', sections: [{ title: '準備', steps: stepsSpec }] }]);
  assert.deepEqual([...r.rejected], []);
  assert.equal(r.created.length, 1);
  const id = r.created[0];
  await waitFor(() => fake.db.docs.has('meta/state') && fake.db.docs.has(`checklists/${id}`), { timeout: 8000, label: '保存' });
  const head = fake.db.docs.get(`checklists/${id}`);
  assert.ok(head.n >= 6, `分けた件数 ${head.n}`);
  for (const [k, v] of fake.db.docs) assert.ok(new TextEncoder().encode(JSON.stringify(v)).length <= LIMIT, `${k} の大きさ`);
  const bodyLen = w.__clmApp.M.findChecklist(w.__clmApp.store.state, id).sections[0].items[0].body.length;
  app.close();

  // 開き直す（同じデータベース）
  const fake2 = fakeClaude({ db: fake.db });
  const app2 = bootArtifact(fake2);
  await app2.api();
  const c = app2.window.__clmApp.M.findChecklist(app2.window.__clmApp.store.state, id);
  assert.ok(c, '読み戻した手順書');
  assert.equal(c.sections[0].items[0].body.length, bodyLen);
  assert.ok(c.sections[0].items[0].body.includes('議事メモの内容'));
  assert.equal(app2.document.querySelector('.artifact-db-warning'), null);

  // 削除すると、分けた件もデータベースから消える
  app2.window.__clmApp.store.commit((s) => { s.checklists = s.checklists.filter((x) => x.id !== id); });
  await waitFor(() => !fake.db.docs.has(`checklists/${id}`) && ![...fake.db.docs.keys()].some((k) => k.startsWith(`chunks/${id}~`)), { timeout: 8000, label: '削除' });
  app2.close();
});

test('artifact-boot: データベースを使えない時は、画面の上に知らせる', async () => {
  const fake = fakeClaude();
  fake.runtime.use = async (name) => { if (name === 'db') throw new Error('not signed in'); return null; };
  const app = bootArtifact(fake);
  await app.api();
  await waitFor(() => app.document.querySelector('.artifact-db-warning'), { label: '通知' });
  assert.match(app.document.querySelector('.artifact-db-warning').textContent, /データを保存できません/);
  // 保存先がない間は、画像も dataURL のまま手順書に入れる（データベースに保存しようとして失敗しない）
  const t = await app.api();
  const { PX_JPEG } = require('./harness');
  assert.equal(await t.storeImage(PX_JPEG), PX_JPEG);
  app.close();
});

test('artifact-boot: CSV・HTML の出力はダウンロードで保存し、保存の確認で断った時は canceled を返す', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const w = app.window;
  assert.deepEqual({ ...(await w.csvAPI.save({ title: "手順:1", text: "a,b" })) }, { saved: true });
  assert.equal(fake.saved[0].filename, '手順_1.csv');
  assert.deepEqual({ ...(await w.fileAPI.saveHtml({ title: "x", html: "<p>x</p>" })) }, { saved: true });
  assert.deepEqual({ ...(await w.csvAPI.save({ title: "declined", text: "" })) }, { saved: false, canceled: true });
  app.close();
});

test('artifact-boot: 画像は images/ に分けて保存し、読み戻し・削除できる', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const S = app.window.storageAPI;
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(600000); // 256KiB を超える画像
  const saved = await S.imageSave(big);
  assert.equal(saved.ok, true);
  assert.match(saved.ref, /^img:[0-9a-f-]{36}\.jpg$/);
  const name = saved.ref.slice(4);
  assert.ok(fake.db.docs.get(`images/${name}`).n >= 3);
  const got = await S.imageGet(saved.ref);
  assert.equal(got.dataUrl, big);
  assert.equal((await S.imageGet('img:../x.jpg')).ok, false, '不正な参照は読まない');
  await S.imageDelete(saved.ref);
  assert.equal([...fake.db.docs.keys()].some((k) => k.includes(name)), false);
  app.close();
});

// ---- パソコンのファイル（6.1・6.3） ---------------------------------------------------
// 偽の desktop。fs は Node の fs に渡す。win32 の時は C:\Users\u\AppData\Roaming 以下を root の下に読み替える
const WIN_APPDATA = 'C:\\Users\\u\\AppData\\Roaming';
function fakeDesktop({ root, platform = 'linux', state = 'granted', answer = 'granted', installState = 'installed', other = null }) {
  const fsp = require('fs').promises;
  const calls = { request: 0, exec: [] };
  const map = (p) => {
    p = String(p);
    if (platform !== 'win32') return p;
    if (other && p.startsWith(other.dir)) return path.join(other.root, p.slice(other.dir.length).split('\\').join('/')); // もう 1 つの場所
    if (!p.startsWith(WIN_APPDATA)) throw new Error('EPERM: 想定外の場所 ' + p);
    return path.join(root, p.slice(WIN_APPDATA.length).split('\\').join('/'));
  };
  const wrap = (fn) => async (...a) => {
    try { return await fn(...a); } catch (e) { throw new Error(`${e.code || 'EIO'}: ${e.message}`); }
  };
  const perms = { state };
  const desktop = {
    calls,
    perms,
    install: { state: async () => installState, request: async () => 'installed', open: async () => 'opened' },
    permissions: {
      state: async () => perms.state,
      request: async () => { calls.request++; perms.state = answer; return { 'full-access': answer }; },
      manage: async () => {},
    },
    app: { dock: { setIcon: async () => ({ written: true }) } },
    os: {
      platform: async () => platform,
      homedir: async () => (platform === 'win32' ? 'C:\\Users\\u' : root),
    },
    childProcess: {
      exec: async (cmd) => { calls.exec.push(cmd); return { stdout: WIN_APPDATA + '\r\n', stderr: '', code: 0 }; },
    },
    fs: {
      readFile: wrap((p, enc) => fsp.readFile(map(p), enc)),
      writeFile: wrap((p, data, enc) => fsp.writeFile(map(p), data, enc)),
      readdir: wrap(async (p) => (await fsp.readdir(map(p), { withFileTypes: true }))
        .map((d) => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory(), isSymbolicLink: false }))),
      stat: wrap(async (p) => { const s = await fsp.stat(map(p)); return { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() }; }),
      exists: async (p) => { try { await fsp.stat(map(p)); return true; } catch (_) { return false; } },
      mkdir: wrap((p, o) => fsp.mkdir(map(p), o)),
      rm: wrap((p, o) => fsp.rm(map(p), o)),
      rename: wrap((a, b) => fsp.rename(map(a), map(b))),
    },
  };
  return desktop;
}
function withDesktop(fake, desktop) {
  const use = fake.runtime.use;
  fake.runtime.use = async (name) => (name === 'desktop' ? desktop : use(name));
  return fake;
}
// デスクトップ版の保存（storage.js）で、画像つきの手順書を 1 冊作る
async function desktopData(st) {
  const { PX_PNG } = require('./harness');
  await st.ipc('storage:load');
  const img = await st.ipc('image:save', PX_PNG);
  const state = { checklists: [{ id: 'd1', title: 'デスクトップ版の手順書', mode: 'template', sections: [{ id: 's1', title: '', items: [{ id: 'i1', text: '画面を開く', done: false, note: '', time: '', images: [img.ref], body: '' }] }] }], settings: { theme: 'auto' } };
  await st.ipc('storage:save', JSON.stringify(state));
  return { ref: img.ref, PX_PNG };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('artifact-boot: アプリとしてインストールした画面では、デスクトップ版と同じフォルダの手順書と画像を読み書きする（6.1）', async () => {
  // <home>/.config/CheckListMaker/data（Linux のデスクトップ版のフォルダ）に、デスクトップ版の保存（storage.js）で作る
  const { initStorage } = require(path.join(ROOT, 'storage.js'));
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-home-'));
  const desktopDir = path.join(home, '.config', 'CheckListMaker', 'data');
  const handlers = {};
  initStorage({ getPath: () => path.join(home, '.config', 'CheckListMaker') }, { handle: (ch, fn) => { handlers[ch] = fn; } });
  const desk = { ipc: (ch, ...a) => handlers[ch](null, ...a) };
  const { ref, PX_PNG } = await desktopData(desk);

  const fake = withDesktop(fakeClaude(), fakeDesktop({ root: home }));
  const app = bootArtifact(fake);
  const t = await app.api();
  const w = app.window;
  assert.equal(w.storageAPI.kind, 'files');
  assert.equal(path.normalize(w.storageAPI.dir), path.normalize(desktopDir)); // Windows では区切りが違う
  const c = w.__clmApp.M.findChecklist(w.__clmApp.store.state, 'd1');
  assert.ok(c, 'デスクトップ版の手順書を読む');
  assert.equal(c.sections[0].items[0].images[0], ref);
  assert.equal((await t.materializeChecklist(c)).sections[0].items[0].images[0], PX_PNG, 'デスクトップ版の画像を読む');
  assert.equal(fake.db.docs.size, 0, 'データベースには書かない');
  assert.equal(app.document.querySelector('.artifact-storage-notice'), null, '通知は表示しない');

  // Claude 版で画像を足して保存すると、デスクトップ版のフォルダに入り、デスクトップ版が読める
  const ref2 = await t.storeImage(PX_PNG);
  assert.ok(fs.existsSync(path.join(desktopDir, 'images', ref2.slice(4))));
  w.__clmApp.store.commit((s) => { s.checklists[0].title = 'Claude 版で直した'; s.checklists[0].sections[0].items[0].images.push(ref2); });
  await w.__clmApp.store.flushPending();
  const back = JSON.parse((await desk.ipc('storage:load')).json);
  assert.equal(back.checklists[0].title, 'Claude 版で直した');
  assert.equal((await desk.ipc('image:get', ref2)).dataUrl, PX_PNG);
  assert.ok(fs.existsSync(path.join(desktopDir, 'checklists.json.bak')), '直前の内容を .bak に残す');
  app.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('artifact-boot: 読み込んだ後にデスクトップ版が保存していた時は、保存を止めて選んでもらう（6.3）', async () => {
  const { initStorage } = require(path.join(ROOT, 'storage.js'));
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-home-'));
  const handlers = {};
  initStorage({ getPath: () => path.join(home, '.config', 'CheckListMaker') }, { handle: (ch, fn) => { handlers[ch] = fn; } });
  const desk = { ipc: (ch, ...a) => handlers[ch](null, ...a) };
  await desktopData(desk);
  const file = path.join(home, '.config', 'CheckListMaker', 'data', 'checklists.json');

  const fake = withDesktop(fakeClaude(), fakeDesktop({ root: home }));
  const app = bootArtifact(fake);
  await app.api();
  const w = app.window;
  const d = app.document;
  // デスクトップ版で保存する（デスクトップ版は Claude 版より前に読み込んでいるので、そのまま保存できる）
  await pause(20);
  const deskState = JSON.parse(fs.readFileSync(file, 'utf8'));
  deskState.checklists[0].title = 'デスクトップ版で直した';
  assert.equal((await desk.ipc('storage:save', JSON.stringify(deskState))).ok, true);
  // Claude 版で保存しようとすると止まり、通知を表示する
  w.__clmApp.store.commit((s) => { s.checklists[0].title = 'Claude 版で直した'; });
  await w.__clmApp.store.flushPending();
  const bar = await waitFor(() => d.querySelector('.save-conflict-bar'), { label: '保存を止めた通知' });
  assert.match(bar.textContent, /保存を止めました/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'デスクトップ版で直した', 'デスクトップ版の内容を消さない');
  // 止めている間の変更も書かない
  w.__clmApp.store.commit((s) => { s.checklists[0].title = 'Claude 版でもう一度直した'; });
  await w.__clmApp.store.flushPending();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'デスクトップ版で直した');
  // ［この画面の内容で上書きする］で、最新の内容を書く
  click([...bar.querySelectorAll('button')].find((b) => b.textContent === 'この画面の内容で上書きする'));
  await waitFor(() => !d.querySelector('.save-conflict-bar'), { label: '上書き' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'Claude 版でもう一度直した');
  // 上書きした後は、ふつうに保存する
  w.__clmApp.store.commit((s) => { s.checklists[0].title = '続けて直した'; });
  await w.__clmApp.store.flushPending();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, '続けて直した');
  // 今度はデスクトップ版が止まる（Claude 版が保存したため）
  const r = await desk.ipc('storage:save', JSON.stringify(deskState));
  assert.equal(r.conflict, true);
  app.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('artifact-boot: Windows では %APPDATA%\\CheckListMaker\\data を使う', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-win-'));
  const desktop = fakeDesktop({ root, platform: 'win32' });
  const fake = withDesktop(fakeClaude(), desktop);
  const app = bootArtifact(fake);
  const t = await app.api();
  assert.equal(app.window.storageAPI.dir, WIN_APPDATA + '\\CheckListMaker\\data');
  assert.deepEqual(desktop.calls.exec, ['echo %APPDATA%']);
  const ref = await t.storeImage(require('./harness').PX_JPEG);
  assert.ok(fs.existsSync(path.join(root, 'CheckListMaker', 'data', 'images', ref.slice(4))));
  app.window.__clmApp.store.commit((s) => { s.checklists.push({ id: 'w1', title: 'w', mode: 'template', sections: [] }); });
  await app.window.__clmApp.store.flushPending();
  app.close();

  // 2 回目から: 決まった場所にデータがあるため、cmd.exe を起動しない（起動の間に、利用者が打っている文字を奪わないように）
  const fake2 = withDesktop(fakeClaude(), desktop);
  const { createRecorder } = require('../artifact/src/recorder/recorder-page');
  const again = bootArtifact(fake2, (w) => { w.CLMRecorder = { create: (o) => createRecorder(Object.assign({ csSource: '' }, o)) }; });
  await again.api();
  const w = again.window;
  assert.equal(w.storageAPI.dir, WIN_APPDATA + '\\CheckListMaker\\data');
  assert.ok(w.__clmApp.M.findChecklist(w.__clmApp.store.state, 'w1'));
  assert.deepEqual(desktop.calls.exec, ['echo %APPDATA%']);

  // 録画ガジェットの準備の間だけ、通知を表示する
  const bar = () => again.document.querySelector('.artifact-recorder-preparing');
  let exit = null;
  desktop.childProcess.spawn = () => ({ stdout: { on() {} }, stderr: { on() {} }, stdin: { write: async () => {} }, on: (ev, fn) => { if (ev === 'exit') exit = fn; }, kill: async () => {} });
  assert.equal(bar(), null);
  await w.recorderAPI.startRecording('手順');
  assert.equal(bar().textContent, '録画ガジェットを準備しています。');
  assert.equal(bar().getAttribute('role'), 'status');
  for (let i = 0; i < 100 && !exit; i++) await pause(10);
  exit(1);
  assert.equal(bar(), null, '失敗した時は、準備の通知を消して、失敗の通知を表示する');
  assert.match(again.document.querySelector('.artifact-storage-notice.warn').textContent, /終了コード 1/);
  again.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('artifact-boot: 許可がまだない時は、何に使うかを示してから許可を求める。許可しない時はデータベースに保存する', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-perm-'));
  // 許可する
  const d1 = fakeDesktop({ root, state: 'prompt', answer: 'granted' });
  const app = bootArtifact(withDesktop(fakeClaude(), d1));
  const box = await waitFor(() => app.document.querySelector('.artifact-access-box'), { label: '許可を求める窓' });
  assert.equal(d1.calls.request, 0, 'ボタンを押すまで求めない');
  assert.match(box.textContent, /デスクトップ版の CheckListMaker と同じデータ/);
  click([...box.querySelectorAll('button')].find((b) => b.textContent === '許可する'));
  await app.api();
  assert.equal(d1.calls.request, 1);
  assert.equal(app.window.storageAPI.kind, 'files');
  assert.equal(app.document.querySelector('.artifact-access-overlay'), null);
  app.close();
  // 許可しないで開く
  const d2 = fakeDesktop({ root, state: 'prompt' });
  const fake2 = withDesktop(fakeClaude(), d2);
  const app2 = bootArtifact(fake2);
  const box2 = await waitFor(() => app2.document.querySelector('.artifact-access-box'), { label: '許可を求める窓' });
  click([...box2.querySelectorAll('button')].find((b) => b.textContent === '許可しないで開く'));
  await app2.api();
  assert.equal(app2.window.storageAPI.kind, 'db');
  const n = await waitFor(() => app2.document.querySelector('.artifact-storage-notice'), { label: '通知' });
  assert.match(n.textContent, /Claude のデータベースに保存しています/);
  assert.ok([...n.querySelectorAll('button')].some((b) => b.textContent === '許可する'));
  app2.close();
  // 断った後（denied）は、許可を変更するボタン
  const app3 = bootArtifact(withDesktop(fakeClaude(), fakeDesktop({ root, state: 'denied' })));
  await app3.api();
  const n3 = await waitFor(() => app3.document.querySelector('.artifact-storage-notice'), { label: '通知' });
  assert.ok([...n3.querySelectorAll('button')].some((b) => b.textContent === '許可を変更する'));
  app3.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// 本物の %APPDATA%（D:\Prof\Roaming）が、決まった場所（ホームの下）と違う時（6.1）
const REAL_APPDATA = 'D:\\Prof\\Roaming';
function places({ usual, real, chosen, link }) {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-usual-'));
  const other = { dir: REAL_APPDATA, root: link ? root : fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-real-')) };
  const file = (r) => path.join(r, 'CheckListMaker', 'data', 'checklists.json');
  const put = (r, id) => { fs.mkdirSync(path.dirname(file(r)), { recursive: true }); fs.writeFileSync(file(r), JSON.stringify({ checklists: [{ id, title: id, type: 'template', createdAt: 1, updatedAt: 1, sections: [{ id: 's', title: '', items: [{ id: 'i', text: '元の文', done: false, note: '', time: '', images: [], body: '' }] }] }] })); };
  if (usual) put(root, 'usual');
  if (real) put(other.root, 'real');
  const memo = path.join(root, 'CheckListMaker', 'claude-data-location.json');
  if (chosen) { fs.mkdirSync(path.dirname(memo), { recursive: true }); fs.writeFileSync(memo, JSON.stringify({ dataDir: chosen, keep: 1 })); }
  const desktop = fakeDesktop({ root, platform: 'win32', other });
  desktop.childProcess.exec = async (cmd) => { desktop.calls.exec.push(cmd); return { stdout: REAL_APPDATA + '\r\n', stderr: '', code: 0 }; };
  // 画面を開く。tell は、録画ガジェットなどの返事で %APPDATA% が分かった時
  const open = async () => {
    const at = { active: false };
    const app = bootArtifact(withDesktop(fakeClaude(), desktop), (w) => { w.CLMRecorder = { create: (o) => { at.opts = o; return { __active: () => at.active, __idle: async () => {} }; } }; });
    await app.api();
    const w = app.window;
    return { app, at, w, dir: w.storageAPI.dir, ids: w.__clmApp.store.state.checklists.map((c) => c.id).join(), bars: () => [...app.document.querySelectorAll('.artifact-place-notice')], tell: async (p = REAL_APPDATA) => { at.opts.onAppData(p); await pause(60); } };
  };
  return { root, other, file, memo, desktop, open, rm: () => { for (const r of [root, other.root]) fs.rmSync(r, { recursive: true, force: true }); } };
}
const USUAL_DATA = WIN_APPDATA + '\\CheckListMaker\\data';
const REAL_DATA = REAL_APPDATA + '\\CheckListMaker\\data';

test('データの場所: 決まった場所だけにデータがある時は、今までと同じ場所を開き、起動も通知もせず、ほかの場所にファイルを作らない', async () => {
  const p = places({ usual: true });
  const s = await p.open();
  assert.deepEqual([s.dir, s.ids], [USUAL_DATA, 'usual']);
  await s.tell(WIN_APPDATA.toLowerCase() + '\\'); // 食い違いがない（大文字・小文字と、末尾の区切りの違いだけ）
  await s.tell(); // 食い違いがあっても、本物の場所にデータがない
  assert.deepEqual([s.bars().length, p.desktop.calls.exec], [0, []]);
  assert.deepEqual(fs.readdirSync(path.join(p.root, 'CheckListMaker')), ['data']);
  assert.deepEqual(fs.readdirSync(path.join(p.root, 'CheckListMaker', 'data')).sort(), ['checklists.json', 'images', 'open-windows'], '増えるのは、使っている画像の記録（6.4）だけ');
  s.app.close();
  p.rm();
});

test('データの場所: 食い違いがない時（同じ場所・つながっている同じフォルダ）は、通知しない', async () => {
  const p = places({ usual: true });
  const s = await p.open();
  await s.tell(WIN_APPDATA);
  assert.equal(s.bars().length, 0);
  s.app.close();
  p.rm();
  const q = places({ usual: true, link: true });
  const t = await q.open();
  await t.tell();
  assert.equal(t.bars().length, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(q.file(q.root))).sort(), ['checklists.json', 'images', 'open-windows'], '調べるためのファイルは残さない');
  t.app.close();
  q.rm();
});

test('データの場所: 両方にデータがある時は通知だけを表示し、ボタンを押した時だけ切り替えて覚える。今開いているデータは消さない', async () => {
  const p = places({ usual: true, real: true });
  const s = await p.open();
  assert.equal(s.ids, 'usual');
  s.w.__clmApp.goEditor('usual');
  const note = await waitFor(() => s.app.document.querySelector('.item textarea[data-action], .item input[data-action="item-text"]'), { label: '欄' });
  note.focus();
  await s.tell();
  await s.tell();
  assert.equal(s.app.document.activeElement, note, '入力先は移さない');
  assert.equal(s.bars().length, 0, '欄に入力先がある間は出さない（欄を動かさない）');
  note.blur();
  await waitFor(() => s.bars()[0], { label: '通知' });
  assert.equal(s.bars().length, 1, '1 回だけ通知する');
  const [bar] = s.bars();
  assert.equal(bar.querySelector('.app-notice-text').textContent, `デスクトップ版のデータは、別の場所にあります。開いても、今のデータは消えません。\n今開いているデータ: ${USUAL_DATA}\nデスクトップ版のデータ: ${REAL_DATA}`);
  assert.equal(fs.existsSync(p.memo), false, '自動では切り替えない');
  const b = [...bar.querySelectorAll('button')].find((x) => x.textContent === 'デスクトップ版のデータを開く');
  // 録画ガジェットが開いている間と、保存できていない変更がある間は、切り替えない
  s.at.active = true;
  click(b);
  await pause(20);
  assert.match(bar.textContent, /録画ガジェットを閉じてから、もう一度押してください。/);
  s.at.active = false;
  const { adapter } = s.w.__clmApp.store;
  adapter.conflict = true;
  click(b);
  await waitFor(() => /切り替えられませんでした（今開いているデータに、保存できていない変更があります）/.test(bar.textContent), { label: '保存できていない時' });
  assert.equal(fs.existsSync(p.memo), false);
  adapter.conflict = false;
  s.w.__clmApp.store.commit((st) => { st.checklists[0].title = '切り替える前の変更'; });
  const asked = [];
  s.w.__clmApp.whenAsked = async (...x) => { asked.push(x[1]); return false; };
  click(b);
  await waitFor(() => asked.length, { label: '読み込み直す前の確認' });
  assert.deepEqual(asked, ['読み込み直す'], '打っている時は、通知のボタンを押すまで読み込み直さない');
  await waitFor(() => fs.existsSync(p.memo) && fs.readFileSync(p.memo, 'utf8').endsWith('}'), { label: '覚える' });
  await waitFor(() => !fs.readdirSync(path.join(path.dirname(p.memo), 'locks')).length, { label: '書き終わり' });
  await pause(30);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.memo, 'utf8')), { dataDir: REAL_DATA });
  assert.match(fs.readFileSync(p.file(p.root), 'utf8'), /切り替える前の変更/, '今開いているデータに、先に保存する');
  assert.doesNotMatch(fs.readFileSync(p.file(p.other.root), 'utf8'), /切り替える前の変更/);
  s.app.close();
  // 次に開いた時
  const t = await p.open();
  assert.deepEqual([t.dir, t.ids], [REAL_DATA, 'real']);
  await t.tell();
  assert.deepEqual([t.bars().length, p.desktop.calls.exec], [0, []]);
  assert.ok(fs.existsSync(p.file(p.root)), '前のデータは残る');
  t.app.close();
  p.rm();
});

test('データの場所: 覚えた場所のデータがなくなった時は、今までどおり調べ、どちらを開いたかを知らせる。覚えるファイルのほかの設定は消さない', async () => {
  const p = places({ usual: true, chosen: 'D:\\Prof\\Roaming\\CheckListMaker\\data' });
  const s = await p.open();
  assert.deepEqual([s.dir, s.ids], [USUAL_DATA, 'usual']);
  assert.equal((await waitFor(() => s.bars()[0], { label: '通知' })).querySelector('.app-notice-text').textContent, `前に選んだデスクトップ版のデータが見つかりません。\n今開いているデータ: ${USUAL_DATA}\n見つからないデータ: ${REAL_DATA}`);
  // 後からデータが戻った時は、録画ガジェットなどの返事で気付き、押すと覚え直す
  fs.mkdirSync(path.dirname(p.file(p.other.root)), { recursive: true });
  fs.writeFileSync(p.file(p.other.root), '{"checklists":[]}');
  await s.tell();
  click([...s.bars()[0].querySelectorAll('button')].find((x) => x.textContent === 'デスクトップ版のデータを開く'));
  await waitFor(() => fs.readFileSync(p.memo, 'utf8').includes('\n') && !fs.readdirSync(path.join(path.dirname(p.memo), 'locks')).length, { label: '覚え直す' });
  await pause(30);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.memo, 'utf8')), { dataDir: REAL_DATA, keep: 1 });
  s.app.close();
  p.rm();
  // 本物の場所だけにデータがある時は、cmd.exe で調べて、そこを開く
  const q = places({ real: true });
  const t = await q.open();
  assert.deepEqual([t.dir, t.ids, q.desktop.calls.exec.length], [REAL_DATA, 'real', 1]);
  await t.tell();
  assert.equal(t.bars().length, 0);
  t.app.close();
  q.rm();
});

test('録画ガジェットの準備: 前に別の窓が表示された時だけ、文字を打たないように知らせる', async () => {
  const p = places({ usual: true });
  const s = await p.open();
  const WARN = '録画ガジェットの準備中に、別の窓が手前に出ました。その間に打った文字は、入っていないことがあります。';
  const texts = () => [...s.app.document.querySelectorAll('.artifact-recorder-preparing, .artifact-recorder-window')].map((x) => x.querySelector('.app-notice-text').textContent);
  s.at.opts.onPreparing(true, false);
  assert.deepEqual(texts(), ['録画ガジェットを準備しています。']);
  s.at.opts.onCompiling();
  assert.deepEqual(texts(), ['録画ガジェットを準備しています。表示されるまで、数秒かかります。'], '保存した物がない時だけ、時間がかかることを知らせる');
  s.at.opts.onPreparing(false, true);
  s.at.opts.onShownWindow();
  assert.deepEqual(texts(), [WARN]);
  s.at.opts.onPreparing(true, true);
  assert.deepEqual(texts(), ['録画ガジェットを準備しているため、表示されるまで、文字を打たないでください（別の窓が一瞬手前に出ることがあります）。'], '1 文にまとめ、前の知らせは消す');
  s.at.opts.onCompiling();
  assert.match(texts()[0], /文字を打たないでください/, '注意を消さない');
  s.app.close();
  p.rm();
});

test('artifact-boot: インストールしていない画面では、データベースに保存し、インストールのボタンを表示する', async () => {
  const fake = fakeClaude();
  const use = fake.runtime.use;
  fake.runtime.use = async (name) => (name === 'desktop' ? { install: { state: async () => 'available', request: async () => 'installed' } } : use(name));
  const app = bootArtifact(fake);
  await app.api();
  assert.equal(app.window.storageAPI.kind, 'db');
  const n = await waitFor(() => app.document.querySelector('.artifact-storage-notice'), { label: '通知' });
  assert.match(n.textContent, /アプリとしてインストールしてください/);
  const b = [...n.querySelectorAll('button')].find((x) => x.textContent === 'アプリとしてインストール');
  click(b);
  await waitFor(() => /インストールしました/.test(n.textContent), { label: 'インストール後の表示' });
  app.close();
});

test('artifact-boot: 名寄せ辞書と Claudeメモリは、手順書と同じフォルダの claude-knowledge.json に保存し、使用中で読めない時は書かず、壊れている時は残して作り直す（spec-ai-knowledge.md 2.1）', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-know-'));
  const desktop = fakeDesktop({ root, platform: 'win32' });
  const app = bootArtifact(withDesktop(fakeClaude(), desktop));
  await app.api();
  const api = app.window.storageAPI;
  assert.equal(api.kind, 'files');
  const file = path.join(root, ...api.dir.slice(WIN_APPDATA.length).split('\\').filter(Boolean), 'claude-knowledge.json');
  assert.equal(await api.knowledgeGet('claude_memory'), null);
  await api.knowledgeSave('claude_memory', { entries: [{ text: 'A' }] });
  await api.knowledgeSave('name_dictionary', { entries: [{ wrong: 'x', right: 'y' }] });
  const both = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([both.claude_memory.entries.length, both.name_dictionary.entries.length], [1, 1]);
  // 使用中などで読めない時は、1 つ前の内容（.bak）を使わずに失敗する
  const read = desktop.fs.readFile;
  desktop.fs.readFile = async (p, enc) => { if (String(p).endsWith('claude-knowledge.json')) throw new Error('EBUSY: 使用中'); return read(p, enc); };
  await assert.rejects(api.knowledgeSave('claude_memory', { entries: [] }));
  desktop.fs.readFile = read;
  assert.equal((await api.knowledgeGet('name_dictionary')).entries.length, 1);
  fs.rmSync(`${file}.bak`);
  fs.writeFileSync(file, '{ 壊れた内容');
  await api.knowledgeSave('claude_memory', { entries: [{ id: '2', text: 'B' }] });
  assert.equal((await api.knowledgeGet('claude_memory')).entries[0].text, 'B', '新しい登録はできる');
  const kept = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('claude-knowledge.json.broken-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), kept[0]), 'utf8'), '{ 壊れた内容');
  assert.match(app.document.querySelector('.artifact-damaged-notice').textContent, /壊れていたため、読める登録がありませんでした.*壊れたファイルは、名前を変えて残しています。.*消してください: .*claude-knowledge\.json\.broken-/s);
  app.close();
  fs.rmSync(root, { recursive: true, force: true });
});
