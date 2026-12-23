// claude-panel-plans.js — 指示欄の「案を比べてから反映する」（CLMPanelPlans。指示欄の働きの 1 つ。claude-panel.js の FEATURES に並べる）
//
// 仕様: docs/design-ai-editing.md 7 章・14.10・15 章の場面 4、docs/spec-ai-panel.md 2.2・2.4
//   create({ view, hold })   view: CLMPanelView.build の戻り値。hold(wait, show): 窓で利用者の答えを待つ（claude-panel.js）
//     戻り値の関数（指示欄の働きの形。14.10）:
//       sync({ off })        行の表示を合わせる。off: 使えない送り方の時（修正指示・新しい手順書を作る）
//       request()            送る時に、依頼へ加える内容。使わない時は null
//       done()               反映した後
//       opened()             別の手順書を開いて、整理のチェックを付けた後
//       ui                   CLMFlow の ui に加える関数
(function () {
  'use strict';
  const BUSY = 'Claude が編集案を作っています…';
  const WAIT = { status: '案を選ぶのを待っています', mark: '選択待ち', toast: 'Claude の編集案ができました。案を選ぶと、手順書に反映します。', off: '「編集案を比べる」で案を選び、処理が終わるまで使えません。' };

  function create({ view, hold }) {
    const el = (...a) => window.CLMPanelView.el(...a);
    const box = el('input', { type: 'checkbox', id: 'cp-compare' });
    const row = el('label', { class: 'cp-check', title: '方向の違う編集案を並べて表示します。選んだ案だけを手順書に反映します' }, box, '案を比べてから反映する');
    const why = el('small', { class: 'cp-note', id: 'cp-dedupe-why', text: '案を比べる時は、使えません。', hidden: true });
    view.dedupeRow.append(why);
    view.dedupeRow.after(row);
    let kept = false; // 案を比べる前の、整理のチェック。外した時に戻す
    let off = false;
    // 整理は、案を比べる時には使えない（整理を先に反映すると、案を選ばなくても手順書が変わるため）
    function link() {
      const on = box.checked;
      if (on !== view.dedupe.disabled) {
        if (on) kept = view.dedupe.checked;
        view.dedupe.checked = on ? false : kept;
      }
      view.dedupe.disabled = on;
      why.hidden = !on;
      if (on) view.dedupe.setAttribute('aria-describedby', why.id); else view.dedupe.removeAttribute('aria-describedby');
    }
    box.addEventListener('change', link);
    return {
      sync(state) { off = state.off; row.hidden = off; },
      request: () => (box.checked && !off ? { flow: { compare: true }, busy: BUSY, needsText: true } : null),
      done() { box.checked = false; link(); },
      opened() { if (box.checked) { kept = true; view.dedupe.checked = false; } },
      ui: {
        choose: ({ plans, ready, more }) => hold(WAIT, (signal) => (ready() ? window.CLMCompare.open({ plans, more, signal }) : {})),
      },
    };
  }

  window.CLMPanelPlans = { create, WAIT };
})();
