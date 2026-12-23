'use strict';
// 範囲の外の変更を断った後の、書き直しの返事の扱い（docs/design-ai-editing.md 6 章の表）。1 回目と 2 回目の返事の組み合わせを、偽の Claude と本物の下書きで、すべて試す
//   SHOT_DIR=フォルダ を付けて実行すると、確認のカードと結果の画像を保存する
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { row, DONE } = require('./panel-browser');
const { start, BODY } = require('./range-browser');

const browserTest = browserPage(test, []);
const put = (text, range = 'r1') => ({ op: 'replaceRange', range, text });
const caution = (text) => ({ op: 'updateStep', stepId: 'a', caution: text });
const cannot = (more) => ({ op: 'cannot', request: '注意の欄に移す', reason: '注意の欄には書けないため', alternative: '', ...more });
const plan = (no, title, ...operations) => ({ op: 'plan', place: 'p1', plan: no, title, operations });
const SENTENCE = '金額は片道ではなく、払った合計を入れる。';
const REST = '<p>往復の時はチェックを付ける。</p>';
const NEEDS = '範囲の外の変更が必要な指示です。「対象」を「この手順書」に変えて送ってください。';
const LEFT = '範囲の外の変更は、反映していません。範囲の外も変える時は、「対象」を「この手順書」に変えて送ってください。';
const PLACE = '反映していない、範囲の外の変更: 手順 1「申請する」の注意';
const WIDER = '対象を「この手順書」に変えて依頼';
const ONLY = 'この変更だけを反映する';

// 1 回目の返事。どれも、範囲の外の変更（loss は、受け付けられない操作）があるため、断って書き直させる
const FIRST = {
  '消す＋注意に書く': { ops: [put(''), caution(SENTENCE)] },
  '注意に書くだけ': { ops: [caution(SENTENCE)] },
  '言い換える＋注意に書く': { ops: [put('合計の金額を書く。'), caution(SENTENCE)] },
  '消す＋ない範囲への操作': { ops: [put(''), put('足す', 'r9')], loss: true },
};
// 2 回目の返事と、決めた結果。none: 何も変えずに知らせる、ask: 確かめる、apply: 反映して、断った場所も書く、cannot: できない理由を書く
const SECOND = {
  '変更なし': { reply: () => row({ done: true, summary: '' }), end: 'none' },
  '変更なし（説明の文だけ）': { reply: () => `範囲の外のため、変更しませんでした。\n${row({ done: true, summary: '範囲の外のため、変更しませんでした。' })}`, end: 'none' },
  'もう一度、範囲の外を含む': { reply: (first) => row(...first.ops, DONE), end: 'none' },
  '消すだけ': { reply: () => row(put(''), DONE), end: 'ask', text: `選んだ文「${SENTENCE}」が消えます。`, body: REST },
  '短くするだけ': { reply: () => row(put('払った合計を入れる。'), DONE), end: 'ask', text: `選んだ文「${SENTENCE}」が、「払った合計を入れる。」に短くなります。`, body: `${REST}<p>払った合計を入れる。</p>` },
  '消す＋できない理由': { reply: () => row(put(''), cannot(), DONE), end: 'ask', text: `選んだ文「${SENTENCE}」が消えます。`, body: REST },
  '新しい文にする': { reply: () => row(put('電車とバスに払った合計を入れる。'), DONE), end: 'apply', body: `${REST}<p>電車とバスに払った合計を入れる。</p>` },
  'できない理由': { reply: () => row(cannot(), DONE), end: 'cannot' },
  'できない理由（範囲の外の印）': { reply: () => row(cannot({ outside: true }), DONE), end: 'cannot' },
};

const sentence = (t) => t.pick('.rb-body', '金額は', '入れる。');
const wait = (t, n) => t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k && document.querySelector('.cp-status').hidden, n);
const labels = (t, root) => t.run((q) => [...[...document.querySelectorAll(q)].pop().querySelectorAll('button')].map((b) => b.textContent), root);
const cardText = (t) => t.run(() => [...document.querySelectorAll('.cc-approval p')].map((p) => p.textContent));
const shot = (t, name) => (process.env.SHOT_DIR ? t.page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }) : null);

// 終わった後の表示と手順書を、決めた結果と比べる。before は送る前の手順書
async function check(t, second, { loss = false, before, n = 1, place = PLACE, answer = '反映しない' } = {}) {
  if (second.end === 'ask') {
    await t.card('.cc-approval');
    const texts = await cardText(t);
    assert.equal(texts[0], second.text);
    assert.equal(texts[1], loss ? '受け付けられない変更があったため、残りの変更だけを反映します。' : '範囲の外の変更（手順 1「申請する」の注意）は反映しません。');
    const buttons = (await labels(t, '.cc-approval')).filter((x) => !/変更を表示/.test(x));
    assert.deepEqual(buttons, loss ? [ONLY, '反映しない'] : [WIDER, ONLY, '反映しない']);
    assert.equal((await t.state()).json, before, '答えるまで、手順書を変えない');
    await t.press(answer, '.cc-approval');
  }
  await wait(t, n);
  const text = await t.last();
  assert.doesNotMatch(text, /理由の説明もありません|適用できる変更はありません/, '誤った案内を出さない');
  const buttons = await labels(t, '.cp-entry');
  const after = (await t.state()).json;
  if (second.end === 'none') {
    if (loss) assert.match(text, /残りを反映すると、選んだ範囲の文が消えるだけになるため、何も反映しませんでした。/);
    else { assert.ok(text.includes(NEEDS) && text.includes(place), text); assert.ok(buttons.includes(WIDER)); }
    assert.equal(after, before);
  } else if (second.end === 'cannot') {
    assert.match(text, /対応できなかった要望/);
    if (!loss) assert.ok(buttons.includes(WIDER), `${buttons}`);
    assert.equal(after, before);
  } else if (second.end === 'ask' && answer === '反映しない') {
    assert.match(text, /反映しませんでした。手順書は、指示を送る前のままです。/);
    assert.equal(after, before);
  } else {
    assert.match(text, /Claude が 1 件を変更しました。/);
    if (loss) assert.doesNotMatch(text, /範囲の外の変更/); else { assert.ok(text.includes(LEFT) && text.includes(place), text); assert.ok(buttons.includes(WIDER)); }
    assert.equal((await t.step('a')).body, second.body);
    assert.notEqual((await t.step('a')).caution, SENTENCE);
  }
  return text;
}

for (const [one, first] of Object.entries(FIRST)) {
  browserTest(`書き直しの返事: 1 回目「${one}」と、2 回目の返事のすべての組み合わせ`, async (s) => {
    for (const [two, second] of Object.entries(SECOND)) {
      for (const answer of second.end === 'ask' ? ['反映しない', ONLY] : ['']) {
        const t = await start(s);
        const before = (await t.state()).json;
        await sentence(t);
        await t.order('この文を、注意の欄に移して', row(...first.ops, DONE), second.reply(first));
        try { await check(t, second, { loss: !!first.loss, before, answer }); } catch (e) { e.message = `2 回目「${two}」${answer}: ${e.message}`; throw e; }
        assert.equal((await t.sent()).length, 2);
        assert.equal(await t.run(() => window.answers.length), 0);
        await t.page.close();
      }
    }
    assert.deepEqual(s.errors, []);
  });
}

// 2 回目の返事までの間に、ほかのやり取りがある時と、ほかの送り方
const MOVE = row(...FIRST['消す＋注意に書く'].ops, DONE);
const ASK = row({ op: 'ask', question: 'どこに書きますか', options: [{ label: '注意' }, { label: 'メモ' }] });
const LOOK = row({ op: 'look', images: [{ id: 'a#0' }] }, DONE);
const answerAsk = async (t) => { await t.card('.cc-question'); await t.press('回答して編集を始める', '.cc-question'); };
const BETWEEN = {
  '質問の後': [[MOVE, ASK], answerAsk],
  '形の誤りの後': [[MOVE, '読めない返事']],
  '初めの返事が読めない時': [['読めない返事', MOVE]],
  '画像を見た後': [[MOVE, LOOK]],
};
const PICKED = ['変更なし', '消すだけ', '新しい文にする'];
for (const [name, [replies, step]] of Object.entries(BETWEEN)) {
  browserTest(`書き直しの返事: ${name}でも、同じ扱いにする`, async (s) => {
    for (const two of PICKED) {
      const t = await start(s);
      const before = (await t.state()).json;
      await sentence(t);
      await t.order('この文を、注意の欄に移して', ...replies, SECOND[two].reply());
      if (step) await step(t);
      try { await check(t, SECOND[two], { before }); } catch (e) { e.message = `2 回目「${two}」: ${e.message}`; throw e; }
      await t.page.close();
    }
    assert.deepEqual(s.errors, []);
  });
}

browserTest('書き直しの返事: 送信の回数の上限に達した時。［続ける］の後も同じ扱いにし、［反映しない］でも、断った場所を書く', async (s) => {
  for (const two of [...PICKED, '']) {
    const t = await start(s);
    const before = (await t.state()).json;
    await t.run(() => { window.CLMFlow.LIMITS.sends = 1; });
    await sentence(t);
    await t.order('この文を、注意の欄に移して', MOVE, ...(two ? [SECOND[two].reply()] : []));
    await t.card('.cc-limit');
    await t.press(two ? '続ける' : '反映しない', '.cc-limit');
    if (two) await check(t, SECOND[two], { before });
    else {
      await wait(t, 1);
      const text = await t.last();
      assert.ok(text.includes(NEEDS) && text.includes(PLACE), text);
      assert.equal((await t.state()).json, before);
    }
    await t.page.close();
  }
  // 書き直しの送信に失敗した時
  const t = await start(s);
  const before = (await t.state()).json;
  await t.run(() => { window.CLMFlow.LIMITS.retryDelay = 0; });
  await sentence(t);
  await t.order('この文を、注意の欄に移して', MOVE, ...Array(4).fill({ code: 'unavailable' }));
  await wait(t, 1);
  const text = await t.last();
  assert.ok(text.includes(NEEDS) && text.includes(PLACE), text);
  assert.equal((await t.state()).json, before);
  await t.page.close();
  assert.deepEqual(s.errors, []);
});

browserTest('書き直しの返事: 修正指示でも、同じ扱いにする。「手順 3 の時間を 5 分にして」に変更なしで返っても、理由と、対象を変えるボタンを出す', async (s) => {
  const report = (request) => ({ done: true, summary: '', reviseReport: [{ request, result: 'done', detail: '' }] });
  for (const two of [...PICKED, '時間']) {
    const t = await start(s);
    await sentence(t);
    await t.order('敬語にして', row(put('金額は、払った合計をお入れください。'), DONE));
    await wait(t, 1);
    const before = (await t.state()).json;
    const time = two === '時間';
    const first = row(...(time ? [{ op: 'updateStep', stepId: 'c', time: '5' }] : [put(''), caution(SENTENCE)]), report('移す'));
    await t.order(time ? '手順 3 の時間を 5 分にして' : 'この文を、注意の欄に移して', first, time ? row({ done: true, summary: '' }) : SECOND[two].reply());
    const want = { ...SECOND[time ? '変更なし' : two] };
    if (want.end === 'ask') want.text = '選んだ文「金額は、払った合計をお入れください。」が消えます。';
    const text = await check(t, want, { before, n: 2, place: time ? '反映していない、範囲の外の変更: 手順 3「旧システムを開く」の所要時間' : PLACE });
    if (want.end === 'none') assert.doesNotMatch(text, /修正指示への対応/);
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

browserTest('書き直しの返事: 確認のカードの［対象を「この手順書」に変えて依頼］で、同じ指示を送り直す。失敗した時は、指示を入力欄に戻す', async (s) => {
  for (const fail of [false, true]) {
    const t = await start(s);
    const before = await t.state();
    await sentence(t);
    await t.order('この文を、注意の欄に移して', MOVE, SECOND['消すだけ'].reply());
    await t.card('.cc-approval');
    await shot(t, 'loss-card');
    await t.run((list) => { window.CLMFlow.LIMITS.retryDelay = 0; window.answers.push(...list); }, fail ? Array(4).fill({ code: 'unavailable' }) : [row({ op: 'updateStep', stepId: 'a', body: REST, caution: SENTENCE }, DONE)]);
    await t.press(WIDER, '.cc-approval');
    await wait(t, 2);
    const [a, sent] = [await t.step('a'), await t.sent()];
    assert.match(sent[2].prompt, /この文を、注意の欄に移して/);
    assert.ok(sent[2].prompt.includes(`"text":"${SENTENCE}"`), '「この文」の場所を渡す');
    assert.match(await t.run(() => document.querySelector('.cp-entry').textContent), fail ? /範囲の外の変更が必要な指示です/ : /対象を変えて依頼しました。/);
    assert.equal(await t.run(() => document.getElementById('cp-instr').value), fail ? 'この文を、注意の欄に移して' : '');
    if (fail) assert.equal((await t.state()).json, before.json);
    else { assert.deepEqual([a.body, a.caution], [REST, SENTENCE]); await t.undo(); assert.equal((await t.state()).json, before.json, '1 回で元に戻る'); }
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

browserTest('書き直しの返事: ［この変更だけを反映する］の後に対象を変えて依頼すると、消した文も渡す', async (s) => {
  const t = await start(s);
  await sentence(t);
  await t.order('この文を、注意の欄に移して', MOVE, SECOND['消すだけ'].reply());
  await t.card('.cc-approval');
  await t.press(ONLY, '.cc-approval');
  await wait(t, 1);
  await shot(t, 'loss-applied');
  await t.run((a) => { window.sent.length = 0; window.answers.push(a); }, row(caution(SENTENCE), DONE));
  await t.press(WIDER);
  await wait(t, 2);
  assert.ok((await t.sent())[0].prompt.includes(`範囲の中を変える前の文:\n「${SENTENCE}」`));
  const a = await t.step('a');
  assert.deepEqual([a.body, a.caution], [REST, SENTENCE]);
  await t.page.close();
});

browserTest('書き直しの返事: 範囲の外を変えない指示では、消す時も短くする時も確かめない。1 回の返事で消して、ほかはできないと答えた時は確かめる', async (s) => {
  for (const [ops, card] of [[[put('')], false], [[put('払った合計を入れる。')], false], [[put(''), cannot({ outside: true })], true]]) {
    const t = await start(s);
    const before = (await t.state()).json;
    await sentence(t);
    await t.order('直して', row(...ops, DONE));
    if (card) {
      await t.card('.cc-approval');
      assert.deepEqual((await cardText(t)).slice(0, 2), [`選んだ文「${SENTENCE}」が消えます。`, '範囲の外の変更は反映しません。']);
      await t.press('反映しない', '.cc-approval');
    }
    await wait(t, 1);
    if (card) assert.equal((await t.state()).json, before); else assert.match(await t.last(), /1 件を変更しました/);
    await t.page.close();
  }
});

// 案を比べてから反映する
const openWindow = async (t) => { await t.card('.cc-offer'); await t.press('編集案を比べる'); await t.page.waitForSelector('.cmp-dialog'); };
const choose = async (t, no) => { await realClick(t.page, (n) => document.querySelector(`.cmp-dialog input[value="${n}"]`), no); await realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary')); await t.page.waitForFunction(() => !document.querySelector('.cmp-dialog')); };
const outPlan = (no) => plan(no, '注意に移す', put(''), caution(SENTENCE));
async function compare(s, ...answers) {
  const t = await start(s);
  const before = (await t.state()).json;
  await sentence(t);
  await t.run(() => document.getElementById('cp-compare').click());
  await t.order('この文を、注意の欄に移して', ...answers);
  return { t, before };
}
browserTest('書き直しの返事: 案の比較でも、同じ扱いにする', async (s) => {
  for (const two of PICKED) {
    const { t, before } = await compare(s, row(outPlan(1), DONE), two === '変更なし' ? SECOND[two].reply() : row(plan(1, '案', put(two === '消すだけ' ? '' : '電車とバスに払った合計を入れる。')), DONE));
    if (two !== '変更なし') { await openWindow(t); await choose(t, 1); }
    try { await check(t, SECOND[two], { before }); } catch (e) { e.message = `2 回目「${two}」: ${e.message}`; throw e; }
    await t.page.close();
  }
  // 同じ返事の、ほかの案だけが範囲の外を変える時
  const { t, before } = await compare(s, row(outPlan(1), plan(2, '消す', put('')), DONE));
  await openWindow(t);
  await choose(t, 1);
  await check(t, SECOND['消すだけ'], { before });
  await t.page.close();
  assert.deepEqual(s.errors, []);
});

browserTest('書き直しの返事: ［別の案を作る］でも、同じ扱いにする', async (s) => {
  for (const two of ['消すだけ', '新しい文にする']) {
    const { t, before } = await compare(s, row(plan(1, '初めの案', put('合計の金額を書く。')), DONE));
    await openWindow(t);
    await t.run((list) => { window.answers.push(...list); }, [row(outPlan(1), DONE), row(plan(1, '案', put(two === '消すだけ' ? '' : '電車とバスに払った合計を入れる。')), DONE)]);
    await t.press('別の案を作る', '.cmp-dialog');
    await t.page.waitForFunction(() => window.answers.length === 0 && ![...document.querySelectorAll('.cmp-dialog .cmp-title')].some((x) => /初めの案/.test(x.textContent)));
    await choose(t, 1);
    try { await check(t, SECOND[two], { before }); } catch (e) { e.message = `2 回目「${two}」: ${e.message}`; throw e; }
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});
