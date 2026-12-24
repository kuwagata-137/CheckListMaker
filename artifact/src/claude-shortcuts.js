// claude-shortcuts.js — 登録した指示（CLMShortcuts）。記録、指示欄に並べるボタン、登録と編集の窓、続けて行う指示の順番の実行
//
// 仕様: docs/design-ai-editing.md 10 章・10.2・14.10・15 章、docs/spec-v1.3.0.md 4.9（基準 9-3・9-4・9-5）。
// 記録は 1 件 { id, name, target（checklist: 手順書全体、step: 表示中の手順）, steps（指示の文の配列）, example（手本 { id, title }。null は使わない。項目がない古い登録は、押した時に指示欄で選んでいる手本を使う）, updatedAt }。
// 手順書の出力・共有リンク・［元に戻す］の対象にしない。
//
// 関数一覧（画面に依存しない処理）
//   clean(entries)            形の正しい行だけの配列（ボタンを並べる順）
//   check(input, rows)        入力の確かめ { value } か { error, field }（field は name か指示の番号 0〜）
//   initialOf({ texts, target, selected, only, example })  ［この指示を登録］から開いた時の、初めの値 { name, target, steps, note }
//   resolve(shortcut, { checklistId, stepId })    今の画面での対象 { ok, scope, only } か { ok: false, reason }
//   titleText(shortcut)       会話の履歴に表示する、送った指示の文
//   run({ shortcut, from, part, context, flow, jobOf })  指示を順番に行う。from は、始める番号（残りの指示を続ける時）。part は、その番号の指示を途中まで反映してあるか。1 つの下書きに編集し、反映は最後の 1 回だけ
//     flow: CLMFlow.run に渡す物（jobs を除く）。jobOf({ text, n, total }) → その指示の jobs の項目（knowledge・wantsImages など）
//     戻り値: CLMFlow.run の結果に steps（[{ n, text, state（done・part・none）, changes, summary }]）を加えた物。summaries は番号付きにする。途中までを反映した時は、where（どこまで反映したか）と next（続ける時の { from, part }）を加える
//   create({ get(name), save(name, record), examples()（選べる手本 [{ id, title }]）, chosen()（指示欄で選んでいる手本）, findExample(id)（今の手順書。消えた時は null）, now(), timeoutMs }) の戻り値
//     load()・list()・subscribe(fn)
//     add(value)・update(id, value)・remove(id)・move(id, by)  登録する・直す・消す・並べ替える（by は -1 か 1）
//     open({ initial, editId, onSaved, onClose })  登録と編集の窓。initial があれば、登録する欄から始め、登録すると窓を閉じて onSaved を呼ぶ。editId があれば、その指示を直す欄から始める
//     bar({ context(), onRun(shortcut) })  指示欄の「登録した指示」の行 { node, sync() }。context は { checklistId, stepId, busy, revise（修正指示の状態）, exampleOf(shortcut)（使う手本の題。使わない時は ''） }
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-records.js'), require('./claude-job.js'), require('./claude-flow.js'));
  else root.CLMShortcuts = factory(root.CLMRecords, root.CLMJob, root.CLMFlow);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Records, Job, Flow) {
  'use strict';
  const RECORD = 'claude_shortcuts';
  const LIMIT = { entries: 30, name: 30, steps: 5, text: 1000, autoName: 20 };
  const TARGETS = { checklist: '手順書全体', step: '表示中の手順' };
  const STEP_OPS = ['updateStep', 'editImage', 'addImage', 'removeImage', 'moveImage']; // 対象が「表示中の手順」の時に使える操作
  const FULL = `登録できる指示は ${LIMIT.entries} 件までです。使わない指示を削除してから、登録してください。`;
  const FAILED = '保存できませんでした。もう一度押してください。';
  const SAVED = '保存しました。';
  const MORE = '保存しました。保存している間に入力した内容は、まだ保存していません。';
  const UNREAD = '登録した指示を読めませんでした。［もう一度読み込む］を押してください。';
  const NOT_FOUND = 'この指示は、ほかの画面で削除されています。';
  const NO_LIST = '登録した指示は、手順書を開くと使えます。';
  const NO_STEP = '対象が「表示中の手順」の指示は、手順を 1 件だけ表示している時に使えます。';
  const NO_EXAMPLE = '手本の手順書が削除されています。「手本」を選び直してください。';
  const MENTION = /手本/; // 手本を使う指示とみなす語
  const str = (v) => (typeof v === 'string' ? v : '');
  const number = (n) => n.toLocaleString('ja-JP');
  const fold = (v) => str(v).normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const oneLine = (v) => str(v).replace(/\s+/g, ' ').trim();
  let seq = 0;

  // ---- 記録 ---------------------------------------------------------------------------
  // 手本の項目。ない時（古い登録）は、ないまま残す
  function exampleIn(e) {
    if (e.example === null) return { example: null };
    const id = str(e.example && e.example.id).trim();
    return id && id.length <= 200 ? { example: { id, title: str(e.example.title).trim().slice(0, 200) } } : {};
  }
  function clean(entries) {
    const seen = new Set();
    const out = [];
    for (const e of Array.isArray(entries) ? entries : []) {
      const id = str(e && e.id).trim();
      const steps = (e && Array.isArray(e.steps) ? e.steps : []).map((x) => str(x).trim().slice(0, LIMIT.text)).filter(Boolean).slice(0, LIMIT.steps);
      const name = oneLine(e && e.name).slice(0, LIMIT.name);
      if (!id || id.length > 60 || seen.has(id) || !steps.length || !name) continue;
      seen.add(id);
      out.push(Object.assign({ id, name, target: e.target === 'step' ? 'step' : 'checklist', steps, updatedAt: str(e.updatedAt).slice(0, 40) }, exampleIn(e)));
    }
    return out;
  }
  // rows は、ほかに登録した指示（同じ名前を断るため）
  function check({ name, target, steps, example }, rows = []) {
    const list = (Array.isArray(steps) ? steps : []).map((x) => str(x).trim());
    const filled = list.filter(Boolean);
    if (!filled.length) return { error: '指示 1 を入力してください。', field: 0 };
    const long = list.findIndex((x) => x.length > LIMIT.text);
    if (long >= 0) return { error: `指示 ${long + 1} は ${number(LIMIT.text)} 字までです（今は ${number(list[long].length)} 字）。`, field: long };
    if (filled.length > LIMIT.steps) return { error: `続けて行う指示は ${LIMIT.steps} つまでです。`, field: LIMIT.steps };
    const label = oneLine(name) || oneLine(filled[0]).slice(0, LIMIT.autoName);
    if (label.length > LIMIT.name) return { error: `ボタンの名前は ${LIMIT.name} 字までです（今は ${label.length} 字）。`, field: 'name' };
    if (rows.some((r) => fold(r.name) === fold(label))) return { error: `「${label}」という名前の指示は、登録されています。別の名前にしてください。`, field: 'name' };
    return { value: Object.assign({ name: label, target: target === 'step' ? 'step' : 'checklist', steps: filled }, exampleIn({ example })) };
  }

  function initialOf({ texts = [], target = 'current', selected = 0, only = null, example } = {}) {
    const all = texts.map((x) => str(x).trim()).filter(Boolean);
    const steps = all.length > LIMIT.steps ? all.slice(0, LIMIT.steps - 1).concat(all.slice(LIMIT.steps - 1).join('\n')) : all;
    const was = target === 'all' ? '「すべての手順書」' : target === 'range' ? '「選んだ範囲」' : target === 'new' ? '「新しい手順書を作る」' : selected > 0 && !only ? '選択中の手順だけ' : '';
    return { name: '', target: only ? 'step' : 'checklist', steps: steps.length ? steps : [''], example: example ? { id: example.id, title: example.title } : null, note: was ? `この指示の対象は、${was}でした。登録した指示は、押した時に開いている手順書を編集します。` : '' };
  }

  // ---- 対象 ---------------------------------------------------------------------------
  function resolve(shortcut, { checklistId = null, stepId = null } = {}) {
    if (!checklistId) return { ok: false, reason: NO_LIST };
    const one = shortcut.target === 'step';
    if (one && !stepId) return { ok: false, reason: NO_STEP };
    return { ok: true, scope: { target: 'current', checklistId, checklistIds: [checklistId], selectedStepIds: one ? [stepId] : [], shownStepId: stepId, label: 'この手順書' },
      only: one ? { ops: STEP_OPS.slice(), steps: [stepId] } : null };
  }
  const numbered = (list) => list.map((x, i) => `${i + 1}. ${x}`).join('\n');
  const titleText = (s, from = 1) => `${s.name}${from > 1 ? `（${from} 番目から）` : ''}\n${s.steps.length > 1 ? s.steps.map((x, i) => `${i + 1}. ${x}`).slice(from - 1).join('\n') : s.steps[0]}`;

  // ---- 順番の実行 -----------------------------------------------------------------------
  // CLMFlow.run は、jobs を前から 1 つずつ行い、最後に 1 回だけ、確認と反映をする。ここでは、何番目かの表示、前の指示の結果の引き継ぎ、途中で終わった時の説明を加える
  async function run({ shortcut, from = 1, part = false, context, flow, jobOf = () => ({}) }) {
    const total = shortcut.steps.length;
    const target = resolve(shortcut, context);
    if (!target.ok) throw Records.failure('no_target', target.reason);
    const steps = shortcut.steps.map((text, i) => ({ n: i + 1, text, state: 'none', changes: 0, summary: '' }));
    const said = []; // Claude の返事の要約 { n, summary }。結果の summaries と、この順に合わせる
    const made = []; // 前の指示で作った手順書
    const early = []; // 指示の間に取り込んだ、利用者の編集で反映できなくなった変更
    let at = 0; // 処理中の指示の番号。すべて終わった後は 0
    let draft = null;
    let pictures = [];
    const { checklistId, shownStepId: stepId } = target.scope;

    const stepNow = async () => {
      const full = await (draft || flow.bridge).getMany([checklistId], target.only ? { stepIds: [stepId] } : undefined);
      const list = ((full && full.checklists) || []).find((c) => c.id === checklistId);
      return { list, step: target.only && list ? (list.sections || []).flatMap((s) => s.steps || []).find((x) => x.id === stepId) || null : null };
    };
    const lookAgain = async () => { const { step } = await stepNow(); pictures = step ? (step.images || []).map((x) => x.id) : []; };
    if (target.only) await lookAgain();

    const bridge = Object.assign({}, flow.bridge, {
      openDraft(o) {
        const real = flow.bridge.openDraft(o);
        draft = Object.assign({}, real, {
          async apply(...a) {
            const r = await real.apply(...a);
            if (at) steps[at - 1].changes += r.changes.length;
            made.push(...(r.created || []));
            if (target.only) await lookAgain();
            return r;
          },
          rebase() { const r = real.rebase(); return Object.assign({}, r, { dropped: early.splice(0).concat((r && r.dropped) || []) }); },
        });
        return draft;
      },
    });
    // 前の指示の結果は、下書きの手順書として次の指示に渡る。前の指示の文も添える（「付けた枠を青に」のような指示のため）
    const chain = (n) => (total < 2 ? '' : ['# 続けて行う指示', `利用者は、${total} つの指示を順番に行うように登録しています。今は ${n} 番目です。今の指示だけを行ってください。`,
      n > 1 ? `前の指示の結果は、上の「手順書」に入っています。前の指示をもう一度行わず、前の指示で変えた所を、今の指示に関係なく元に戻さないでください。\n前の指示:\n${numbered(shortcut.steps.slice(0, n - 1).map(oneLine))}` : '',
      n === from && part ? '今の指示も、途中まで行った結果が「手順書」に入っています。済んでいる変更は繰り返さず、残りだけを行ってください。' : ''].filter(Boolean).join('\n'));
    const jobs = shortcut.steps.map((text, i) => () => {
      const extra = jobOf({ text, n: i + 1, total }) || {};
      return Object.assign({ attachments: [], attachmentBlobs: [], attachedNames: [] }, extra, { instruction: text, only: target.only,
        scope: Object.assign({}, target.scope, { checklistIds: [...new Set([checklistId, ...made])] }), selectedImages: target.only ? pictures.slice() : [],
        knowledge: [extra.knowledge, chain(i + 1)].filter(Boolean).join('\n\n') });
    });
    const order = { length: total - from + 1, * [Symbol.iterator]() {
      let job = null;
      for (let i = from - 1; i < total; i++) {
        if (i >= from) { steps[i - 1].state = 'done'; const r = draft.rebase(); early.push(...((r && r.dropped) || [])); } // 前の指示の間に、利用者が直した内容を渡す
        at = i + 1;
        steps[i].state = 'part';
        job = jobs[i]();
        yield job;
      }
      steps[total - 1].state = 'done';
      at = 0;
      job.instruction = total > 1 ? numbered(shortcut.steps.slice(from - 1)) : shortcut.steps[0]; // 結果の確認は、すべての指示を見て行う
    } };

    const many = total > 1;
    const before = () => steps.slice(from - 1, Math.max(from - 1, at - 1));
    const changesOf = (list) => list.reduce((sum, x) => sum + x.changes, 0);
    // どこまで済んだか
    function where(failed) {
      if (!many) return '';
      if (!at) return 'すべての指示の編集は終わっています。';
      const now = steps[at - 1].changes;
      return [failed ? `${at} 番目の指示で失敗しました。` : `${at} 番目の指示の途中です。`,
        at > from ? (changesOf(before()) ? `${at - 1} 番目までは編集できています。` : `${at - 1} 番目までは終わっていますが、変更はありません。`) : '',
        now ? `${at} 番目は、${now} 件まで編集できています。` : ''].join('');
    }
    const ui = Object.assign({}, flow.ui, {
      ask: (q) => flow.ui.ask(many && at ? Object.assign({}, q, { question: `${at} 番目の指示について: ${q.question}` }) : q),
      limit: (info) => flow.ui.limit(Object.assign({}, info, { reason: ['選ぶまで、手順書は変わりません。', where(info.kind === 'error'), info.reason].filter(Boolean).join('\n') })),
    });
    const onProgress = (p) => {
      if (!flow.onProgress) return;
      if (!many || !at) { flow.onProgress(p); return; }
      const detail = p.label || [p.rounds > 1 ? `${p.round}/${p.rounds} 回目` : '', changesOf(steps) ? `ここまでに ${changesOf(steps)} 件を編集` : ''].filter(Boolean).join('。');
      const n = at;
      const label = (text) => `${n} / ${total} 番目を処理中${text ? `（${text}）` : ''}`;
      flow.onProgress(Object.assign({}, p, { step: { n, total }, label: label(detail) }, p.write ? { write: () => label(p.write()) } : null)); // write は、待つ間に手順の番号が変わった時に、文を書き直す処理
    };
    const ask = async (prompt, blobs, opts) => {
      const n = at;
      if (n) { // 対象がなくなった時は送らず、できた所までを反映するかどうかを選べるようにする
        const { list, step } = await stepNow();
        if (!list || (target.only && !step)) throw Records.failure('no_target', list ? '対象の手順が削除されました。' : '対象の手順書が削除されました。');
      }
      const r = await flow.ask(prompt, blobs, opts);
      if (n) said.push({ n, summary: Job.parseLines(r && r.text).summary });
      return r;
    };
    const errorText = (e) => (e && e.code === 'no_target' ? e.text : flow.errorText ? flow.errorText(e) : String((e && e.message) || e));
    const limits = Object.assign({}, flow.limits, { time: ((flow.limits && flow.limits.time) || Flow.LIMITS.time) * (total - from + 1) });
    const result = await Flow.run(Object.assign({}, flow, { jobs: order, bridge, ui, ask, onProgress, errorText, limits }));

    if (result.error && result.error.code === 'no_target') result.error = result.error.text;

    // 要約に番号を付ける
    let next = 0;
    for (const s of result.summaries) {
      const i = said.findIndex((x, k) => k >= next && x.summary === s);
      if (i < 0) continue;
      next = i + 1;
      const step = steps[said[i].n - 1];
      step.summary = [step.summary, s].filter(Boolean).join(' ');
    }
    if (many) {
      const tail = { done: '', part: '（途中まで）', none: '（行っていません）' };
      const idle = (s) => s.state === 'none' || (s.state === 'part' && !s.changes && !s.summary); // 始めた後に、1 件も編集できずに終わった指示も、行っていないと書く
      result.summaries = steps.slice(from - 1).map((s) => `${s.n}. ${s.summary || (idle(s) ? oneLine(s.text) : s.changes ? `${s.changes} 件を編集しました。` : '変更はありません。')}${tail[idle(s) ? 'none' : s.state]}`);
      if (result.partial && result.ended === 'applied') {
        const some = at > 0 && steps[at - 1].changes > 0; // 途中まで編集した指示も、反映している
        const parts = [at > 1 ? `${at - 1} 番目まで` : '', some ? `${at} 番目の途中まで` : ''].filter(Boolean);
        result.where = at ? `${total} つの指示のうち、${parts.join('と、')}を反映しました。` : 'すべての指示の編集を反映しました。';
        if (at) result.next = { from: at, part: some || (at === from && part) };
      }
      if (at && result.ended === 'cancelled') result.place = `${at} 番目の指示の途中で止めました。`;
      if (at && result.ended === 'failed') result.place = where(true);
    }
    return Object.assign(result, { steps });
  }

  // ---- 記録と、画面の部品をまとめた物 --------------------------------------------------------
  function create({ get, save, examples = () => [], chosen = () => null, findExample = (id) => examples().find((x) => x.id === id) || null, now = () => new Date().toISOString(), timeoutMs }) {
    const table = Records.createTable({ get, save, now, timeoutMs,
      tables: { shortcuts: { record: RECORD, clean, limit: LIMIT.entries, full: FULL, maxBytes: Records.MAX_BYTES } } });
    const valid = (value, rows) => { const r = check(value, rows); if (r.error) throw Object.assign(Records.failure('invalid', r.error), { field: r.field }); return r.value; };
    const need = (rows, id) => { const i = rows.findIndex((r) => r.id === id); if (i < 0) throw Records.failure('gone', NOT_FOUND); return i; };
    const api = {
      load: table.load,
      examples,
      chosen,
      findExample,
      subscribe: table.subscribe,
      list: () => table.lists.shortcuts,
      add: (value) => table.change('shortcuts', (rows) => {
        seq += 1;
        return rows.concat(Object.assign({ id: `${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 8)}`, updatedAt: now() }, valid(value, rows)));
      }),
      update: (id, value) => table.change('shortcuts', (rows) => {
        need(rows, id);
        const next = valid(value, rows.filter((r) => r.id !== id));
        return rows.map((r) => (r.id === id ? Object.assign({ id, updatedAt: now() }, next) : r));
      }),
      remove: (id) => table.change('shortcuts', (rows) => rows.filter((r) => r.id !== id)),
      move: (id, by) => table.change('shortcuts', (rows) => {
        const i = need(rows, id);
        const next = rows.slice();
        next.splice(Math.max(0, Math.min(rows.length - 1, i + by)), 0, next.splice(i, 1)[0]);
        return next;
      }),
      open: (o) => openDialog(api, o),
      bar: (o) => createBar(api, o),
    };
    return api;
  }

  const CSS = `
  .cs-row { grid-template-columns: minmax(0, 1fr); }
  .cs-row:not(:has(.cs-run)) { grid-template-columns: auto minmax(0, 1fr); align-items: center; } /* 登録がない間は 1 行にし、履歴が空の時の例を見せる */
  .cs-head { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
  .cs-head .cp-label { flex: none; }
  .cs-uses { flex: 1; min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cs-buttons { min-width: 0; padding: 4px; margin: -4px; display: flex; flex-wrap: wrap; gap: 6px; }
  .cs-buttons .btn { padding: 4px 10px; font-size: 0.84rem; background: var(--surface); max-width: 100%; }
  .cs-buttons .cs-run { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cs-buttons.is-wide { max-height: 16vh; overflow-y: auto; }
  .cs-buttons .btn[hidden] { display: none; }
  .modal.cs-dialog { max-width: 680px; }
  .cs-dialog > p { margin: 0 0 10px; }
  .cs-body { overflow: auto; min-height: 90px; flex: 0 1 auto; }
  .cs-form { display: grid; grid-template-columns: 7.2em minmax(0, 1fr); gap: 8px 10px; align-items: start; padding: 2px; }
  .cs-form > label { font-weight: 600; font-size: 0.9rem; padding-top: 8px; }
  .cs-form input, .cs-form select, .cs-form textarea { width: 100%; box-sizing: border-box; font: inherit; color: var(--text); background: var(--bg); border: 1px solid var(--border-strong); border-radius: 8px; padding: 7px 9px; }
  .cs-form textarea { resize: vertical; min-height: 58px; display: block; }
  .cs-form [aria-invalid="true"] { border-color: var(--danger); }
  .cs-small { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
  .cs-small .btn { padding: 3px 9px; font-size: 0.8rem; }
  .cs-more { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-top: 10px; }
  .cs-list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: 8px; }
  .cs-list li { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 4px 12px; padding: 8px 10px 8px 12px; }
  .cs-list li + li { border-top: 1px solid var(--border); }
  .cs-list b, .cs-list p { overflow-wrap: anywhere; }
  .cs-list p { margin: 2px 0 0; }
  .cs-list .cs-small { margin: 0; }
  .cs-list .cs-confirm { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
  .cs-list .cs-confirm p { flex: 1 1 14em; margin: 0; }
  .cs-dialog .cs-said { margin: 8px 0 0; min-height: 1.4em; }
  .cs-dialog .modal-actions { flex: 0 0 auto; flex-wrap: wrap; }
  `;
  function injectCss() {
    if (document.getElementById('cs-style')) return;
    const s = document.createElement('style');
    s.id = 'cs-style';
    s.textContent = CSS;
    document.head.appendChild(s);
  }
  const el = (...a) => window.CLMPanelView.el(...a);
  const button = (label, onclick, attrs) => el('button', Object.assign({ class: 'btn', type: 'button', text: label, onclick }, attrs));

  // ---- 指示欄の「登録した指示」の行 ---------------------------------------------------------
  function createBar(api, { context = () => ({}), onRun = () => {} } = {}) {
    injectCss();
    const box = el('div', { class: 'cs-buttons', role: 'group', 'aria-labelledby': 'cs-label' });
    const note = el('p', { class: 'cp-note', id: 'cs-note', hidden: true });
    const uses = el('p', { class: 'cp-note cs-uses', id: 'cs-uses', hidden: true });
    const node = el('div', { class: 'cp-row cs-row' }, el('div', { class: 'cs-head' }, el('span', { class: 'cp-label', id: 'cs-label', text: '登録した指示' }), uses), box, note);
    const more = button('', () => { wide = !wide; fit(); }, { class: 'btn cs-toggle' });
    const edit = button('登録・編集…', () => api.open({ onClose: sync }), { class: 'btn cs-edit' });
    let wide = false; // すべてのボタンを表示している
    let drawn = null;
    let low = false;
    function sync() {
      const at = context() || {};
      const rows = api.list();
      const key = JSON.stringify(rows);
      if (key !== drawn) {
        drawn = key;
        box.replaceChildren(...rows.map((r) => button(r.name, () => press(r.id), { class: 'btn cs-run', 'data-id': r.id })), more, edit);
      }
      const why = rows.map((r) => resolve(r, at));
      const used = rows.map((r) => (at.exampleOf && at.exampleOf(r)) || '');
      [...box.querySelectorAll('.cs-run')].forEach((b, i) => {
        b.disabled = !!at.busy || !why[i].ok;
        const tip = `${titleText(rows[i])}\n対象: ${TARGETS[rows[i].target]}\n手本: ${used[i] || '使わない'}`;
        if (b.title !== tip) b.title = tip;
      });
      drawUses(rows, used);
      low = !!at.revise; // 修正指示の状態は、ほかの行が少ないため、低い画面でも 2 行まで出す
      const text = (why.find((x) => !x.ok) || {}).reason || '';
      if (note.textContent !== text) note.textContent = text;
      note.hidden = !text;
      fit();
    }
    // 押す前に、使う手本が分かるようにする。使う手本が指示によって違う時は、指示の名前も書く
    function drawUses(rows, used) {
      const titles = [...new Set(used.filter(Boolean))];
      const all = titles.length === 1 && used.every(Boolean);
      const text = !titles.length ? '' : `手本: ${titles.map((t) => `${t} を使います${all ? '' : `（${rows.filter((_, i) => used[i] === t).map((r) => r.name).join('・')}）`}`).join('、')}`;
      if (uses.textContent !== text) { uses.textContent = text; uses.title = text; }
      uses.hidden = !text;
    }
    // 2 行（低い画面では 1 行）に入らないボタンをたたみ、件数を付けた［ほか ○ 件を表示］で開く
    function fit() {
      const focused = document.activeElement; // 数える間に隠すと、選択（フォーカス）が外れるため、戻す
      place();
      if (box.contains(focused) && document.activeElement !== focused) (focused.hidden ? more : focused).focus();
    }
    function place() {
      const all = [...box.querySelectorAll('.cs-run')];
      all.forEach((b) => { b.hidden = false; });
      more.hidden = true;
      box.classList.remove('is-wide');
      const lines = () => new Set([...box.children].filter((b) => !b.hidden).map((b) => b.offsetTop)).size;
      const max = window.innerHeight < 800 && !low ? 1 : 2;
      if (lines() <= max) return;
      more.hidden = false;
      more.setAttribute('aria-expanded', String(wide));
      if (wide) { // 指示内容の欄と［Claudeに送る］が画面から出ないよう、高さを限り、中で送る。［ボタンをたたむ］は先頭に置く
        more.textContent = 'ボタンをたたむ';
        if (box.firstChild !== more) box.prepend(more);
        box.classList.add('is-wide');
        return;
      }
      if (more.nextSibling !== edit) box.insertBefore(more, edit);
      for (let i = all.length - 1; i > 0; i--) { // 1 つ目のボタンは、いつも表示する
        all[i].hidden = true;
        more.textContent = `ほか ${all.length - i} 件を表示`;
        if (lines() <= max) return;
      }
      if (all.length < 2) more.hidden = true;
    }
    function press(id) {
      const s = api.list().find((r) => r.id === id);
      const at = context() || {};
      if (!s || at.busy || !resolve(s, at).ok) { sync(); return; }
      onRun(s);
    }
    api.subscribe(sync);
    if (typeof ResizeObserver === 'function') { let w = 0; new ResizeObserver(() => { if (box.clientWidth !== w) { w = box.clientWidth; fit(); } }).observe(box); }
    window.addEventListener('resize', fit);
    sync();
    return { node, sync };
  }

  // ---- 登録と編集の窓 ---------------------------------------------------------------------
  function openDialog(api, { initial = null, editId = null, onSaved = () => {}, onClose = () => {} } = {}) {
    if (document.querySelector('.cs-dialog')) return Promise.resolve(); // 同じ窓を重ねない
    injectCss();
    const back = document.activeElement;
    const title = el('h3', { id: 'cs-title', tabindex: '-1' });
    const lead = el('p');
    const body = el('div', { class: 'cs-body' });
    const said = el('p', { class: 'cp-note cs-said', role: 'status' });
    const msg = el('p', { class: 'cp-errors', role: 'alert', hidden: true });
    const acts = el('div', { class: 'modal-actions' });
    const fail = (t) => { msg.textContent = t; msg.hidden = !t; };
    let busy = false;
    let form = null; // 入力中の内容 { id（直す時）, target, note, name・areas（入力欄）, first（開いた時か、保存した時の内容）, kept（保存した後も、開いたままにした）, leave（［キャンセル］） }
    let asking = null; // 削除してよいかを確かめている指示の ID

    async function change(work, done) {
      if (busy) return false;
      busy = true;
      fail('');
      said.textContent = '保存しています…';
      let ok = false;
      try { await work(); ok = true; said.textContent = done; } catch (e) { said.textContent = ''; fail((e && e.text) || FAILED); mark(e && e.field, false); }
      busy = false;
      return ok;
    }

    // 描き直しで入力先がなくなった時だけ、同じ指示の行か、窓の見出しへ移す。ボタンへ移すと、続けて押した Enter で、窓が閉じるか、次の指示も消える。［上へ移動］［下へ移動］だけは、続けて押せるように、同じボタンへ戻す
    function keep(id, label) {
      const a = document.activeElement;
      if (overlay.contains(a) && !a.disabled) return;
      const row = id && [...body.querySelectorAll('li')].find((x) => x.dataset.id === id);
      const same = label && row && [...row.querySelectorAll('button')].find((b) => b.textContent === label && !b.disabled);
      (same || row || title).focus();
    }

    // -- 一覧 --
    function showList(focusId, label) {
      form = null;
      title.textContent = '登録した指示';
      lead.textContent = '指示欄のボタンは、この順に並びます。';
      const rows = api.list();
      const small = (text, id, onclick, more) => button(text, onclick, Object.assign({ 'data-id': id, 'aria-label': `「${rows.find((r) => r.id === id).name}」を${text}` }, more));
      const row = (r, i) => el('li', { tabindex: '-1', 'data-id': r.id },
        el('div', null, el('b', { text: r.name }), el('p', { class: 'cp-note', text: `${oneLine(r.steps[0]).slice(0, 60)}${oneLine(r.steps[0]).length > 60 ? '…' : ''}${r.steps.length > 1 ? `　ほか ${r.steps.length - 1} つの指示` : ''}` }), el('p', { class: 'cp-note', text: `対象: ${TARGETS[r.target]}　手本: ${exampleName(r)}` })),
        asking === r.id ? el('div', { class: 'cs-confirm' }, el('p', { text: `「${r.name}」を削除します。元に戻せません。` }), button('削除しない', () => { asking = null; showList(r.id); }),
          button('指示を削除する', () => removeRow(r, i), { class: 'btn danger' }))
          : el('div', { class: 'cs-small' }, small('直す', r.id, () => showForm(r)), small('上へ移動', r.id, () => moveRow(r, -1), { disabled: i === 0 }), small('下へ移動', r.id, () => moveRow(r, 1), { disabled: i === rows.length - 1 }),
            small('削除', r.id, () => { asking = r.id; showList(); body.querySelector('.cs-confirm button').focus(); })));
      body.replaceChildren(rows.length ? el('ul', { class: 'cs-list' }, ...rows.map(row)) : el('p', { class: 'cp-note', text: '登録した指示はありません。' }));
      const full = rows.length >= LIMIT.entries;
      acts.replaceChildren(...(full ? [el('p', { class: 'cp-note', text: FULL })] : []), button('新しい指示を登録', () => showForm(null), { disabled: full }), button('閉じる', close, { class: 'btn primary' }));
      keep(focusId, label);
    }
    async function moveRow(r, by) {
      await change(() => api.move(r.id, by), `「${r.name}」を${by < 0 ? '上' : '下'}へ移動しました。`);
      if (overlay.isConnected) showList(r.id, by < 0 ? '上へ移動' : '下へ移動');
    }
    async function removeRow(r, i) {
      await change(() => api.remove(r.id), `「${r.name}」を削除しました。`);
      asking = null;
      const next = api.list()[Math.min(i, api.list().length - 1)];
      if (overlay.isConnected) showList(next && next.id);
    }

    // -- 登録する欄 --
    const NOW = '\u0000now'; // 手本の項目がない古い登録
    function exampleName(r) {
      if (!('example' in r)) return '押した時に選んでいる手本';
      if (!r.example) return '使わない';
      const c = api.findExample(r.example.id);
      return c ? c.title || '無題' : `${r.example.title}（削除された手順書）`;
    }
    function exampleSelect(start, old) {
      const now = start.example;
      const rows = api.examples().map((x) => [x.id, x.title]);
      if (now && !rows.some(([id]) => id === now.id)) rows.push([now.id, exampleName({ example: now })]); // 手本から外した手順書と、削除された手順書
      const select = el('select', { id: 'cs-example', 'aria-describedby': 'cs-example-note', onchange: () => hint() }, ...[['', '使わない'], ...(old ? [[NOW, '押した時に、指示欄の「手本」で選んでいる手順書']] : []), ...rows].map(([value, text]) => el('option', { value, text })));
      select.value = old ? NOW : now ? now.id : '';
      return select;
    }
    const exampleValue = () => {
      const id = form.example.value;
      if (id === NOW) return undefined;
      return id ? { id, title: (api.findExample(id) || {}).title || form.example.selectedOptions[0].textContent } : null;
    };
    // 手本を使う指示なのに、手本を選んでいない時の知らせ
    function hint() {
      const text = form.example.value === '' && areas().some((x) => MENTION.test(x.value)) ? `指示に「手本」とあります。${api.examples().length ? '使う手本を選んでください。' : '手本は、指示欄の「手本」から登録できます。'}` : '';
      if (form.hint.textContent !== text) form.hint.textContent = text;
      form.hint.hidden = !text;
    }
    // focus: 押したボタンから開いた時だけ、名前の欄へ移す（読み込みの後には移さない）
    function showForm(row, from, focus = true) {
      const start = row || from || { name: '', target: 'checklist', steps: [''], example: api.chosen() };
      asking = null;
      fail('');
      said.textContent = '';
      title.textContent = row ? '登録した指示を直す' : '指示を登録する';
      lead.textContent = '登録した指示は、指示欄のボタンを押すだけで送れます。';
      form = { id: row ? row.id : null, note: str(start.note), areas: start.steps.map(stepArea), kept: false,
        name: el('input', { type: 'text', id: 'cs-name', 'aria-label': 'ボタンの名前', maxlength: String(LIMIT.name), autocomplete: 'off', placeholder: '例: 受付手順の仕上げ（空欄の時は、指示 1 の初めの文字）' }),
        target: el('select', { id: 'cs-target' }, ...Object.entries(TARGETS).map(([value, text]) => el('option', { value, text }))),
        example: exampleSelect(start, !!row && !('example' in row)), hint: el('p', { class: 'cp-note', id: 'cs-example-note', hidden: true }) };
      form.name.value = start.name;
      form.target.value = start.target;
      drawForm();
      form.first = snapshot();
      drawActs();
      if (focus) form.name.focus();
    }
    function drawActs() {
      form.leave = button('キャンセル', () => leave());
      acts.replaceChildren(form.leave, button(form.id ? '保存する' : '登録する', submit, { class: 'btn primary' }));
    }
    // 保存した後も開いている時、保存した内容のままなら［閉じる］か［一覧に戻る］、その後に変えたら［キャンセル］
    function syncEdited() {
      if (!form || !form.kept) return;
      const same = snapshot() === form.first;
      form.leave.textContent = !same ? 'キャンセル' : initial ? '閉じる' : '一覧に戻る';
      if (!same && said.textContent === SAVED) said.textContent = '';
    }
    function stepArea(text) {
      const area = el('textarea', { rows: '2', oninput: () => hint() });
      area.defaultValue = text;
      return area;
    }
    const areas = () => (form ? form.areas : []);
    const read = () => ({ name: form.name.value, target: form.target.value, steps: areas().map((x) => x.value), example: exampleValue() });
    const snapshot = () => JSON.stringify(read());
    function drawForm(focusAt) {
      const n = form.areas.length;
      const swap = (i, k) => (list) => { const a = list.slice(); [a[i], a[k]] = [a[k], a[i]]; return a; };
      const field = (area, i) => { // 欄は作り直さず、並べ替える。打った字の控えと、欄の中の［元に戻す］を失わないため
        area.id = `cs-step-${i}`;
        area.setAttribute('aria-label', `指示 ${i + 1}`);
        const tool = (label, next, at, more) => button(label, () => { form.areas = next(form.areas); drawForm(at); }, Object.assign({ 'aria-label': `指示 ${i + 1} を${label}` }, more));
        return [el('label', { for: `cs-step-${i}`, text: `指示 ${i + 1}` }), el('div', null, area, n > 1 ? el('div', { class: 'cs-small' },
          tool('上へ移動', swap(i, i - 1), i - 1, { disabled: i === 0 }), tool('下へ移動', swap(i, i + 1), i + 1, { disabled: i === n - 1 }), tool('外す', (list) => list.filter((_, k) => k !== i), Math.max(0, i - 1))) : null)];
      };
      const add = button('＋ 続けて行う指示を追加', () => { form.areas = form.areas.concat(stepArea('')); drawForm(n); }, { disabled: n >= LIMIT.steps });
      body.replaceChildren(...(form.note ? [el('p', { class: 'cp-note', text: form.note })] : []),
        el('div', { class: 'cs-form' }, el('label', { for: 'cs-name', text: 'ボタンの名前' }), form.name, el('label', { for: 'cs-target', text: '対象' }), form.target, el('label', { for: 'cs-example', text: '手本' }), el('div', null, form.example, form.hint), ...form.areas.flatMap(field)),
        el('div', { class: 'cs-more' }, add, el('span', { class: 'cp-note', text: n >= LIMIT.steps ? `続けて行う指示は ${LIMIT.steps} つまでです。` : n > 1 ? '上から順に行い、最後にまとめて反映します。' : '' })));
      hint();
      syncEdited();
      const { drafts } = window.__clmApp || {};
      if (drafts) form.areas.filter((x) => x.value !== x.defaultValue).forEach((x) => drafts.typed(x)); // 控えに書く「指示 2」などの番号を、並べ替えた後に合わせる
      if (focusAt !== undefined) { const a = areas()[focusAt]; a.focus(); if (a.scrollIntoView) a.scrollIntoView({ block: 'nearest' }); }
    }
    function mark(field, focus = true) {
      if (!form) return;
      const at = field === 'name' ? form.name : field === 'example' ? form.example : areas()[field];
      for (const x of [form.name, form.example, ...areas()]) x.removeAttribute('aria-invalid');
      if (at) { at.setAttribute('aria-invalid', 'true'); if (focus) at.focus(); }
    }
    async function submit() {
      if (busy) return;
      const { id } = form;
      const now = form;
      const [value, sent] = [read(), snapshot()];
      mark();
      const r = value.example && !api.findExample(value.example.id) ? { error: NO_EXAMPLE, field: 'example' } : check(value, api.list().filter((x) => x.id !== id));
      if (r.error) { fail(r.error); mark(r.field); return; }
      const ok = await change(() => (id ? api.update(id, value) : api.add(value)), `「${r.value.name}」を${id ? '保存' : '登録'}しました。`);
      if (!ok || !overlay.isConnected) return;
      if (form !== now) { if (!form) showList(); return; } // 保存の間に［キャンセル］を押した
      form.id = id || api.list()[api.list().length - 1].id;
      // 保存の間に続けて入力した時と、窓の中の欄に入力先がある時は、欄をそのまま残す（続けて打った文字が失われるため）
      if (snapshot() !== sent || (window.CLMInput.owned() && overlay.contains(document.activeElement))) {
        Object.assign(form, { first: sent, kept: true });
        title.textContent = '登録した指示を直す';
        drawActs();
        said.textContent = snapshot() === sent ? SAVED : MORE;
        syncEdited();
        keep();
      } else if (initial) { close(); onSaved(); } else showList(form.id);
    }
    // 登録せずに戻る。一覧から開いた時は一覧へ、［この指示を登録］から開いた時と、登録がまだない時は、窓を閉じる
    function leave() { fail(''); said.textContent = ''; if (initial || !api.list().length) close(); else showList(form.id); }

    async function load() {
      fail('');
      title.textContent = initial ? '指示を登録する' : '登録した指示';
      body.replaceChildren(el('p', { class: 'cp-note', text: '読み込んでいます…' }));
      acts.replaceChildren(button('閉じる', close, { class: 'btn primary' }));
      keep();
      try { await api.load(); } catch (_) {
        if (!overlay.isConnected) return;
        fail(UNREAD);
        body.replaceChildren(el('p', null, button('もう一度読み込む', load)));
        keep();
        return;
      }
      if (!overlay.isConnected) return;
      const row = editId && api.list().find((x) => x.id === editId);
      if (row) showForm(row, null, false);
      else if (initial && api.list().length < LIMIT.entries) showForm(null, initial, false);
      else if (!initial && !api.list().length) showForm(null, null, false);
      else showList();
      keep();
      if (row && form.example.scrollIntoView) form.example.scrollIntoView({ block: 'nearest' });
    }
    function close() {
      overlay.remove();
      window.CLMInput.backTo(back && back.isConnected ? back : document.getElementById('cp-instr'), { at: true }); // 結果の描き直しで、元のボタンがなくなることがある
      onClose();
    }
    const overlay = el('div', { class: 'modal-overlay' }, el('div', { class: 'modal ck-dialog cs-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cs-title' }, title, lead, body, said, msg, acts));
    window.CLMPanelView.keepInside(overlay, { home: () => title, onKey: (e) => {
      if (e.key !== 'Escape' || busy) return;
      if (form && snapshot() !== form.first) fail(`入力した内容を保存していません。［${form.id ? '保存する' : '登録する'}］か［キャンセル］を押してください。`);
      else if (form) leave();
      else if (asking) { const id = asking; asking = null; showList(id); } else close();
    } });
    for (const type of ['input', 'change']) overlay.addEventListener(type, syncEdited);
    document.body.appendChild(overlay);
    return load();
  }

  return { create, clean, check, initialOf, resolve, titleText, run, RECORD, LIMIT, TARGETS, STEP_OPS, MENTION };
});
