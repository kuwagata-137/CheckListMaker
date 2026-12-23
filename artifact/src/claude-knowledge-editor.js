// claude-knowledge-editor.js — 名寄せ辞書と Claudeメモリの管理画面（CLMKnowledgeEditor）
//
// 仕様: docs/spec-ai-knowledge.md 3.1。
// open({ kind, knowledge, item })  一覧を編集する画面を、すぐに表示する。一覧（knowledge.load()）は、開いた画面の中で読み込む。
//                                  item は、最初に見せる行。読み込んだ後に、入力先は移さない（docs/spec-v1.3.0.md の「時間がたってから動く処理」）
(function () {
  'use strict';
  const el = (...a) => window.CLMPanelView.el(...a);
  const UNSAVED = '変更を保存していません。［保存］か［キャンセル］を押してください。';
  const SAVED = '保存しました。';
  const MORE = '保存しました。保存している間に入力した内容は、まだ保存していません。';
  const FAILED = '保存できませんでした。もう一度［保存］を押してください。';
  const LOADING = '一覧を読み込んでいます…';
  const UNREAD = '名寄せ辞書と Claudeメモリを読み込めませんでした。';
  const cell = (...kids) => el('td', null, ...kids);
  const input = (value, label, max) => { const x = el('input', { type: 'text', 'aria-label': label, maxlength: max }); x.value = value; return x; };

  // 保存できない行。list は [{ no（行の番号）, item }]。戻り値は { text（表示文）, no（最初の行の番号） } か null
  const problem = (rows, text) => (rows.length ? { text: `${text}（${rows.map((r) => `${r.no} 行目`).join('、')}）。`, no: rows[0].no } : null);
  const twiceIn = (list, keyOf, filled, text) => problem(list.filter((r) => filled(r) && list.some((o) => o !== r && keyOf(o.item) === keyOf(r.item))), text);

  // 種類ごとの列。row(entry) は { cells, read() → 1 件 }
  const FORM = {
    memory: {
      title: 'Claudeメモリ',
      lead: 'Claude に毎回守らせるルールです。適用範囲が「共通」のルールは、すべての依頼に適用します。',
      heads: ['行', '有効', '適用範囲', 'ルール', '登録方法', ''],
      rules: () => window.CLMMemory,
      blank: () => ({ scope: window.CLMMemory.COMMON, text: '' }),
      row(e) {
        const on = el('input', { type: 'checkbox', 'aria-label': '有効' });
        on.checked = !e.disabled;
        const scope = el('select', { 'aria-label': '適用範囲' }, ...window.CLMMemory.SCOPES.map((s) => el('option', { value: s, text: s })));
        scope.value = e.scope;
        const text = el('textarea', { rows: '2', 'aria-label': 'ルール', maxlength: window.CLMMemory.LIMIT.text });
        text.value = e.text;
        return { cells: [on, scope, text], main: text, read: () => ({ scope: scope.value, text: text.value.trim(), disabled: !on.checked }) };
      },
      check: (list) => twiceIn(list, window.CLMMemory.keyOf, (r) => r.item.text, '同じ適用範囲に、同じルールがあります'),
    },
    names: {
      title: '名寄せ辞書',
      lead: '誤表記と正しい表記の一覧です。添付資料の誤表記は、正しい表記に置き換えてから Claude に送ります。',
      heads: ['行', '誤表記', '正しい表記', '登録方法', ''],
      rules: () => window.CLMDictionary,
      blank: () => ({ wrong: '', right: '' }),
      row(e) {
        const wrong = input(e.wrong, '誤表記', window.CLMDictionary.LIMIT.word);
        const right = input(e.right, '正しい表記', window.CLMDictionary.LIMIT.word);
        return { cells: [wrong, right], main: wrong, read: () => ({ wrong: wrong.value.trim(), right: right.value.trim() }) };
      },
      check: (list) => problem(list.filter(({ item }) => !item.wrong !== !item.right), '誤表記と正しい表記の両方を入力してください')
        || problem(list.filter(({ item }) => item.wrong && item.wrong === item.right), '誤表記と正しい表記が同じです')
        || twiceIn(list, window.CLMDictionary.keyOf, (r) => r.item.wrong, '誤表記が重複しています')
        || problem(list.filter((r) => r.item.wrong && list.some((o) => o.item.right === r.item.wrong)), '誤表記の語が、ほかの行の正しい表記にもあります'),
    },
  };

  function open({ kind, knowledge, item }) {
    const form = FORM[kind];
    const { SOURCE, LIMIT, keyOf } = form.rules();
    let base = [];
    let start = null; // 読み込んだ時の内容。読み込むまでは null
    const back = document.activeElement;
    const rows = [];
    const body = el('tbody');
    const msg = el('p', { class: 'cp-errors', role: 'alert', hidden: true });
    const say = (text) => { msg.className = text === SAVED ? 'cp-note ck-saved' : 'cp-errors'; msg.textContent = text; msg.hidden = !text; };
    const addBtn = el('button', { class: 'btn', type: 'button', text: '行を追加', onclick: () => { addRow(form.blank()).main.focus(); } });
    const saveBtn = el('button', { class: 'btn primary', type: 'button', text: '保存', onclick: save });
    const cancelBtn = el('button', { class: 'btn', type: 'button', text: 'キャンセル', onclick: () => close() });
    const syncRows = () => { rows.forEach((r, i) => { r.noCell.textContent = String(i + 1); }); addBtn.disabled = rows.length >= LIMIT.entries; syncEdited(); };
    let kept = false; // 保存した後も、開いたままにした
    // 保存した内容のままなら［閉じる］、その後に変えたら［キャンセル］
    function syncEdited() {
      const same = kept && snapshot() === start;
      cancelBtn.textContent = same ? '閉じる' : 'キャンセル';
      if (!same && msg.textContent === SAVED) say('');
    }

    function addRow(entry) {
      const r = Object.assign(form.row(entry), { entry });
      const drop = el('button', { class: 'btn', type: 'button', text: '削除', onclick: () => {
        rows.splice(rows.indexOf(r), 1);
        r.node.remove();
        syncRows();
        addBtn.focus();
      } });
      r.noCell = el('td', { class: 'ck-source' });
      r.node = el('tr', null, r.noCell, ...r.cells.map((c) => cell(c)), el('td', { class: 'ck-source', text: entry.source || SOURCE.manual }), cell(drop));
      rows.push(r);
      body.append(r.node);
      syncRows();
      return r;
    }
    const snapshot = () => JSON.stringify(rows.map((r) => r.read()));
    // 内容を修正した行は「手入力」にする。有効と無効の切り替えだけの時は変えない
    function toEntry(r) {
      const v = r.read();
      const old = r.entry;
      const kept = old.source && keyOf(old) === keyOf(v) && (kind === 'memory' || old.right === v.right);
      return Object.assign(v, { source: kept ? old.source : SOURCE.manual, createdAt: old.createdAt || new Date().toISOString() });
    }
    async function save() {
      const bad = form.check(rows.map((r, i) => ({ no: i + 1, item: r.read() })));
      say(bad ? bad.text : '');
      if (bad) { rows[bad.no - 1].main.focus(); return; }
      saveBtn.disabled = true;
      saveBtn.setAttribute('aria-busy', 'true'); // 処理中のボタンは薄くしない（index.html の .btn[aria-busy]）
      try {
        const [sent, entries, saved] = [snapshot(), rows.map(toEntry), rows.slice()];
        await knowledge.saveEdited(kind, base, entries);
        // 保存の間に続けて入力した時と、窓の中の欄に入力先がある時は、閉じない（続けて打った文字が失われるため）
        const using = window.CLMInput.owned() && overlay.contains(document.activeElement);
        if (snapshot() === sent && !using) close(true);
        else {
          saved.forEach((r, i) => { r.entry = entries[i]; });
          base = knowledge.list(kind).slice();
          start = sent;
          kept = true;
          say(snapshot() === sent ? SAVED : MORE);
          syncEdited();
        }
      } catch (e) { say((e && e.text) || FAILED); }
      saveBtn.disabled = false;
      saveBtn.removeAttribute('aria-busy');
    }
    // saved: 保存が終わって、自動で閉じた時。開いたボタンへ戻すと、続けて押した Enter・Space で窓がもう一度開くため、指示欄の見出しへ移す
    function close(saved) {
      overlay.remove();
      const title = saved && document.getElementById('cp-title');
      if (title) { title.tabIndex = -1; title.focus({ preventScroll: true }); return; }
      const to = back && back.isConnected ? back : document.getElementById('cp-instr'); // 結果の描き直しで、元のボタンがなくなることがある
      if (to) to.focus();
    }
    const table = el('table', { class: 'ck-table' }, el('thead', null, el('tr', null, ...form.heads.map((h) => el('th', { scope: 'col', text: h })))), body);
    const overlay = el('div', { class: 'modal-overlay' }, el('div', { class: `modal ck-dialog ck-${kind}`, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ck-title' },
      el('h3', { id: 'ck-title', text: form.title }), el('p', { text: form.lead }), el('div', { class: 'ck-scroll' }, table), msg,
      el('div', { class: 'modal-actions' }, addBtn, el('span', { class: 'ck-space' }), saveBtn, cancelBtn)));
    const state = el('div', { class: 'ck-loading' });
    const [scroll] = overlay.getElementsByClassName('ck-scroll');
    async function load() {
      state.replaceChildren(el('p', { role: 'status', text: LOADING }));
      scroll.replaceChildren(state);
      addBtn.disabled = saveBtn.disabled = true;
      try { await knowledge.load(); } catch (_) {
        state.replaceChildren(el('p', { class: 'cp-errors', role: 'alert', text: UNREAD }), el('button', { class: 'btn', type: 'button', text: 'もう一度読み込む', onclick: load }));
        return;
      }
      if (!overlay.isConnected) return;
      base = knowledge.list(kind).slice();
      base.forEach(addRow);
      if (!rows.length) addRow(form.blank());
      start = snapshot();
      saveBtn.disabled = false;
      scroll.replaceChildren(table);
      const first = item && rows.find((r) => keyOf(r.entry) === keyOf(item));
      if (first && first.node.scrollIntoView) first.node.scrollIntoView({ block: 'center' });
    }
    for (const type of ['input', 'change']) overlay.addEventListener(type, syncEdited);
    document.body.appendChild(overlay);
    window.CLMPanelView.keepInside(overlay, { home: () => cancelBtn, onKey: (e) => { if (e.key === 'Escape') { if (start === null || snapshot() === start) close(); else say(UNSAVED); } } });
    overlay.querySelector('[role="dialog"]').focus();
    load();
  }

  window.CLMKnowledgeEditor = { open };
})();
