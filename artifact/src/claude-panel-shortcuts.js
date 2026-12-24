// claude-panel-shortcuts.js — 指示欄の「登録した指示」（CLMPanelShortcuts。指示欄の働きの 1 つ。claude-panel.js の FEATURES に並べる）
//
// 仕様: docs/design-ai-editing.md 10.2・10.3・14.10・15 章の場面 6。記録・ボタンの行・窓・順番の実行は claude-shortcuts.js
//   create({ view, saveRecord, context, runShortcut, examples, chosen, findExample })   context(): { checklistId, stepId, busy }。runShortcut(登録した指示): 送る（claude-panel.js）
//     戻り値の関数（指示欄の働きの形。14.10）:
//       sync()           ボタンの行を合わせる
//       editShortcut(id)  登録した指示の手本を選び直す窓を開く
//       register(asked)  ［この指示を登録］から窓を開く。asked は CLMShortcuts.initialOf の引数
(function () {
  'use strict';
  const SAVED = '指示を登録しました。';

  function create({ view, saveRecord, context, runShortcut, examples, chosen, findExample }) {
    const shortcuts = window.CLMShortcuts.create({ get: (name) => window.storageAPI.knowledgeGet(name), save: saveRecord, examples, chosen, findExample });
    const bar = shortcuts.bar({ context, onRun: runShortcut });
    view.form.after(bar.node); // 入力の部分の外。下へ送らなくても見える
    shortcuts.load().catch(() => { /* 窓を開いた時に読み直し、読めない時はそこで表示する */ });
    return {
      sync: () => bar.sync(),
      editShortcut: (id) => shortcuts.open({ editId: id, onClose: bar.sync }),
      register: (asked) => shortcuts.open({ initial: window.CLMShortcuts.initialOf(asked), onSaved: () => window.__clmApp.showToast(SAVED), onClose: bar.sync }),
    };
  }

  window.CLMPanelShortcuts = { create, SAVED };
})();
