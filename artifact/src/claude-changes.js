// claude-changes.js — Claude の変更を手順単位にまとめ、個別に元に戻す（CLMChanges。画面に依存しない処理）
// 変更箇所の比較は claude-change-rows.js
//
// 仕様: docs/spec-ai-panel.md 3 章。
//   - 1 回分の依頼は、aiBridge.apply を何回か呼ぶことがある。1 回の適用の { before, after, changes } を「層」と呼ぶ。
//   - 層ごとに、変わった物（手順・フェーズ・手順書の題や表紙・手順書の全体）を、変更前後の控えと一緒に集める。
//   - 分けて戻すと内容が失われる物（統合した手順と統合先など）を 1 件（unit）にまとめる。
//   - 戻す時は、後の層から順に、今の内容が適用した後と同じことを確かめて、変更前の内容にする。
//
// 関数一覧
//   tidy(changes, before, after)    同じ指示の中で、後の変更で直した分をまとめた変更の並び（docs/spec-ai-panel.md 3.1）
//   build(records)                  1 回分の記録を作る { layers, units, changes }。unit は { id, labels, stepIds, changes }
//                                   record は { before, after, changes, sources }。sources（省略可）は、描き直した画像 → 元の画像の参照。物か Map で渡す。戻り値の sources は Map
//   remade(changes, pairs)          合成し直した画像の追加と、前の画像の削除を、1 つにまとめた変更の並び
//   programs(units, changes)        まとめて編集した分 [{ title, n, mixed }]。変更の program（claude-flow-make.js が付ける題）から数える。changes を渡すと、その変更だけを数える
//   undo(checklists, request, ids, { undone, now })  指定した unit を戻す { checklists, done: [id], failed: [{ id, reason }] }。undone は、前に戻した unit
//   forward(checklists, request, ids, { now })  undo の逆。別に作った変更（下書き）を、今の手順書に入れる。戻り値は undo と同じ形（docs/design-ai-editing.md 14.6）
//   carry(checklists, request, ids, { now })    forward の結果に、入れた変更 changes と、入れられなかった unit の unapplied [{ id, labels, reason, changes }] を加える
//   renumber(request, checklists, where)   反映した後の変更の文を、今の手順書に合わせて書き直す。文が変わった時は true（docs/spec-ai-panel.md 3.1）。where(手順書の ID, 題) は、手順の前に書く「「○○」の」
//   numbered(checklists)                   手順の番号（checklist-ops.js の stepNumbers）。番号と同じ時点の手順書を、sayWith が引けるようにする
//   sayWith(where, { forClaude })          受け付けなかった理由などを、今の手順書の番号と題で書く時の say（checklist-ops.js の reasonText）。forClaude は、図形の使えない項目を英語の名前のまま書く時
//   foresee(request, checklists, where)    反映の前に見せる変更の文と見出しを、今の手順書の番号で書き直す。追加する手順は「新しい手順」と書く
//   standing(checklists, request)   今の内容が、変更前と適用した後のどちらか（unit の id → 'before'・'after'・''）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const ops = require('../../checklist-ops.js');
    module.exports = factory(() => ops);
  } else root.CLMChanges = factory(() => root.CLMOps); // 読み込みの順序に左右されないよう、使う時に参照する
})(typeof globalThis !== 'undefined' ? globalThis : this, function (ops) {
  'use strict';
  const TEXT = {
    edited: '後で編集されているため、元に戻せません。',
    noPlace: '戻す先のフェーズか手順書が削除されているため、元に戻せません。',
  };
  const FORWARD_TEXT = {
    [TEXT.edited]: 'Claude に送った後に編集されたため、反映しませんでした。',
    [TEXT.noPlace]: '入れる先のフェーズか手順書が削除されているため、反映しませんでした。',
  };
  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const omit = (o, keys) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !keys.includes(k)));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const itemsOf = (s) => (Array.isArray(s.items) ? s.items : []);
  const sectionsOf = (c) => (Array.isArray(c.sections) ? c.sections : []);
  // 手順の内容の比較に使う形。完了のチェックは含めない。画像の編集データと原寸の画像の配列は、画像の枚数より短いことがあり、
  // 画面も操作の適用も長さをそろえるため、長さだけの違いは内容の違いとしない（文のない変更を一覧に出さないため）
  const PARALLEL = ['imagesFull', 'imageEdits'];
  function body(item) {
    const out = omit(item, ['done', ...PARALLEL]);
    const full = (key) => (item.images || []).map((_, i) => (item[key] || [])[i] || null);
    for (const key of PARALLEL) if (item && full(key).some(Boolean)) out[key] = full(key);
    return out;
  }
  const metaOf = (c) => omit(c, ['sections', 'updatedAt']);
  const listBody = (c) => ({ meta: metaOf(c), sections: sectionsOf(c).map((s) => ({ s: omit(s, ['items']), items: itemsOf(s).map(body) })) });
  const failure = (reason) => Object.assign(new Error(reason), { reason });

  // ---- 控えを作る -----------------------------------------------------------------
  // whole の手順書は、手順ごとに分けず、手順書の全体を 1 つの物として扱う。
  // prev は、前に並ぶ物の ID。並び（ids）を同じ親の物で共用し、その先頭から n 個とする（手順ごとに並びを写すと、手順の数の 2 乗の時間がかかるため）
  function indexOf(checklists, whole) {
    const ix = { list: new Map(), meta: new Map(), section: new Map(), step: new Map() };
    const idsOf = (list) => list.map((x) => x.id);
    const lists = idsOf(checklists);
    checklists.forEach((c, i) => {
      if (whole.has(c.id)) { ix.list.set(c.id, { value: c, prev: { ids: lists, n: i } }); return; }
      ix.meta.set(c.id, { cid: c.id, value: metaOf(c) });
      const sections = idsOf(sectionsOf(c));
      sectionsOf(c).forEach((s, si, all) => {
        const steps = idsOf(itemsOf(s));
        ix.section.set(s.id, { cid: c.id, value: omit(s, ['items']), prev: { ids: sections, n: si }, order: si, behind: si ? String(all[si - 1].title || '') : null }); // behind: 前のフェーズの名前（変更箇所に、移動先を書く）
        itemsOf(s).forEach((it, k) => ix.step.set(it.id, { cid: c.id, sid: s.id, value: it, prev: { ids: steps, n: k }, order: k }));
      });
    });
    return ix;
  }
  const copyOf = (e) => e && Object.assign({}, e, { value: clone(e.value) }); // 並び（prev）は書き換えないため、写さない
  const doneOf = (e) => !!(e && e.value.done);
  function differs(type, a, b) {
    if (!a || !b) return true;
    if (type === 'step') return a.sid !== b.sid || doneOf(a) !== doneOf(b) || !same(body(a.value), body(b.value));
    if (type === 'list') return !same(omit(a.value, ['updatedAt']), omit(b.value, ['updatedAt']));
    return !same(a.value, b.value);
  }
  // 1 回の適用で変わった物。戻り値: Map（'step:手順の ID' など → { type, id, before, after, moved }）
  function touchedIn(record, whole) {
    const a = indexOf(record.before, whole);
    const b = indexOf(record.after, whole);
    const moved = new Set(record.changes.filter((c) => c.kind === 'moveStep').map((c) => `step:${c.stepId}`)
      .concat(record.changes.filter((c) => c.kind === 'moveSection').map((c) => `section:${c.sectionId}`)));
    const rescued = new Set(record.before.filter((c) => whole.has(c.id)).flatMap(sectionsOf).flatMap(itemsOf).map((it) => it.id)); // 削除した手順書から移した手順も、移動とする
    const out = new Map();
    for (const type of ['list', 'meta', 'section', 'step']) {
      for (const id of new Set([...a[type].keys(), ...b[type].keys()])) {
        const x = a[type].get(id) || null;
        const y = b[type].get(id) || null;
        const key = `${type}:${id}`;
        const move = !!x && !!y && (moved.has(key) || (type === 'step' && x.sid !== y.sid)) || (type === 'step' && !x && rescued.has(id));
        if (move || differs(type, x, y)) out.set(key, { type, id, before: copyOf(x), after: copyOf(y), moved: move });
      }
    }
    return out;
  }

  // ---- 同じ指示の中で、Claude が自分で直した分をまとめる（3.1） ------------------------------
  //   - 追加した手順への変更は、手順の追加に含める。追加して消した手順とフェーズは、書かない
  //   - 同じ手順の文字を何度か変えた時は 1 つにする。元の文字に戻した欄は書かない。何度か移動した時は、最後の移動だけにする
  //   - 一括の操作（チェックの解除、チェックの付いた手順の削除）の件数は、指示の前と比べて変わった手順だけにする。
  //     チェックを外した手順に、ほかの変更もある時は、その手順の変更に「チェック」を加え、一括の件数に含めない（件数と、［元に戻す］で戻る範囲を合わせるため）
  //   - 消した手順とフェーズへの変更は、削除だけにする。フェーズ名と題は、最初の名前から最後の名前への変更にする
  //   - 消した手順書の中の変更は、手順書の削除だけにする。作った手順書の中の変更は、手順書の作成に含める。作って消した手順書は書かない
  // 同じ画像の編集は、下書き（index.html の openDraft）がまとめる。手順を統合した変更は、内容が移るため、まとめない
  const FIELD_OF = { 手順の内容: 'text', 注意: 'caution', メモ: 'note', 所要時間: 'time', 本文: 'body', チェック: 'done' };
  const OWN = ['addStep', 'updateStep', 'moveStep', 'deleteStep', 'editImage', 'addImage', 'removeImage', 'remakeImage'];
  const OWN_SECTION = ['addSection', 'renameSection', 'moveSection', 'deleteSection'];
  // 指示の中で追加し、削除した手順（途中の手順）を通った画像を、元の手順からの変更に書き直す。
  //   - 途中の手順と一緒に消えた画像: 「画像を 1 枚削除」（コピーした物は、書かない）
  //   - 途中の手順から別の手順へ移した画像: 元の手順からの移動（コピー）
  // 途中の手順へ統合した画像を外へ移した時は、元を 1 つに決められないため、そのまま書く
  function throughTemporary(changes, a, b) {
    const IMAGE = ['moveImage', 'copyImage'];
    const merges = changes.filter((c) => c.kind === 'mergeSteps');
    const [mergedFrom, mergedTo] = ['fromStepId', 'stepId'].map((key) => new Set(merges.map((c) => c[key])));
    const imageFrom = new Set(changes.filter((c) => IMAGE.includes(c.kind) && c.image).map((c) => c.image.from));
    const temporary = (id) => !a.step.has(id) && !b.step.has(id) && !mergedFrom.has(id) && !(mergedTo.has(id) && imageFrom.has(id));
    const held = new Map(); // 途中の手順 → その手順にある画像
    const out = [];
    const write = (c, { image, ...more }, parts) => Object.defineProperties(Object.assign({}, c, more), { parts: { value: parts }, image: { value: image } });
    const sourceOf = (c) => c.parts.slice(0, c.parts.indexOf('の画像を'));
    for (const c of changes) {
      if (c.kind === 'mergeSteps' && temporary(c.stepId)) continue; // 統合した手順も消えたため、削除として書く（下の told）
      if (!IMAGE.includes(c.kind) || !c.image || !c.parts.includes('の画像を')) { out.push(c); continue; }
      const here = held.get(c.image.from) || [];
      const entry = here.find((x) => x.src === c.image.src) || here[0]; // 途中で描き直した画像は、参照が違う
      let now = c;
      if (entry) {
        if (c.kind === 'moveImage') here.splice(here.indexOf(entry), 1);
        const kind = c.kind === 'copyImage' ? c.kind : entry.change.kind;
        const from = entry.change.image.from;
        if (from === c.stepId && kind === 'moveImage') continue; // 元の手順に戻した
        const to = c.parts.slice(c.parts.indexOf('の画像を') + 1, -1);
        now = write(c, { kind, fromStepId: kind === 'moveImage' ? from : undefined, image: { src: c.image.src, from } }, [...sourceOf(entry.change), 'の画像を', ...to, kind === 'moveImage' ? 'へ移動' : 'へコピー']);
      }
      if (!temporary(c.stepId)) { out.push(now); continue; }
      const mark = { src: c.image.src, change: now };
      held.set(c.stepId, (held.get(c.stepId) || []).concat(mark));
      out.push(mark); // 最後まで途中の手順にあった時は、この位置に書く
    }
    const lost = new Set([...held.values()].flat().filter((x) => x.change.kind === 'moveImage'));
    return out.flatMap((x) => (!x.change ? [x] : lost.has(x) ? [write(x.change, { image: null, kind: 'removeImage', stepId: x.change.image.from, fromStepId: undefined }, [...sourceOf(x.change), 'の画像を 1 枚削除'])] : []));
  }
  // 画像を移した先の手順を、後で削除して、画像も消えた物。元の手順の画像の削除として書く（途中の手順と一緒に消えた画像と同じ）
  function lostWithTarget(changes, a, b, after) {
    const left = new Set(after.flatMap(sectionsOf).flatMap(itemsOf).flatMap((it) => it.images || []));
    const first = new Set([...a.step.values()].flatMap((e) => e.value.images || []));
    const out = changes.filter((c) => c.image && c.image.from !== c.stepId);
    const merged = new Set(changes.filter((c) => c.kind === 'mergeSteps').map((c) => c.fromStepId));
    // 移した先から、さらに外へ出たかもしれない画像（描き直した画像は、参照が変わるため、元を決められない）
    const gaveAway = (id, src) => merged.has(id) || out.some((c) => c.image.from === id && (c.image.src === src || !first.has(c.image.src)));
    return changes.map((c) => {
      const from = c.fromStepId;
      if (c.kind !== 'moveImage' || !c.image || from === c.stepId || !a.step.has(from) || !b.step.has(from) || b.step.has(c.stepId) || left.has(c.image.src) || gaveAway(c.stepId, c.image.src)) return c;
      const parts = [...c.parts.slice(0, c.parts.findIndex((p) => p && p.id === from) + 1), 'の画像を 1 枚削除'];
      const one = Object.assign({}, c, { kind: 'removeImage', stepId: from, fromStepId: undefined });
      return Object.defineProperty(one, 'parts', { value: parts });
    });
  }
  function tidy(given, before, after) {
    const none = new Set();
    const [a, b] = [indexOf(before, none), indexOf(after, none)];
    const textOf = (e, name) => (FIELD_OF[name] === 'done' ? !!e.value.done : String(e.value[FIELD_OF[name]] || ''));
    const pictures = (e) => ['images', 'imagesFull', 'imageEdits'].map((k) => e.value[k] || []);
    const samePictures = (id) => a.step.has(id) && b.step.has(id) && same(pictures(a.step.get(id)), pictures(b.step.get(id)));
    // 指示の中で追加した手順（作った手順書の手順も同じ）の統合のうち、残っている手順の何も変えなかった物。統合した手順の追加と変更も、書かない
    const through = lostWithTarget(throughTemporary(given, a, b), a, b, after);
    const into = new Map(through.filter((c) => c.kind === 'mergeSteps').map((c) => [c.fromStepId, c.stepId]));
    function emptyMerge(c) {
      if (c.kind !== 'mergeSteps' || a.step.has(c.fromStepId)) return false;
      let to = c.stepId;
      for (const seen = new Set(); into.has(to) && !seen.has(to); to = into.get(to)) seen.add(to);
      if (!a.step.has(to)) return b.step.has(to) && !a.meta.has(b.step.get(to).cid); // 作った手順書の中の統合は、手順書の作成に含める
      return samePictures(to) && Object.keys(FIELD_OF).every((name) => textOf(a.step.get(to), name) === textOf(b.step.get(to), name));
    }
    const changes = through.filter((c) => !emptyMerge(c));
    const shared = new Set(changes.flatMap((c) => (c.fromStepId ? [c.stepId, c.fromStepId] : [])));
    const mergedAway = new Set(changes.filter((c) => c.kind === 'mergeSteps').map((c) => c.fromStepId));
    const lastOf = (kind, key) => new Map(changes.filter((c) => c.kind === kind).map((c) => [c[key], c]));
    const lastMove = { moveStep: lastOf('moveStep', 'stepId'), moveSection: lastOf('moveSection', 'sectionId') };
    const covers = new Map(); // 手順書の ID → 表紙の変更
    for (const c of changes) if (c.kind === 'updateCover') covers.set(c.checklistId, (covers.get(c.checklistId) || []).concat(c));
    const isCategory = (c) => c.kind === 'updateChecklist' && c.was === undefined;
    const lastCategory = new Map(changes.filter(isCategory).map((c) => [c.checklistId, c])); // 分類を 2 回変えた時は、最後の物だけを書く
    const withList = (id) => { const x = a.step.get(id); return !!x && !b.step.has(id) && !b.meta.has(x.cid); }; // 手順書と一緒に消えた手順
    // 変わった後の手順書に残らない手順で、残る手順書から消えた物でもない物（手順書と一緒に消えた手順と、追加して消した手順）
    const vanished = (id) => !b.step.has(id) && (!a.step.has(id) || withList(id));
    // 消した手順書・作った手順書の中だけで済む変更（手順書の 1 件に含める）
    const STEP_KINDS = [...OWN, 'mergeSteps', 'moveImage', 'copyImage'];
    const newStep = (id) => !a.step.has(id) && b.step.has(id) && !a.meta.has(b.step.get(id).cid);
    function inWholeList(c) {
      if (['createChecklist', 'duplicateChecklist'].includes(c.kind)) return !b.meta.has(c.checklistId);
      if (c.kind === 'deleteChecklist') return !a.meta.has(c.checklistId);
      if (STEP_KINDS.includes(c.kind)) {
        const ids = [c.stepId, c.fromStepId].filter(Boolean);
        // 追加して別の手順へ統合した手順は、内容が移るため残す
        return ids.every(vanished) ? !ids.some((id) => mergedAway.has(id) && !withList(id)) : ids.every((id) => newStep(id) || (vanished(id) && !withList(id)));
      }
      if (OWN_SECTION.includes(c.kind)) {
        const [x, y] = [a.section.get(c.sectionId), b.section.get(c.sectionId)];
        return x ? !b.meta.has(x.cid) : y ? !a.meta.has(y.cid) : true;
      }
      if (c.steps) return false; // 一括の操作は、手順ごとに数え直す（counted）
      return !!c.checklistId && !(a.meta.has(c.checklistId) && b.meta.has(c.checklistId)); // 題・分類・表紙・改訂履歴
    }
    const updates = new Map(); // 手順の ID → 文字の変更
    for (const c of changes) if (c.kind === 'updateStep') updates.set(c.stepId, (updates.get(c.stepId) || []).concat(c));
    const orders = [before, after].map(orderOf);
    const swapped = new Map(); // 手順書かフェーズ → 実際に位置が変わった物
    // 元と同じ位置へ移動した物。並びも内容も変わらない
    function stayed(id, x, y) {
      if (!x || !y || (x.sid || x.cid) !== (y.sid || y.cid)) return false;
      const home = x.sid || x.cid;
      if (!swapped.has(home)) swapped.set(home, ops().movedItems(...orders.map((o) => o.get(home)), new Set(lastMove[x.sid ? 'moveStep' : 'moveSection'].keys())));
      return !swapped.get(home).has(id);
    }
    // 画像の移動・コピー・削除のうち、関わる手順（コピーは、コピー先）の画像が、前後で同じ物（元に戻した物、同じ位置への移動）
    // 画像を受け取った後に、ほかの手順へ渡した手順。渡した先が変わる時は、そこまでの移り方が分かるように残す
    const passed = new Set(changes.filter((c) => c.image && c.image.from !== c.stepId && b.step.has(c.stepId) && !samePictures(c.stepId)).map((c) => c.image.from));
    const undoneImage = (c) => ['moveImage', 'copyImage', 'removeImage'].includes(c.kind) && (c.kind === 'copyImage' ? [c.stepId] : [c.stepId, c.fromStepId, c.image && c.image.from].filter(Boolean)).every(samePictures)
      && !(c.image && c.image.from !== c.stepId && passed.has(c.stepId));
    function keep(c) {
      if (inWholeList(c) || undoneImage(c) || (isCategory(c) && lastCategory.get(c.checklistId) !== c)) return false;
      if (c.kind === 'copyImage' && !b.step.has(c.stepId) && !mergedAway.has(c.stepId)) return false; // コピーした先の手順を消した
      if (c.kind === 'moveImage' && c.image && c.image.from === c.stepId && !b.step.has(c.stepId)) return false; // 画像の順番を変えた手順を消した
      if (OWN_SECTION.includes(c.kind)) {
        const [x, y] = [a.section.has(c.sectionId), b.section.has(c.sectionId)];
        if (!x) return y && c.kind === 'addSection';
        if (!y) return c.kind === 'deleteSection';
        return c.kind !== 'moveSection' || (lastMove.moveSection.get(c.sectionId) === c && !stayed(c.sectionId, a.section.get(c.sectionId), b.section.get(c.sectionId)));
      }
      if (!OWN.includes(c.kind)) return true;
      const [x, y] = [a.step.has(c.stepId), b.step.has(c.stepId)];
      if (shared.has(c.stepId) && !(x && y)) return true;
      if (!x) return y && c.kind === 'addStep';
      if (!y) return c.kind === 'deleteStep' && !withList(c.stepId);
      return c.kind !== 'moveStep' || (lastMove.moveStep.get(c.stepId) === c && !stayed(c.stepId, a.step.get(c.stepId), b.step.get(c.stepId)));
    }
    // 同じ手順の文字の変更を 1 つにする。変わった欄がなければ null
    function joined(list) {
      const [x, y] = [a.step.get(list[0].stepId), b.step.get(list[0].stepId)];
      const given = new Set(list.flatMap((c) => /^の(.+)を変更$/.exec(c.parts[c.parts.length - 1])[1].split('・')));
      const size = given.size;
      if (reset.has(list[0].stepId)) given.add('チェック');
      const names = Object.keys(FIELD_OF).filter((name) => given.has(name) && textOf(x, name) !== textOf(y, name));
      if (!names.length) return null;
      if (list.length < 2 && names.length === size && given.size === size) return list[0];
      const program = list.map((x) => x.program).filter(Boolean).pop(); // プログラムの変更を、後の操作で直した時も、印を残す
      const c = Object.assign({}, list[0], program && { program });
      return Object.defineProperty(c, 'parts', { value: [...list[0].parts.slice(0, -1), `の${names.join('・')}を変更`] });
    }
    const withParts = (c, parts) => Object.defineProperty(Object.assign({}, c), 'parts', { value: parts });
    const titles = [a, b].flatMap((ix) => [...ix.meta.values()].map((e) => e.value.title));
    const named = new Map(given.flatMap((c) => c.parts || []).filter((p) => p && p.list).map((p) => [p.list, p.text])); // 対象の手順書は、題を省く
    const whereOf = (e) => ({ list: e.cid, title: e.value.title, text: named.has(e.cid) ? named.get(e.cid) : `「${ops().shortTitle(e.value.title, titles)}」の` });
    // 手順書の作成の文。中の変更を含めた、最後の題・件数・分類で書く
    function creation(c) {
      const { value } = b.meta.get(c.checklistId);
      const secs = after.find((x) => x.id === c.checklistId).sections;
      const title = ops().shortTitle(value.title, titles);
      const category = value.category ? `、分類「${ops().short(value.category)}」` : '';
      return Object.assign({}, c, { label: c.kind === 'duplicateChecklist' ? c.label.replace(/を複製して「.*」を作成$/, `を複製して「${title}」を作成`)
        : c.label.replace(/^手順書「.*」を作成（フェーズ \d+、手順 \d+(、分類「.*?」)?）/, `手順書「${title}」を作成（フェーズ ${secs.length}、手順 ${secs.flatMap(itemsOf).length}${category}）`) });
    }
    // 一括の操作の件数を、数える手順に合わせて書き直す。1 件もない時は null
    function counted(c, steps) {
      if (!steps.length) return null;
      return Object.defineProperty(withParts(c, [...c.parts.slice(0, -1), last(c.parts).replace(/（\d+ 件）$/, `（${steps.length} 件）`)]), 'steps', { value: steps });
    }
    const kept = changes.filter(keep);
    // まとめてチェックを外した手順（指示の前にチェックがあり、今はない物）
    const reset = new Set(changes.filter((c) => c.kind === 'resetChecks').flatMap((c) => c.steps || []).filter((id) => a.step.has(id) && b.step.has(id) && doneOf(a.step.get(id)) && !doneOf(b.step.get(id))));
    const keptMoves = new Set(kept.filter((c) => c.kind === 'moveStep').map((c) => c.stepId));
    const edited = (id) => { const [x, y] = [a.step.get(id), b.step.get(id)]; return x.sid !== y.sid || !same(body(x.value), body(y.value)) || keptMoves.has(id); };
    const out = [];
    const renamed = new Set();
    const seen = new Set();
    for (const c of kept) {
      if (c.kind === 'clearCompleted' && c.steps) {
        const one = counted(c, c.steps.filter((id) => (a.step.has(id) ? !withList(id) : shared.has(id))));
        if (one) out.push(one);
      } else if (c.kind === 'resetChecks' && c.steps) {
        const mine = c.steps.filter((id) => reset.has(id) && !seen.has(id)); // 続けて 2 回外した時に、同じ手順を 2 回数えない
        mine.forEach((id) => seen.add(id));
        const alone = mine.filter((id) => !edited(id));
        const one = counted(c, alone);
        if (one) out.push(one);
        const only = new Set(alone);
        for (const id of mine) {
          if (only.has(id) || updates.has(id)) continue; // 文字の変更がある手順は、その文に加える
          const y = b.step.get(id);
          out.push(Object.defineProperty({ kind: 'updateStep', stepId: id, checklistId: y.cid, label: '' }, 'parts', { value: [c.parts[0], { id, text: '', at: 'after' }, 'のチェックを変更'] }));
        }
      } else if (c.kind === 'updateStep' && a.step.has(c.stepId) && b.step.has(c.stepId)) {
        if (reset.has(c.stepId) && !edited(c.stepId)) continue; // チェックだけの変更は、一括の変更に書いてある
        const list = updates.get(c.stepId);
        const one = list[0] === c && joined(list);
        if (one) out.push(one);
      } else if (c.kind === 'addSection') { // 追加した後に名前を変えた時は、最後の名前で書く
        out.push(withParts(c, [c.parts[0], `フェーズ「${ops().short(b.section.get(c.sectionId).value.title)}」を追加`]));
      } else if (c.kind === 'createChecklist' || c.kind === 'duplicateChecklist') out.push(creation(c));
      else if (c.kind === 'deleteChecklist') out.push(Object.assign({}, c, { label: `手順書「${ops().shortTitle(a.meta.get(c.checklistId).value.title, titles)}」を削除` })); // 題を変えた後に削除した時も、元の題で書く
      else if (c.kind === 'updateCover' && c.parts) { // 表紙を何回かに分けて変えた時は、最後の題の手順書で、変えた物を 1 つの文に書く
        const list = covers.get(c.checklistId);
        if (last(list) === c) out.push(list.length < 2 ? c : withParts(c, [...c.parts.slice(0, -1), `表紙を変更（${[...new Set(list.flatMap((d) => /（(.*)）$/.exec(last(d.parts))[1].split('・')))].join('・')}）`]));
      } else if (c.was === undefined) out.push(c);
      else {
        const key = `${c.kind}:${c.sectionId || c.checklistId}`;
        if (renamed.has(key)) continue;
        renamed.add(key);
        const list = changes.filter((d) => d.was !== undefined && d.kind === c.kind && d.sectionId === c.sectionId && d.checklistId === c.checklistId);
        const end = list[list.length - 1];
        const now = c.sectionId ? b.section.get(c.sectionId) : b.meta.get(c.checklistId);
        if (now && now.value.title === c.was) continue; // 元の名前に戻した
        const to = now ? now.value.title : c.was;
        const others = [c.was, to].concat(c.sectionId ? [] : titles);
        const [was, is] = [c.was, to].map((t) => ops().shortTitle(t, others));
        out.push(Object.defineProperty(withParts(end, [...end.parts.slice(0, -4), was, end.parts[end.parts.length - 3], now ? is : end.parts[end.parts.length - 2], last(end.parts)]), 'was', { value: c.was }));
      }
    }
    // ほかの手順書へ移した後に、その手順書と一緒に消えた手順と、消えた手順書から移した新しい手順は、削除と追加として書く
    const told = new Set(out.flatMap((c) => (c.kind === 'deleteStep' || c.kind === 'addStep' ? [c.stepId] : c.kind === 'mergeSteps' ? [c.fromStepId] : c.kind === 'clearCompleted' ? c.steps || [] : [])));
    for (const [from, to, kind, at, text] of [[a, b, 'deleteStep', 'before', 'を削除'], [b, a, 'addStep', 'after', 'を追加']]) {
      for (const [id, e] of from.step) {
        if (to.step.has(id) || !to.meta.has(e.cid) || told.has(id)) continue;
        out.push(Object.defineProperty({ kind, stepId: id, checklistId: e.cid, label: '' }, 'parts', { value: [whereOf(from.meta.get(e.cid)), { id, text: '', at }, kind === 'deleteStep' && (e.value.images || []).length ? `を削除（画像 ${e.value.images.length} 枚を含む）` : text] }));
      }
    }
    // 手順の名前は、消した手順は指示の前、ほかは反映した後の名前にそろえる
    for (const p of out.flatMap((c) => c.parts || []).filter((x) => x && x.id)) {
      const e = (p.at === 'before' ? [a, b] : [b, a]).map((ix) => ix.step.get(p.id)).find(Boolean);
      const holds = e && String(e.value.text || '').trim() ? e : a.step.get(p.id) || e; // 手順の内容を空にした時は、元の内容で書く
      if (e) p.text = ops().short(holds.value.text);
    }
    return out;
  }

  // 合成し直した画像の追加と、前に合成した画像の削除を、「合成した画像を作り直し」の 1 つにする。pairs: 削除の変更 → 追加の変更
  function remade(changes, pairs) {
    const adds = new Set([...pairs].filter(([gone, add]) => changes.includes(gone) && changes.includes(add)).map(([, add]) => add));
    if (!adds.size) return changes;
    return changes.filter((c) => !adds.has(pairs.get(c))).map((c) => (!adds.has(c) ? c
      : Object.defineProperty(Object.assign({}, c), 'parts', { value: [...c.parts.slice(0, -1), last(c.parts).replace('に合成した画像を追加', 'の合成した画像を作り直し')] })));
  }

  // ---- 1 件にまとめる ----------------------------------------------------------------
  function makeGroups() {
    const parent = new Map();
    const top = (k) => {
      let x = k;
      while (parent.get(x) !== x) x = parent.get(x);
      for (let y = k; y !== x;) { const up = parent.get(y); parent.set(y, x); y = up; } // 次に探す時のために、近道にする
      return x;
    };
    const add = (k) => { if (!parent.has(k)) parent.set(k, k); };
    return { add, has: (k) => parent.has(k), top, join: (p, q) => { if (parent.has(p) && parent.has(q)) parent.set(top(q), top(p)); }, keys: () => [...parent.keys()] };
  }
  // 全体として扱う手順書の中の手順・フェーズ → 手順書
  function insideWhole(touch) {
    const map = new Map();
    for (const e of touch.values()) {
      if (e.type !== 'list') continue;
      for (const s of [e.before, e.after].flatMap((side) => (side ? sectionsOf(side.value) : []))) {
        map.set(`section:${s.id}`, `list:${e.id}`);
        for (const it of itemsOf(s)) map.set(`step:${it.id}`, `list:${e.id}`);
      }
    }
    return map;
  }
  // 全体として扱う 2 冊の間で移った手順（削除した手順書から、作成した手順書へ移した時など）。片方だけを戻すと、同じ手順が 2 か所に現れる
  function joinWhole(groups, layers) {
    const home = new Map(); // 手順の ID → 手順書
    for (const e of layers.flatMap((l) => [...l.touch.values()])) {
      if (e.type !== 'list') continue;
      for (const it of [e.before, e.after].flatMap((side) => (side ? sectionsOf(side.value) : [])).flatMap(itemsOf)) {
        if (home.has(it.id)) groups.join(home.get(it.id), `list:${e.id}`);
        else home.set(it.id, `list:${e.id}`);
      }
    }
  }
  // 手順の物。全体として扱う手順書の中の手順は、その手順書。追加した後に統合されて消えた手順は、つながりを保つための仮の物（ghost）
  function holderOf(stepId, groups, inside) {
    if (groups.has(`step:${stepId}`)) return `step:${stepId}`;
    if (inside.has(`step:${stepId}`)) return inside.get(`step:${stepId}`);
    groups.add(`ghost:${stepId}`);
    return `ghost:${stepId}`;
  }
  // unstable: この依頼のどこかの回で、追加・削除したフェーズの ID
  function joinRelated(groups, layer, record, unstable, inside) {
    const t = layer.touch;
    for (const e of t.values()) {
      if (e.type !== 'step') continue;
      // 追加・削除したフェーズと、そのフェーズに出入りした手順
      for (const side of [e.before, e.after]) {
        if (side && unstable.has(side.sid)) groups.join(`section:${side.sid}`, `step:${e.id}`);
      }
      const list = layer.inside.get(`step:${e.id}`);
      if (list) groups.join(list, `step:${e.id}`);
    }
    for (const c of record.changes) {
      if (c.fromStepId) groups.join(holderOf(c.stepId, groups, inside), holderOf(c.fromStepId, groups, inside));
      if (c.kind !== 'resetChecks' && c.kind !== 'clearCompleted') continue;
      // 1 回の操作で変えた手順。件数の分を、まとめて戻す
      const hit = c.steps.map((id) => [`step:${id}`, `ghost:${id}`].find((k) => groups.has(k)) || inside.get(`step:${id}`)).filter(Boolean);
      hit.slice(1).forEach((k) => groups.join(hit[0], k));
      c.anchor = hit[0];
    }
  }
  // 同じ画像がなくなった物と、増えた物（コピーした後に元の画像を削除した時など）。片方だけを戻すと、画像が失われる。
  // 増えた画像が、コピーした後に描き直した物の時は、元の画像も増えたとみなす（sources）
  function joinImages(groups, layers, sources) {
    const imagesOf = (e) => new Set(!e ? [] : (e.value.sections ? sectionsOf(e.value).flatMap(itemsOf) : [e.value]).flatMap((it) => it.images || []));
    const lost = new Map();
    const gained = new Map();
    const put = (map, src, key) => map.set(src, (map.get(src) || []).concat(key));
    for (const [key, e] of layers.flatMap((l) => [...l.touch])) {
      if (e.type !== 'step' && e.type !== 'list') continue;
      const [a, b] = [imagesOf(e.before), imagesOf(e.after)];
      for (const src of a) if (!b.has(src)) put(lost, src, key);
      for (const src of b) {
        if (a.has(src)) continue;
        put(gained, src, key);
        if (sources.has(src) && !a.has(sources.get(src))) put(gained, sources.get(src), key);
      }
    }
    for (const [src, keys] of lost) for (const k of keys) for (const to of gained.get(src) || []) groups.join(k, to);
  }
  function keyOfChange(c, groups, inside) {
    const keys = [c.anchor, c.stepId && `step:${c.stepId}`, c.fromStepId && `step:${c.fromStepId}`, c.stepId && `ghost:${c.stepId}`, c.sectionId && `section:${c.sectionId}`,
      c.checklistId && `list:${c.checklistId}`, c.checklistId && `meta:${c.checklistId}`];
    return keys.find((k) => k && groups.has(k)) || keys.map((k) => inside.get(k)).find(Boolean) || null;
  }
  function wholeLists(records) {
    const whole = new Set();
    for (const r of records) {
      const a = new Set(r.before.map((c) => c.id));
      const b = new Set(r.after.map((c) => c.id));
      for (const id of a) if (!b.has(id)) whole.add(id);
      for (const id of b) if (!a.has(id)) whole.add(id);
    }
    return whole;
  }
  function build(records) {
    const given = new Map(); // 写し → 渡された変更
    const copyOf = (c) => { const x = Object.assign({}, c, { steps: c.steps }); given.set(x, c); return x; };
    const list = records.map((r) => ({ before: r.before, after: r.after, changes: r.changes.map(copyOf) }));
    const whole = wholeLists(list);
    const groups = makeGroups();
    const layers = list.map((r) => ({ touch: touchedIn(r, whole) }));
    layers.forEach((l) => { l.inside = insideWhole(l.touch); });
    const inside = new Map(layers.flatMap((l) => [...l.inside]));
    layers.forEach((l) => { for (const k of l.touch.keys()) groups.add(k); });
    const unstable = new Set(layers.flatMap((l) => [...l.touch.values()].filter((e) => e.type === 'section' && (!e.before || !e.after)).map((e) => e.id)));
    layers.forEach((l, i) => joinRelated(groups, l, list[i], unstable, inside));
    joinWhole(groups, layers);
    const sources = new Map(records.flatMap((r) => (r.sources instanceof Map ? [...r.sources] : Object.entries(r.sources || {}))));
    joinImages(groups, layers, sources);
    const units = new Map();
    const unitOf = (key) => {
      const id = groups.top(key);
      if (!units.has(id)) units.set(id, { id, labels: [], keys: [], stepIds: [], changes: [] });
      return units.get(id);
    };
    // 途中の手順を通った画像の変更（コピーした先から、さらに移した時など）で、その手順が前後で変わらない物は、コピー元か、画像が最後に移った先の行に書く
    const all = list.flatMap((r) => r.changes);
    function viaImage(c) {
      if (!c.image) return null;
      if (groups.has(`step:${c.image.from}`)) return `step:${c.image.from}`;
      const next = all.find((d) => given.get(d).image && given.get(d).image.from === c.stepId && keyOfChange(d, groups, inside));
      return next ? keyOfChange(next, groups, inside) : null;
    }
    // 変更の一覧の順（適用した順）に並べる
    for (const c of all) {
      const key = keyOfChange(c, groups, inside) || viaImage(given.get(c));
      if (!key) { units.set(`note:${units.size}`, { id: `note:${units.size}`, labels: [], keys: [], stepIds: [], changes: [given.get(c)] }); continue; }
      const u = unitOf(key);
      u.changes.push(given.get(c));
    }
    for (const key of groups.keys()) {
      if (key.startsWith('ghost:')) continue;
      const u = unitOf(key);
      u.keys.push(key);
      const last = layers.filter((l) => l.touch.has(key)).pop().touch.get(key);
      if (last.type === 'step' && last.after) u.stepIds.push(last.id);
    }
    const first = new Map(); // 1 回分のすべてを戻した時に、最終更新日も戻すため
    for (const r of list) for (const c of r.before) if (!first.has(c.id) && r.after.some((x) => x.id === c.id && !same(x, c))) first.set(c.id, clone(c));
    // 手順の番号。変更の前は 1 回分の最初、変更の後は最後の手順書で数える
    const numbers = { before: [numbered(list.length ? list[0].before : [])], after: [numbered(list.length ? list[list.length - 1].after : [])] };
    const request = { layers, whole, first, numbers, order: orderOf(list.length ? list[0].before : []), orderAfter: orderOf(list.length ? list[list.length - 1].after : []), displaced: displacedIn(layers), sources, units: [...units.values()], changes: records.flatMap((r) => r.changes) };
    for (const u of request.units) u.times = timesOf(layers, u);
    writeLabels(request.units, numbers);
    return request;
  }
  // 所要時間を変えた手順 → 「5 分 → 14 分」。値が短く、一覧の行だけで確かめられるため、文に加える
  function timesOf(layers, u) {
    const say = (v) => (String(v || '').trim() ? `${String(v).trim()} 分` : 'なし');
    const out = new Map();
    for (const key of u.keys.filter((k) => k.startsWith('step:'))) {
      const es = layers.map((l) => l.touch.get(key)).filter(Boolean);
      const [x, y] = [es[0].before, last(es).after];
      if (x && y && (x.value.time || '') !== (y.value.time || '')) out.set(es[0].id, `${say(x.value.time)} → ${say(y.value.time)}`);
    }
    return out;
  }
  function withTime(c, text) {
    const names = (/^の(.+)を変更$/.exec(c.parts ? last(c.parts) : '') || ['', ''])[1].split('・');
    if (!names.includes('所要時間')) return;
    c.time = text; // 一覧の行で、ほかの変更とつなぐ時に使う（claude-approval.js の rowText）
    c.label += ops().timeNote(names, text);
  }
  function writeLabels(units, numbers) {
    for (const u of units) {
      u.numbers = numbers; // 変更箇所の見出しも、同じ番号にする（claude-change-rows.js）
      ops().relabel(u.changes, numbers);
      for (const c of u.changes) { delete c.time; if (u.times && c.kind === 'updateStep' && u.times.has(c.stepId)) withTime(c, u.times.get(c.stepId)); }
      u.labels = [...new Set(u.changes.map((c) => c.label))];
    }
  }
  // 追加・変更・移動した手順は今の番号、削除・統合した手順は指示の前の番号にする。今の手順書にない手順は、反映した時の番号のまま残す
  // where(手順書の ID, 題) は、手順の前に書く、どの手順書かの文（「「○○」の」。書かない時は空）
  const withNow = (request, before, after, where) => ({ before: [...before, ...request.numbers.before], after: [numbered(after), ...request.numbers.after], say: where ? sayWith(where) : null });
  // 手順の前に書く手順書の題は、番号を数えた時点で、その手順があった手順書にする（待つ間と反映した後に、利用者が別の手順書へ移した手順がある）
  const homes = new WeakMap(); // numbered の戻り値 → 手順の ID → { id, title }（手順書）
  function numbered(checklists) {
    const numbers = ops().stepNumbers(checklists);
    homes.set(numbers, new Map(checklists.flatMap((c) => { const home = { id: c.id, title: c.title }; return sectionsOf(c).flatMap(itemsOf).map((it) => [it.id, home]); })));
    return numbers;
  }
  // checklist-ops.js の labelText に渡す say。forClaude の時は、図形の使えない項目を、英語の名前のまま書く
  const sayWith = (where, { forClaude = false } = {}) => (p, id, from) => {
    if (p.id) return null;
    if (p.screen) return forClaude ? null : p.screen;
    const c = (id && from && homes.has(from) && homes.get(from).get(id)) || { id: p.list, title: p.title };
    return where(c.id, c.title);
  };
  function renumber(request, checklists, where) {
    const old = JSON.stringify(request.units.map((u) => u.labels));
    writeLabels(request.units, withNow(request, [], checklists, where));
    return JSON.stringify(request.units.map((u) => u.labels)) !== old;
  }
  // 反映の前に見せる時の書き方（3.1）。今の手順書（checklists）にある手順は、今の番号と今の名前で書く。
  // 指示の前からあり、今はない手順（待つ間に利用者が削除した物）は「削除された手順」、どちらにもない手順は「新しい手順」と書く
  function foresee(request, checklists, where) {
    const now = new Map(checklists.flatMap((c) => sectionsOf(c).flatMap(itemsOf).map((it, i) => [it.id, { no: i + 1, text: String(it.text || '').trim(), c }])));
    const old = request.numbers.before[0];
    const nameOf = (id, text, cut = (t) => t) => {
      const x = now.get(id);
      return `${x ? `手順 ${x.no}` : old.has(id) ? '削除された手順' : '新しい手順'}「${cut((x && x.text) || text) || '（未入力）'}」`;
    };
    writeLabels(request.units, Object.assign(withNow(request, [], checklists), { nameOf,
      say: (p, id) => {
        if (p.id) return nameOf(p.id, p.text, ops().short);
        if (p.screen) return p.screen;
        const c = (id && now.has(id) && now.get(id).c) || { id: p.list, title: p.title };
        return where ? where(c.id, c.title) : null;
      } }));
  }
  // 並び（親の ID → 子の ID の並び。手順書の並びは ''）
  function orderOf(lists) {
    const order = new Map();
    order.set('', lists.map((c) => c.id));
    for (const c of lists) {
      order.set(c.id, sectionsOf(c).map((s) => s.id));
      for (const s of sectionsOf(c)) order.set(s.id, itemsOf(s).map((it) => it.id));
    }
    return order;
  }
  // 削除か移動で、元の位置からなくなった物
  const displacedIn = (layers) => new Set(layers.flatMap((l) => [...l.touch].filter(([, e]) => e.before && (!e.after || e.moved)).map(([k]) => k)));

  // ---- 元に戻す ----------------------------------------------------------------------
  // prev（変更前に前に並んでいた物）のうち、今もある一番近い物の後ろの位置
  function placeAfter(list, { ids, n }) {
    for (let i = n - 1; i >= 0; i--) {
      const at = list.findIndex((x) => x.id === ids[i]);
      if (at >= 0) return at + 1;
    }
    return 0;
  }
  // 並びを、つながり（前と次）で持つ。多くの物を抜き差しする時に、1 件ごとに並びの全体を探したり、ずらしたりしない
  function chainOf(list) {
    const nodes = new Map();
    const head = { value: null, before: null, next: null };
    const link = (at, value) => {
      const node = { value, before: at, next: at.next };
      if (at.next) at.next.before = node;
      at.next = node;
      if (!nodes.has(value.id)) nodes.set(value.id, node);
      return node;
    };
    let end = head;
    for (const x of list) end = link(end, x);
    return {
      has: (id) => nodes.has(id),
      set(id, value) { nodes.get(id).value = value; },
      take(id) {
        const node = nodes.get(id);
        nodes.delete(id);
        node.before.next = node.next;
        if (node.next) node.next.before = node.before;
        return node.value;
      },
      // ids の先頭から n 個のうち、今もあり、ok に合う一番近い物の後ろに置く（placeAfter と同じ決まり）
      put(value, { ids, n }, ok = null) {
        let i = n - 1;
        while (i >= 0 && !(nodes.has(ids[i]) && (!ok || ok(ids[i])))) i -= 1;
        link(i >= 0 ? nodes.get(ids[i]) : head, value);
      },
      values() { const out = []; for (let x = head.next; x; x = x.next) out.push(x.value); return out; },
    };
  }
  // フェーズの ID → { c（手順書）, s（フェーズ） }
  function sectionsIn(lists) {
    const map = new Map();
    for (const c of lists) for (const s of sectionsOf(c)) if (!map.has(s.id)) map.set(s.id, { c, s });
    return map;
  }
  const findList = (lists, id) => lists.find((c) => c.id === id);
  function findSection(lists, id) {
    for (const c of lists) for (const s of sectionsOf(c)) if (s.id === id) return { c, s };
    return null;
  }
  function verify(e, now) {
    const cur = now[e.type].get(e.id) || null;
    if (!e.after) { if (cur) throw failure(TEXT.edited); return; }
    if (!cur) throw failure(TEXT.edited);
    if (e.type === 'step') {
      if (!same(body(cur.value), body(e.after.value)) || (e.moved && cur.sid !== e.after.sid)) throw failure(TEXT.edited);
    } else if (e.type === 'list') {
      if (!same(listBody(cur.value), listBody(e.after.value))) throw failure(TEXT.edited);
    } else if (!same(cur.value, e.after.value)) throw failure(TEXT.edited);
  }
  const itemsIn = (e) => (!e ? [] : e.value.sections ? sectionsOf(e.value).flatMap(itemsOf) : [e.value]);
  // 完了のチェックは、Claude が変えて、その後に変わっていない時だけ戻す。それ以外は、今の状態を残す。
  // 手順書の全体と一緒に移る手順もあるため、今のすべての手順書と、変わった物の全体から探す。戻り値は、戻す手順（写し）のチェックを直す処理
  function keepChecks(lists, entries) {
    const mapOf = (items) => new Map(items.map((it) => [it.id, !!it.done]));
    const now = mapOf(lists.flatMap(sectionsOf).flatMap(itemsOf));
    const things = entries.filter((e) => e.type === 'step' || e.type === 'list');
    const [before, after] = ['before', 'after'].map((side) => mapOf(things.flatMap((e) => itemsIn(e[side]))));
    return (it) => {
      if (now.has(it.id) && after.has(it.id) && now.get(it.id) !== !!it.done && (now.get(it.id) !== after.get(it.id) || before.get(it.id) === after.get(it.id))) it.done = now.get(it.id);
      return it;
    };
  }
  function restoreLists(lists, entries, check) {
    const listFor = (e) => { const c = clone(e.before.value); sectionsOf(c).flatMap(itemsOf).forEach(check); return c; };
    for (const e of entries.filter((x) => x.type === 'list')) {
      const at = lists.findIndex((c) => c.id === e.id);
      if (e.after && e.before) { lists[at] = listFor(e); continue; }
      if (e.after) lists.splice(at, 1);
      else lists.splice(placeAfter(lists, e.before.prev), 0, listFor(e));
    }
    for (const e of entries.filter((x) => x.type === 'meta')) {
      const c = findList(lists, e.id);
      const keep = { sections: c.sections, updatedAt: c.updatedAt };
      for (const k of Object.keys(c)) delete c[k];
      Object.assign(c, clone(e.before.value), keep);
    }
  }
  function restoreSections(lists, entries) {
    const back = entries.filter((x) => x.type === 'section' && x.before).sort((p, q) => p.before.order - q.before.order);
    for (const e of back) {
      const c = findList(lists, e.before.cid);
      if (!c) throw failure(TEXT.noPlace);
      const at = c.sections.findIndex((s) => s.id === e.id);
      const items = at >= 0 ? itemsOf(c.sections[at]) : [];
      const sec = Object.assign(clone(e.before.value), { items });
      if (at >= 0 && !e.moved) { c.sections[at] = sec; continue; }
      if (at >= 0) c.sections.splice(at, 1);
      c.sections.splice(placeAfter(c.sections, e.before.prev), 0, sec);
    }
  }
  function restoreSteps(lists, entries, now, check) {
    const steps = entries.filter((x) => x.type === 'step');
    if (!steps.length) return;
    const itemFor = (e) => check(clone(e.before.value));
    const sections = sectionsIn(lists);
    const chains = new Map(); // フェーズ → 手順の並び
    const chainIn = (s) => { if (!chains.has(s)) chains.set(s, chainOf(s.items)); return chains.get(s); };
    for (const e of steps) {
      if (!e.after) continue;
      const { s } = sections.get(now.step.get(e.id).sid) || {};
      if (!s) continue; // 手順書の全体と一緒に消えた手順
      const chain = chainIn(s);
      if (!chain.has(e.id)) continue;
      if (e.before && !e.moved) chain.set(e.id, itemFor(e));
      else chain.take(e.id);
    }
    for (const e of steps.filter((x) => x.before && (!x.after || x.moved)).sort((p, q) => p.before.order - q.before.order)) {
      const to = sections.get(e.before.sid);
      if (!to) throw failure(TEXT.noPlace);
      chainIn(to.s).put(itemFor(e), e.before.prev);
    }
    for (const [s, chain] of chains) s.items = chain.values();
  }
  function removeAddedSections(lists, entries) {
    for (const e of entries.filter((x) => x.type === 'section' && !x.before)) {
      const f = findSection(lists, e.id);
      if (itemsOf(f.s).length) throw failure(TEXT.edited); // 追加したフェーズに、利用者が手順を入れた
      f.c.sections = f.c.sections.filter((s) => s.id !== e.id);
    }
  }
  // 戻した物を、依頼の前の並びの位置に置く。まだ戻していない、移動した物は、位置の基準にしない。
  // どの順に 1 件ずつ戻しても、全部を戻した時に元の並びになる
  function putInOrder(lists, request, keys, settled) {
    const put = (list, parent, type) => {
      const order = request.order.get(parent);
      if (!order) return;
      const has = (set, id) => set.has(`${type}:${id}`);
      const here = new Set(list.map((x) => x.id));
      const back = order.map((id, i) => ({ id, i })).filter(({ id }) => has(request.displaced, id) && has(keys, id) && here.has(id));
      if (!back.length) return;
      const chain = chainOf(list);
      const items = back.map(({ id }) => chain.take(id));
      const fixed = (id) => !has(request.displaced, id) || has(settled, id);
      back.forEach(({ i }, k) => chain.put(items[k], { ids: order, n: i }, fixed));
      chain.values().forEach((x, k) => { list[k] = x; });
    };
    put(lists, '', 'list');
    for (const c of lists) {
      put(sectionsOf(c), c.id, 'section');
      for (const s of sectionsOf(c)) put(itemsOf(s), s.id, 'step');
    }
  }
  const keysOf = (units) => units.flatMap((u) => u.keys);
  function revert(checklists, request, units, undone) {
    const lists = clone(checklists);
    const keys = new Set(keysOf(units));
    for (const layer of request.layers.slice().reverse()) {
      const entries = [...layer.touch].filter(([k]) => keys.has(k)).map(([, e]) => e);
      if (entries.length) revertLayer(lists, entries, indexOf(lists, request.whole), keepChecks(lists, entries));
    }
    putInOrder(lists, request, keys, new Set([...keys, ...keysOf(request.units.filter((u) => undone.has(u.id)))]));
    return lists;
  }
  function revertLayer(lists, entries, now, check) {
    entries.forEach((e) => verify(e, now));
    restoreLists(lists, entries, check);
    restoreSections(lists, entries);
    restoreSteps(lists, entries, now, check);
    removeAddedSections(lists, entries);
  }
  // 1 件だけを戻せるかを確かめる処理を作る。戻せない時は、revert と同じ理由の失敗を投げる。
  // 手順書の写しと控えは、すべての件で共用する（1 件ごとに手順書の全体を写すと、件数の 2 乗の時間がかかるため）
  function trialOf(checklists, request) {
    const now = indexOf(checklists, request.whole);
    const sections = sectionsIn(checklists);
    const layers = request.layers.slice().reverse();
    return (u) => {
      const steps = layers.map((l) => u.keys.map((k) => l.touch.get(k)).filter(Boolean)).filter((entries) => entries.length);
      if (steps.length === 1 && steps[0].every((e) => e.type === 'step' || e.type === 'meta')) {
        // ほかの物の有無を変えないため、内容と、戻す先のフェーズだけを確かめればよい
        for (const e of steps[0]) verify(e, now);
        for (const e of steps[0]) if (e.type === 'step' && e.before && (!e.after || e.moved) && !sections.has(e.before.sid)) throw failure(TEXT.noPlace);
        return;
      }
      if (steps.length === 1 && steps[0].length === 1 && steps[0][0].type === 'section' && !steps[0][0].before) { // 追加したフェーズ
        verify(steps[0][0], now);
        if (itemsOf(sections.get(steps[0][0].id).s).length) throw failure(TEXT.edited);
        return;
      }
      // 並びだけを写し、手順の中身は共用する（戻す処理は、手順を書き換えず、置き換える）
      const lists = checklists.map((c) => (Array.isArray(c.sections) ? Object.assign({}, c, { sections: c.sections.map((s) => Object.assign({}, s, Array.isArray(s.items) ? { items: s.items.slice() } : {})) }) : c));
      steps.forEach((entries, i) => revertLayer(lists, entries, i ? indexOf(lists, request.whole) : now, (it) => it));
    };
  }
  function stampLists(checklists, before, request, now) {
    for (const c of checklists) {
      const old = findList(before, c.id);
      const first = request.first.get(c.id);
      if (first && same(metaOf(first), metaOf(c)) && same(first.sections, c.sections)) c.updatedAt = first.updatedAt;
      else if (old && !same(old, c)) c.updatedAt = now;
    }
  }
  function undo(checklists, request, ids, { undone = new Set(), now = Date.now() } = {}) {
    const wanted = new Set(ids);
    const want = request.units.filter((u) => u.keys.length && wanted.has(u.id));
    const failed = [];
    const trial = trialOf(checklists, request);
    const ok = want.filter((u) => {
      try { trial(u); return true; } catch (e) {
        if (!e.reason) throw e;
        failed.push({ id: u.id, reason: e.reason });
        return false;
      }
    });
    if (!ok.length) return { checklists, done: [], failed };
    const lists = revert(checklists, request, ok, undone);
    stampLists(lists, checklists, request, now);
    return { checklists: lists, done: ok.map((u) => u.id), failed };
  }

  // ---- 下書きの変更を、今の手順書に入れる（docs/design-ai-editing.md 4.2・14.6） ----------------
  // 分類だけを変えた手順書は、最終更新日を変えない（画面の［分類］と同じ。docs/spec-category-caution.md 3.3）
  function keepDate(checklists, before) {
    for (const c of checklists) {
      const old = findList(before, c.id);
      if (old && old.updatedAt !== c.updatedAt && same(omit(metaOf(old), ['category']), omit(metaOf(c), ['category'])) && same(old.sections, c.sections)) c.updatedAt = old.updatedAt;
    }
  }
  // undo の確かめ（verify）では分からない、利用者の変更があるか。今までの guard（checklist-ops.js の blockedReason）と同じ物を守る
  //   - チェックの付いた手順の一括削除の後に、利用者がチェックを外した手順
  //   - Claude が移動した手順かフェーズを、利用者も移動した時。作った手順書へ移した手順も同じ
  // list と other の両方にある物の並びの中で、id の 1 つ前の物
  const places = new WeakMap(); // 並び → ID → 位置（同じ並びを、手順ごとに数え直さないため）
  const placesOf = (list) => { if (!places.has(list)) places.set(list, new Map(list.map((id, i) => [id, i]))); return places.get(list); };
  function near(list, other, id) {
    const there = placesOf(other);
    if (!there.has(id)) return undefined;
    let i = placesOf(list).get(id) - 1;
    while (i >= 0 && !there.has(list[i])) i -= 1;
    return list[i];
  }
  function heldByUser(request, u, now, order) {
    const cleared = u.changes.some((c) => c.kind === 'clearCompleted');
    return request.layers.some((l) => {
      const inLists = new Set(u.keys.map((k) => l.touch.get(k)).filter((e) => e && e.type === 'list').flatMap((e) => itemsIn(e.after)).map((it) => it.id));
      return u.keys.some((k) => {
        const e = l.touch.get(k);
        const cur = e && (e.type === 'step' || e.type === 'section') && e.before && now[e.type].get(e.id);
        if (!cur) return false;
        const parent = (x) => (e.type === 'step' ? x.sid : x.cid);
        const toList = e.type === 'step' && !e.after && inLists.has(e.id); // 作った手順書へ移した手順
        if (!e.after && !toList) return e.type === 'step' && cleared && doneOf(e.before) && !doneOf(cur);
        if (toList && parent(cur) !== parent(e.before)) return true;
        if (!(e.moved || toList) || parent(cur) !== parent(e.before)) return false;
        const [was, is] = [request.order.get(parent(cur)) || [], order.get(parent(cur))];
        return near(was, is, e.id) !== near(is, was, e.id);
      });
    });
  }
  function forward(checklists, request, ids, { now = Date.now() } = {}) {
    const turn = (e) => Object.assign({}, e, { before: e.after, after: e.before });
    const layers = request.layers.slice().reverse().map((l) => Object.assign({}, l, { touch: new Map([...l.touch].map(([k, e]) => [k, turn(e)])) }));
    const flip = Object.assign({}, request, { layers, first: new Map(), order: request.orderAfter, orderAfter: request.order, displaced: displacedIn(layers) });
    const [here, order] = [indexOf(checklists, request.whole), orderOf(checklists)];
    const wanted = new Set(ids);
    const held = request.units.filter((u) => wanted.has(u.id) && heldByUser(request, u, here, order)).map((u) => u.id);
    const mine = new Set(held);
    const r = undo(checklists, flip, ids.filter((id) => !mine.has(id)), { now });
    if (r.done.length) keepDate(r.checklists, checklists);
    r.failed = held.map((id) => ({ id, reason: FORWARD_TEXT[TEXT.edited] })).concat(r.failed.map((f) => ({ id: f.id, reason: FORWARD_TEXT[f.reason] || f.reason })));
    return r;
  }
  function carry(checklists, request, ids, opts) {
    const r = forward(checklists, request, ids, opts);
    const units = new Map(request.units.map((u) => [u.id, u]));
    const unitOf = (id) => units.get(id);
    const used = new Set(r.done.flatMap((id) => unitOf(id).changes));
    writeLabels(r.failed.map((f) => unitOf(f.id)), withNow(request, [numbered(checklists)], r.checklists));
    return Object.assign(r, { changes: request.changes.filter((c) => used.has(c)),
      unapplied: r.failed.map((f) => ({ id: f.id, labels: unitOf(f.id).labels.slice(), reason: f.reason, changes: unitOf(f.id).changes, numbers: unitOf(f.id).numbers })) });
  }

  // ---- 今の内容が、変更前と適用した後のどちらか（Ctrl+Z・Ctrl+Y の後に使う） ------------------
  const last = (list) => list[list.length - 1];
  const previousIn = (order, id) => (order ? order[placesOf(order).get(id) - 1] : undefined);
  function matches(type, cur, side, by, prev) {
    if (!side || !cur) return !side && !cur;
    if (type === 'list') return same(listBody(cur.value), listBody(side.value));
    if (by.moved && (cur.sid !== side.sid || (by.inPlace && cur.prev.ids[cur.prev.n - 1] !== prev))) return false;
    if (type !== 'step') return same(cur.value, side.value);
    return same(body(cur.value), body(side.value)) && (!by.done || doneOf(cur) === doneOf(side));
  }
  function standing(checklists, request) {
    const now = indexOf(checklists, request.whole);
    return new Map(request.units.map((u) => {
      const at = { before: u.keys.length > 0, after: u.keys.length > 0 };
      for (const key of u.keys) {
        const es = request.layers.map((l) => l.touch.get(key)).filter(Boolean);
        const { type, id, before } = es[0];
        const { after } = last(es);
        const cur = now[type].get(id) || null;
        const by = { moved: es.some((e) => e.moved), inPlace: !!before && !!after && before.sid === after.sid, done: doneOf(before) !== doneOf(after) };
        const parent = (e) => (type === 'step' ? e.sid : e.cid);
        at.before = at.before && matches(type, cur, before, by, before && previousIn(request.order.get(parent(before)), id));
        at.after = at.after && matches(type, cur, after, by, after && previousIn(request.orderAfter.get(parent(after)), id));
      }
      return [u.id, at.before === at.after ? '' : at.before ? 'before' : 'after'];
    }));
  }

  // まとめて編集した分 [{ title, n, mixed }]。n は変更の一覧の件数。mixed は、削除とほかの変更の両方があるか（削除だけをやめると、番号や時間が合わなくなることがある）
  const DELETES = ['deleteStep', 'clearCompleted', 'deleteSection', 'deleteChecklist', 'mergeSteps'];
  function programs(units, changes = null) {
    const out = new Map();
    for (const u of units) {
      const mine = u.changes.filter((c) => c.program && (!changes || changes.includes(c)));
      for (const title of new Set(mine.map((c) => c.program))) {
        const p = out.get(title) || { title, n: 0, deletes: false, edits: false };
        p.n += 1;
        for (const c of mine) if (c.program === title) p[DELETES.includes(c.kind) ? 'deletes' : 'edits'] = true;
        out.set(title, p);
      }
    }
    return [...out.values()].map(({ title, n, deletes, edits }) => ({ title, n, mixed: deletes && edits }));
  }

  return { programs, tidy, remade, build, undo, forward, carry, renumber, foresee, standing, numbered, sayWith, TEXT, FORWARD_TEXT };
});
