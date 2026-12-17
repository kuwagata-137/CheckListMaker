// claude-panel.js — Claude 版（Artifact 版）の［Claudeに指示する］（v1.1.0）
//
// 仕様: docs/spec-claude-edition-mcp.md 5 章。DX-TaskManager の［Claudeに指示する］と同じ流れ:
//   指示内容と添付資料を Claude に送る → Claude が変更案（JSON）を返す → アプリが確かめて確認画面なしで保存する
//   → 「Claude が N 件を変更しました。」・要約・変更の一覧・［元に戻す］・区画「修正指示」を表示する。
// 使う部品: window.__clmApp（index.html の aiBridge など）、window.CLMOps（checklist-ops.js）、
//   DXTM.claudeCall・attachmentReader・attachmentPrompt・claudeRevise（DX-TaskManager から転記。artifact/src/dxtm/）。
(function () {
  'use strict';
  const D = () => window.DXTM || {};
  const app = () => window.__clmApp;
  // 5.2: 依頼文の上限。Claude に送れる依頼文は UTF-8 で 256KiB まで（日本語は 1 字 3 バイト）のため、バイト数で確かめる
  const MAX_PROMPT_BYTES = 250000;
  const promptBytes = (text) => new TextEncoder().encode(text).length;
  const MAX_INSTRUCTION = 2000;
  const DUP_IMAGE_EDGE = 512;
  const EDIT_IMAGE_EDGE = 1024; // 画像を編集する時に Claude に見せる画像の長辺（位置を細かく見られるように）
  // 画像の編集を頼んでいると読める指示（この時だけ、画像そのものを Claude に添付する。5.2）
  const IMAGE_WORDS = /画像|写真|スクショ|スクリーンショット|図形|矢印|四角|枠|囲|丸|×印|バツ|印を|モザイク|ぼかし|隠し|隠す|トリミング|切り抜|切り取|吹き出し|注釈|マーク|強調/;
  const PURPOSE = '手順書の内容の資料（議事メモ・説明資料など）です。資料に書かれた内容を、該当する手順の説明文（body）・メモ・手順名に、自然な文章で反映してください。数値・名称・日付は、資料に書かれたとおりに使ってください。資料から新しい手順書やフェーズを作るよう指示された時は、資料の流れに沿って手順を分けてください。';
  const TEXT = {
    empty: 'Claude への指示を入力してください。',
    tooLong: `指示内容は ${MAX_INSTRUCTION} 文字以内で入力してください。`,
    busy: 'Claude が手順書を編集しています…',
    reading: 'ファイルを読み込んでいます…',
    tooLarge: '手順書が大きすぎるため送れません。対象を「この手順書」に絞ってください。',
    tooLargeOne: '手順書と添付資料が大きすぎるため送れません。添付資料を減らしてください。',
    cancelled: '止めました。手順書は変更していません。',
    undone: 'Claude の変更の前に戻しました。',
    noAnswer: 'Claude の返事に、適用できる変更はありませんでした。',
  };

  // ---- 見た目 ----------------------------------------------------------------------
  const CSS = `
  .artifact-db-warning { background: var(--danger); color: #fff; padding: 8px 14px; font-size: 0.9rem; }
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
  .cp-revise textarea { min-height: 70px; }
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

  // 画像を、Claude が受け付ける枚数（room）まで縮小して用意する（5.2）。skip は既に用意した画像の ID
  async function prepareImages(idList, room, maxEdge, skip) {
    if (!imageLimits || room <= 0) return { blobs: [], ids: [] };
    const A = app();
    const ids = [];
    const blobs = [];
    {
      for (const id of idList) {
        if (blobs.length >= room) break;
        if (skip && skip.includes(id)) continue;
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

    const instr = el('textarea', { id: 'cp-instr', maxlength: String(MAX_INSTRUCTION),
      placeholder: '例: 添付した議事メモの内容を、各手順の説明文に反映してください。\n例: 重複している画像と説明を整理してください。\n例: 表紙の作成者を総務課にして、改訂履歴に「第2版」を追加してください。' });
    const fileInput = el('input', { type: 'file', multiple: true, hidden: true, accept: (D().attachmentReader && D().attachmentReader.ACCEPT) || '' });
    const addBtn = el('button', { class: 'btn', type: 'button', text: '添付資料追加' });
    const attList = el('ul', { class: 'cp-att-list' });
    const attErr = el('p', { class: 'cp-errors', hidden: true });
    const attBox = el('div', { class: 'cp-att' },
      el('div', { class: 'cp-att-head' }, el('span', { class: 'cp-label', text: '添付資料' }), addBtn,
        el('span', { class: 'cp-note', text: 'Word・Excel・PowerPoint・PDF・html・テキスト・画像のファイルを選ぶか、ここへドラッグ＆ドロップしてください。' })),
      attList, attErr, fileInput);
    const dedupe = el('input', { type: 'checkbox', id: 'cp-dedupe', checked: true });
    const dedupeRow = el('label', { class: 'cp-check' }, dedupe, '重複した画像と説明を整理する');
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
      el('div', { class: 'cp-row' }, el('label', { class: 'cp-label', for: 'cp-instr', text: '指示内容' }), instr),
      attBox, dedupeRow,
      el('div', { class: 'modal-actions' }, sendBtn, closeBtn),
      status, msg, result);
    const overlay = el('div', { class: 'modal-overlay cp-overlay' }, panel);
    document.body.appendChild(overlay);
    open = { overlay, instr };
    instr.focus();

    const syncTarget = () => { dedupeRow.hidden = targetSel.value === 'new'; };
    targetSel.addEventListener('change', syncTarget);
    syncTarget();

    function setBusy(on, text) {
      st.busy = on;
      for (const c of [targetSel, instr, addBtn, dedupe, sendBtn, closeBtn]) c.disabled = on;
      result.querySelectorAll('button, textarea').forEach((c) => { c.disabled = on; });
      attList.querySelectorAll('button').forEach((c) => { c.disabled = on; });
      status.hidden = !on;
      statusText.textContent = text || TEXT.busy;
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
      const states = D().attachmentPrompt.sentState(st.attachments);
      const label = { text: 'テキスト', html: 'html', docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint', pdf: 'PDF', image: '画像' };
      const stateText = { head: '先頭だけ送ります', none: '文字数の上限を超えたため送りません' };
      attList.replaceChildren(...st.attachments.map((a, i) => el('li', null,
        el('span', { class: 'cp-tag', text: label[a.kind] || a.kind }),
        el('span', { class: 'cp-att-name', text: a.name }),
        el('span', { class: 'cp-att-state', text: `${D().attachmentReader.sizeText(a.size)}${stateText[states[i].state] ? '・' + stateText[states[i].state] : ''}` }),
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

    // ---- 送る ----
    async function buildRequest(instruction) {
      const A = app();
      const target = targetSel.value;
      const checklistId = target === 'current' && st.current ? st.current.id : null;
      const ids = target === 'current' ? [checklistId] : target === 'new' ? [] : undefined;
      const outline = await A.aiBridge.getMany(ids);
      const useDedupe = dedupe.checked && target !== 'new';
      let duplicates = null;
      const notes = [];
      const attImages = st.attachments.filter((a) => a.image).length;
      let room = imageLimits ? Math.max(0, imageLimits.maxCount - attImages) : 0;
      // 画像の編集（3.5）: 選んでいる手順の画像、または指示が画像のことなら対象の手順書の画像を、先に添付する
      const allImageIds = [];
      for (const c of outline.checklists) for (const sec of c.sections) for (const stp of sec.steps) for (const im of stp.images) allImageIds.push({ id: im.id, stepId: stp.id });
      const selectedImages = target === 'current' ? allImageIds.filter((x) => st.selected.includes(x.stepId)).map((x) => x.id) : [];
      const editIds = selectedImages.length ? selectedImages : (target !== 'new' && IMAGE_WORDS.test(instruction) ? allImageIds.map((x) => x.id) : []);
      const editPics = await prepareImages(editIds, room, EDIT_IMAGE_EDGE);
      room -= editPics.blobs.length;
      if (editPics.ids.length) {
        notes.push(`画像の中身を見られるよう、次の画像を、この順に添付しています: ${editPics.ids.join(', ')}`);
        if (editPics.ids.length < editIds.length) notes.push(`次の画像は、添付できる枚数を超えたため添付していません（中身が見えないため、editImage で図形を描かないでください）: ${editIds.filter((id) => !editPics.ids.includes(id)).join(', ')}`);
      }
      let dupBlobs = [];
      if (useDedupe) {
        const d = await A.aiBridge.duplicates(ids);
        duplicates = { images: d.images.map((g) => ({ imageIds: g.imageIds, stepIds: g.stepIds })), texts: d.texts.map((p) => ({ stepIds: p.stepIds, similarity: p.similarity })) };
        const pics = await prepareImages(d.images.flatMap((g) => g.imageIds), room, DUP_IMAGE_EDGE, editPics.ids);
        dupBlobs = pics.blobs;
        if (pics.ids.length) notes.push(`重複の候補の画像を、続けて次の順に添付しています: ${pics.ids.join(', ')}`);
      }
      if (editPics.ids.length || dupBlobs.length) notes.push('添付資料の画像は、その後ろに添付しています。');
      const label = target === 'current' ? 'この手順書' : target === 'new' ? '新しい手順書を作る（既存の手順書は変更しない）' : 'すべての手順書';
      // 添付した画像は、addImage の attachment の番号（1 から）で手順に追加できる（仕様 3.6）
      const attached = st.attachments.filter((a) => a.image && !a.error);
      const base = window.CLMOps.editPrompt({
        outline, instruction, duplicates, dedupe: useDedupe, today: A.todayIso(), notes: notes.join('\n'),
        scope: { checklistId, selectedStepIds: target === 'current' ? st.selected : [], label },
        attachedImages: attached.map((a) => a.name),
      });
      const req = D().attachmentPrompt.request(base, st.attachments, PURPOSE, {});
      const images = editPics.blobs.concat(dupBlobs, (req.options && req.options.images) || []);
      return { prompt: req.prompt, images, checklistId, target, attachedImages: attached.map((a) => a.image) };
    }
    async function ask(prompt, images) {
      st.ctrl = new AbortController();
      try {
        return await D().claudeCall.askJson(sample, prompt, { complex: true, signal: st.ctrl.signal, images });
      } finally {
        st.ctrl = null;
      }
    }
    const errorOf = (e) => (D().claudeCall.isCancelled(e) ? TEXT.cancelled : D().claudeCall.errorText(e));

    sendBtn.addEventListener('click', async () => {
      const instruction = instr.value.trim();
      if (!instruction) { showMsg(TEXT.empty, true); instr.focus(); return; }
      if (instruction.length > MAX_INSTRUCTION) { showMsg(TEXT.tooLong, true); return; }
      showMsg('');
      setBusy(true);
      try {
        const req = await buildRequest(instruction);
        if (promptBytes(req.prompt) > MAX_PROMPT_BYTES) { showMsg(req.target === 'all' ? TEXT.tooLarge : TEXT.tooLargeOne, true); return; }
        const answer = await ask(req.prompt, req.images);
        const norm = window.CLMOps.normalizeAnswer(answer);
        const r = await app().aiBridge.apply(norm.operations, { checklistId: req.checklistId, attachments: req.attachedImages });
        st.last = { base: req.prompt, images: req.images, checklistId: req.checklistId, attachedImages: req.attachedImages, answer, undoId: r.undoId, rejected: r.rejected };
        renderResult(r, norm.summary, null);
      } catch (e) {
        showMsg(errorOf(e), true);
      } finally {
        setBusy(false);
      }
    });

    // ---- 結果の表示（5.3） ----
    function renderResult(r, summary, report) {
      const A = app();
      result.hidden = false;
      const kids = [el('p', { class: 'cp-notice', text: window.CLMOps.summaryText(r.changes) })];
      if (summary) kids.push(el('p', { class: 'cp-summary', text: summary }));
      if (r.changes.length) kids.push(el('ol', { class: 'cp-changes' }, ...r.changes.map((c) => el('li', { text: c.label }))));
      if (r.rejected.length) {
        kids.push(el('p', { class: 'cp-note', text: '受け付けなかった操作:' }));
        kids.push(el('ul', { class: 'cp-rejected' }, ...r.rejected.map((x) => el('li', { text: x }))));
      }
      const acts = el('div', { class: 'cp-result-actions' });
      if (st.last && st.last.undoId) {
        acts.append(el('button', { class: 'btn', type: 'button', text: '元に戻す', onclick: () => {
          const u = A.aiBridge.undo(st.last.undoId);
          if (!u.ok) { showMsg(u.reason, true); return; }
          st.last.undoId = null;
          showMsg(TEXT.undone);
          result.hidden = true;
        } }));
      }
      for (const id of r.created || []) {
        const c = A.M.findChecklist(A.store.state, id);
        if (c) acts.append(el('button', { class: 'btn', type: 'button', text: `「${c.title}」を開く`, onclick: () => { A.goEditor(id); close(); } }));
      }
      if (acts.childNodes.length) kids.push(acts);
      kids.push(reviseBox(report));
      result.replaceChildren(...kids);
    }
    function reviseBox(report) {
      const ta = el('textarea', { 'aria-label': '修正指示', maxlength: String(MAX_INSTRUCTION), placeholder: '例: 手順 3 の説明文は箇条書きにしてください。画像は削除しないでください。' });
      const btn = el('button', { class: 'btn', type: 'button', text: '修正を指示する' });
      const box = el('div', { class: 'cp-revise' }, el('span', { class: 'cp-label', text: '修正指示' }), ta, el('div', null, btn));
      if (report) {
        const R = D().claudeRevise;
        box.append(el('p', { class: 'cp-note', text: `修正指示への対応: 「${report.instruction}」` }));
        if (report.notice) box.append(el('p', { class: 'cp-msg', text: report.notice }));
        box.append(el('ul', { class: 'cp-report' }, ...report.items.map((x) => el('li', { class: `r-${x.result}` },
          el('strong', { text: `${R.RESULT_LABEL[x.result] || x.result}: ` }), `${x.request}${x.detail ? ` — ${x.detail}` : ''}`))));
        if (report.rejected && report.rejected.length) box.append(el('ul', { class: 'cp-rejected' }, ...report.rejected.map((x) => el('li', { text: x }))));
      }
      btn.addEventListener('click', () => revise(ta.value));
      return box;
    }
    // 修正指示（DX-TaskManager 23-4。前回の変更を元に戻してから、修正後の変更案を適用する）
    async function revise(text) {
      const R = D().claudeRevise;
      const bad = R.checkInstruction(text);
      if (bad) { showMsg(bad, true); return; }
      const last = st.last;
      if (!last) return;
      const instruction = text.trim();
      showMsg('');
      setBusy(true);
      try {
        const prompt = R.revisePrompt(last.base, last.answer, instruction, last.rejected);
        let answer;
        try {
          answer = await ask(prompt, last.images);
        } catch (e) {
          const report = R.reportOf({ instruction, error: errorOf(e) });
          renderResult({ changes: [], rejected: [], created: [] }, '', report);
          return;
        }
        if (R.sameContent(answer, last.answer)) {
          renderResult({ changes: [], rejected: [], created: [] }, '', R.reportOf({ instruction, answer, changed: false }));
          return;
        }
        if (last.undoId) {
          const u = app().aiBridge.undo(last.undoId);
          if (!u.ok) { renderResult({ changes: [], rejected: [], created: [] }, '', R.reportOf({ instruction, answer, error: u.reason })); return; }
          last.undoId = null;
        }
        const norm = window.CLMOps.normalizeAnswer(answer);
        const r = await app().aiBridge.apply(norm.operations, { checklistId: last.checklistId, attachments: last.attachedImages });
        st.last = Object.assign({}, last, { answer, undoId: r.undoId, rejected: r.rejected });
        renderResult(r, norm.summary, R.reportOf({ instruction, answer, changed: r.changes.length > 0, rejected: r.rejected }));
      } finally {
        setBusy(false);
      }
    }
  }

  window.__clmClaudePanel = { openPanel, setup }; // 試験用
  if (window.__clmApp) setup();
  else document.addEventListener('clm:ready', () => setup(), { once: true });
})();
