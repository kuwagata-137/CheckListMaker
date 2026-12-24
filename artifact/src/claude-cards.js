// claude-cards.js — 指示欄に表示する、質問・承認・上限・対応できなかった要望のカード（CLMCards）
//
// 仕様: docs/design-ai-editing.md 5 章・14.5・15 章（承認された画面案）。
// カードは、会話の履歴の中に置く。窓（.modal-overlay）を使わないため、待っている間も手順書を編集できる。
// Claude の書いた文は、文字だけで表示する（el の text。リンクや HTML にしない）。
//
// 関数一覧
//   question({ question, options }, done)   質問。done({ kind: 'option', index } か { kind: 'text', text } か { kind: 'auto' })
//   answerText({ answer })                  答えた後に残す文
//   approval({ measure, request, canExclude, where, live, now, toTop }, diff, done)   反映の前の確認。done('all'・'withoutDeletion'・'discard')。diff(request, unit, gone) は変更箇所の要素（gone は、一覧に出した削除する手順）。
//                                           where(手順書の ID, 題) は、どの手順書の手順かを書く要素（題は切らない）。live(要素, 文を作る処理) は、待つ間に書き直す要素。now(手順の ID) は、今の番号と名前 { no, text }（ない時は null）。
//                                           loss は、選んだ文が消えるだけの時の { items: [{ quote, now }], kind（'outside' は、範囲の外の変更がある時。ほかは 'loss'）, missed（反映しない変更と理由の文を作る処理。ない時は空を返す）, cannots（対応できなかった事と理由の文。ない時は空）, wider・stop（対象を変えて依頼するボタンの名前と、送れない理由を作る処理。kind が 'loss' の時は使わない） }。この時は、done('wider') がある
//                                           戻り値の renew() は、変更の見出しを書き直す。toTop(要素) は、その先頭が見える位置へ送る
//   limit({ kind, reason, changed, places, canContinue }, done)   上限と失敗。places は、選ばせる編集案がある場所の数。done('apply'・'continue'・'discard')
//   offer({ title, text, label }, done)     窓を開くボタンのカード
//   cannot(item, { busy, onRequest, wider, stop })   対応できなかった要望 1 件。stop は、手順書がなくて送れない時の文
//   changeText(measure)                     変更の件数の文（「本文を 2 件変更・手順を 1 件追加します。」）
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
    // Tab で通っただけでは、選んだ答えを変えない。入力欄を押した時と、文字を入力した時だけ、「ほかの答えを書く」にする
    for (const type of ['pointerdown', 'input']) free.addEventListener(type, () => { radio('free').checked = true; });
    function submit() {
      const v = box.querySelector('input[type="radio"]:checked').value;
      if (v !== 'free') return done({ kind: 'option', index: Number(v) });
      const text = free.value.trim();
      if (text) return done({ kind: 'text', text });
      error.textContent = '答えを入力してください。';
      error.hidden = false;
      return free.focus();
    }
    free.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (!e.repeat) submit(); } });
    const box = card('cc-question', '編集の前に確認したいことがあります', el('p', { class: 'cc-text', text: q.question }), ...rows,
      el('div', { class: 'cp-acts' }, error, button('回答して編集を始める', submit, { class: 'btn primary' }), button('おまかせで編集する', () => done({ kind: 'auto' }))));
    radio('0').checked = true;
    box.addEventListener('change', (e) => { if (e.target.value === 'free') free.focus(); });
    return box;
  }
  const answerText = ({ answer }) => `回答: ${answer == null ? 'おまかせ' : answer}`;

  // ---- 反映の前の確認（6-5） ------------------------------------------------------------
  // 内訳の文。欄は「本文を 2 件変更」、「手順の追加」などは「手順を 1 件追加」と書く。1 件の手順が 2 つの欄に入ることがある
  function changeText(measure, fields = measure.fields) {
    const parts = fields.map(({ label, n, empty }) => { // empty: 手順と一緒に消えるフェーズも別に書く時。同じ文が 2 回並ばないようにする
      const m = /^(.+)の(追加|移動|統合|削除|作成)$/.exec(label);
      return m ? `${empty ? '空の' : ''}${m[1]}を ${n} ${m[1] === '手順書' ? '冊' : '件'}${m[2]}` : `${label}を ${n} 件変更`;
    });
    return parts.length ? `${parts.join('・')}します。` : '';
  }
  // 消える中身。統合の時は、統合先へ移らない物を書く
  const lostText = (d) => (d.merged ? (d.lost.texts.length ? `。${d.lost.texts.join('・')}は残りません` : '')
    : [d.lost.images ? `画像 ${d.lost.images} 枚` : '', d.lost.texts.length ? `${d.lost.texts.join('・')}あり` : ''].filter(Boolean).join('・'));
  // now は、手順の今の番号と名前を返す（待つ間に削除された手順は null）
  function stepText(d, now) {
    const x = now(d.stepId);
    const name = `${x ? `手順 ${x.no}` : '削除された手順'}　${(x && x.text) || d.text || '（未入力）'}`;
    if (d.emptied) {
      const gone = [d.text.trim() || d.lost.texts.length ? '文字' : '', d.lost.images ? '画像' : ''].filter(Boolean).join('と');
      return `${name}（${[lostText(d), `${gone}がすべて消え、空の手順が残ります`, d.lost.moved ? '画像はほかの手順に残ります' : ''].filter(Boolean).join('。')}）`;
    }
    const to = d.into && now(d.into.id);
    const into = to || d.into; // 待つ間に別の手順書へ移した手順は、今の手順書の題で書く
    const note = `${d.merged ? (d.into ? `${into.listId === (x || d).listId ? '' : `「${into.listTitle || '無題'}」の`}${to ? `手順 ${to.no} ` : '削除された手順'}へ統合` : '新しい手順へ統合') + (d.carried ? `。${d.carried}を移動` : '') : ''}${lostText(d)}`;
    return `${name}${note ? `（${note}）` : ''}`;
  }
  const listText = (x) => `${x.title || '無題'}（手順 ${x.steps} 件${x.images ? `・画像 ${x.images} 枚` : ''}）`;
  // 削除の一覧。長い時は、続きの件数をボタンに書く
  const LIST_MAX = 6;
  const LONG = 50; // 件数がこれを超える変更は、見えている所だけを配置する（claude-panel-view.js の CSS の is-long）
  function longList(texts) {
    const list = el('ul', { class: 'cc-list' }, ...texts.map((t) => el('li', null, ...[].concat(t))));
    if (texts.length <= LIST_MAX) return [list];
    const rest = [...list.children].slice(LIST_MAX - 1);
    rest.forEach((li) => { li.hidden = true; });
    const more = button(`ほか ${rest.length} 件も表示`, () => {
      const open = rest[0].hidden;
      rest.forEach((li) => { li.hidden = !open; });
      more.textContent = open ? '一覧を短くする' : `ほか ${rest.length} 件も表示`;
      more.setAttribute('aria-expanded', String(open));
    }, { class: 'btn cc-rest', 'aria-expanded': 'false' });
    return [list, more];
  }
  // 選んだ文が消えるだけの時の文
  const lossText = ({ quote, now }) => (now === null ? `選んだ文「${quote}」が短くなります。` : now ? `選んだ文「${quote}」が、「${now}」に短くなります。` : `選んだ文「${quote}」が消えます。`);
  function lossNodes(loss, live) {
    const { items, missed, cannots } = loss;
    return [...items.slice(0, 5).map((x) => el('p', { class: 'cc-loss', text: lossText(x) })), items.length > 5 ? el('p', { text: `ほか ${items.length - 5} か所の文も、消えるか短くなります。` }) : null, missed() ? live(el('p'), () => `反映しない変更: ${missed()}`) : null, cannots ? el('p', { text: `対応できなかった事: ${cannots}` }) : null];
  }
  function approval({ measure, request, canExclude, loss, where, live, now, toTop }, diff, onDone) {
    const done = once(onDone);
    const { deletes, deletedLists, goneSections } = measure;
    const removed = [deletedLists.length ? `手順書を ${deletedLists.length} 冊削除` : '', deletes.length ? `手順を ${deletes.length} 件削除` : '', goneSections.length ? `フェーズを ${goneSections.length} 件削除` : ''].filter(Boolean).join('・');
    // 手順と一緒に消えるフェーズは、削除の一覧に出し、変更の内訳と件数から除く
    const text = changeText(measure, measure.fields.map((f) => (f.label === 'フェーズの削除' ? { label: f.label, n: f.n - goneSections.length, empty: goneSections.length > 0 } : f)).filter((f) => f.n));
    const changed = measure.changed - goneSections.length;
    const gone = new Set(deletes.filter((d) => !d.merged && !d.emptied).map((d) => d.stepId).concat(goneSections.map((s) => s.id)));
    const deleting = new Set(measure.deletingUnitIds);
    const units = request.units.filter((u) => u.keys.length && (!deleting.has(u.id) || measure.byUnit[u.id] > goneSections.filter((s) => s.unitId === u.id).length)); // 削除だけの物は、上の一覧に出している
    const groups = window.CLMChanges.programs(request.units);
    const rows = window.CLMApproval.rowsOf(request, measure);
    // 変更前と変更後を並べて表示する。並べる物がない変更（手順の移動など）は、変更の名前だけを表示する
    const unitNode = (u) => {
      const d = diff(request, u, gone);
      return el('div', { class: 'cc-unit' }, ...(d && d.querySelector('.cp-diff-row') ? [d] : (rows.get(u.id) || []).filter((r) => !gone.has(r.key.slice(r.key.indexOf(':') + 1))).map((r) => el('p', { text: window.CLMApproval.rowText(r) }))));
    };
    const more = el('div', { class: `cc-more${units.length > LONG ? ' is-long' : ''}`, hidden: true });
    const label = `${changed} 件の変更を表示`;
    const toggle = button(label, () => {
      if (!more.childNodes.length) more.append(...units.map(unitNode));
      more.hidden = !more.hidden;
      toggle.textContent = more.hidden ? label : '変更を閉じる';
      toggle.setAttribute('aria-expanded', String(!more.hidden));
      if (!more.hidden) toTop(toggle); // ボタンの行に隠れず、変更の先頭から読めるようにする
    }, { 'aria-expanded': 'false' });
    const lists = [];
    if (deletedLists.length) lists.push(el('b', { text: '削除する手順書' }), ...longList(deletedLists.map(listText)));
    if (deletes.length) {
      lists.push(el('b', { text: goneSections.length ? '削除する手順とフェーズ' : '削除する手順' }), ...longList(goneSections.map((s) => [where(s.listId, s.listTitle), `フェーズ「${s.title.trim() || '無題'}」`])
        .concat(deletes.map((d) => [where(d.listId, d.listTitle, d.stepId), live(el('span'), () => stepText(d, now))]))));
    }
    if (removed) lists.push(el('p', { class: 'cp-note', text: '反映した後も、アプリを閉じるまでは［元に戻す］で戻せます。' }));
    const acts = loss ? [loss.kind === 'loss' ? null : live(button('', () => done('wider'), { class: 'btn primary' }), () => (loss.stop() ? '' : loss.wider())), button('この変更だけを反映する', () => done('all'))].filter(Boolean) : [button('すべて反映する', () => done('all'), { class: 'btn primary' })];
    if (removed && !loss) acts.push(button('削除以外を反映する', () => done('withoutDeletion'), { disabled: !canExclude }));
    acts.push(button('反映しない', () => done('discard')));
    const box = card(`cc-approval${removed ? ' is-delete' : ''}`, '手順書へ反映する前に、確認してください',
      ...(loss ? lossNodes(loss, live) : []), loss && !measure.needs ? null : el('p', null, removed ? el('span', { class: 'cc-delete', text: removed }) : null, removed ? (text ? `・${text}` : 'します。') : text),
      ...groups.flatMap((p) => [el('p', { class: 'cp-note', text: `${p.n} 件をまとめて編集します（${p.title}）。` }), canExclude && removed && !loss && p.mixed ? el('p', { text: '［削除以外を反映する］を選ぶと、番号や時間が合わなくなることがあります。' }) : null]),
      ...lists, changed && units.length ? el('div', null, toggle) : null, more,
      removed && !canExclude && !loss ? el('p', { class: 'cp-note', text: '変更はすべて削除に関わるため、［削除以外を反映する］は使えません。' }) : null,
      removed && canExclude && !loss && measure.emptiedSections ? el('p', { class: 'cp-note', text: '手順を移して空になったフェーズは、［削除以外を反映する］でも削除します。' }) : null,
      loss ? live(el('p', { class: 'cp-note' }), loss.stop) : null, el('div', { class: 'cp-acts' }, ...acts));
    box.renew = () => { if (more.childNodes.length) more.replaceChildren(...units.map(unitNode)); }; // 待つ間に手順の並びが変わった時に、見出しの番号を書き直す
    return box;
  }

  // ---- 上限と失敗（6-8） ---------------------------------------------------------------
  function limit({ kind, reason, changed, places = 0, canContinue }, onDone) {
    const done = once(onDone);
    const acts = [];
    if (changed || places) acts.push(button(places ? 'できた案から選ぶ' : 'できた所までを反映する', () => done('apply'), { class: 'btn primary' }));
    if (canContinue) acts.push(button('続ける', () => done('continue'), changed || places ? {} : { class: 'btn primary' }));
    acts.push(button('反映しない', () => done('discard')));
    return card('cc-limit', kind === 'limit' ? '処理の上限に達しました' : '途中で失敗しました', el('p', { class: 'cc-text', text: reason }),
      el('p', { text: places ? `ここまでに ${places} か所の編集案を作りました。手順書には、まだ反映していません。` : changed ? `ここまでに ${changed} 件を編集しました。手順書には、まだ反映していません。` : 'ここまでに編集したものはありません。手順書は変更していません。' }),
      canContinue ? el('p', { class: 'cp-note', text: kind === 'limit' ? '［続ける］を押すと、続きを処理します。' : '［続ける］を押すと、失敗した所からもう一度送ります。' }) : null,
      el('div', { class: 'cp-acts' }, ...acts));
  }

  // ---- 対応できなかった要望（6-7） --------------------------------------------------------
  // wider: 選んだ範囲の外の変更が必要な要望の時の { label, run }（対象を変えて、同じ指示を送る）。代わりの方法がある時は、［代わりの方法で依頼］が対象も変える
  function cannot(item, { busy, onRequest, wider = null, stop = '' }) {
    const acts = item.asked ? el('span', { class: 'cp-note', text: '代わりの方法で依頼しました。' })
      : stop && (item.alternative || wider) ? el('span', { class: 'cp-note', text: stop })
      : item.alternative ? button('代わりの方法で依頼', onRequest, { 'data-claude-send': true, disabled: busy })
        : wider ? button(wider.label, wider.run, { 'data-claude-send': true, disabled: busy }) : null;
    return card('cc-cannot', '対応できなかった要望', el('p', { class: 'cc-text', text: item.request }), el('p', { class: 'cp-note', text: `理由: ${item.reason}` }),
      item.alternative ? el('p', { class: 'cp-note', text: `代わりの方法: ${item.alternative}` }) : null,
      wider && item.alternative && !item.asked && !stop ? el('p', { class: 'cp-note', text: `選んだ範囲の外も変更するため、対象を「${wider.to}」に変えて送ります。` }) : null, acts ? el('div', { class: 'cp-acts' }, acts) : null);
  }

  // ---- 窓を開くボタン（窓は自動では開かない。打っている文字が、窓に入らないようにするため） ----------------
  function offer({ title, text, label }, onDone) {
    return card('cc-offer', title, el('p', { class: 'cc-text', text }), el('div', { class: 'cp-acts' }, button(label, once(onDone), { class: 'btn primary' })));
  }

  return { question, answerText, approval, limit, cannot, offer, changeText };
});
