'use strict';
// 反映していない操作が残っている時に、選んだ文が知らせずに消えないことの試験（docs/design-ai-editing.md 6 章）。Claude 版の画面を jsdom で起動し、進行（CLMFlow.run）と本物の下書きを、返事の並びを変えて動かす
//   RUNS=回数・SEED=種 を付けると、無作為の並びの数と始まりを変えられる
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeClaude, bootArtifact } = require('./artifact-harness');
const { rng } = require('./fake-random');

const clone = (v) => JSON.parse(JSON.stringify(v));
const DONE = JSON.stringify({ done: true, summary: '直しました。' });
const row = (...ops) => ops.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
const put = (range, text, more) => Object.assign({ op: 'replaceRange', range, text }, more);
const set = (stepId, more) => Object.assign({ op: 'updateStep', stepId }, more);
// 選ぶ文。名前 → [手順, 欄, 文, 短くした文]
const TEXTS = {
  甲: ['a', 'body', '往復の時はチェックを付ける。', '往復はチェックを付ける。'], 乙: ['a', 'body', '金額は片道ではなく、払った合計を入れる。', '金額は合計を入れる。'], 丙: ['a', 'body', '目的と行き先を短く書く。', '目的を短く書く。'],
  題: ['a', 'text', '交通費を申請する', '交通費を申請'], 注: ['a', 'caution', '税込みで入力する', '税込みで入力'], メ上: ['b', 'note', '起動に一分かかる。', '起動に一分。'], メ下: ['b', 'note', '両面で印刷して渡す。', '両面で印刷。'], 離: ['c', 'body', '領収書の番号を控える。', '領収書を控える。'],
};
const SHAPES = {
  段落: (...x) => x.map((v) => `<p>${v}</p>`).join(''), 箇条書き: (...x) => `<ul>${x.map((v) => `<li>${v}</li>`).join('')}</ul>`,
  表: (a, b, c) => `<table class="rb-table"><tbody><tr><td>${a}</td><td>${b}</td></tr><tr><td>${c}</td><td>末の欄</td></tr></tbody></table>`,
  改行: (...x) => `<p>${x.join('<br>')}</p>`,
};
// 手本の文。これを写した操作は、受け付けない（docs/design-ai-editing.md 10.4）
const COPY = 'ガスの臭いがする時は窓を開けて換気し、火気を使わずに当直の責任者へ電話で連絡してください。';
const item = (id, more) => Object.assign({ id, text: id, done: false, caution: '', note: '', time: '', images: [], body: '' }, more);
const stepOf = (lists, id) => lists[0].sections[0].items.find((x) => x.id === id);

async function boot(t) {
  const app = bootArtifact(fakeClaude());
  t.after(() => app.close());
  await app.api();
  const win = app.window;
  const { aiBridge, store, rangeTools } = win.__clmApp;
  const caps = await win.CLMFlow.capabilities({ imageLimits: null });
  const read = (field, value) => (field === 'body' ? rangeTools.text(value) : value);
  // names の文を選び、replies の返事で 1 件の指示を進める。answer は確認への答え。戻り値の card は、確認のカードに渡した内容（出ない時は null）
  async function order(names, replies, { shape = '段落', answer = 'all', compare = false, choose = null, limit = 'apply', ready = null, during = null, example = false } = {}) {
    const T = (k) => TEXTS[k][2];
    const items = [item('a', { text: T('題'), caution: `${T('注')}。必ず`, body: rangeTools.canon(SHAPES[shape](T('甲'), T('乙'), T('丙'))) }), item('b', { note: `${T('メ上')}${T('メ下')}` }), item('c', { body: rangeTools.canon(`<p>前の文</p><p>${T('離')}</p>`) }), item('d', { note: '触らない' })];
    store.commit((s) => { s.checklists = [{ id: 'c1', title: '見本', type: 'template', createdAt: 1, updatedAt: 1, sections: [{ id: 's1', title: '準備', items }] }]; });
    const lists = () => store.state.checklists;
    const ranges = names.map((k, i) => {
      const [stepId, field, quote] = TEXTS[k];
      const value = stepOf(lists(), stepId)[field];
      const start = read(field, value).indexOf(quote);
      assert.ok(start >= 0, k);
      return { id: `r${i + 1}`, kind: 'text', checklistId: 'c1', stepId, field, start, end: start + quote.length, quote, value };
    });
    const sample = example && win.CLMExamples.prepare({ example: { id: 'ex', title: '手本の手順書', sections: [{ id: 'es', title: '受付', items: [item('e1', { body: `<p>${COPY}</p>`, images: ['data:image/png;base64,iVBORw0KGgo='] })] }] }, checklists: lists(), scopeIds: ['c1'], checklistId: 'c1', texts: ['直してください。'], mark: 'M4RK' });
    let [sent, card, asks] = [0, null, 0];
    const prompts = [];
    const result = await win.CLMFlow.run({
      jobs: [{ scope: { target: 'range', checklistIds: ['c1'], checklistId: 'c1', stepIds: [...new Set(ranges.map((r) => r.stepId))], selectedStepIds: [], label: '選んだ範囲' }, ranges, example: sample || null, instruction: '直してください。', attachments: [], attachmentBlobs: [], attachedNames: [], dedupe: false }],
      bridge: aiBridge, lists: ['c1'], caps, limits: { retryDelay: 1 }, now: lists, textOf: rangeTools.text, draft: { ranges: win.CLMRange.limits('range', ranges) }, compare, ready,
      ask: async (prompt) => { prompts.push(prompt); if (during) during(sent, store); const a = replies[Math.min(sent, replies.length - 1)]; sent += 1; return { text: a, truncated: false }; },
      images: { prepare: async () => ({ blobs: [], ids: [], items: [] }), pixels: async () => null, encodeSheet: async () => null },
      ui: { ask: async () => ({ kind: 'auto' }), approve: async (info) => { asks += 1; card = info; return answer; }, limit: async () => { limit = limit === 'continue' ? 'apply' : limit; return limit; }, choose },
      common: { ops: win.CLMOps, attachmentSection: () => '', maxPromptBytes: 262144, today: '2026-12-23', editEdge: 1024, mark: 'M4RK' },
    });
    const place = (id) => (stepOf(lists(), id) ? { no: 'abcd'.indexOf(id) + 1, text: stepOf(lists(), id).text, where: '' } : null);
    const loss = card && card.loss;
    return { result, sent, asks, card, loss: loss && loss.items.map((x) => [x.range.id, x.now]), cannots: loss ? win.CLMResultText.cannotText(loss.cannots) : '', prompts, out: !!loss && loss.missed.some((x) => x.out), missed: loss ? win.CLMResultText.missedText(loss.missed, place, card.unitText) : '',
      of: (id) => stepOf(lists(), id), now: names.map((k) => read(TEXTS[k][1], stepOf(lists(), TEXTS[k][0])[TEXTS[k][1]])), body: () => rangeTools.text(stepOf(lists(), 'a').body) };
  }
  return { order, win };
}

test('反映していない操作が残り、選んだ文が消える・減る時は、理由を問わず確かめる。後の操作で直った時は確かめない', async (t) => {
  const { order } = await boot(t);
  const OUTSIDE = '手順 1「交通費を申請する」の注意（選んだ範囲の外）';
  const cut = (op, n) => JSON.stringify(op).slice(0, n);
  const [A, B] = [TEXTS.甲[2], TEXTS.乙[2]];
  // 名前: [選ぶ文, 返事, 消える・減る範囲, 反映しない変更, 対象を変えるボタンを出すか]。範囲がない時は、カードを出さない
  const cases = {
    '片方を消し、もう片方を書き換え（範囲の外を断った後）': [['甲', '乙'], [row(put('r1', ''), put('r2', '電車の金額。'), set('a', { caution: A }), DONE), row(put('r1', ''), put('r2', '電車の金額。'), DONE)], [['r1', '']], OUTSIDE, true],
    '片方を消すだけ（変わらない段落は書かない）': [['甲', '乙'], [row(put('r1', ''), set('a', { caution: A }), DONE), row(put('r1', ''), DONE)], [['r1', '']], OUTSIDE, true],
    '同じ範囲を何度も置き換えて、消す': [['甲', '乙'], [row(put('r1', '新しい文。'), put('r1', '別の文。'), put('r1', ''), set('d', { note: 'x' }), DONE), row(put('r1', '新しい文。'), put('r2', '電車。'), put('r1', ''), DONE)], [['r1', '']], '手順 4「d」のメモ（選んだ範囲の外）', true],
    '消して切れ、次の返事で同じ範囲に文を入れる': [['甲'], [row(put('r1', '')), row(put('r1', '新しい文。'), DONE)], null],
    '同じ返事で消して、文を入れる': [['甲'], [row(put('r1', ''), put('r1', '新しい文。'), DONE)], null],
    '消して切れ、次の返事は、ない範囲への書き込み': [['甲'], [row(put('r1', '')), row(put('r9', '新しい文。'), DONE), row(DONE)], [['r1', '']], '選んだ範囲の書き換え（対象の範囲が見つかりませんでした）', false],
    '消して切れ、次の返事で範囲の誤りを直す': [['甲', '離'], [row(put('r1', '')), row(put('r9', '新しい文。'), DONE), row(put('r2', '新しい文。'), DONE)], null],
    '消した行の後が途中で切れ、送り直さない': [['甲', '乙'], [`${row(put('r1', ''))}\n${cut(put('r2', '電車の金額。'), 45)}`, DONE], [['r1', '']], '手順 1「交通費を申請する」の本文（返事が途中で切れました）', false],
    '消した行の後が途中で切れ、次の返事で送り直す': [['甲', '乙'], [`${row(put('r1', ''))}\n${cut(put('r2', '電車の金額。'), 45)}`, row(put('r2', '電車の金額。'), DONE)], null],
    '範囲の名前より前で切れ、送り直さない': [['甲', '乙'], [`${row(put('r1', ''))}\n${cut(put('r2', '電車。'), 12)}`, DONE], [['r1', '']], '編集（返事が途中で切れました）', false],
    '最後の行（要約）が途中で切れた時': [['甲'], [`${row(put('r1', ''))}\n${DONE.slice(0, 20)}`, DONE], null],
    '断った返事の書き換えを、書き直した返事で落とす': [['甲', '乙'], [row(put('r1', ''), put('r2', '電車。'), put('r9', 'x'), DONE), row(put('r1', ''), put('r9', 'x')), DONE], null],
    '短くして、もう片方が断られる': [['甲', '乙'], [row(put('r1', TEXTS.甲[3]), put('r2', '電車。', { text: undefined }), DONE)], [['r1', TEXTS.甲[3]]], '手順 1「交通費を申請する」の本文（新しい文が書かれていません）', false],
    '元と同じ文は、反映していない操作に数えない': [['甲', '乙'], [row(put('r1', ''), put('r2', B), DONE)], null],
    '範囲の外が理由の cannot': [['甲'], [row(put('r1', ''), { op: 'cannot', request: '注意に移す', reason: '書けない', alternative: '', outside: true }, DONE)], [['r1', '']], '選んだ範囲の外の変更', true],
    '別の理由の cannot と消す操作で切れ、断られた後に、範囲の中だけを消す': [['甲'], [row({ op: 'cannot', request: '画像を消す', reason: '画像がない', alternative: '' }, put('r1', '')), row(put('r1', '新しい文。'), set('d', { note: 'x' }), DONE), row(put('r1', ''), DONE)], [['r1', '']], '手順 1「交通費を申請する」の本文（書き直した返事に、含まれていませんでした）、手順 4「d」のメモ（選んだ範囲の外）', true],
    '対応できない要望と、消すだけの返事': [['甲'], [row(put('r1', ''), { op: 'cannot', request: '画像に書き写す', reason: '画像がありません。', alternative: '' }, DONE)], [['r1', '']], '', false, '画像に書き写す（画像がありません）'],
    '対応できない要望と、消すだけの返事（順番が逆で、別の返事）': [['甲', '離'], [row({ op: 'cannot', request: '画像に書き写す', reason: 'x', alternative: '' }), row(put('r1', ''), put('r2', TEXTS.離[3]), DONE)], [['r1', '']], '', false, '画像に書き写す（x）'],
    '対応できない要望と、減るだけの返事': [['甲'], [row(put('r1', TEXTS.甲[3]), { op: 'cannot', request: '画像を消す', reason: '画像がありません', alternative: '' }, DONE)], null],
    '対応できない要望と、新しい文の返事': [['甲'], [row(put('r1', '新しい文。'), { op: 'cannot', request: '画像を消す', reason: '画像がありません', alternative: '' }, DONE)], null],
    'html の返事で片方を消す': [['甲', '乙'], [row(put('r1', ''), { op: 'replaceRange', range: 'r2', html: '<b>電車</b>の金額。' }, set('d', { note: 'x' }), DONE), row(put('r1', ''), { op: 'replaceRange', range: 'r2', html: '<b>電車</b>の金額。' }, DONE)], [['r1', '']], '手順 4「d」のメモ（選んだ範囲の外）', true],
    '欄の全体の返事で消す': [['注', '題'], [row(set('a', { caution: '。必ず' }), set('a', { note: 'x' }), DONE), row(set('a', { caution: '。必ず' }), DONE)], [['r1', '']], '手順 1「交通費を申請する」のメモ（選んだ範囲の外）', true],
    'ここを消して': [['甲'], [row(put('r1', ''), DONE)], null], '2 か所を消して': [['甲', '乙'], [row(put('r1', ''), put('r2', ''), DONE)], null],
    '短くして': [['甲', 'メ上'], [row(put('r1', TEXTS.甲[3]), put('r2', TEXTS.メ上[3]), DONE)], null], '敬語に': [['乙'], [row(put('r1', '払った合計を入れてください。'), DONE)], null],
  };
  for (const shape of Object.keys(SHAPES)) {
    for (const [name, [names, replies, loss, missed, wide, cannots = null]] of Object.entries(cases)) {
      const r = await order(names, replies, { shape, answer: 'reject' });
      if (name === '断った返事の書き換えを、書き直した返事で落とす') { assert.equal(r.result.ended, 'nothing'); continue; } // 断った返事が 2 回続いた時は、何も反映しない
      assert.deepEqual(clone(r.loss), loss, `${shape} ${name}`);
      if (!loss) { assert.equal(r.result.ended, 'applied', `${shape} ${name}`); continue; }
      assert.deepEqual([r.missed, r.out], [missed, wide], `${shape} ${name}`);
      if (cannots !== null) assert.equal(r.cannots, cannots, `${shape} ${name}`);
      assert.ok(r.body().includes(A) && r.body().includes(B), `${name}: ［反映しない］では変えない`);
    }
  }
});

test('手本の写しで断った操作も、反映していない操作に数える: 選んだ文が消える時は確かめ、書き直して直った時は確かめない', async (t) => {
  const { order } = await boot(t);
  const WHY = '手本の文と同じ所が残っていたため、反映しませんでした（「ガスの臭いがする時は窓を開けて換気し、火気を使わずに当直の責…」）';
  const at = (field, why = WHY) => `手順 1「交通費を申請する」の${field}（${why}）`;
  const bad = put('r2', COPY);
  // 名前: [選ぶ文, 返事, 消える・減る範囲（出ない時は null）, 反映しない変更, 送る回数]
  const cases = {
    '写しを外すと、消す操作だけになる返事は、何も入れずに書き直させる': [['甲', '乙'], [row(put('r1', ''), bad, DONE), row(put('r1', ''), put('r2', '電車の金額。'), DONE)], null, '', 2],
    '書き直した返事で、消す操作だけを書く': [['甲', '乙'], [row(put('r1', ''), bad, DONE), row(put('r1', ''), DONE)], [['r1', '']], at('本文'), 2],
    '消して切れた後に写し、書き直さない': [['甲', '乙'], [row(put('r1', '')), row(bad, DONE), row(DONE)], [['r1', '']], at('本文'), 3],
    '消して切れた後に写し、2 回目も写す': [['甲', '乙'], [row(put('r1', '')), row(bad, DONE), row(bad, DONE)], [['r1', '']], at('本文'), 3],
    '消して切れた後に写し、書き直して直る': [['甲', '乙'], [row(put('r1', '')), row(bad, DONE), row(put('r2', '電車の金額。'), DONE)], null, '', 3],
    '欄の全体を写す': [['甲', '注'], [row(put('r1', '')), row(set('a', { caution: COPY }), DONE), row(DONE)], [['r1', '']], at('注意'), 3],
    '手本の画像を写す': [['甲', '乙'], [row(put('r1', '')), row(put('r2', '電車の金額。'), { op: 'copyImage', imageId: 'e1#0', toStepId: 'a' }, DONE)], [['r1', '']], '画像のコピー（手本の手順と画像は写さないため、反映しませんでした）', 2],
    '写しと、範囲の外の変更': [['甲', '乙'], [row(put('r1', '')), row(bad, set('d', { note: 'x' }), DONE), row(put('r1', ''), DONE)], [['r1', '']], `${at('本文')}、手順 4「d」のメモ（選んだ範囲の外）`, 3],
  };
  for (const [name, [names, replies, loss, missed, sent]] of Object.entries(cases)) {
    const r = await order(names, replies, { example: true, answer: loss ? 'reject' : 'all' });
    assert.deepEqual([clone(r.loss), r.missed, r.sent, r.result.ended], [loss, missed, sent, loss ? 'discarded' : 'applied'], name);
    if (loss) assert.ok(r.body().includes(TEXTS.甲[2]), `${name}: ［反映しない］では変えない`);
    assert.ok(!JSON.stringify(r.now).includes(COPY), name);
  }
  // 編集案の中の写しは、その案を使わずに作り直させる。直らない時は、残った案に注意を書く
  const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
  let warns = null;
  const choose = async ({ plans }) => { const list = plans.places(); warns = list.map((p) => plans.view(p.id).plans.map((x) => x.warn)); return Object.fromEntries(list.map((p) => [p.id, p.plans[0].no])); };
  const first = row(plan('p1', 1, '消す', put('r1', '')), plan('p2', 1, '直す', put('r2', COPY)), DONE);
  const left = await order(['甲', '離'], [first, DONE, DONE], { compare: true, choose, answer: 'reject', example: true });
  assert.deepEqual([clone(warns), clone(left.loss)], [[['選んだ文が消えます。受け付けられない変更は含みません。']], [['r1', '']]]);
  assert.match(left.missed, /手順 3「c」の本文（手本の文と同じ所/);
  const good = await order(['甲', '離'], [first, row(plan('p2', 1, '直す', put('r2', '新しい文。')), DONE)], { compare: true, choose, answer: 'reject', example: true });
  assert.deepEqual([clone(warns), clone(good.loss)], [[[''], ['']], null], '書き直して使える案になった時');
});

test('同じ欄に範囲が 2 つ以上ある時: 欄の全体を書いた返事は、範囲ごとに書き直させる。ふつうの指示が、書き直しの回数で失敗しない', async (t) => {
  const { order } = await boot(t);
  const [U, D] = [TEXTS.メ上, TEXTS.メ下];
  const whole = (a, b) => set('b', { note: `${a}${b}` });
  const LOOK = { op: 'look', images: ['a#0'] };
  for (const [name, a, b] of [['2 か所を短くして', U[3], D[3]], ['2 か所を敬語にして', '起動に一分かかります。', '両面で印刷して渡してください。'], ['2 か所を消して', '', '']]) {
    const [bad, good] = [whole(a, b), [put('r1', a), put('r2', b)]];
    for (const [how, names, replies] of [
      ['1 回目が欄の全体', ['メ上', 'メ下'], [row(bad, DONE), row(...good, DONE)]],
      ['2 回続けて欄の全体', ['メ上', 'メ下'], [row(bad, DONE), row(bad, DONE), row(...good, DONE)]],
      ['ほかの誤りの後', ['メ上', 'メ下'], [row({ op: 'replaceRange', range: 'r1' }, DONE), row(bad, DONE), row(...good, DONE)]],
      ['読めない返事と、途中で切れた返事の後', ['メ上', 'メ下'], ['読めない返事', row(bad), row(...good, DONE)]],
      ['画像の要求の後', ['メ上', 'メ下'], [row(LOOK, DONE), row(bad, DONE), row(...good, DONE)]],
      ['ほかの欄の変更は通った時', ['メ上', 'メ下', '注'], [row(put('r3', '税抜きで書く'), bad, DONE), row(...good, DONE)]],
      ['1 件ずつ、別の返事で書いた時', ['メ上', 'メ下'], [row(bad, DONE), row(good[0]), row(good[1], DONE)]],
    ]) {
      const r = await order(names, replies);
      assert.deepEqual([r.result.ended, r.asks, r.sent], ['applied', 0, replies.length], `${name}: ${how}`);
      assert.deepEqual([r.of('b').note, clone(r.result.rejected).filter((x) => /範囲ごとに/.test(x))], [`${a}${b}`, []], `${name}: ${how}`);
      if (names.length > 2) assert.equal(r.of('a').caution, '税抜きで書く。必ず');
      assert.match(r.prompts[0], /範囲ごとに 1 件ずつ書く/);
    }
  }
  const never = await order(['メ上', 'メ下', '注'], [row(put('r3', '税抜きで書く'), whole('甲', '乙'), DONE), row(DONE)]);
  assert.ok(never.result.rejected.some((x) => /範囲ごとに/.test(x)), '直らない時は、理由を結果に書く');
  assert.doesNotMatch((await order(['メ上'], [row(put('r1', 'x'), DONE)])).prompts[0], /範囲ごとに 1 件ずつ書く/);
});

test('案の比較: 使えなかった案の理由を問わず、選んだ文が消えるだけの案に注意を書き、選んだ後に確かめる。使える案ができた範囲は数えない', async (t) => {
  const { order } = await boot(t);
  const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
  const go = async (names, replies, pick = 0) => {
    let warns = null;
    const choose = async ({ plans }) => { const list = plans.places(); warns = list.map((p) => plans.view(p.id).plans.map((x) => x.warn)); return Object.fromEntries(list.map((p) => [p.id, p.plans[Math.min(pick, p.plans.length - 1)].no])); };
    const r = await order(names, replies, { compare: true, choose, answer: 'reject' });
    return [clone(warns), clone(r.loss)];
  };
  const WARN = '選んだ文が消えます。受け付けられない変更は含みません。';
  assert.deepEqual(await go(['甲'], [row(plan('p1', 1, '消す', put('r1', '')), plan('p1', 2, '直す', put('r1', '新しい文。')), DONE)]), [[['', '']], null], '消す案だけでは確かめない');
  assert.deepEqual(await go(['甲', '離'], [row(plan('p1', 1, '消す', put('r1', '')), plan('p2', 1, '直す', put('r2', '')), DONE)]), [[[''], ['']], null]);
  const [warns, loss] = await go(['甲', '離'], [row(plan('p1', 1, '消す', put('r1', '')), plan('p2', 1, '直す', put('r2', '新しい文。', { text: undefined })), DONE), DONE, DONE]);
  assert.deepEqual([warns, loss], [[[WARN]], [['r1', '']]], '使える案ができなかった場所がある時');
  assert.deepEqual(await go(['甲', '離'], [row(plan('p1', 1, '消す', put('r1', '')), plan('p2', 1, '直す', put('r2', '新しい文。', { text: undefined })), DONE), row(plan('p2', 1, '直す', put('r2', '新しい文。')), DONE)]), [[[''], ['']], null], '書き直して使える案になった時');
});

test('反映を待つ間に変更の一部が外れて、選んだ文が消えるだけになる時は、反映の前に確かめる', async (t) => {
  const { order } = await boot(t);
  let store;
  const during = (_, s) => { store = s; };
  const ready = async () => { store.commit((s) => { const x = stepOf(s.checklists, 'c'); if (!x.body.includes('利用者')) x.body = '<p>利用者が直した文</p>'; }); };
  const r = await order(['甲', '離'], [row(put('r1', ''), put('r2', '新しい文。'), DONE)], { ready, during, answer: 'reject' });
  assert.deepEqual(clone(r.loss), [['r1', '']]);
  assert.match(r.missed, /手順 3「c」の本文/);
  assert.ok(r.body().includes(TEXTS.甲[2]));
  const calm = await order(['甲', '離'], [row(put('r1', ''), put('r2', '新しい文。'), DONE)], { ready: async () => {}, during });
  assert.deepEqual([calm.asks, calm.result.ended], [0, 'applied'], '外れた変更がない時は、確かめない');
});

// 返事の並びを無作為に作る。確かめ方は、進行の記録を使わず、返事の中身と、反映した後の手順書だけから決める
test('無作為な返事の並び: 反映していない操作があるのに、知らせずに選んだ文が消えない。すべて反映した時は、余計に確かめない', async (t) => {
  const { order } = await boot(t);
  const [RUNS, SEED] = [Number(process.env.RUNS || 400), Number(process.env.SEED || 1)];
  const seen = { copied: 0, lost: 0, cannot: 0, cards: 0, calm: 0, erased: 0, applied: 0, quiet: 0 };
  for (let seed = SEED; seed < SEED + RUNS * 1.5; seed++) { // 後の 3 分の 1 は、手本を選んでいて、手本の文を写すことがある
    const example = seed >= SEED + RUNS;
    const pick = rng(seed * 977 + 5);
    const one = (list) => list[pick(list.length)];
    const names = [];
    const want = 1 + pick(4);
    const pool = one([['甲', '乙', '丙', '題', '注', 'メ上', 'メ下', '離'], ['甲', '乙', '丙', '離'], ['甲', '乙', '丙', 'メ上', 'メ下']]);
    while (names.length < want && names.length < pool.length) { const k = one(pool); if (!names.includes(k)) names.push(k); }
    const calm = pick(4) === 0; // 誤りも範囲の外の変更もない返事 1 回
    let made = 0;
    const words = new Map(); // 範囲に書いた新しい文 → 範囲の番号
    const said = []; // 返事ごとの [{ i（範囲の番号）, kind: 'new'・'short'・'erase'・'cut'（途中で切れた）・'bad'（いつも反映できない）・'maybe'（切れて分からない） }]
    const write = (i) => {
      const [stepId, field, quote, short] = TEXTS[names[i]];
      const k = pick(10);
      const text = k < 5 ? '' : k < 7 ? short : `新${(made += 1)}の文。`;
      const kind = k < 5 ? 'erase' : k < 7 ? 'short' : 'new';
      if (example && !calm && pick(4) === 0) return [{ i, kind: 'cut', copy: true }, field === 'body' ? { op: 'replaceRange', range: `r${i + 1}`, html: `<b>${COPY}</b>` } : put(`r${i + 1}`, COPY)]; // 切れた物と同じく、反映しない
      if (k >= 7) words.set(text, i);
      if (field !== 'body' && pick(6) === 0 && names.filter((n) => TEXTS[n][0] === stepId && TEXTS[n][1] === field).length === 1) {
        const rest = field === 'text' ? ['', ''] : field === 'caution' ? ['', '。必ず'] : names[i] === 'メ上' ? ['', TEXTS.メ下[2]] : [TEXTS.メ上[2], ''];
        if (field !== 'text' || text) return [{ i, kind }, set(stepId, { [field]: rest.join(text) })];
      }
      return [{ i, kind, quote }, field === 'body' && text && pick(4) === 0 ? { op: 'replaceRange', range: `r${i + 1}`, html: `<b>${text}</b>` } : put(`r${i + 1}`, text, pick(5) ? {} : { dropBlank: true })];
    };
    const bads = [() => set('d', { note: `外${pick(99)}` }), () => set('a', { time: '5 分' }), () => ({ op: 'deleteStep', stepId: 'd' }), () => ({ op: 'addStep', sectionId: 's1', text: '新' }), () => put('r9', `迷${pick(999)}`), () => ({ op: 'cannot', request: '移す', reason: '書けないため', alternative: '', outside: true }), () => ({ op: 'mergeSteps', stepId: 'b', intoStepId: 'a' })];
    const replies = Array.from({ length: calm ? 1 : 6 }, () => {
      const log = [];
      const rows = [];
      if (calm) { for (let i = 0; i < names.length; i++) if (i === 0 || pick(3)) { const [x, op] = write(i); log.push(x); rows.push(JSON.stringify(op)); } } else {
        for (let n = pick(4) + (pick(5) ? 1 : 0); n > 0; n--) {
          if (pick(12) === 0) { rows.push(JSON.stringify({ op: 'cannot', request: `頼み${pick(9)}`, reason: '画像がないため', alternative: '' })); log.push({ i: -1, kind: 'no' }); } else if (pick(7) === 0) { rows.push(JSON.stringify(one(bads)())); log.push({ i: -1, kind: 'bad' }); } else { const [x, op] = write(pick(names.length)); log.push(x); rows.push(JSON.stringify(op)); }
        }
        if (pick(3) === 0) { // 途中で切れる
          const [x, op] = write(pick(names.length));
          const text = JSON.stringify(op);
          const at = 1 + pick(text.length - 2);
          rows.push(text.slice(0, at));
          log.push(/"range":"r\d"/.test(text.slice(0, at)) ? { i: x.i, kind: 'cut', kept: /新\d/.test(text.slice(0, at)) } : { i: -1, kind: 'maybe' });
          said.push(log);
          return rows.join('\n');
        }
        if (pick(8) === 0) { said.push(log); return rows.join('\n') || '読めない返事'; }
      }
      said.push(log);
      return rows.concat(DONE).join('\n');
    });
    const r = await order(names, replies, { shape: one(Object.keys(SHAPES)), limit: one(['apply', 'continue', 'discard']), example });
    const used = said.slice(0, r.sent).concat(Array.from({ length: Math.max(0, r.sent - said.length) }, () => said[said.length - 1])).flat();
    const why = `種 ${seed}（${names}）\n${replies.slice(0, r.sent).join('\n--\n')}\n結果 ${r.result.ended} ${JSON.stringify(r.now)}\nカード ${JSON.stringify(r.loss)} ${r.missed}`;
    assert.equal(r.of('d') && r.of('d').note, '触らない', why);
    assert.ok(!JSON.stringify(r.now).includes(COPY), why);
    if (used.some((x) => x.copy)) seen.copied += 1;
    assert.doesNotMatch(String((r.result.error && r.result.error.name) || ''), /TypeError|ReferenceError/, why);
    // 反映した後の、範囲ごとの状態
    const state = names.map((k, i) => {
      const [, , quote, short] = TEXTS[k];
      const text = r.now[i];
      if (text.includes(quote)) return 'same';
      if ([...words].some(([w, at]) => at === i && text.includes(w))) return 'new';
      return text.includes(short) ? 'short' : 'gone';
    });
    if (r.result.ended !== 'applied') { assert.ok(state.every((x) => x === 'same'), why); seen.quiet += 1; continue; }
    seen.applied += 1;
    const lost = state.flatMap((x, i) => (['gone', 'short'].includes(x) ? [i] : []));
    if (r.loss) assert.ok(clone(r.loss).every(([id]) => lost.includes(Number(id.slice(1)) - 1)) && r.loss.length === (r.missed ? lost.length : state.filter((x) => x === 'gone').length), `消える範囲だけを、すべて書く: ${why}`);
    // 必ず反映していない操作: いつも反映できない物、範囲への最後の操作が文を入れる物か切れた物なのに、文がない物、できた所までの反映
    const last = names.map((_, i) => used.filter((x) => x.i === i).pop());
    const missed = used.some((x) => x.kind === 'bad') || r.result.partial || last.some((x, i) => x && ((x.kind === 'new' && state[i] !== 'new') || x.kind === 'cut' || (x.kind === 'short' && state[i] === 'gone')));
    if (lost.length) {
      seen.erased += 1;
      if (state.includes('gone') && used.some((x) => x.kind === 'no')) { seen.cannot += 1; assert.ok(r.loss, `対応できない事があるのに、知らせずに消えた: ${why}`); }
      if (missed) { seen.lost += 1; assert.ok(r.loss, `知らせずに消えた: ${why}`); }
      if (calm) assert.equal(r.asks, 0, `余計に確かめた: ${why}`);
    }
    if (r.loss) seen.cards += 1;
    if (calm) { seen.calm += 1; assert.equal(r.asks, 0, why); assert.deepEqual(state, names.map((_, i) => { const x = used.filter((y) => y.i === i).pop(); return !x ? 'same' : { new: 'new', short: 'short', erase: 'gone' }[x.kind]; }), why); }
  }
  assert.ok(RUNS < 400 || (seen.lost > RUNS / 10 && seen.calm > RUNS / 6 && seen.erased > seen.lost), JSON.stringify(seen));
  t.diagnostic(JSON.stringify(seen));
});

test('反映の途中（下書きを今の手順書に入れる直前）で利用者が直して、変更の一部だけが外れる時も、選んだ文が消える前に確かめる', async (t) => {
  const { order } = await boot(t);
  for (const [at, answer] of [[1, 'none'], [2, 'none'], [2, 'all']]) {
    let calls = 0;
    const edit = (s) => s.commit((x) => { stepOf(x.checklists, 'b').note = '利用者が直した文'; });
    let live = null;
    const r = await order(['甲', 'メ上'], [row(put('r1', ''), put('r2', `${TEXTS.甲[2]}起動に一分かかる。`), DONE)], { answer, during: (_, s) => { live = s; }, ready: async () => { calls += 1; if (calls === at) edit(live); } });
    assert.ok(calls >= at, `${calls}`);
    assert.equal(r.asks, 1, `${at} 回目に直す`);
    assert.deepEqual(r.loss, [['r1', '']]);
    assert.match(r.missed, /手順 2/);
    assert.equal(r.body().includes(TEXTS.甲[2]), answer !== 'all');
    assert.equal(r.of('b').note, '利用者が直した文');
  }
});
