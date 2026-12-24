// claude-panel.js — Claude 版（Artifact 版）の指示欄の制御（v1.1.0 で窓として作り、v1.2.0 で右サイドバーに変えた）
//
// 仕様: docs/spec-ai-knowledge.md（名寄せ辞書・Claudeメモリ・学習）、docs/spec-ai-panel.md（配置・会話の履歴・変更箇所・処理中の編集・手順別AI編集・手順書点検）、
//       docs/spec-claude-edition-mcp.md 5・12 章（対象・添付資料・重複の整理・分けて送る処理・修正指示）。
//       docs/design-ai-editing.md（下書き・質問・反映の前の確認・対応できなかった要望）。
// 流れ: 指示を送る → CLMFlow が、下書きの上で編集・画像の確認・反映の前の確認を進め、入力の切れ目で 1 回だけ反映する → 会話の履歴に、手順ごとの変更と［元に戻す］を表示する。
// 使う処理: window.__clmApp（index.html）、CLMOps、CLMFlow、CLMCards、CLMRequests、CLMChanges、CLMReview、CLMStepEdit、CLMImages、CLMAttachments、CLMPanelView、CLMLearning、CLMKnowledge、CLMKnowledgeView、CLMKnowledgeEditor、CLMShortcuts、CLMExamples、DXTM。
// Claude を呼ぶ所は askText の 1 か所だけにする。
(function () {
  'use strict';
  const D = () => window.DXTM || {};
  const app = () => window.__clmApp;
  const EDIT_IMAGE_EDGE = 1024; // Claude に見せる画像の長辺（位置を細かく見られるように）
  const WIDTH = { max: 400, min: 320, detail: 480 }; // 指示欄の幅と、手順詳細に残す幅（docs/spec-ai-panel.md 2.1）
  const QUIET_MS = 1000; // 入力がこの時間止まるまで、変更の適用を待つ（4 章）
  // 表示中の手順の画像だけを見せる指示（画像のことを書いた指示か（CLMProtocol.aboutImages）を先に確かめる。2.2）
  const THIS_WORDS = /この(手順|画像|写真)|表示中/;
  // 修正指示の時、最後の行に入れる対応結果（DX-TaskManager の claudeRevise と同じ決まりを、1 行に 1 件の形に合わせた）
  const REPORT_RULE = '修正指示の依頼なので、最後の行には reviseReport も入れる: {"done":true,"summary":"要約","reviseReport":[{"request":"指示の要約","result":"done","detail":"どの項目をどう変更したか"}]}。'
    + '修正指示に含まれる指示を 1 件ずつ分け、result は、指示どおりに変更した時は done、一部だけ変更した時は partial、変更できなかった時は none にする。partial と none の時は、detail に理由を書く。'
    + '上の決まりや返事の形では表せない指示は、変更したことにせず none にして、理由を書く。分けて送っている時は、この回で扱った指示だけを書く。';
  const PURPOSE = '手順書の内容の資料（議事メモ・説明資料など）です。資料に書かれた内容を、該当する手順の本文（body）・注意・メモ・手順の内容（text）に、自然な文章で反映してください。数値・名称・日付は、資料に書かれたとおりに使ってください。資料から新しい手順書やフェーズを作るよう指示された時は、資料の流れに沿って手順を分けてください。';
  // 指示内容を空欄のまま、重複の整理だけを頼む時に「利用者の指示」に書く文言
  const DEDUPE_ONLY = '指示内容は空欄です。「重複の候補」の整理だけを行い、ほかの変更はしないでください。';
  const TEXT = {
    empty: 'Claude への指示を入力してください。',
    emptyDedupe: 'Claude への指示を入力してください。重複した画像と説明の整理だけを頼む時は、「重複した画像と説明を整理する」にチェックを付けると、指示内容が空欄のままで送れます。',
    emptyAttach: '添付資料をどう使うかを、指示内容に入力してください。',
    busy: 'Claude が手順書を編集しています…',
    reviewing: 'Claude が手順書を点検しています…',
    reading: 'ファイルを読み込んでいます…',
    waiting: '入力が終わるのを待ってから、変更を反映します…',
    committing: '変更を手順書に反映しています…',
    cancelled: '止めました。手順書は変更していません。',
    reviewCancelled: '止めました。ここまでに見つかった指摘だけを表示しています。',
    unchanged: '手順書は変更していません。',
    discarded: '反映しませんでした。手順書は、指示を送る前のままです。',
    partial: 'できた所までを反映しました。残りは、続けて指示してください。',
    noExample: '手本が選ばれていません。',
    draftKept: '書きかけの文は残しています。新しい指示として送ります。',
    goneExample: (title) => `登録した手本「${title}」の手順書が削除されているため、送っていません。［登録・編集…］の［直す］で、手本を選び直してください。`,
    toolsBusy: 'Claude が処理中のため、終わるまで使えません。',
    requestsFailed: '対応できなかった要望を、記録できませんでした。',
    reportDraft: '下の対応は、編集案の内容です。このうち、反映していない変更があります。',
    undone: 'Claude の変更の前に戻しました。',
    widerRest: '選んだ範囲の中の変更は済んでいます。範囲の外に必要な変更だけを行ってください。',
    widerPlaces: '選んだ範囲（指示の「ここ」）は、選んだ後に内容が変わりました。今の場所は、次のとおりです。',
    widerQuotes: '範囲の中を変える前の文:',
    rangeOnly: (what) => `前回選んだ範囲（${what}）だけを直します。`,
    rangeMoved: '前回の指示で選んだ範囲が、その後に変わったため、続けて送れません。範囲をもう一度選んで、新しい指示として送ってください。',
    noImages: 'この画面では画像を Claude に送れないため、使えません。',
    noSteps: 'この手順書には、点検する手順がありません。',
    noKnowledge: '名寄せ辞書と Claudeメモリを読み込めなかったため、この依頼には適用していません。',
    later: 'Claude の処理が終わると、送れます。',
  };
  // 利用者の回答を待つカード。status: 処理の状況、mark: ［Claudeに指示する］の印、toast: 指示欄を閉じている時の通知、off: ほかの AI のボタンを押せない理由
  const WAIT = {
    ask: { status: '回答を待っています', mark: '回答待ち', toast: 'Claude から質問があります。回答すると、編集を始めます。', off: '指示欄で Claude の質問に回答し、処理が終わるまで使えません。' },
    approve: { status: '確認を待っています', mark: '確認待ち', toast: 'Claude の編集を反映する前に、確認が必要です。', off: '指示欄で反映の前の確認に答え、処理が終わるまで使えません。' },
    limit: { status: '選択を待っています', mark: '選択待ち', toast: 'Claude の処理が途中で止まりました。続けるかどうかを選んでください。', off: '指示欄で続けるかどうかを選び、処理が終わるまで使えません。' },
  };
  // 指示の画面に加える働き。要素・送る時の内容・待つ画面を、それぞれの部品が持つ（docs/design-ai-editing.md 14.10）
  const FEATURES = ['CLMPanelPlans', 'CLMPanelRange', 'CLMPanelExamples', 'CLMPanelShortcuts'];
  const EXAMPLE = { busy: '次の指示を書いておけます', instr: '例: 所要時間の合計をメモに書いてください。', range: '例: ここを、1 文で短くまとめてください。', revise: '例: 手順 3 の本文は箇条書きにしてください。画像は削除しないでください。', reviseRange: '例: もう少し短くしてください。' };

  let sample = null;
  let limits = null; // 送れる画像の形式と枚数（送れない画面では null）
  let maxPromptBytes = 262144; // sample.limits().maxPromptBytes（setup で読む）
  let images = null;
  let attach = null;
  let knowledge = null; // 名寄せ辞書と Claudeメモリ（CLMKnowledge.create の戻り値）
  let knowledgeView = null;
  let requests = null; // 対応できなかった要望の記録（CLMRequests.create の戻り値）
  let requestsBtn = null; // ［対応できなかった要望］
  let features = []; // FEATURES の create の戻り値
  let view = null; // 指示欄の要素（CLMPanelView.build の戻り値）
  // busy: 処理中の依頼。last: 修正指示の対象（直前の結果）。entries: 会話の履歴。listId: 表示中の手順書
  // openedId: 最後に開いた手順書。marked: 手順一覧に「変更」の印を付けた 1 回分。state: 最後に見た store.state（Ctrl+Z と Ctrl+Y で、別の物に替わる）
  // card: 回答を待っているカード（窓で待つ時は null）。wait: その種類（WAIT）。toast: 確認を求める通知。t0・waited・waitFrom: 経過した時間の表示に使う。busyText: 処理中の文
  const st = { open: false, over: false, busy: false, card: null, wait: null, toast: null, t0: 0, waited: 0, waitFrom: 0, busyText: '', reading: false, ctrl: null, last: null, entries: [], listId: undefined, openedId: null, marked: null, state: null, stepsKey: '' };

  // ---- 手順書を調べる ----------------------------------------------------------------
  const lists = () => app().store.state.checklists;
  const itemsOf = (c) => (c ? c.sections || [] : []).flatMap((s) => s.items || []);
  // 履歴の 1 回分を作る間だけ使う、手順の ID → { c, no, item }。手順ごとに手順書の全体を探すと、件数の 2 乗の時間がかかるため
  let found = null;
  function withSteps(fn) {
    if (found) return fn();
    found = new Map();
    for (const c of lists()) itemsOf(c).forEach((item, i) => { if (!found.has(item.id)) found.set(item.id, { c, no: i + 1, item }); });
    try { return fn(); } finally { found = null; }
  }
  const nodeOf = (entry) => withSteps(() => window.CLMPanelView.entryNode(entry, act));
  function findStep(id) {
    if (found) return found.get(id) || null;
    for (const c of lists()) {
      const no = itemsOf(c).findIndex((it) => it.id === id) + 1;
      if (no) return { c, no, item: itemsOf(c)[no - 1] };
    }
    return null;
  }
  function imageIdsOf(checklistId, stepIds) {
    return itemsOf(app().M.findChecklist(app().store.state, checklistId)).filter((it) => stepIds.includes(it.id))
      .flatMap((it) => (Array.isArray(it.images) ? it.images : []).map((_, i) => `${it.id}#${i}`));
  }
  // 手順一覧で 2 件以上を選択している時は、選択中の手順。それ以外は、表示中の 1 件（2.2）
  function pointed() {
    const c = app().currentChecklist();
    if (!c) return { selected: [], shown: null };
    const picked = app().aiBridge.selectedStepIds();
    return picked.length > 1 ? { selected: picked, shown: null } : { selected: [], shown: app().shownStepId() };
  }

  // ---- 表示と非表示・配置（2.1） ------------------------------------------------------
  function place() {
    const root = document.documentElement;
    const free = window.innerWidth - (parseFloat(root.style.getPropertyValue('--thumbs-w')) || 0) - WIDTH.detail;
    st.over = free < WIDTH.min;
    const w = `${st.open ? Math.min(WIDTH.max, st.over ? window.innerWidth : free) : 0}px`;
    const side = st.open && !st.over;
    view.root.classList.toggle('is-over', st.over);
    document.body.classList.toggle('cp-open', st.open);
    const changed = root.style.getPropertyValue('--ai-w') !== w || document.body.classList.contains('cp-side') !== side;
    if (!changed) return;
    root.style.setProperty('--ai-w', w);
    document.body.classList.toggle('cp-side', side);
    window.dispatchEvent(new Event('resize')); // 欄の幅が変わるため、入力欄の高さなどを計算し直す
  }
  function setOpen(on, { focus = false, save = true } = {}) {
    st.open = on;
    view.root.hidden = !on;
    const btn = document.getElementById('tb-claude');
    if (btn) btn.setAttribute('aria-expanded', String(on));
    place();
    if (on) { syncView(); dropToast(); }
    if (on && st.card) toTop(st.card);
    if (!on && st.wait) notifyWait(); // 回答を待っている間に閉じた時も、待っていることを知らせる
    if (on && focus) (st.card || view.instr).focus({ preventScroll: true });
    if (save) app().saveSetting('claudePanelOpen', on);
  }
  const toggle = () => { if (!app().overlayOpen()) setOpen(!st.open, { focus: true }); };

  // ---- 入力欄 -----------------------------------------------------------------------
  // 履歴を送った後は、それまでの利用者の操作（handling）を、終わったとみなす
  const letGo = () => { st.moved = null; st.picked = false; };
  // 履歴を、node の先頭が見える位置へ送る（docs/design-ai-editing.md 15 章の 2）
  const toTop = (node) => { view.log.scrollTop += node.getBoundingClientRect().top - view.log.getBoundingClientRect().top - 8; letGo(); };
  const revising = () => !!st.last && !view.reviseRow.hidden && view.revise.checked;
  // ほかの AI のボタンを押せない理由（押せる時は空）
  const busyWhy = () => (st.busy ? (st.wait ? st.wait.off : TEXT.toolsBusy) : '');
  // ［Claudeに指示する］の印。指示欄を閉じていても、答えるまで残る
  function syncMark() {
    const btn = document.getElementById('tb-claude');
    if (!btn) return;
    const old = btn.querySelector('.tb-wait');
    if (old) old.remove();
    if (st.wait) btn.append(window.CLMPanelView.el('span', { class: 'tb-wait', text: st.wait.mark }));
    btn.setAttribute('aria-label', st.wait ? `Claudeに指示する（${st.wait.mark}）` : 'Claudeに指示する');
  }
  // 整理を使えない間は、チェックを外して押せなくし、理由を下に表示する。使えるようになった時に、前の状態に戻す
  let keptDedupe = false;
  function syncDedupe() {
    const why = features.map((x) => (x.dedupeOff ? x.dedupeOff() : '')).find(Boolean) || '';
    const box = view.dedupe;
    if (!!why !== box.disabled) {
      if (why) keptDedupe = box.checked;
      box.checked = why ? false : keptDedupe;
      box.disabled = !!why;
    }
    view.dedupeWhy.textContent = why;
    view.dedupeWhy.hidden = !why;
    if (why) box.setAttribute('aria-describedby', view.dedupeWhy.id); else box.removeAttribute('aria-describedby');
  }
  function syncForm() {
    features.forEach((x) => { if (x.options) x.options(); }); // 「対象」の選択肢を先にそろえる
    const rv = revising();
    const off = rv || view.target.value === 'new';
    view.dedupeRow.hidden = off;
    features.forEach((x) => x.sync({ off, busy: st.busy }));
    syncDedupe();
    view.target.disabled = rv;
    view.root.classList.toggle('is-revise', rv);
    view.root.classList.toggle('is-range', !rv && features.some((x) => x.count && x.count()));
    view.root.classList.toggle('is-busy', st.busy);
    view.root.classList.toggle('is-empty', !st.entries.length);
    view.instrLabel.textContent = rv ? '修正指示' : '指示内容';
    const only = rv && st.last.scope && st.last.scope.target === 'range'; // 修正指示も、前回選んだ範囲の中だけを直す
    view.reviseNote.textContent = only ? lastRangeText(st.last) : '';
    view.reviseNote.hidden = !only;
    view.instr.placeholder = st.busy ? EXAMPLE.busy : EXAMPLE[only ? 'reviseRange' : rv ? 'revise' : view.target.value === 'range' ? 'range' : 'instr'];
    view.root.classList.toggle('is-pick', rv && !!st.picking);
    syncDraftNote();
    syncGate();
    view.sendBtn.textContent = rv ? '修正を指示する' : 'Claudeに送る';
    view.sendBtn.disabled = st.busy || st.reading;
    view.sendBtn.title = st.busy ? TEXT.later : 'Ctrl+Enter でも送れます';
    view.reviewBtn.disabled = st.busy || !app().currentChecklist();
    const why = busyWhy();
    document.querySelectorAll('[data-claude-send], [data-claude-tool]').forEach((b) => {
      const tool = b.hasAttribute('data-claude-tool');
      b.disabled = st.busy || (tool && b.hasAttribute('data-off'));
      b.title = why || (tool ? b.dataset.title : '');
    });
    view.reviewBtn.title = busyWhy() || view.reviewBtn.dataset.title;
    syncMark();
  }
  // 修正指示の対象「前回選んだ範囲（手順 4 の本文「…」 ほか 2 か所）だけを直します。」
  function lastRangeText(last) {
    const ranges = rangesAfter(last);
    if (!ranges) return TEXT.rangeMoved;
    const [first] = window.CLMRange.check(ranges, lists(), st.listId || '');
    return TEXT.rangeOnly(`${first.label}${ranges.length > 1 ? ` ほか ${ranges.length - 1} か所` : ''}`);
  }
  function setLast(entry) {
    const draft = writingRevise();
    st.last = entry;
    st.picking = false;
    view.reviseRow.hidden = !entry;
    // 次の指示をすでに入力している時は、修正指示に変えない。変更できる手順を限った依頼（5・6 章）の後も、ほかの手順への指示を送れるように変えない
    // 選んだ文を消した後など、前回の範囲を決められない時は、修正指示として送れない
    view.revise.checked = !!entry && !entry.only && !!rangesAfter(entry) && !view.instr.value.trim() && !features.some((x) => x.count && x.count()); // 次の指示の範囲を選んである時も変えない
    if (draft && !view.revise.checked) st.draftKept = true;
    syncForm();
  }
  // 書きかけの修正指示が、ほかの依頼や画面の移動で、新しい指示に変わった時に知らせる
  const writingRevise = () => revising() && !!view.instr.value.trim();
  function syncDraftNote() {
    if (st.draftKept && (revising() || !view.instr.value.trim())) st.draftKept = false;
    if (!st.draftKept) { hideLine(view.draftNote, () => !st.draftKept); return; }
    view.draftNote.textContent = TEXT.draftKept;
    showLine(view.draftNote);
  }
  // 指示欄の中の知らせを消す。欄で打っている間は、見えなくするだけにして、欄を離れてから場所を詰める（打っている欄が動くため）
  function hideLine(node, gone) {
    if (node.hidden) return;
    const clear = () => { if (gone()) { node.hidden = true; node.style.visibility = ''; } };
    if (st.busy || !window.CLMInput.owned()) { clear(); return; }
    node.style.visibility = 'hidden';
    window.CLMNotice.when(node, clear);
  }
  function showLine(node) { node.style.visibility = ''; node.hidden = false; }
  // ---- 手本を使う指示なのに、手本がない時の確かめ（docs/design-ai-editing.md 10.3） ----------------
  // still(): まだ確かめが要るか。pick(): ［手本を選ぶ］、go(): ［このまま送る］。入力先は、ボタンを押すまで移さない
  function openGate(text, gate) {
    st.gate = gate;
    view.gateText.textContent = text;
    showLine(view.gate);
  }
  function closeGate() { st.gate = null; hideLine(view.gate, () => !st.gate); }
  function syncGate() { if (!st.gate || st.busy || !st.gate.still()) closeGate(); }
  function pickExample() {
    if (revising()) { st.picking = true; syncForm(); } // 修正指示では隠している「手本」の行を出す
    ask1('pickExample');
  }
  const mentions = (texts) => texts.some((x) => window.CLMShortcuts.MENTION.test(x));
  function showMsg(text, error) {
    view.msg.hidden = !text;
    view.msg.textContent = text || '';
    view.msg.classList.toggle('is-error', !!error);
  }
  function refuse(text) { showMsg(text, true); view.instr.focus(); }
  function pointedText() {
    const { selected, shown } = pointed();
    const no = (id) => (findStep(id) || {}).no;
    if (selected.length) return `選択中の手順: ${withSteps(() => selected.map(no)).filter(Boolean).sort((a, b) => a - b).join('・')}`;
    return shown && no(shown) ? `表示中の手順: ${no(shown)}` : '';
  }
  // 画面の移動・選択の変化に合わせる（index.html の clm:view）
  function syncView() {
    const c = app().currentChecklist();
    const id = c ? c.id : null;
    const label = c ? `この手順書（${c.title || '無題'}）` : '';
    const moved = st.listId !== id;
    const keep = view.target.value;
    if (moved || (c && view.target.options[0].textContent !== label)) {
      const option = (value, text) => window.CLMPanelView.el('option', { value, text });
      view.target.replaceChildren(...(c ? [option('current', label)] : []), option('all', 'すべての手順書'), option('new', '新しい手順書を作る'));
      view.target.value = moved ? (c ? 'current' : 'all') : keep;
    }
    features.forEach((x) => { if (x.options) x.options(); });
    if (moved && st.last && id && !st.last.listIds.includes(id)) { // 前回と違う手順書を開いた（7 章）
      if (writingRevise()) st.draftKept = true;
      view.revise.checked = false;
    }
    if (id && id !== st.openedId) { st.openedId = id; if (view.dedupe.disabled) keptDedupe = true; else view.dedupe.checked = true; } // ホーム画面から同じ手順書に戻った時は変えない
    st.listId = id;
    view.selNote.textContent = [view.target.value === 'current' ? pointedText() : '', ...features.map((x) => (x.note ? x.note() : ''))].filter(Boolean).join('。');
    view.selNote.hidden = !view.selNote.textContent;
    const key = lists().map((x) => itemsOf(x).map((it) => it.id).join()).join('/');
    if (moved || key !== st.stepsKey) { // 手順の番号と有無か、表示中の手順書が変わった
      st.stepsKey = key;
      st.entries.forEach((e) => { renumber(e); redraw(e); });
      if (st.card) syncCard();
      if (st.progress) st.progress();
    }
    syncForm();
  }

  // ---- 会話の履歴（2.3） --------------------------------------------------------------
  const timeText = () => { const n = Math.max(0, Math.floor((Date.now() - st.t0 - st.waited) / 1000)); return n < 60 ? `${n} 秒` : `${Math.floor(n / 60)} 分 ${n % 60} 秒`; };
  const secondsText = (ms) => (ms < 10000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms / 1000)} 秒`);
  function addEntry(props) {
    const entry = Object.assign({ title: '', target: '', files: [], state: 'busy', notice: '', summary: '', elapsed: '', message: '', isError: false, request: null,
      undone: new Set(), openUnits: new Set(), unitErrors: new Map(), rejected: [], report: null, created: [], findings: null, listIds: [], node: null,
      titles: lists().map((c) => c.title), step: null, learned: [], fixes: [], rules: [], ruleRows: [], knowledgeNote: '', example: null, asked: null, alert: '', missed: [], incomplete: false, failures: [], notes: [], question: null, card: null, cannot: [], cannotNote: '', outside: null, sent: null, sentNote: '', resume: null, names: new Map(lists().map((c) => [c.id, c.title])) }, props);
    if (!st.entries.length) view.log.replaceChildren();
    st.entries.push(entry);
    entry.node = nodeOf(entry);
    view.log.append(entry.node);
    view.log.scrollTop = view.log.scrollHeight;
    letGo();
    return entry;
  }
  // カードの中に入力先がある時は、カードを動かさず、まわりだけを書き直す（回答を打っている途中の文字と、日本語の変換を失わないため）
  function redrawAround(entry) {
    const { card, node: old } = entry;
    const slot = document.createElement('div');
    entry.card = slot;
    const node = nodeOf(entry);
    entry.card = card;
    for (const x of [...old.childNodes]) if (x !== card) x.remove();
    const next = [...node.childNodes];
    const at = next.indexOf(slot);
    card.before(...next.slice(0, at));
    card.after(...next.slice(at + 1));
  }
  function redraw(entry) {
    const inCard = entry.card && entry.card.parentNode === entry.node && entry.card.contains(document.activeElement);
    const from = entry.node.contains(document.activeElement) ? document.activeElement : null;
    const same = (node) => [...node.querySelectorAll('button')].filter((b) => b.textContent === from.textContent);
    const at = from ? same(entry.node).indexOf(from) : -1;
    const labels = (node) => [...node.querySelectorAll('button')].map((b) => b.textContent);
    const nth = from ? [...entry.node.querySelectorAll('button')].indexOf(from) : -1;
    const before = labels(entry.node);
    if (inCard) { redrawAround(entry); return; }
    const node = nodeOf(entry);
    entry.node.replaceWith(node);
    entry.node = node;
    // 同じ名前のボタンがなくなった時は、ほかのボタンへ移さない（続けて押した Enter で、別の操作をしないため）
    // 押すと名前だけが変わるボタン（［無効化］と［有効化］など）は、同じボタンとみなす
    if (!from) return;
    const now = labels(node);
    const renamed = nth >= 0 && now.length === before.length && now.every((x, i) => i === nth || x === before[i]) && node.querySelectorAll('button')[nth];
    (same(node)[at] || renamed || view.log).focus({ preventScroll: true });
  }
  const unitsOf = (entry, undone) => (entry && entry.request ? entry.request.units.filter((u) => entry.undone.has(u.id) === undone) : []);
  const canUndo = (entry) => unitsOf(entry, false).some((u) => u.keys.length);
  function markChanged(entry) {
    st.marked = entry;
    app().setChangedSteps(unitsOf(entry, false).flatMap((u) => u.stepIds));
  }
  function undoUnits(entry, ids) {
    const restore = app().settleFocus();
    const r = window.CLMChanges.undo(lists(), entry.request, ids, { undone: entry.undone });
    entry.unitErrors = new Map(r.failed.map((f) => [f.id, f.reason]));
    r.done.forEach((id) => entry.undone.add(id));
    if (r.done.length) app().store.commit((s) => { s.checklists = r.checklists; });
    restore();
    const left = canUndo(entry);
    entry.isError = r.failed.length > 0;
    entry.message = !r.failed.length ? (left ? '' : TEXT.undone) : ids.length > 1 ? `${r.failed.length} 件は、後で編集されているため、元に戻せませんでした。` : '';
    if (entry === st.marked) markChanged(entry);
    if (!left && entry === st.last) setLast(null);
    redraw(entry);
  }
  // Ctrl+Z・Ctrl+Y の後に、［元に戻す］と「変更」の印を、手順書の内容に合わせる（3.3）
  function syncHistory() {
    if (st.state === app().store.state) return; // 編集の時は、同じ物の中身が変わる
    st.state = app().store.state;
    for (const entry of st.entries) {
      if (!canUndo(entry) && !unitsOf(entry, true).length) continue;
      const could = canUndo(entry);
      for (const [id, side] of window.CLMChanges.standing(lists(), entry.request)) {
        if (side === 'before') entry.undone.add(id);
        if (side === 'after') entry.undone.delete(id);
      }
      const can = canUndo(entry);
      entry.unitErrors.clear();
      if (can && entry.message === TEXT.undone) entry.message = '';
      if (!can && !entry.message) entry.message = TEXT.undone;
      if (could && !can && entry === st.last) setLast(null);
      if (!could && can && !st.last && entry === st.marked) setLast(entry);
      redraw(entry);
    }
    if (st.marked) markChanged(st.marked);
  }
  // ---- どの手順書の手順か（2.5）: 対象が「すべての手順書」の時と、表示中の手順書でない時は、手順書の題を書く ----------
  // 1 冊だけを対象にした依頼の、手順書の ID（ほかは null）
  const oneList = (entry) => (!entry.scope ? entry.listIds[0] : ['current', 'range'].includes(entry.scope.target) ? entry.scope.checklistId : null) || null;
  // 2 冊以上を対象にする指示か。手順書の題を、いつも書く
  const isWide = (scope) => scope.target === 'all' || (scope.target === 'range' && scope.checklistIds.length > 1);
  const away = (entry) => !!oneList(entry) && oneList(entry) !== st.listId;
  // 通知・質問・上限のカードに書く対象。表示中の手順書だけの時は空
  const targetText = (entry) => (oneList(entry) && !away(entry) ? '' : `対象: ${entry.target}`);
  function whereText(entry, cid, title) {
    if (!cid || (cid === st.listId && !(entry.scope && isWide(entry.scope)))) return '';
    const c = act.lists([cid])[0];
    return c || title != null ? `「${nameOfList(entry, (c || {}).title || title)}」の` : '';
  }
  // 長い題は切って書く。切ると、依頼の時か今の手順書のほかの題と同じになる時は、切らない
  const nameOfList = (entry, title) => window.CLMOps.shortTitle(title, entry.titles.concat(lists().map((c) => c.title))) || '無題';
  // カードは作り直さないため、待つ間に別の手順書を開いた時は、題を書き直す
  const cardTexts = new WeakMap(); // 要素 → 文を作る処理
  function live(node, text) {
    const write = () => { node.textContent = text(); node.hidden = !node.textContent; };
    write();
    cardTexts.set(node, write);
    return node;
  }
  function syncCard() {
    if (st.card.renew) st.card.renew();
    for (const node of st.card.querySelectorAll('*')) if (cardTexts.has(node)) cardTexts.get(node)();
  }
  // カードの見出しの下に、対象を書く
  function targeted(entry, card) {
    card.querySelector('h3').after(live(window.CLMPanelView.el('p', { class: 'cp-note cp-target-note' }), () => targetText(entry)));
    return card;
  }
  // 手順別AI編集の対象
  function stepTarget({ step, titles }) {
    const f = findStep(step);
    return f && `「${nameOfList({ titles }, f.c.title)}」の手順 ${f.no}「${f.item.text || '（未入力）'}」`;
  }
  // 会話の履歴の手順の番号と、手順書の題を、今の手順書と表示中の手順書に合わせる（3.1・2.5）
  function renumber(entry) {
    if (entry.step) entry.target = stepTarget(entry) || entry.target;
    if (entry.request) window.CLMChanges.renumber(entry.request, lists(), (cid, title) => whereText(entry, cid, title));
    if (!entry.result) return;
    entry.notes = notesOf(entry, entry.result);
    entry.rejected = rejectedOf(entry, entry.result).map(window.CLMResultText.rejection);
    if (entry.outside) Object.assign(entry.outside, outsideOf(entry, entry.result));
  }
  // 会話の履歴のボタンの処理（claude-panel-view.js から呼ぶ）
  const act = {
    busy: () => st.busy,
    hasStep: (id) => !!findStep(id),
    stepNo: (id) => (findStep(id) || { no: 0 }).no,
    listIdOf: (id) => (findStep(id) || { c: {} }).c.id,
    away, targeted,
    where: (entry, cid, title) => live(window.CLMPanelView.el('span', { class: 'cp-where' }), () => whereText(entry, cid, title)),
    lists: (ids) => ids.map((id) => app().M.findChecklist(app().store.state, id)).filter(Boolean),
    image: (ref) => app().imageForView(ref),
    zoom: (images, index, word, from) => app().openImageZoom({ images, index, word, onClose: () => { if (from.isConnected) from.focus({ preventScroll: true }); } }),
    toggleUnit(entry, id) { if (!entry.openUnits.delete(id)) entry.openUnits.add(id); redraw(entry); },
    goStep(id) { const f = findStep(id); if (!f) return; app().showStep(f.c.id, id); if (st.over) setOpen(false); },
    open(id) { app().goEditor(id); if (st.over) setOpen(false); },
    undo: undoUnits,
    fix: (entry, findings) => sendFix(entry, findings),
    alternative: (entry, item) => sendAlternative(entry, item),
    // ［この指示を登録］は、利用者が書いた指示の結果を反映した時に表示する。asked は { texts（送った指示と修正指示）, base（登録した指示の時の、その指示。修正指示と合わせて、別の名前で登録できるようにする）, target, selected（選択中の手順の数） }
    canRegister: (entry) => !!entry.asked && entry.asked.texts.length > 0 && !!entry.result && entry.result.ended === 'applied',
    register: (entry) => { if (!app().overlayOpen()) features.forEach((x) => { if (x.register) x.register(Object.assign({ only: entry.only, example: usable(entry.example) || chosen() }, entry.asked)); }); },
    // 登録した指示を途中まで反映した時の、残り。一部でも元に戻した時は、前の指示の結果がないため、続けられない
    rest(entry) {
      const { resume } = entry;
      if (!resume || (!resume.asked && entry.undone.size)) return null;
      return { asked: resume.asked, title: `反映した後の手順書に、${resume.from} 番目の指示から行います`, run: () => sendRest(entry) };
    },
    missing: (entry) => missing(entry),
    // 対象を変えて送るボタン { label, to, run }。範囲が理由でない時と、送れない時は null
    wider(entry, item) {
      if (!needsWider(entry, item)) return null;
      return { to: widerName(entry), label: widerLabel(entry), run: () => sendWider(entry, item) };
    },
    knowledgeNodes: (entry) => knowledgeView.nodes(entry),
  };

  // ---- 適用してよい時まで待つ（4 章） ---------------------------------------------------
  const typing = { at: 0, composing: false, pointer: false };
  function watchTyping() {
    const inApp = (e) => e.target && e.target.closest && e.target.closest('#app, #thumbs, #topbar');
    for (const type of ['input', 'keydown']) document.addEventListener(type, (e) => { if (inApp(e)) typing.at = Date.now(); }, true);
    document.addEventListener('compositionstart', (e) => { typing.composing = !!inApp(e); }, true);
    for (const type of ['compositionend', 'focusout']) document.addEventListener(type, () => { typing.composing = false; }, true);
    document.addEventListener('pointerdown', (e) => { typing.pointer = !!inApp(e); }, true);
    for (const type of ['pointerup', 'pointercancel', 'dragend']) document.addEventListener(type, () => { typing.pointer = false; }, true);
  }
  const occupied = () => app().overlayOpen() || typing.composing || typing.pointer || !!document.querySelector('.dragging') || Date.now() - typing.at < QUIET_MS;
  async function waitReady() {
    const before = view.statusText.textContent;
    while (occupied()) {
      view.statusText.textContent = TEXT.waiting;
      if (st.ctrl && st.ctrl.signal.aborted) throw window.CLMJob.cancelError();
      await new Promise((done) => setTimeout(done, 150));
    }
    view.statusText.textContent = before;
  }

  // ---- Claude を呼ぶ ----------------------------------------------------------------
  // ［止める］の後に、Claude の返事を待ち続けないようにする
  const whenAborted = (signal) => new Promise((_, reject) => {
    const stop = () => reject(window.CLMJob.cancelError());
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
  // 返事は 1 行に 1 件の操作の文字（12.3）なので、sample.json ではなく sample を使う
  async function askText(prompt, blobs, opts) {
    const call = { modelTier: (opts && opts.modelTier) || 'complex', cache: false };
    const signal = (opts && opts.signal) || (st.ctrl && st.ctrl.signal); // CLMFlow は、［止める］と時間切れを合わせた signal を渡す
    if (signal) call.signal = signal;
    if (blobs && blobs.length) call.images = blobs;
    const r = await (signal ? Promise.race([sample(prompt, call), whenAborted(signal)]) : sample(prompt, call));
    if (typeof r === 'string') return { text: r, truncated: false };
    return { text: r && typeof r.text === 'string' ? r.text : '', truncated: !!(r && r.truncated) };
  }
  const isCancelled = (e) => !!e && typeof e === 'object' && D().claudeCall.isCancelled(e);
  // 失敗の理由と、次にすること。アプリが作った文（保存の失敗など）がある時は、その文を使う
  const errorOf = (e) => (typeof e === 'string' ? e : isCancelled(e) ? TEXT.cancelled : e && e.text ? e.text : e && e.code === 'draft_full' ? e.message : D().claudeCall.errorText(e));
  function progressText({ phase, round, rounds, changed, label }) {
    if (label) return `${label}…`;
    if (phase === 'commit') return TEXT.committing;
    const so = changed ? `ここまでに ${changed} 件を編集` : '';
    if (rounds > 1) return `手順書を ${rounds} 回に分けて処理しています（${round} 回目${so ? `。${so}` : ''}）`; // 枠を確かめる回数と区別できるようにする
    return so ? `${st.busyText}（${so}）` : st.busyText;
  }
  // ---- 名寄せ辞書と Claudeメモリ（spec-ai-knowledge.md） ------------------------------------
  // 依頼のたびに読み直す（ほかの画面で登録した内容を適用するため）。読めない時は、適用せずに依頼を続け、そのことを結果に表示する
  async function loadKnowledge(entry) {
    try {
      await Promise.race([knowledge.load(), whenAborted(st.ctrl.signal)]);
      return { memory: knowledge.list('memory'), names: knowledge.list('names') };
    } catch (e) {
      if (st.ctrl.signal.aborted) throw e;
      entry.knowledgeNote = TEXT.noKnowledge;
      return { memory: [], names: [] };
    }
  }
  // 指示から学習した内容を登録する（5 章）。保存に時間がかかっても結果を確認できるよう、結果を表示した後に行う
  async function learnFrom(entry, r, req) {
    entry.learned = await knowledge.learn(window.CLMLearning.pick(r.lastLines, { instruction: req.instruction, files: req.attachments || [], revise: !!req.revise }));
    if (!entry.learned.length) return;
    const count = (kind) => entry.learned.filter((x) => x.kind === kind && x.by !== 'cancel' && knowledge.has(kind, x.item)).length;
    const added = [[count('memory'), 'ルール'], [count('names'), '表記']].filter(([n]) => n).map(([n, label]) => `${label}を ${n} 件`);
    if (added.length && !entry.isError && !(entry.request && entry.request.units.length) && !entry.created.length) entry.notice = `${added.join('、')}登録しました。手順書は変更していません。`;
    redraw(entry);
  }
  // 窓は、押した時にすぐ開く。一覧は、開いた窓の中で読み込む（後から開くと、打っている欄から入力先を奪うため。docs/spec-v1.3.0.md）
  function openEditor(kind, item) {
    if (!app().overlayOpen()) window.CLMKnowledgeEditor.open({ kind, knowledge, item });
  }
  // ---- 利用者の回答を待つカード（質問・反映の前の確認・上限。docs/design-ai-editing.md 14.5） ---------------
  function notifyWait(action = { label: '表示', run: () => setOpen(true, { focus: true }) }) {
    const target = targetText(st.cardEntry);
    dropToast();
    st.toast = app().showToast(`${st.wait.toast}${target ? `（${target}）` : ''}`, { action });
  }
  function dropToast() { if (st.toast) st.toast.remove(); st.toast = null; }
  function waitFor(card, wait) {
    if (!wait) dropToast(); // 答えた後に、確認を求める通知を残さない
    if (st.wait && !wait) st.waited += Date.now() - st.waitFrom;
    if (wait) st.waitFrom = Date.now();
    st.card = card;
    st.wait = wait;
    view.status.classList.toggle('is-waiting', !!wait);
    view.time.textContent = wait ? '' : timeText();
    syncForm();
  }
  // 利用者が、会話の履歴を操作しているか（中のボタンや欄に入力先がある、マウスのボタンを押している、中の文字を選んでいる、ほかの結果を読むために動かした）。この間は、表示する位置も入力先も動かさない。
  // 動かしたかは、位置ではなく、利用者の操作（ホイール・キー・スクロールバー・指）で決める。処理の状況の行数やカードの有無が変わるだけでも、位置はずれるため（docs/design-ai-editing.md 15 章）
  function handling() {
    const a = document.activeElement;
    return !!st.pressing || !!st.moved || (st.picked && picking()) || (a !== view.log && view.log.contains(a));
  }
  const picking = () => { const sel = document.getSelection(); return !!sel && !sel.isCollapsed && view.log.contains(sel.anchorNode); };
  const sizeOfLog = () => `${view.log.clientHeight}/${view.log.scrollHeight}`;
  const atEnd = () => view.log.scrollHeight - view.log.scrollTop - view.log.clientHeight <= 4;
  // 利用者が履歴を上（up）か下へ送ろうとした。その向きに送れる時だけ、動かしたと数える
  function moveLog(up) { if (up ? view.log.scrollTop > 0 : !atEnd()) st.moved = { size: sizeOfLog(), left: !atEnd() }; }
  function watchLog() {
    const { log } = view;
    let [finger, from] = [0, 0];
    log.addEventListener('wheel', (e) => { if (e.deltaY && !e.ctrlKey) moveLog(e.deltaY < 0); }, { passive: true });
    log.addEventListener('keydown', (e) => {
      if (e.target !== log || e.ctrlKey || e.altKey || e.metaKey) return;
      const up = { ArrowUp: true, PageUp: true, Home: true, ArrowDown: false, PageDown: false, End: false, ' ': e.shiftKey }[e.key];
      if (up !== undefined) moveLog(up);
    });
    log.addEventListener('touchstart', (e) => { finger = e.touches[0].clientY; }, { passive: true });
    log.addEventListener('touchmove', (e) => { const y = e.touches[0].clientY; if (y !== finger) moveLog(y > finger); finger = y; }, { passive: true });
    log.addEventListener('pointerdown', (e) => {
      from = log.scrollTop;
      const bar = e.target === log && e.clientX >= log.getBoundingClientRect().left + log.clientLeft + log.clientWidth;
      if ((bar && log.scrollHeight > log.clientHeight) || e.button === 1) moveLog(from > 0); // スクロールバーと中央のボタンは、離した後も送り続けることがある
    });
    window.addEventListener('pointerup', () => { if (st.pressing && log.contains(st.pressing) && log.scrollTop !== from) moveLog(log.scrollTop < from); }, true); // 文字を選びながらの移動
    document.addEventListener('selectionchange', () => { st.picked = picking(); });
    log.addEventListener('scroll', () => {
      if (!st.moved) return;
      if (!atEnd()) st.moved.left = true; // 上へ送り始めた直後は、まだ最後の近くにある
      else if (st.moved.left && st.moved.size === sizeOfLog()) st.moved = null; // 利用者が最後まで戻した
    }, { passive: true });
  }
  // make(done) でカードを作り、答えを Promise で返す。待っている間は、処理の状況と［Claudeに指示する］に、待っていることを表示する（wait は WAIT の 1 つ）
  // direct: 窓を開くボタンのカード（hold）。指示欄を開いていても通知を出し、通知のボタンで、そのまま窓を開く。入力先は、カードへ移さない
  function present(entry, wait, make, direct = false) {
    const { signal } = st.ctrl;
    if (wait === WAIT.approve) entry.approved = true; // 確認のカードを見せた（process が、結果の見せ方を決める）
    return new Promise((resolve) => {
      const close = () => {
        const focused = entry.card && entry.card.contains(document.activeElement);
        entry.card = null;
        waitFor(null, null);
        redraw(entry);
        if (focused) view.statusText.focus({ preventScroll: true });
      };
      const stop = () => { if (entry.card) close(); };
      signal.addEventListener('abort', stop, { once: true });
      const answered = (answer) => {
        if (!entry.card) return;
        signal.removeEventListener('abort', stop);
        close();
        view.statusText.textContent = st.busyText;
        resolve(answer);
      };
      const card = make(answered);
      const free = !handling();
      const mine = !direct && free && !app().inField() && (view.root.contains(document.activeElement) || document.activeElement === document.body);
      entry.card = card;
      waitFor(card, wait);
      redraw(entry);
      view.statusText.textContent = wait.status;
      if (free) toTop(card);
      if (!st.open || (!free && !direct)) notifyWait(); // 履歴の上の方を読んでいる時は動かさず、通知の［表示］で移れるようにする
      else if (direct) notifyWait({ label: wait.offer.label, run: () => answered() });
      else if (mine) card.focus({ preventScroll: true }); // 手順書を編集している時は、フォーカスを動かさない
    });
  }
  // 窓で利用者の答えを待つ。show(signal) は、窓を開いて答えを返す。
  // 窓は、自動では開かない。会話の履歴に、窓を開くボタンのあるカード（wait.offer）を出し、利用者が押した時に開く。
  // 利用者が打ち終えたのか、考えているのかを、手を止めた時間では区別できず、続けて打った文字と Enter を、窓が受け取ってしまうため
  async function hold(wait, show) {
    const { signal } = st.ctrl;
    const entry = st.cardEntry;
    try {
      await Promise.race([present(entry, wait, (done) => targeted(entry, window.CLMCards.offer(wait.offer, done)), true), whenAborted(signal)]);
      waitFor(null, wait);
      view.statusText.textContent = wait.status;
      return await show(signal);
    } finally {
      if (st.ctrl && st.ctrl.signal === signal) { waitFor(null, null); view.statusText.textContent = st.busyText; }
    }
  }
  const uiFor = (entry) => Object.assign({
    async ask(q) {
      const a = await present(entry, WAIT.ask, (done) => targeted(entry, window.CLMCards.question(q, done)));
      entry.question = { question: q.question, answer: a.kind === 'option' ? q.options[a.index].label : a.kind === 'text' ? a.text : null };
      redraw(entry);
      return a;
    },
    approve: (info) => present(entry, WAIT.approve, (done) => {
      // 反映の前は、どの手順も、今の手順一覧の番号で書く（3.1）
      const see = () => window.CLMChanges.foresee(info.request, lists(), (cid, title) => whereText(entry, cid, title));
      see();
      const { el, diffNode } = window.CLMPanelView;
      const { loss } = info;
      const card = window.CLMCards.approval(Object.assign({ live, toTop,
        where: (cid, title, stepId) => live(el('span', { class: 'cp-where' }), () => {
          const id = act.listIdOf(stepId) || cid; // 待つ間に、利用者が別の手順書へ移した手順がある
          return whereText(entry, id, title) ? `「${(act.lists([id])[0] || {}).title || title || '無題'}」の` : '';
        }),
        now: (id) => { const f = findStep(id); return f && { no: f.no, text: String(f.item.text || '').trim(), listId: f.c.id, listTitle: f.c.title }; } }, info, loss ? { loss: { kind: loss.missed.some((x) => x.out) ? 'outside' : 'loss', items: loss.items.map(({ range, now }) => ({ quote: window.CLMRange.quoteText(range), now: now && window.CLMRange.quoteText({ quote: now }) })),
        missed: () => withSteps(() => window.CLMResultText.missedText(loss.missed, placeIn(entry), info.unitText)), cannots: window.CLMResultText.cannotText(loss.cannots), wider: () => widerLabel(entry), stop: () => missing(entry) } } : {}),
      (request, unit, gone) => diffNode(Object.assign({}, entry, { request }), unit, act, gone), done);
      const { renew } = card;
      card.renew = () => { see(); renew(); };
      return card;
    }),
    limit: (info) => present(entry, WAIT.limit, (done) => targeted(entry, window.CLMCards.limit(info, done))),
  }, ...features.map((x) => x.ui));

  // req: { scope, instruction, attachments, dedupe, dedupeOnly, only, imageIds, wantsImages, revise(mark), reportRule, learn, ranges（選んだ範囲）, texts（写しの検査で、利用者の文として扱う、前の指示）, shortcut（登録した指示。instruction の代わりに、指示を順番に送る）, at（登録した指示を始める番号）, flow（CLMFlow.run に加える内容） }
  async function runJob(entry, req) {
    const L = window.CLMLearning;
    const prep = L.prepare(Object.assign(await loadKnowledge(entry), { ops: req.only ? req.only.ops : null, instruction: req.instruction, files: req.attachments || [],
      learn: !!req.learn && !entry.knowledgeNote, revise: !!req.revise, maxBytes: Math.floor(maxPromptBytes / 8) }));
    const r = await callFlow(entry, req, prep);
    if (!r.asked) return r;
    entry.fixes = prep.fixes;
    entry.rules = prep.rules;
    // 反映しなかった依頼と、名寄せ辞書と Claudeメモリを読み込めなかった依頼からは、学習しない
    if (req.learn && !entry.knowledgeNote && ['applied', 'nothing'].includes(r.ended) && r.lastLines.length) entry.afterShown = () => learnFrom(entry, r, req);
    return r;
  }
  async function callFlow(entry, req, prep) {
    const files = prep.files;
    const attached = files.filter((a) => a.image && !a.error);
    const mark = D().attachmentPrompt.newMark(); // データを囲む区切り記号（依頼ごとに変える）
    const example = exampleOf(entry, req, [req.instruction, ...(req.texts || []), ...files.map((a) => a.text || ''), prep.section], mark);
    const flow = Object.assign({
      jobs: [{ example, scope: req.scope, instruction: req.instruction, attachments: files, attachmentBlobs: attached.map((a) => a.image), attachedNames: attached.map((a) => a.name),
        dedupe: !!req.dedupe, dedupeOnly: !!req.dedupeOnly, only: req.only || null, wantsImages: !!req.wantsImages, selectedImages: req.imageIds || [],
        ranges: req.ranges || [], focus: req.scope.target === 'range' ? req.scope.selectedStepIds : null,
        revise: req.revise ? req.revise(mark) : null, reportRule: req.reportRule, knowledge: prep.section, lastLine: prep.lastLine }],
      bridge: app().aiBridge, lists: req.scope.target === 'all' ? null : req.scope.checklistIds || [],
      ask: askText, images, caps: await window.CLMFlow.capabilities({ imageLimits: limits, runtime: sample }), ui: uiFor(entry), here: () => (isWide(req.scope) ? null : st.listId), ready: waitReady, signal: st.ctrl.signal, errorText: errorOf,
      now: lists, textOf: app().rangeTools.text,
      draft: { ranges: window.CLMRange.limits(req.scope.target, req.ranges) }, // 対象が「選んだ範囲」の時は、すべての下書きが、範囲の外の変更を受け付けない。範囲がない時は、例外になる
      onProgress: (p) => {
        st.progress = () => { if (!st.wait) view.statusText.textContent = `${progressText(Object.assign({}, p, p.write ? { label: p.write() } : null))}${p.label && away(entry) ? `（対象: ${entry.target}）` : ''}`; };
        st.progress();
      },
      common: { ops: window.CLMOps, attachmentSection: (list) => D().attachmentPrompt.section(list, PURPOSE, mark), maxPromptBytes, today: app().todayIso(), editEdge: EDIT_IMAGE_EDGE, mark },
    }, req.flow);
    if (!req.shortcut) return window.CLMFlow.run(flow);
    delete flow.jobs;
    return window.CLMShortcuts.run({ shortcut: req.shortcut, from: req.at.from, part: req.at.part, context: { checklistId: req.scope.checklistId, stepId: req.scope.shownStepId }, flow,
      jobOf: ({ text }) => ({ example, knowledge: prep.section, wantsImages: imagesFor(req.scope, text).wantsImages }) });
  }
  // ---- 手本（docs/design-ai-editing.md 10.3） ------------------------------------------------
  // 使えない手本は、送った指示の下に理由を書く。scope の中の手順書は、手本にできない（対象が「すべての手順書」の時を除く）
  function exampleFor(chosen, scope) {
    if (!chosen) return null;
    const c = act.lists([chosen.id])[0];
    const why = !c ? '削除されたため' : !itemsOf(c).length ? '手順がないため' : scope.target !== 'all' && (scope.checklistIds || []).includes(c.id) ? '編集する手順書のため' : '';
    return { id: chosen.id, title: (c && c.title) || chosen.title, why, gone: !c, unused: why && `（${why}、使っていません）` };
  }
  const ask1 = (name, ...a) => { const x = features.find((f) => f[name]); return x ? x[name](...a) : null; };
  // 指示欄で選んでいる手本
  const chosen = () => ask1('example');
  const chosenExample = (scope) => exampleFor(chosen(), scope);
  const usable = (example) => (example && !example.unused ? example : null);
  // 修正指示で使う手本。前の指示と同じ物。［手本を選ぶ］を押した後は、選んだ物を使う
  const reviseExample = (last, scope) => (st.picking && chosenExample(scope)) || exampleFor(last.example, scope);
  // 登録した指示で使う手本。手本の項目がない古い登録は、指示欄で選んでいる手本を使う
  const shortcutExample = (s, scope) => ('example' in s ? exampleFor(s.example, scope) : chosenExample(scope));
  // 使える手本がない時に、送る前に表示する文
  const gapText = (example, own) => (example && example.why ? `手本「${example.title}」は、${example.why}使えません。` : (own && ask1('exampleWhy')) || TEXT.noExample);
  function exampleOf(entry, { scope }, texts, mark) {
    if (!entry.example || entry.example.unused) return null;
    const c = act.lists([entry.example.id])[0];
    return c ? window.CLMExamples.prepare({ example: c, checklists: lists(), scopeIds: scope.checklistIds || lists().map((x) => x.id), checklistId: scope.checklistId || null, texts, mark }) : null;
  }
  // 1 件の処理の始めと終わり。work は、会話の履歴の 1 回分（entry）を完成させる
  // back: 押したボタンが、処理中に隠れる時の、終わった後の入力先（省略時は指示内容の欄）
  async function process(entry, text, work, { back = view.instr } = {}) {
    const typed = view.form.parentNode.contains(document.activeElement);
    st.busy = true;
    st.ctrl = new AbortController();
    st.cardEntry = entry; // カードと通知に書く対象
    st.busyText = text;
    view.status.hidden = false;
    view.statusText.textContent = text;
    showMsg('');
    syncForm();
    // ［指示内容］の欄は残し、続けて打った文字を、次の指示の書きかけとして受け取る。ほかの部分は隠すため、そこにある入力先だけを移す
    if (typed && document.activeElement !== view.instr) view.statusText.focus({ preventScroll: true });
    view.log.scrollTop = view.log.scrollHeight;
    letGo();
    const t0 = Date.now();
    Object.assign(st, { t0, waited: 0 });
    view.time.textContent = timeText();
    const tick = setInterval(() => { if (!st.wait) view.time.textContent = timeText(); }, 1000);
    try { await work(); } catch (e) {
      entry.isError = true;
      entry.message = errorOf(e);
    }
    clearInterval(tick);
    const free = !handling();
    st.progress = null;
    entry.state = 'done';
    entry.elapsed = secondsText(Date.now() - t0 - (entry.waitedMs || 0)); // 利用者の回答を待った時間は、処理時間に含めない
    entry.card = null;
    waitFor(null, null);
    st.busy = false;
    st.ctrl = null;
    const inStatus = view.status.contains(document.activeElement); // 送信の時に処理の状況へ移した入力先が、まだそこにあるか
    view.status.hidden = true;
    if (view.msg.textContent === TEXT.later) showMsg('');
    redraw(entry);
    syncForm();
    recordCannot(entry);
    if (entry.afterShown) entry.afterShown();
    if (typed && inStatus && (view.status.contains(document.activeElement) || document.activeElement === document.body)) back.focus({ preventScroll: true });
    // 結果の先頭から読めるようにする。対応できなかった要望がある時は、そのカードを見せる。確認のカードで反映した後は、要望を確認の時に読んでいるため、何が変わったかを先に見せる
    const show = () => toTop(entry.node.querySelector(entry.cannot.length && !(entry.approved && entry.notice) ? '.cc-cannot' : '.cp-result') || entry.node);
    if (free) show(); // 利用者が前の結果を読んでいる時は動かさず、下の通知で知らせる
    if ((!st.open || !free) && !(entry.result && entry.result.wider)) app().showToast([entry.alert || entry.notice || entry.message || (entry.report && entry.report.notice) || '処理が終わりました。', entry.missed[0] || '', entry.missed.length > 1 ? 'ほかにも、反映していない物があります。' : '', targetText(entry) ? `（${targetText(entry)}）` : ''].join(''), { type: entry.isError || entry.alert || entry.missed.length ? 'error' : 'info', action: { label: '結果を表示', run: () => { setOpen(true); show(); } } });
  }
  // ---- 結果を表示する -------------------------------------------------------------------
  // 結果の文は、反映した内容と、画像で確かめた記録だけから作る（claude-result-text.js）
  const placeIn = (entry) => (id) => { const f = findStep(id); return f && { no: f.no, text: f.item.text, where: whereText(entry, f.c.id) }; };
  const notesOf = (entry, r) => withSteps(() => window.CLMResultText.notes(r, placeIn(entry)));
  // 範囲の外の変更を断った時に、結果の先頭に書く内容
  const outsideOf = (entry, r) => withSteps(() => ({ text: window.CLMResultText.outsideText(r, missing(entry) ? '' : widerName(entry)), places: window.CLMResultText.outsideChanges(r, placeIn(entry)) }));
  // 受け付けなかった理由。手順書の題と番号を、変更の一覧と同じに書く。Claude へ送る時（forClaude）は、この文のまま使う
  function rejectedOf(entry, { rejected, reasons, request }, forClaude = false) {
    const { before, after } = (request && request.numbers) || { before: [], after: [] };
    const now = { before, after: [window.CLMChanges.numbered(lists()), ...after], say: window.CLMChanges.sayWith((cid, title) => whereText(entry, cid, title), { forClaude }) };
    return rejected.map((text) => (reasons && reasons.has(text) ? window.CLMOps.reasonText(reasons.get(text), now) : text));
  }
  // 結果を entry に入れる。手順書を変更していない時（失敗・中止・反映しない・すべての操作を受け付けなかった時）は、false を返す（もう一度依頼できるようにする）
  function settle(entry, r) {
    entry.waitedMs = r.waitedMs;
    if (r.noDuplicates && r.ended === 'nothing') { entry.message = window.CLMJob.TEXT.noDuplicates; return true; }
    entry.rejected = rejectedOf(entry, r).map(window.CLMResultText.rejection);
    if (r.ended !== 'cancelled') entry.cannot = r.cannot.map((x) => Object.assign({ asked: false }, x));
    entry.result = r;
    entry.notes = notesOf(entry, r);
    if (r.outside) entry.outside = Object.assign({ asked: false, outside: r.outside.kind === 'outside', first: r.ended !== 'applied' }, outsideOf(entry, r));
    if (r.ended === 'cancelled' || r.ended === 'failed') {
      entry.isError = true;
      entry.message = r.ended === 'cancelled' ? TEXT.cancelled : `${TEXT.unchanged}${errorOf(r.error).split(TEXT.unchanged).join('')}`; // 低い画面でも、変更していない事を先に読めるようにする
      if (r.place) entry.message = `${TEXT.unchanged}${r.place}${r.ended === 'cancelled' ? '' : `\n${errorOf(r.error).split(TEXT.unchanged).join('')}`}`; // 登録した指示: 何番目までかを、理由の先に書く
      return false;
    }
    if (r.ended === 'discarded') { entry.message = TEXT.discarded; return false; }
    const n = r.count; // 確認のカードと同じ数え方の件数
    entry.notice = r.outside && r.ended === 'nothing' ? TEXT.unchanged : window.CLMResultText.notice(r);
    entry.summary = window.CLMResultText.summary(r);
    entry.missed = window.CLMResultText.missed(r);
    entry.incomplete = window.CLMResultText.incomplete(r);
    if (r.partial) entry.alert = [r.where || (n ? TEXT.partial : ''), r.error ? errorOf(r.error) : ''].filter(Boolean).join('\n'); // どこまで済んだかを先に、理由を後に書く
    entry.failures = r.missed;
    if (r.wider) entry.afterShown = () => Promise.resolve().then(() => sendWider(entry, entry.outside, true)); // 前の処理の片付けが終わってから送る
    if (r.ended === 'nothing') return !r.rejected.length && !r.outside && !r.missed.length;
    entry.request = r.request;
    entry.created = r.created.slice();
    entry.listIds = [...new Set(entry.listIds.concat(r.created))];
    if (entry.ranges) entry.rangesAfter = window.CLMRange.follow(entry.ranges, lists(), app().rangeTools.text).ranges;
    renumber(entry);
    markChanged(entry);
    if (n || r.created.length) setLast(entry);
    return true;
  }
  // 対応できなかった要望を記録する。保存に時間がかかっても結果を確認できるよう、結果を表示した後に行う
  async function recordCannot(entry) {
    if (!entry.cannot.length) return;
    try { await requests.add(entry.cannot.map(({ request, reason, alternative }) => ({ request, reason, alternative })), entry.target); } catch (e) {
      entry.cannotNote = `${TEXT.requestsFailed}${(e && e.text) || ''}`;
      redraw(entry);
    }
  }
  // 名寄せ辞書・Claudeメモリ・対応できなかった要望は、保存フォルダでは 1 つのファイルに入る。同時に保存して片方を失わないよう、1 つずつ保存する
  let lastSave = Promise.resolve();
  function saveRecord(name, record) {
    const saving = lastSave.then(() => window.storageAPI.knowledgeSave(name, record));
    let timer = null;
    const late = new Promise((done) => { timer = setTimeout(done, window.CLMRecords.TIMEOUT_MS); }); // 返事がない保存を待ち続けない
    lastSave = Promise.race([saving.catch(() => {}), late]).then(() => clearTimeout(timer));
    return saving;
  }
  const openRequests = () => { if (!app().overlayOpen()) requests.open(); };

  // ---- 指示を送る --------------------------------------------------------------------
  const TARGET_LABEL = { current: 'この手順書', all: 'すべての手順書', new: '新しい手順書を作る（既存の手順書は変更しない）', range: '選んだ範囲（変更できるのは、範囲の中だけ）' };
  function rangeScope(ranges) {
    const { checklistIds, stepIds } = window.CLMRange.scope(ranges, lists());
    return { target: 'range', checklistId: checklistIds.length === 1 ? checklistIds[0] : null, checklistIds, selectedStepIds: stepIds, shownStepId: null, label: TARGET_LABEL.range, count: ranges.length };
  }
  function currentScope(target, ranges) {
    if (target === 'range') return Object.assign(rangeScope(ranges), { seenStepId: pointed().shown }); // 送った時に表示していた手順。対象を変えて送る時に、「この手順」の場所として渡す
    const { selected, shown } = pointed();
    const here = target === 'current';
    return { target, checklistId: here ? st.listId : null, checklistIds: here ? [st.listId] : target === 'new' ? [] : undefined,
      selectedStepIds: here ? selected : [], shownStepId: here ? shown : null, label: TARGET_LABEL[target] };
  }
  // 今の「対象」で編集する手順書か（「すべての手順書」と「新しい手順書を作る」の時は、どれも手本にできる）
  function editing(id) {
    if (revising()) { const { scope, created } = st.last; return scope.target !== 'all' && (scope.checklistIds || []).concat(created).includes(id); }
    const target = view.target.value;
    if (target === 'range') return window.CLMRange.scope(features.flatMap((x) => (x.ranges ? x.ranges() : [])), lists()).checklistIds.includes(id);
    return target === 'current' && id === st.listId;
  }
  // Claude に中身を見せる画像（2.2）
  function imagesFor(scope, text, ranges = []) {
    const wants = scope.target !== 'new' && window.CLMProtocol.aboutImages(text);
    const circled = window.CLMRange.scope(ranges, lists()).imageIds; // 囲んだ画像は、指示の言葉に関係なく見せる
    if (scope.target === 'range') { // 変更できない画像まで集めない
      const near = wants ? ranges.flatMap((r) => imageIdsOf(window.CLMRange.listOf(r, lists()), [r.stepId])) : [];
      return { wantsImages: false, imageIds: [...new Set(circled.concat(near))] };
    }
    if (circled.length) return { wantsImages: wants, imageIds: [...new Set(circled.concat(scope.selectedStepIds.length ? imageIdsOf(scope.checklistId, scope.selectedStepIds) : []))] };
    if (scope.selectedStepIds.length) return { wantsImages: wants, imageIds: imageIdsOf(scope.checklistId, scope.selectedStepIds) };
    const one = wants && scope.shownStepId && THIS_WORDS.test(text) ? imageIdsOf(scope.checklistId, [scope.shownStepId]) : [];
    return { wantsImages: wants, imageIds: one };
  }
  // 「交通費」の選んだ範囲（2 か所）
  const rangeTitle = ({ checklistIds, count }) => `${act.lists(checklistIds).map((c) => `「${nameOfList({ titles: [] }, c.title)}」`).join('')}の選んだ範囲（${count} か所）`;
  const titleOf = (scope) => (scope.target === 'current' ? (act.lists([scope.checklistId])[0] || {}).title || '無題' : scope.target === 'range' ? rangeTitle(scope) : scope.target === 'all' ? 'すべての手順書' : '新しい手順書');
  // 入力欄を空にして送る。手順書を変更できなかった時は、入力した内容を戻す
  async function submit(entry, req, typed, busy = TEXT.busy) {
    view.instr.value = '';
    app().drafts?.typed(view.instr); // 控えも消す
    attach.set([]);
    markChanged(null);
    let ok = false;
    await process(entry, busy, async () => { ok = await req(); });
    if (ok || (entry.result && entry.result.wider)) return; // 対象を変えて送る時は、続けて送る依頼が、入力した内容を持つ
    if (view.instr.value.trim() || attach.list().length) return; // 次の指示を入力している時は、混ぜない
    view.instr.value = typed.text;
    app().drafts?.typed(view.instr);
    attach.set(typed.files);
  }
  // checked: 手本の確かめを済ませた（［このまま送る］）
  async function sendRequest({ checked = false } = {}) {
    const text = view.instr.value.trim();
    const target = view.target.value;
    const files = attach.list();
    const dedupe = view.dedupe.checked && !['new', 'range'].includes(target);
    const extra = features.map((x) => (x.request ? x.request() : null)).filter(Boolean);
    if (!text && extra.some((x) => x.needsText)) return refuse(TEXT.empty);
    if (!text && !dedupe) return refuse(['new', 'range'].includes(target) ? TEXT.empty : TEXT.emptyDedupe);
    if (!text && files.length) return refuse(TEXT.emptyAttach);
    const stop = extra.find((x) => x.refuse);
    if (stop) return refuse(stop.refuse);
    const ranges = extra.flatMap((x) => x.ranges || []);
    const instruction = text || DEDUPE_ONLY;
    const scope = currentScope(target, ranges);
    const example = chosenExample(scope);
    if (!checked && mentions([text]) && !usable(example)) return askExample(gapText(example, true), () => sendRequest({ checked: true }));
    const entry = addEntry({ title: text || '重複した画像と説明を整理する', target: titleOf(scope), files: files.map((a) => a.name), instruction, scope, ranges, attachments: files, listIds: scope.checklistIds || lists().map((c) => c.id),
      example, asked: { texts: text ? [text] : [], target, selected: scope.selectedStepIds.length } });
    entry.sent = { text, files, req: Object.assign({ scope, instruction, attachments: files, dedupe, dedupeOnly: !text, learn: !!text, ranges, flow: Object.assign({}, ...extra.map((x) => x.flow)) }, imagesFor(scope, text, ranges)), done(r, to) {
      if (r.ended === 'applied') extra.forEach((x) => { if (x.applied) x.applied(); });
      const ok = settle(to, r);
      if (ok && !r.partial) {
        if (dedupe) view.dedupe.checked = false; // 整理は済んだため、次の指示では行わない
        features.forEach((x) => { if (x.done) x.done(); });
      }
      return ok;
    } };
    return submit(entry, async () => entry.sent.done(await runJob(entry, entry.sent.req), entry), { text, files }, (extra.find((x) => x.busy) || {}).busy);
  }
  function askExample(text, go) {
    showMsg('');
    openGate(text, { still: () => mentions([view.instr.value]) && !(revising() ? usable(reviseExample(st.last, st.last.scope)) : chosen()), pick: pickExample, go });
  }
  // 続けて送る依頼の範囲。前の依頼で付けた図形は、直せるようにする
  const afterOnly = (only) => (only ? Object.assign({}, only, { own: false }) : only);
  // 前回と同じ対象。前回の依頼で作った手順書も含める
  function scopeAfter(last, ranges) {
    const prev = last.scope;
    if (prev.target === 'range') return rangeScope(ranges);
    const all = prev.target === 'all';
    if (prev.target === 'new' && !last.created.length) return prev;
    return Object.assign({}, prev, { target: all ? 'all' : 'current', checklistIds: all ? undefined : (prev.checklistIds || []).concat(last.created),
      checklistId: prev.checklistId || last.created[0] || null, label: prev.target === 'new' ? '前回の依頼で作った手順書' : prev.label });
  }
  // 前回の指示で選んだ範囲の、今の範囲。変更できる所を範囲の中に限った指示で、範囲を決められない時は null
  function rangesAfter(last) {
    if (!last.ranges || !last.ranges.length) return [];
    const { ranges, failed } = window.CLMRange.follow(last.ranges, lists(), app().rangeTools.text, last.rangesAfter || []);
    return last.scope.target === 'range' && (failed || !ranges.length) ? null : ranges;
  }
  // 続けて送る依頼に表示する対象。前回の依頼で手順書を作った時は、その題にする
  const targetAfter = (last, scope) => (scope.target === 'range' || (last.scope.target === 'new' && scope.target !== 'new') ? titleOf(scope) : last.target);
  // 修正指示（12.5・spec-ai-panel.md 7 章）: 前回の変更を適用した後の手順書に、修正指示を新しい依頼として送る
  async function sendRevise({ checked = false } = {}) {
    const bad = D().claudeRevise.checkInstruction(view.instr.value);
    if (bad) return refuse(bad);
    const last = st.last;
    const text = view.instr.value.trim();
    const more = attach.list();
    const files = last.attachments.concat(more);
    const ranges = rangesAfter(last);
    if (!ranges) return refuse(TEXT.rangeMoved);
    const scope = scopeAfter(last, ranges);
    const example = reviseExample(last, scope);
    if (!checked && mentions([text]) && !usable(example)) return askExample(gapText(example, st.picking), () => sendRevise({ checked: true }));
    const labelsOf = (undone, part) => window.CLMJob.appliedText(unitsOf(last, undone).flatMap((u) => u.labels), Math.floor(maxPromptBytes / part));
    const fence = (mark, name, text) => window.CLMProtocol.fence(mark, name, text);
    const revise = (mark) => [
      '上の「利用者の指示」は、前回の依頼の結果への修正指示です。前回の指示をもう一度行わず、修正指示にあることだけを変更してください。'
        + '修正指示と上の決まりが矛盾する時は、返事の形の範囲で、修正指示を優先してください。',
      '前回の利用者の指示:', last.instruction,
      '前回の依頼で適用した変更（下の「手順書」は、適用した後の内容です）:', fence(mark, '前回の変更', labelsOf(false, 8) || '（なし）'),
      ...(unitsOf(last, true).length ? ['前回の依頼で適用した後に、利用者が元に戻した変更（修正指示にない限り、もう一度適用しないでください）:', fence(mark, '元に戻した変更', labelsOf(true, 16))] : []),
      ...(last.rejected.length || last.failures.length ? ['前回の依頼で、アプリが受け付けなかった操作と理由:', fence(mark, '受け付けなかった操作', window.CLMJob.appliedText(last.failures.concat(rejectedOf(last, last.result, true)), Math.floor(maxPromptBytes / 16)))] : []),
    ].join('\n');
    const entry = addEntry({ title: text, target: targetAfter(last, scope), step: last.step, files: more.map((a) => a.name), instruction: `${last.instruction}\n修正指示: ${text}`, scope, ranges, attachments: files, listIds: last.listIds,
      example, asked: last.asked && Object.assign({}, last.asked, { texts: (last.asked.base || last.asked.texts).concat(text), base: undefined }) });
    const req = Object.assign({ scope, instruction: text, texts: [last.instruction], attachments: files, only: afterOnly(last.only), ranges, revise, reportRule: REPORT_RULE, learn: true }, imagesFor(scope, `${text}\n${last.instruction}`, ranges));
    const done = (r, entry) => {
      const ok = settle(entry, r);
      const bad = entry.alert || (entry.isError || r.ended === 'discarded' ? entry.message : '');
      const refused = r.ended === 'nothing' && (r.outside || r.rejected.length) && !(r.reviseReport || []).length; // 理由は、結果の先頭か「受け付けなかった操作」に書いてある
      if (r.ended !== 'cancelled' && !refused) {
        entry.report = D().claudeRevise.reportOf({ instruction: text, answer: { reviseReport: r.reviseReport || [] }, changed: r.changes.length > 0, error: bad || undefined, rejected: [] });
        if (bad) { entry.message = ''; entry.alert = ''; } else if (entry.incomplete && !entry.report.notice) entry.report.notice = TEXT.reportDraft;
      }
      entry.only = afterOnly(last.only);
      return ok;
    };
    entry.sent = { text, files: more, req, done };
    return submit(entry, async () => done(await runJob(entry, req), entry), { text, files: more });
  }
  // ---- 選んだ範囲の外の変更が必要な指示を、対象を変えて送る（docs/design-ai-editing.md 6 章） ---------------------
  // item: 範囲の外の変更を断った結果（entry.outside）か、対応できなかった要望。Claude が印（outside）を付けていない時は、理由の文で見分ける
  const needsWider = (entry, item) => !!entry.scope && entry.scope.target === 'range' && (item.outside === true || /範囲/.test(item.reason || ''));
  const widerIds = (from) => window.CLMRange.scope(from.ranges, lists()).checklistIds.filter((id) => act.lists([id]).length);
  // 続けて送る手順書か手順がなくなって、送れない時の文。送れる時は ''
  function missing({ scope, ranges, names }) {
    if (!scope || !['range', 'current'].includes(scope.target)) return '';
    const ids = (scope.checklistIds || []).filter(Boolean);
    const [here, gone] = [true, false].map((yes) => ids.filter((id) => !!act.lists([id]).length === yes));
    if (scope.target === 'range' ? ranges.some((r) => window.CLMRange.stepIn(lists(), r.stepId, r.checklistId)) : here.length || !ids.length) return '';
    return here.length ? '選んだ手順がないため、送れません。' : `手順書${gone.map((id) => `「${names.get(id) || '無題'}」`).join('')}がないため、送れません。`;
  }
  // 変えた後の対象の名前。範囲が 2 冊以上にある時は、すべての手順書にする
  function widerName(from) {
    const ids = from.scope && from.scope.target === 'range' ? widerIds(from) : [];
    if (ids.length > 1) return 'すべての手順書';
    return !ids.length || ids[0] === st.listId ? 'この手順書' : nameOfList(from, (act.lists(ids)[0] || {}).title);
  }
  const widerLabel = (from) => `対象を「${widerName(from)}」に変えて依頼`;
  // 変えた後の依頼。範囲は、変更できる所の制限ではなく、指示の「ここ」の場所として渡す
  function widen(from) {
    const now = from.rangesAfter || from.ranges;
    const ranges = window.CLMRange.check(now, lists()).filter((x) => x.ok).map((x) => x.range);
    const ids = widerIds(from);
    const all = ids.length > 1;
    // 選んだ文や画像が変わった範囲は、手順の番号と欄で渡す
    const lost = from.ranges.filter((r) => !ranges.some((x) => x.id === r.id)).map((r) => ({ r, f: window.CLMRange.stepIn(lists(), r.stepId, r.checklistId) })).filter((x) => x.f).map(({ r, f }) => {
      const image = r.kind === 'image';
      const at = `${all ? `「${nameOfList(from, f.checklist.title)}」の` : ''}${f.checklist.type === 'todo' ? '項目' : '手順'} ${f.no}${image ? ((f.item.images || [])[r.index] ? ` の画像 ${r.index + 1}` : '') : ` の${window.CLMRange.FIELD_LABEL[r.field]}`}`;
      return { image, at, imageId: image && (f.item.images || [])[r.index] ? `${r.stepId}#${r.index}` : null, line: `- ${at}${image ? '' : `（選んだ時の文:「${r.quote}」）`}` };
    });
    const places = [...new Set(lost.map((x) => x.at))].join('、');
    const what = lost.every((x) => x.image) ? '囲んだ画像' : lost.some((x) => x.image) ? '選んだ文と画像' : '選んだ文';
    const seen = !all && window.CLMRange.stepIn(lists(), from.scope.seenStepId);
    const scope = { target: all ? 'all' : 'current', checklistId: all ? null : ids[0], checklistIds: all ? undefined : ids, selectedStepIds: [], shownStepId: seen && seen.checklist.id === ids[0] ? seen.item.id : null, label: TARGET_LABEL[all ? 'all' : 'current'] };
    return { imageIds: lost.map((x) => x.imageId).filter(Boolean), lines: lost.length ? [`\n${TEXT.widerPlaces}`, ...lost.map((x) => x.line)].join('\n') : '', sentNote: lost.length ? `${what}が変わったため、${places}として送りました。` : '',
      scope, ranges, target: `${titleOf(scope)}（「選んだ範囲」から変更）`, listIds: all ? lists().map((c) => c.id) : ids };
  }
  const withImages = (given, more) => Object.assign(given, { imageIds: [...new Set((given.imageIds || []).concat(more))] });
  // ボタンを表示した後に手順書がなくなった時は、送らずに理由を書く
  function refuseMissing(from) {
    showMsg(missing(from), true);
    redraw(from);
    return undefined;
  }
  // 同じ指示を、対象を変えて送る。asked: 確認のカードで選んだ時（入力欄は、もう空にしてある）
  function sendWider(from, item, asked = false) {
    if (st.busy || item.asked) return undefined;
    if (missing(from)) return refuseMissing(from);
    const { scope, ranges, target, listIds, lines, sentNote, imageIds } = widen(from);
    const { text, files, req, done } = from.sent;
    const already = from.request && from.request.units.length;
    // 消した文を、ほかの欄や手順に書けるように、変える前の文も渡す
    const more = already ? [`\n${TEXT.widerRest}`, TEXT.widerQuotes, ...from.ranges.filter((r) => r.kind === 'text').map((r) => `「${r.quote}」`)].join('\n') : '';
    const entry = addEntry({ title: from.title, target, step: from.step, files: files.map((a) => a.name), instruction: from.instruction, scope, ranges, only: from.only, attachments: from.attachments || [], listIds, sentNote,
      example: exampleFor(from.example, scope), asked: from.asked && Object.assign({}, from.asked, { target: scope.target, selected: 0 }) });
    entry.sent = { text, files, done, req: Object.assign({}, req, { scope, ranges, instruction: `${req.instruction}${lines}${more}` }, withImages(imagesFor(scope, req.instruction, ranges), imageIds)) };
    item.asked = true;
    redraw(from);
    const work = async () => {
      let ok = false;
      try { ok = done(await runJob(entry, entry.sent.req), entry); } finally { if (!ok) { item.asked = false; redraw(from); } }
      return ok;
    };
    // 断られた指示が入力欄に戻っている時は、送った物として空にする。別の文を入力している時は、触らない
    if (text && (view.instr.value.trim() === text || (asked && !view.instr.value.trim()))) return submit(entry, work, { text, files });
    markChanged(null);
    return process(entry, TEXT.busy, work);
  }
  const send = () => { if (st.busy) showMsg(TEXT.later); if (view.sendBtn.disabled) return undefined; return revising() ? sendRevise() : sendRequest(); };

  // ---- 手順別AI編集（5 章）と、手順書点検の修正の依頼（6 章） ------------------------------
  // 対象を限った依頼。入力欄の内容は使わず、変えない
  function sendLimited({ title, target, step, checklistId, stepIds, instruction, only, imageStepIds, done }) {
    if (st.busy) return undefined;
    if (!st.open) setOpen(true);
    const scope = { target: 'current', checklistId, checklistIds: [checklistId], selectedStepIds: stepIds, shownStepId: null, label: TARGET_LABEL.current };
    const entry = addEntry({ title, target: target || stepTarget({ step, titles: lists().map((c) => c.title) }), step: step || null, instruction, scope, only, attachments: [], listIds: [checklistId] });
    markChanged(null);
    return process(entry, TEXT.busy, async () => {
      let ok = false;
      try { ok = settle(entry, await runJob(entry, { scope, instruction, only, imageIds: imageIdsOf(checklistId, imageStepIds) })); } finally { if (done) done(ok); }
    });
  }
  // 登録した指示（基準 9-4）。指示を順番に行い、最後に 1 回だけ反映する。入力欄の内容と添付資料は使わず、変えない
  function sendShortcut(shortcut, { checked = false } = {}) {
    if (st.busy) return undefined;
    app().settleFocus()(); // 入力中の欄を先に保存する
    closeGate();
    const target = window.CLMShortcuts.resolve(shortcut, { checklistId: st.listId, stepId: pointed().shown });
    if (!target.ok) { showMsg(target.reason, true); return undefined; }
    const { only } = target;
    const scope = Object.assign({}, target.scope, { label: TARGET_LABEL.current });
    const example = shortcutExample(shortcut, scope);
    const own = 'example' in shortcut; // 手本も一緒に登録した指示
    if (own && example && example.gone) { showMsg(TEXT.goneExample(example.title), true); return undefined; }
    if (!checked && !usable(example) && (mentions(shortcut.steps) || (own && example))) {
      return openGate(gapText(example, !own), { still: () => true, go: () => sendShortcut(shortcut, { checked: true }), pick: () => { closeGate(); if (own) ask1('editShortcut', shortcut.id); else pickExample(); } });
    }
    return runShortcut(shortcut, { scope, only, example });
  }
  // 残りの指示を続ける。反映した後の手順書に、終わっていない番号の指示から行う。対象と手本は、前と同じにする
  function sendRest(from) {
    const { resume } = from;
    if (st.busy || !resume || resume.asked) return undefined;
    app().settleFocus()();
    const scope = Object.assign({}, from.scope, { checklistIds: from.listIds.slice() });
    if (!act.lists([scope.checklistId]).length || (from.only && !findStep(scope.shownStepId))) { showMsg(`${from.only ? '対象の手順' : '対象の手順書'}が削除されたため、残りの指示を続けられません。`, true); return undefined; }
    const example = exampleFor(from.example, scope);
    if (example && example.gone && !from.example.unused) { showMsg(`手本「${example.title}」の手順書が削除されたため、残りの指示を続けていません。手本を選んで、もう一度指示してください。`, true); return undefined; }
    resume.asked = true;
    redraw(from);
    return runShortcut(resume.shortcut, { scope, only: from.only, example, at: resume, failed: () => { resume.asked = false; redraw(from); } });
  }
  // at: { from（始める番号）, part（その番号の指示を途中まで反映してあるか） }
  function runShortcut(shortcut, { scope, only, example, at = { from: 1, part: false }, failed = () => {} }) {
    const step = only ? scope.shownStepId : null;
    const instruction = shortcut.steps.length > 1 ? shortcut.steps.map((x, i) => `${i + 1}. ${x}`).join('\n') : shortcut.steps[0];
    const entry = addEntry({ title: window.CLMShortcuts.titleText(shortcut, at.from), target: only ? stepTarget({ step, titles: lists().map((c) => c.title) }) : titleOf(scope), step, instruction, scope, only, attachments: [], listIds: scope.checklistIds,
      example, asked: { texts: [], base: shortcut.steps, target: 'current', selected: 0 } });
    markChanged(null);
    return process(entry, TEXT.busy, async () => {
      let ok = false;
      try {
        const r = await runJob(entry, { scope, instruction, only, shortcut, at });
        ok = settle(entry, r);
        if (r.ended === 'applied' && r.next) entry.resume = Object.assign({ shortcut, asked: false }, r.next);
      } finally { if (!ok) failed(); }
    }, { back: view.log }); // 登録した指示を、もう一度続けて押さないように、ボタンへは戻さない
  }
  // 対応できなかった要望を、代わりの方法で依頼する（基準 6-7）。前の依頼と同じ対象で、新しい指示として送る。代わりの方法は Claude の書いた文のため、学習には使わない
  function sendAlternative(from, item) {
    if (st.busy || item.asked) return undefined;
    if (missing(from)) return refuseMissing(from);
    const wide = needsWider(from, item) ? widen(from) : null;
    const ranges = wide ? wide.ranges : rangesAfter(from);
    if (!ranges) { showMsg(TEXT.rangeMoved, true); return undefined; }
    const scope = wide ? wide.scope : scopeAfter(from, ranges);
    const instruction = ['前の指示のうち、対応できなかった要望の代わりに、次の方法で手順書を編集してください。', `代わりの方法: ${item.alternative}`, `対応できなかった要望: ${item.request}`,
      `前の指示（参考。済んでいる変更は繰り返さないでください）: ${from.instruction}`].join('\n') + (wide ? wide.lines : '');
    const entry = addEntry({ title: `代わりの方法で依頼: ${item.alternative}`, target: wide ? wide.target : targetAfter(from, scope), step: from.step, instruction, scope, ranges, only: from.only, attachments: from.attachments || [], listIds: wide ? wide.listIds : from.listIds, sentNote: wide ? wide.sentNote : '', example: exampleFor(from.example, scope) });
    const req = Object.assign({ scope, instruction, texts: [from.instruction], attachments: entry.attachments, only: afterOnly(from.only), ranges }, withImages(imagesFor(scope, item.alternative, ranges), wide ? wide.imageIds : []));
    entry.sent = { text: '', files: [], req, done: (r, to) => settle(to, r) };
    item.asked = true;
    redraw(from);
    markChanged(null);
    return process(entry, TEXT.busy, async () => {
      let ok = false;
      try { ok = settle(entry, await runJob(entry, req)); } finally {
        if (!ok) { item.asked = false; redraw(from); }
      }
    });
  }
  function runTool(button) {
    const row = button.closest('.item');
    const f = row && findStep(row.dataset.item);
    const tool = window.CLMStepEdit.toolOf(button.dataset.claudeTool);
    if (!f || !tool || st.busy) return;
    app().settleFocus();
    const { c, item } = findStep(row.dataset.item);
    const why = tool.needs === 'image' && !limits ? TEXT.noImages : window.CLMStepEdit.unusable(tool, item);
    if (why) { app().showToast(why, { type: 'error' }); return; }
    sendLimited({ title: tool.label, step: item.id, checklistId: c.id, stepIds: [item.id], instruction: tool.instruction,
      only: Object.assign({ steps: [item.id] }, tool.only), imageStepIds: tool.images ? [item.id] : [] });
  }
  function sendFix(review, findings) {
    const list = findings.filter((f) => act.hasStep(f.stepId));
    if (!list.length || st.busy) return;
    const req = window.CLMReview.fixRequest(list);
    list.forEach((f) => { f.asked = true; });
    redraw(review);
    sendLimited({ title: list.length > 1 ? `手順書点検の指摘 ${list.length} 件の修正` : `指摘の修正: ${list[0].problem}`, target: review.target, checklistId: review.listIds[0],
      stepIds: [...new Set(list.map((f) => f.stepId))], instruction: req.instruction, only: req.only, imageStepIds: req.imageStepIds,
      done: (ok) => { if (!ok) { list.forEach((f) => { f.asked = false; }); redraw(review); } } });
  }
  function reviewNotice(r, entry) {
    entry.findings = r.findings;
    entry.notice = r.findings.length ? `${r.findings.length} 件の指摘があります。手順書は変更していません。` : r.error ? '' : '指摘はありませんでした。';
    if (r.checkedImages < r.images) entry.summary = `画像 ${r.images} 枚のうち、点検できたのは ${r.checkedImages} 枚です。`;
    if (!r.error) return;
    entry.isError = true;
    entry.message = isCancelled(r.error) ? TEXT.reviewCancelled : errorOf(r.error);
  }
  async function review() {
    const c = app().currentChecklist();
    if (!c || st.busy) return;
    app().settleFocus();
    if (!itemsOf(c).length) { showMsg(TEXT.noSteps, true); return; }
    const entry = addEntry({ title: '手順書点検', target: c.title || '無題', listIds: [c.id] });
    await process(entry, TEXT.reviewing, async () => {
      const { memory, names } = await loadKnowledge(entry);
      const M = window.CLMMemory;
      entry.rules = M.active(memory, [M.REVIEW]);
      reviewNotice(await window.CLMReview.run({ ask: askText, bridge: app().aiBridge, prepareImages: images.prepare, imageRoom: limits ? limits.maxCount : 0, imageEdge: EDIT_IMAGE_EDGE,
        maxPromptBytes, checklistId: c.id, signal: st.ctrl.signal, rules: M.section(entry.rules, true),
        findWrong: (text) => window.CLMDictionary.find(text, names), plainText: window.CLMOps.htmlToText,
        onProgress: ({ done, total }) => { view.statusText.textContent = total > 1 ? `手順書を ${total} 回に分けて点検しています（${done} 回分が終わりました）` : TEXT.reviewing; } }), entry);
    });
  }

  // ---- 起動 -------------------------------------------------------------------------
  function listenPanel() {
    const p = view.root;
    view.closeBtn.addEventListener('click', () => setOpen(false));
    view.reviewBtn.addEventListener('click', review);
    view.sendBtn.addEventListener('click', send);
    view.stopBtn.addEventListener('click', () => { if (st.ctrl) st.ctrl.abort(); });
    requestsBtn.addEventListener('click', openRequests);
    view.target.addEventListener('change', () => { syncView(); });
    view.revise.addEventListener('change', syncForm);
    view.instr.addEventListener('input', () => { syncDraftNote(); syncGate(); });
    view.gatePick.addEventListener('click', () => { if (st.gate) st.gate.pick(); });
    view.gateGo.addEventListener('click', () => { const g = st.gate; closeGate(); if (g && !st.busy) g.go(); });
    p.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      const enter = e.key === 'Enter' && (e.ctrlKey || e.metaKey);
      if (enter) { e.preventDefault(); if (!e.repeat) send(); } // 押し続けても 1 回だけ
      if (enter || e.altKey) e.stopPropagation(); // 手順の追加・移動のキー操作を働かせない
    });
    const files = (dt) => [...(dt && dt.files) || []];
    const hasFiles = (e) => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
    p.addEventListener('pointerdown', (e) => { st.pressing = e.target; });
    watchLog();
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { st.pressing = null; }, true);
    p.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.stopPropagation(); p.classList.add('is-drag'); });
    p.addEventListener('dragleave', (e) => { if (!p.contains(e.relatedTarget)) p.classList.remove('is-drag'); });
    p.addEventListener('drop', (e) => { p.classList.remove('is-drag'); const f = files(e.dataTransfer); if (!f.length) return; e.preventDefault(); e.stopPropagation(); attach.add(f); });
    p.addEventListener('paste', (e) => { const f = files(e.clipboardData); if (!f.length) return; e.preventDefault(); e.stopPropagation(); attach.add(f); });
  }
  function listenApp() {
    const btn = document.getElementById('tb-claude');
    const sep = document.querySelector('#topbar .tb-claude-sep');
    if (btn) { btn.hidden = false; btn.setAttribute('aria-controls', 'cp-panel'); btn.addEventListener('click', toggle); }
    if (sep) sep.hidden = false;
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && String(e.key).toLowerCase() === 'k') { e.preventDefault(); if (!e.repeat) toggle(); }
    });
    document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-claude-tool]'); if (b && !b.disabled) runTool(b); });
    document.addEventListener('clm:view', syncView);
    window.addEventListener('resize', place);
    new MutationObserver(place).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] }); // 手順一覧の幅の変化
    watchTyping();
  }
  async function setup() {
    if (!app() || view || !window.CLMOps || !D().claudeCall) return;
    sample = await D().claudeCall.getSample();
    if (!sample) return; // Claude を使えない画面では、ボタンを表示しない（5.1）
    limits = await D().claudeCall.imageLimits(sample);
    try {
      const l = typeof sample.limits === 'function' ? await sample.limits() : null;
      if (l && Number.isFinite(l.maxPromptBytes) && l.maxPromptBytes > 0) maxPromptBytes = l.maxPromptBytes;
    } catch (_) { /* 既定の 256KiB で分ける */ }
    const V = window.CLMPanelView;
    V.injectCss();
    images = window.CLMImages.create({ bridge: () => app().aiBridge, limits });
    attach = window.CLMAttachments.create({ el: V.el, limits, onBusy: (on) => { st.reading = on; showMsg(on ? TEXT.reading : ''); syncForm(); } });
    knowledge = window.CLMKnowledge.create({ get: (name) => window.storageAPI.knowledgeGet(name), save: saveRecord });
    knowledgeView = window.CLMKnowledgeView.create({ knowledge, openEditor, redraw });
    knowledge.subscribe(() => { knowledgeView.syncBar(); st.entries.forEach(redraw); });
    knowledge.load().catch(() => { /* 依頼と管理画面の表示の前に読み直し、読めない時はそこで表示する */ });
    requests = window.CLMRequests.create({ get: (name) => window.storageAPI.knowledgeGet(name), save: saveRecord });
    requestsBtn = V.el('button', { class: 'btn', type: 'button', text: '対応できなかった要望', title: 'Claude が対応できなかった要望の記録を表示します' });
    knowledgeView.bar.append(requestsBtn);
    view = V.build(attach, knowledgeView.bar);
    view.dedupe.checked = true;
    features = FEATURES.map((name) => window[name].create({ view, hold, sync: () => { if (features.length) syncView(); }, open: (range, { type } = {}) => { setOpen(true); if (type) view.instr.focus({ preventScroll: true }); }, narrow: () => st.over,
      saveRecord, editing, context: () => ({ checklistId: st.listId || null, stepId: st.listId ? pointed().shown : null, busy: st.busy, revise: revising(), exampleOf: (s) => { const x = usable(shortcutExample(s, { target: 'current', checklistIds: [st.listId] })); return x ? x.title : ''; } }), runShortcut: sendShortcut,
      examples: () => ask1('choices') || [], chosen: () => chosen(), findExample: (id) => act.lists([id])[0] || null }));
    const empty = V.emptyNote();
    view.log.append(empty);
    empty.watch();
    window.CLMFlow.capabilities({ imageLimits: limits, runtime: sample }).then((caps) => empty.show(caps), () => {}); // この画面で頼める事の例を加える
    document.body.appendChild(view.root);
    listenPanel();
    listenApp();
    st.state = app().store.state;
    app().store.subscribe(syncHistory);
    app().setStepTools((item, isTemplate) => window.CLMStepEdit.html(item, isTemplate, busyWhy()));
    syncView();
    const settings = app().store.state.settings || {};
    if (settings.claudePanelOpen) setOpen(true, { save: false });
    app().drafts?.instr(view.instr); // 前の画面で送っていなかった指示内容を戻す
  }

  window.__clmClaudePanel = { setOpen: (on) => setOpen(on), setup }; // 試験とマニュアルの撮影用
  if (window.__clmApp) setup();
  else document.addEventListener('clm:ready', () => setup(), { once: true });
})();
