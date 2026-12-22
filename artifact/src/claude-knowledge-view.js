// claude-knowledge-view.js — 名寄せ辞書と Claudeメモリの表示（CLMKnowledgeView）
//
// 仕様: docs/spec-ai-knowledge.md 3 章。登録と保存は claude-knowledge.js、管理画面は claude-knowledge-editor.js。
//
// create({ knowledge, openEditor(kind, item), redraw(entry) }) の戻り値
//   bar           ［名寄せ辞書］［Claudeメモリ］のボタンの行
//   syncBar()     ボタンの件数を、登録した件数に合わせる
//   nodes(entry)  会話の履歴の 1 回分に表示する区分（学習した内容・名寄せ結果・適用ルール）
// entry の項目: learned（CLMKnowledge.learn の戻り値）, fixes（アプリが置き換えた語 [{ from, to }]）, rules（送ったルール）, knowledgeNote（適用できなかった時の表示文）
(function () {
  'use strict';
  const LABEL = { names: '名寄せ辞書', memory: 'Claudeメモリ' };
  const FOLD = 3; // 適用ルールがこの件数を超える時は、折りたたむ
  const V = () => window.CLMPanelView;
  const el = (...a) => V().el(...a);
  const textOf = (kind, item) => (kind === 'memory' ? `［${item.scope}］${item.text}` : `${item.wrong} → ${item.right}`);

  function create({ knowledge, openEditor, redraw }) {
    const buttons = {};
    for (const kind of ['names', 'memory']) buttons[kind] = el('button', { class: 'btn', type: 'button', onclick: () => openEditor(kind) });
    buttons.names.title = '誤表記と正しい表記の一覧を表示し、修正します';
    buttons.memory.title = 'Claude に毎回守らせるルールの一覧を表示し、修正します';
    const bar = el('div', { class: 'ck-bar' }, buttons.names, buttons.memory);
    const syncBar = () => { for (const kind of ['names', 'memory']) buttons[kind].textContent = `${LABEL[kind]}（${knowledge.list(kind).length} 件）`; };
    syncBar();

    // ボタンの処理。処理が終わるまで、同じ行のボタンを働かせない（disabled にすると、キーボードのフォーカスが失われる）
    const run = (entry, row, work) => async () => {
      if (row.busy) return;
      row.busy = true;
      redraw(entry);
      await work();
      row.busy = false;
      redraw(entry);
    };
    const button = (text, row, onclick) => el('button', { class: 'btn', type: 'button', text, 'aria-disabled': row.busy ? 'true' : null, onclick: () => { if (!row.busy) onclick(); } });
    // 適用ルールの［無効化］［有効化］
    async function setDisabled(row, rule, disabled) {
      row.error = '';
      try { await knowledge.patch('memory', rule, { disabled }); } catch (e) { row.error = (e && e.text) || '登録内容を保存できませんでした。もう一度押してください。'; }
    }
    const note = (text) => el('span', { class: 'cp-note', text });
    const line = (label, kids, acts, error) => el('li', null, el('p', { class: 'cp-label-line', text: label }), ...kids, el('div', { class: 'cp-acts' }, ...acts), error ? el('p', { class: 'cp-errors', text: error }) : null);

    function conflictNode(entry, row) {
      return line(`新しい内容: ${textOf(row.kind, row.item)}`, [el('p', { text: `登録済みの内容: ${row.current.map((e) => textOf(row.kind, e)).join('、')}` }), el('p', { class: 'cp-note', text: '2 つの内容が矛盾しています。どちらを使うかを選択してください。' })], [
        button('新しい内容を採用', row, run(entry, row, () => knowledge.adopt(row))),
        button('登録済みの内容を維持', row, () => { row.current = []; row.kept = true; redraw(entry); }),
      ], row.error);
    }
    function rowNode(entry, row) {
      if (row.current.length) return conflictNode(entry, row);
      const label = `${row.kind === 'memory' ? 'ルール' : '表記'}: ${textOf(row.kind, row.item)}`;
      if (row.kept) return line(label, [], [note('登録済みの内容を維持しました。')]);
      const on = knowledge.has(row.kind, row.item);
      const state = on ? `${LABEL[row.kind]}に登録済み` : row.by === 'cancel' ? '名寄せ辞書から削除しました。' : '登録していません。';
      const act = on ? button(row.by === 'cancel' ? '削除' : '取消', row, run(entry, row, () => knowledge.cancel(row)))
        : button(row.by === 'fix' ? '辞書登録' : '登録', row, run(entry, row, () => knowledge.register(row)));
      return line(label, on && row.by === 'cancel' ? [note('修正指示で、誤りだと指摘された表記です。')] : [], [note(state), act], row.error);
    }
    function ruleNode(entry, rule, i) {
      const row = entry.ruleRows[i] || (entry.ruleRows[i] = { busy: false, error: '' });
      const now = knowledge.find('memory', rule);
      const acts = now ? [button('修正', row, () => openEditor('memory', now)),
        button(now.disabled ? '有効化' : '無効化', row, run(entry, row, () => setDisabled(row, now, !now.disabled)))] : [note('この後に、修正または削除されています。')];
      return line(textOf('memory', rule), [], now && now.disabled ? [note('無効'), ...acts] : acts, row.error);
    }
    function rulesNode(entry) {
      const title = `適用ルール（${entry.rules.length} 件）`;
      const list = el('ul', { class: 'cp-changes' }, ...entry.rules.map((r, i) => ruleNode(entry, r, i)));
      if (entry.rules.length <= FOLD) return [el('p', { class: 'cp-kind', text: title }), list];
      return [el('details', { class: 'ck-rules', open: !!entry.rulesOpen, ontoggle: (e) => { entry.rulesOpen = e.target.open; } }, el('summary', { class: 'cp-kind', text: title }), list)];
    }
    function nodes(entry) {
      const kids = [];
      const learned = entry.learned.filter((r) => r.by !== 'fix');
      const fixed = entry.learned.filter((r) => r.by === 'fix');
      if (learned.length) kids.push(el('p', { class: 'cp-kind', text: '学習した内容' }), el('ul', { class: 'cp-changes' }, ...learned.map((r) => rowNode(entry, r))));
      if (entry.fixes.length || fixed.length) kids.push(el('p', { class: 'cp-kind', text: '名寄せ結果' }));
      if (entry.fixes.length) kids.push(el('p', { class: 'cp-note', text: `添付資料の誤表記を、正しい表記に置き換えて送りました: ${entry.fixes.map((x) => `${x.from} → ${x.to}`).join('、')}` }));
      if (fixed.length) kids.push(el('p', { class: 'cp-note', text: 'Claude が、次の語を正しい表記に直して扱いました。' }), el('ul', { class: 'cp-changes' }, ...fixed.map((r) => rowNode(entry, r))));
      if (entry.rules.length) kids.push(...rulesNode(entry));
      if (entry.knowledgeNote) kids.push(el('p', { class: 'cp-errors', text: entry.knowledgeNote }));
      return kids;
    }
    return { bar, syncBar, nodes };
  }

  window.CLMKnowledgeView = { create, LABEL };
})();
