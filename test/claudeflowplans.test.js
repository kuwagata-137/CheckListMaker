'use strict';
// 案を比べる指示の進行（claude-flow-plans.js）の試験（docs/design-ai-editing.md 7 章・14.10）。画像と窓は claudeplansflow.browser.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const { fakeDraft } = require('./fake-draft');
const src = (name) => require(path.join(ROOT, 'artifact', 'src', name));
const Ops = require('../checklist-ops.js');
const Flow = src('claude-flow.js');
const Plans = src('claude-plans.js');
src('claude-flow-plans.js');

const lines = (...rows) => rows.map((x) => JSON.stringify(x)).join('\n');
const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const note = (stepId, text = 'メモ') => ({ op: 'updateStep', stepId, note: text });
const DONE = { done: true, summary: '要約' };
const one = (text = '新') => plan('p1', 1, '短く', note('a', text));

async function run({ answers, choose = () => ({}), ui = {}, limits, size = 2, body = '', common = {}, compare = true }) {
  const items = Array.from({ length: size }, (_, i) => ({ id: 'abcdefghijklmnopqrstuvwxyz'[i], text: `手順${i}`, done: false, note: '', caution: '', time: '', body, images: [] }));
  const store = { state: { settings: {}, checklists: [{ id: 'c1', title: '見本', type: 'normal', sections: [{ id: 's1', title: '準備', items }] }] } };
  const make = fakeDraft(store);
  const log = { prompts: [], ui: [], opened: 0 };
  const result = await Flow.run({
    compare, jobs: [{ scope: { target: 'current', checklistIds: ['c1'], checklistId: 'c1', selectedStepIds: [], label: 'この手順書' }, instruction: '直して', attachments: [], attachmentBlobs: [], attachedNames: [] }],
    bridge: { openDraft: () => { const d = make(); log.opened += 1; const end = d.dispose; let live = true; d.dispose = () => { if (live) log.opened -= 1; live = false; end(); }; return d; } },
    lists: ['c1'], caps: await Flow.capabilities({}), limits,
    ask: async (prompt) => { log.prompts.push(prompt); assert.ok(answers.length, '返事を用意していない送信'); const a = answers.shift(); if (a instanceof Error) throw a; return { text: a, truncated: false }; },
    images: { prepare: async () => ({ blobs: [], ids: [], items: [] }), pixels: async () => null, encodeSheet: async () => null },
    ui: { ask: async () => ({ kind: 'auto' }), approve: async (x) => { log.ui.push(['approve', x.measure]); return ui.approve || 'all'; }, limit: async (x) => { log.ui.push(['limit', x]); return ui.limit; },
      choose: async (x) => { log.ui.push(['choose']); return x.ready() ? choose(x, log) : {}; } },
    common: { ops: Ops, attachmentSection: () => '', maxPromptBytes: 262144, today: '2026-12-23', editEdge: 1024, mark: 'M4RK', ...common },
  });
  assert.equal(log.opened, 0, '開いた下書きは、すべて捨てる');
  return { result, log, items: store.state.checklists[0].sections[0].items };
}
const all = ({ plans }) => Object.fromEntries(plans.places().map((p) => [p.id, 1]));

test('案の比較: チェックがない指示では、命令 plan を説明せず、使われても受け付けない', async () => {
  const r = await run({ compare: false, answers: [lines(one(), DONE), lines(note('a'), DONE)] });
  assert.doesNotMatch(r.log.prompts[0], /"op":"plan"|編集案/);
  assert.match(r.log.prompts[1], /この画面では使えません/);
  assert.equal(r.items[0].note, 'メモ');
});

test('案の比較: 送る回数の上限では、できた案から選ぶか、続けるか、反映しないかを選べる', async () => {
  const cut = lines(one()); // 最後の行がない返事
  const limits = { sends: 1, looks: 3, fixes: 0 };
  const apply = await run({ answers: [cut, lines({ op: 'look', images: [{ id: 'a#0' }] })], limits, ui: { limit: 'apply' }, choose: all }).catch((e) => e);
  assert.equal(apply.result.partial, true);
  const [, info] = apply.log.ui.find((x) => x[0] === 'limit');
  assert.deepEqual([info.changed, info.places], [0, 1]);
  assert.equal(apply.items[0].note, '新');
  const off = await run({ answers: [cut, lines({ op: 'look', images: [{ id: 'a#0' }] })], limits, ui: { limit: 'discard' } });
  assert.deepEqual([off.result.ended, off.items[0].note, off.log.ui.some((x) => x[0] === 'choose')], ['discarded', '', false]);
});

test('案の比較: 使える案をまだ受け取っていない間は、書き直しの返事でも質問できる。受け取った後は、質問できない', async () => {
  const ASK = { op: 'ask', question: 'どれを直しますか。', options: [{ label: '手順 1' }, { label: '手順 2' }] };
  const asks = (log) => log.prompts.map((x) => [/"op":"ask"/.test(x), /質問してください/.test(x)]);
  const early = await run({ answers: [lines(plan('p1', 1, '短く', note('zz')), DONE), lines(ASK), lines(one(), DONE)], choose: all });
  assert.deepEqual([asks(early.log), early.items[0].note], [[[true, true], [true, true], [false, false]], '新']);
  assert.equal(early.result.question.question, 'どれを直しますか。');
  const late = await run({ answers: [lines(one()), lines(ASK), lines(DONE)], choose: all });
  assert.deepEqual(asks(late.log), [[true, true], [false, false], [false, false]], '依頼文の 2 か所で、質問できるかがそろう');
  assert.match(late.log.prompts[2], /もう質問はできません/);
  assert.deepEqual([late.result.question, late.items[0].note], [null, '新']);
});

test('案の比較: 20 件以上を変える案は、選んだ後に、反映の前の確認をする', async () => {
  const many = plan('p1', 1, '全部', ...[...'abcdefghijklmnopqrstu'].map((id) => note(id)));
  const r = await run({ size: 21, answers: [lines(many, DONE)], choose: all });
  assert.deepEqual(r.log.ui.map((x) => x[0]), ['choose', 'approve']);
  assert.equal(r.items[20].note, 'メモ');
  const off = await run({ size: 21, answers: [lines(many, DONE)], choose: all, ui: { approve: 'discard' } });
  assert.deepEqual([off.result.ended, off.items[20].note], ['discarded', '']);
});

test('案の比較: 作り直す途中の誤りと、［別の案を作る］の時間切れ・使えない返事では、手順書を変えない', async () => {
  const reasons = [];
  const tries = (n) => async ({ plans, more }) => { for (let i = 0; i < n; i++) reasons.push(await more(plans.places()[0].id, new AbortController().signal)); return {}; };
  const late = await run({ answers: [lines(one(), DONE)], limits: { aside: 0 }, choose: tries(1) });
  assert.deepEqual([reasons[0].ok, late.result.ended, late.log.ui.some((x) => x[0] === 'limit')], [false, 'discarded', false]);
  assert.match(reasons[0].reason, /上限/);
  const wide = lines(plan('p1', 1, '広い', note('b')), DONE);
  const bad = await run({ answers: [lines(one(), DONE), wide, wide, wide], choose: tries(1) });
  assert.match(reasons[1].reason, /この場所ではない所/);
  assert.match(bad.log.prompts[2], /編集案は使えません（案「広い」は使えません: この場所ではない所/);
  assert.equal(bad.items[1].note, '');
});

test('案の比較: 分けて送る時、案が 10 か所になったら残りを送らず、そのことを知らせる', async () => {
  const body = `<p>${'あ'.repeat(3000)}</p>`;
  const plans = (n) => [...'abcdefghij'].slice(0, n).map((id, i) => plan(`p${i}`, 1, '短く', note(id)));
  const r = await run({ size: 26, body, common: { maxPromptBytes: 90000 }, answers: [lines(...plans(10), DONE)], choose: all });
  assert.match(r.log.prompts[0], /これは 1 回目です/);
  assert.equal(r.log.prompts.length, 1);
  assert.match(r.result.notices.join(), new RegExp(`編集案が ${Plans.LIMITS.places} か所になったため、残り`));
  assert.equal(r.items[0].note, 'メモ'); // 偽の下書きは、1 つ目の案だけを反映する
});

test('案の比較: 選ばなかった案の理由は書かず、選んだ案の、受け付けなかった変更は書く', async () => {
  const answers = () => [lines(plan('p1', 1, '甲', note('a'), note('zz')), plan('p1', 2, '乙', note('a', '乙')), DONE)];
  assert.match((await run({ answers: answers(), choose: all })).result.rejected.join(), /zz/);
  const other = await run({ answers: answers(), choose: ({ plans }) => ({ [plans.places()[0].id]: 2 }) });
  assert.deepEqual([other.result.rejected, other.items[0].note], [[], '乙']);
});
