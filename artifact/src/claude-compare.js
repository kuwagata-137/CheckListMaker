// claude-compare.js — 今の内容と編集案を並べて選ぶ窓「編集案を比べる」（CLMCompare）
//
// 仕様: docs/design-ai-editing.md 7 章・15 章の場面 4（基準 7-4〜7-6）。案の用意と反映は claude-plans.js
//   open({ plans, more, signal })  → Promise { [場所の id]: 案の番号 | null }（null は［反映しない］。［すべて反映しない］の時は空）
//     plans: CLMPlans.create の戻り値。more(id, signal) → { ok, reason }: ［別の案を作る］の送信と plans.replace。省くとボタンを表示しない
//     signal が中止になった時は、窓を閉じて、CLMJob.cancelError() と同じ形の誤りを投げる
//   窓は .modal-overlay を使う。開いている間、指示欄の waitReady が反映を待つ
(function () {
  'use strict';
  const CSS = `
  .modal.cmp-dialog { max-width: 1080px; width: min(1080px, calc(100vw - 48px)); max-height: calc(100vh - 32px); display: flex; flex-direction: column; }
  .cmp-dialog [hidden] { display: none; }
  .cmp-dialog h2 { margin: 0 0 4px; font-size: 1.3rem; outline: none; }
  .cmp-dialog p { margin: 0; font-size: 0.9rem; overflow-wrap: anywhere; }
  .cmp-dialog .cmp-msg:empty { display: none; }
  .cmp-dialog .cmp-msg { color: var(--text); margin-top: 6px; }
  .cmp-dialog .cmp-msg.is-error { color: var(--danger); }
  .cmp-scroll { overflow: auto; min-height: 0; margin: 12px -4px; padding: 2px 4px; }
  .cmp-cards { display: grid; grid-template-columns: repeat(var(--n), minmax(190px, 1fr)); gap: 0 12px; border: 0; margin: 0; padding: 0; min-width: 0; }
  .cmp-card { display: grid; grid-template-rows: subgrid; grid-row: span var(--rows); gap: 8px; align-content: start; min-width: 0; border: 1px solid var(--border); border-radius: 10px; padding: 0 12px 12px;
    background: var(--surface); color: var(--text); font-size: 0.93rem; line-height: 1.65; }
  .cmp-card[data-no] { cursor: pointer; }
  .cmp-card.is-now { background: var(--surface-2); }
  .cmp-card:has(:checked) { outline: 2px solid var(--primary); outline-offset: -1px; }
  .cmp-title { position: sticky; top: 0; z-index: 1; display: flex; gap: 7px; align-items: flex-start; margin: 1px 0 0; padding: 11px 0 2px; background: inherit; font-size: 0.98rem; font-weight: 700; overflow-wrap: anywhere; }
  .cmp-title input { flex: none; margin: 0.42em 0 0 2px; }
  .cmp-title label { cursor: pointer; }
  .cmp-cell { min-width: 0; overflow-wrap: anywhere; }
  .cmp-label { display: block; color: var(--muted); font-size: 0.8rem; }
  .cmp-text { white-space: pre-wrap; }
  .cmp-html > :first-child { margin-top: 0; }
  .cmp-html > :last-child { margin-bottom: 0; }
  .cmp-html p { margin: 0 0 6px; font-size: inherit; color: inherit; }
  .cmp-html ul, .cmp-html ol { margin: 0; padding-left: 1.4em; }
  .cmp-html table { border-collapse: collapse; max-width: 100%; }
  .cmp-html td, .cmp-html th { border: 1px solid var(--border-strong); padding: 2px 6px; }
  /* 暗い配色でも、本文は白い面に表示する（index.html の .rb-body と同じ。文字の色・セルの塗りつぶしを、編集画面と同じに見せるため） */
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) .cmp-html { --text: #1c2430; --border-strong: #c4cbd3; color-scheme: light; background: #fff; color: var(--text); border-radius: 7px; padding: 6px 9px; }
  }
  .cmp-none { color: var(--muted); }
  .cmp-dialog .cmp-warn { margin-top: 6px; color: var(--danger); font-weight: 700; }
  .cmp-notes { margin: 0; padding-left: 1.3em; }
  .cmp-notes li, .cmp-dialog .cmp-msg { white-space: pre-line; }
  .cmp-pics { display: grid; gap: 6px; }
  .cmp-pics img { display: block; width: 100%; border: 1px solid var(--border); border-radius: 4px; background: #fff; }
  .cmp-acts { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
  .cmp-acts > .cmp-space { flex: 1; }
  .cmp-acts .btn { white-space: nowrap; }
  .cmp-acts .cmp-quit { border-color: transparent; background: none; box-shadow: none; color: var(--muted); text-decoration: underline; text-underline-offset: 3px; }
  .cmp-acts .cmp-quit:hover { color: var(--text); }
  @media (max-width: 900px) { .cmp-acts { gap: 5px; } .cmp-acts > .cmp-space { flex-basis: 0; min-width: 0; } .cmp-acts .btn { padding: 7px; font-size: 0.86rem; } }
  `;
  const LIMITS = { hold: 500 }; // hold（ミリ秒）: 窓を開いた時と場所を切り替えた時に、ボタンを受け付けない時間（ダブルクリックで、見ていない案を決めないため）。過ぎた後は、続けて押した操作も受け付ける
  const PIC_EDGE = 900; // 並べる画像の長辺。画面の拡大率が 2 倍の時も、細かい字が読める大きさ
  const TEXT = {
    esc: '案を選んで反映するか、［反映しない］を押してください。',
    escAll: '案を選んで進むか、やめる時は［すべて反映しない］を押してください。',
    making: '別の案を作っています。前の案も選べます。',
    failed: '別の案を作れませんでした。前の案から選んでください。',
    hidden: (n) => `範囲の外を変える案 ${n} 件は、表示していません。`,
    noImage: '画像を読み込めませんでした。',
    skipped: 'この場所は［反映しない］を選んでいます。案を選び直すこともできます。',
  };
  const el = (...a) => window.CLMPanelView.el(...a);
  let seq = 0;

  function cellNode(cell, showImage) {
    if (!cell) return el('span', { class: 'cmp-none', text: '今のまま' });
    if (cell.note !== undefined) return el('span', { class: 'cmp-none', text: cell.note });
    if (cell.text !== undefined) return el('div', { class: 'cmp-text', text: cell.text });
    if (cell.images) return el('div', { class: 'cmp-pics' }, ...cell.images.map(showImage));
    const box = el('div', { class: 'cmp-html' });
    box.innerHTML = window.__clmApp.sanitizeBodyHtml(cell.html);
    return box;
  }

  function open({ plans, more = null, signal = null }) {
    if (!document.getElementById('cmp-style')) document.head.append(el('style', { id: 'cmp-style', text: CSS }));
    const id = `cmp${(seq += 1)}`;
    const back = document.activeElement;
    const order = plans.places().map((p) => p.id);
    const choice = {}; // 場所の id → 案の番号 | null。まだ選んでいない場所は、ない
    const marked = {}; // 場所の id → 最後に印を付けていた案の番号。前の場所に戻った時も残す
    let at = 0;
    let ready = 0; // この時刻まで、ボタンを受け付けない
    let making = null; // ［別の案を作る］の送信の AbortController
    let drawn = 0; // 表示し直した回数。前の表示の画像の読み込みを捨てるため

    const lead = el('p', { id: `${id}-lead` });
    const rest = el('p');
    const hidden = el('p', { class: 'cmp-hidden', hidden: true });
    const msg = el('p', { class: 'cmp-msg', role: 'status' });
    const cards = el('fieldset', { class: 'cmp-cards', 'aria-label': '編集案' });
    const scroll = el('div', { class: 'cmp-scroll' }, cards);
    const button = (text, onclick) => el('button', { class: 'btn', type: 'button', text, onclick: () => { if (accepts()) onclick(); } });
    const accepts = () => performance.now() >= ready;
    const prev = button('前の場所に戻る', () => { stopMaking(); mark(); at -= 1; show(); });
    const skip = button('反映しない', () => decide(null));
    // 窓が開いている間は、指示欄の［止める］を押せない。場所が 1 つの時は、［反映しない］が同じ働きをする
    const quit = order.length > 1 ? button('すべて反映しない', () => finish.done({})) : null;
    if (quit) { quit.classList.add('cmp-quit'); quit.title = '窓を閉じます。手順書は変わりません。送った指示は、入力欄に戻ります'; }
    const again = button('別の案を作る', makeMore);
    const go = el('button', { class: 'btn primary', type: 'submit' });
    const title = el('h2', { id: `${id}-title`, tabindex: '-1', text: '編集案を比べる' });
    const form = el('form', { class: 'modal cmp-dialog', 'data-toast-top': '', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-lead` },
      title, lead, rest, hidden, scroll, msg, el('div', { class: 'cmp-acts' }, quit, prev, el('span', { class: 'cmp-space' }), skip, more ? again : null, go));
    const overlay = el('div', { class: 'modal-overlay' }, form);

    const say = (text, isError = false) => { msg.textContent = text; msg.classList.toggle('is-error', isError); };
    const picked = () => { const x = cards.querySelector('input:checked'); return x ? Number(x.value) : null; };
    const mark = () => { marked[order[at]] = picked(); };
    const isLast = () => at === order.length - 1;
    // 最後の場所までは手順書に反映しないため、名前を分ける
    const syncGo = () => {
      const no = picked();
      go.disabled = no === null; // 選ぶまで押せない
      go.textContent = no === null ? `案を選んで${isLast() ? '反映する' : '次へ'}` : `案 ${no} を${isLast() ? '反映する' : '選んで次へ'}`;
    };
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
          if (turn === drawn) node.replaceWith(el('span', { class: 'cmp-none', text: TEXT.noImage }));
        }
      }
    }
    const home = () => cards.querySelector('input:checked') || cards.querySelector('input');
    // 表示した直後の入力先は、見出しにする。続けて押した Enter・Space で、見ていない案を決めないため
    const toTitle = () => title.focus({ preventScroll: true });
    function show() {
      const v = plans.view(order[at]);
      const turn = (drawn += 1);
      const jobs = [];
      const many = order.length > 1;
      lead.textContent = `${v.name}${many ? `（${at + 1} / ${order.length} か所目）` : ''}。${{ range: '囲んだ範囲の周りを拡大しています。', changed: '変えた所の周りを拡大しています。' }[v.zoom] || ''}選んだ案だけを手順書に反映します。`;
      rest.textContent = restText();
      hidden.hidden = !v.hidden;
      hidden.textContent = v.hidden ? TEXT.hidden(v.hidden) : '';
      const image = (alt) => (pic) => { const node = el('img', { alt }); jobs.push({ pic, node }); return node; };
      const cellsOf = (get, name) => v.rows.map((r) => el('div', { class: 'cmp-cell' }, v.rows.length > 1 ? el('span', { class: 'cmp-label', text: r.label }) : null, cellNode(get(r), image(`${name}の画像`))));
      const chosen = v.plans.some((p) => p.no === marked[order[at]]) ? marked[order[at]] : (v.plans.find((p) => !p.warn) || { no: null }).no; // 注意のある案（選んだ文が消える案）は、初めに選ばない
      const planCard = (p) => {
        const radio = el('input', { type: 'radio', name: `${id}-plan`, value: String(p.no), id: `${id}-p${p.no}`, 'aria-describedby': `${id}-c${p.no}`, onchange: () => { mark(); syncGo(); } });
        radio.checked = p.no === chosen;
        const cells = cellsOf((r) => p.cells[r.id], `案 ${p.no}`);
        if (p.warn) cells[cells.length - 1].append(el('p', { class: 'cmp-warn', text: p.warn }));
        if (p.notes.length) cells[cells.length - 1].append(el('div', { class: 'cmp-none' }, 'この案のうち、反映できない変更:', el('ul', { class: 'cmp-notes' }, ...p.notes.map((x) => el('li', { text: window.CLMResultText.rejection(x) })))));
        const card = el('div', { class: 'cmp-card', 'data-no': String(p.no), id: `${id}-c${p.no}` }, el('div', { class: 'cmp-title' }, radio, el('label', { for: radio.id, text: `案 ${p.no}　${p.title}` })), ...cells);
        // 案のどこを押しても選べる。文字を選んでいる間は、選択を変えない
        card.addEventListener('click', (e) => {
          if (e.target.closest('a')) e.preventDefault(); // 案の中のリンクは開かない
          if (e.target.closest('input, label') || !window.getSelection().isCollapsed) return;
          radio.checked = true;
          radio.focus();
          mark();
          syncGo();
        });
        return card;
      };
      const now = el('div', { class: 'cmp-card is-now' }, el('div', { class: 'cmp-title', text: '今の内容' }), ...cellsOf((r) => r.now, '今の内容'));
      cards.style.setProperty('--n', v.plans.length + 1);
      cards.style.setProperty('--rows', v.rows.length + 1);
      cards.replaceChildren(now, ...v.plans.map(planCard));
      scroll.scrollTop = 0;
      prev.hidden = at === 0;
      say(choice[order[at]] === null ? TEXT.skipped : '');
      syncGo();
      ready = performance.now() + LIMITS.hold;
      toTitle();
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
      again.textContent = '作っています…';
      again.disabled = true;
      again.setAttribute('aria-busy', 'true');
      if (!form.contains(document.activeElement) || document.activeElement === again) toTitle();
      say(TEXT.making);
      let r;
      try { r = await more(order[at], ctrl.signal); } catch (e) { r = { ok: false, reason: (e && (e.text || e.message)) || '' }; }
      if (making !== ctrl) return;
      stopMaking();
      if (!r || !r.ok) { say(`${TEXT.failed}${r && r.reason ? `（${window.CLMResultText.rejection(r.reason)}）` : ''}`, true); return; }
      delete choice[order[at]];
      delete marked[order[at]];
      show();
      say(`別の案を ${plans.view(order[at]).plans.length} つ表示しました。`);
    }
    let finish = null;
    function decide(no) {
      stopMaking();
      mark();
      choice[order[at]] = no;
      if (!isLast()) { at += 1; show(); } else finish.done(choice);
    }
    form.addEventListener('submit', (e) => { e.preventDefault(); if (accepts() && picked() !== null) decide(picked()); });
    // 窓の字や余白を押した後も、矢印と Enter で選べるようにする。文字を選んでいる時は、動かさない
    form.addEventListener('click', (e) => { if (!e.target.closest('button, input, label, a') && window.getSelection().isCollapsed) home().focus({ preventScroll: true }); });
    // 押し続けた Enter では、決めない
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); });
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); say(quit ? TEXT.escAll : TEXT.esc); }
      if (![form, title].includes(document.activeElement)) return;
      if (e.key.startsWith('Arrow')) { e.preventDefault(); home().focus(); }
    }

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
      window.CLMPanelView.keepInside(overlay, { home: () => title, onKey });
      show();
    });
  }

  window.CLMCompare = { open, TEXT, LIMITS };
})();
