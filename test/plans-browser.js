'use strict';
// 編集案の部品（claude-plans.js・claude-compare.js）を、本物の下書きとつないで Chromium で動かす試験の共通部分。
// 2 冊の手順書（一冊目: 手順 a〜d、二冊目: 手順 x・y）と、画像 4 枚を用意する
const { LIMIT, fakeDb } = require('./artifact-harness');

const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const set = (stepId, value, key = 'text') => ({ op: 'updateStep', stepId, [key]: value });
const FRAME = { type: 'rect', x: 10, y: 10, w: 20, h: 20, width: 6 };
const draw = (imageId, more = {}) => Object.assign({ op: 'editImage', imageId, add: [FRAME] }, more);

async function open({ url, browser }) {
  const page = await browser.newPage();
  await (page.setViewportSize || page.setViewport).call(page, { width: 1366, height: 768 });
  await (page.addInitScript || page.evaluateOnNewDocument).call(page, `{ const LIMIT = ${LIMIT}; window.__test__ = {}; window.testDb = (${fakeDb})(); window.claude = { use: async (n) => (n === 'db' ? window.testDb : null) }; }`);
  await page.goto(url + '/');
  await page.waitForFunction(() => window.__test__ && window.__test__.store && window.__clmApp);
  await page.evaluate(async () => {
    const A = window.__test__;
    const photo = async (label, color) => {
      const cv = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
      const g = cv.getContext('2d');
      g.fillStyle = color; g.fillRect(0, 0, 640, 360);
      g.fillStyle = '#fff'; g.font = '40px sans-serif'; g.fillText(label, 30, 60);
      return A.storeImagePair(cv.toDataURL('image/png'));
    };
    const I = window.I = {
      photos: [await photo('P0', '#a33'), await photo('P1', '#383'), await photo('P2', '#338'), await photo('P3', '#775')],
      item: (id, text, more = {}, pics = []) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', body: '', images: pics.map((p) => p.thumb), imagesFull: pics.map((p) => p.full), imageEdits: pics.map(() => null) }, more),
      json: () => JSON.stringify(A.store.state.checklists),
      step: (id) => A.store.state.checklists.flatMap((c) => c.sections.flatMap((s) => s.items)).find((x) => x.id === id),
      edit: (id, more) => A.store.commit((s) => { Object.assign(s.checklists.flatMap((c) => c.sections.flatMap((x) => x.items)).find((x) => x.id === id), more); }),
      files: async () => { await A.store.flushPending(); return [...window.testDb.docs.keys()].filter((k) => /^images\/[^/]+$/.test(k)).length; },
      make: (o = {}) => window.CLMPlans.create(Object.assign({ open: ({ from } = {}) => window.__clmApp.aiBridge.openDraft({ lists: null, from }), apply: (d, ops) => d.apply(ops, { checklistId: 'c1' }), here: 'c1' }, o)),
      commit: (d) => { const { request } = d.preview(); return d.commit({ request, unitIds: window.CLMApproval.allUnits(request) }); },
      // すべての場所で 1 つ目の案を選び、before() の後に反映する
      async first(commands, before = () => {}) {
        const S = I.make();
        const added = await S.add(commands);
        const places = S.places().map((p) => p.name);
        const d = S.choose(Object.fromEntries(S.places().map((p) => [p.id, 1])));
        before();
        const { dropped } = d.rebase();
        const r = await I.commit(d);
        S.dispose();
        return { added, places, dropped: dropped.flatMap((u) => u.labels), ok: r.ok };
      },
      // 窓を開く。選び終わると I.result に入る
      async start(commands, options = {}) {
        I.plans = I.make(options);
        await I.plans.add(commands);
        I.result = null;
        I.ctrl = new AbortController();
        window.CLMCompare.open({ plans: I.plans, more: async () => ({ ok: false }), signal: I.ctrl.signal }).then((x) => { I.result = x; }, (e) => { I.result = e.code; });
      },
      reset() {
        if (I.ctrl) I.ctrl.abort();
        if (I.plans) I.plans.dispose();
        const p = I.photos;
        A.store.commit((s) => { s.checklists = [
          { id: 'c1', title: '一冊目', type: 'template', createdAt: 1, updatedAt: 1000, sections: [
            { id: 's1', title: '準備', items: [I.item('a', '手順A', { body: '<p>いろは</p><p>にほへ</p>' }, [p[0], p[1]]), I.item('b', '手順B', { note: 'メモB', body: '<p>一番目</p>' }, [p[2]])] },
            { id: 's2', title: '入力', items: [I.item('c', '手順C'), I.item('d', '手順D', {}, [p[3]])] }] },
          { id: 'c2', title: '二冊目', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 't1', title: '章', items: [I.item('x', '手順X', { body: '<p>本文X</p>' }), I.item('y', '手順Y')] }] }]; });
      },
    };
    I.reset();
    await A.store.flushPending();
    window.__clmApp.goEditor('c1');
    window.__clmApp.showStep('c1', 'b');
  });
  const run = (fn, arg) => page.evaluate(fn, arg);
  return { page, run, reset: () => run(() => window.I.reset()), first: (commands) => run((c) => window.I.first(c), commands) };
}

module.exports = { open, plan, set, draw, FRAME };
