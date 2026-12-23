'use strict';
// 無作為の操作と、利用者の編集を作る（種を固定する。docs/design-ai-editing.md 4.2・14 章の【実測】と同じ確かめ方）
const Ops = require('../checklist-ops.js');

const clone = (v) => JSON.parse(JSON.stringify(v));
const step = (id, text, more) => Object.assign({ id, text, done: false, note: '', time: '', images: [], body: '' }, more);
const book = (id, title, sections) => ({ id, title, type: 'template', updatedAt: 1000, sections });
// 手順書 2 冊。文字のない手順（画像だけ）と、チェックの付いた手順を含む
const twoBooks = () => [
  book('c1', '経費精算', [
    { id: 's1', title: '準備', items: [step('a', '領収書を集める', { images: ['p1', 'p2'] }), step('b', '画面を開く', { note: '社内のみ', images: ['p3'] }), step('c', '', { images: ['p4'] })] },
    { id: 's2', title: '申請', items: [step('d', '金額を入力する', { done: true, caution: '税込みで入力する' }), step('e', '申請する', { body: '<p>送信を押す</p>' })] },
  ]),
  book('c2', '二つ目', [{ id: 't1', title: 'A', items: [step('p', 'P', { images: ['q1'] }), step('q', 'Q', { done: true })] }]),
];
// 決まった種の乱数（失敗した時に、同じ操作で確かめられるように）。種が違えば違う並びになり、使う範囲では繰り返さない（mulberry32）
function rng(seed) {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}
const stepsIn = (lists) => lists.flatMap((c) => c.sections.flatMap((s) => s.items));
const imagesIn = (lists) => new Set(stepsIn(lists).flatMap((it) => it.images || []));
// 並び順と最終更新日を除いた内容（手順書・フェーズ・手順の ID → 中身）。forward の後は、項目の並び順だけが違うことがあるため
function contentOf(lists) {
  const out = { lists: {}, sections: {}, steps: {} };
  for (const c of lists) {
    const { sections, updatedAt, createdAt, ...meta } = c;
    out.lists[c.id] = meta;
    for (const s of sections) {
      out.sections[s.id] = { title: s.title, list: c.id };
      for (const it of s.items) out.steps[it.id] = { ...it, section: s.id };
    }
  }
  return out;
}

// 1〜max 件の操作。種類は、手順・画像・フェーズ・手順書の変更・追加・削除・移動・統合・複製・一括の操作
function randomOps(lists, pick, max = 6) {
  const all = stepsIn(lists);
  const secs = lists.flatMap((c) => c.sections);
  const any = (l) => (l.length ? l[pick(l.length)].id : 'none');
  const list = () => any(lists);
  const img = () => { const has = all.filter((x) => (x.images || []).length); const it = has[pick(has.length || 1)]; return it ? `${it.id}#${pick(it.images.length)}` : 'none#0'; };
  const make = [
    () => ({ op: 'updateStep', stepId: any(all), note: `n${pick(99)}` }),
    () => ({ op: 'updateStep', stepId: any(all), text: `t${pick(99)}`, caution: `注意${pick(9)}` }),
    () => ({ op: 'updateStep', stepId: any(all), body: `<p>b${pick(99)}</p>`, time: String(pick(9)) }),
    () => ({ op: 'updateStep', stepId: any(all), done: pick(2) === 1 }),
    () => ({ op: 'addStep', sectionId: any(secs), text: `追加${pick(99)}` }),
    () => ({ op: 'deleteStep', stepId: any(all) }),
    () => ({ op: 'moveStep', stepId: any(all), sectionId: any(secs) }),
    () => ({ op: 'mergeSteps', stepId: any(all), intoStepId: any(all) }),
    () => ({ op: 'removeImage', imageId: img() }),
    () => ({ op: 'moveImage', imageId: img(), toStepId: any(all) }),
    () => ({ op: 'copyImage', imageId: img(), toStepId: any(all) }),
    () => ({ op: 'addSection', checklistId: list(), title: `F${pick(99)}` }),
    () => ({ op: 'renameSection', sectionId: any(secs), title: `R${pick(99)}` }),
    () => ({ op: 'moveSection', sectionId: any(secs) }),
    () => ({ op: 'deleteSection', sectionId: any(secs) }),
    () => ({ op: 'updateChecklist', checklistId: list(), title: `T${pick(99)}` }),
    () => ({ op: 'updateChecklist', checklistId: list(), category: `G${pick(9)}` }),
    () => ({ op: 'updateCover', checklistId: list(), author: `A${pick(99)}` }),
    () => ({ op: 'resetChecks', checklistId: list() }),
    () => ({ op: 'clearCompleted', checklistId: list() }),
    () => ({ op: 'duplicateChecklist', checklistId: list() }),
    () => ({ op: 'createChecklist', title: `C${pick(99)}`, sections: [{ title: 'x', steps: [{ text: 'y' }] }] }),
    ...(lists.length > 1 ? [() => ({ op: 'deleteChecklist', checklistId: list() })] : []),
  ];
  return Array.from({ length: 1 + pick(max) }, () => make[pick(make.length)]());
}
let seq = 0;
function applyOps(lists, operations, opts) {
  const r = Ops.applyOperations({ checklists: lists }, operations, Object.assign({ checklistId: 'c1', newId: () => `n${++seq}`, today: '2026-12-22', now: 2000 }, opts));
  return { lists: clone(r.state.checklists), changes: r.changes, rejected: r.rejected };
}
// 利用者の編集: 手順を直す・追加する・並べ替える。lists を直接変え、直した手順と追加した手順の ID を返す
let mark = 0;
function userEdit(lists, pick) {
  const touched = [];
  const all = stepsIn(lists);
  for (let k = 1 + pick(2); k > 0; k--) {
    const kind = pick(3);
    const it = all[pick(all.length || 1)];
    if (kind < 2 && it) { it.note = `利用者${++mark}`; if (pick(2)) it.done = !it.done; touched.push(it.id); }
    const secs = lists.flatMap((c) => c.sections);
    if (kind === 2 && secs.length) { const id = `user${++mark}`; secs[pick(secs.length)].items.push(step(id, `利用者が追加${mark}`)); touched.push(id); }
  }
  return touched;
}

module.exports = { clone, step, book, twoBooks, rng, stepsIn, imagesIn, contentOf, randomOps, applyOps, userEdit };
