'use strict';
// 範囲の外の変更を断った後の、書き直しの返事の扱い（docs/design-ai-editing.md 6 章の表）。1 回目と 2 回目の返事の組み合わせを、偽の Claude と本物の下書きで、すべて試す
//   SHOT_DIR=フォルダ を付けて実行すると、確認のカードと結果の画像を保存する
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { row, DONE } = require('./panel-browser');
const { start } = require('./range-browser');
const { rng } = require('./fake-random');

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
    assert.ok(texts[1].startsWith('反映しない変更: ') && texts[1].includes(loss ? '選んだ範囲の書き換え（対象の範囲が見つかりませんでした）' : '手順 1「申請する」の注意（選んだ範囲の外）'), texts[1]);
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
    // 断った場所と、対象を変えて依頼するボタンを残す。できない理由がある時は、その下に 1 つだけ出す
    if (!loss) assert.equal(buttons.filter((x) => x === WIDER).length, 1, `${buttons}`);
    if (loss || /対応できなかった要望/.test(text)) assert.ok(!text.includes(NEEDS)); else assert.ok(text.includes(place) && /範囲の外の変更(が必要な指示です|は、反映していません)。/.test(text), text);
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

browserTest('書き直しの返事: 範囲の外を変えない指示では、消す時も短くする時も確かめない。1 回の返事で消して、ほかはできないと答えた時は、理由を問わず確かめる', async (s) => {
  for (const [ops, card, buttons] of [[[put('')], false], [[put('払った合計を入れる。')], false], [[put(''), cannot({ outside: true })], ['反映しない変更: 選んだ範囲の外の変更', '対応できなかった事: 注意の欄に移す（注意の欄には書けないため）'], [WIDER, ONLY, '反映しない']],
    [[put(''), cannot({ request: '画像に書き写す', reason: '画像がありません。' })], ['対応できなかった事: 画像に書き写す（画像がありません）'], [ONLY, '反映しない']],
    [[put('払った合計を入れる。'), cannot({ request: '画像に書き写す', reason: '画像がありません。' })], false]]) {
    const t = await start(s);
    const before = (await t.state()).json;
    await sentence(t);
    await t.order('直して', row(...ops, DONE));
    if (card) {
      await t.card('.cc-approval');
      assert.deepEqual((await cardText(t)).slice(0, card.length + 1), [`選んだ文「${SENTENCE}」が消えます。`, ...card]);
      assert.deepEqual((await labels(t, '.cc-approval')).filter((x) => !/変更を表示/.test(x)), buttons);
      await shot(t, `cannot-${buttons.length}`);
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

// 範囲の外の変更が必要な印（断った操作、outside の cannot）と、選んだ文を消す操作が、別の返事や別の案にある時
const OUT = cannot({ outside: true });
const CUT = row(put('')); // 途中で切れた返事（done がない）
const NONE = row({ done: true, summary: '' });
const PATHS = {
  '消す操作だけで切れた後に断り、変更なし': { replies: [CUT, row(caution(SENTENCE), DONE), NONE], end: 'none' },
  '消す操作だけで切れた後に断り、できない理由': { replies: [CUT, row(caution(SENTENCE), DONE), row(OUT, { done: true })], end: 'cannot' },
  '言い換えだけで切れた後に断り、変更なし': { replies: [row(put('合計の金額を書く。')), row(caution(SENTENCE), DONE), NONE], end: 'none' },
  '消す操作だけで切れた後に、できない理由': { replies: [CUT, row(OUT, DONE)], end: 'ask', note: '反映しない変更: 選んだ範囲の外の変更', text: SECOND['消すだけ'].text, body: REST },
  '断った後の書き直しが、消す操作だけで切れる': { replies: [MOVE, CUT, NONE], end: 'ask', text: SECOND['消すだけ'].text, body: REST },
};
browserTest('書き直しの返事: 返事が途中で切れても、知らせずに選んだ文を消さない。断った時は、前の返事の変更も下書きから取り消す', async (s) => {
  for (const [name, path] of Object.entries(PATHS)) {
    const t = await start(s);
    const before = (await t.state()).json;
    await sentence(t);
    await t.order('この文を、注意の欄に移して', ...path.replies);
    if (path.note) {
      await t.card('.cc-approval');
      assert.deepEqual((await cardText(t)).slice(0, 2), [path.text, path.note], name);
      await t.press('反映しない', '.cc-approval');
      await wait(t, 1);
      assert.equal((await t.state()).json, before);
    } else {
      try { await check(t, path, { before }); } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
    }
    const sent = await t.sent();
    assert.equal(sent.length, path.replies.length, name);
    // 書き直させる依頼文には、適用したと書かず、手順書も元の内容で書く
    const again = sent.find((x) => /まだ何も適用していません/.test(x.prompt));
    if (again) {
      assert.doesNotMatch(again.prompt, /前の返事で、次の変更を適用しました/, name);
      assert.ok(again.prompt.includes('払った合計'), name);
    }
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

const warns = (t) => t.run(() => [...document.querySelectorAll('.cmp-dialog .cmp-card:not(.is-now)')].map((c) => (c.querySelector('.cmp-warn') || { textContent: '' }).textContent));
browserTest('案の比較: 範囲の外の変更が必要な指示では、選んだ文が消えるだけの案に、その事を書き、選んだ後も確認する', async (s) => {
  const { t, before } = await compare(s, row(plan(1, '消す', put('')), plan(2, '短くする', put('払った合計を入れる。')), plan(3, '言い換える', put('電車とバスに払った合計を入れる。')), OUT, DONE));
  await openWindow(t);
  assert.deepEqual(await warns(t), ['選んだ文が消えます。範囲の外の変更は含みません。', '選んだ文が短くなります。範囲の外の変更は含みません。', '']);
  await shot(t, 'compare-warn');
  const pick = (x) => x.run(() => [(document.querySelector('.cmp-card input:checked') || { value: null }).value, document.querySelector('.cmp-acts .primary').disabled, document.querySelector('.cmp-acts .primary').textContent]);
  assert.deepEqual(await pick(t), ['3', false, '案 3 を反映する'], '注意のある案は、初めに選ばない');
  await choose(t, 1);
  await t.card('.cc-approval');
  assert.deepEqual((await cardText(t)).slice(0, 2), [SECOND['消すだけ'].text, '反映しない変更: 選んだ範囲の外の変更']);
  await t.press('反映しない', '.cc-approval');
  await wait(t, 1);
  assert.equal((await t.state()).json, before);
  await t.page.close();
  // 注意のない案がない時は、何も選ばない。選ぶまで反映できない
  const z = await compare(s, row(plan(1, '消す', put('')), plan(2, '短くする', put('払った合計を入れる。')), OUT, DONE));
  await openWindow(z.t);
  assert.deepEqual(await pick(z.t), [null, true, '案を選んで反映する']);
  await shot(z.t, 'compare-warn-all');
  await z.t.page.keyboard.press('Enter');
  assert.deepEqual(await pick(z.t), [null, true, '案を選んで反映する'], 'Enter でも進まない');
  const at = () => z.t.run(() => document.activeElement.value || document.activeElement.textContent);
  const went = [];
  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'ArrowDown', 'ArrowUp']) { await z.t.page.keyboard.press(key); went.push(await at()); }
  assert.deepEqual(went, ['1', '反映しない', '1', '2', '1'], '選んでいない時も、Tab で案に止まり、矢印で選べる');
  await z.t.page.keyboard.press('Space');
  assert.deepEqual(await pick(z.t), ['1', false, '案 1 を反映する']);
  await z.t.page.close();
  // 印がない時は、消す指示と区別できないため、書かない
  const x = await compare(s, row(plan(1, '消す', put('')), plan(2, '言い換える', put('電車とバスに払った合計を入れる。')), DONE));
  await openWindow(x.t);
  assert.deepEqual(await warns(x.t), ['', '']);
  await x.t.page.close();
  // 受け付けられない案を除いて、別の案を反映した時に、「何も反映しませんでした」と書かない
  const y = await compare(s, row(plan(1, '誤り', put(''), put('足す', 'r9')), plan(2, '言い換える', put('電車とバスに払った合計を入れる。')), DONE));
  await openWindow(y.t);
  await choose(y.t, 1);
  await wait(y.t, 1);
  assert.match(await y.t.last(), /1 件を変更しました。編集案 1 件は、受け付けられない変更があり、選んだ範囲の文が消えるだけになるため、表示していません。/);
  assert.doesNotMatch(await y.t.last(), /何も反映しませんでした/);
  await y.t.page.close();
  assert.deepEqual(s.errors, []);
});

// ［対象を「この手順書」に変えて依頼］を押す前に、手順書が変わった時
const edit = (t, work) => t.run((code) => { window.__test__.store.commit((st) => { new Function('st', code)(st); }); }, work);
const REMOVED = {
  '手順書がない時': ["st.checklists = st.checklists.filter((c) => c.id !== 'c1');", '手順書「経費精算」がないため、送れません。'],
  '手順がない時': ["st.checklists.forEach((c) => c.sections.forEach((x) => { x.items = x.items.filter((i) => i.id !== 'a'); }));", '選んだ手順がないため、送れません。'],
};
browserTest('対象を変えて依頼: 選んだ手順書や手順がなくなった時は、ボタンを出さず、送れない理由を書く', async (s) => {
  for (const [name, [code, text]] of Object.entries(REMOVED)) {
    for (const [reply, more] of [[MOVE, MOVE], [MOVE, row(OUT, { done: true })], [MOVE, row(cannot({ outside: true, alternative: 'メモに書く' }), { done: true })], [MOVE, row(put(''), DONE)]]) {
      const t = await start(s);
      await sentence(t);
      await t.order('この文を、注意の欄に移して', reply, more);
      const asks = /"text":""/.test(more) && more !== MOVE;
      if (asks) await t.card('.cc-approval'); else await wait(t, 1);
      await edit(t, code);
      if (name === '手順書がない時') await t.run(() => window.__clmApp.showStep('c2', 'x'));
      const root = asks ? '.cc-approval' : '.cp-entry';
      await t.page.waitForFunction(([q, x]) => [...document.querySelectorAll(q)].pop().textContent.includes(x), [root, text]);
      const buttons = await t.run((q) => [...[...document.querySelectorAll(q)].pop().querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => b.textContent), root);
      assert.ok(!buttons.some((x) => /依頼/.test(x)), `${name} ${buttons}`);
      if (!asks) assert.doesNotMatch(await t.last(), /に変えて送ってください/, name);
      if (!asks && more === MOVE) await shot(t, name === '手順書がない時' ? 'gone-list' : 'gone-step');
      assert.equal((await t.sent()).length, 2);
      await t.page.close();
    }
  }
  assert.deepEqual(s.errors, []);
});

browserTest('対象を変えて依頼: 選んだ文が変わった後は、手順の番号と欄で場所を渡し、画面にも書く', async (s) => {
  const t = await start(s);
  await sentence(t);
  await t.order('ここを、注意の欄に移して', MOVE, MOVE);
  await wait(t, 1);
  await edit(t, "st.checklists[0].sections[0].items.find((i) => i.id === 'a').body = '<p>まったく別の文。</p>';");
  await t.run((x) => { window.answers.push(x); }, row(caution('移した文'), DONE));
  await t.press(WIDER, '.cp-entry');
  await wait(t, 2);
  assert.match(await t.last(), /選んだ文が変わったため、手順 1 の本文として送りました。/);
  const { prompt } = (await t.sent()).at(-1);
  assert.ok(prompt.includes(`- 手順 1 の本文（選んだ時の文:「${SENTENCE}」）`));
  assert.doesNotMatch(prompt, /変更できるのは、選んだ範囲の中だけ/);
  await shot(t, 'wider-place');
  await t.page.close();
  assert.deepEqual(s.errors, []);
});

browserTest('対象を変えて依頼: 確認のカードで［反映しない］を押した後も、残したボタンから同じ指示を送れる', async (s) => {
  const t = await start(s);
  await sentence(t);
  await t.order('この文を、注意の欄に移して', MOVE, row(put(''), DONE));
  await t.card('.cc-approval');
  await t.press('反映しない', '.cc-approval');
  await wait(t, 1);
  await shot(t, 'after-discard');
  await t.run((x) => { window.answers.push(x); }, row(put(''), caution(SENTENCE), DONE));
  await t.press(WIDER, '.cp-entry');
  await wait(t, 2);
  assert.equal((await t.step('a')).caution, SENTENCE);
  assert.equal(await t.run(() => document.getElementById('cp-instr').value), '');
  assert.equal((await t.sent()).at(-1).prompt.match(/この文を、注意の欄に移して/g).length, 1);
  await t.page.close();
  assert.deepEqual(s.errors, []);
});

// 返事の並びを無作為に作り、範囲の外の変更が必要な印があるのに、知らせずに選んだ文が消える経路がないことを確かめる
const PARTS = { 消: put(''), 直: put('電車とバスの金額を書く。'), 外: caution(SENTENCE), 不可: OUT, 誤: put('足す', 'r9'), 問: { op: 'ask', question: 'どちらにしますか', options: [{ label: '短く' }, { label: '長く' }] }, 完: DONE };
const KINDS = ['消 外 完', '消 外 完', '消 完', '直 完', '直 外 完', '消 不可 完', '不可 完', '消', '外', '消 外', '完', '問', '消 誤 完', '誤 完', '読'].map((x) => x.split(' '));
const signs = (kind) => kind.includes('外') || kind.includes('不可');
const RUNS = 180;
for (let part = 0; part < 3; part++) {
  browserTest(`書き直しの返事: 無作為な並び ${part * RUNS / 3 + 1}〜${(part + 1) * RUNS / 3}。知らせずに選んだ文を消さない`, async (s) => {
    let cards = 0;
    for (let seed = part * RUNS / 3 + 1; seed <= (part + 1) * RUNS / 3; seed++) {
      const pick = rng(seed * 101 + 9);
      const kinds = Array.from({ length: 4 }, () => KINDS[pick(KINDS.length)]);
      if (!kinds.slice(0, 2).some(signs)) kinds[pick(2)] = KINDS[0];
      const all = kinds.concat(Array.from({ length: 20 }, () => kinds[3]));
      const t = await start(s);
      const was = (await t.state()).json;
      await sentence(t);
      await t.order('この文を、注意の欄に移して', ...all.map((k) => (k[0] === '読' ? '読めない返事' : row(...k.map((x) => PARTS[x])))));
      const asked = await t.page.evaluate(async () => {
        let n = 0;
        for (let i = 0; i < 400 && !document.querySelector('.cp-status').hidden; i++) {
          const no = [...document.querySelectorAll('.cc-approval button')].find((b) => b.textContent === '反映しない');
          if (no) n += 1;
          const b = no || [...document.querySelectorAll('.cc-card button, .cc-limit button')].find((x) => /おまかせで編集する|できた所までを反映する/.test(x.textContent));
          if (b) b.click();
          await new Promise((done) => setTimeout(done, 20));
        }
        return n;
      });
      cards += asked ? 1 : 0;
      const name = `種 ${seed}（${kinds.map((k) => k.join('')).join(' → ')}）`;
      assert.ok(await t.run(() => document.querySelector('.cp-status').hidden), `${name}: 終わらない`);
      const used = kinds.slice(0, (await t.sent()).length);
      const a = await t.step('a');
      if (used.some(signs)) assert.notEqual(a.body, REST, `${name}: 知らせずに消えた`);
      if (asked) assert.equal((await t.state()).json, was, name);
      assert.notEqual(a.caution, SENTENCE, `${name}: 範囲の外が変わった`);
      await t.page.close();
    }
    assert.ok(cards > 0, '確認のカードが出る並びも含む');
    assert.deepEqual(s.errors, []);
  });
}

// 要素の上の端が、履歴の見える範囲に入っているか
const inLog = (t, css) => t.run((q) => { const e = [...document.querySelectorAll(`.cp-entry ${q}`)].pop(); const b = document.querySelector('.cp-log').getBoundingClientRect(); const r = e && e.getBoundingClientRect(); return !!r && r.top >= b.top - 1 && r.top < b.bottom - 8; }, css);
browserTest('確認のカードで反映した後は、結果の先頭を見せ、入力先を動かさない。選んだ文を消した後は、修正指示の状態にしない', async (s) => {
  for (const [w, h] of [[1366, 768], [1024, 650]]) {
    const t = await start(s);
    if (w < 1100) await t.run(() => window.__clmClaudePanel.setOpen(false));
    await sentence(t);
    await t.run(() => window.__clmClaudePanel.setOpen(true));
    await t.page.setViewportSize({ width: w, height: h });
    await t.order('この文を画像に書き写して、ここから消して', row(put(''), cannot({ request: '文を画像に書き写す', reason: '画像に文章を書き込む機能はありません。' }), DONE));
    await t.card('.cc-approval');
    await realClick(t.page, (label) => [...document.querySelectorAll('.cc-approval button')].find((b) => b.textContent === label), ONLY);
    await wait(t, 1);
    assert.match(await t.last(), /1 件を変更しました/);
    assert.equal(await inLog(t, '.cp-result'), true, `${w}×${h}: 結果の先頭`);
    assert.equal(await t.run(() => document.getElementById('cp-revise-mode').checked), false);
    await shot(t, `after-approval-${w}`);
    await t.page.close();
  }
  // 選んだ文が残っている時は、これまでどおり、修正指示の状態にする
  const t = await start(s);
  await sentence(t);
  await t.order('言い換えて', row(put('電車とバスに払った合計を入れる。'), DONE));
  await wait(t, 1);
  assert.equal(await t.run(() => document.getElementById('cp-revise-mode').checked), true);
});

browserTest('範囲の外の変更で断った時は、1024×650 でも、対象を変えて依頼するボタンが赤い文のすぐ下に見える。場所の一覧はその後に書く', async (s) => {
  const t = await start(s);
  await t.run(() => window.__clmClaudePanel.setOpen(false));
  await sentence(t);
  await t.run(() => window.__clmClaudePanel.setOpen(true));
  await t.page.setViewportSize({ width: 1024, height: 650 });
  await t.order('注意の欄へ移して', row(caution(SENTENCE), DONE), row({ done: true, summary: '' }));
  await wait(t, 1);
  const [red, acts, places] = await t.run(() => { const e = [...document.querySelectorAll('.cp-entry .cp-outside')].pop(); return [e.className, e.nextElementSibling.className, e.nextElementSibling.nextElementSibling.textContent]; });
  assert.match(red, /cp-outside/);
  assert.match(acts, /cp-acts/);
  assert.equal(places, PLACE);
  assert.ok(await t.run(() => [...document.querySelectorAll('.cp-outside + .cp-acts .btn')].pop().getBoundingClientRect().bottom <= document.querySelector('.cp-log').getBoundingClientRect().bottom), 'ボタンの下の端まで見える');
  await shot(t, 'outside-650');
});

browserTest('画像に書けなかった時・書いた図形を取り消した時・本文に画像を書いた時は、選んだ文が消える前に確かめる。描けた時は、確かめない', async (s) => {
  const draw = { op: 'editImage', imageId: 'a#0', add: [{ type: 'text', x: 50, y: 50, text: '合計' }] };
  const back = { op: 'editImage', imageId: 'a#0', redo: true };
  const media = '<p>往復の時はチェックを付ける。</p><p><img src="x.png"></p>';
  const cases = {
    '描く処理が誤りになる': { fail: 'throw', replies: [row(put('', 'r1'), draw, DONE), row(DONE)], why: '画像の編集（' },
    '描いた結果が空になる': { fail: 'empty', replies: [row(put('', 'r1'), draw, DONE), row(DONE)], why: '画像の編集（画像を描けませんでした）' },
    '後の返事で、描く前の画像に戻す': { replies: [row(put('', 'r1'), draw), row(back, DONE), row(DONE)], why: '画像の編集（描く前の画像に戻したため）' },
    '本文の全体に画像を書く': { replies: [row({ op: 'updateStep', stepId: 'a', body: media }, DONE), row(put('', 'r1'), DONE)], why: '本文（画像や図は、本文に入れられません' },
    '選んだ文を画像に置き換える': { replies: [row({ op: 'replaceRange', range: 'r1', html: '<svg><text>合計</text></svg>' }, DONE), row(put('', 'r1'), DONE)], why: '選んだ範囲の書き換え|本文（画像や図は、本文に入れられません' },
    '描ける': { replies: [row(put('', 'r1'), draw, DONE), row(DONE)], why: '' },
  };
  for (const [name, { fail = '', replies, why }] of Object.entries(cases)) {
    const t = await start(s);
    await sentence(t);
    await t.circle('a', 0, { x: 5, y: 5, w: 90, h: 90 });
    const before = (await t.state()).json;
    if (fail) await t.run((how) => { HTMLCanvasElement.prototype.toDataURL = () => { if (how === 'throw') throw new Error('描画の失敗'); return 'data:,'; }; }, fail);
    await t.order('この文を画像に書いて、ここから消して', ...replies);
    if (why) {
      await t.card('.cc-approval');
      const texts = await cardText(t);
      assert.equal(texts[0], `選んだ文「${SENTENCE}」が消えます。`, name);
      assert.ok(texts[1].startsWith('反映しない変更: ') && why.split('|').some((x) => texts[1].includes(x)), `${name}: ${texts[1]}`);
      assert.equal((await t.state()).json, before, name);
      await shot(t, `undrawn-${Object.keys(cases).indexOf(name)}`);
      await t.press('反映しない', '.cc-approval');
    }
    await wait(t, 1);
    if (why) assert.equal((await t.state()).json, before, name); else { assert.match(await t.last(), /本文を変更、画像を編集（テキスト 1 つを追加）/); assert.equal((await t.step('a')).body, REST); }
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

browserTest('同じ画像に囲みが 2 つある時は、別の囲みを描けても、断った編集を直ったと数えない。選んだ文が消える前に確かめる', async (s) => {
  const rect = (x, y) => ({ op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x, y, w: 5, h: 5 }] });
  const wrong = { op: 'editImage', imageId: 'a#0', add: [{ type: 'nai', x: 50, y: 50, w: 5, h: 5 }] };
  const cases = {
    '囲みの外を断った後に、別の囲みに描く': [row(put('', 'r1'), rect(88, 5)), row(put('', 'r1'), rect(12, 12), DONE)],
    '誤った種類の図形の後に、別の囲みに描く': [row(put('', 'r1')), row(wrong), row(rect(12, 12), DONE)],
  };
  for (const [name, replies] of Object.entries(cases)) {
    const t = await start(s);
    await sentence(t);
    await t.circle('a', 0, { x: 40, y: 40, w: 40, h: 40 });
    await t.circle('a', 0, { x: 5, y: 5, w: 20, h: 20 });
    const before = (await t.state()).json;
    await t.order('この文を直して、画像に入れて', ...replies, row(DONE), row(DONE));
    await t.card('.cc-approval');
    const texts = await cardText(t);
    assert.equal(texts[0], `選んだ文「${SENTENCE}」が消えます。`, name);
    assert.match(texts[1], /反映しない変更: .*画像/, name);
    assert.equal((await t.state()).json, before, name);
    await t.press('反映しない', '.cc-approval');
    await wait(t, 1);
    assert.equal((await t.state()).json, before, name);
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});
