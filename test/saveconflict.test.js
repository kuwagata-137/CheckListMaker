'use strict';
// デスクトップ版: 読み込んだ後にほかのアプリ（Claude 版）が checklists.json を保存していた時は、保存を止めて
//［読み込み直す］［この画面の内容で上書きする］を表示する（v1.1.0。docs/spec-claude-edition-mcp.md 6.3）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createMainStorage, bootApp, waitFor } = require('./harness');

const click = (el) => el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true }));

test('デスクトップ版: ほかのアプリが保存していた時は保存を止め、上書きを選ぶと書く', async () => {
  const st = createMainStorage();
  const app = bootApp({ storage: st });
  await app.api();
  const A = app.window.__clmApp;
  const r = await A.aiBridge.apply([{ op: 'createChecklist', title: '手順書', sections: [{ title: '', steps: [{ text: '開く' }] }] }]);
  await A.store.flushPending();
  const file = path.join(st.dataDir, 'checklists.json');
  assert.ok(fs.existsSync(file));
  // Claude 版の保存
  await new Promise((res) => setTimeout(res, 20));
  const other = JSON.parse(fs.readFileSync(file, 'utf8'));
  other.checklists[0].title = 'Claude 版で直した';
  fs.writeFileSync(file, JSON.stringify(other));

  A.store.commit((s) => { s.checklists.find((c) => c.id === r.created[0]).title = 'デスクトップ版で直した'; });
  await A.store.flushPending();
  const bar = await waitFor(() => app.document.querySelector('.save-conflict-bar'), { label: '保存を止めた通知' });
  assert.match(bar.textContent, /読み込み直す/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'Claude 版で直した');
  assert.equal(app.document.querySelectorAll('.save-conflict-bar').length, 1, '通知は 1 つ');

  click([...bar.querySelectorAll('button')].find((b) => b.textContent === 'この画面の内容で上書きする'));
  await waitFor(() => !app.document.querySelector('.save-conflict-bar'), { label: '上書き' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'デスクトップ版で直した');
  app.close();
  st.cleanup();
});
