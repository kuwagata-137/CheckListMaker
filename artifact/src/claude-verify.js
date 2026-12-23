// claude-verify.js — 編集した画像を Claude に見せて確かめる依頼文と、返事の読み取り（CLMVerify。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 2.3・2.4・14.7。
// 今は名前を公開するだけの空の部品（docs/design-ai-editing.md 14.0）。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMVerify = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  return {};
});
