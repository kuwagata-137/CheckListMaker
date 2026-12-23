// Claude 版の画面の中で動かす、偽の下書きと偽の承認（docs/design-ai-editing.md 14.1・14.2・14.6 の約束どおりの形）。
// aiBridge.openDraft と CLMApproval がまだない時だけ入れる。本物がある時は、何もしない。
// 画像は、本物の aiBridge.apply で描く（描いている間だけ、画面の手順書を下書きに入れ替える）。
// 使い方: 画面では、指示欄の部品の後に、スクリプトとして読み込む。Node では require して、approval と forward を使う。
(function () {
  'use strict';
  const node = typeof module === 'object' && !!module.exports;
  const Ops = node ? require('../checklist-ops.js') : window.CLMOps;
  const Changes = node ? require('../artifact/src/claude-changes.js') : window.CLMChanges;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const itemsOf = (lists) => lists.flatMap((c) => (c.sections || []).flatMap((s) => (s.items || []).map((it) => ({ it, sid: s.id, c }))));

  function forward(checklists, request, ids) {
    if (Changes.forward) return Changes.forward(checklists, request, ids, {});
    const layers = request.layers.slice().reverse().map((l) => Object.assign({}, l, { touch: new Map([...l.touch].map(([k, e]) => [k, Object.assign({}, e, { before: e.after, after: e.before })])) }));
    const displaced = new Set(layers.flatMap((l) => [...l.touch].filter(([, e]) => e.before && (!e.after || e.moved)).map(([k]) => k)));
    const r = Changes.undo(checklists, Object.assign({}, request, { layers, first: new Map(), order: request.orderAfter, orderAfter: request.order, displaced }), ids, {});
    return Object.assign(r, { failed: r.failed.map((f) => ({ id: f.id, reason: /編集/.test(f.reason) ? 'Claude に送った後に編集されたため、反映しませんでした。' : '入れる先のフェーズか手順書が削除されているため、反映しませんでした。' })) });
  }

  // ---- 承認 -------------------------------------------------------------------------
  const FIELDS = [['text', '手順の内容'], ['caution', '注意'], ['time', '所要時間'], ['body', '本文'], ['note', 'メモ'], ['images', '画像']];
  const hasText = (it) => ['text', 'caution', 'note'].some((k) => String(it[k] || '').trim()) || !!Ops.htmlToText(it.body || '').trim();
  const approval = {
    allUnits: (request) => request.units.filter((u) => u.keys.length).map((u) => u.id),
    withoutDeletion(request, measure) {
      const out = new Set(measure.deletingUnitIds);
      const cut = request.units.filter((u) => out.has(u.id));
      return { unitIds: approval.allUnits(request).filter((id) => !out.has(id)), excluded: { deletes: measure.deletes.length, changes: cut.reduce((n, u) => n + u.labels.length, 0) - measure.deletes.length } };
    },
    measure({ request, before, after, changes }) {
      const unitOf = (key) => (request.units.find((u) => u.keys.includes(key)) || { id: '' }).id;
      const was = new Map();
      for (const c of before) itemsOf([c]).forEach((x, i) => was.set(x.it.id, Object.assign(x, { no: i + 1 })));
      const now = new Map(itemsOf(after).map((x) => [x.it.id, x]));
      const merged = new Map(changes.filter((c) => c.kind === 'mergeSteps').map((c) => [c.fromStepId, c.stepId]));
      const deletes = [];
      const fields = new Map();
      const add = (label) => fields.set(label, (fields.get(label) || 0) + 1);
      let changed = 0;
      for (const [id, x] of was) {
        if (now.has(id)) {
          const y = now.get(id).it;
          const diff = FIELDS.filter(([k]) => JSON.stringify(x.it[k] || '') !== JSON.stringify(y[k] || ''));
          diff.forEach(([, label]) => add(label));
          if (diff.length) changed += 1;
          continue;
        }
        const to = merged.get(id);
        if (to && !hasText(x.it)) { changed += 1; add('文字のない手順の統合'); continue; }
        const into = to && was.get(to);
        deletes.push({ unitId: unitOf(`step:${id}`), stepId: id, no: x.no, text: x.it.text, listTitle: x.c.title, merged: !!to, into: into ? { no: into.no, text: into.it.text } : null });
      }
      for (const [id] of now) if (!was.has(id)) { changed += 1; add('手順の追加'); }
      const ids = new Set(after.map((c) => c.id));
      const deletedLists = before.filter((c) => !ids.has(c.id)).map((c) => ({ unitId: unitOf(`list:${c.id}`), id: c.id, title: c.title }));
      return { needs: deletes.length + deletedLists.length > 0 || changed >= 20, deletes, deletedLists, changed, fields: [...fields].map(([label, n]) => ({ label, n })),
        deletingUnitIds: [...new Set(deletes.concat(deletedLists).map((x) => x.unitId))] };
    },
  };

  // ---- 下書き -----------------------------------------------------------------------
  function openDraft(app) {
    const { aiBridge: bridge, store } = app;
    let base = clone(store.state.checklists);
    const state = { checklists: clone(base), settings: clone(store.state.settings || {}) };
    let changes = [];
    let made = null;
    let tail = Promise.resolve();
    // 画面の手順書を下書きに入れ替えて、本物の aiBridge を動かす。重ならないよう、1 つずつ行う
    const inside = (work) => {
      const task = tail.then(async () => {
        const real = store.state;
        store.state = state;
        store.commit = (edit) => edit(state); // 保存も描き直しもしない
        try { return await work(); } finally { store.state = real; delete store.commit; }
      });
      tail = task.catch(() => {});
      return task;
    };
    const find = (id) => { const m = /^(.*)#(\d+)$/.exec(id) || []; const x = itemsOf(state.checklists).find((y) => y.it.id === m[1]); return x && (x.it.images || [])[Number(m[2])]; };
    function areaOf(op) {
      const box = [...(op.add || []), ...(op.update || []), ...(op.mosaic || [])].filter((s) => Number.isFinite(s.x) && Number.isFinite(s.w));
      if (!box.length) return null;
      const x = Math.max(0, Math.min(...box.map((s) => s.x)) - 5);
      const y = Math.max(0, Math.min(...box.map((s) => s.y)) - 5);
      return { x, y, w: Math.min(100, Math.max(...box.map((s) => s.x + s.w)) + 5) - x, h: Math.min(100, Math.max(...box.map((s) => s.y + s.h)) + 5) - y };
    }
    const draft = {
      snapshot: () => null,
      getMany: (ids, o) => inside(() => bridge.getMany(ids, o)),
      duplicates: (ids) => inside(() => bridge.duplicates(ids)),
      pixels: (id) => inside(() => bridge.pixels(id)),
      image: (id, edge, o) => inside(async () => Object.assign(await bridge.image(id, edge), { area: (o && o.area) || null })),
      imageIdOf(ref) {
        for (const { it } of itemsOf(state.checklists)) { const i = (it.images || []).indexOf(ref); if (i >= 0) return `${it.id}#${i}`; }
        return null;
      },
      async apply(operations, o) {
        const r = await inside(() => bridge.apply(operations, { checklistId: o.checklistId, attachments: o.attachments, only: o.only || null }));
        made = null;
        changes = changes.concat(r.changes);
        const drawn = r.changes.filter((c) => c.kind === 'editImage').map((c) => ({ ref: find(c.imageId), stepId: c.stepId, area: areaOf(operations.find((x) => x.op === 'editImage' && x.imageId === c.imageId) || {}) })).filter((d) => d.ref);
        return { changes: r.changes, rejected: r.rejected, created: r.created, deleted: r.deleted, summary: '', undoId: null, updatedAt: {}, drawn };
      },
      preview() {
        if (!made) { const after = clone(state.checklists); made = { before: base, after, changes, request: Changes.build([{ before: base, after, changes }]) }; }
        return made;
      },
      rebase() {
        if (JSON.stringify(base) === JSON.stringify(store.state.checklists)) return { dropped: [] };
        const { request } = draft.preview();
        base = clone(store.state.checklists);
        const r = forward(clone(base), request, approval.allUnits(request));
        state.checklists = r.checklists;
        made = null;
        const lost = r.failed.map((f) => ({ id: f.id, labels: request.units.find((u) => u.id === f.id).labels, reason: f.reason }));
        changes = changes.filter((c) => !lost.some((u) => u.labels.includes(c.label)));
        return { dropped: lost };
      },
      async commit({ request, unitIds, ready, signal }) {
        if (ready) await ready();
        if (signal && signal.aborted) throw window.CLMJob.cancelError();
        const restore = app.settleFocus();
        const before = clone(store.state.checklists);
        const r = forward(before, request, unitIds);
        const unapplied = r.failed.map((f) => ({ id: f.id, labels: request.units.find((u) => u.id === f.id).labels, reason: f.reason }));
        const labels = request.units.filter((u) => r.done.includes(u.id)).flatMap((u) => u.labels);
        const did = changes.filter((c) => labels.includes(c.label));
        if (r.done.length) store.commit((s) => { s.checklists = r.checklists; });
        restore();
        const after = clone(store.state.checklists);
        const old = new Set(before.map((c) => c.id));
        const left = new Set(after.map((c) => c.id));
        return { ok: true, record: r.done.length ? { before, after, changes: did } : null, request: Changes.build([{ before, after, changes: did }]), changes: did,
          created: after.filter((c) => !old.has(c.id)).map((c) => c.id), deleted: [...old].filter((id) => !left.has(id)), unapplied };
      },
      dispose() { window.__fakeDrafts.disposed += 1; },
    };
    return draft;
  }

  if (node) { module.exports = { approval, forward }; return; }
  const install = () => {
    const app = window.__clmApp;
    window.__fakeDrafts = { disposed: 0 };
    if (!app.aiBridge.openDraft) app.aiBridge.openDraft = () => openDraft(app);
    if (!window.CLMApproval.measure) Object.assign(window.CLMApproval, approval);
  };
  if (window.__clmApp) install();
  else document.addEventListener('clm:ready', install, { once: true });
})();
