// claude-records.js — 保存する記録を、読み直してから書く共用の処理（CLMRecords。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 10 章。
// 今は名前を公開するだけの空の部品（docs/design-ai-editing.md 14.0）。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMRecords = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  return {};
});
