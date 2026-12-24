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

browserTest('名寄せ辞書・Claudeメモリ・対応できなかった要望の窓: 窓の字と窓の外を押しても、後ろの手順書を編集できない。Esc で閉じる', async (s) => {
  const t = await open(s);
  const before = (await t.state()).json;
  for (const label of ['名寄せ辞書', 'Claudeメモリ', '対応できなかった要望']) {
    await t.run((x) => [...document.querySelectorAll('.cp-panel button')].find((b) => b.textContent.startsWith(x)).click(), label);
    await t.page.waitForSelector('.modal-overlay [role="dialog"]');
    const at = await t.run(() => { const r = document.querySelector('.modal-overlay h3').getBoundingClientRect(); return [r.left + r.width / 2, r.top + 5]; });
    for (const [x, y] of [at, [5, 400]]) for (const key of ['Shift+Tab', 'Tab']) {
      await t.page.mouse.click(x, y);
      for (let i = 0; i < 5; i++) { await t.page.keyboard.press(key); assert.equal(await t.run(() => document.querySelector('.modal-overlay').contains(document.activeElement)), true, `${label} ${key}`); }
    }
    await t.page.mouse.click(...at);
    await t.page.keyboard.press('Escape');
    assert.equal(await t.run(() => !!document.querySelector('.modal-overlay')), false, label);
  }
  assert.equal((await t.state()).json, before);
  await t.page.close();
});

const size = (t, width, height) => (t.page.setViewportSize || t.page.setViewport).call(t.page, { width, height });
// ボタンの全体が、指示欄の履歴の見えている範囲にあるか
const visible = (t, sel) => t.run((x) => {
  const box = document.querySelector('.cp-log').getBoundingClientRect();
  return [...document.querySelectorAll(`${x} > .cp-acts button`)].map((b) => { const r = b.getBoundingClientRect(); return r.top >= box.top && r.bottom <= box.bottom && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b; });
}, sel);

browserTest('確認のカード: 変更箇所の見出しに手順の番号を書き、画像を押すと大きく表示する。Esc では処理を止めない', async (s) => {
  const t = await open(s);
  await size(t, 1366, 768);
  const frame = { op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x: 49, y: 49, w: 12, h: 12 }] };
  await t.send('枠を付け、手順を消して', row(frame, note('b', 'メモ'), { op: 'deleteStep', stepId: 'c' }, note('d', '後'), DONE), row({ image: 'a#0', ok: true }, { done: true }));
  await t.card('.cc-approval');
  await t.press('3 件の変更を表示', '.cc-approval');
  assert.deepEqual(await t.run(() => [...document.querySelectorAll('.cc-approval .cp-diff-head')].map((x) => x.textContent)),
    ['手順 1「申請する」の画像', '手順 2「確認する」のメモ', '手順 4「旧システムで印刷する」のメモ'], '反映の前は、手順一覧と同じ番号');
  assert.deepEqual(await visible(t, '.cc-approval'), [true, true, true], '長いカードでも、答えるボタンが見える');
  const zoom = async (root) => {
    await t.run((r) => { [...document.querySelectorAll(`${r} .cp-pic`)].pop().click(); }, root);
    await t.page.waitForSelector('.img-zoom');
    await t.page.waitForFunction(() => document.querySelector('.iz-img').naturalWidth === 1200); // 原寸の画像
    assert.equal(await t.run(() => document.querySelector('.iz-img').alt), '変更後の画像 1');
  };
  await zoom('.cc-approval');
  await t.page.keyboard.press('Escape');
  assert.deepEqual(await t.run(() => [document.querySelector('.img-zoom'), !!document.querySelector('.cc-approval'), document.querySelector('.cp-status').hidden, document.activeElement.className]), [null, true, false, 'cp-pic']);
  await zoom('.cc-approval');
  await t.run(() => document.querySelector('.img-zoom [data-iz="close"]').click());
  await t.press('すべて反映する', '.cc-approval');
  await t.idle();
  for (let i = 0; i < 4; i++) await t.press('変更箇所を表示');
  assert.ok((await t.run(() => [...document.querySelectorAll('.cp-changes .cp-diff-head')].map((x) => x.textContent))).includes('手順 1「申請する」の画像'));
  await zoom('.cp-changes > li:first-child');
  await t.page.keyboard.press('Escape');
  assert.equal(await t.run(() => document.querySelector('.img-zoom')), null);
  await t.page.close();
});

browserTest('質問のカード: 1366×768 で、上の案内の帯と、説明付きの 4 つの選択肢があっても、答えるボタンが見える', async (s) => {
  const t = await open(s);
  await size(t, 1366, 768);
  await t.run(() => { // 保存先の案内と同じ場所に、同じ形の帯を出す
    const bar = document.querySelector('.app-notice-bar') || document.body.insertBefore(Object.assign(document.createElement('div'), { className: 'app-notice-bar' }), document.getElementById('topbar').nextSibling);
    bar.hidden = false;
    bar.style.minHeight = '56px';
    bar.textContent = '保存先の案内';
    window.dispatchEvent(new Event('resize'));
  });
  const detail = 'この選択肢を選んだ時に、どの手順をどのように変えるかを書いた説明の文です。長い時は、指示欄の幅で折り返して表示します。';
  await t.send('古い手順を消して', row({ op: 'ask', question: '古い手順が 4 か所にあります。どの手順を消しますか。', options: [1, 2, 3, 4].map((n) => ({ label: `手順 ${n} だけを消す`, detail })) }), row(note('a', 'メモ'), DONE));
  await t.card('.cc-question');
  assert.deepEqual(await visible(t, '.cc-question'), [true, true]);
  // 一番下まで送った時は、入力欄がボタンに隠れない
  await t.page.focus('.cc-question input[type="text"]');
  assert.equal(await t.run(() => { const f = document.querySelector('.cc-question input[type="text"]').getBoundingClientRect(); return f.bottom <= document.querySelector('.cc-question > .cp-acts').getBoundingClientRect().top; }), true);
  // 答えが空の時の注意の文も、入力欄も、ボタンの行に隠れない
  await t.page.click('.cc-question input[type="text"]');
  await t.press('回答して編集を始める', '.cc-question');
  assert.deepEqual(await t.run(() => ['.cc-question .cp-errors', '.cc-question input[type="text"]'].map((q) => {
    const e = document.querySelector(q);
    const r = e.getBoundingClientRect();
    return [r.top + 3, r.bottom - 3].every((y) => e.contains(document.elementFromPoint(r.left + 20, y)));
  })), [true, true]);
  await t.page.close();
});

browserTest('確認のカード: ［○ 件の変更を表示］を押すと、変更の先頭が見える', async (s) => {
  const t = await open(s);
  await size(t, 1366, 768);
  await t.send('直して', row({ op: 'deleteStep', stepId: 'c' }, { op: 'deleteStep', stepId: 'd' }, note('a', 'メモを長く書く。'.repeat(20)), note('b', 'メモを長く書く。'.repeat(20)), DONE));
  await t.card('.cc-approval');
  await t.press('2 件の変更を表示', '.cc-approval');
  assert.equal(await t.run(() => {
    const r = document.querySelector('.cc-more .cp-diff-head').getBoundingClientRect();
    return document.querySelector('.cc-more .cp-diff-head').contains(document.elementFromPoint(r.left + 5, r.top + 5)) && r.bottom < document.querySelector('.cc-approval > .cp-acts').getBoundingClientRect().top;
  }), true);
  await t.page.close();
});

browserTest('回答待ちの印: 明るい配色でも暗い配色でも、文字の明るさの比が 4.5 以上', async (s) => {
  const t = await open(s);
  await t.send('古い手順を消して', row(ASK));
  await t.card('.cc-question');
  for (const theme of ['light', 'dark']) {
    const ratio = await t.run((name) => {
      document.documentElement.dataset.theme = name;
      const css = getComputedStyle(document.querySelector('#tb-claude .tb-wait'));
      const g = document.createElement('canvas').getContext('2d');
      const light = (c) => {
        g.fillStyle = c;
        g.fillRect(0, 0, 1, 1);
        const v = [...g.getImageData(0, 0, 1, 1).data].slice(0, 3).map((x) => x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
        return v[0] * 0.2126 + v[1] * 0.7152 + v[2] * 0.0722;
      };
      const [a, b] = [light(css.color), light(css.backgroundColor)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    }, theme);
    assert.ok(ratio >= 4.5, `${theme} ${ratio}`);
  }
  await t.page.close();
});
