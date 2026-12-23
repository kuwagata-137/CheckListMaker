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
    assert.equal(o.part, undefined, '小さい手順書は分けない');
  });

  await t.test('get_checklist: 大きい手順書は part で分けて返し、1,000 件の操作も適用する（12.6）', async () => {
    const steps = Array.from({ length: 120 }, (_, i) => ({ text: `手順${i + 1}`, body: `<p>${'説明'.repeat(150)}</p>` }));
    const made = await handleAiTool('edit_checklist', { operations: [{ op: 'createChecklist', title: '長い手順書', sections: [{ title: '準備', steps }] }] });
    const id = made.created[0];
    const p1 = await handleAiTool('get_checklist', { checklistId: id });
    assert.ok(p1.parts >= 2, `部分の数 ${p1.parts}`);
    assert.match(p1.note, /続きは part: 2 で取得してください。/);
    const ids = [];
    for (let k = 1; k <= p1.parts; k++) {
      const p = await handleAiTool('get_checklist', { checklistId: id, part: k });
      assert.ok(JSON.stringify(p).length <= 20000);
      for (const sec of p.sections) for (const x of sec.steps) ids.push(x.id);
    }
    assert.equal(ids.length, 120);
    await assert.rejects(handleAiTool('get_checklist', { checklistId: id, part: p1.parts + 1 }), /part は 1〜/);
    const ops = ids.flatMap((sid) => Array.from({ length: 9 }, (_, j) => ({ op: 'updateStep', stepId: sid, note: `メモ${j}` })));
    const r = await handleAiTool('edit_checklist', { operations: ops });
    assert.equal(r.rejected.length, 0);
    assert.equal(r.changes.length, 1080);
    await handleAiTool('edit_checklist', { operations: [{ op: 'deleteChecklist', checklistId: id }] });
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

// ---- v1.1.0 の追加（仕様 3.6・3.7・4.2） -----------------------------------------
// jsdom には画像のデコードと canvas がないため、imageaddstay.test.js と同じスタブを使う
const plain = (v) => JSON.parse(JSON.stringify(v)); // jsdom の画面の中で作った値を、比べられる形にする
function stubImagePipeline(win) {
  win.Image = class {
    constructor() { this.naturalWidth = 40; this.naturalHeight = 30; }
    set src(v) { this._src = v; setTimeout(() => this.onload && this.onload(), 0); }
    get src() { return this._src; }
  };
  const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
  win.HTMLCanvasElement.prototype.getContext = () => ctx;
  win.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,AAAA';
}

test('aiBridge: 画像の追加・更新の印・印刷の設定・添付した画像', async (t) => {
  const app = bootApp({ localStorage: seed() });
  t.after(() => app.close());
  const api = await app.api();
  stubImagePipeline(app.window);
  const { aiBridge, handleAiTool, store } = api;
  const item = (id) => store.state.checklists[0].sections[0].items.find((x) => x.id === id);

  await t.test('更新の印: 違う時は何も変えずに断り、変えた時は新しい印を返す', async () => {
    const o = await handleAiTool('get_checklist', { checklistId: 'c1' });
    assert.equal(o.updatedAt, new Date(1).toISOString());
    assert.equal(o.sections[0].steps[0].done, false, 'テンプレート型の手順にもチェックの状態を返す');
    const n = store.undoStack.length;
    await assert.rejects(handleAiTool('edit_checklist', { operations: [{ op: 'updateStep', stepId: 'a', note: 'x' }], expect: { c1: '2000-01-01T00:00:00.000Z' } }),
      /「経費精算」は、読んだ後に変更されました。get_checklist で読み直してから/);
    assert.equal(store.undoStack.length, n);
    assert.equal(item('a').note, '');
    const r = await handleAiTool('edit_checklist', { operations: [{ op: 'updateStep', stepId: 'a', note: 'x' }], expect: { c1: o.updatedAt } });
    assert.equal(r.changes.length, 1);
    assert.notEqual(r.updatedAt.c1, o.updatedAt);
    assert.equal(r.updatedAt.c1, (await handleAiTool('list_checklists')).checklists[0].updatedAt);
  });

  await t.test('edit_checklist: 続けて削除した手順の番号は、変更の前の番号で返す', async () => {
    const all = store.state.checklists.find((c) => c.id === 'c1').sections.flatMap((x) => x.items);
    const r = JSON.parse(JSON.stringify(await handleAiTool('edit_checklist', { checklistId: 'c1', operations: all.slice(0, 2).map((x) => ({ op: 'deleteStep', stepId: x.id })) })));
    assert.deepEqual(r.changes.map((c) => /^手順 (\d+)/.exec(c.label)[1]), ['1', '2']);
    assert.ok(r.changes.every((c) => !('parts' in c)));
    store.undo();
  });

  await t.test('addImage: 縮小した画像を保存して仮の画像と入れ替える。保存できない画像は外して理由を返す', async () => {
    const r = await aiBridge.apply([
      { op: 'addImage', stepId: 'b', data: PX_PNG, index: 0 },
      { op: 'addImage', stepId: 'b', attachment: 1 },
      { op: 'addImage', stepId: 'b', attachment: 3 },
      { op: 'updateStep', stepId: 'b', note: '画像を追加' },
    ], { checklistId: 'c1', attachments: [PX_PNG, PX_PNG] });
    assert.deepEqual(r.changes.map((c) => c.kind), ['addImage', 'addImage', 'updateStep']);
    assert.deepEqual(r.changes.slice(0, 2).map((c) => c.imageId), ['b#0', 'b#2'], '変更の一覧には、追加した後の ID を返す');
    assert.equal(r.rejected.length, 1);
    assert.match(r.rejected[0], /画像を追加できませんでした: 添付した画像 3 がありません/);
    const imgs = item('b').images;
    assert.equal(imgs.length, 3);
    assert.ok(imgs.every((x) => x), '仮の画像（空）が残っていない');
    assert.equal(imgs[1], PX_PNG); // 元の画像は 2 番目に
    assert.equal(item('b').note, '画像を追加');
    store.undo();
    assert.equal(item('b').images.length, 1);
  });

  await t.test('set_print_settings: 変えて今の設定を返す。履歴に積まない。誤りは断る', async () => {
    const n = store.undoStack.length;
    assert.deepEqual(plain(await handleAiTool('set_print_settings', {})), { paper: 'A4', orient: 'portrait', scale: 100, rows: null, cols: null });
    assert.deepEqual(plain(await handleAiTool('set_print_settings', { paper: 'A3', orient: 'landscape', scale: 80, rows: 2, cols: 3 })),
      { paper: 'A3', orient: 'landscape', scale: 80, rows: 2, cols: 3 });
    assert.deepEqual(plain(await handleAiTool('set_print_settings', { rows: null })), { paper: 'A3', orient: 'landscape', scale: 80, rows: null, cols: 3 });
    assert.equal(store.undoStack.length, n);
    await assert.rejects(handleAiTool('set_print_settings', { paper: 'A5' }), /用紙「A5」はありません/);
    await assert.rejects(handleAiTool('set_print_settings', { scale: 300 }), /30〜200/);
    await assert.rejects(handleAiTool('set_print_settings', { cols: 5 }), /1〜4/);
    await assert.rejects(handleAiTool('set_print_settings', { orient: 'up' }), /portrait/);
  });

  await t.test('get_page_image はデスクトップ版だけ', async () => {
    await assert.rejects(handleAiTool('get_page_image', { checklistId: 'c1' }), /ページの画像を作れません/);
    await assert.rejects(handleAiTool('get_attachment', { number: 1 }), /get_attachment/, '添付した画像のツールはない');
  });
});
