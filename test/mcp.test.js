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
  assert.deepEqual(names, ['list_checklists', 'get_checklist', 'get_image', 'find_duplicates', 'edit_checklist', 'export_checklist', 'import_checklist', 'open_checklist']);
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
    .filter((n) => /^(update|add|delete|move|merge|remove|copy|edit|create|duplicate|rename)[A-Z]/.test(n)).sort();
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
  assert.equal(byId[2].result.tools.length, 8);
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
