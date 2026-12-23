// claude-compare.js — 今の内容と編集案を並べて選ぶ窓「編集案を比べる」（CLMCompare）
//
// 仕様: docs/design-ai-editing.md 7 章・15 章の場面 4（基準 7-4〜7-6）。案の用意と反映は claude-plans.js
//   open({ plans, more, signal })  → Promise { [場所の id]: 案の番号 | null }（null は［反映しない］）
//     plans: CLMPlans.create の戻り値。more(id, signal) → { ok, reason }: ［別の案を作る］の送信と plans.replace。省くとボタンを表示しない
//     signal が中止になった時は、窓を閉じて、CLMJob.cancelError() と同じ形の誤りを投げる
//   窓は .modal-overlay を使う。開いている間、指示欄の waitReady が反映を待つ
(function () {
  'use strict';
  const CSS = `
  .modal.cc-dialog { max-width: 1080px; width: min(1080px, calc(100vw - 48px)); max-height: calc(100vh - 32px); display: flex; flex-direction: column; }
  .cc-dialog [hidden] { display: none; }
  .cc-dialog h2 { margin: 0 0 4px; font-size: 1.3rem; }
  .cc-dialog p { margin: 0; font-size: 0.9rem; overflow-wrap: anywhere; }
  .cc-dialog .cc-msg:empty { display: none; }
  .cc-dialog .cc-msg { color: var(--text); margin-top: 6px; }
  .cc-dialog .cc-msg.is-error { color: var(--danger); }
  .cc-scroll { overflow: auto; min-height: 0; margin: 12px -4px; padding: 2px 4px; }
  .cc-cards { display: grid; grid-template-columns: repeat(var(--n), minmax(190px, 1fr)); gap: 0 12px; border: 0; margin: 0; padding: 0; min-width: 0; }
  .cc-card { display: grid; grid-template-rows: subgrid; grid-row: span var(--rows); gap: 8px; align-content: start; min-width: 0; border: 1px solid var(--border); border-radius: 10px; padding: 0 12px 12px;
    background: var(--surface); color: var(--text); font-size: 0.93rem; line-height: 1.65; }
  .cc-card[data-no] { cursor: pointer; }
  .cc-card.is-now { background: var(--surface-2); }
  .cc-card:has(:checked) { outline: 2px solid var(--primary); outline-offset: -1px; }
  .cc-title { position: sticky; top: 0; z-index: 1; display: flex; gap: 7px; align-items: flex-start; margin: 1px 0 0; padding: 11px 0 2px; background: inherit; font-size: 0.98rem; font-weight: 700; overflow-wrap: anywhere; }
  .cc-title input { flex: none; margin: 0.42em 0 0 2px; }
  .cc-title label { cursor: pointer; }
  .cc-cell { min-width: 0; overflow-wrap: anywhere; }
  .cc-label { display: block; color: var(--muted); font-size: 0.8rem; }
  .cc-text { white-space: pre-wrap; }
  .cc-html > :first-child { margin-top: 0; }
  .cc-html > :last-child { margin-bottom: 0; }
  .cc-html p { margin: 0 0 6px; font-size: inherit; color: inherit; }
  .cc-html ul, .cc-html ol { margin: 0; padding-left: 1.4em; }
  .cc-html table { border-collapse: collapse; max-width: 100%; }
  .cc-html td, .cc-html th { border: 1px solid var(--border-strong); padding: 2px 6px; }
  /* 暗い配色でも、本文は白い面に表示する（index.html の .rb-body と同じ。文字の色・セルの塗りつぶしを、編集画面と同じに見せるため） */
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) .cc-html { --text: #1c2430; --border-strong: #c4cbd3; color-scheme: light; background: #fff; color: var(--text); border-radius: 7px; padding: 6px 9px; }
  }
  .cc-none { color: var(--muted); }
  .cc-pics { display: grid; gap: 6px; }
  .cc-pics img { display: block; width: 100%; border: 1px solid var(--border); border-radius: 4px; background: #fff; }
  .cc-acts { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
  .cc-acts > .cc-space { flex: 1; }
  `;
  const PIC_EDGE = 900; // 並べる画像の長辺。画面の拡大率が 2 倍の時も、細かい字が読める大きさ
  const TEXT = {
    esc: '案を選んで反映するか、［反映しない］を押してください。',
    making: '別の案を作っています。前の案も選べます。',
    failed: '別の案を作れませんでした。前の案から選んでください。',
    noImage: '画像を読み込めませんでした。',
  };
  const el = (...a) => window.CLMPanelView.el(...a);
  let seq = 0;

  function cellNode(cell, showImage) {
    if (!cell) return el('span', { class: 'cc-none', text: '今のまま' });
    if (cell.note !== undefined) return el('span', { class: 'cc-none', text: cell.note });
    if (cell.text !== undefined) return el('div', { class: 'cc-text', text: cell.text });
    if (cell.images) return el('div', { class: 'cc-pics' }, ...cell.images.map(showImage));
    const box = el('div', { class: 'cc-html' });
    box.innerHTML = window.__clmApp.sanitizeBodyHtml(cell.html);
    return box;
  }

  function open({ plans, more = null, signal = null }) {
    if (!document.getElementById('cc-style')) document.head.append(el('style', { id: 'cc-style', text: CSS }));
    const id = `cc${(seq += 1)}`;
    const back = document.activeElement;
    const order = plans.places().map((p) => p.id);
    const choice = {}; // 場所の id → 案の番号 | null。まだ選んでいない場所は、ない
    let at = 0;
    let making = null; // ［別の案を作る］の送信の AbortController
    let drawn = 0; // 表示し直した回数。前の表示の画像の読み込みを捨てるため

    const lead = el('p', { id: `${id}-lead` });
    const rest = el('p');
    const msg = el('p', { class: 'cc-msg', role: 'status' });
    const cards = el('fieldset', { class: 'cc-cards', 'aria-label': '編集案' });
    const scroll = el('div', { class: 'cc-scroll' }, cards);
    const button = (text, onclick, cls = '') => el('button', { class: `btn ${cls}`.trim(), type: 'button', text, onclick });
    const prev = button('前の場所に戻る', () => { stopMaking(); at -= 1; show(); });
    const skip = button('反映しない', () => decide(null));
    const again = button('別の案を作る', makeMore);
    const go = el('button', { class: 'btn primary', type: 'submit' });
    const form = el('form', { class: 'modal cc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-lead` },
      el('h2', { id: `${id}-title`, text: '編集案を比べる' }), lead, rest, scroll, msg, el('div', { class: 'cc-acts' }, prev, el('span', { class: 'cc-space' }), skip, more ? again : null, go));
    const overlay = el('div', { class: 'modal-overlay' }, form);

    const say = (text, isError = false) => { msg.textContent = text; msg.classList.toggle('is-error', isError); };
    const picked = () => { const x = cards.querySelector('input:checked'); return x ? Number(x.value) : null; };
    const isLast = () => at === order.length - 1;
    // 最後の場所までは手順書に反映しないため、名前を分ける
    const syncGo = () => { go.textContent = `案 ${picked()} を${isLast() ? '反映する' : '選んで次へ'}`; };
    const chosenBefore = () => order.slice(0, at).filter((x) => choice[x]).length;
    const restText = () => {
      if (!isLast()) return `残り ${order.length - 1 - at} か所を選ぶと、手順書に反映します。`;
      return chosenBefore() ? `選び終わると、前の ${chosenBefore()} か所で選んだ案も、まとめて手順書に反映します。` : '';
    };

    // 画像は、文章を表示した後に、上から順に 1 枚ずつ読み込む
    async function loadImages(jobs, turn) {
      for (const { pic, node } of jobs) {
        if (turn !== drawn) return;
        try {
          const r = await pic.draft.image(pic.id, PIC_EDGE, { area: pic.area });
          if (turn === drawn) node.src = `data:${r.mimeType};base64,${r.data}`;
        } catch (_) {
          if (turn === drawn) node.replaceWith(el('span', { class: 'cc-none', text: TEXT.noImage }));
        }
      }
    }
    // focus: 選んでいる案にフォーカスを移す
    function show({ focus = true } = {}) {
      const v = plans.view(order[at]);
      const turn = (drawn += 1);
      const jobs = [];
      const many = order.length > 1;
      lead.textContent = `${v.name}${many ? `（${at + 1} / ${order.length} か所目）` : ''}。${{ range: '囲んだ範囲の周りを拡大しています。', changed: '変えた所の周りを拡大しています。' }[v.zoom] || ''}選んだ案だけを手順書に反映します。`;
      rest.textContent = restText();
      const image = (alt) => (pic) => { const node = el('img', { alt }); jobs.push({ pic, node }); return node; };
      const cellsOf = (get, name) => v.rows.map((r) => el('div', { class: 'cc-cell' }, v.rows.length > 1 ? el('span', { class: 'cc-label', text: r.label }) : null, cellNode(get(r), image(`${name}の画像`))));
      const chosen = v.plans.some((p) => p.no === choice[order[at]]) ? choice[order[at]] : v.plans[0].no;
      const planCard = (p) => {
        const radio = el('input', { type: 'radio', name: `${id}-plan`, value: String(p.no), id: `${id}-p${p.no}`, 'aria-describedby': `${id}-c${p.no}`, onchange: syncGo });
        radio.checked = p.no === chosen;
        const cells = cellsOf((r) => p.cells[r.id], `案 ${p.no}`);
        if (p.notes.length) cells[cells.length - 1].append(el('p', { class: 'cc-none', text: `この案のうち、反映できない変更: ${p.notes.join('、')}` }));
        const card = el('div', { class: 'cc-card', 'data-no': String(p.no), id: `${id}-c${p.no}` }, el('div', { class: 'cc-title' }, radio, el('label', { for: radio.id, text: `案 ${p.no}　${p.title}` })), ...cells);
        // 案のどこを押しても選べる。文字を選んでいる間は、選択を変えない
        card.addEventListener('click', (e) => {
          if (e.target.closest('a')) e.preventDefault(); // 案の中のリンクは開かない
          if (e.target.closest('input, label') || !window.getSelection().isCollapsed) return;
          radio.checked = true;
          radio.focus();
          syncGo();
        });
        return card;
      };
      const now = el('div', { class: 'cc-card is-now' }, el('div', { class: 'cc-title', text: '今の内容' }), ...cellsOf((r) => r.now, '今の内容'));
      cards.style.setProperty('--n', v.plans.length + 1);
      cards.style.setProperty('--rows', v.rows.length + 1);
      cards.replaceChildren(now, ...v.plans.map(planCard));
      scroll.scrollTop = 0;
      prev.hidden = at === 0;
      say('');
      syncGo();
      if (focus) cards.querySelector('input:checked').focus();
      loadImages(jobs, turn);
    }
    function stopMaking() {
      if (making) making.abort();
      making = null;
      again.textContent = '別の案を作る';
      again.disabled = false;
      again.removeAttribute('aria-busy');
    }
    // 作っている間も、前の案を選んで先へ進める。その時は、作るのを止める
    async function makeMore() {
      const ctrl = new AbortController();
      making = ctrl;
      again.textContent = '別の案を作っています…';
      again.disabled = true;
      again.setAttribute('aria-busy', 'true');
      if (!form.contains(document.activeElement) || document.activeElement === again) cards.querySelector('input:checked').focus();
      say(TEXT.making);
      let r;
      try { r = await more(order[at], ctrl.signal); } catch (e) { r = { ok: false, reason: (e && (e.text || e.message)) || '' }; }
      if (making !== ctrl) return;
      stopMaking();
      if (!r || !r.ok) { say(`${TEXT.failed}${r && r.reason ? `（${r.reason}）` : ''}`, true); return; }
      delete choice[order[at]];
      show();
      say(`別の案を ${plans.view(order[at]).plans.length} つ表示しました。`);
    }
    let finish = null;
    function decide(no) {
      stopMaking();
      choice[order[at]] = no;
      if (!isLast()) { at += 1; show(); } else finish.done(choice);
    }
    form.addEventListener('submit', (e) => { e.preventDefault(); decide(picked()); });
    overlay.addEventListener('keydown', (e) => {
      e.stopPropagation(); // 編集画面のキー操作を働かせない
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); say(TEXT.esc); }
      if (e.key !== 'Tab') return;
      // Tab で窓の外へ移動しないようにする。ラジオボタンは、選んでいる 1 つだけに止まる
      const stops = [...form.querySelectorAll('button, input:checked')].filter((x) => !x.disabled && !x.hidden);
      const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
      if (document.activeElement !== edge && form.contains(document.activeElement)) return;
      e.preventDefault();
      (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
    });

    return new Promise((resolve, reject) => {
      const close = () => {
        drawn += 1;
        stopMaking();
        overlay.remove();
        if (signal) signal.removeEventListener('abort', stop);
        const to = back && back.isConnected && back !== document.body ? back : document.getElementById('cp-instr');
        if (to) to.focus();
      };
      const stop = () => { close(); reject(Object.assign(new Error('止めました。'), { name: 'AbortError', code: 'cancelled' })); };
      finish = { done: (v) => { close(); resolve(v); } };
      if (!order.length) { resolve({}); return; }
      if (signal && signal.aborted) { stop(); return; }
      if (signal) signal.addEventListener('abort', stop, { once: true });
      document.body.append(overlay);
      show();
    });
  }

  window.CLMCompare = { open, TEXT };
})();
