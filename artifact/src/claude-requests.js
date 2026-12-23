// claude-requests.js — 対応できなかった要望の記録と、その一覧（CLMRequests）
//
// 仕様: docs/design-ai-editing.md 10 章。1 件は { id, at（日時）, request（要望）, reason（理由）, alternative（代わりの方法。空のこともある）, title（手順書の題） }。
// 手順書の出力・共有リンク・［元に戻す］の対象にしない。
//
// 関数一覧
//   clean(entries)   形の正しい行だけの配列（古い順）
//   trim(entries)    件数（100 件）と大きさ（200,000 バイト）に収まるよう、古い順に除いた配列
//   create({ get(name), save(name, record), now(), timeoutMs }) の戻り値
//     load()・list()        読む・最後に読んだ行（古い順）
//     add(items, title)     記録する
//     remove(id)・clear()   1 件・すべてを消す
//     open()                一覧の窓を、すぐに表示する。記録は、開いた窓の中で読み込む
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-records.js'));
  else root.CLMRequests = factory(root.CLMRecords);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Records) {
  'use strict';
  const RECORD = 'claude_requests';
  const LIMIT = { entries: 100, text: 300, title: 100 };
  const FAILED = '記録を消せませんでした。もう一度押してください。';
  const LOADING = '記録を読み込んでいます…';
  const UNREAD = '対応できなかった要望の記録を読み込めませんでした。';
  const text = (v, max) => (typeof v === 'string' ? v : '').trim().slice(0, max);
  let seq = 0;

  function clean(entries) {
    const seen = new Set();
    const out = [];
    for (const e of Array.isArray(entries) ? entries : []) {
      const request = text(e && e.request, LIMIT.text);
      const id = text(e && e.id, 60);
      if (!request || !id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, at: text(e.at, 40), request, reason: text(e.reason, LIMIT.text), alternative: text(e.alternative, LIMIT.text), title: text(e.title, LIMIT.title) });
    }
    return out;
  }
  function trim(entries) {
    const list = clean(entries).slice(-LIMIT.entries);
    let from = 0;
    while (from < list.length - 1 && Records.bytes(list.slice(from)) > Records.MAX_BYTES) from += 1;
    return list.slice(from);
  }
  // 記録した日時（この画面の時刻）。例: 2026/12/23 9:05
  function dateText(at) {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function create({ get, save, now = () => new Date().toISOString(), timeoutMs }) {
    const table = Records.createTable({ get, save, now, timeoutMs,
      tables: { requests: { record: RECORD, clean, limit: LIMIT.entries, full: `記録できる件数の上限（${LIMIT.entries} 件）に達しています。使わない記録を消してください。`, maxBytes: Records.MAX_BYTES } } });
    const list = () => table.lists.requests;
    const api = {
      load: table.load,
      list,
      add: (items, title) => table.change('requests', (rows) => trim(rows.concat(items.map((x) => {
        seq += 1;
        return Object.assign({}, x, { id: `${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 8)}`, at: now(), title });
      })))),
      remove: (id) => table.change('requests', (rows) => rows.filter((r) => r.id !== id)),
      clear: () => table.change('requests', () => []),
      open: () => openList(api),
    };
    return api;
  }

  // ---- 一覧の窓 ---------------------------------------------------------------------
  function openList(api) {
    const el = (...a) => window.CLMPanelView.el(...a);
    const button = (label, onclick, attrs) => el('button', Object.assign({ class: 'btn', type: 'button', text: label, onclick }, attrs));
    const back = document.activeElement;
    let asking = false; // ［すべて消す］を押し、確認している
    let busy = false;
    let state = 'loading'; // loading・ready・failed
    const box = el('div', { class: 'cr-scroll', tabindex: '0', role: 'group', 'aria-label': '記録の一覧' });
    const msg = el('p', { class: 'cp-errors', role: 'alert', hidden: true });
    const acts = el('div', { class: 'modal-actions' });
    const say = (t) => { msg.textContent = t; msg.hidden = !t; };
    const change = (work, at = -1) => async () => {
      if (busy) return;
      busy = true;
      say('');
      try { await work(); } catch (e) { say((e && e.text) || FAILED); }
      busy = false;
      asking = false;
      draw();
      toRow(at);
    };
    // 描き直しで入力先がなくなった時は、消した所の次の記録か、窓の見出しへ移す。ボタンへ移すと、続けて押した Enter で、窓が閉じるか、次の記録も消える
    function toRow(at) {
      if (overlay.contains(document.activeElement)) return;
      const rows = box.querySelectorAll('li');
      (rows[Math.min(at, rows.length - 1)] || title).focus();
    }
    const closeBtn = button('閉じる', close, { class: 'btn primary' });
    function rowNode(r, i) {
      return el('li', { tabindex: '-1' }, el('b', { text: r.request }), el('p', { class: 'cp-note', text: [r.title, dateText(r.at)].filter(Boolean).join('　') }),
        el('p', { text: `理由: ${r.reason || '（記載なし）'}` }), r.alternative ? el('p', { text: `代わりの方法: ${r.alternative}` }) : null,
        el('div', { class: 'cp-acts' }, button('この記録を消す', change(() => api.remove(r.id), i))));
    }
    function draw() {
      const rows = state === 'ready' ? api.list().slice().reverse() : []; // 新しい順
      if (state !== 'ready') {
        box.replaceChildren(state === 'loading' ? el('p', { class: 'cp-note', role: 'status', text: LOADING })
          : el('div', { class: 'ck-loading' }, el('p', { class: 'cp-errors', role: 'alert', text: UNREAD }), button('もう一度読み込む', load)));
        acts.replaceChildren(closeBtn);
        return;
      }
      box.replaceChildren(rows.length ? el('ul', { class: 'cp-changes' }, ...rows.map(rowNode)) : el('p', { class: 'cp-note', text: '記録はありません。' }));
      if (asking) {
        acts.replaceChildren(el('p', { class: 'cr-confirm', text: `記録 ${rows.length} 件をすべて消します。元に戻せません。` }),
          button('消さない', () => { asking = false; draw(); title.focus(); }), button('すべての記録を消す', change(() => api.clear()), { class: 'btn danger' }));
        return;
      }
      acts.replaceChildren(button('すべて消す', () => { asking = true; draw(); acts.querySelector('button').focus(); }, { disabled: !rows.length }), closeBtn);
    }
    function close() {
      overlay.remove();
      if (back && back.isConnected) back.focus();
    }
    const title = el('h3', { id: 'cr-title', tabindex: '-1', text: '対応できなかった要望' });
    const overlay = el('div', { class: 'modal-overlay' }, el('div', { class: 'modal ck-dialog cr-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cr-title' },
      title, el('p', { text: `Claude が対応できなかった要望の記録です。新しい順に ${LIMIT.entries} 件まで残します。` }), box, msg, acts));
    // 入力先は、押した時に窓の見出しへ移すだけにし、読み込んだ後には移さない
    async function load() {
      state = 'loading';
      draw();
      try { await api.load(); state = 'ready'; } catch (_) { state = 'failed'; }
      if (!overlay.isConnected) return;
      const mine = overlay.contains(document.activeElement);
      draw();
      if (mine && !overlay.contains(document.activeElement)) title.focus(); // 描き直しで、窓の中の入力先を失わないように
    }
    document.body.appendChild(overlay);
    window.CLMPanelView.keepInside(overlay, { home: () => title, onKey: (e) => { if (e.key === 'Escape') close(); } });
    load();
    title.focus();
  }

  return { create, clean, trim, dateText, RECORD, LIMIT };
});
