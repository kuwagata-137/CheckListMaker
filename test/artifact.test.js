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
function fakeDesktop({ root, platform = 'linux', state = 'granted', answer = 'granted', installState = 'installed' }) {
  const fsp = require('fs').promises;
  const calls = { request: 0, exec: [] };
  const map = (p) => {
    p = String(p);
    if (platform !== 'win32') return p;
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
  assert.equal(w.storageAPI.dir, desktopDir);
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
  assert.equal(bar().textContent, '録画ガジェットを準備しています。表示されるまで、数秒かかります。');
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

test('artifact-boot: 名寄せ辞書と Claudeメモリは、手順書と同じフォルダの claude-knowledge.json に保存し、壊れている時は上書きしない（spec-ai-knowledge.md 2.1）', async () => {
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
  await assert.rejects(api.knowledgeSave('claude_memory', { entries: [] }));
  assert.equal(fs.readFileSync(file, 'utf8'), '{ 壊れた内容');
  app.close();
  fs.rmSync(root, { recursive: true, force: true });
});
