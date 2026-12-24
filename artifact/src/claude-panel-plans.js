// claude-panel-plans.js — 指示欄の「案を比べてから反映する」（CLMPanelPlans。指示欄の働きの 1 つ。claude-panel.js の FEATURES に並べる）
//
// 仕様: docs/design-ai-editing.md 7 章・14.10・15 章の場面 4、docs/spec-ai-panel.md 2.2・2.4
//   create({ view, hold, sync })   view: CLMPanelView.build の戻り値。hold(wait, show): 窓で利用者の答えを待つ。窓は、wait.offer のカードのボタンを押した時だけ開く。sync(): 指示欄の表示を合わせる（claude-panel.js）
//     戻り値の関数（指示欄の働きの形。14.10）:
//       sync({ off })        行の表示を合わせる。off: 使えない送り方の時（修正指示・新しい手順書を作る）
//       request()            送る時に、依頼へ加える内容。使わない時は null
//       done()               反映した後
//       dedupeOff()          整理を使えない理由
//       ui                   CLMFlow の ui に加える関数
(function () {
  'use strict';
  const BUSY = 'Claude が編集案を作っています…';
  const WAIT = { status: '案を選ぶのを待っています', mark: '選択待ち', toast: 'Claude の編集案ができました。選ぶまで、手順書は変わりません。', off: '「編集案を比べる」で案を選び、処理が終わるまで使えません。' };
  // 窓を開くボタンのカード。窓は、利用者が押した時だけ開く
  function offerOf(plans) {
    const places = plans.places();
    const n = places.reduce((sum, p) => sum + p.plans.length, 0);
    return { title: `編集案が ${n} 件できました`, text: `${places.length > 1 ? `${places.length} か所の案があります。` : ''}選ぶまで、手順書は変わりません。`, label: '編集案を比べる' };
  }

  function create({ view, hold, sync }) {
    const el = (...a) => window.CLMPanelView.el(...a);
    const box = el('input', { type: 'checkbox', id: 'cp-compare' });
    const row = el('label', { class: 'cp-check', title: '方向の違う編集案を並べて表示します。選んだ案だけを手順書に反映します' }, box, '案を比べてから反映する');
    view.dedupeRow.after(row);
    let off = false;
    box.addEventListener('change', sync);
    return {
      sync(state) { off = state.off; row.hidden = off; },
      request: () => (box.checked && !off ? { flow: { compare: true }, busy: BUSY, needsText: true } : null),
      done() { box.checked = false; sync(); },
      // 整理は、案を比べる時には使えない（整理を先に反映すると、案を選ばなくても手順書が変わるため）
      dedupeOff: () => (box.checked ? '案を比べる時は、使えません。' : ''),
      ui: {
        // 選べる案がなければ、カードを出さない。カードを出した後になくなった時は、窓を開かずに終える
        choose: ({ plans, ready, more }) => (ready() ? hold(Object.assign({}, WAIT, { offer: offerOf(plans) }), (signal) => (ready() ? window.CLMCompare.open({ plans, more, signal }) : {})) : Promise.resolve({})),
      },
    };
  }

  window.CLMPanelPlans = { create, WAIT };
})();
