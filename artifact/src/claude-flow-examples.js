// claude-flow-examples.js — 手本を選んだ指示の進め方（CLMFlow.parts と CLMProtocol.filters に登録する。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 10.1・10.3・14.10。手本の特徴・写しの検査・枠の色と太さは claude-examples.js、選択欄は claude-panel-examples.js
//   手本は、CLMFlow.run の jobs の 1 件ごとの example（CLMExamples.prepare の戻り値）で受け取る。ない時は、何もしない
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-flow.js'), require('./claude-protocol.js'));
  else factory(root.CLMFlow, root.CLMProtocol);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Flow, Protocol) {
  'use strict';
  const exampleOf = (F) => (F.job && F.job.example) || null;

  // jobs は、登録した指示では 1 つずつ作られるため、依頼文を作る時に調べる
  Flow.parts.push(() => ({ rules: (F) => (exampleOf(F) ? exampleOf(F).section : '') }));
  // 質問への回答にある文は、利用者が書いたか選んだ文なので、手本と同じでも受け付ける
  Protocol.filters.push((operations, F, { part } = {}) => (exampleOf(F) ? exampleOf(F).filter(operations, { part, ranges: F.job.ranges || [], texts: F.answer && F.answer.answer ? [F.answer.answer] : [] }) : { operations }));

  return { exampleOf };
});
