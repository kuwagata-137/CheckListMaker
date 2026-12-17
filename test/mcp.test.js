'use strict';
// MCP サーバー（mcp-server.js）と本体側の窓口（mcp-bridge.js）の試験（v1.1.0）。
// 仕様: docs/spec-claude-edition-mcp.md 4 章。Electron は使わない。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const S = require('../mcp-server.js');
const B = require('../mcp-bridge.js');

const ROOT = path.join(__dirname, '..');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'clm-mcp-'));

test('userDataDir: 環境変数 CLM_USER_DATA を優先し、なければ OS ごとの場所', () => {
  assert.equal(S.userDataDir({ CLM_USER_DATA: '/x' }, 'win32', '/h'), '/x');
  assert.equal(S.userDataDir({ APPDATA: 'C:\\A' }, 'win32', '/h'), path.join('C:\\A', 'CheckListMaker'));
  assert.equal(S.userDataDir({}, 'darwin', '/h'), path.join('/h', 'Library', 'Application Support', 'CheckListMaker'));
  assert.equal(S.userDataDir({}, 'linux', '/h'), path.join('/h', '.config', 'CheckListMaker'));
});

test('JSON-RPC: initialize・tools/list・ping・知らないメソッド・通知', async () => {
  const h = S.createHandler({ dir: tmpDir() });
  const init = await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.ok(init.result.capabilities.tools);
  assert.equal(init.result.serverInfo.name, 'checklistmaker');
  const init2 = await h({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(init2.result.protocolVersion, '2025-06-18');
  const list = await h({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, ['list_checklists', 'get_checklist', 'get_image', 'find_duplicates', 'edit_checklist', 'export_checklist', 'import_checklist', 'open_checklist',
    'get_page_image', 'set_print_settings', 'get_attachment']);
  for (const t of list.result.tools) assert.equal(t.inputSchema.type, 'object');
  assert.deepEqual((await h({ jsonrpc: '2.0', id: 4, method: 'ping' })).result, {});
  assert.equal((await h({ jsonrpc: '2.0', id: 5, method: 'nope' })).error.code, -32601);
  assert.equal(await h({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('edit_checklist の op の一覧が、checklist-ops.js で扱える操作と一致する（editImage の書き漏れを防ぐ）', () => {
  const edit = S.TOOLS.find((t) => t.name === 'edit_checklist');
  const listed = edit.inputSchema.properties.operations.items.properties.op.enum.slice().sort();
  const src = fs.readFileSync(path.join(ROOT, 'checklist-ops.js'), 'utf8');
  const handled = [...new Set([...src.matchAll(/case '([a-zA-Z]+)':/g)].map((m) => m[1]))]
    .filter((n) => /^(update|add|delete|move|merge|remove|copy|edit|create|duplicate|rename|reset|clear)[A-Z]/.test(n)).sort();
  assert.deepEqual(listed, handled);
});

test('tools/call: CheckListMaker が起動していない時は isError で起動を頼む', async () => {
  const dir = tmpDir();
  const h = S.createHandler({ dir });
  const r = await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_checklists', arguments: {} } });
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, S.NOT_RUNNING);
  // 古い接続情報（もう動いていないプロセス）
  fs.writeFileSync(path.join(dir, 'mcp-endpoint.json'), JSON.stringify({ port: 1, token: 't', pid: 2147480000 }));
  const r2 = await h({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_checklists', arguments: {} } });
  assert.equal(r2.result.content[0].text, S.NOT_RUNNING);
  const r3 = await h({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nothing', arguments: {} } });
  assert.match(r3.result.content[0].text, /ありません/);
});

test('本体の窓口（HTTP）と MCP サーバーをつなぐ: 合言葉・ツールの受け渡し・画像・取り込み', async (t) => {
  const calls = [];
  const forward = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'get_image') return { mimeType: 'image/png', data: 'AAAA', width: 10, height: 5 };
    if (tool === 'get_checklist') throw new Error('手順書「x」が見つかりません。');
    return { echo: tool, args };
  };
  const { server, ready } = B.createServer({ token: 'secret', forward });
  t.after(() => server.close());
  const port = await ready;
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'mcp-endpoint.json'), JSON.stringify({ port, token: 'secret', pid: process.pid }));

  const r = await S.runTool('list_checklists', {}, { dir });
  assert.deepEqual(JSON.parse(r.content[0].text), { echo: 'list_checklists', args: {} });

  const img = await S.runTool('get_image', { imageId: 'a#0' }, { dir });
  assert.deepEqual(img.content[0], { type: 'image', data: 'AAAA', mimeType: 'image/png' });
  assert.match(img.content[1].text, /10×5/);

  await assert.rejects(S.runTool('get_checklist', { checklistId: 'x' }, { dir }), /見つかりません/);

  const file = path.join(dir, '手順書.json');
  fs.writeFileSync(file, '{"checklists":[]}');
  await S.runTool('import_checklist', { path: file }, { dir });
  assert.deepEqual(calls.at(-1), { tool: 'import_checklist', args: { name: '手順書.json', text: '{"checklists":[]}' } });
  await assert.rejects(S.runTool('import_checklist', { path: 'rel.json' }, { dir }), /絶対パス/);
  await assert.rejects(S.runTool('import_checklist', { path: path.join(dir, 'a.txt') }, { dir }), /\.json と \.html/);

  // 合言葉が違う
  fs.writeFileSync(path.join(dir, 'mcp-endpoint.json'), JSON.stringify({ port, token: 'wrong!', pid: process.pid }));
  await assert.rejects(S.runTool('list_checklists', {}, { dir }), /起動し直して/);
});

test('stdio: 別のプロセスとして起動し、改行区切りの JSON-RPC に答える', async (t) => {
  const dir = tmpDir();
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp-server.js')], { env: Object.assign({}, process.env, { CLM_USER_DATA: dir }), stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const lines = [];
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_checklists', arguments: {} } });
  child.stdin.write('not json\n');
  const t0 = Date.now();
  while (lines.length < 4 && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
  const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
  assert.equal(byId[1].result.serverInfo.name, 'checklistmaker');
  assert.equal(byId[2].result.tools.length, 11);
  assert.equal(byId[3].result.isError, true);
  assert.equal(byId.null.error.code, -32700);
});

test('resolveExportPath: 省略・フォルダ・ファイル名・拡張子・相対パス', () => {
  const exists = (p) => p.endsWith(path.join('CheckListMaker出力', '経費精算.docx'));
  const docs = path.join(path.sep, 'home', 'u', 'Documents');
  assert.equal(B.resolveExportPath({ format: 'docx', title: '経費精算', documentsDir: docs, exists }), path.join(docs, 'CheckListMaker出力', '経費精算(2).docx'));
  assert.equal(B.resolveExportPath({ format: 'xlsx', title: 'a/b:c', documentsDir: docs, exists: () => false }), path.join(docs, 'CheckListMaker出力', 'a_b_c.xlsx'));
  const out = path.join(path.sep, 'out') + path.sep;
  assert.equal(B.resolveExportPath({ format: 'pdf', title: 't', requested: out, documentsDir: docs, exists: () => false }), path.join(path.sep, 'out', 't.pdf'));
  assert.equal(B.resolveExportPath({ format: 'csv', title: 't', requested: path.join(path.sep, 'x', 'y.csv'), documentsDir: docs, isDir: () => false }), path.join(path.sep, 'x', 'y.csv'));
  assert.equal(B.resolveExportPath({ format: 'csv', title: 't', requested: path.join(path.sep, 'x', 'y'), documentsDir: docs, isDir: () => false }), path.join(path.sep, 'x', 'y.csv'));
  assert.throws(() => B.resolveExportPath({ format: 'csv', title: 't', requested: 'y.csv', documentsDir: docs }), /絶対パス/);
  assert.throws(() => B.resolveExportPath({ format: 'pptx', title: 't', documentsDir: docs }), /対応していません/);
});

test('writeExport: 形式ごとに中身を作って書く', async () => {
  const dir = tmpDir();
  const builders = { docx: async () => Buffer.from('DOCX'), xlsx: async () => Buffer.from('XLSX'), pdf: async (sender) => Buffer.from('PDF:' + sender) };
  const j = await B.writeExport({ payload: { format: 'json', title: '手順', text: '{}' }, documentsDir: dir, builders });
  assert.equal(fs.readFileSync(j.filePath, 'utf8'), '{}');
  assert.equal(path.basename(j.filePath), '手順.json');
  const d = await B.writeExport({ payload: { format: 'docx', title: '手順', html: '<p>', meta: {} }, documentsDir: dir, builders });
  assert.equal(fs.readFileSync(d.filePath, 'utf8'), 'DOCX');
  const p = await B.writeExport({ payload: { format: 'pdf', title: '手順', path: path.join(dir, 'z.pdf') }, sender: 'S', documentsDir: dir, builders });
  assert.equal(fs.readFileSync(p.filePath, 'utf8'), 'PDF:S');
  await assert.rejects(B.writeExport({ payload: { format: 'xlsx', title: '手順', data: {} }, documentsDir: dir, builders }), /空/);
});

test('clientConfig: Claude Desktop の設定と Claude Code のコマンド', () => {
  const c = B.clientConfig({ execPath: 'C:\\P\\CheckListMaker.exe', scriptPath: 'C:\\P\\resources\\app.asar.unpacked\\mcp-server.js', userData: 'C:\\U\\CheckListMaker' });
  const d = JSON.parse(c.desktop);
  assert.deepEqual(d.mcpServers.checklistmaker.args, ['C:\\P\\resources\\app.asar.unpacked\\mcp-server.js']);
  assert.equal(d.mcpServers.checklistmaker.env.ELECTRON_RUN_AS_NODE, '1');
  assert.match(c.code, /^claude mcp add checklistmaker --scope user -e ELECTRON_RUN_AS_NODE=1 /);
  assert.match(c.code, /-- "C:\\P\\CheckListMaker.exe" "C:\\P\\resources\\app.asar.unpacked\\mcp-server.js"$/);
});

test('package.json: MCP のファイルをインストーラに入れ、mcp-server.js は asar の外に出す', () => {
  const pkg = require('../package.json');
  for (const f of ['checklist-ops.js', 'mcp-bridge.js', 'mcp-server.js']) assert.ok(pkg.build.files.includes(f), f);
  assert.ok(pkg.build.asarUnpack.includes('mcp-server.js'));
});

// ---- 画像ファイルの場所（仕様 4.3・決定事項 11） ----------------------------------
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201d0a0e6b10000000049454e44ae426082', 'hex');
function workSetup() {
  const base = fs.realpathSync(tmpDir());
  const work = path.join(base, 'work');
  const home = path.join(base, 'home');
  const data = path.join(base, 'data');
  for (const d of [work, home, data]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(work, 'a.png'), PNG);
  fs.mkdirSync(path.join(work, 'sub'));
  fs.writeFileSync(path.join(work, 'sub', 'b.png'), PNG);
  fs.writeFileSync(path.join(work, 'not.png'), 'text');
  fs.writeFileSync(path.join(base, 'outside.png'), PNG);
  return { base, work, home, data, opts: { cwd: work, home, dataDir: data } };
}

test('addImage の path: 作業フォルダの中の画像だけを data URL にする', () => {
  const w = workSetup();
  const r = S.readImageForAdd('a.png', w.opts);
  assert.equal(r.data, 'data:image/png;base64,' + PNG.toString('base64'));
  assert.equal(r.bytes, PNG.length);
  assert.match(S.readImageForAdd(path.join(w.work, 'sub', 'b.png'), w.opts).data, /^data:image\/png;base64,/);
  assert.throws(() => S.readImageForAdd('../outside.png', w.opts), /作業フォルダ（.*）の中だけです/);
  assert.throws(() => S.readImageForAdd(path.join(w.base, 'outside.png'), w.opts), /作業フォルダ/);
  assert.throws(() => S.readImageForAdd('none.png', w.opts), /見つかりません/);
  assert.throws(() => S.readImageForAdd('not.png', w.opts), /画像ではありません/);
  assert.throws(() => S.readImageForAdd('sub', w.opts), /ファイルではありません/);
  assert.throws(() => S.readImageForAdd('', w.opts), /path/);
});

test('addImage の path: シンボリックリンクは、たどった先の場所で確かめる', (t) => {
  const w = workSetup();
  try {
    fs.symlinkSync(path.join(w.base, 'outside.png'), path.join(w.work, 'link.png'));
    fs.symlinkSync(w.base, path.join(w.work, 'up'));
  } catch (e) {
    t.skip('この環境ではシンボリックリンクを作れません');
    return;
  }
  assert.throws(() => S.readImageForAdd('link.png', w.opts), /作業フォルダ/);
  assert.throws(() => S.readImageForAdd('up/outside.png', w.opts), /作業フォルダ/);
});

test('作業フォルダが、ドライブのいちばん上・ホームフォルダ・データのフォルダの時は、どの場所も受け付けない', () => {
  const w = workSetup();
  fs.writeFileSync(path.join(w.home, 'h.png'), PNG);
  assert.equal(S.workFolder(w.opts).error, undefined);
  assert.match(S.workFolder(Object.assign({}, w.opts, { cwd: w.home })).error, /使えません/);
  assert.throws(() => S.readImageForAdd('h.png', Object.assign({}, w.opts, { cwd: w.home })), /使えません/);
  assert.match(S.workFolder(Object.assign({}, w.opts, { cwd: w.data })).error, /使えません/);
  fs.mkdirSync(path.join(w.data, 'claude-panel'));
  assert.match(S.workFolder(Object.assign({}, w.opts, { cwd: path.join(w.data, 'claude-panel') })).error, /使えません/);
  assert.match(S.workFolder(Object.assign({}, w.opts, { cwd: path.parse(w.base).root })).error, /使えません/);
});

test('画像の形式は中身の先頭で見分ける（PNG・JPEG・GIF・WebP・BMP）', () => {
  assert.equal(S.sniffImage(PNG), 'image/png');
  assert.equal(S.sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(S.sniffImage(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(S.sniffImage(Buffer.from('RIFF0000WEBPVP8 ')), 'image/webp');
  assert.equal(S.sniffImage(Buffer.from('BM00')), 'image/bmp');
  assert.equal(S.sniffImage(Buffer.from('<svg')), null);
});

test('edit_checklist: addImage の path を data に置き換えてからアプリに渡す。ほかの操作は変えない', async (t) => {
  const w = workSetup();
  const calls = [];
  const forward = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'get_page_image') return { total: 3, pages: [{ page: 2, mimeType: 'image/png', data: 'QUFB', width: 100, height: 141 }], missing: [5] };
    if (tool === 'get_attachment') return { name: '画面.png', mimeType: 'image/jpeg', data: 'QkJC', width: 40, height: 30 };
    return { ok: true };
  };
  const { server, ready } = B.createServer({ token: 'k', forward });
  t.after(() => server.close());
  const port = await ready;
  fs.writeFileSync(path.join(w.data, 'mcp-endpoint.json'), JSON.stringify({ port, token: 'k', pid: process.pid }));
  const opts = { dir: w.data, cwd: w.work, home: w.home };
  const ops = [{ op: 'addImage', stepId: 's1', path: 'a.png', index: 0 }, { op: 'updateStep', stepId: 's1', text: 'x' }, { op: 'addImage', stepId: 's1', attachment: 2 }];
  await S.runTool('edit_checklist', { operations: ops, expect: { c1: '2026-01-01T00:00:00.000Z' } }, opts);
  const sent = calls.at(-1).args;
  assert.equal(sent.operations[0].path, undefined);
  assert.equal(sent.operations[0].data, 'data:image/png;base64,' + PNG.toString('base64'));
  assert.deepEqual(sent.operations[1], ops[1]);
  assert.deepEqual(sent.operations[2], ops[2]);
  assert.deepEqual(sent.expect, { c1: '2026-01-01T00:00:00.000Z' });
  assert.equal(ops[0].path, 'a.png'); // 元の配列は変えない
  // 作業フォルダの外を指すと、アプリには何も送らない
  const n = calls.length;
  await assert.rejects(S.runTool('edit_checklist', { operations: [{ op: 'addImage', stepId: 's1', path: '../outside.png' }] }, opts), /作業フォルダ/);
  assert.equal(calls.length, n);
  // ページの画像と添付した画像は、MCP の image で返す
  const pg = await S.runTool('get_page_image', { checklistId: 'c1', pages: [2, 5] }, opts);
  assert.deepEqual(pg.content[0], { type: 'image', data: 'QUFB', mimeType: 'image/png' });
  assert.match(pg.content[1].text, /2 ページ目（全 3 ページ/);
  assert.match(pg.content[2].text, /5 ページ目はありません/);
  const at = await S.runTool('get_attachment', { number: 1 }, opts);
  assert.deepEqual(at.content[0], { type: 'image', data: 'QkJC', mimeType: 'image/jpeg' });
  assert.match(at.content[1].text, /添付した画像 1「画面\.png」/);
});
