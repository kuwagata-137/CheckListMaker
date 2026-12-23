// claude-cards.js — 指示欄に表示する、質問・承認・上限・対応できなかった要望のカード（CLMCards）
//
// 仕様: docs/design-ai-editing.md 5 章・14.5・15 章（承認された画面案）。
// カードは、会話の履歴の中に置く。窓（.modal-overlay）を使わないため、待っている間も手順書を編集できる。
// Claude の書いた文は、文字だけで表示する（el の text。リンクや HTML にしない）。
//
// 関数一覧
//   question({ question, options }, done)   質問。done({ kind: 'option', index } か { kind: 'text', text } か { kind: 'auto' })
//   answerText({ answer })                  答えた後に残す文
//   approval({ measure, request, canExclude }, diff, done)   反映の前の確認。done('all'・'withoutDeletion'・'discard')。diff(request, unit) は変更箇所の要素
//   limit({ kind, reason, changed, canContinue }, done)      上限と失敗。done('apply'・'continue'・'discard')
//   cannot(item, { busy, onRequest })       対応できなかった要望 1 件
//   changeText(measure)                     変更の件数の文（「本文を 2 件・注意を 1 件変更します。」）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMCards = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const el = (...a) => window.CLMPanelView.el(...a);
  const button = (text, onclick, attrs) => el('button', Object.assign({ class: 'btn', type: 'button', text, onclick }, attrs));
  let seq = 0;
  // 答えたボタンを続けて押しても、1 回だけ働かせる
  const once = (fn) => { let used = false; return (v) => { if (!used) { used = true; fn(v); } }; };
  function card(cls, title, ...kids) {
    seq += 1;
    const id = `cc-title-${seq}`;
    return el('div', { class: `cc-card ${cls}`, role: 'group', 'aria-labelledby': id, tabindex: '-1' }, el('h3', { id, text: title }), ...kids);
  }

  // ---- 質問（6-4） -------------------------------------------------------------------
  function question(q, onDone) {
    const done = once(onDone);
    const name = `cc-answer-${seq + 1}`;
    const free = el('input', { type: 'text', placeholder: '答えを入力してください', 'aria-label': 'ほかの答え', autocomplete: 'off' });
    const error = el('p', { class: 'cp-errors', role: 'alert', hidden: true });
    const row = (value, label, detail, extra) => el('label', { class: 'cc-option' }, el('input', { type: 'radio', name, value }),
      el('span', null, label, detail ? el('small', { text: detail }) : null, extra || null));
    const rows = q.options.map((o, i) => row(String(i), o.label, o.detail)).concat(row('free', 'ほかの答えを書く', '', free));
    const radio = (v) => box.querySelector(`input[type="radio"][value="${v}"]`);
    free.addEventListener('focus', () => { radio('free').checked = true; });
    function submit() {
      const v = box.querySelector('input[type="radio"]:checked').value;
      if (v !== 'free') return done({ kind: 'option', index: Number(v) });
      const text = free.value.trim();
      if (text) return done({ kind: 'text', text });
      error.textContent = '答えを入力してください。';
      error.hidden = false;
      return free.focus();
    }
    free.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); } });
    const box = card('cc-question', '編集の前に確認したいことがあります', el('p', { class: 'cc-text', text: q.question }), ...rows, error,
      el('div', { class: 'cp-acts' }, button('回答して編集を始める', submit, { class: 'btn primary' }), button('おまかせで編集する', () => done({ kind: 'auto' }))));
    radio('0').checked = true;
    box.addEventListener('change', (e) => { if (e.target.value === 'free') free.focus(); });
    return box;
  }
  const answerText = ({ answer }) => `回答: ${answer == null ? 'おまかせ' : answer}`;

  // ---- 反映の前の確認（6-5） ------------------------------------------------------------
  // 欄の名前（本文・注意など）は「本文を 2 件」、それ以外（手順の追加など）は「手順の追加 1 件」と書く
  const FIELDS = new Set(['手順の内容', '注意', '所要時間', '本文', 'メモ', '画像', '表紙', '分類', '手順書の題', 'フェーズ名']);
  function changeText(measure) {
    if (!measure.changed) return '';
    const edits = measure.fields.filter((f) => FIELDS.has(f.label)).map((f) => `${f.label}を ${f.n} 件`);
    const others = measure.fields.filter((f) => !FIELDS.has(f.label)).map((f) => `${f.label} ${f.n} 件`);
    if (edits.length && !others.length) return `${edits.join('・')}変更します。`;
    if (others.length) return `${measure.changed} 件を変更します（${edits.concat(others).join('・')}）。`;
    return `${measure.changed} 件を変更します。`;
  }
  const stepText = (d) => `手順 ${d.no}　${d.text || '（未入力）'}${d.merged ? (d.into ? `（手順 ${d.into.no} へ統合）` : '（新しい手順へ統合）') : ''}`;
  function approval({ measure, request, canExclude }, diff, onDone) {
    const done = once(onDone);
    const { deletes, deletedLists } = measure;
    const removed = [deletedLists.length ? `手順書を ${deletedLists.length} 冊削除` : '', deletes.length ? `手順を ${deletes.length} 件削除` : ''].filter(Boolean).join('・');
    const text = changeText(measure);
    const many = new Set(deletes.map((d) => d.listTitle)).size > 1; // 2 冊以上から削除する時は、手順書の題も書く
    const deleting = new Set(measure.deletingUnitIds);
    const units = request.units.filter((u) => u.keys.length && (u.stepIds.length || !deleting.has(u.id))); // 削除だけの物は、上の一覧に出している
    // 変更前と変更後を並べて表示する。並べる物がない変更（手順の移動など）は、変更の名前だけを表示する
    const unitNode = (u) => {
      const d = diff(request, u);
      return el('div', { class: 'cc-unit' }, ...(d && d.querySelector('.cp-diff-row') ? [d] : u.labels.map((t) => el('p', { text: t }))));
    };
    const more = el('div', { class: 'cc-more', hidden: true });
    const label = `${measure.changed} 件の変更を表示`;
    const toggle = button(label, () => {
      if (!more.childNodes.length) more.append(...units.map(unitNode));
      more.hidden = !more.hidden;
      toggle.textContent = more.hidden ? label : '変更を閉じる';
      toggle.setAttribute('aria-expanded', String(!more.hidden));
    }, { 'aria-expanded': 'false' });
    const lists = [];
    if (deletedLists.length) lists.push(el('b', { text: '削除する手順書' }), el('ul', { class: 'cc-list' }, ...deletedLists.map((x) => el('li', { text: x.title || '無題' }))));
    if (deletes.length) lists.push(el('b', { text: '削除する手順' }), el('ul', { class: 'cc-list' }, ...deletes.map((d) => el('li', { text: `${stepText(d)}${many ? `（${d.listTitle || '無題'}）` : ''}` }))));
    const acts = [button('すべて反映する', () => done('all'), { class: 'btn primary' })];
    if (removed) acts.push(button('削除以外を反映する', () => done('withoutDeletion'), { disabled: !canExclude }));
    acts.push(button('反映しない', () => done('discard')));
    return card(`cc-approval${removed ? ' is-delete' : ''}`, '手順書へ反映する前に、確認してください',
      el('p', null, removed ? el('span', { class: 'cc-delete', text: removed }) : null, removed ? (text ? `・${text}` : 'します。') : text),
      ...lists, measure.changed && units.length ? el('div', null, toggle) : null, more,
      removed && !canExclude ? el('p', { class: 'cp-note', text: '変更はすべて削除に関わるため、［削除以外を反映する］は使えません。' }) : null,
      el('div', { class: 'cp-acts' }, ...acts));
  }

  // ---- 上限と失敗（6-8） ---------------------------------------------------------------
  function limit({ kind, reason, changed, canContinue }, onDone) {
    const done = once(onDone);
    const acts = [];
    if (changed) acts.push(button('できた所までを反映する', () => done('apply'), { class: 'btn primary' }));
    if (canContinue) acts.push(button('続ける', () => done('continue'), changed ? {} : { class: 'btn primary' }));
    acts.push(button('反映しない', () => done('discard')));
    return card('cc-limit', kind === 'limit' ? '処理の上限に達しました' : '途中で失敗しました', el('p', { class: 'cc-text', text: reason }),
      el('p', { text: changed ? `ここまでに ${changed} 件を編集しました。手順書には、まだ反映していません。` : 'ここまでに編集したものはありません。手順書は変更していません。' }),
      canContinue ? el('p', { class: 'cp-note', text: kind === 'limit' ? '［続ける］を押すと、続きを処理します。' : '［続ける］を押すと、失敗した所からもう一度送ります。' }) : null,
      el('div', { class: 'cp-acts' }, ...acts));
  }

  // ---- 対応できなかった要望（6-7） --------------------------------------------------------
  function cannot(item, { busy, onRequest }) {
    const acts = item.asked ? el('span', { class: 'cp-note', text: '代わりの方法で依頼しました。' })
      : item.alternative ? button('代わりの方法で依頼', onRequest, { 'data-claude-send': true, disabled: busy }) : null;
    return card('cc-cannot', '対応できなかった要望', el('p', { class: 'cc-text', text: item.request }), el('p', { class: 'cp-note', text: `理由: ${item.reason}` }),
      item.alternative ? el('p', { class: 'cp-note', text: `代わりの方法: ${item.alternative}` }) : null, acts ? el('div', { class: 'cp-acts' }, acts) : null);
  }

  return { question, answerText, approval, limit, cannot, changeText };
});
