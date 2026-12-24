'use strict';
// 欄の内容が変わった時に、カーソルを元と同じ字の所へ移す計算（docs/spec-v1.3.0.md の「入力中の欄の描き直し」）。
// 画面の中での動き（本物のキー・本文の表・元に戻す・取り込み）は caret.browser.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp } = require('./harness');

let T = null;
test.before(async () => { T = (await bootApp()).window.__test__; });
const lines = (t) => t.split('\n').map((text) => ({ kind: 'line', text }));
// 文の | の所にカーソルを置き、内容を after にした後のカーソルを | で書く
function moved(before, after) {
  const at = before.indexOf('|');
  const head = before.slice(0, at).split('\n');
  const [b, o] = T.carryCaret(lines(before.replace('|', '')), lines(after), [head.length - 1, head.at(-1).length]);
  const out = after.split('\n');
  out[b] = `${out[b].slice(0, o)}|${out[b].slice(o)}`;
  return out.join('\n');
}

test('カーソルは、変わった所より前なら動かず、後ろなら増減した分だけずれ、中なら変わった所の終わりへ移る', () => {
  for (const [before, after, want] of [
    ['往復で払った合計|を入力する', '往復で支払った合計を入力する', '往復で支払った合計|を入力する'],
    ['往|復で払った合計を入力する', '往復で支払った合計を入力する', '往|復で支払った合計を入力する'],
    ['税込|みの金額を入力する', '税金を含めた金額を入力する', '税金を含めた|金額を入力する'],
    ['申請|する', '提出する', '提出|する'],
    ['一行目\n二行目の|文', '新しい行\n一行目\n二行目の文', '新しい行\n一行目\n二行目の|文'],
    ['一行目\n二行目の|文\n三行目', '二行目の文\n三行目', '二行目の|文\n三行目'],
    ['前の文です。後の|文です。', '前の文です。\n後の文です。', '前の文です。\n後の|文です。'],
    ['前の文です。\n後の|文です。', '前の文です。後の文です。', '前の文です。後の|文です。'],
    ['|払った', '支払った', '支|払った'],
    ['すべて消える|', '', '|'],
    ['|', '新しい文', '|新しい文'],
  ]) assert.equal(moved(before, after), want, before);
});

test('無作為の変更 4000 件: カーソルの隣の字が残っている時は、必ずその隣へ移る', () => {
  let seed = 20261223;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  for (let i = 0; i < 4000; i += 1) {
    let next = 0x4e00;
    const word = (n) => Array.from({ length: n }, () => String.fromCharCode(next++)).join('');
    const from = Array.from({ length: 1 + rnd(5) }, () => word(rnd(9)));
    let text = from.join('\n');
    for (let k = 1 + rnd(4); k > 0; k -= 1) { // 変わる所は 1〜4 か所。字の追加・削除・置き換え・行の分割と結合
      const at = rnd(text.length + 1);
      text = text.slice(0, at) + (rnd(3) ? word(rnd(4)) : rnd(2) ? '\n' : '') + text.slice(at + rnd(5));
    }
    const at = rnd(from.join('\n').length + 1);
    const whole = from.join('\n');
    const got = moved(`${whole.slice(0, at)}|${whole.slice(at)}`, text);
    const [left, right] = [whole[at - 1], whole[at]];
    const keeps = (ch) => ch && ch !== '\n' && text.includes(ch);
    const p = got.indexOf('|');
    if (keeps(left) || keeps(right)) assert.ok((keeps(left) && got[p - 1] === left) || (keeps(right) && got[p + 1] === right), `${i}: ${whole} の ${at} 字目 → ${got}`);
  }
});
