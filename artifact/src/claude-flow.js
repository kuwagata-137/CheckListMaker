// claude-flow.js — 1 件の指示を、編集・結果の確認・承認・反映の順に進める（CLMFlow。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 2 章・14.3・14.8・14.10。
// 今は名前を公開するだけの空の部品（docs/design-ai-editing.md 14.0）。
//
// 関数一覧
//   probes  自己診断の関数の表（働きの名前 → 関数。14.10）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMFlow = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const probes = {};

  return { probes };
});
