// claude-job.js — ［Claudeに指示する］の依頼を、長い手順書でも最後まで処理する（CLMJob。画面に依存しない処理）
//
// 仕様: docs/spec-claude-edition-mcp.md 12 章（決定事項 15）。
//   - 1 回に送れる量（maxPromptBytes − 16KiB）と、1 回に添付できる画像の枚数に収まる時は 1 回で送る。
//   - 収まらない時は、手順を前から区切り（12.2 の 1）、添付資料の文字を行の切れ目で区切り（12.2 の 2）、
//     「手順の区切り」×「添付資料の区切り」の組を前から 1 つずつ送る（12.2 の 3）。
//   - 返事は 1 行に 1 件の操作。最後の行（{"done":true}）がない時は途中で切れたものとして、受け取れた操作を適用し、
//     同じ回を、適用した後の手順書で送り直す（12.3）。1 件も変わらなかった時は止める。
//   - 各回の変更は、受け取った時に適用する（12.2 の 6）。［元に戻す］は undoIds を後ろから戻す（12.4）。
//
// 関数一覧
//   run(o)                 依頼を最後まで処理する。戻り値は下の「結果」
//   parseLines(text)       返事を読む { operations, summary, reviseReport, done }
//   splitSteps(list, maxBytes, maxImages)   手順を前から区切る（[[手順の ID]]）
//   splitText(text, maxBytes)               文字を行の切れ目で区切る
//   attachmentChunks(list, maxBytes)        添付資料を区切った組の並び
//   partOutline(full, ids, wholeIds)        区切った手順だけの outline
//   tocText(full, maxBytes)                 手順書の目次
//   bytes(text)                             UTF-8 のバイト数
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMJob = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const MARGIN = 16384; // 決まり・目次・前の返事の変更などに残しておく量（12.2）
  const DEFAULT_MAX = 262144;
  const enc = new TextEncoder();
  const bytes = (text) => enc.encode(String(text == null ? '' : text)).length;
  const str = (v) => (v == null ? '' : String(v));

  // ---- 返事を読む（12.3） ----
  function parseLines(text) {
    const out = { operations: [], summary: '', reviseReport: null, done: false };
    const lines = str(text).split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('```')) continue;
      if (line[0] !== '{') continue;
      let v;
      try { v = JSON.parse(line); } catch (_) { continue; } // 途中で切れた最後の行など
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      if (typeof v.op === 'string') { out.operations.push(v); continue; }
      if (v.done === true || 'summary' in v || Array.isArray(v.reviseReport)) {
        if (typeof v.summary === 'string') out.summary = v.summary;
        if (Array.isArray(v.reviseReport)) out.reviseReport = v.reviseReport;
        if (v.done === true) out.done = true;
        if (Array.isArray(v.operations)) out.operations.push(...v.operations); // 3.2 の形で 1 行に書いた時
        if (Array.isArray(v.operations)) out.done = true;
      }
    }
    if (!out.operations.length && !out.done) {
      // 1 行に 1 件の形でなく、3.2 の形（{"operations":[…],"summary":…}）で返した時（12.3）
      const t = str(text);
      const a = t.indexOf('{');
      const b = t.lastIndexOf('}');
      if (a >= 0 && b > a) {
        try {
          const v = JSON.parse(t.slice(a, b + 1));
          if (v && Array.isArray(v.operations)) {
            out.operations = v.operations;
            out.summary = typeof v.summary === 'string' ? v.summary : '';
            if (Array.isArray(v.reviseReport)) out.reviseReport = v.reviseReport;
            out.done = true;
          }
        } catch (_) { /* 読めない返事 */ }
      }
    }
    return out;
  }

  // ---- 区切る（12.2） ----
  // full: CLMOps.outlineState の形。対象の手順を前から並べる
  function stepList(full) {
    const list = [];
    for (const c of (full && full.checklists) || []) {
      for (const s of c.sections || []) {
        for (const st of s.steps || []) list.push({ id: st.id, checklistId: c.id, bytes: bytes(JSON.stringify(st)), images: (st.images || []).map((im) => im.id) });
      }
    }
    return list;
  }
  // 1 区切りは maxBytes と maxImages（画像を送る時）に収める。1 件で超える手順は、その 1 件で 1 区切りにする
  function splitSteps(list, maxBytes, maxImages) {
    const parts = [];
    let cur = [];
    let size = 0;
    let pics = 0;
    for (const st of list) {
      const n = maxImages === Infinity ? 0 : st.images.length;
      if (cur.length && (size + st.bytes > maxBytes || pics + n > maxImages)) {
        parts.push(cur);
        cur = [];
        size = 0;
        pics = 0;
      }
      cur.push(st.id);
      size += st.bytes;
      pics += n;
    }
    if (cur.length) parts.push(cur);
    return parts;
  }
  // 行の切れ目で区切る。1 行で超える時は、その行を字の切れ目で分ける
  function splitText(text, maxBytes) {
    const chunks = [];
    let cur = '';
    const push = () => { if (cur) chunks.push(cur); cur = ''; };
    for (const line of str(text).split('\n')) {
      const piece = cur ? `\n${line}` : line;
      if (bytes(cur) + bytes(piece) <= maxBytes) { cur += piece; continue; }
      push();
      if (bytes(line) <= maxBytes) { cur = line; continue; }
      let part = '';
      for (const ch of line) {
        if (bytes(part) + bytes(ch) > maxBytes) { chunks.push(part); part = ''; }
        part += ch;
      }
      cur = part;
    }
    push();
    return chunks.length ? chunks : [''];
  }
  // 添付資料（{ name, text } か { name, image }）を区切った組の並び。画像は、どの組にも入れる（毎回添付するため）
  function attachmentChunks(list, maxBytes) {
    const texts = (list || []).filter((a) => !a.image && !a.error);
    const images = (list || []).filter((a) => a.image && !a.error);
    const total = texts.reduce((n, a) => n + bytes(a.text), 0);
    if (total <= maxBytes) return [(list || []).filter((a) => !a.error)];
    const pieces = [];
    for (const a of texts) {
      const parts = splitText(a.text, maxBytes);
      parts.forEach((t, i) => pieces.push({ name: parts.length > 1 ? `${a.name}（${i + 1}/${parts.length}）` : a.name, text: t, kind: a.kind }));
    }
    const chunks = [];
    let cur = [];
    let size = 0;
    for (const p of pieces) {
      const n = bytes(p.text);
      if (cur.length && size + n > maxBytes) { chunks.push(cur); cur = []; size = 0; }
      cur.push(p);
      size += n;
    }
    if (cur.length) chunks.push(cur);
    return chunks.map((c) => c.concat(images));
  }
  // 区切った手順（ids）だけを残した outline。wholeIds の手順書（この依頼で作った手順書）は全部を残す。
  // 対象の手順書のうち手順が 1 つもない手順書（空の手順書）も残す（どの区切りにも入らないため）
  function partOutline(full, ids, wholeIds) {
    const keep = ids instanceof Set ? ids : new Set(ids || []);
    const whole = wholeIds instanceof Set ? wholeIds : new Set(wholeIds || []);
    const checklists = [];
    for (const c of (full && full.checklists) || []) {
      const all = (c.sections || []).reduce((n, s) => n + (s.steps || []).length, 0);
      if (whole.has(c.id) || all === 0) { checklists.push(c); continue; }
      const sections = (c.sections || []).map((s) => Object.assign({}, s, { steps: (s.steps || []).filter((st) => keep.has(st.id)) }));
      if (sections.some((s) => s.steps.length)) checklists.push(Object.assign({}, c, { sections }));
    }
    return { checklists, others: (full && full.others) || [] };
  }
  // 手順書の目次（手順書・フェーズ・手順の ID と名前）。maxBytes を超える時はフェーズだけにする
  function tocText(full, maxBytes) {
    const cut = (t) => { const s = str(t).replace(/\s+/g, ' '); return s.length > 40 ? `${s.slice(0, 40)}…` : s; };
    const make = (withSteps) => {
      const lines = [];
      for (const c of (full && full.checklists) || []) {
        lines.push(`手順書「${cut(c.title)}」(${c.id})`);
        for (const s of c.sections || []) {
          const st = s.steps || [];
          const range = st.length ? `手順 ${st[0].no}〜${st[st.length - 1].no}` : '手順なし';
          lines.push(`  フェーズ「${cut(s.title)}」(${s.id}) ${range}`);
          if (withSteps) for (const x of st) lines.push(`    ${x.no}. ${cut(x.text)} (${x.id})`);
        }
      }
      return lines.join('\n');
    };
    const full1 = make(true);
    if (bytes(full1) <= maxBytes) return full1;
    const short = make(false);
    return bytes(short) <= maxBytes ? short : '';
  }
  // 重複の候補のうち、組の最初の手順がこの区切りにあるもの。組のほかの手順は extra に入れる（12.2 の 5）
  function partDuplicates(d, ids) {
    const keep = ids instanceof Set ? ids : new Set(ids || []);
    const extra = new Set();
    const pick = (list) => (list || []).filter((g) => {
      const st = g.stepIds || [];
      if (!st.length || !keep.has(st[0])) return false;
      for (const x of st) if (!keep.has(x)) extra.add(x);
      return true;
    });
    return { images: pick(d && d.images), texts: pick(d && d.texts), extra };
  }
  // 前の返事で適用した変更の一覧（maxBytes に収まる所まで）
  function appliedText(labels, maxBytes) {
    const lines = [];
    let size = 0;
    for (let i = 0; i < labels.length; i++) {
      const line = `- ${labels[i]}`;
      if (size + bytes(line) + 1 > maxBytes) { lines.push(`- ほか ${labels.length - i} 件`); break; }
      lines.push(line);
      size += bytes(line) + 1;
    }
    return lines.join('\n');
  }

  const TEXT = {
    cutoff: 'Claude の返事が途中で切れ、続きを受け取れませんでした。',
    tooLarge: '1 つの手順が大きすぎて、Claude に送れませんでした。',
    noDuplicates: '重複の候補は見つかりませんでした。手順書は変更していません。',
  };

  // o: {
  //   ask(prompt, images, onText) → { text, truncated }（Claude の呼び出し。失敗は例外）
  //   bridge: { getMany(ids, { stepIds }), duplicates(ids), apply(ops, { checklistId, attachments }) }
  //   ops: CLMOps, attachmentSection(list) → 添付資料の節の文字
  //   prepareImages(ids, room, maxEdge, skip) → { blobs, ids }
  //   editEdge・dupEdge（Claude に見せる画像の長辺。編集のための画像・重複の候補の画像）
  //   maxPromptBytes, imageRoom（編集と重複の候補に使える枚数。添付資料の画像を除いた数）, attachmentBlobs, attachedNames
  //   scope: { target（current・all・new）, checklistIds（対象の手順書。all は全部）, checklistId（既定の手順書）, selectedStepIds, label }
  //   instruction, dedupe, dedupeOnly（重複の整理だけ。候補がない時は送らず noDuplicates を返す）, today, attachments, wantsImages（画像の中身を見せるか）, selectedImages（選んだ手順の画像を見せる時の ID）
  //   revise（修正指示の節。ない時は null）, reportRule, onProgress({ round, rounds, again, changed }), notes（固定の注記）
  // }
  // 結果: { changes, rejected, created, deleted, undoIds, summaries, reviseReport, error（止めた時のエラー）, rounds, noDuplicates }
  async function run(o) {
    const ops = o.ops;
    const maxPrompt = o.maxPromptBytes || DEFAULT_MAX;
    const budget = maxPrompt - MARGIN;
    const res = { changes: [], rejected: [], created: [], deleted: [], undoIds: [], summaries: [], reviseReport: null, error: null, rounds: 0 };
    const sc = o.scope || {};
    const created = new Set();
    const scopeIds = () => (sc.target === 'all' ? undefined : (sc.checklistIds || []).concat([...created]));
    const defaultId = () => sc.checklistId || (created.size ? [...created][0] : null);
    const useDedupe = !!o.dedupe && sc.target !== 'new';

    const first = await o.bridge.getMany(scopeIds());
    const dups = useDedupe ? await o.bridge.duplicates(scopeIds()) : null;
    // 重複の整理だけを頼まれた時（dedupeOnly）、候補がなければ Claude に送らない（5.2）
    const hasGroups = (d) => !!d && ((d.images || []).length + (d.texts || []).length) > 0;
    const dedupeOnly = !!o.dedupeOnly && useDedupe;
    if (dedupeOnly && !hasGroups(dups)) { res.noDuplicates = true; return res; }
    const list = stepList(first);
    const imageIdsOf = (ids) => { const k = new Set(ids); return list.filter((x) => k.has(x.id)).flatMap((x) => x.images); };
    // 画像の中身を見せる画像（3.5）: 選んでいる手順の画像か、指示が画像のことなら対象の画像
    const editAll = o.selectedImages && o.selectedImages.length ? o.selectedImages : o.wantsImages ? list.flatMap((x) => x.images) : [];
    const editSet = new Set(editAll);
    const room = Math.max(0, o.imageRoom || 0);

    const base = (extra) => ops.editPrompt(Object.assign({
      outline: { checklists: [], others: [] }, instruction: o.instruction, duplicates: null, dedupe: useDedupe, today: o.today,
      scope: { checklistId: defaultId(), selectedStepIds: sc.selectedStepIds || [], label: sc.label },
      attachedImages: o.attachedNames || [], lineFormat: true, revise: o.revise || null, reportRule: o.reportRule || null,
    }, extra));
    const attachAll = o.attachmentSection(o.attachments || []);
    // 1 回で送れるか（12.2）
    const whole = base({ outline: first, duplicates: dups, notes: o.notes || '', attachments: attachAll });
    const oneShot = bytes(whole) <= budget && editAll.length <= room;
    let parts;
    let chunks;
    let toc = '';
    if (oneShot) {
      parts = [list.map((x) => x.id)];
      chunks = [o.attachments || []];
    } else {
      toc = tocText(first, Math.floor(budget / 4));
      const fixed = bytes(base({ job: `${toc}\n`.repeat(1), notes: o.notes || '' })) + 2048;
      const attachBytes = bytes(attachAll);
      const attachMax = Math.max(4096, Math.min(attachBytes, Math.floor((budget - fixed) / 2)));
      chunks = attachmentChunks(o.attachments || [], attachMax);
      const chunkMax = Math.max(...chunks.map((c) => bytes(o.attachmentSection(c))));
      const stepMax = Math.max(8192, budget - fixed - chunkMax - Math.floor(budget / 8));
      // 画像の枚数で区切る時は、中身を見せる画像（editSet）だけを数える
      const counted = list.map((x) => Object.assign({}, x, { images: x.images.filter((id) => editSet.has(id)) }));
      parts = splitSteps(counted, stepMax, editAll.length ? Math.max(1, room) : Infinity);
      if (!parts.length) parts = [[]];
      // 重複の整理だけの時は、重複の候補がある区切りだけを送る
      if (dedupeOnly) parts = parts.filter((ids) => hasGroups(partDuplicates(dups, ids)));
    }
    const rounds = parts.length * chunks.length;
    let k = 0;
    for (let p = 0; p < parts.length; p++) {
      for (let c = 0; c < chunks.length; c++) {
        k += 1;
        const stepSet = new Set(parts[p]);
        const labels = [];
        let again = false;
        for (;;) {
          if (o.onProgress) o.onProgress({ round: k, rounds, again, changed: res.changes.length });
          const pd = dups && c === 0 ? partDuplicates(dups, stepSet) : null; // 重複の整理は、区切りの最初の回だけ
          const want = new Set([...stepSet, ...(pd ? pd.extra : [])]);
          const full = await o.bridge.getMany(scopeIds(), { stepIds: [...want] });
          const ol = oneShot && !again ? full : partOutline(full, want, created);
          // 画像: 編集のための画像（この区切りの手順の画像）、重複の候補の画像
          const notes = o.notes ? [o.notes] : [];
          const editIds = (oneShot ? editAll : imageIdsOf([...stepSet])).filter((id) => editSet.has(id));
          const edit = await o.prepareImages(editIds, room, o.editEdge || 1024);
          if (edit.ids.length) {
            notes.push(`画像の中身を見られるよう、次の画像を、この順に添付しています: ${edit.ids.join(', ')}`);
            if (edit.ids.length < editIds.length) notes.push(`次の画像は、添付できる枚数を超えたため添付していません（中身が見えないため、editImage で図形を描かないでください）: ${editIds.filter((id) => !edit.ids.includes(id)).join(', ')}`);
          }
          let dupBlobs = [];
          const partDups = pd ? { images: pd.images.map((g) => ({ imageIds: g.imageIds, stepIds: g.stepIds })), texts: pd.texts.map((x) => ({ stepIds: x.stepIds, similarity: x.similarity })) } : null;
          if (partDups) {
            const pics = await o.prepareImages(partDups.images.flatMap((g) => g.imageIds), room - edit.blobs.length, o.dupEdge || 512, edit.ids);
            dupBlobs = pics.blobs;
            if (pics.ids.length) notes.push(`重複の候補の画像を、続けて次の順に添付しています: ${pics.ids.join(', ')}`);
          }
          if (edit.ids.length || dupBlobs.length) notes.push('添付資料の画像は、その後ろに添付しています。');
          const job = rounds > 1 ? [
            `手順書が長いため、依頼を ${rounds} 回に分けて送っています。これは ${k} 回目です。`,
            parts.length > 1 ? `この回で扱う手順は、下の「手順書」に載っている手順です（全体の目次は下のとおり）。ほかの手順は別の回で扱うので、変更しないでください。手順やフェーズの追加はしてかまいません。` : '',
            chunks.length > 1 ? `添付資料も長いため、区切って送っています。この回の添付資料は ${c + 1}/${chunks.length} 番目の区切りです。この区切りに書かれた内容を反映してください。` : '',
            toc ? `全体の目次:\n${toc}` : '',
          ].filter(Boolean).join('\n') : '';
          const prompt = base({
            outline: ol, duplicates: partDups, notes: notes.join('\n'), job,
            attachments: o.attachmentSection(chunks[c]),
            applied: labels.length ? `前の返事で、次の変更を適用しました（下の「手順書」は適用した後の内容です）。同じ変更を繰り返さず、残りの変更を続けて書いてください。\n${appliedText(labels, Math.floor(budget / 8))}` : '',
          });
          if (bytes(prompt) > maxPrompt) { res.error = TEXT.tooLarge; return res; }
          let answer;
          try {
            answer = await o.ask(prompt, edit.blobs.concat(dupBlobs, o.attachmentBlobs || []));
          } catch (e) {
            res.error = e;
            return res;
          }
          res.rounds += 1;
          const parsed = parseLines(answer && answer.text);
          let changed = 0;
          if (parsed.operations.length) {
            const r = await o.bridge.apply(parsed.operations, { checklistId: defaultId(), attachments: o.attachmentBlobs || [] });
            changed = r.changes.length;
            res.changes.push(...r.changes);
            res.rejected.push(...r.rejected);
            res.deleted.push(...(r.deleted || []));
            if (r.undoId) res.undoIds.push(r.undoId);
            for (const id of r.created || []) { created.add(id); res.created.push(id); }
            for (const ch of r.changes) {
              labels.push(ch.label);
              if (ch.stepId) stepSet.add(ch.stepId); // この回で追加した手順も、続きの回で見せる
            }
          }
          if (parsed.summary) res.summaries.push(parsed.summary);
          if (parsed.reviseReport) res.reviseReport = (res.reviseReport || []).concat(parsed.reviseReport);
          if (parsed.done) break;
          if (!changed) { res.error = TEXT.cutoff; return res; } // 続きを送っても進まない（12.3）
          again = true;
        }
      }
    }
    return res;
  }

  return { run, parseLines, splitSteps, splitText, attachmentChunks, partOutline, tocText, partDuplicates, appliedText, bytes, TEXT, MARGIN };
});
