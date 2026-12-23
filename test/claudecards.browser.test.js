'use strict';
// 指示欄のカードの、キー操作・画像の拡大・配置の試験（docs/design-ai-editing.md 5 章・15 章）。Chromium で動かす
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');
const { open, row, DONE, note } = require('./panel-browser');

const browserTest = browserPage(test, []);
const ASK = { op: 'ask', question: 'どの手順を消しますか。', options: [{ label: '手順 3' }, { label: '手順 4' }] };

// 質問のカードを、キーだけで操作して、送った答えを返す
async function answerByKeys(t, keys) {
  await t.send('古い手順を消して', row(ASK), row(note('a', 'メモ'), DONE));
  await t.card('.cc-question');
  await t.page.focus('.cc-question input[value="0"]');
  for (const k of keys) await t.page.keyboard.press(k);
  await t.idle();
  return t.run(() => [...document.querySelectorAll('.cp-answer')].pop().textContent);
}

browserTest('質問のカード: Tab で「ほかの答え」を通っても、選んだ答えのまま送る', async (s) => {
  const t = await open(s);
  assert.equal(await answerByKeys(t, ['ArrowDown', 'Tab', 'Tab', 'Enter']), '回答: 手順 4');
  assert.equal(await answerByKeys(t, ['Tab', 'Tab', 'Enter']), '回答: 手順 3', '初めから選ばれている 1 つ目のまま送る');
  assert.equal(await answerByKeys(t, ['Tab', '1', 'Enter']), '回答: 1', '文字を入力した時は「ほかの答えを書く」になる');
  // 入力欄をマウスで押した時も「ほかの答えを書く」になり、入力欄で文字を打てる
  await t.send('古い手順を消して', row(ASK), row(note('a', 'メモ'), DONE));
  await t.card('.cc-question');
  await t.page.click('.cc-question input[type="text"]');
  assert.deepEqual(await t.run(() => [document.querySelector('.cc-question input[value="free"]').checked, document.activeElement.type]), [true, 'text']);
  await t.page.close();
});

browserTest('確認と上限のカード: Tab で通っても、何も選ばず、手順書を変えない', async (s) => {
  const t = await open(s);
  const before = (await t.state()).json;
  const walk = async (sel) => {
    await t.card(sel);
    const text = await t.run((x) => document.querySelector(x).textContent, sel);
    await t.page.focus(sel);
    for (let i = 0; i < 4; i++) await t.page.keyboard.press('Tab');
    assert.equal(await t.run((x) => document.querySelector(x).textContent, sel), text);
    await t.press('反映しない', sel);
    await t.idle();
  };
  await t.send('消して', row({ op: 'deleteStep', stepId: 'c' }, note('a', 'メモ'), DONE));
  await walk('.cc-approval');
  await t.send('直して', row(note('a', 'メモ')).concat('\n{"op":"upd'), { code: 'rate_limited' });
  await walk('.cc-limit');
  assert.equal((await t.state()).json, before);
  await t.page.close();
});

browserTest('対応できなかった要望の窓: 幅は 680px まで（1366 と 1920 のどちらでも）', async (s) => {
  const t = await open(s);
  await t.press('対応できなかった要望');
  await t.page.waitForSelector('.cr-dialog');
  for (const width of [1366, 1920]) {
    await (t.page.setViewportSize || t.page.setViewport).call(t.page, { width, height: 768 });
    assert.equal(await t.run(() => document.querySelector('.cr-dialog').getBoundingClientRect().width), 680);
  }
  await t.page.close();
});
