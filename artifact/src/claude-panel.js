// claude-panel.js — Claude 版（Artifact 版）の［Claudeに指示する］（v1.1.0）
//
// 仕様: docs/spec-claude-edition-mcp.md 5 章。DX-TaskManager の［Claudeに指示する］と同じ流れ:
//   指示内容と添付資料を Claude に送る → Claude が変更案（JSON）を返す → アプリが確かめて確認画面なしで保存する
//   → 「Claude が N 件を変更しました。」・要約・変更の一覧・［元に戻す］を表示し、指示内容の欄を空にする。
//   結果を表示している間は、指示内容の欄の下に「前回の結果への修正指示として送る」を表示し、同じ欄で修正指示を送る（v1.1.1。5.2）。
// 使う部品: window.__clmApp（index.html の aiBridge など）、window.CLMOps（checklist-ops.js）、
//   DXTM.claudeCall・attachmentReader・attachmentPrompt・claudeRevise（DX-TaskManager から転記。artifact/src/dxtm/）。
(function () {
  'use strict';
  const D = () => window.DXTM || {};
  const app = () => window.__clmApp;
  // 12 章（決定事項 15）: 指示内容・依頼文の大きさの上限はない。1 回で送れない時は CLMJob（claude-job.js）が分けて送る
  let maxPromptBytes = 262144; // sample.limits().maxPromptBytes（setup で読む）
  const EDIT_IMAGE_EDGE = 1024; // 画像を編集する時に Claude に見せる画像の長辺（位置を細かく見られるように）
  // 画像の編集を頼んでいると読める指示（この時だけ、画像そのものを Claude に添付する。5.2）
  const IMAGE_WORDS = /画像|写真|スクショ|スクリーンショット|図形|矢印|四角|枠|囲|丸|×印|バツ|印を|モザイク|ぼかし|隠し|隠す|トリミング|切り抜|切り取|吹き出し|注釈|マーク|強調/;
  // 修正指示の時、最後の行に入れる対応結果（DX-TaskManager の claudeRevise と同じ決まりを、1 行に 1 件の形に合わせた）
  const REPORT_RULE = '修正指示の依頼なので、最後の行には reviseReport も入れる: {"done":true,"summary":"要約","reviseReport":[{"request":"指示の要約","result":"done","detail":"どの項目をどう変更したか"}]}。'
    + '修正指示に含まれる指示を 1 件ずつ分け、result は、指示どおりに変更した時は done、一部だけ変更した時は partial、変更できなかった時は none にする。partial と none の時は、detail に理由を書く。'
    + '上の決まりや返事の形では表せない指示は、変更したことにせず none にして、理由を書く。分けて送っている時は、この回で扱った指示だけを書く。';
  const PURPOSE = '手順書の内容の資料（議事メモ・説明資料など）です。資料に書かれた内容を、該当する手順の説明文（body）・メモ・手順名に、自然な文章で反映してください。数値・名称・日付は、資料に書かれたとおりに使ってください。資料から新しい手順書やフェーズを作るよう指示された時は、資料の流れに沿って手順を分けてください。';
  // 指示内容を空欄のまま、重複の整理だけを頼む時に「利用者の指示」に書く文言（5.2）
  const DEDUPE_ONLY = '指示内容は空欄です。「重複の候補」の整理だけを行い、ほかの変更はしないでください。';
  const TEXT = {
    empty: 'Claude への指示を入力してください。',
    emptyDedupe: 'Claude への指示を入力してください。重複した画像と説明の整理だけを頼む時は、「重複した画像と説明を整理する」にチェックを付けると、指示内容が空欄のままで送れます。',
    emptyAttach: '添付資料をどう使うかを、指示内容に入力してください。',
    busy: 'Claude が手順書を編集しています…',
    reading: 'ファイルを読み込んでいます…',
    cancelled: '止めました。手順書は変更していません。',
    stoppedPartial: '止めました。ここまでに適用した変更は、［元に戻す］で戻せます。',
    partialNote: 'ここまでに適用した変更は、［元に戻す］で戻せます。',
    undone: 'Claude の変更の前に戻しました。',
    noAnswer: 'Claude の返事に、適用できる変更はありませんでした。',
  };

  // ---- 見た目 ----------------------------------------------------------------------
  const CSS = `
  .cp-overlay .modal.cp-panel { max-width: 760px; max-height: 92vh; overflow: auto; display: grid; gap: 12px; }
  .cp-panel h3 { margin: 0; }
  .modal.cp-panel p { margin: 0; color: var(--text); }
  .modal.cp-panel p.cp-note { color: var(--muted); }
  .modal.cp-panel p.cp-errors, .modal.cp-panel p.cp-msg.is-error { color: var(--danger); }
  .cp-row { display: grid; gap: 6px; }
  .cp-row > .cp-label { font-weight: 600; font-size: 0.92rem; }
  .cp-panel select, .cp-panel textarea { font: inherit; font-size: 16px; padding: 8px 10px; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg); color: var(--text); }
  .cp-panel textarea { min-height: 110px; resize: vertical; }
  .cp-note { color: var(--muted); font-size: 0.85rem; margin: 0; }
  .cp-att { border: 1px dashed var(--border-strong); border-radius: 10px; padding: 10px 12px; display: grid; gap: 8px; }
  .cp-att.is-drag { border-color: var(--primary); background: var(--surface-2); }
  .cp-att-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .cp-att-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .cp-att-list li { display: flex; align-items: center; gap: 8px; font-size: 0.9rem; }
  .cp-tag { font-size: 0.75rem; border: 1px solid var(--border-strong); border-radius: 999px; padding: 1px 8px; color: var(--muted); flex: none; }
  .cp-att-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .cp-att-state { color: var(--muted); font-size: 0.8rem; flex: none; }
  .cp-x { border: 0; background: none; color: var(--muted); cursor: pointer; font-size: 1rem; padding: 2px 6px; }
  .cp-errors { color: var(--danger); font-size: 0.85rem; margin: 0; white-space: pre-line; }
  .cp-check { display: flex; align-items: center; gap: 8px; font-size: 0.92rem; }
  .cp-check[hidden], .cp-note[hidden], .cp-errors[hidden], .cp-msg[hidden] { display: none; }
  .cp-status { display: flex; align-items: center; gap: 10px; font-size: 0.92rem; }
  .cp-status[hidden] { display: none; }
  .cp-msg { margin: 0; font-size: 0.92rem; }
  .cp-msg.is-error { color: var(--danger); }
  .cp-result { border-top: 1px solid var(--border); padding-top: 12px; display: grid; gap: 8px; }
  .cp-result[hidden] { display: none; }
  .cp-notice { font-weight: 700; margin: 0; }
  .cp-summary { margin: 0; white-space: pre-line; }
  .cp-changes, .cp-rejected { margin: 0; padding-left: 1.3em; font-size: 0.9rem; max-height: 220px; overflow: auto; }
  .cp-rejected { color: var(--danger); }
  .cp-result-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .cp-revise { display: grid; gap: 6px; border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
  .cp-report { margin: 0; padding-left: 1.3em; font-size: 0.9rem; }
  .cp-report .r-done { color: var(--accent); }
  .cp-report .r-none { color: var(--danger); }
  @media (max-width: 600px) { .cp-overlay .modal.cp-panel { padding: 16px; } }
  `;
  function injectCss() {
    if (document.getElementById('cp-style')) return;
    const st = document.createElement('style');
    st.id = 'cp-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  const el = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  };

  // ---- Claude ---------------------------------------------------------------------
  let sample = null;
  let imageLimits = null;
  async function setup() {
    const A = app();
    if (!A || !window.CLMOps || !D().claudeCall) return;
    sample = await D().claudeCall.getSample();
    if (!sample) return; // Claude を使えない画面では、ボタンを表示しない（5.1）
    imageLimits = await D().claudeCall.imageLimits(sample);
    try {
      const l = typeof sample.limits === 'function' ? await sample.limits() : null;
      if (l && Number.isFinite(l.maxPromptBytes) && l.maxPromptBytes > 0) maxPromptBytes = l.maxPromptBytes;
    } catch (_) { /* 既定の 256KiB で分ける */ }
    injectCss();
    const btn = document.getElementById('tb-claude');
    const sep = document.querySelector('#topbar .tb-claude-sep');
    if (btn) {
      btn.hidden = false;
      btn.addEventListener('click', () => openPanel());
    }
    if (sep) sep.hidden = false;
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'K' || e.key === 'k')) {
        e.preventDefault();
        openPanel();
      }
    });
  }

  function dataUrlToBlob(url) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(url);
    if (!m) return null;
    const bin = atob(m[2]);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return new Blob([buf], { type: m[1] });
  }

  // 画像を、Claude が受け付ける枚数（room）まで縮小して用意する（5.2）
  async function prepareImages(idList, room, maxEdge) {
    if (!imageLimits || room <= 0) return { blobs: [], ids: [] };
    const A = app();
    const ids = [];
    const blobs = [];
    {
      for (const id of idList) {
        if (blobs.length >= room) break;
        try {
          const r = await A.aiBridge.image(id, maxEdge);
          const blob = dataUrlToBlob(`data:${r.mimeType};base64,${r.data}`);
          if (!blob || !imageLimits.mediaTypes.includes(blob.type)) continue;
          if (imageLimits.maxInputBytes && blob.size > imageLimits.maxInputBytes) continue;
          blobs.push(blob);
          ids.push(id);
        } catch (_) { /* 読めない画像は送らない */ }
      }
    }
    return { blobs, ids };
  }

  // ---- 窓「Claudeに指示する」 -------------------------------------------------------
  let open = null; // 開いている窓の状態
  function openPanel() {
    const A = app();
    if (!A || !sample) return;
    if (open) { open.instr.focus(); return; }
    const current = A.currentChecklist();
    const selected = current ? A.aiBridge.selectedStepIds() : [];
    const st = {
      attachments: [], busy: false, ctrl: null, last: null,
      current: current ? { id: current.id, title: current.title } : null,
      selected,
    };

    const targetSel = el('select', { id: 'cp-target', 'aria-label': '対象' },
      current ? el('option', { value: 'current', text: `この手順書（${current.title || '無題'}）` }) : null,
      el('option', { value: 'all', text: 'すべての手順書' }),
      el('option', { value: 'new', text: '新しい手順書を作る' }));
    targetSel.value = current ? 'current' : 'all';
    const selNote = el('p', { class: 'cp-note' });
    if (current && selected.length) {
      const nos = [];
      let n = 0;
      for (const s of current.sections || []) for (const it of s.items || []) { n += 1; if (selected.includes(it.id)) nos.push(n); }
      selNote.textContent = `選んでいる手順: ${nos.join('・')}（指示の「この手順」「選んだ手順」は、これらを指します）`;
    } else selNote.hidden = true;

    const INSTR_EXAMPLE = '例: 添付した議事メモの内容を、各手順の説明文に反映してください。\n例: 重複している画像と説明を整理してください。\n例: 表紙の作成者を総務課にして、改訂履歴に「第2版」を追加してください。';
    const REVISE_EXAMPLE = '例: 手順 3 の説明文は箇条書きにしてください。画像は削除しないでください。';
    const instr = el('textarea', { id: 'cp-instr', placeholder: INSTR_EXAMPLE });
    const instrLabel = el('label', { class: 'cp-label', for: 'cp-instr', text: '指示内容' });
    // 結果を表示している間だけ表示する。チェックがある時は、指示内容の欄の文を、前回の結果への修正指示として送る（5.2）
    const reviseMode = el('input', { type: 'checkbox', id: 'cp-revise-mode', checked: true });
    const reviseRow = el('label', { class: 'cp-check cp-revise-row', hidden: true }, reviseMode, '前回の結果への修正指示として送る',
      el('span', { class: 'cp-note', text: '（チェックを外すと、新しい指示として送ります）' }));
    const fileInput = el('input', { type: 'file', multiple: true, hidden: true, accept: (D().attachmentReader && D().attachmentReader.ACCEPT) || '' });
    const addBtn = el('button', { class: 'btn', type: 'button', text: '添付資料追加' });
    const attList = el('ul', { class: 'cp-att-list' });
    const attErr = el('p', { class: 'cp-errors', hidden: true });
    const attBox = el('div', { class: 'cp-att' },
      el('div', { class: 'cp-att-head' }, el('span', { class: 'cp-label', text: '添付資料' }), addBtn,
        el('span', { class: 'cp-note', text: 'Word・Excel・PowerPoint・PDF・html・テキスト・画像のファイルを選ぶか、ここへドラッグ＆ドロップしてください。' })),
      attList, attErr, fileInput);
    const dedupe = el('input', { type: 'checkbox', id: 'cp-dedupe', checked: true });
    const dedupeRow = el('label', { class: 'cp-check' }, dedupe, '重複した画像と説明を整理する',
      el('span', { class: 'cp-note', text: '（チェックを付けている時は、指示内容が空欄でも送れます。重複の整理だけを行います）' }));
    const sendBtn = el('button', { class: 'btn primary', type: 'button', text: 'Claudeに送る' });
    const closeBtn = el('button', { class: 'btn', type: 'button', text: '閉じる' });
    const stopBtn = el('button', { class: 'btn', type: 'button', text: '止める' });
    const statusText = el('span');
    const status = el('div', { class: 'cp-status', hidden: true }, statusText, stopBtn);
    const msg = el('p', { class: 'cp-msg', hidden: true, role: 'status' });
    const result = el('div', { class: 'cp-result', hidden: true });

    const panel = el('div', { class: 'modal cp-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cp-title' },
      el('h3', { id: 'cp-title', text: 'Claudeに指示する' }),
      el('div', { class: 'cp-row' }, el('label', { class: 'cp-label', for: 'cp-target', text: '対象' }), targetSel, selNote),
      el('div', { class: 'cp-row', id: 'cp-instr-row' }, instrLabel, instr, reviseRow),
      attBox, dedupeRow,
      el('div', { class: 'modal-actions' }, sendBtn, closeBtn),
      status, msg, result);
    const overlay = el('div', { class: 'modal-overlay cp-overlay' }, panel);
    document.body.appendChild(overlay);
    open = { overlay, instr };
    instr.focus();

    // 修正指示として送る時は、対象と重複の整理を使わない（前回と同じ対象に送り、重複の整理はしない。12.5）
    const revising = () => !!st.last && !reviseRow.hidden && reviseMode.checked;
    const syncTarget = () => {
      const rv = revising();
      dedupeRow.hidden = rv || targetSel.value === 'new';
      targetSel.disabled = rv || st.busy;
      instrLabel.textContent = rv ? '修正指示' : '指示内容';
      instr.placeholder = rv ? REVISE_EXAMPLE : INSTR_EXAMPLE;
      sendBtn.textContent = rv ? '修正を指示する' : 'Claudeに送る';
    };
    // 結果を表示した時に「修正指示として送る」を出し（チェックを付け直す）、元に戻した時に隠す
    const setRevisable = (on) => {
      reviseRow.hidden = !on;
      if (on) reviseMode.checked = true;
      syncTarget();
    };
    targetSel.addEventListener('change', syncTarget);
    reviseMode.addEventListener('change', syncTarget);
    syncTarget();

    function setBusy(on, text) {
      st.busy = on;
      for (const c of [targetSel, instr, addBtn, dedupe, reviseMode, sendBtn, closeBtn]) c.disabled = on;
      result.querySelectorAll('button, textarea').forEach((c) => { c.disabled = on; });
      attList.querySelectorAll('button').forEach((c) => { c.disabled = on; });
      status.hidden = !on;
      statusText.textContent = text || TEXT.busy;
      if (!on) syncTarget();
    }
    function showMsg(text, error) {
      msg.hidden = !text;
      msg.textContent = text || '';
      msg.classList.toggle('is-error', !!error);
    }
    function close() {
      if (st.ctrl) st.ctrl.abort();
      overlay.remove();
      open = null;
    }
    closeBtn.addEventListener('click', close);
    stopBtn.addEventListener('click', () => { if (st.ctrl) st.ctrl.abort(); });
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !st.busy) { e.preventDefault(); close(); } });

    // ---- 添付資料（DX-TaskManager の区画「添付資料」と同じ決まり） ----
    function renderAttachments() {
      const label = { text: 'テキスト', html: 'html', docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint', pdf: 'PDF', image: '画像' };
      attList.replaceChildren(...st.attachments.map((a, i) => el('li', null,
        el('span', { class: 'cp-tag', text: label[a.kind] || a.kind }),
        el('span', { class: 'cp-att-name', text: a.name }),
        el('span', { class: 'cp-att-state', text: D().attachmentReader.sizeText(a.size) }),
        el('button', { class: 'cp-x', type: 'button', title: '外す', 'aria-label': `${a.name} を外す`, text: '×',
          onclick: () => { st.attachments.splice(i, 1); renderAttachments(); } }))));
    }
    async function addFiles(files) {
      if (st.busy || !files || !files.length) return;
      setBusy(true, TEXT.reading);
      stopBtn.hidden = true;
      try {
        const r = await D().attachmentReader.addFiles(st.attachments, files, { imageLimits });
        st.attachments = r.list;
        attErr.hidden = !r.errors.length;
        attErr.textContent = r.errors.join('\n');
        renderAttachments();
      } finally {
        stopBtn.hidden = false;
        setBusy(false);
      }
    }
    addBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => { const f = [...fileInput.files]; fileInput.value = ''; addFiles(f); });
    attBox.addEventListener('dragover', (e) => { e.preventDefault(); attBox.classList.add('is-drag'); });
    attBox.addEventListener('dragleave', () => attBox.classList.remove('is-drag'));
    attBox.addEventListener('drop', (e) => { e.preventDefault(); attBox.classList.remove('is-drag'); addFiles([...(e.dataTransfer && e.dataTransfer.files) || []]); });

    // ---- 送る（12 章: 1 回で送れない時は CLMJob が分けて送る） ----
    // Claude を 1 回呼ぶ。返事は 1 行に 1 件の操作の文字（12.3）なので、sample.json ではなく sample を使う
    // 重複の画像を比べるため、原寸の画像の画素を読む（12.7.2）。canvas を使えない時と、読み込めない時は null（その画像は残す）
    async function loadPixels(imageId) {
      const px = await app().aiBridge.pixels(imageId); // 1 枚の読み込みは 10 秒で打ち切る（index.html の loadImageEl）
      return px && px.data ? px : null;
    }
    // 違う所を切り出した画像（12.7.2）を、Claude に送れる形式のファイルにする。PNG を送れない時と大きすぎる時は JPEG。送れない時は null
    async function encodeSheet(img) {
      if (!imageLimits) return null;
      try {
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        if (!ctx) return null;
        ctx.putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
        const toBlob = (type, q) => new Promise((done) => c.toBlob((b) => done(b), type, q));
        for (const [type, q] of [['image/png'], ['image/jpeg', 0.9]]) {
          if (!imageLimits.mediaTypes.includes(type)) continue;
          const b = await toBlob(type, q);
          if (b && b.type === type && (!imageLimits.maxInputBytes || b.size <= imageLimits.maxInputBytes)) return b;
        }
      } catch (_) { /* canvas を使えない画面では、画像を作らない（その組は残す） */ }
      return null;
    }
    async function askText(prompt, images, opts) {
      const call = { modelTier: (opts && opts.modelTier) || 'complex', cache: false };
      if (st.ctrl) call.signal = st.ctrl.signal;
      if (images && images.length) call.images = images;
      const r = await sample(prompt, call);
      if (typeof r === 'string') return { text: r, truncated: false };
      return { text: r && typeof r.text === 'string' ? r.text : '', truncated: !!(r && r.truncated) };
    }
    const errorOf = (e) => (D().claudeCall.isCancelled(e) ? TEXT.cancelled : D().claudeCall.errorText(e));
    const isCancelled = (e) => !!e && typeof e === 'object' && D().claudeCall.isCancelled(e);
    const imageIdsOfSteps = (checklistId, stepIds) => {
      const c = checklistId ? app().M.findChecklist(app().store.state, checklistId) : null;
      const ids = [];
      for (const s of (c && c.sections) || []) {
        for (const it of s.items || []) {
          if (!stepIds.includes(it.id)) continue;
          (Array.isArray(it.images) ? it.images : []).forEach((_, i) => ids.push(`${it.id}#${i}`));
        }
      }
      return ids;
    };
    // 依頼を最後まで処理する。scope は { target, checklistIds, checklistId, selectedStepIds, label }
    async function runJob({ scope, instruction, attachments, dedupe: useDedupe, dedupeOnly, revise, reportRule, imageText }) {
      const A = app();
      const attached = attachments.filter((a) => a.image && !a.error);
      const room = imageLimits ? Math.max(0, imageLimits.maxCount - attached.length) : 0;
      st.ctrl = new AbortController();
      try {
        return await window.CLMJob.run({
          ask: askText,
          bridge: A.aiBridge,
          ops: window.CLMOps,
          attachmentSection: (list) => D().attachmentPrompt.section(list, PURPOSE),
          prepareImages,
          editEdge: EDIT_IMAGE_EDGE,
          maxPromptBytes,
          imageRoom: room,
          attachmentBlobs: attached.map((a) => a.image),
          attachedNames: attached.map((a) => a.name),
          scope,
          instruction,
          dedupe: useDedupe,
          dedupeOnly: !!dedupeOnly,
          loadPixels,
          encodeSheet,
          sheetMax: imageLimits ? imageLimits.maxCount : 0,
          signal: st.ctrl.signal,
          today: A.todayIso(),
          attachments,
          wantsImages: scope.target !== 'new' && IMAGE_WORDS.test(imageText || instruction),
          selectedImages: scope.target === 'current' && scope.selectedStepIds.length ? imageIdsOfSteps(scope.checklistId, scope.selectedStepIds) : [],
          revise,
          reportRule,
          onProgress: ({ round, rounds, changed, label }) => {
            if (label) { statusText.textContent = `${label}…`; return; }
            const parts = [];
            if (rounds > 1) parts.push(`${round}/${rounds} 回目`);
            if (changed) parts.push(`ここまでに ${changed} 件を変更`);
            statusText.textContent = parts.length ? `${TEXT.busy}（${parts.join('。')}）` : TEXT.busy;
          },
        });
      } finally {
        st.ctrl = null;
      }
    }
    // 止めた時・失敗した時の表示文（12.4）。適用した変更がある時は、［元に戻す］で戻せることを添える
    function stopText(r) {
      if (!r.error) return '';
      const applied = r.undoIds.length > 0;
      if (isCancelled(r.error)) return applied ? TEXT.stoppedPartial : TEXT.cancelled;
      const text = typeof r.error === 'string' ? r.error : errorOf(r.error);
      return applied ? `${text}${TEXT.partialNote}` : text;
    }

    sendBtn.addEventListener('click', async () => {
      if (revising()) { revise(instr.value); return; }
      const typed = instr.value.trim();
      const target = targetSel.value;
      const useDedupe = dedupe.checked && target !== 'new';
      // 指示内容が空欄でも、重複の整理にチェックがある時は、重複の整理だけを頼む（5.2）
      if (!typed) {
        const why = !useDedupe ? (target === 'new' ? TEXT.empty : TEXT.emptyDedupe) : st.attachments.length ? TEXT.emptyAttach : '';
        if (why) { showMsg(why, true); instr.focus(); return; }
      }
      const dedupeOnly = !typed;
      const instruction = typed || DEDUPE_ONLY;
      showMsg('');
      setBusy(true);
      const t0 = Date.now();
      try {
        const checklistId = target === 'current' && st.current ? st.current.id : null;
        const scope = {
          target,
          checklistIds: target === 'current' ? [checklistId] : target === 'new' ? [] : undefined,
          checklistId,
          selectedStepIds: target === 'current' ? st.selected.slice() : [],
          label: target === 'current' ? 'この手順書' : target === 'new' ? '新しい手順書を作る（既存の手順書は変更しない）' : 'すべての手順書',
        };
        const attachments = st.attachments.slice();
        const r = await runJob({ scope, instruction, attachments, dedupe: useDedupe, dedupeOnly });
        if (r.noDuplicates) { showMsg(window.CLMJob.TEXT.noDuplicates); return; }
        if (r.error && !r.undoIds.length && !r.changes.length) { showMsg(stopText(r), true); return; }
        st.last = { scope, instruction, attachments, undoIds: r.undoIds.slice(), labels: r.changes.map((c) => c.label), created: r.created.slice() };
        renderResult(r, r.summaries.join('\n'), null, Date.now() - t0);
        instr.value = ''; // 結果を表示したら、指示内容の欄を空にする（次の指示・修正指示を書きやすくする）
        if (r.error) showMsg(stopText(r), true);
      } catch (e) {
        showMsg(errorOf(e), true);
      } finally {
        setBusy(false);
      }
    });

    // ---- 結果の表示（5.3・12.4） ----
    const secondsText = (ms) => (ms < 10000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms / 1000)} 秒`);
    function renderResult(r, summary, report, elapsedMs) {
      const A = app();
      result.hidden = false;
      const notice = r.dedupeOnly ? (r.changes.length ? `重複の整理で ${r.changes.length} 件を変更しました。` : '重複の整理で変更したものはありませんでした。') : window.CLMOps.summaryText(r.changes);
      const kids = [el('p', { class: 'cp-notice', text: notice })];
      if (summary) kids.push(el('p', { class: 'cp-summary', text: summary }));
      if (Number.isFinite(elapsedMs)) kids.push(el('p', { class: 'cp-note cp-elapsed', text: `処理時間 ${secondsText(elapsedMs)}` }));
      if (r.changes.length) kids.push(el('ol', { class: 'cp-changes' }, ...r.changes.map((c) => el('li', { text: c.label }))));
      if (r.rejected.length) {
        kids.push(el('p', { class: 'cp-note', text: '受け付けなかった操作:' }));
        kids.push(el('ul', { class: 'cp-rejected' }, ...r.rejected.map((x) => el('li', { text: x }))));
      }
      const acts = el('div', { class: 'cp-result-actions' });
      if (st.last && st.last.undoIds.length) {
        acts.append(el('button', { class: 'btn', type: 'button', text: '元に戻す', onclick: () => {
          // この依頼（と修正指示）で適用したすべての回を、後の回から戻す（12.4）
          const ids = st.last.undoIds;
          while (ids.length) {
            const u = A.aiBridge.undo(ids[ids.length - 1]);
            if (!u.ok) { showMsg(u.reason, true); return; }
            ids.pop();
          }
          showMsg(TEXT.undone);
          result.hidden = true;
          st.last = null;
          setRevisable(false);
        } }));
      }
      for (const id of r.created || []) {
        const c = A.M.findChecklist(A.store.state, id);
        if (c) acts.append(el('button', { class: 'btn', type: 'button', text: `「${c.title}」を開く`, onclick: () => { A.goEditor(id); close(); } }));
      }
      if (acts.childNodes.length) kids.push(acts);
      if (report) kids.push(reportBox(report));
      result.replaceChildren(...kids);
      // 直す対象の変更（適用した変更か、作った手順書）がある時だけ、修正指示として送れるようにする
      setRevisable(!!st.last && (st.last.undoIds.length > 0 || st.last.created.length > 0));
    }
    // 修正指示への対応結果（12.5）。修正指示は、指示内容の欄から送る
    function reportBox(report) {
      const box = el('div', { class: 'cp-revise' }, el('span', { class: 'cp-label', text: '修正指示への対応' }));
      {
        const R = D().claudeRevise;
        box.append(el('p', { class: 'cp-note', text: `修正指示への対応: 「${report.instruction}」` }));
        if (report.notice) box.append(el('p', { class: 'cp-msg', text: report.notice }));
        box.append(el('ul', { class: 'cp-report' }, ...report.items.map((x) => el('li', { class: `r-${x.result}` },
          el('strong', { text: `${R.RESULT_LABEL[x.result] || x.result}: ` }), `${x.request}${x.detail ? ` — ${x.detail}` : ''}`))));
        if (report.rejected && report.rejected.length) box.append(el('ul', { class: 'cp-rejected' }, ...report.rejected.map((x) => el('li', { text: x }))));
      }
      return box;
    }
    // 修正指示（12.5）: 前回の変更を適用した後の手順書に、修正指示を新しい依頼として送る。［元に戻す］は前回の分もまとめて戻す
    async function revise(text) {
      const R = D().claudeRevise;
      const bad = R.checkInstruction(text);
      if (bad) { showMsg(bad, true); instr.focus(); return; }
      const last = st.last;
      if (!last) return;
      const instruction = text.trim();
      showMsg('');
      setBusy(true);
      const t0 = Date.now();
      try {
        const prev = last.scope;
        const ids = prev.target === 'all' ? undefined : (prev.checklistIds || []).concat(last.created);
        const scope = {
          target: prev.target === 'all' ? 'all' : 'current',
          checklistIds: ids,
          checklistId: prev.checklistId || last.created[0] || null,
          selectedStepIds: prev.selectedStepIds,
          label: prev.target === 'new' ? '前回の依頼で作った手順書' : prev.label,
        };
        const reviseText = [
          '上の「利用者の指示」は、前回の依頼の結果への修正指示です。前回の指示をもう一度行わず、修正指示にあることだけを変更してください。'
            + '修正指示と上の決まりが矛盾する時は、返事の形の範囲で、修正指示を優先してください。',
          '前回の利用者の指示:', last.instruction,
          '前回の依頼で適用した変更（下の「手順書」は、適用した後の内容です）:', window.CLMJob.appliedText(last.labels, Math.floor(maxPromptBytes / 8)) || '（なし）',
        ].join('\n');
        const r = await runJob({ scope, instruction, attachments: last.attachments, dedupe: false, revise: reviseText, reportRule: REPORT_RULE, imageText: `${instruction}\n${last.instruction}` });
        const error = r.error ? stopText(r) : '';
        st.last = Object.assign({}, last, {
          undoIds: last.undoIds.concat(r.undoIds),
          labels: last.labels.concat(r.changes.map((c) => c.label)),
          created: last.created.concat(r.created),
        });
        const report = R.reportOf({ instruction, answer: { reviseReport: r.reviseReport || [] }, changed: r.changes.length > 0, error: error || undefined, rejected: r.rejected });
        renderResult(r, r.summaries.join('\n'), report, Date.now() - t0);
        instr.value = '';
      } catch (e) {
        renderResult({ changes: [], rejected: [], created: [] }, '', R.reportOf({ instruction, error: errorOf(e) }), Date.now() - t0);
      } finally {
        setBusy(false);
      }
    }
  }

  window.__clmClaudePanel = { openPanel, setup }; // 試験用
  if (window.__clmApp) setup();
  else document.addEventListener('clm:ready', () => setup(), { once: true });
})();
