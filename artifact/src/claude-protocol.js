// claude-protocol.js — Claude が返事に書く命令の説明・読み取り・検証（CLMProtocol。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 3 章・14.4・14.10。
// 今は名前を公開するだけの空の部品（docs/design-ai-editing.md 14.0）。登録の入れ物も空で、register はまだ何も記録しない。
//
// 関数一覧
//   register(command)  命令 { op, cap, rule, check, run } を登録する（14.10）
//   filters            Claude の書いた操作を、下書きに適用する前に検査する関数の並び（14.10）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMProtocol = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const filters = [];
  function register(/* command */) {}

  return { register, filters };
});
