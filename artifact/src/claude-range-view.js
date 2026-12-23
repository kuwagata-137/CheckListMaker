// claude-range-view.js — 指示の対象に加えた範囲の画面（CLMRangeView。Claude 版だけ）
//
// 仕様: docs/design-ai-editing.md 6 章・15 章の場面 4。範囲の記録と判定は claude-range.js、文字の位置と画像の読み取りは index.html（readSelection など）。
//   create({ onAdd, onChange, onEmpty, narrow })   画面の部品を作り、手順詳細に［指示の対象に加える］［範囲を指示に加える］を出す。呼ぶまでは、何も表示しない
//     onAdd(range, { type })      範囲を加えた後（指示欄を開くため）。type: 続けて指示を打てるよう、「指示内容」へフォーカスを移す時は true（ボタンで加えた時）
//     onEmpty()                   一覧のボタンで、範囲をすべて外した後（フォーカスを移すため）
//     onChange()                  範囲の数か、有効・無効か、表示名が変わった後
//     narrow()                    指示欄が手順に重なる、幅の狭い画面か。true の時は onAdd を呼ばず、加えた件数を知らせる（続けて選べるようにするため）
//   戻り値:
//     box                         「対象」の下に置く、加えた範囲の一覧の要素。範囲がない時は隠れる
//     list()・add(range)・remove(id)・clear()
//     refresh()                   元の内容が変わったかを調べ直して表示する。戻り値は、無効な範囲の数
//     reveal(id)                  一覧の中で、その範囲の行を見せる
//     syncTarget(select)          「対象」の選択欄に「選んだ範囲」を加えるか外す。範囲を加えた時に選び、なくなった時は先頭の対象に戻す。
//                                 1 回呼ぶと、その後は、指示欄が選択肢を作り直した時に自分で合わせ直す
//     setEnabled(on)              ボタンの表示と非表示（処理中は隠す）
(function () {
  'use strict';
  const TEXT = {
    addText: '指示の対象に加える',
    addTip: '選んだ文字を、Claude への指示の対象に加えます（Ctrl+Shift+Enter）',
    added: (n) => `指示の対象に加えました（${n} か所）。続けて選べます。指示は、［Claudeに指示する］を押して書きます。`,
    addImage: '範囲を指示に加える',
    target: '選んだ範囲',
    remove: '✕ 外す',
    head: (n) => `選んだ範囲 ${n} か所`,
    clear: 'すべて外す',
    unread: '選んだ文字の位置を確かめられませんでした。もう一度選んでください。',
    loading: '画像を読み込んでいます…',
    noImage: '画像を読み込めませんでした。［キャンセル］を押して、もう一度お試しください。',
    dialog: '範囲を囲む',
    help: '画像の上をドラッグして、Claude に直してほしい範囲を囲んでください。',
    keys: 'キーボードでは、矢印キーで動かす、Shift+矢印キーで大きさを変える、Enter キーで加えます。',
    stage: '範囲を囲む画像。矢印キーで範囲を動かし、Shift+矢印キーで大きさを変えます',
    ok: 'この範囲を加える',
    cancel: 'キャンセル',
  };
  const START = { x: 30, y: 30, w: 40, h: 40 }; // キーボードで囲む時の、初めの範囲
  const MIN = 1; // 囲む範囲の最小（画像の幅・高さの %）
  const STYLE = `
  .crv-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; max-height: max(96px, calc(100vh - 860px)); overflow-y: auto; } /* 「手本」と「登録した指示」の行があるため、2 件分の高さにし、多い時は、一覧の中で送る。縦に長い画面では、もっと見せる */
  .crv-list[hidden] { display: none; }
  .crv-box { grid-column: 1 / -1; display: grid; gap: 5px; min-width: 0; }
  .crv-box[hidden], .crv-head[hidden] { display: none; }
  .crv-box ~ .crv-away { grid-column: 1 / -1; }
  .crv-box:has(~ .crv-away:not([hidden])) .crv-list.crv-list { max-height: max(96px, calc(100vh - 890px)); } /* 知らせの 1 行分、一覧を低くする */
  .crv-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 0.84rem; font-weight: 700; }
  .crv-list > li { display: flex; align-items: center; gap: 8px; border: 1px solid var(--border-strong); border-radius: 8px; padding: 4px 7px; font-size: 0.84rem; background: var(--surface); }
  .crv-list > li.is-bad { border-color: var(--danger); }
  .crv-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .crv-bad { display: block; color: var(--danger); }
  .crv-list canvas { flex: none; width: 54px; height: 34px; border: 1px solid var(--border); border-radius: 4px; }
  .btn[data-range-image][hidden] { display: none; }
  .btn.crv-add { position: fixed; z-index: 40; box-shadow: var(--shadow-hover); }
  .modal.crv-dialog { max-width: 1080px; width: min(1080px, calc(100vw - 48px)); }
  .crv-dialog h2 { margin: 0 0 4px; font-size: 1.3rem; }
  .crv-dialog p { margin: 0; font-size: 0.9rem; }
  .crv-stage { margin: 12px 0; outline-offset: 2px; padding: 0; border: 1px solid var(--border); text-align: center; line-height: 0; user-select: none; cursor: crosshair; touch-action: none; }
  .crv-stage > p { padding: 60px 16px; font-size: 0.95rem; line-height: 1.6; }
  .crv-stage > p.is-error { color: var(--danger); }
  .crv-stage > span[hidden], .crv-stage > p[hidden] { display: none; }
  .crv-stage > span { position: relative; display: inline-block; max-width: 100%; }
  .crv-stage img { display: block; max-width: 100%; max-height: calc(100vh - 290px); -webkit-user-drag: none; }
  .crv-stage i { position: absolute; border: 2px dashed #2563eb; background: rgba(37, 99, 235, .12); pointer-events: none; }
  @media print { .crv-add { display: none !important; } }
  `;
  const el = (...a) => window.CLMPanelView.el(...a);
  const app = () => window.__clmApp;
  const R = () => window.CLMRange;
  const lists = () => app().store.state.checklists;
  let seq = 0;

  function create({ onAdd = () => {}, onChange = () => {}, onEmpty = () => {}, narrow = () => false } = {}) {
    if (!document.getElementById('crv-style')) document.head.append(el('style', { id: 'crv-style', text: STYLE }));
    let ranges = [];
    let shown = ''; // 表示中の一覧の控え（変わっていない時は作り直さない）
    let enabled = true;
    const pics = new Map(); // 画像の範囲の ID → 一覧に出す小さい画像
    const list = el('ul', { class: 'crv-list', 'aria-label': '指示の対象に加えた範囲' });
    const headText = el('span');
    const head = el('div', { class: 'crv-head', id: 'crv-head', hidden: true }, headText, el('button', { class: 'cp-x', type: 'button', text: TEXT.clear, onclick: () => clear() }));
    const box = el('div', { class: 'crv-box', hidden: true }, head, list);
    // 一覧の中で、範囲 id の行を見せる。一覧の高さが変わった時（書式のボタンが閉じて、一番上の案内が見えた時など）も、利用者が一覧を送るまでは、見せ続ける
    let kept = null;
    for (const type of ['wheel', 'pointerdown', 'keydown']) list.addEventListener(type, () => { kept = null; }, { passive: true });
    if (window.ResizeObserver) new ResizeObserver(() => { if (kept) reveal(kept); }).observe(list);
    function reveal(id) {
      kept = id;
      const row = [...list.children][ranges.findIndex((x) => x.id === id)];
      if (row && row.getBoundingClientRect) { const [a, b] = [row.getBoundingClientRect(), list.getBoundingClientRect()]; list.scrollTop += Math.min(a.bottom - b.bottom, a.top - b.top); } // 一覧より高い行は、先頭を見せる
    }

    // ---- 加えた範囲の一覧 -------------------------------------------------------------
    function refresh() {
      const c = app().currentChecklist();
      const rows = R().check(ranges, lists(), c ? c.id : '');
      const key = JSON.stringify(rows.map((x) => [x.range.id, x.label, x.ok]));
      if (key !== shown) {
        shown = key;
        const at = [...list.querySelectorAll('button')].indexOf(document.activeElement);
        const inHead = head.contains(document.activeElement);
        list.replaceChildren(...rows.map((x) => el('li', { class: x.ok ? null : 'is-bad' }, pics.get(x.range.id) || null,
          el('span', { class: 'crv-text' }, x.label, x.ok ? null : el('span', { class: 'crv-bad', text: x.reason })),
          el('button', { class: 'cp-x', type: 'button', text: TEXT.remove, 'aria-label': `${x.label}を外す`, onclick: () => remove(x.range.id) }))));
        box.hidden = !rows.length;
        head.hidden = rows.length < 2;
        headText.textContent = TEXT.head(rows.length);
        const left = list.querySelectorAll('button');
        if ((at >= 0 || (inHead && head.hidden)) && left.length) left[Math.max(0, Math.min(at, left.length - 1))].focus({ preventScroll: true });
        else if ((at >= 0 || inHead) && !left.length) onEmpty();
        onChange();
      }
      return rows.filter((x) => !x.ok).length;
    }
    let told = null; // 範囲を加えた時の知らせ。前の物と置き換えて、1 つだけ表示する
    const tell = (text) => { if (told) told.remove(); told = text ? app().showToast(text) : null; };
    function add(range, pic = null, { type = false } = {}) {
      const r = Object.assign({ id: `r${++seq}` }, range);
      ranges = R().addTo(ranges, r, lists());
      if (pic) pics.set(r.id, pic);
      refresh();
      reveal(r.id);
      if (narrow()) tell(TEXT.added(ranges.length)); else onAdd(r, { type });
    }
    function remove(id) { ranges = ranges.filter((x) => x.id !== id); pics.delete(id); refresh(); }
    function clear() { ranges = []; pics.clear(); refresh(); }
    let had = 0; // 前に合わせた時の範囲の数
    let chosen = false; // 「選んだ範囲」を選んでいるか。指示欄が選択肢を作り直した後に、選び直すため
    let bound = null; // 合わせ直す選択欄
    const redo = window.MutationObserver ? new MutationObserver(() => {
      const now = bound.value;
      syncTarget(bound);
      if (bound.value !== now) onChange();
    }) : null;
    function syncTarget(select) {
      if (bound !== select) {
        bound = select;
        select.addEventListener('change', () => { chosen = select.value === 'range'; }); // 利用者が選んだ対象を、作り直した後も保つ
        if (redo) { redo.disconnect(); redo.observe(select, { childList: true }); }
      }
      match(select);
      if (redo) redo.takeRecords(); // 自分の変更は数えない
    }
    function match(select) {
      let o = select.querySelector('option[value="range"]');
      if (o) chosen = o.selected;
      if (ranges.length > had) chosen = true;
      had = ranges.length;
      if (!ranges.length) {
        if (o) o.remove();
        if (chosen) select.selectedIndex = 0;
        chosen = false;
        return;
      }
      if (!o) { const now = select.value; o = el('option', { value: 'range', text: TEXT.target }); select.append(o); select.value = now; } // 末尾に加える（指示欄は、先頭の選択肢で今の手順書を見分ける）
      if (chosen) select.value = 'range';
    }

    // ---- 文字列を選ぶ -------------------------------------------------------------------
    const addBtn = el('button', { class: 'btn primary crv-add', type: 'button', text: TEXT.addText, 'data-tip': TEXT.addTip, 'aria-keyshortcuts': 'Control+Shift+Enter', hidden: true });
    let picked = null;
    let held = false; // マウスを押している間は出さない
    let timer = 0;
    addBtn.addEventListener('mousedown', (e) => e.preventDefault()); // 選択とフォーカスを、欄に残す
    let composing = false; // 日本語の変換中は出さない（変換中の文字は、選択と同じ扱いになるため）
    function take(stay) {
      const range = picked && app().takeSelection(picked, { stay });
      hide();
      if (range) add(range, null, { type: !stay }); else tell(TEXT.unread);
    }
    // ボタンで加えた後は、続けて指示を打てるよう「指示内容」へ移る。指示欄が重なる狭い画面では開かないため、選んでいた欄に残す
    addBtn.addEventListener('click', () => take(narrow()));
    // キーボードだけで加える。文字を選んでボタンが出ている時だけ使う
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || e.isComposing || composing) return;
      update();
      if (!picked) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) take(true);
    }, true);
    document.addEventListener('compositionstart', () => { composing = true; if (picked) hide(); }, true);
    document.addEventListener('compositionend', () => { composing = false; soon(); }, true);
    for (const type of ['focusin', 'focusout']) document.addEventListener(type, () => { composing = false; }, true); // 変換の途中で欄が作り直された時は、終わりの知らせが来ない
    function hide() { picked = null; addBtn.hidden = true; addBtn.remove(); if (watch) watch.disconnect(); }
    // 選んだ文字のすぐ下に置く。下に場所がない時は上、文字が画面の外にある時は隠す
    function place() {
      if (!picked) return;
      if (!picked.el.isConnected) { hide(); return; }
      const r = picked.rect();
      const top = document.getElementById('topbar') ? document.getElementById('topbar').getBoundingClientRect().bottom : 0;
      const [w, h] = [addBtn.offsetWidth, addBtn.offsetHeight];
      const under = r.bottom + 6 + h <= window.innerHeight;
      addBtn.style.visibility = r.bottom < top || r.top > window.innerHeight ? 'hidden' : '';
      addBtn.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
      addBtn.style.top = `${under ? r.bottom + 6 : r.top - h - 6 > top ? r.top - h - 6 : window.innerHeight - h - 8}px`;
    }
    const watch = window.ResizeObserver ? new ResizeObserver(place) : null; // 書式のボタンの開閉で、文字の位置が動くため
    function update() {
      if (held || composing) return;
      const sel = enabled && !app().overlayOpen() ? app().readSelection() : null;
      if (!sel) { if (picked) hide(); return; }
      picked = sel;
      addBtn.hidden = false;
      if (!addBtn.isConnected) document.body.append(addBtn);
      if (watch) { watch.disconnect(); watch.observe(sel.el.closest('.item')); }
      place();
    }
    const soon = () => { clearTimeout(timer); timer = setTimeout(update, 0); };
    document.addEventListener('pointerdown', (e) => { if (!addBtn.contains(e.target)) { held = true; if (picked) hide(); } }, true);
    for (const type of ['pointerup', 'pointercancel', 'dragend']) document.addEventListener(type, () => { held = false; soon(); }, true);
    document.addEventListener('pointermove', (e) => { if (held && !e.buttons) { held = false; soon(); } }, true); // 画面の外で離した時
    for (const type of ['selectionchange', 'select', 'keyup', 'focusin', 'focusout']) document.addEventListener(type, soon, true);
    document.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);

    // ---- 画像の範囲を囲む ------------------------------------------------------------------
    const imageTools = (item, index) => `<button type="button" class="btn"${enabled ? '' : ' hidden'} data-range-image="${app().escapeHtml(item.id)}" data-index="${index}" title="画像の一部を囲んで、Claude への指示の対象に加えます">${TEXT.addImage}</button>`;
    app().setImageTools(imageTools);
    document.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('[data-range-image]');
      if (b) openImage(b.dataset.rangeImage, Number(b.dataset.index));
    });
    // 窓は、押した時に開く。画像の読み込みを待ってから開くと、その間に打っている字を奪うため
    function openImage(stepId, index) {
      const c = app().currentChecklist();
      if (!c || app().overlayOpen()) return;
      app().settleFocus(); // 入力中の欄を先に保存する
      tell('');
      let range = null;
      const image = Promise.resolve(app().takeImage(c.id, stepId, index)).then((got) => { range = got && got.range; return got && got.url; });
      const back = () => { const b = document.querySelector(`[data-range-image="${CSS.escape(stepId)}"][data-index="${index}"]`); window.CLMInput.backTo(b); };
      dialog({ image, index }, (rect, pic) => {
        add(Object.assign(range, { rect }), pic, { type: true });
        if (narrow()) back();
      }, back);
    }
    function dialog({ image, index }, done, back) {
      let rect = null;
      let from = null;
      let ready = false; // 画像を表示しているか
      const img = el('img', { alt: `画像 ${index + 1}`, draggable: 'false' });
      const mark = el('i', { hidden: true });
      const wait = el('p', { role: 'status', text: TEXT.loading });
      const sheet = el('span', { hidden: true }, img, mark);
      const stage = el('div', { class: 'crv-stage', tabindex: '0', role: 'group', 'aria-label': TEXT.stage }, wait, sheet);
      const failed = () => { ready = false; sheet.hidden = true; wait.hidden = false; wait.textContent = TEXT.noImage; wait.classList.add('is-error'); };
      img.addEventListener('load', () => { ready = true; wait.hidden = true; sheet.hidden = false; });
      img.addEventListener('error', failed);
      image.then((url) => { if (url) img.src = url; else failed(); }, failed);
      const ok = el('button', { class: 'btn primary', type: 'button', text: TEXT.ok, disabled: true });
      const shut = () => { document.removeEventListener('keydown', keys, true); overlay.remove(); };
      const close = () => { shut(); back(); };
      // フォーカスが窓の外にあっても、Esc で閉じ、Tab は窓の中だけを移る
      function keys(e) {
        if (!overlay.isConnected) { shut(); return; }
        if (e.isComposing) return;
        if (!modal.contains(document.activeElement) && !['Escape', 'Tab'].includes(e.key)) modal.focus({ preventScroll: true }); // 中の部品がなくなった時など
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
        const button = document.activeElement && document.activeElement.closest('button');
        if (/^Arrow(Left|Right|Up|Down)$/.test(e.key) || (e.key === 'Enter' && !(button && modal.contains(button)))) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key !== 'Enter') nudge(e); else if (!e.repeat && !ok.disabled) decide();
          return;
        }
        if (e.key !== 'Tab') return;
        e.preventDefault();
        e.stopPropagation();
        const list = [stage, ...modal.querySelectorAll('button:not(:disabled)')];
        const at = list.indexOf(document.activeElement);
        list[at < 0 ? (e.shiftKey ? list.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + list.length) % list.length].focus();
      }
      const modal = el('div', { class: 'modal crv-dialog', 'data-toast-top': '', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'crv-title', tabindex: '-1' }, el('h2', { id: 'crv-title', text: TEXT.dialog }), el('p', { text: TEXT.help }), el('p', { class: 'cp-note', text: TEXT.keys }), stage,
        el('div', { class: 'modal-actions' }, el('button', { class: 'btn', type: 'button', text: TEXT.cancel, onclick: close }), ok));
      const overlay = el('div', { class: 'modal-overlay' }, modal);
      // 画像の幅・高さを 100 とした位置（画像の外は、端に寄せる）
      const at = (e) => {
        const b = img.getBoundingClientRect();
        const pct = (v, lo, size) => Math.round(Math.max(0, Math.min(100, (v - lo) / size * 100)) * 10) / 10;
        return { x: pct(e.clientX, b.left, b.width), y: pct(e.clientY, b.top, b.height) };
      };
      const r1 = (v) => Math.round(v * 10) / 10;
      function draw() {
        for (const [k, v] of [['left', rect.x], ['top', rect.y], ['width', rect.w], ['height', rect.h]]) mark.style[k] = `${v}%`;
        mark.hidden = false;
      }
      // 矢印キー: 1% ずつ動かす。Shift を押している時は、右下の角を動かして大きさを変える。初めの 1 回は、中央に範囲を出す
      function nudge(e) {
        if (!ready || from) return;
        const [dx, dy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        const clamp = (v, lo, hi) => r1(Math.max(lo, Math.min(hi, v)));
        if (!rect) rect = Object.assign({}, START);
        else if (e.shiftKey) rect = Object.assign({}, rect, { w: clamp(rect.w + dx, MIN, 100 - rect.x), h: clamp(rect.h + dy, MIN, 100 - rect.y) });
        else rect = Object.assign({}, rect, { x: clamp(rect.x + dx, 0, 100 - rect.w), y: clamp(rect.y + dy, 0, 100 - rect.h) });
        draw();
        ok.disabled = false;
      }
      stage.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !ready) return;
        e.preventDefault();
        stage.focus({ preventScroll: true });
        from = at(e);
        rect = null;
        mark.hidden = ok.disabled = true;
        if (stage.setPointerCapture) stage.setPointerCapture(e.pointerId);
      });
      stage.addEventListener('pointermove', (e) => {
        if (!from) return;
        const to = at(e);
        rect = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w: r1(Math.abs(to.x - from.x)), h: r1(Math.abs(to.y - from.y)) };
        draw();
      });
      for (const type of ['pointerup', 'pointercancel']) {
        stage.addEventListener(type, () => {
          if (!from) return;
          from = null;
          ok.disabled = !(rect && rect.w >= MIN && rect.h >= MIN);
          if (ok.disabled) { rect = null; mark.hidden = true; }
        });
      }
      const decide = () => { const r = rect; shut(); done(r, thumb(img, r)); };
      ok.addEventListener('click', decide);
      document.addEventListener('keydown', keys, true);
      document.body.append(overlay);
      stage.focus({ preventScroll: true });
    }
    // 一覧に出す小さい画像。囲んだ範囲を点線で示す
    function thumb(img, r) {
      const cv = el('canvas', { width: 108, height: 68, 'aria-hidden': 'true' });
      const g = cv.getContext && cv.getContext('2d');
      if (!g) return null;
      const k = Math.min(108 / img.naturalWidth, 68 / img.naturalHeight);
      const [w, h] = [img.naturalWidth * k, img.naturalHeight * k];
      const [x, y] = [(108 - w) / 2, (68 - h) / 2];
      g.drawImage(img, x, y, w, h);
      Object.assign(g, { strokeStyle: '#2563eb', lineWidth: 3 });
      g.setLineDash([6, 3]);
      g.strokeRect(x + r.x / 100 * w, y + r.y / 100 * h, r.w / 100 * w, r.h / 100 * h);
      return cv;
    }

    // 描き直さずに切り替える（入力中の欄を作り直さないため）
    function setEnabled(on) {
      if (enabled === !!on) return;
      enabled = !!on;
      document.querySelectorAll('[data-range-image]').forEach((b) => { b.hidden = !enabled; });
      update();
    }
    app().store.subscribe(() => { if (ranges.length) refresh(); });
    document.addEventListener('clm:view', () => { if (ranges.length) refresh(); }); // 別の手順書を開くと、表示名に手順書の題が付くか外れる
    return { box, reveal, list: () => ranges.slice(), add, remove, clear, refresh, syncTarget, setEnabled };
  }

  window.CLMRangeView = { create, TEXT };
})();
