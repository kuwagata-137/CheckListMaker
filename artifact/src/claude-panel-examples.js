// claude-panel-examples.js — 指示欄の「手本」（CLMPanelExamples。指示欄の働きの 1 つ。claude-panel.js の FEATURES に並べる）
//
// 仕様: docs/design-ai-editing.md 10.1・10.3・14.10・15 章の場面 5
//   手本の一覧・選択欄・「手本の手順書」の窓は claude-examples.js、依頼文と写しの検査は claude-flow-examples.js
//   create({ view, saveRecord, editing, sync })   saveRecord(name, record): 記録を保存する。editing(id): 今の対象で編集する手順書か（claude-panel.js）
//     戻り値の関数（指示欄の働きの形。14.10）:
//       sync()       選択肢と補足を、手順書と対象に合わせる
//       example()    選んでいる手本 { id, title }。使わない時は null
//       exampleWhy() 手本を選んでいるのに使えない理由の文
//       pickExample()  ［手本を選ぶ］を押した時。選択欄へ移る。手本を登録していない時は「手本の手順書」の窓を開く
//       choices()    登録した手本 [{ id, title }]（「指示を登録する」の窓で選ぶため）
(function () {
  'use strict';
  function create({ view, saveRecord, editing, sync }) {
    const examples = window.CLMExamples.create({ get: (name) => window.storageAPI.knowledgeGet(name), save: saveRecord, checklists: () => window.__clmApp.store.state.checklists });
    const picker = examples.picker({ edited: editing, onChange: sync });
    view.target.parentNode.after(picker.node); // 修正指示の間は、「対象」の行と一緒に隠れる（.cp-target-row）
    examples.load().catch(() => { /* 「手本の手順書」の窓を開いた時に読み直し、読めない時はそこで表示する */ });
    return {
      sync: () => picker.sync(),
      example() { const c = picker.read(); return c && { id: c.id, title: c.title || '無題' }; },
      exampleWhy: picker.why,
      pickExample: picker.pick,
      choices: () => examples.list().filter((r) => !r.gone).map((r) => ({ id: r.checklistId, title: r.title })),
    };
  }

  window.CLMPanelExamples = { create };
})();
