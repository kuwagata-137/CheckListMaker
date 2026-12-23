// claude-attachments.js — 指示欄の区画「添付資料」（CLMAttachments）
//
// 仕様: docs/spec-claude-edition-mcp.md 5.2。DX-TaskManager の区画「添付資料」と同じ決まり（読み取りは DXTM.attachmentReader）。
//   create({ el, limits, onBusy(読み込み中か) })
//     box        添付資料の一覧の要素。addBtn はファイルを選ぶボタン
//     list()     添付資料の並び。set(list) で入れ替える
//     add(files) ファイルを読み込んで追加する
(function () {
  'use strict';
  const KIND_LABEL = { text: 'テキスト', html: 'html', docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint', pdf: 'PDF', image: '画像' };
  const reader = () => window.DXTM && window.DXTM.attachmentReader;
  function create({ el, limits, onBusy }) {
    let items = [];
    const input = el('input', { type: 'file', multiple: true, hidden: true, accept: (reader() && reader().ACCEPT) || '' });
    const addBtn = el('button', { class: 'btn', type: 'button', text: '添付資料追加', onclick: () => input.click(),
      title: 'Word・Excel・PowerPoint・PDF・html・テキスト・画像を追加できます。指示欄へのドラッグ＆ドロップでも追加できます' });
    const listEl = el('ul', { class: 'cp-att-list' });
    const errors = el('p', { class: 'cp-errors', hidden: true });
    const box = el('div', { class: 'cp-att' }, listEl, errors, input);
    function render() {
      listEl.replaceChildren(...items.map((a, i) => el('li', null,
        el('span', { class: 'cp-tag', text: KIND_LABEL[a.kind] || a.kind }),
        el('span', { class: 'cp-att-name', text: a.name }),
        el('span', { class: 'cp-att-state', text: reader().sizeText(a.size) }),
        el('button', { class: 'cp-x', type: 'button', title: '外す', 'aria-label': `${a.name} を外す`, text: '外す', onclick: () => { items.splice(i, 1); render(); } }))));
    }
    async function add(files) {
      if (!files || !files.length || addBtn.disabled) return;
      addBtn.disabled = true;
      onBusy(true);
      try {
        const r = await reader().addFiles(items, files, { imageLimits: limits });
        items = r.list;
        errors.hidden = !r.errors.length;
        errors.textContent = r.errors.join('\n');
        render();
      } finally {
        addBtn.disabled = false;
        onBusy(false);
      }
    }
    input.addEventListener('change', () => { const f = [...input.files]; input.value = ''; add(f); });
    return { box, addBtn, add, list: () => items.slice(), set: (list) => { items = list.slice(); errors.hidden = true; render(); } };
  }
  window.CLMAttachments = { create };
})();
