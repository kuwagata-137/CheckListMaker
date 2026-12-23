'use strict';
// 件数と変更の一覧の行が同じであること（docs/spec-ai-panel.md 3.1）を、本物の下書き・編集案・範囲の指定を通して確かめる試験。Chromium で動かす
//   ROUNDS=回数 で、無作為の試験の回数を変える
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { browserPage } = require('./browser-harness');
const { open } = require('./plans-browser');

const browserTest = browserPage(test, []);
const ROUNDS = Number(process.env.ROUNDS) || 150;

async function ready(s) {
  const t = await open(s);
  const source = fs.readFileSync(path.join(__dirname, 'fake-random.js'), 'utf8');
  await t.page.evaluate(`(() => { const module = { exports: {} }; const require = () => window.CLMOps; ${source}; window.R = module.exports; })()`);
  await t.run(() => {
    const A = window.CLMApproval;
    const C = window.CLMChanges;
    const { store } = window.__test__;
    const J = window.J = {
      copy: (v) => JSON.parse(JSON.stringify(v)),
      reset: () => store.commit((s) => { s.checklists = window.R.twoBooks().map((c) => ({ createdAt: 1, ...c })); }),
      now: () => store.state.checklists,
      draft: (o = {}) => window.__clmApp.aiBridge.openDraft({ lists: null, ...o }),
      stats: { rows: 0, joined: 0, asked: 0, left: 0, none: 0 },
      // 反映の前: 確認のカードと、20 件以上の判定に使う件数
      asked({ request, changes, before, after }) {
        const m = A.measure({ request, changes, before, after });
        const rows = [...A.rowsOf(request, m).values()].flat();
        const bad = [];
        if (rows.length !== A.total(m)) bad.push(`反映の前: 行 ${rows.length}、件数 ${A.total(m)}`);
        if (rows.some((r) => !A.rowText(r))) bad.push('反映の前: 文のない行');
        if (m.needs !== (m.deletes.length + m.deletedLists.length > 0 || m.changed >= A.MANY)) bad.push('確認の判定');
        if (m.needs) J.stats.asked += 1;
        return { m, bad };
      },
      // 反映の後: 行の数、行の文、1 件ずつ戻した時の範囲
      check(r) {
        const bad = [];
        const { request } = r;
        const m = A.measure({ request, ...r.record });
        const map = A.rowsOf(request, m);
        const all = [...map.values()].flat();
        J.stats.rows += all.length;
        if (all.length > map.size) J.stats.joined += 1;
        if (all.length !== A.total(m)) bad.push(`行 ${all.length}、件数 ${A.total(m)}`);
        if (all.some((x) => !A.rowText(x))) bad.push('文のない行');
        if (map.size !== request.units.filter((u) => u.keys.length).length || [...map.keys()].some((id) => !request.units.some((u) => u.id === id))) bad.push('一覧の枠と、行のある枠が違う');
        const lists = J.now();
        const live = new Set(window.R.stepsIn(lists).map((it) => it.id));
        const used = new Set(all.flatMap((x) => x.changes));
        // 書かないのは、反映した後に残らない手順への変更だけ
        for (const c of request.changes) if (!used.has(c) && (!c.stepId || live.has(c.stepId)) && !(c.kind === 'mergeSteps')) bad.push(`一覧にない変更: ${c.label}`);
        const keys = (x) => x.map((i) => i.key).sort().join('、');
        for (const u of request.units.filter((x) => x.keys.length)) {
          const back = C.undo(J.copy(lists), request, [u.id], { now: 5 });
          if (back.failed.length) { bad.push(`戻せない: ${u.labels.join('／')}`); continue; }
          const one = C.build([{ before: back.checklists, after: lists, changes: u.changes }]);
          const [was, is] = [keys(m.items.filter((i) => i.unitId === u.id)), keys(A.measure({ request: one, changes: u.changes, before: back.checklists, after: lists }).items)];
          if (was !== is) bad.push(`戻る範囲: 行 ${was}、戻った物 ${is}`);
        }
        return bad.length ? bad.concat(all.map(A.rowText)) : [];
      },
      // 反映する。how: 0 すべて、1 削除以外、2 一部
      async commit(d, how, pick) {
        const p = d.preview();
        const { m, bad } = J.asked(p);
        let unitIds = A.allUnits(p.request);
        if (how === 1) unitIds = A.withoutDeletion(p.request, m).unitIds;
        if (how === 2) unitIds = unitIds.filter(() => pick(3) > 0);
        if (!unitIds.length) { J.stats.none += 1; return bad; }
        const r = await d.commit({ request: p.request, unitIds });
        if (!r.ok) return bad.concat(`反映できない: ${r.message}`);
        if ((r.unapplied || []).length) J.stats.left += 1;
        return r.record ? bad.concat(J.check(r)) : bad;
      },
    };
  });
  return t;
}

browserTest('件数と行: 無作為の操作を下書きから反映する。反映の前と後のどちらも、行の数が件数と同じで、［元に戻す］で戻る物が、その枠の行と同じ', async (s) => {
  const t = await ready(s);
  const r = await t.run(async (rounds) => {
    const out = [];
    for (let seed = 1; seed <= rounds && out.length < 5; seed++) {
      const pick = window.R.rng(Math.imul(seed, 2654435761));
      J.reset();
      const d = J.draft();
      for (let k = 1 + pick(3); k > 0; k--) await d.apply(window.R.randomOps(d.preview().after, pick, 7), { checklistId: 'c1' });
      if (pick(2)) window.__test__.store.commit((x) => { window.R.userEdit(x.checklists, pick); }); // 待つ間の、利用者の編集
      const bad = await J.commit(d, pick(3), pick);
      d.dispose();
      if (bad.length) out.push([`seed ${seed}`, ...bad]);
    }
    return { out, stats: J.stats };
  }, ROUNDS);
  assert.deepEqual(r.out, [], JSON.stringify(r.stats));
  assert.ok(r.stats.rows > ROUNDS && r.stats.joined && r.stats.asked && r.stats.left, JSON.stringify(r.stats));
  await t.page.close();
});

browserTest('件数と行: 編集案を選んでまとめた変更でも、行の数が件数と同じになる（無作為）', async (s) => {
  const t = await ready(s);
  const r = await t.run(async (rounds) => {
    const out = [];
    const n = { added: 0, two: 0 };
    for (let seed = 1; seed <= rounds && out.length < 5; seed++) {
      const pick = window.R.rng(Math.imul(seed, 40503));
      J.reset();
      const S = window.I.make();
      const lists = J.copy(J.now());
      const commands = [];
      for (const place of ['1', '2', '3']) for (const no of [1, 2]) commands.push({ op: 'plan', place, plan: no, title: `案 ${no}`, operations: window.R.randomOps(lists, pick, 3) });
      await S.add(commands);
      const places = S.places();
      if (places.length) {
        n.added += 1;
        const d = S.choose(Object.fromEntries(places.map((p) => [p.id, p.plans[pick(p.plans.length)].plan || 1])));
        if (d) {
          if (places.length > 1) n.two += 1;
          if (pick(2)) { window.__test__.store.commit((x) => { window.R.userEdit(x.checklists, pick); }); d.rebase(); }
          const bad = await J.commit(d, pick(3), pick);
          if (bad.length) out.push([`seed ${seed}`, ...bad]);
        }
      }
      S.dispose();
    }
    return { out, n, stats: J.stats };
  }, ROUNDS);
  assert.deepEqual(r.out, [], JSON.stringify(r));
  assert.ok(r.n.two && r.stats.joined, JSON.stringify(r));
  await t.page.close();
});

browserTest('件数と行: 選んだ範囲の中だけを変える時も、行の数が件数と同じになる（無作為。待つ間に元の内容が変わった範囲を含む）', async (s) => {
  const t = await ready(s);
  const r = await t.run(async (rounds) => {
    const out = [];
    const n = { dropped: 0 };
    const { text } = window.__clmApp.rangeTools;
    for (let seed = 1; seed <= rounds && out.length < 5; seed++) {
      const pick = window.R.rng(Math.imul(seed, 7919));
      J.reset();
      window.__test__.store.commit((x) => { for (const it of window.R.stepsIn(x.checklists)) Object.assign(it, { caution: '税込みで入力', note: '社内のみ使う', body: '<p>送信を押す</p>' }); });
      const ranges = [];
      for (const c of J.now()) for (const it of c.sections.flatMap((x) => x.items)) for (const field of ['caution', 'note', 'body']) {
        if (pick(4)) continue;
        const value = it[field];
        const plain = field === 'body' ? text(value) : value;
        ranges.push({ id: `r${ranges.length + 1}`, kind: 'text', checklistId: c.id, stepId: it.id, field, start: 0, end: 2, quote: plain.slice(0, 2), value });
      }
      if (!ranges.length) continue;
      const d = J.draft({ ranges });
      await d.apply(ranges.filter(() => pick(4)).map((x) => ({ op: 'replaceRange', range: x.id, text: `新${pick(9)}` })).concat(window.R.randomOps(J.copy(J.now()), pick, 4)), { checklistId: 'c1', partly: true }); // partly: 範囲の外の変更だけを外し、残りを入れる
      if (pick(2)) window.__test__.store.commit((x) => { window.R.userEdit(x.checklists, pick); });
      const p = d.preview();
      const keep = window.CLMRange.keepUnits(p.request, window.CLMApproval.allUnits(p.request), ranges, J.now());
      n.dropped += keep.dropped.length ? 1 : 0;
      const { bad } = J.asked(p);
      if (keep.unitIds.length) { const c = await d.commit({ request: p.request, unitIds: keep.unitIds }); if (!c.ok) bad.push(c.message); else if (c.record) bad.push(...J.check(c)); }
      d.dispose();
      if (bad.length) out.push([`seed ${seed}`, ...bad]);
    }
    return { out, n, stats: J.stats };
  }, ROUNDS);
  assert.deepEqual(r.out, [], JSON.stringify(r));
  assert.ok(r.stats.rows > ROUNDS && r.n.dropped, JSON.stringify(r));
  await t.page.close();
});
