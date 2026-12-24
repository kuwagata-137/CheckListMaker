'use strict';
// Claude 版の結合試験: キャプチャ撮影 → 取り込みの画面 → 手順書への保存（docs/spec-claude-edition-mcp.md 11.5）
//   - claude.ai と同じく、別サイトの枠（iframe）の中に画面を入れる。録画ガジェットから戻った時は、枠の外に入力先がある
//   - 本物の index.html・artifact-boot.js・録画のページ側（recorder.js）をつなぐ。偽物は、パソコンの窓口（desktop）と録画のプログラムだけ
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { launch, until, wait, PNG } = require('./keyboard-harness');
const { buildHtml, buildRecorder } = require('../tools/build-artifact');

const ROOT = path.join(__dirname, '..');
const HOME = 'C:\\Users\\u';
const tmp = [];
const mkdtemp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-flow-')); tmp.push(d); return d; };
let browser = null;
test.after(async () => { if (browser) await browser.close(); for (const d of tmp) fs.rmSync(d, { recursive: true, force: true }); });

// パソコンのファイル。Windows のパスを、一時フォルダに置き換える
function fakeFs(root) {
  const P = fs.promises;
  const real = (p) => { if (!String(p).startsWith(HOME)) throw new Error('EACCES: ' + p); return path.join(root, ...p.slice(HOME.length).split('\\').filter(Boolean)); };
  return {
    readFile: (p, enc) => P.readFile(real(p), enc === 'base64' ? 'base64' : 'utf8'),
    writeFile: async (p, data, enc) => { await P.mkdir(path.dirname(real(p)), { recursive: true }); await P.writeFile(real(p), data, enc === 'base64' ? 'base64' : 'utf8'); },
    readdir: async (p) => (await P.readdir(real(p), { withFileTypes: true })).map((e) => ({ name: e.name, isFile: e.isFile(), isDirectory: e.isDirectory(), isSymbolicLink: false })),
    exists: async (p) => fs.existsSync(real(p)),
    stat: async (p) => { const s = await P.stat(real(p)); return { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() }; },
    rename: (a, b) => P.rename(real(a), real(b)),
    mkdir: async (p, o) => { await P.mkdir(real(p), o); },
    rm: (p, o) => P.rm(real(p), o),
    rmdir: (p) => P.rmdir(real(p)),
  };
}
// 画面の中の window.claude。呼び出しは、すべて __node（試験の側）へ渡す
const CLAUDE = `(() => {
  const on = {};
  const call = async (name, ...args) => { const r = await window.__node(name, args); if (r.error) throw new Error(r.error); return r.value; };
  window.__host = { out: (s) => on.out(s), exit: () => on.exit(0) };
  const desktop = {
    fs: Object.fromEntries(${JSON.stringify(Object.keys(fakeFs('')))}.map((k) => [k, (...a) => call('fs.' + k, ...a)])),
    os: { platform: async () => 'win32', homedir: async () => ${JSON.stringify(HOME)} },
    permissions: { state: async () => 'granted' },
    window: { hide: () => call('hide'), show: () => call('show') },
    childProcess: {
      exec: async () => ({ stdout: ${JSON.stringify(HOME + '\\AppData\\Roaming')} }),
      spawn() { call('spawn'); return { stdout: { on: (n, f) => { on.out = f; } }, stderr: { on() {} }, on: (n, f) => { on[n] = f; }, stdin: { write: (s) => call('stdin', s) }, kill: async () => {} }; },
    },
  };
  window.claude = { use: async (n) => (n === 'desktop' ? desktop : null) };
})();`;

async function listen(body) {
  const server = http.createServer((req, res) => {
    const at = req.url.split('?')[0];
    const b = body(at);
    res.writeHead(b == null ? 404 : 200, { 'content-type': `${at.endsWith('.js') ? 'text/javascript' : 'text/html'}; charset=utf-8` });
    res.end(b == null ? '' : b);
  });
  await new Promise((done) => server.listen(0, done));
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

// 手順書を開いて［キャプチャ撮影］を押し、3 回クリックした所まで進める
async function record(page, recorderJs) {
  const files = fakeFs(mkdtemp());
  const find = (name) => [recorderJs, path.join(ROOT, 'artifact', 'src', name), path.join(ROOT, name)].find((f) => (f === recorderJs ? name === 'recorder.js' : fs.existsSync(f)));
  const site = await listen((at) => { if (at === '/') return buildHtml().replace('<head>', () => `<head><script>${CLAUDE}</script>`); const f = find(at.slice(1)); return f ? fs.readFileSync(f, 'utf8') : null; });
  const outer = await listen(() => `<!DOCTYPE html><div style="height:40px"><input id="outside"></div><iframe src="http://localhost:${site.port}/" width="1300" height="720"></iframe>`);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let app = null;
  const got = [];
  const say = (msg) => app.evaluate((line) => window.__host.out(line), JSON.stringify(msg) + '\n');
  const picture = () => ({ id: got.push('撮影'), w: 1280, h: 720, ox: 0, oy: 0, scale: 1, age: 40 });
  // 録画のプログラム（Recorder.cs）の代わり
  async function host(cmd) {
    got.push(cmd.cmd);
    if (cmd.cmd === 'save') {
      for (const p of [cmd.path, cmd.zoom && cmd.zoom.path]) if (p) await files.writeFile(p, PNG.split(',')[1], 'base64');
      await say({ ev: 'saved', req: cmd.req, ok: true, zoom: !!cmd.zoom });
    } else if (cmd.cmd === 'exit') await app.evaluate(() => window.__host.exit());
  }
  const node = async (name, args) => {
    try {
      if (name.startsWith('fs.')) return { value: await files[name.slice(3)](...args) };
      if (name === 'spawn') setTimeout(() => say({ ev: 'ready', pictures: HOME + '\\Pictures', dpiAware: true, pid: 1, appData: HOME + '\\AppData\\Roaming\\', window: 'none' }), 100);
      else if (name === 'stdin') for (const line of args[0].split('\n').filter(Boolean)) host(JSON.parse(line)).catch((e) => errors.push(e.message));
      else await page.click('#outside'); // 窓を隠す・戻す時は、枠の中に入力先がない
      return {};
    } catch (e) { return { error: `${e.code ? `${e.code}: ` : ''}${e.message}` }; }
  };
  await page.exposeFunction('__node', node);
  await page.goto(`http://127.0.0.1:${outer.port}/`);
  app = await until(() => page.frames().find((f) => f.url().includes(`localhost:${site.port}`)), '枠');
  await until(() => app.evaluate(() => !!(window.__clmApp && window.recorderAPI)).catch(() => false), 'アプリと録画の準備');
  await app.evaluate(async () => {
    const A = window.__clmApp;
    const r = await A.aiBridge.apply([{ op: 'createChecklist', title: '月次締め', sections: [{ title: '準備', steps: [{ text: '最初' }, { text: '最後' }] }] }]);
    A.goEditor(r.created[0]);
  });
  await app.click('button:has-text("キャプチャ撮影")');
  await until(() => got.includes('init'), '録画ガジェット');
  await say({ ev: 'button', id: 'toggle' });
  for (let i = 1; i <= 3; i += 1) {
    const x = 200 * i;
    await say({ ev: 'down', button: 1, x, y: 200, clicks: 1, own: false, frame: picture(), uiaReq: i });
    await say({ ev: 'uia', req: i, ok: true, controlType: 50000, controlTypeName: 'Button', localizedType: '', className: '', frameworkId: 'Win32', windowTitle: '会計', appName: 'k.exe', elapsedMs: 3, error: '', name: `保存${i}`, rect: [x - 30, 190, 60, 20] });
    await say({ ev: 'up', button: 1, x, y: 200, clicks: 1, own: false, frame: null, uiaReq: null });
    await wait(700); // ダブルクリックと見なされない間隔
  }
  const steps = () => app.evaluate(() => window.__clmApp.store.state.checklists[0].sections.map((s) => [s.title, ...s.items.map((x) => `${x.text}（画像${x.images.length}）`)]));
  return { app, say, errors, steps, close: () => { site.close(); outer.close(); } };
}
const SHOTS = [1, 2, 3].map((i) => `「保存${i}」ボタンをクリック（画像1）`);

const CASES = {
  '［取り込みへ進む］を押すと取り込みの画面が開き、選んだ位置に入る': async ({ app, say, steps }) => {
    await say({ ev: 'button', id: 'finish' });
    await app.waitForSelector('[data-iw-import]');
    assert.equal(await app.evaluate(() => document.hasFocus()), false, '枠の外に入力先があるまま');
    await app.click('[data-iw-mode="insert"]');
    await app.click('[data-ip-at="1"]');
    await app.click('[data-iw-import]');
    await until(async () => (await steps())[0].length === 6, '取り込み');
    assert.deepEqual(await steps(), [['準備', '最初（画像0）', ...SHOTS, '最後（画像0）']]);
  },
  '✕ の後に［取り込む］を選ぶと取り込みの画面が開き、新しいフェーズに入る': async ({ app, say, steps }) => {
    await say({ ev: 'button', id: 'close' });
    await say({ ev: 'confirm', answer: 0 });
    await app.waitForSelector('[data-iw-import]');
    await app.fill('.iw-title', '撮影した手順');
    await app.click('[data-iw-import]');
    await until(async () => (await steps()).length === 2, '取り込み');
    assert.deepEqual((await steps())[1], ['撮影した手順', ...SHOTS]);
  },
  '［取り込まずに閉じる］を選ぶと開かず、後で［画像インポート］から取り込める': async ({ app, say, steps }) => {
    await say({ ev: 'button', id: 'close' });
    await say({ ev: 'confirm', answer: 1 });
    await app.waitForSelector('.toast:has-text("撮った画像（3枚）を保存しました")');
    assert.equal(await app.evaluate(() => document.querySelectorAll('.modal-overlay').length), 0);
    await app.click('button:has-text("画像インポート")');
    await app.click('.iw-session');
    await app.click('[data-iw-import]');
    await until(async () => (await steps()).length === 2, '取り込み');
    assert.deepEqual((await steps())[1].slice(1), SHOTS);
    await app.click('button:has-text("画像インポート")');
    await app.waitForSelector('.iw-session:has-text("取り込み済み")');
  },
};
test('撮影から取り込みまで（Claude 版。枠の中）', async (t) => {
  const got = await launch();
  if (!got.browser) { t.skip(got.reason); return; }
  browser = got.browser;
  const recorderJs = path.join(mkdtemp(), 'recorder.js');
  await buildRecorder(recorderJs);
  for (const [name, run] of Object.entries(CASES)) {
    await t.test(name, async () => {
      const page = await browser.newPage({ viewport: { width: 1320, height: 800 } });
      page.setDefaultTimeout(8000);
      const s = await record(page, recorderJs);
      try { await run(s); assert.deepEqual(s.errors, []); } finally { await page.close(); s.close(); }
    });
  }
});
