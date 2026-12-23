// claude-requests.js — 対応できなかった要望の一覧（CLMRequests）
//
// 仕様: docs/design-ai-editing.md 10 章。
// 今は名前を公開するだけの空の部品（docs/design-ai-editing.md 14.0）。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMRequests = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  return {};
});
