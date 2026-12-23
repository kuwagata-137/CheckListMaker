// claude-approval.js — 反映の前に、削除と変更の件数を数え、反映する変更を選ぶ（CLMApproval。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 5 章・14.6。
//   - Claude の書いた操作の数ではなく、下書きの前後の手順書を比べて数える。
//   - 文字と画像がすべてなくなる手順は、手順が残っていても、削除に数える（中身が失われることは、削除と同じため）。
//   - 統合と、ほかの手順への画像の移動は、2 つの手順が変わっても、一覧の文と同じ 1 件と数える。同じ手順にほかの変更もある時は、その分を別に数える。
//   - 統合で消える手順は、文字がある時だけ削除に数える（統合では画像と注意だけが移り、ほかの文字は残らないため）。
//
// 関数一覧
//   measure(preview)                 件数を数える。preview は draft.preview() の戻り値。戻り値の形は 14.6 と、下の measure のとおり
//   total(m)                         変更と削除を合わせた件数。m は measure の戻り値
//   rowsOf(request, m)               変更の一覧の行。Map（unit の ID → 行の並び）。行の数は total(m) と同じ。1 つの unit に 2 行以上ある時は、分けて戻すと内容が失われる物
//   rowText(row)                     1 行の文。手順の番号を書き直した後（CLMChanges.renumber）は、もう一度呼ぶ
//   withoutDeletion(request, m)      ［削除以外を反映する］の unit { unitIds, excluded: { lists, steps, sections, changes } }。m は measure の戻り値
//   allUnits(request)                ［すべて反映する］の unit の ID
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const ops = require('../../checklist-ops.js');
    module.exports = factory(() => ops);
  } else root.CLMApproval = factory(() => root.CLMOps); // 読み込みの順序に左右されないよう、使う時に参照する
})(typeof globalThis !== 'undefined' ? globalThis : this, function (ops) {
  'use strict';
  const MANY = 20; // この件数以上の変更は、反映の前に確認する（docs/spec-v1.3.0.md 6-5）
  const STEP_FIELDS = [['text', '手順の内容'], ['caution', '注意'], ['time', '所要時間'], ['note', 'メモ'], ['body', '本文']];
  const FIELD = { image: '画像', imageMove: '画像の移動', move: '手順の移動', check: 'チェック', add: '手順の追加', emptyMerge: '文字のない手順の統合',
    section: 'フェーズ名', sectionAdd: 'フェーズの追加', sectionMove: 'フェーズの移動', sectionDelete: 'フェーズの削除',
    title: '題', category: '分類', cover: '表紙', create: '手順書の作成' };
  const FIELD_ORDER = STEP_FIELDS.map(([, label]) => label).concat(Object.values(FIELD));
  const text = (v) => String(v == null ? '' : v);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const itemsOf = (s) => (Array.isArray(s.items) ? s.items : []);
  const sectionsOf = (c) => (Array.isArray(c.sections) ? c.sections : []);
  // 統合で消えた手順を、削除に数えるか（それ以外の方法で消えた手順は、文字がなくても数える）
  const hasText = (it) => ['text', 'caution', 'note', 'time'].some((k) => text(it[k]).trim()) || !!ops().htmlToText(it.body || '').trim();

  const hasContent = (it) => hasText(it) || (it.images || []).length > 0;
  // 手順と一緒に消える中身。images は消える画像の枚数、moved はほかの手順に残る画像の枚数。統合の時は、画像と注意は統合先へ移るため、含めない
  const contentOf = (it, merged, lostImages) => ({ images: merged ? 0 : lostImages(it), moved: merged ? 0 : (it.images || []).length - lostImages(it), texts: STEP_FIELDS.filter(([k]) => k !== 'text' && !(merged && k === 'caution'))
    .filter(([k]) => (k === 'body' ? ops().htmlToText(it.body || '') : text(it[k])).trim()).map(([, label]) => label) });

  // 手順とフェーズの場所。no は、手順書の先頭から数えた番号
  function indexOf(lists) {
    const ix = { lists: new Map(), sections: new Map(), steps: new Map(), order: new Map(), moved: new Map() }; // moved は、movedIn が使う控え
    for (const c of lists) {
      let no = 0;
      ix.lists.set(c.id, c);
      ix.order.set(c.id, sectionsOf(c).map((s) => s.id));
      for (const s of sectionsOf(c)) {
        ix.sections.set(s.id, { c, s, home: c.id });
        ix.order.set(s.id, itemsOf(s).map((it) => it.id));
        for (const it of itemsOf(s)) ix.steps.set(it.id, { c, it, home: s.id, no: ++no });
      }
    }
    return ix;
  }
  // 位置が変わったか。別のフェーズへ移ったか、移動の操作（flagged）で、並びの中の位置が変わった時
  function movedIn(a, b, id, x, y, flagged) {
    if (x.home !== y.home) return true;
    if (!flagged.has(id)) return false;
    if (!b.moved.has(y.home)) b.moved.set(y.home, ops().movedItems(a.order.get(x.home), b.order.get(y.home), flagged));
    return b.moved.get(y.home).has(id);
  }

  // 変更の文の終わり。文（label）は、反映の前と後で書き方が変わるため、材料（parts）を見る
  const endOf = (c) => (c.parts ? c.parts.filter((x) => typeof x === 'string').pop() || '' : c.label);
  // 統合で消えた手順 → 統合先。lastOf は、続けて統合した時の最後の統合先
  const mergesOf = (changes) => new Map(changes.filter((c) => c.kind === 'mergeSteps').map((c) => [c.fromStepId, c.stepId]));
  function lastOf(into, id) {
    let to = into.get(id);
    for (const seen = new Set(); into.has(to) && !seen.has(to); to = into.get(to)) seen.add(to);
    return to;
  }

  // 戻り値: { needs, deletes, deletedLists, changed, fields, deletingUnitIds, byUnit }。
  // byUnit は、unit の ID → その unit の、削除を除いた変更の件数。deletedSections は、フェーズを削除する unit の ID（1 件ずつ）。どちらも withoutDeletion が使う。
  // goneSections は、手順と一緒に消えるフェーズ { unitId, id, title, listId, listTitle }（確認のカードの「削除する手順とフェーズ」に出す）。
  // emptiedSections は、手順を移して空にした後に消すフェーズの数（［削除以外を反映する］でも消えることを、確認のカードに書く）
  // items は、数えた物 { unitId, key }。件数と同じ数だけあり、rowsOf が変更の一覧の行にする。key は「step:手順の ID」「move:移動元 移動先」など。vanished は、変更の対象のうち、反映した後に残らない手順の ID
  function measure(preview) {
    const { request, changes } = preview;
    const [a, b] = [indexOf(preview.before), indexOf(preview.after)];
    const units = new Map(request.units.flatMap((u) => u.keys.map((k) => [k, u.id])));
    const unitOf = (type, id, ...lists) => units.get(`${type}:${id}`) || lists.map((cid) => units.get(`list:${cid}`)).find(Boolean) || null;
    const idsOf = (kind, key) => new Set(changes.filter((c) => c.kind === kind).map((c) => c[key]));
    const m = { needs: false, deletes: [], deletedLists: [], changed: 0, fields: [], deletingUnitIds: [], byUnit: {}, deletedSections: [], goneSections: [], emptiedSections: 0, items: [], vanished: [] };
    m.vanished = [...new Set(changes.map((c) => c.stepId).filter((id) => id && !b.steps.has(id)))];
    const fields = new Map();
    const count = (unitId, labels, key) => {
      m.changed += 1;
      m.items.push({ unitId, key });
      if (unitId) m.byUnit[unitId] = (m.byUnit[unitId] || 0) + 1;
      for (const label of labels) fields.set(label, (fields.get(label) || 0) + 1);
    };

    // 統合で消えた手順の、最後の統合先。統合先も消えた時は、移した画像も失われるため、削除とする（null）
    const into = mergesOf(changes);
    const mergedInto = (id) => { const to = lastOf(into, id); return to && b.steps.has(to) ? to : null; };

    // 消える画像の枚数。ほかの手順へ移した画像は、描き直した後も数えない
    const { sources } = request;
    const countOf = (ix, rootOf) => { const n = new Map(); for (const { it } of ix.steps.values()) for (const src of it.images || []) n.set(rootOf(src), (n.get(rootOf(src)) || 0) + 1); return n; };
    const had = countOf(a, (src) => src);
    const has = countOf(b, (src) => (had.has(src) ? src : sources.get(src)));
    const lostImages = (it) => (it.images || []).filter((src) => (has.get(src) || 0) < had.get(src)).length;

    // 1 つの文で書く変更（統合・画像の移動）の分。told は、その文で書いた、手順の欄（手順の ID と欄の名前）
    const told = new Set();
    const owned = new Set(); // その手順だけの変更の文がある欄（手順の ID と欄の名前）
    for (const c of changes) {
      if (['editImage', 'addImage', 'removeImage', 'copyImage', 'remakeImage'].includes(c.kind) || (c.kind === 'moveImage' && c.fromStepId === c.stepId)) owned.add(`${c.stepId}:${FIELD.image}`);
      if (c.kind === 'updateStep') for (const label of (/の([^の]+)を変更$/.exec(endOf(c)) || ['', ''])[1].split('・')) owned.add(`${c.stepId}:${label}`);
    }
    const tell = (stepId, ...labels) => { for (const label of labels) if (!owned.has(`${stepId}:${label}`)) told.add(`${stepId}:${label}`); };
    const imagesChanged = (id) => { const [x, y] = [a.steps.get(id), b.steps.get(id)]; return !!x && !!y && !same(x.it.images || [], y.it.images || []); };
    const moves = new Map(changes.filter((c) => c.kind === 'moveImage' && c.fromStepId !== c.stepId).map((c) => [`${c.fromStepId} ${c.stepId}`, c]));
    for (const c of moves.values()) {
      if (!imagesChanged(c.stepId) && !imagesChanged(c.fromStepId)) continue; // 移して元に戻したか、どちらの手順も残っていない
      count(unitOf('step', c.stepId) || unitOf('step', c.fromStepId) || unitOf('list', c.checklistId), [FIELD.imageMove], `move:${c.fromStepId} ${c.stepId}`);
      tell(c.stepId, FIELD.image);
      tell(c.fromStepId, FIELD.image);
    }
    const carried = new Map(); // 統合で消えた手順 → 統合先へ移した物（「画像 1 枚と注意」）
    for (const c of changes) if (c.kind === 'mergeSteps' && a.steps.has(c.fromStepId)) {
      tell(c.stepId, FIELD.image, '注意');
      carried.set(c.fromStepId, (/（([^（]+)を移動）$/.exec(endOf(c)) || ['', ''])[1]);
    }

    // 手順書。中の手順は、手順書の 1 件に含める。ほかの手順書へ移した手順と、統合した手順は含めない
    for (const [id, c] of a.lists) if (!b.lists.has(id)) {
      const items = sectionsOf(c).flatMap(itemsOf).filter((it) => !b.steps.has(it.id) && !mergedInto(it.id));
      m.items.push({ unitId: unitOf('list', id), key: `list:${id}` });
      m.deletedLists.push({ unitId: unitOf('list', id), id, title: text(c.title), steps: items.length, images: items.reduce((n, it) => n + lostImages(it), 0) });
    }
    for (const [id, c] of b.lists) {
      const old = a.lists.get(id);
      if (!old) { count(unitOf('list', id), [FIELD.create], `list:${id}`); continue; }
      const unitId = unitOf('meta', id, id);
      if (text(old.title) !== text(c.title)) count(unitId, [FIELD.title], `title:${id}`);
      if (text(old.category) !== text(c.category)) count(unitId, [FIELD.category], `category:${id}`);
      if (!same(old.coverPage, c.coverPage)) count(unitId, [FIELD.cover], `cover:${id}`);
    }

    // フェーズ。作成・削除した手順書の中のフェーズは、手順書の 1 件に含める
    const movedSections = idsOf('moveSection', 'sectionId');
    for (const [id, x] of a.sections) if (!b.sections.has(id) && b.lists.has(x.c.id)) { count(unitOf('section', id), [FIELD.sectionDelete], `section:${id}`); m.deletedSections.push(unitOf('section', id)); m.goneSections.push({ unitId: unitOf('section', id), id, title: text(x.s.title), listId: x.c.id, listTitle: text(x.c.title) }); }
    for (const [id, y] of b.sections) {
      const x = a.sections.get(id);
      if (!x) { if (a.lists.has(y.c.id)) count(unitOf('section', id), [FIELD.sectionAdd], `section:${id}`); continue; }
      const labels = [];
      if (text(x.s.title) !== text(y.s.title)) labels.push(FIELD.section);
      if (movedIn(a, b, id, x, y, movedSections)) labels.push(FIELD.sectionMove);
      if (labels.length) count(unitOf('section', id), labels, `section:${id}`);
    }

    // 消えた手順
    const drop = (d) => { m.deletes.push(d); m.items.push({ unitId: d.unitId, key: `step:${d.stepId}` }); };
    for (const [id, x] of a.steps) {
      if (b.steps.has(id)) continue;
      const unitId = unitOf('step', id, x.c.id);
      const to = mergedInto(id);
      const merged = !!to;
      if (!merged && !b.lists.has(x.c.id)) continue; // 手順書と一緒に消えた手順
      if (merged && !hasText(x.it)) { count(unitId, [FIELD.emptyMerge], `step:${id}`); continue; }
      const target = merged ? a.steps.get(to) : null;
      drop({ unitId, stepId: id, no: x.no, text: text(x.it.text), listId: x.c.id, listTitle: text(x.c.title), merged, carried: merged ? carried.get(id) || '' : '', into: target ? { id: to, no: target.no, text: text(target.it.text), listId: target.c.id, listTitle: text(target.c.title) } : null, lost: contentOf(x.it, merged, lostImages) });
    }

    // 残った手順と、追加した手順
    const movedSteps = idsOf('moveStep', 'stepId');
    const resets = idsOf('resetChecks', 'checklistId');
    const resetBy = new Map(changes.filter((c) => c.kind === 'resetChecks').flatMap((c) => (c.steps || []).map((id) => [id, c.checklistId]))); // 一括でチェックを外した手順 → その手順書。待つ間に利用者が別の手順書へ移した手順も、一括の 1 件に含める
    const bulk = new Map(); // チェックだけの一括変更: 手順書の ID → unit の ID
    for (const [id, y] of b.steps) {
      const x = a.steps.get(id);
      const unitId = unitOf('step', id, y.c.id, x && x.c.id);
      if (!x) { if (a.lists.has(y.c.id)) count(unitId, [FIELD.add], `step:${id}`); continue; }
      if (!hasContent(y.it) && (hasText(x.it) || lostImages(x.it))) { // 画像を移しただけの時は、失われる物がない
        drop({ unitId, stepId: id, no: x.no, text: text(x.it.text), listId: x.c.id, listTitle: text(x.c.title), merged: false, carried: '', into: null, lost: contentOf(x.it, false, lostImages), emptied: true });
        continue;
      }
      const labels = STEP_FIELDS.filter(([k]) => text(x.it[k]) !== text(y.it[k])).map(([, label]) => label).filter((label) => !told.has(`${id}:${label}`));
      if (!same(x.it.images || [], y.it.images || []) && !told.has(`${id}:${FIELD.image}`)) labels.push(FIELD.image);
      if (movedIn(a, b, id, x, y, movedSteps)) labels.push(FIELD.move);
      if (!!x.it.done !== !!y.it.done) {
        const by = resetBy.get(id) || (resets.has(x.c.id) ? x.c.id : null);
        if (!labels.length && x.it.done && by) { bulk.set(by, unitId); continue; }
        labels.push(FIELD.check);
      }
      if (labels.length) count(unitId, labels, `step:${id}`);
    }
    for (const [id, unitId] of bulk) count(unitId, [FIELD.check], `reset:${id}`);

    m.fields = FIELD_ORDER.filter((label) => fields.has(label)).map((label) => ({ label, n: fields.get(label) }));
    m.deletingUnitIds = [...new Set(m.deletes.concat(m.deletedLists).map((d) => d.unitId).filter(Boolean))];
    // 手順を移した後に消したフェーズは、失われる物がないため、変更として見せる
    const kept = m.goneSections.filter((s) => !m.deletingUnitIds.includes(s.unitId));
    m.emptiedSections = kept.filter((s) => itemsOf(a.sections.get(s.id).s).some((it) => b.steps.has(it.id))).length;
    m.goneSections = m.goneSections.filter((s) => !kept.includes(s));
    m.needs = m.deletes.length > 0 || m.deletedLists.length > 0 || m.changed >= MANY;
    return m;
  }

  // 確認のカード・結果・上限のカードに書く件数。手順 1 件の変更は、何か所変えても 1 件と数える。統合と画像の移動は、1 つの文を 1 件と数える
  const total = (m) => m.changed + m.deletes.length + m.deletedLists.length;

  // ---- 変更の一覧の行（docs/spec-ai-panel.md 3.1） ----
  // 件数に数えた物（m.items）を 1 行ずつにし、それぞれに当てはまる変更を集める。数えた物から作るため、行の数と件数は必ず同じになる
  function rowsOf(request, m) {
    const into = mergesOf(request.changes);
    // 変更 → 数えた物の候補。先に書いた物から探す
    function keysOf(c) {
      const step = `step:${c.stepId}`;
      if (c.kind === 'mergeSteps') return [`step:${c.fromStepId}`, `step:${lastOf(into, c.fromStepId)}`, step];
      if (c.kind === 'moveImage' && c.fromStepId !== c.stepId) return [`move:${c.fromStepId} ${c.stepId}`, step, `step:${c.fromStepId}`];
      if (c.stepId) return [step];
      if (c.sectionId) return [`section:${c.sectionId}`];
      if (c.kind === 'resetChecks') return [`reset:${c.checklistId}`];
      if (c.kind === 'updateChecklist') return [`${c.was === undefined ? 'category' : 'title'}:${c.checklistId}`];
      return [`list:${c.checklistId}`, `cover:${c.checklistId}`];
    }
    const deleted = new Map(m.deletes.map((d) => [`step:${d.stepId}`, d]));
    const vanished = new Set(m.vanished);
    const rows = new Map();
    const byKey = new Map();
    const rest = []; // 数えた物に当てはまらない変更
    for (const { unitId, key } of m.items) {
      const row = { key, changes: [], deleted: null };
      byKey.set(key, row);
      if (!rows.has(unitId)) rows.set(unitId, []);
      rows.get(unitId).push(row);
    }
    for (const c of request.changes) {
      if (c.kind === 'clearCompleted' && c.steps) { // 一括で削除した手順は、1 件ずつの行にする
        for (const id of c.steps) { const row = byKey.get(`step:${id}`); if (row && deleted.has(`step:${id}`)) { row.changes.push(c); row.deleted = deleted.get(`step:${id}`); } }
        continue;
      }
      const row = keysOf(c).map((k) => byKey.get(k)).find(Boolean);
      if (row) row.changes.push(c); else rest.push(c);
    }
    for (const row of byKey.values()) {
      // 削除・統合で消えた手順の行には、消えたことだけを書く（その前に変えた文字や位置は、残らないため）。統合先へ移る注意と画像の変更と、残る手順へ移した画像は書く
      const gone = row.changes.find((c) => (row.deleted ? c.kind === 'clearCompleted' : c.kind === 'deleteStep' || (c.kind === 'mergeSteps' && row.key === `step:${c.fromStepId}`)));
      if (gone) row.changes = row.changes.filter((c) => c === gone || (c.kind === 'moveImage' && !vanished.has(c.stepId)) || (gone.kind === 'mergeSteps' && (/Image$|^mergeSteps$/.test(c.kind) || (c.kind === 'updateStep' && /[の・]注意[を・]/.test(endOf(c))))));
      // 画像だけの手順の画像を移し、移した先で消した時。元の手順は空になるが、その手順の変更の文がない
      if (!row.changes.length && deleted.has(row.key)) {
        row.deleted = deleted.get(row.key);
        row.changes = request.changes.filter((c) => c.kind === 'moveImage' && `step:${c.fromStepId}` === row.key).slice(0, 1);
      }
    }
    // ほかの手順を通って移った画像など。結果に残る変更は、同じ unit の、同じ手順の行（なければ最初の行）に続けて書く
    if (rest.length) {
      const unitOf = new Map(request.units.flatMap((u) => u.changes.map((c) => [c, u.id])));
      for (const c of rest) {
        const to = c.kind === 'mergeSteps' ? lastOf(into, c.fromStepId) : c.stepId;
        const list = rows.get(unitOf.get(c));
        if (!list || vanished.has(to)) continue;
        const ids = [c.stepId, c.fromStepId].filter(Boolean);
        (list.find((row) => row.changes.some((x) => ids.includes(x.stepId) || ids.includes(x.fromStepId))) || list[0]).changes.push(c);
      }
    }
    const at = new Map(request.changes.map((c, i) => [c, i])); // 1 つの unit の中は、適用した順に並べる
    for (const row of byKey.values()) row.changes.sort((x, y) => at.get(x) - at.get(y));
    for (const list of rows.values()) list.sort((x, y) => (at.get(x.changes[0]) || 0) - (at.get(y.changes[0]) || 0));
    return rows;
  }
  // 同じ手順への変更は、手順の名前を 1 回だけ書いてつなぐ（「手順 1「申請する」のメモを変更、画像を 1 枚削除」）
  function rowText({ changes, deleted }) {
    // 最後の手順の名前より後の文。材料が 2 つ以上に分かれていることもある（「の画像を編集（…」と「）」）
    const endOfRow = (c) => { const parts = (c.parts || []).map((p) => (p && p.screen ? p.screen : p)); return parts.slice(parts.findLastIndex((p) => typeof p !== 'string') + 1).join(''); };
    const namesOf = (c) => ((/^の(.+)を変更$/.exec(endOfRow(c)) || [])[1] || '').split('・').filter(Boolean);
    const tailOf = (c) => { const x = endOfRow(c) + (c.time ? ops().timeNote(namesOf(c), c.time) : ''); return c.label.endsWith(x) ? x : ''; };
    if (deleted && deleted.emptied) {
      const at = changes.length ? changes[0].label.indexOf('」の画像を') : -1;
      return `${at < 0 ? `手順 ${deleted.no}「${ops().short(deleted.text)}」` : changes[0].label.slice(0, at + 1)}の画像を ${deleted.lost.images} 枚削除`;
    }
    const out = [];
    let head = null;
    const seen = new Map(); // 手順の名前を除いた文 → 書いた所と、同じ文の数。名前の付いた先頭の文と、名前のない後の文が、同じ内容で並ばないようにする
    let fields = null; // この行の手順の、文字の変更。2 回以上ある時は、欄の名前を 1 つの文にまとめる（統合で消えた手順の変更は、tidy ではまとまらない）
    for (const c of changes) {
      const tail = tailOf(c);
      if (deleted && c.kind === 'clearCompleted') { out.push(`${c.label.slice(0, c.label.length - tail.length)}手順 ${deleted.no}「${ops().short(deleted.text)}」を削除（チェックの付いた手順の一括削除）`); continue; }
      const mine = tail ? c.label.slice(0, c.label.length - tail.length) : '';
      const again = !!mine && mine === head && /^[のを]/.test(tail);
      if (mine && !out.length) head = mine;
      const own = !!mine && mine === head;
      const list = own && c.kind === 'updateStep' ? namesOf(c) : [];
      if (list.length) {
        if (fields) { fields.names = [...new Set(fields.names.concat(list))]; fields.time = c.time || fields.time; out[fields.at] = `${fields.before}${fields.names.join('・')}を変更${fields.time ? ops().timeNote(fields.names, fields.time) : ''}`; continue; }
        fields = { at: out.length, before: again ? '' : `${mine}の`, names: list, time: c.time };
      }
      const key = own ? tail : c.label;
      const same = seen.get(key);
      if (same) { // 同じ文は、画像の枚数をまとめて 1 回だけ書く
        same.n += 1;
        const text = c.kind === 'removeImage' ? same.text.replace(/の画像を 1 枚削除$/, `の画像を ${same.n} 枚削除`) : c.kind === 'copyImage' ? same.text.replace('の画像を', `の画像 ${same.n} 枚を`) : same.text;
        out[same.at] = same.cut ? text.slice(1) : `${same.before}${text}`;
        continue;
      }
      seen.set(key, { at: out.length, n: 1, text: key, cut: again, before: own && !again ? mine : '' });
      out.push(again ? tail.slice(1) : c.label);
    }
    return out.join('、');
  }

  const allUnits = (request) => request.units.filter((u) => u.keys.length).map((u) => u.id);
  // 削除を含む unit を、丸ごと除く。unit は、分けると内容が失われる物を 1 件にまとめてある（claude-changes.js）
  function withoutDeletion(request, m) {
    const out = new Set(m.deletingUnitIds);
    const sections = m.deletedSections.filter((id) => out.has(id)).length;
    return { unitIds: allUnits(request).filter((id) => !out.has(id)),
      excluded: { lists: m.deletedLists.length, steps: m.deletes.length, sections, changes: m.deletingUnitIds.reduce((n, id) => n + (m.byUnit[id] || 0), 0) - sections } };
  }

  return { measure, total, rowsOf, rowText, withoutDeletion, allUnits, MANY };
});
