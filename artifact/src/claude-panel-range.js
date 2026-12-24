// claude-panel-range.js — 指示欄の「選んだ範囲」（CLMPanelRange。指示欄の働きの 1 つ。claude-panel.js の FEATURES に並べる）
//
// 仕様: docs/design-ai-editing.md 6 章・14.10・15 章の場面 4、docs/spec-ai-panel.md 2.2
//   範囲を選ぶボタンと、加えた範囲の一覧は claude-range-view.js、依頼文と反映の確かめは claude-flow-range.js
//   create({ view, open, narrow, sync })   open(): 指示欄を開く、narrow(): 指示欄が手順に重なる幅か、sync(): 指示欄の表示を合わせる
//     戻り値の関数（指示欄の働きの形。14.10）:
//       options()        「対象」に「選んだ範囲」を加えるか外す
//       sync({ busy })   処理中は、範囲を加えるボタンを隠す
//       dedupeOff()      整理を使えない理由
//       note()           「対象」の下の補足。範囲があるのに、対象が「選んだ範囲」でない時
//       request()        送る時に、依頼へ加える範囲。元の内容が変わった範囲がある時は refuse（送らない理由）
//       count()          加えた範囲の数
//       ranges()         今の対象で Claude に伝える範囲（表示だけに使う。元の内容が変わったかは調べない）
(function () {
  'use strict';
  const TEXT = {
    dedupe: '対象が「選んだ範囲」の時は、使えません。',
    wider: '選んだ範囲の外も変更します',
    unused: '選んだ範囲は使いません',
    away: (no) => `表示中の手順 ${no} は変更しません。`,
    changed: '元の内容が変わった範囲があります。その範囲を外すか、もう一度選んでください。',
  };

  function create({ view, open, narrow, sync }) {
    const app = () => window.__clmApp;
    const lists = () => app().store.state.checklists;
    let had = 0;
    const rv = window.CLMRangeView.create({ onAdd: open, onChange: changed, onEmpty: () => view.instr.focus({ preventScroll: true }), narrow });
    const away = window.CLMPanelView.el('p', { class: 'cp-note crv-away', hidden: true }); // 表示中の手順が、選んだ範囲の手順と違う時の知らせ
    view.target.parentNode.append(rv.box, away);
    window.CLMPanelRange.view = rv; // 試験とマニュアルの撮影用
    function changed() {
      const n = rv.list().length;
      if (n > had) view.revise.checked = false; // 範囲を加えた時は、修正指示ではなく、新しい指示にする（修正指示では、対象の行を隠すため）
      had = n;
      sync();
    }
    // 今の対象で Claude に伝える範囲。「この手順書」の時は、その手順書の範囲だけ
    function used() {
      const target = view.target.value;
      const c = app().currentChecklist();
      if (target === 'new') return [];
      return rv.list().filter((r) => target !== 'current' || (c && window.CLMRange.listOf(r, app().store.state.checklists) === c.id));
    }
    // 表示中の手順に範囲がない時の、その手順の番号
    function shownElsewhere() {
      const ranges = rv.list();
      if (view.target.value !== 'range' || !ranges.length) return 0;
      const f = window.CLMRange.stepIn(lists(), app().shownStepId());
      return f && app().currentChecklist() && !ranges.some((r) => r.stepId === f.item.id) ? f.no : 0;
    }
    return {
      options: () => rv.syncTarget(view.target),
      sync({ busy }) {
        rv.setEnabled(!busy);
        const no = shownElsewhere();
        away.hidden = !no;
        away.textContent = no ? TEXT.away(no) : '';
      },
      dedupeOff: () => (view.target.value === 'range' ? TEXT.dedupe : ''),
      note: () => (!rv.list().length || view.target.value === 'range' ? '' : used().length ? TEXT.wider : TEXT.unused),
      count: () => rv.list().length,
      ranges: used,
      request() {
        const restore = app().settleFocus(); // 入力中の欄を先に保存してから、元の内容が変わったかを調べる
        restore();
        rv.refresh();
        const ranges = used();
        if (!ranges.length) return null;
        const bad = window.CLMRange.check(ranges, lists()).find((x) => !x.ok);
        if (bad) { rv.reveal(bad.range.id); return { refuse: TEXT.changed }; }
        return { ranges, applied: () => ranges.forEach((r) => rv.remove(r.id)) }; // 反映した範囲は、元の内容が変わるため外す
      },
    };
  }

  window.CLMPanelRange = { create, TEXT };
})();
