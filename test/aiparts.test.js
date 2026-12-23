'use strict';
// AI 編集の土台（docs/design-ai-editing.md 14.0・14.9・14.10）の試験
//   - 新しい部品が、決めた順で読み込まれ、名前を公開する
//   - 偽の下書き（fake-draft.js）と偽の進行（fake-flow.js）の基本の動き
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./harness');
const { PANEL } = require('../tools/build-artifact');
const { fakeClaude, bootArtifact } = require('./artifact-harness');
const { fakeDraft } = require('./fake-draft');
const { fakeFlow } = require('./fake-flow');

const PARTS = {
  'claude-records.js': 'CLMRecords', 'claude-approval.js': 'CLMApproval', 'claude-protocol.js': 'CLMProtocol', 'claude-verify.js': 'CLMVerify',
  'claude-flow.js': 'CLMFlow', 'claude-flow-make.js': 'CLMFlowMake', 'claude-result-text.js': 'CLMResultText', 'claude-cards.js': 'CLMCards', 'claude-requests.js': 'CLMRequests', 'claude-copy.js': 'CLMCopy', 'claude-examples.js': 'CLMExamples', 'claude-shortcuts.js': 'CLMShortcuts',
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const step = (id, text) => ({ id, text, done: false, note: '', time: '', images: [], body: '' });
const makeStore = () => ({ state: { checklists: [
  { id: 'c1', title: '経費精算', type: 'template', updatedAt: 1000, sections: [{ id: 's1', title: '準備', items: [step('a', '領収書を集める'), step('b', '画面を開く')] }] },
] } });
const allUnits = (preview) => preview.request.units.map((u) => u.id);

test('AI 編集の部品: 決めた位置で読み込む（14.0）', () => {
  const run = (from, n) => PANEL.slice(PANEL.indexOf(from), PANEL.indexOf(from) + n);
  assert.deepEqual(run('claude-records.js', 2), ['claude-records.js', 'claude-knowledge.js']);
  assert.deepEqual(run('claude-changes.js', 6), ['claude-changes.js', 'claude-approval.js', 'claude-protocol.js', 'claude-verify.js', 'claude-flow.js', 'claude-result-text.js']);
  assert.deepEqual(run('claude-panel-view.js', 4), ['claude-panel-view.js', 'claude-compare.js', 'claude-cards.js', 'claude-requests.js']);
  assert.deepEqual(run('claude-change-rows.js', 5), ['claude-change-rows.js', 'claude-plans.js', 'claude-flow-plans.js', 'claude-flow-range.js', 'claude-flow-make.js']);
  assert.deepEqual(PANEL.slice(-5), ['claude-panel-plans.js', 'claude-panel-range.js', 'claude-panel-examples.js', 'claude-panel-shortcuts.js', 'claude-panel.js']);
  assert.equal(new Set(PANEL).size, PANEL.length, '同じ部品を 2 回読み込まない');
});

// 別のファイルが同じ名前のクラスを決めると、別の窓の幅などが変わる（「範囲を囲む」の窓の幅が、「対応できなかった要望」の窓に付いたことがある）
test('AI 編集の部品: 見た目を決めるクラスの名前が、ファイルの間で重ならない', () => {
  const owner = new Map();
  const twice = [];
  for (const file of PANEL) {
    const src = fs.readFileSync(path.join(ROOT, 'artifact', 'src', file), 'utf8');
    for (const name of new Set([...src.matchAll(/^ *(?:\.modal)?\.([a-z]+-[\w-]+) \{/gm)].map((m) => m[1]))) {
      if (owner.has(name)) twice.push(`${name}: ${owner.get(name)} と ${file}`); else owner.set(name, file);
    }
  }
  assert.ok(owner.size > 60, `調べたクラス ${owner.size}`);
  assert.deepEqual(twice, []);
});

test('AI 編集の部品: Node と Claude 版の画面の両方で、名前を公開する', async (t) => {
  const app = bootArtifact(fakeClaude());
  t.after(() => app.close());
  await app.api();
  for (const [file, name] of Object.entries(PARTS)) {
    assert.equal(typeof require(path.join(ROOT, 'artifact', 'src', file)), 'object', `${file}（Node）`);
    assert.equal(typeof app.window[name], 'object', `window.${name}`);
  }
  for (const P of [require('../artifact/src/claude-protocol.js'), app.window.CLMProtocol]) {
    assert.equal(typeof P.register, 'function');
    assert.ok(Array.isArray(P.filters));
  }
  assert.equal(typeof app.window.CLMFlow.probes, 'object');
});

test('偽の下書き: 適用しても手順書を変えず、反映した時に 1 層の記録で変える', async () => {
  const store = makeStore();
  const before = clone(store.state.checklists);
  const draft = fakeDraft(store)({ lists: ['c1'] });
  const first = await draft.apply([{ op: 'updateStep', stepId: 'a', note: '月末まで' }], { checklistId: 'c1' });
  assert.equal(first.changes.length, 1);
  assert.deepEqual([first.rejected, first.drawn, first.undoId], [[], [], null]);
  const bad = await draft.apply([{ op: 'updateStep', stepId: 'zz', text: 'ない手順' }], { checklistId: 'c1' });
  assert.equal(bad.rejected.length, 1);
  await draft.apply([{ op: 'updateStep', stepId: 'b', text: '申請の画面を開く' }], { checklistId: 'c1' });
  assert.deepEqual(store.state.checklists, before, '反映するまで、手順書は変わらない');
  assert.match(JSON.stringify(await draft.getMany(['c1'])), /申請の画面を開く/, '下書きの内容を読む');

  const preview = draft.preview();
  assert.deepEqual(preview.before, before);
  assert.equal(preview.request.layers.length, 1);
  assert.equal(preview.request.units.length, 2);
  const r = await draft.commit({ request: preview.request, unitIds: allUnits(preview) });
  assert.equal(r.ok, true);
  assert.equal(r.changes.length, 2);
  assert.deepEqual(store.state.checklists, preview.after);
  assert.equal(store.state.checklists[0].sections[0].items[0].note, '月末まで');
  assert.deepEqual(draft.calls, [['commit', allUnits(preview)]]);
});

test('偽の下書き: 決めた失敗を返す時は、手順書を変えない', async () => {
  const store = makeStore();
  const before = clone(store.state.checklists);
  const commitResult = { ok: false, code: 'save_failed', message: '保存できませんでした。' };
  const draft = fakeDraft(store, { commitResult })({ lists: ['c1'] });
  await draft.apply([{ op: 'deleteStep', stepId: 'a' }], { checklistId: 'c1' });
  const preview = draft.preview();
  assert.equal(await draft.commit({ request: preview.request, unitIds: allUnits(preview) }), commitResult);
  assert.deepEqual(store.state.checklists, before);
});

test('偽の進行: Claude 版の画面の aiBridge.openDraft に偽の下書きを入れ、順に適用して反映する', async (t) => {
  const app = bootArtifact(fakeClaude());
  t.after(() => app.close());
  await app.api();
  const bridge = app.window.__clmApp.aiBridge;
  const store = makeStore();
  const open = fakeDraft(store);
  let draft = null;
  bridge.openDraft = (opts) => { draft = open(opts); return draft; };
  const seen = [];
  const r = await fakeFlow(bridge, [
    [{ op: 'updateStep', stepId: 'a', text: '領収書をそろえる' }],
    [{ op: 'updateStep', stepId: 'b', text: '申請の画面を開く' }],
  ], { checklistId: 'c1', pick: allUnits, during: (n) => seen.push([n, store.state.checklists[0].sections[0].items[0].text]) });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, [[0, '領収書を集める'], [1, '領収書を集める']], '適用の途中では、手順書は変わらない');
  assert.deepEqual(store.state.checklists[0].sections[0].items.map((x) => x.text), ['領収書をそろえる', '申請の画面を開く']);
  assert.equal(draft.calls.at(-1), 'dispose', '最後に下書きを捨てる');
});
