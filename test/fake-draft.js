'use strict';
// 偽の下書き: aiBridge.openDraft の代わり（docs/design-ai-editing.md 14.9）
const path = require('path');
const { ROOT } = require('./harness');
const CLMOps = require('../checklist-ops.js');
const CLMChanges = require(path.join(ROOT, 'artifact', 'src', 'claude-changes.js'));

// openDraft の代わり。store は { state: { checklists } }。commitResult を渡すと、反映の失敗を試せる
function fakeDraft(store, { commitResult = null } = {}) {
  const clone = (v) => JSON.parse(JSON.stringify(v));
  return function openDraft() {
    const before = clone(store.state.checklists);
    let state = clone(store.state);
    const changes = [];
    const calls = [];
    return {
      calls, rebase: () => ({ dropped: [] }), dispose() { calls.push('dispose'); },
      snapshot: () => null, imageIdOf: () => null, pixels: async () => null,
      duplicates: async () => ({ images: [], texts: [], hashedImages: 0, totalImages: 0 }),
      getMany: async (ids) => CLMOps.outlineState(state, { checklistIds: ids }),
      image: async (id, edge, opt) => { calls.push(['image', id, opt || null]); return { mimeType: 'image/jpeg', data: '/9j/', width: 100, height: 50, area: (opt && opt.area) || null }; },
      async apply(operations, opts) {
        const r = CLMOps.applyOperations(state, operations, { checklistId: opts.checklistId, only: opts.only || null });
        state = r.state;
        changes.push(...r.changes);
        return { changes: r.changes, rejected: r.rejected, created: r.created, deleted: r.deleted, summary: '', undoId: null, updatedAt: {}, drawn: [] };
      },
      preview() {
        const after = clone(state.checklists);
        return { before, after, changes, request: CLMChanges.build([{ before, after, changes }]) };
      },
      async commit({ request, unitIds }) { // unitIds は記録するだけで、いつも全部を反映する
        calls.push(['commit', unitIds]);
        if (commitResult) return commitResult;
        store.state.checklists = clone(state.checklists);
        return { ok: true, record: { before, after: clone(state.checklists), changes }, request, changes, created: [], deleted: [], unapplied: [] };
      },
    };
  };
}

module.exports = { fakeDraft };
