'use strict';
// テストハーネス — index.html を jsdom で丸ごと起動し、テスト専用フック
// window.__test__ 経由で内部 API に触れるようにする。
// 方針は docs/spec-1-2-test-ci.md を参照。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { after } = require('node:test');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// 1x1 の圧縮済み JPEG / PNG dataURL（画像系テストの素材）
const PX_JPEG =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
const PX_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// 条件が真になるまでポーリングする（固定 sleep によるフレーク防止）
async function waitFor(cond, { timeout = 5000, interval = 20, label = '条件' } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`waitFor タイムアウト: ${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

// 画面が後に回した処理（setTimeout など）が終わるまで待つ。1 回の待ちにすると、遅い計算機では、続けて後に回した処理より先に終わることがあるため、
// 何回かに分けて待つ。待つ物が決まっている時は、waitFor を使う
async function settle(ms = 10) {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, ms / 5));
}

// storage.js（メインプロセス側）を Electron 無しで初期化する。
// 一時フォルダを userData に見立て、IPC ハンドラを直接呼べる形で返す。
function createMainStorage() {
  const { initStorage } = require(path.join(ROOT, 'storage.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-test-'));
  const handlers = {};
  const { sweepImages, close } = initStorage({ getPath: () => tmp }, { handle: (ch, fn) => { handlers[ch] = fn; } });
  return {
    sweepImages, // 使っていない画像の削除を、起動の 3 秒後を待たずに行う
    close, // アプリを終える時の処理
    dir: tmp,
    dataDir: path.join(tmp, 'data'),
    imageDir: path.join(tmp, 'data', 'images'),
    ipc: (ch, ...args) => handlers[ch](null, ...args),
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

// 試験が途中で不合格になっても、開いた画面をファイルの最後に閉じる。閉じないと、画面の中の繰り返しの処理が残り、試験の全体が終わらなくなる
const opened = new Set();
after(() => { for (const win of opened) win.close(); opened.clear(); });

// index.html を起動する。
//   storage      … createMainStorage() の戻り値（.ipc を持てば自作スタブも可）。
//                  渡すと Electron モード（window.storageAPI あり）として起動する。
//                  省略時はブラウザモード。
//   localStorage … 起動前に localStorage へ入れる { key: value }
//   logs         … 配列を渡すと window.appLogAPI をスタブし、logError の記録を集める
//   recorder     … 起動前に window.recorderAPI として入れるスタブ（起動時に登録される onState / onDone を拾う）
//   aiBridgeAPI  … 起動前に window.aiBridgeAPI（MCP の IPC。preload.js）として入れるスタブ
//   setup        … 起動前に呼ぶ関数 (window) => {}（Artifact 版の試験で、artifact-boot.js などを先に読み込む）
// 戻り値の api() は window.__test__（起動完了後に埋まる）を待って返す。
function bootApp({ storage = null, localStorage = null, logs = null, recorder = null, aiBridgeAPI = null, setup = null, url = 'https://localhost/app/index.html', html = HTML } = {}) {
  const vc = new VirtualConsole();
  vc.on('error', () => {});
  vc.on('jsdomError', () => {});
  const dom = new JSDOM(html, {
    url,
    runScripts: 'dangerously',
    virtualConsole: vc,
    beforeParse(window) {
      window.__test__ = {};
      // AI 連携の共通部品（index.html は <script src="checklist-ops.js"> で読む。jsdom は外部の script を読まないため、ここで入れる）
      window.CLMOps = require(path.join(ROOT, 'checklist-ops.js'));
      window.alert = () => {};
      window.confirm = () => true;
      // jsdom は配置を計算しないため、文字の範囲の四角もない
      if (!window.Range.prototype.getClientRects) window.Range.prototype.getClientRects = () => [];
      if (!window.CSS) window.CSS = { escape: (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1') };
      if (localStorage) {
        for (const [k, v] of Object.entries(localStorage)) window.localStorage.setItem(k, v);
      }
      if (logs) {
        window.appLogAPI = {
          error: (entry) => { logs.push(entry); return Promise.resolve({ ok: true }); },
        };
      }
      if (recorder) window.recorderAPI = recorder;
      if (aiBridgeAPI) window.aiBridgeAPI = aiBridgeAPI;
      if (setup) setup(window);
      if (storage) {
        window.storageAPI = {
          available: true,
          load: () => storage.ipc('storage:load'),
          save: (json, opts) => storage.ipc('storage:save', json, opts),
          onWaiting: (fn) => { storage.waiting = fn; },
          imageSave: (dataUrl) => storage.ipc('image:save', dataUrl),
          imageGet: (ref) => storage.ipc('image:get', ref),
          imageDelete: (ref) => storage.ipc('image:delete', ref),
        };
      }
    },
  });
  const win = dom.window;
  opened.add(win);
  return {
    dom,
    window: win,
    document: win.document,
    // 起動（async boot）完了を待ってテスト用 API を返す
    api: () => waitFor(() => win.__test__ && win.__test__.store && win.__test__, { label: 'アプリ起動' }),
    close: () => win.close(),
  };
}

module.exports = { ROOT, PX_JPEG, PX_PNG, waitFor, settle, createMainStorage, bootApp };
