'use strict';
// 範囲を選んで、利用者がふつうに書く指示を送った時の試験（docs/design-ai-editing.md 6 章の「範囲の中でできる指示と、できない指示」）。偽の Claude と、本物の下書きを Chromium で動かす
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { row, DONE, note } = require('./panel-browser');
const { start, BODY } = require('./range-browser');

const browserTest = browserPage(test, []);
const put = (range, text) => ({ op: 'replaceRange', range, text });
const set = (stepId, more) => Object.assign({ op: 'updateStep', stepId }, more);
const image = (more) => Object.assign({ op: 'editImage', imageId: 'a#0' }, more);
const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const report = (request) => Object.assign({ reviseReport: [{ request, result: 'done', detail: '' }] }, DONE);
const CIRCLE = { x: 40, y: 40, w: 40, h: 40 };
const LOOKED = [{ image: 'a#0', ok: true }, { done: true }];
const NEEDS = '範囲の外の変更が必要な指示です。「対象」を「この手順書」に変えて送ってください。';
const WIDER = '対象を「この手順書」に変えて依頼';
const CELLS = '<table class="rb-table"><thead><tr><th>項目</th><th>値</th></tr></thead><tbody><tr><td>駅名を書く</td><td>金額を書く</td></tr></tbody></table>';
const SENTENCE = '金額は片道ではなく、払った合計を入れる。';

const wait = (t, n) => t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k && document.querySelector('.cp-status').hidden, n);
const sentence = (t) => t.pick('.rb-body', '金額は', '入れる。');
const inRange = (name, text, pick, answers, check, choose = null) => browserTest(`範囲の中でできる指示: ${name}`, async (s) => {
  const t = await start(s);
  const before = await t.state();
  const others = async () => JSON.stringify([await t.step('b'), await t.step('c'), await t.step('d')]);
  const rest = await others();
  await pick(t);
  await t.order(text, ...answers);
  if (choose) await choose(t);
  await wait(t, 1);
  assert.doesNotMatch(await t.last(), /範囲の外|受け付けなかった/);
  await check(t);
  assert.equal(await others(), rest, 'ほかの手順は変わらない');
  await t.undo();
  assert.equal((await t.state()).json, before.json, '1 回で元に戻る');
  assert.deepEqual(s.errors, []);
  await t.page.close();
});
// 範囲の外へ書く必要がある指示。初めの対象では何も変えず、［対象を「この手順書」に変えて依頼］で、指示のとおりに変わる
const outOfRange = (name, text, pick, ops, places, check) => browserTest(`範囲の外の変更が必要な指示: ${name}`, async (s) => {
  const t = await start(s);
  const before = await t.state();
  await pick(t);
  await t.order(text, row(...ops, DONE), row(...ops, DONE));
  await wait(t, 1);
  const first = await t.last();
  assert.ok(first.includes(NEEDS), first);
  assert.match(first, places);
  assert.deepEqual(await t.state(), before, '範囲の文を消さず、何も変えない');
  await t.run((a) => { window.sent.length = 0; window.answers.push(a); }, row(...ops.map((x) => (x.op === 'replaceRange' ? set('a', { body: '<p>往復の時はチェックを付ける。</p>' }) : x)), DONE));
  await t.press(WIDER);
  await wait(t, 2);
  const { prompt } = (await t.sent())[0];
  assert.ok(prompt.includes(text), '同じ指示を送る');
  await check(t, prompt);
  await t.undo();
  assert.equal((await t.state()).json, before.json, '1 回で元に戻る');
  assert.deepEqual(s.errors, []);
  await t.page.close();
});

inRange('「短くして」と、続けて「もう少し短く」（修正指示）', '短くして', sentence, [row(put('r1', '払った合計を入れる。'), DONE)], async (t) => {
  assert.equal((await t.step('a')).body, '<p>往復の時はチェックを付ける。</p><p>払った合計を入れる。</p>');
  await t.order('もう少し短く', row(put('r1', '合計を入れる。'), report('短く')));
  await wait(t, 2);
  assert.equal((await t.step('a')).body, '<p>往復の時はチェックを付ける。</p><p>合計を入れる。</p>');
  await t.undo();
});
inRange('「初めて使う人にも分かるように」（案の比較）', 'ここを、初めて使う人にも分かるように直して', async (t) => { await sentence(t); await t.run(() => document.getElementById('cp-compare').click()); },
  [row(plan('p1', 1, '言い換える', put('r1', '電車やバスに払った合計を入れる。')), plan('p1', 2, '例を付ける', put('r1', '合計を入れる（例: 2,640 円）。')), DONE)], async (t) => { assert.equal((await t.step('a')).body, '<p>往復の時はチェックを付ける。</p><p>合計を入れる（例: 2,640 円）。</p>'); }, async (t) => {
    await t.card('.cc-offer');
    await t.press('編集案を比べる');
    await t.page.waitForSelector('.cmp-dialog');
    await realClick(t.page, () => document.querySelector('.cmp-dialog input[value="2"]'));
    await realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary'));
  });
inRange('「ここを隠して」', 'ここを隠して', (t) => t.circle('a', 0, CIRCLE), [row(image({ mosaic: [{ x: 50, y: 50, w: 15, h: 10 }] }), DONE), row(...LOOKED)], async (t) => { assert.notEqual((await t.step('a')).images[0], undefined); assert.match(await t.last(), /1 件を変更/); });
inRange('「ここを矢印で指して」', 'ここを矢印で指して', (t) => t.circle('a', 0, CIRCLE), [row(image({ add: [{ type: 'arrow', x1: 46, y1: 46, x2: 68, y2: 68 }] }), DONE), row(...LOOKED)], async (t) => { assert.deepEqual((await t.step('a')).imageEdits[0].objects.map((o) => o.type), ['arrow']); });
inRange('「「税抜き」に直して」', '「税抜き」に直して', (t) => t.pickField('edit-caution', '税込み'), [row(put('r1', '税抜き'), DONE)], async (t) => { assert.equal((await t.step('a')).caution, '税抜きで入力する'); });
inRange('「1 文にまとめて」（2 つの段落）', '1 文にまとめて', (t) => t.pick('.rb-body', '往復', '入れる。'), [row(put('r1', '往復ならチェックを付け、払った合計を入れる。'), DONE)], async (t) => { assert.equal((await t.step('a')).body, '<p>往復ならチェックを付け、払った合計を入れる。</p>'); });
inRange('「ここを消して」', 'ここを消して', sentence, [row(put('r1', ''), DONE)], async (t) => { assert.equal((await t.step('a')).body, '<p>往復の時はチェックを付ける。</p>'); });
inRange('「敬語に直して」（表の 2 つのセル）', '敬語に直して', async (t) => { await t.set('a', { body: CELLS }); await t.pick('.rb-body', '駅名'); await t.pick('.rb-body', '金額'); },
  [row(put('r1', 'お乗りの駅名'), put('r2', 'お支払いの金額'), DONE)], async (t) => { assert.equal((await t.step('a')).body, CELLS.replace('駅名', 'お乗りの駅名').replace('金額', 'お支払いの金額')); await t.undo(); });

browserTest('範囲の中でできる指示: 「「総務部」に直して」（2 冊の手順書）', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '片道');
  await t.show('x', 'c2');
  await t.pick('.rb-body', '宿');
  await t.order('「総務部」に直して', row(put('r1', '総務部'), put('r2', '総務部'), DONE));
  await wait(t, 1);
  assert.deepEqual([(await t.step('a')).body, (await t.step('x')).body], [BODY.replace('片道', '総務部'), '<p>一番安い総務部を選ぶ。</p>']);
  await t.page.close();
});

outOfRange('「注意の欄に移して」', 'この文を、注意の欄に移して', sentence, [put('r1', ''), set('a', { caution: SENTENCE })], /手順 1「申請する」の注意/, async (t, prompt) => {
  assert.match(prompt, new RegExp(`"text":"${SENTENCE}"`), '「この文」の場所を渡す');
  const a = await t.step('a');
  assert.deepEqual([a.caution, a.body], [SENTENCE, '<p>往復の時はチェックを付ける。</p>']);
});
outOfRange('「手順 3 にも入れて」（ほかの手順へ写す）', 'この文を手順 3 にも入れて', sentence, [set('c', { body: `<p>${SENTENCE}</p>` })], /手順 3「旧システムを開く」の本文/, async (t) => {
  assert.deepEqual([(await t.step('a')).body, (await t.step('c')).body], [BODY, `<p>${SENTENCE}</p>`]);
});
outOfRange('「ここから新しい手順に分けて」', 'ここから新しい手順に分けて', sentence, [put('r1', ''), { op: 'addStep', tempId: 'n1', sectionId: 's1', afterStepId: 'a', text: '金額を入れる', body: `<p>${SENTENCE}</p>` }], /手順の追加/, async (t) => {
  const items = await t.run(() => window.__test__.store.state.checklists[0].sections[0].items.map((x) => [x.text, x.body]));
  assert.deepEqual(items[1], ['金額を入れる', `<p>${SENTENCE}</p>`]);
  assert.equal(items[0][1], '<p>往復の時はチェックを付ける。</p>');
});
outOfRange('別の手順を表示して「この手順に…書いて」', 'この手順に、印刷してから押印すると書いて', async (t) => { await sentence(t); await t.show('d'); assert.match(await t.run(() => document.querySelector('.crv-away').textContent), /表示中の手順 4 は変更しません。/); },
  [note('d', '印刷してから押印する')], /手順 4「[^」]*」のメモ/, async (t, prompt) => {
    assert.match(prompt, /"stepId":"d"|表示中[^\n]*d/, '送った時に表示していた手順を、「この手順」として渡す');
    assert.equal((await t.step('d')).note, '印刷してから押印する');
  });

browserTest('範囲の外の変更が必要な指示: 「手順 3 の時間を 5 分にして」（範囲の指示の後の修正指示）', async (s) => {
  const t = await start(s);
  await sentence(t);
  await t.order('短くして', row(put('r1', '払った合計を入れる。'), DONE));
  await wait(t, 1);
  const after = (await t.state()).json;
  assert.equal(await t.run(() => document.getElementById('cp-revise-note').textContent), '前回選んだ範囲（手順 1 の本文「払った合計を入れる。」）だけを直します。');
  const five = [set('c', { time: '5' }), report('手順 3 の時間を 5 分にする')];
  await t.order('手順 3 の時間を 5 分にして', row(...five), row(...five));
  await wait(t, 2);
  const text = await t.last();
  assert.ok(text.includes(NEEDS), text);
  assert.doesNotMatch(text, /対応した要望|対応しました/, '反映していない要望を、対応したと書かない');
  assert.equal((await t.state()).json, after);
  await t.run((a) => { window.sent.length = 0; window.answers.push(a); }, row(...five));
  await t.press(WIDER);
  await wait(t, 3);
  assert.equal(String((await t.step('c')).time), '5');
  assert.deepEqual(s.errors, []);
  await t.page.close();
});
