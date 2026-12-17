'use strict';
// AI 連携の窓口 aiBridge と、MCP のツールの振り分け handleAiTool の試験（v1.1.0）。
// 仕様: docs/spec-claude-edition-mcp.md 3・4・5 章。ブラウザモードで起動する。
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, PX_PNG, waitFor } = require('./harness');

function seed(win) {
  const state = {
    checklists: [{
      id: 'c1', title: '経費精算', type: 'template', createdAt: 1, updatedAt: 1,
      sections: [{ id: 's1', title: '準備', items: [
        { id: 'a', text: '領収書をそろえる', done: false, note: '', time: '5', images: [PX_PNG], body: '<p>説明</p>' },
        { id: 'b', text: '領収書をそろえる', done: false, note: '', time: '', images: [PX_PNG], body: '<p>説明</p>' },
      ] }],
    }],
    settings: { theme: 'auto' },
  };
  return { 'checklistmaker.v1': JSON.stringify(state) };
}

test('aiBridge', async (t) => {
  const app = bootApp({ localStorage: seed() });
  t.after(() => app.close());
  const api = await app.api();
  const { aiBridge, handleAiTool, store } = api;

  await t.test('list と get', async () => {
    const r = await handleAiTool('list_checklists');
    assert.equal(r.checklists.length, 1);
    assert.equal(r.checklists[0].steps, 2);
    assert.equal(r.checklists[0].images, 2);
    const o = await handleAiTool('get_checklist', { checklistId: 'c1' });
    assert.equal(o.sections[0].steps[1].images[0].id, 'b#0');
    await assert.rejects(handleAiTool('get_checklist', { checklistId: 'none' }), /見つかりません/);
  });

  await t.test('duplicates: 同じ画像（同じ参照）と同じ説明を候補にする', async () => {
    const d = await handleAiTool('find_duplicates', { checklistId: 'c1' });
    assert.equal(d.images.length, 1);
    assert.deepEqual(d.images[0].imageIds, ['a#0', 'b#0']);
    assert.equal(d.texts.length, 1);
    assert.equal(d.texts[0].checklistId, 'c1');
  });

  await t.test('edit_checklist: 1 回分の履歴として保存し、Ctrl+Z 相当で全部を戻せる', async () => {
    const undoBefore = store.undoStack.length;
    const r = await handleAiTool('edit_checklist', { checklistId: 'c1', operations: [
      { op: 'mergeSteps', stepId: 'b', intoStepId: 'a' },
      { op: 'removeImage', imageId: 'b#0' }, // 統合で a へ移った画像も、元の ID のまま指す
      { op: 'updateStep', stepId: 'a', body: '<p>直した<script>alert(1)</script></p>' },
      { op: 'updateCover', enabled: true, preset: 'doc-header' },
    ] });
    assert.deepEqual(r.rejected, []);
    assert.equal(r.changes.length, 4);
    assert.equal('undoId' in r, false);
    const c = store.state.checklists[0];
    assert.equal(c.sections[0].items.length, 1);
    assert.equal(c.sections[0].items[0].images.length, 1);
    assert.ok(!c.sections[0].items[0].body.includes('script'), 'sanitizeBodyHtml を通す');
    assert.equal(c.coverPage.preset, 'doc-header');
    assert.equal(store.undoStack.length, undoBefore + 1);
    store.undo();
    assert.equal(store.state.checklists[0].sections[0].items.length, 2);
  });

  await t.test('apply と undo: 後に変更があった時は戻さない', async () => {
    const r = await aiBridge.apply([{ op: 'updateChecklist', title: '経費精算の手順' }], { checklistId: 'c1' });
    assert.ok(r.undoId);
    store.commit((s) => { s.checklists[0].sections[0].items[0].note = '手で直した'; });
    const u = aiBridge.undo(r.undoId);
    assert.equal(u.ok, false);
    assert.match(u.reason, /元に戻せません/);
    store.undo(); // 手での変更を戻す
    assert.equal(aiBridge.undo(r.undoId).ok, true);
    assert.equal(store.state.checklists[0].title, '経費精算');
    assert.equal(aiBridge.undo(r.undoId).ok, false);
  });

  await t.test('createChecklist と open_checklist・getMany', async () => {
    const r = await handleAiTool('edit_checklist', { operations: [{ op: 'createChecklist', title: '新人研修', sections: [{ title: '初日', steps: [{ text: '挨拶' }] }] }] });
    assert.equal(r.created.length, 1);
    assert.equal(store.state.checklists[0].title, '新人研修');
    await handleAiTool('open_checklist', { checklistId: r.created[0] });
    await waitFor(() => api.aiBridge.currentChecklistId() === r.created[0], { label: '編集画面' });
    const m = await aiBridge.getMany([r.created[0]]);
    assert.equal(m.checklists.length, 1);
    assert.equal(m.others.length, 1);
  });

  await t.test('import_checklist: JSON を取り込む（同じ ID は更新）', async () => {
    const text = JSON.stringify({ checklists: [{ id: 'c1', title: '差し替え', type: 'template', sections: [{ id: 'x', title: '', items: [] }] }, { id: 'c9', title: '追加', type: 'todo', sections: [{ id: 'y', title: '', items: [] }] }] });
    const r = await handleAiTool('import_checklist', { name: 'a.json', text });
    assert.equal(r.added, 1);
    assert.equal(r.updated, 1);
    await assert.rejects(handleAiTool('import_checklist', { name: 'b.json', text: '{}' }), /checklists/);
  });

  await t.test('export の中身（json・csv・html）と、デスクトップ版以外でのファイル出力', async () => {
    const j = await aiBridge.exportPayload('c9', 'json');
    assert.equal(JSON.parse(j.text).checklists[0].title, '追加');
    const csv = await aiBridge.exportPayload('c9', 'csv');
    assert.ok(typeof csv.text === 'string');
    const h = await aiBridge.exportPayload('c9', 'html');
    assert.match(h.text, /id="clm-data"/);
    await assert.rejects(aiBridge.exportPayload('c9', 'pptx'), /対応していません/);
    await assert.rejects(handleAiTool('export_checklist', { checklistId: 'c9', format: 'json' }), /出力できません/);
  });

  await t.test('知らないツールと、operations のない edit_checklist', async () => {
    await assert.rejects(handleAiTool('nothing'), /ありません/);
    await assert.rejects(handleAiTool('edit_checklist', {}), /operations/);
  });

  await t.test('editImage: 絵を描けない画面では理由を返し、ほかの操作は適用する', async () => {
    // 前の試験で手順が変わっているため、画像のある手順を用意する
    const made = await aiBridge.apply([{ op: 'createChecklist', title: '画像', sections: [{ title: '', steps: [{ text: '画面' }] }] }]);
    store.commit((s) => { s.checklists.find((x) => x.id === made.created[0]).sections[0].items[0].images = [PX_PNG]; });
    const c = store.state.checklists.find((x) => x.id === made.created[0]);
    const it = c.sections[0].items[0];
    const r = await handleAiTool('edit_checklist', { checklistId: c.id, operations: [
      { op: 'editImage', imageId: it.id + '#0', add: [{ type: 'rect', x: 10, y: 10, w: 20, h: 20 }] },
      { op: 'updateStep', stepId: it.id, note: '画像も直す' },
    ] });
    assert.equal(r.changes.length, 1);
    assert.equal(r.changes[0].kind, 'updateStep');
    assert.match(r.rejected[0], new RegExp(`画像「${it.id}#0」を編集できませんでした: この画面では画像を編集できません`));
    assert.equal(store.state.checklists.find((x) => x.id === c.id).sections.flatMap((sec) => sec.items).find((x) => x.id === it.id).note, '画像も直す');
  });
});

test('aiBridgeAPI（preload）からの要求に答える', async (t) => {
  let onReq = null;
  const replies = [];
  const writes = [];
  const app = bootApp({ localStorage: seed(), aiBridgeAPI: {
    onRequest: (fn) => { onReq = fn; },
    respond: (r) => replies.push(r),
    writeExport: async (p) => { writes.push(p); return { saved: true, filePath: '/tmp/x.' + p.format }; },
  } });
  t.after(() => app.close());
  await app.api();
  assert.equal(typeof onReq, 'function');
  await onReq({ id: 1, tool: 'list_checklists', args: {} });
  await onReq({ id: 2, tool: 'get_checklist', args: { checklistId: 'none' } });
  await onReq({ id: 3, tool: 'export_checklist', args: { checklistId: 'c1', format: 'json', path: 'D:/a.json' } });
  assert.equal(replies[0].id, 1);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].result.checklists[0].id, 'c1');
  assert.equal(replies[1].ok, false);
  assert.match(replies[1].error, /見つかりません/);
  assert.deepEqual(replies[2].result, { saved: true, filePath: '/tmp/x.json' });
  assert.equal(writes[0].path, 'D:/a.json');
  assert.equal(writes[0].title, '経費精算');
  assert.match(writes[0].text, /data:image\/png;base64/);
});
