// claude-approval.js — 反映の前に、削除と変更の件数を数え、反映する変更を選ぶ（CLMApproval。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 5 章・14.6。
// 今は名前を公開するだけの空の部品（docs/design-ai-editing.md 14.0）。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMApproval = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  return {};
});
