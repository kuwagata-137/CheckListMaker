'use strict';
// 「後の成功で、前の断り・失敗が直ったと数えてよいか」の総当たり（docs/design-ai-editing.md 6.1 の表）。
// 選んだ文を消す指示で、操作の種類 × 断りか失敗の理由 × 後の成功の対象（同じ・別）× 前の成功の繰り返しか × 同じ返事か後の返事か、をすべて動かす。
// 直っていない操作が残る時は、反映の前に確認のカードを出す。偽の Claude の返事を、本物の隔離・図・合成の部品と下書きで処理する
//   ONLY=文字列 を付けると、名前にその文字列を含む場面だけを動かす。LIST=1 を付けると、場面ごとの結果を表示する
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');
const { row, DONE } = require('./panel-browser');
const { start } = require('./range-browser');

const browserTest = browserPage(test, []);
const put = (range, text) => ({ op: 'replaceRange', range, text });
const draw = (more) => Object.assign({ op: 'editImage', imageId: 'a#0' }, more);
const rect = (x, y, type = 'rect') => draw({ add: [{ type, x, y, w: 6, h: 6 }] });
const mosaic = (x, y, w = 6) => draw({ mosaic: [{ x, y, w, h: 6 }] });
const svg = (text) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="400" height="200"><rect x="20" y="40" width="360" height="120" fill="#ffffff" stroke="#333333"/><text x="200" y="110" font-size="32" text-anchor="middle" fill="#111111">${text}</text></svg>`;
const figure = (imageId, body) => ({ op: 'figure', imageId, svg: body });
const run = (title, ...list) => ({ op: 'run', title, code: `return ${JSON.stringify(list)};` });
const stop = (title) => ({ op: 'run', title, code: 'throw new Error("x");' });
const pad = (right) => ({ op: 'compose', kind: 'pad', image: 'a#0', right });
const inset = { op: 'compose', kind: 'inset', image: 'a#0', from: { x: 45, y: 45, w: 10, h: 10 }, to: { x: 60, y: 5, w: 30 } };
const caution = { op: 'updateStep', stepId: 'a', caution: '移した文' };
const TABLE = '<table><tbody><tr><td>氏名</td><td>山田</td></tr><tr><td>金額</td><td>百円</td></tr></tbody></table>';

// 範囲: r1 は消す文。r2 からは、種類ごとに選ぶ
const words = async (t) => { await t.pick('.rb-body', '往復の', '付ける。'); await t.pickField('edit-caution', '税込みで'); };
const table = async (t) => { await t.show('b'); await t.pick('.rb-body', '氏名', '百円'); await t.show('a'); await t.pickField('edit-caution', '税込みで'); };
const areas = async (t) => { await t.circle('a', 0, { x: 40, y: 40, w: 40, h: 40 }); await t.circle('a', 0, { x: 5, y: 5, w: 20, h: 20 }); };
const area = (t) => t.circle('a', 0, { x: 40, y: 40, w: 40, h: 40 });
const both = async (t) => { await area(t); await t.circle('a', 1, { x: 40, y: 40, w: 40, h: 40 }); };
// 手順 a の画像を、Claude が作った図 2 枚にする
const twoFigures = (t) => t.run((list) => window.__test__.store.commit((x) => {
  const [a, b] = x.checklists[0].sections[0].items;
  for (const k of ['images', 'imagesFull']) a[k] = a[k].concat(b[k]);
  a.imageEdits = list.map((s, i) => ({ v: 1, base: '', strokes: '', objects: [], figure: { v: 1, title: `図${i + 1}`, svg: s } }));
}), [svg('前の図1'), svg('前の図2')]);
// 手順 a の画像に、範囲ごとに 1 つずつ図形を描いておく
const twoShapes = async (t) => {
  await t.page.selectOption('#cp-target', 'current');
  await t.run(() => { document.getElementById('cp-dedupe').checked = false; });
  await answer(t, [row(draw({ add: [{ type: 'rect', x: 50, y: 50, w: 6, h: 6 }, { type: 'rect', x: 10, y: 10, w: 6, h: 6 }] }), DONE)]);
  await t.order('枠を付けて');
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 1 && document.querySelector('.cp-status').hidden);
  assert.equal((await t.step('a')).imageEdits[0].objects.length, 2);
};
const move = (id, x, more) => draw({ update: [Object.assign({ id, x }, more)] });

// 種類: { pick: 範囲を選ぶ関数, before: 選ぶ前の用意, bad: { 理由: [操作, 範囲の外の断りか] }, same: 同じ対象の成功, other: 別の対象の成功,
//   now: 同じ返事の中の成功でも直ったと数えるか（文だけ）, never: 直ったと数えない }
const KINDS = {
  文: { pick: words, bad: { 誤り: [{ op: 'replaceRange', range: 'r2' }] }, same: put('r2', '新しい文。'), other: put('r3', '税抜きで'), now: true },
  項目: { pick: words, bad: { 改行の誤り: [{ op: 'replaceRange', range: 'r3', text: 5 }] }, same: put('r3', '税抜きで'), other: put('r2', '新しい文。'), now: true },
  表: { before: (t) => t.set('b', { body: TABLE }), pick: table, bad: { セルの誤り: [put('r2', '名前だけ')] }, same: put('r2', 'お名前\n山田\n料金\n百円'), other: put('r3', '税抜きで'), now: true },
  範囲の名前: { pick: words, bad: { ない範囲: [put('r9', '新しい文。')] }, same: put('r2', '新しい文。'), other: put('r3', '税抜きで'), now: true },
  図形の追加: { pick: areas, bad: { 範囲の外: [rect(88, 60), true], 種類の誤り: [rect(50, 50, 'nai')] }, same: rect(55, 55), other: rect(12, 12) },
  モザイク: { pick: areas, bad: { 範囲の外: [mosaic(88, 60), true], 大きさの誤り: [mosaic(50, 50, 'nai')] }, same: mosaic(55, 55), other: mosaic(12, 12) },
  種類の違う図形: { pick: areas, bad: { 範囲の外: [rect(88, 60), true], 種類の誤り: [rect(50, 50, 'nai')] }, same: rect(55, 55), other: mosaic(55, 55) },
  図形の変更: { before: twoShapes, pick: areas, bad: { 範囲の外: [move('__S1__', 90), true], 色の誤り: [move('__S1__', 55, { color: 5 })] }, same: move('__S1__', 60), other: move('__S2__', 14) },
  図の作り直し: { before: twoFigures, pick: both, bad: { SVGの誤り: [figure('a#0', '<svg')] }, same: figure('a#0', svg('新しい図')), other: figure('a#1', svg('新しい図')) },
  合成: { pick: area, bad: { 指定の誤り: [pad(0)], 追加する場所: [Object.assign(pad(20), { stepId: 'b' }), true] }, same: pad(20), other: inset },
  まとめて編集: { pick: words, image: true, bad: { 計算の誤り: [stop('一括')], 変更なし: [run('一括')], 中の誤り: [run('一括', { op: 'replaceRange', range: 'r2' })] },
    same: run('一括', put('r2', '新しい文。')), other: run('別の処理', put('r3', '税抜きで')) },
  範囲の外を含む計算: { pick: words, image: true, bad: { 範囲の外: [run('一括', put('r2', '新しい文。'), Object.assign({}, caution, { stepId: 'b' })), true] },
    same: run('一括', put('r2', '新しい文。')), other: run('別の処理', put('r3', '税抜きで')), never: true },
  図形の削除: { before: twoShapes, pick: areas, bad: { ない図形: [draw({ remove: ['なし'] })] }, same: draw({ remove: ['__S1__'] }), other: draw({ remove: ['__S2__'] }), never: true },
  範囲の外の文: { pick: words, bad: { 範囲の外: [Object.assign({}, caution, { stepId: 'b' }), true] }, same: put('r2', '移した文'), other: put('r3', '税抜きで'), never: true },
  手順の追加: { pick: words, bad: { 範囲の外: [{ op: 'addStep', sectionId: 's1', afterStepId: 'a', text: '新しい手順' }, true] }, same: put('r2', '新しい手順'), other: put('r3', '税抜きで'), never: true },
  手順の削除: { pick: words, bad: { 範囲の外: [{ op: 'deleteStep', stepId: 'a' }, true] }, same: put('r2', ''), other: put('r3', '税抜きで'), never: true },
  手順の移動: { pick: words, bad: { 範囲の外: [{ op: 'moveStep', stepId: 'a', sectionId: 's1', afterStepId: 'c' }, true] }, same: put('r2', '新しい文。'), other: put('r3', '税抜きで'), never: true },
  画像の全体の変更: { pick: areas, bad: { トリミング: [draw({ crop: { x: 10, y: 10, w: 50, h: 50 } }), true], すべて削除: [draw({ clear: true }), true] }, same: rect(55, 55), other: rect(12, 12), never: true },
};
const SCENES = [];
for (const [kind, k] of Object.entries(KINDS)) {
  for (const [why, [bad, out]] of Object.entries(k.bad)) {
    for (const target of ['同じ対象', '別の対象']) for (const repeat of [false, true]) for (const when of ['後の返事', '同じ返事']) {
      const good = target === '同じ対象' ? k.same : k.other;
      // 範囲の外の断りは、それまでの成功もすべて取り消す。前の成功も書き直していないと、数が足りないため、直ったと数えない
      const cured = target === '同じ対象' && !k.never && !repeat && (when === '後の返事' || (!!k.now && !out));
      SCENES.push({ k, bad, good, repeat, when, cured, name: `${kind}・${why}・${target}・${repeat ? '前の成功の繰り返し' : '新しい内容'}・${when}` });
    }
  }
}

// 返事を順に返す。終わりの確認には「直す所はない」と答える。__S1__ と __S2__ は、手順書にある図形の ID に直す
const answer = (t, list) => t.run((l) => {
  let i = 0;
  window.answers = { push() {}, length: 1, shift() {
    const { prompt } = window.sent[window.sent.length - 1];
    if (prompt.includes('# 確かめる所')) return '{"done":true}';
    const at = /"shapes":(\[.*?\])/.exec(prompt);
    const ids = at ? [...at[1].matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]) : [];
    return (l[i++] || '{"done":true,"summary":"直しました。"}').replace('__S1__', ids[0]).replace('__S2__', ids[1]);
  } };
}, list);

const picked = SCENES.filter((x) => x.name.includes(process.env.ONLY || ''));
const LOTS = 4;
for (let lot = 0; lot < LOTS; lot++) {
  const mine = picked.filter((_, i) => i % LOTS === lot);
  browserTest(`直ったと数える条件の総当たり ${lot + 1}/${LOTS}（全 ${SCENES.length} 場面のうち ${mine.length} 場面）`, async (s) => {
    const wrong = [];
    for (const x of mine) {
      const t = await start(s);
      if (x.k.before) await x.k.before(t);
      await t.show('b');
      await t.show('a');
      await t.pick('.rb-body', '金額は', '入れる。');
      await x.k.pick(t);
      if (x.k.image) await area(t);
      const erase = put('r1', '');
      await answer(t, [row(erase, ...(x.repeat ? [x.good] : [])), ...(x.when === '後の返事' ? [row(x.bad), row(erase, x.good)] : [row(x.bad, x.good), row(erase)])]);
      const [before, had] = [(await t.state()).json, await t.run(() => document.querySelectorAll('.cp-entry').length)];
      await t.order('この文を消して、直して');
      await t.page.waitForFunction((n) => document.querySelector('.cc-approval') || (document.querySelector('.cp-status').hidden && document.querySelectorAll('.cp-entry').length > n), had);
      const card = await t.run(() => { const c = document.querySelector('.cc-approval'); return c && c.textContent; });
      const gone = !(await t.step('a')).body.includes('払った合計');
      if (process.env.LIST) console.log(card ? 'カード' : gone ? '反映  ' : 'なし  ', x.cured === !card ? '' : '<<', x.name, card || await t.last());
      if (card ? x.cured || (await t.state()).json !== before : !x.cured || !gone) wrong.push(`${x.name}: ${card || `カードなし: ${await t.last()}`}`);
      await t.page.close();
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(s.errors, []);
  });
}
