// claude-cards.js — 指示欄に表示する、質問・承認・対応できない・上限のカード（CLMCards）
//
// 仕様: docs/design-ai-editing.md 5 章・14.5。
// 今は名前を公開するだけの空の部品（docs/design-ai-editing.md 14.0）。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMCards = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  return {};
});
