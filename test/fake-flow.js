'use strict';
// 偽の進行: Claude を呼ばず、決めた操作を下書きに適用して反映する（docs/design-ai-editing.md 14.9）
const path = require('path');
const { ROOT } = require('./harness');
const CLMApproval = require(path.join(ROOT, 'artifact', 'src', 'claude-approval.js'));

// batches: 操作の配列の配列（Claude の返事 1 回分ずつ）。during(n): n 回目の適用の後に行う、利用者の編集
async function fakeFlow(bridge, batches, { checklistId, lists = [checklistId], during, pick = (p) => CLMApproval.allUnits(p.request) }) {
  const draft = bridge.openDraft({ lists });
  try {
    for (const [n, batch] of batches.entries()) {
      await draft.apply(batch, { checklistId });
      if (during) during(n);
    }
    draft.rebase();
    const preview = draft.preview();
    return await draft.commit({ request: preview.request, unitIds: pick(preview), ready: async () => {} });
  } finally { draft.dispose(); }
}

module.exports = { fakeFlow };
