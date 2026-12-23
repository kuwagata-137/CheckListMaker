'use strict';
// storage.js（メインプロセス側の保存基盤）の単体テスト。
// Electron を起動せず、app / ipcMain をスタブして IPC ハンドラを直接叩く。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createMainStorage, PX_PNG } = require('./harness');

test('storage.js — 保存基盤', async (t) => {
  const st = createMainStorage();
  t.after(() => st.cleanup());

  let ref; // image:save が返す参照（後続サブテストで使う）
  const state1 = () =>
    JSON.stringify({ checklists: [{ id: 'a', sections: [{ items: [{ images: [ref] }] }] }], settings: {} });

  await t.test('初回 load は json: null を返す', async () => {
    const r = await st.ipc('storage:load');
    assert.equal(r.ok, true);
    assert.equal(r.json, null);
  });

  await t.test('image:save が img:<uuid>.<ext> 参照を返し image:get で往復できる', async () => {
    const r = await st.ipc('image:save', PX_PNG);
    assert.equal(r.ok, true);
    assert.match(r.ref, /^img:[0-9a-f-]{36}\.png$/);
    ref = r.ref;
    const g = await st.ipc('image:get', ref);
    assert.equal(g.ok, true);
    assert.equal(g.dataUrl, PX_PNG);
  });

  await t.test('パストラバーサルなど不正な参照は拒否される', async () => {
    for (const bad of ['img:../../etc/passwd', 'img:x.png', 'img:' + 'a'.repeat(36) + '.exe', 'foo']) {
      const r = await st.ipc('image:get', bad);
      assert.equal(r.ok, false, `拒否されるべき参照: ${bad}`);
    }
  });

  await t.test('storage:save → load が同じ内容を返す', async () => {
    const r = await st.ipc('storage:save', state1());
    assert.equal(r.ok, true);
    const l = await st.ipc('storage:load');
    assert.equal(l.json, state1());
  });

  await t.test('2回目の保存で直前世代が .bak に残る', async () => {
    const state2 = state1().replace('"a"', '"b"');
    await st.ipc('storage:save', state2);
    const bak = fs.readFileSync(path.join(st.dataDir, 'checklists.json.bak'), 'utf8');
    assert.equal(bak, state1());
  });

  await t.test('本体 JSON が破損していたら .bak にフォールバックする', async () => {
    fs.writeFileSync(path.join(st.dataDir, 'checklists.json'), '{broken');
    const r = await st.ipc('storage:load');
    assert.equal(r.ok, true);
    assert.equal(r.json, state1(), '.bak（直前世代）が返る');
  });

  await t.test('画像の削除 — 24 時間以上前に加えた、参照されない画像だけを消す', async () => {
    await st.ipc('storage:save', state1()); // ref を参照する正常な state に戻す
    const orphan = 'aaaaaaaa-1111-2222-3333-444444444444.png';
    fs.writeFileSync(path.join(st.imageDir, orphan), Buffer.from(PX_PNG.split(',')[1], 'base64')); // 参照されない画像
    assert.equal(fs.readdirSync(st.imageDir).length, 2);
    await st.sweepImages();
    assert.equal(fs.readdirSync(st.imageDir).length, 2, '加えたばかりの画像は消さない');
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const f of fs.readdirSync(st.imageDir)) fs.utimesSync(path.join(st.imageDir, f), old, old);
    await st.sweepImages();
    assert.equal(fs.readdirSync(st.imageDir).length, 2, '前の試験で壊れたファイルを残している間は、中を読めないため消さない');
    for (const f of fs.readdirSync(st.dataDir)) if (f.includes('.broken-')) fs.rmSync(path.join(st.dataDir, f));
    await st.sweepImages();
    const rest = fs.readdirSync(st.imageDir);
    assert.equal(rest.length, 1);
    assert.equal('img:' + rest[0], ref, '参照される画像は残る');
  });

  await t.test('並行 save は直列化され最後の内容が残る', async () => {
    const a = state1();
    const b = state1().replace('"a"', '"b"');
    await Promise.all([st.ipc('storage:save', a), st.ipc('storage:save', b), st.ipc('storage:save', a)]);
    const r = await st.ipc('storage:load');
    assert.equal(r.json, a);
  });

  await t.test('読み込んだ後にほかのアプリ（Claude 版）が保存していたら書かず、force で上書きする（v1.1.0）', async () => {
    await st.ipc('storage:load');
    await new Promise((r) => setTimeout(r, 20));
    const file = path.join(st.dataDir, 'checklists.json');
    fs.writeFileSync(file, state1().replace('"a"', '"other"')); // ほかのアプリの保存
    const r = await st.ipc('storage:save', state1());
    assert.equal(r.ok, false);
    assert.equal(r.conflict, true);
    assert.match(fs.readFileSync(file, 'utf8'), /"other"/, 'ほかのアプリの内容を残す');
    const f = await st.ipc('storage:save', state1(), { force: true });
    assert.equal(f.ok, true);
    assert.equal(fs.readFileSync(file, 'utf8'), state1());
    assert.equal((await st.ipc('storage:save', state1())).ok, true, '上書きした後はふつうに保存する');
  });

  await t.test('image:delete で画像ファイルが消える', async () => {
    const r = await st.ipc('image:save', PX_PNG);
    const d = await st.ipc('image:delete', r.ref);
    assert.equal(d.ok, true);
    const g = await st.ipc('image:get', r.ref);
    assert.equal(g.ok, false);
  });
});
