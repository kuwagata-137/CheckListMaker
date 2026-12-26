// mcp-bridge.js — MCP サーバー（mcp-server.js）と CheckListMaker 本体をつなぐ窓口（v1.1.0）
//
// 仕様: docs/spec-claude-edition-mcp.md 4 章。
//  - 127.0.0.1 の空いているポートで HTTP を待ち受け、<userData>/mcp-endpoint.json に
//    { port, token, pid, version } を書く（終了時に消す）。
//  - POST /call { tool, args } を、画面（index.html の aiBridge）へ IPC（ai:request / ai:response）で渡す。
//  - 合言葉（token）はヘッダー X-CLM-Token。一致しない要求は 403。
//  - ファイル出力（export_checklist）の書き込みは、画面から ai:writeExport で受ける。
//
// Electron に依存しない部分（HTTP の処理・保存先の決め方）は、node:test で確かめられるよう関数に分けた。
'use strict';

const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const ENDPOINT_FILE = 'mcp-endpoint.json';
const MAX_BODY = 210 * 1024 * 1024; // 取り込むファイル（画像を含む JSON）の大きさを考えた上限
const REQUEST_TIMEOUT_MS = 180 * 1000;
const EXPORT_FORMATS = ['json', 'html', 'docx', 'xlsx', 'csv', 'pdf'];
const DEFAULT_EXPORT_DIR = 'CheckListMaker出力';

// ---- 保存先の決め方 ---------------------------------------------------------
function safeBaseName(title) {
  return (String(title || 'checklist').replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim().slice(0, 120)) || 'checklist';
}
// dir に base.ext がある時は base(2).ext、base(3).ext … の空いている名前にする
function uniquePath(dir, base, ext, exists = fs.existsSync) {
  let p = path.join(dir, `${base}.${ext}`);
  for (let n = 2; exists(p); n++) p = path.join(dir, `${base}(${n}).${ext}`);
  return p;
}
// 引数の path（省略可）と形式から、書き込む絶対パスを決める。誤りは例外。
//  - path を省略: <documents>/CheckListMaker出力/<題>.<拡張子>（重なる時は番号を付ける）
//  - path がフォルダ（末尾が区切り、または既にあるフォルダ）: そのフォルダに <題>.<拡張子>
//  - path がファイル名: 拡張子が形式と違う時は、形式の拡張子を付け足す。既にあるファイルは、overwrite が true の時だけ上書きする。
//    それ以外は番号を付ける（v1.3.2。docs/spec-v1.3.2.md 3 章）
function resolveExportPath({ format, title, requested, documentsDir, overwrite = false, exists = fs.existsSync, isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } } }) {
  if (!EXPORT_FORMATS.includes(format)) throw new Error(`形式「${format}」には対応していません（${EXPORT_FORMATS.join('・')}）。`);
  const base = safeBaseName(title);
  if (requested == null || requested === '') {
    return uniquePath(path.join(documentsDir, DEFAULT_EXPORT_DIR), base, format, exists);
  }
  const req = String(requested);
  if (!path.isAbsolute(req)) throw new Error('path は絶対パスで指定してください（例: C:\\Users\\…\\Documents\\手順書.docx）。');
  if (/[\\/]$/.test(req) || isDir(req)) return uniquePath(req, base, format, exists);
  const ext = path.extname(req).slice(1).toLowerCase();
  const file = ext === format ? req : `${req}.${format}`;
  if (overwrite === true || !exists(file)) return file;
  return uniquePath(path.dirname(file), path.basename(file).slice(0, -(format.length + 1)), format, exists);
}

// ---- 書き込み（形式ごと） -----------------------------------------------------
// builders: { docx(html, meta) → Buffer, xlsx(data) → Buffer, pdf(sender) → Buffer }
// 実際の場所（リンクをたどった先）。まだないファイルは、あるフォルダまでさかのぼって調べる
function realPlace(p) {
  try { return fs.realpathSync.native(p); } catch (_) {
    const up = path.dirname(p);
    return up === p ? p : path.join(realPlace(up), path.basename(p));
  }
}
function isInside(child, parent) {
  const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? realPlace(p).toLowerCase() : realPlace(p));
  const rel = path.relative(fold(parent), fold(child));
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
// 別名で書いてから置き換える（途中で失敗しても、前の内容を残す）
async function replaceFile(filePath, data) {
  const temp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(temp, data);
    await fs.promises.rename(temp, filePath);
  } catch (e) {
    await fs.promises.unlink(temp).catch(() => {});
    throw e;
  }
}
async function writeExport({ payload, sender, documentsDir, dataDir = null, builders, mkdir = fs.promises.mkdir, writeFile = replaceFile }) {
  const p = payload || {};
  const filePath = resolveExportPath({ format: p.format, title: p.title, requested: p.path, documentsDir, overwrite: p.overwrite });
  if (dataDir && isInside(filePath, dataDir)) throw new Error('CheckListMaker のデータのフォルダには出力できません。別の場所を指定してください。');
  let data;
  switch (p.format) {
    case 'json':
    case 'html':
    case 'csv':
      if (typeof p.text !== 'string' || !p.text) throw new Error('出力する中身が空です。');
      data = p.text;
      break;
    case 'docx':
      if (!p.html) throw new Error('出力する中身が空です。');
      data = await builders.docx(p.html, p.meta);
      break;
    case 'xlsx':
      if (!p.data || !Array.isArray(p.data.rows)) throw new Error('出力する中身が空です。');
      data = await builders.xlsx(p.data);
      break;
    case 'pdf':
      data = await builders.pdf(sender);
      break;
    default:
      throw new Error(`形式「${p.format}」には対応していません。`);
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, data);
  return { saved: true, filePath };
}

// ---- HTTP ---------------------------------------------------------------------
// forward(tool, args) → Promise<result>。戻り値は { server, ready: Promise<port> }
function createServer({ token, forward }) {
  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method !== 'POST' || req.url !== '/call') { send(404, { ok: false, error: 'not found' }); return; }
    const given = String(req.headers['x-clm-token'] || '');
    const a = Buffer.from(given), b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { send(403, { ok: false, error: '合言葉が一致しません。' }); req.resume(); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { send(413, { ok: false, error: '要求が大きすぎます。' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { send(400, { ok: false, error: 'JSON ではありません。' }); return; }
      if (!msg || typeof msg.tool !== 'string') { send(400, { ok: false, error: 'tool がありません。' }); return; }
      try {
        const result = await forward(msg.tool, msg.args && typeof msg.args === 'object' ? msg.args : {});
        send(200, { ok: true, result });
      } catch (e) {
        send(200, { ok: false, error: String((e && e.message) || e) });
      }
    });
  });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { server, ready };
}

// ---- 本体への組み込み（main.js から呼ぶ） ----------------------------------------
// deps: { app, ipcMain, getWindow, builders }
function initMcpBridge({ app, ipcMain, getWindow, builders }) {
  const token = crypto.randomBytes(32).toString('hex');
  const endpointFile = path.join(app.getPath('userData'), ENDPOINT_FILE);
  const pending = new Map();
  let seq = 0;

  ipcMain.on('ai:response', (_e, r) => {
    const p = r && pending.get(r.id);
    if (!p) return;
    pending.delete(r.id);
    clearTimeout(p.timer);
    if (r.ok) p.resolve(r.result); else p.reject(new Error(r.error || '失敗しました。'));
  });
  // get_page_image（仕様 4.2）: 画面が #print-root にページを組んだ状態で、PDF のバイト列を返す（ファイルには書かない）
  ipcMain.handle('ai:printPdf', async (e) => {
    try {
      return { ok: true, data: new Uint8Array(await builders.pdf(e.sender)) };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  ipcMain.handle('ai:writeExport', async (e, payload) => {
    try {
      return await writeExport({ payload, sender: e.sender, documentsDir: app.getPath('documents'), dataDir: app.getPath('userData'), builders });
    } catch (err) {
      return { saved: false, error: String((err && err.message) || err) };
    }
  });

  async function forward(tool, args) {
    const win = getWindow();
    if (!win || win.isDestroyed()) throw new Error('CheckListMaker の画面が開いていません。');
    // export_checklist の失敗は { saved:false, error } で返るので、例外にして MCP の isError にする
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CheckListMaker の画面から返事がありませんでした（時間切れ）。')); }, REQUEST_TIMEOUT_MS);
      pending.set(id, {
        timer,
        resolve: (v) => (v && v.saved === false && v.error ? reject(new Error(v.error)) : resolve(v)),
        reject,
      });
      win.webContents.send('ai:request', { id, tool, args });
    });
  }

  const { server, ready } = createServer({ token, forward });
  let watch = null;
  ready.then((port) => {
    const put = () => {
      try {
        fs.mkdirSync(path.dirname(endpointFile), { recursive: true });
        fs.writeFileSync(endpointFile, JSON.stringify({ port, token, pid: process.pid, version: app.getVersion() }), { encoding: 'utf8', mode: 0o600 });
      } catch (err) {
        console.error('MCP の接続情報を書き込めませんでした:', err);
      }
    };
    put();
    // 後から開いた窓が閉じる時に消すため、なくなっていたら書き直す（v1.3.2）
    watch = setInterval(() => { if (!fs.existsSync(endpointFile)) put(); }, 5000);
    if (watch.unref) watch.unref();
  }).catch((err) => console.error('MCP の窓口を開けませんでした:', err));

  function close() {
    clearInterval(watch);
    try {
      const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
      if (cur && cur.pid === process.pid) fs.unlinkSync(endpointFile);
    } catch (_) { /* ない・読めない */ }
    try { server.close(); } catch (_) { /* noop */ }
  }
  return { close, endpointFile, ready };
}

// Claude Desktop・Claude Code に登録する内容（メニュー「MCP連携設定…」で表示する。仕様 4.3）
function clientConfig({ execPath, scriptPath, userData }) {
  const server = { command: execPath, args: [scriptPath], env: { ELECTRON_RUN_AS_NODE: '1', CLM_USER_DATA: userData } };
  const desktop = JSON.stringify({ mcpServers: { checklistmaker: server } }, null, 2);
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  const code = `claude mcp add checklistmaker --scope user -e ELECTRON_RUN_AS_NODE=1 -e CLM_USER_DATA=${q(userData)} -- ${q(execPath)} ${q(scriptPath)}`;
  return { server, desktop, code };
}

module.exports = {
  ENDPOINT_FILE, EXPORT_FORMATS, DEFAULT_EXPORT_DIR,
  safeBaseName, uniquePath, resolveExportPath, writeExport, createServer, initMcpBridge, clientConfig,
};
