'use strict';
// 画像の合成（claude-compose.js）の試験のうち、大きさと位置の計算。絵は claudefigure.browser.test.js（docs/design-ai-editing.md 9.2）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const C = require(path.join(ROOT, 'artifact', 'src', 'claude-compose.js'));

const size = (width, height) => ({ width, height });
const plan = (spec, ...sizes) => { const p = C.plan(spec, sizes); assert.equal(p.ok, true, p.error && p.error.message); return p; };
const error = (spec, ...sizes) => { const p = C.plan(spec, sizes); assert.equal(p.ok, false); return p.error.message; };
const near = (a, b, d) => assert.ok(Math.abs(a - b) <= d, `${a} と ${b}`);
const inside = (p) => { for (const d of [...p.draws, ...p.frames]) assert.ok([d.x, d.y, d.w, d.h].every(Number.isInteger) && d.x >= 0 && d.y >= 0 && d.w >= 1 && d.h >= 1 && d.x + d.w <= p.width && d.y + d.h <= p.height, JSON.stringify([d, p.width, p.height])); };

test('並べる: 高さ（縦に並べる時は幅）を一番大きい画像にそろえ、縦横の比を保つ', () => {
  const p = plan({ kind: 'join', images: ['a', 'b'], direction: 'row', gap: 10 }, size(400, 300), size(100, 100));
  assert.deepEqual([p.width, p.height], [400 + 30 + 300, 300]);
  assert.deepEqual(p.draws[1], { image: 1, sx: 0, sy: 0, sw: 100, sh: 100, x: 430, y: 0, w: 300, h: 300 });
  const q = plan({ kind: 'join', images: ['a', 'b', 'c'], direction: 'column', gap: 0 }, size(400, 300), size(200, 100), size(100, 400));
  assert.deepEqual([q.width, q.height], [400, 300 + 200 + 1600]);
  inside(q);
});

test('並べる: 4 枚・縦長と横長でも、長辺は 2,560px まで。小さくなりすぎる時は伝える', () => {
  const images = ['a', 'b', 'c', 'd'];
  for (const direction of ['row', 'column']) {
    const p = plan({ kind: 'join', images, direction }, size(2560, 1440), size(1080, 2400), size(300, 200), size(5000, 80));
    assert.equal(Math.max(p.width, p.height), 2560);
    assert.ok(Math.min(p.width, p.height) >= 1);
    inside(p);
    p.draws.forEach((d) => near(d.w, Math.max(1, d.h * d.sw / d.sh), d.sw / d.sh + 1)); // 1 画素までの差
    assert.match(p.notes.join(), /縮小しました/);
  }
  assert.deepEqual(plan({ kind: 'join', images: ['a', 'b'] }, size(800, 600), size(800, 600)).notes, []);
});

test('拡大図: 縦横の比を保って貼り、範囲と拡大図を線で囲む', () => {
  const spec = { kind: 'inset', image: 'a', from: { x: 10, y: 10, w: 20, h: 10 }, to: { x: 50, y: 50, w: 40 }, border: { color: '#0000ff', width: 4 } };
  const p = plan(spec, size(1000, 500));
  assert.deepEqual([p.width, p.height, p.notes.length], [1000, 500, 0]);
  assert.deepEqual(p.draws[1], { image: 0, sx: 100, sy: 50, sw: 200, sh: 50, x: 500, y: 250, w: 400, h: 100 });
  assert.deepEqual(p.frames.map((f) => [f.x, f.y, f.w, f.h, f.line, f.color]), [[98, 48, 204, 54, 4, '#0000ff'], [498, 248, 404, 104, 4, '#0000ff']]);
  const low = plan({ ...spec, to: { x: 50, y: 50, w: 40, h: 10 } }, size(1000, 500)); // h がある時は、その中に収める
  assert.deepEqual([low.draws[1].w, low.draws[1].h], [200, 50]);
  assert.match(low.notes[0], /100% の大きさ/);
  assert.equal(plan({ ...spec, border: { width: 0 } }, size(1000, 500)).frames.length, 0);
});

test('拡大図: 範囲と貼る場所が画像の外に出た時は、画像の中に直して伝える。すべて外の時は誤りにする', () => {
  const p = plan({ kind: 'inset', image: 'a', from: { x: -10, y: 80, w: 30, h: 40 }, to: { x: 90, y: -5, w: 50 } }, size(1000, 1000));
  assert.deepEqual([p.draws[1].sx, p.draws[1].sy, p.draws[1].sw, p.draws[1].sh], [0, 800, 200, 200]);
  assert.deepEqual([p.draws[1].x, p.draws[1].y, p.draws[1].w], [500, 0, 500]);
  assert.equal(p.notes.length, 2);
  inside(p);
  const tall = plan({ kind: 'inset', image: 'a', from: { x: 0, y: 0, w: 5, h: 100 }, to: { x: 50, y: 50, w: 100 } }, size(1000, 1000));
  inside(tall);
  assert.match(error({ kind: 'inset', image: 'a', from: { x: 120, y: 0, w: 20, h: 20 }, to: { x: 0, y: 0, w: 50 } }, size(10, 10)), /画像の外/);
  assert.match(plan({ kind: 'inset', image: 'a', from: { x: 40, y: 40, w: 20, h: 20 }, to: { x: 30, y: 30, w: 50 } }, size(100, 100)).notes.join(), /重なって/);
});

test('余白: 元の幅と高さに対する割合で広げる。長辺が 2,560px を超える時は、全体を縮める', () => {
  const p = plan({ kind: 'pad', image: 'a', top: 10, right: 50, background: '#ffeeaa' }, size(400, 200));
  assert.deepEqual([p.width, p.height, p.background], [600, 220, '#ffeeaa']);
  assert.deepEqual(p.draws[0], { image: 0, sx: 0, sy: 0, sw: 400, sh: 200, x: 0, y: 20, w: 400, h: 200 });
  const big = plan({ kind: 'pad', image: 'a', top: 100, right: 100, bottom: 100, left: 100 }, size(6000, 4000));
  assert.deepEqual([big.width, big.height], [2560, 1707]);
  inside(big);
});

test('正しくない指定は、直し方を付けて断る', () => {
  const s = size(100, 100);
  const inset = { kind: 'inset', image: 'a', from: { x: 0, y: 0, w: 20, h: 20 }, to: { x: 50, y: 50, w: 40 } };
  for (const [spec, text] of [
    [null, /kind/], [{ kind: 'blend' }, /kind/], [{ kind: 'join', images: ['a'] }, /2〜4/], [{ kind: 'join', images: ['a', 'b', 'c', 'd', 'e'] }, /2〜4/], [{ kind: 'join', images: ['a', 7] }, /2〜4/], [{ kind: 'join', images: 'ab' }, /2〜4/],
    [{ kind: 'join', images: ['a', 'b'], direction: 'left' }, /direction/], [{ kind: 'join', images: ['a', 'b'], gap: '5' }, /gap/], [{ kind: 'join', images: ['a', 'b'], gap: NaN }, /gap/], [{ kind: 'join', images: ['a', 'b'], background: 'red' }, /background/],
    [{ kind: 'pad', image: 'a' }, /0 より大きい/], [{ kind: 'pad', image: 'a', top: 101 }, /0〜100/], [{ kind: 'pad', image: 'a', top: -1 }, /0〜100/], [{ kind: 'pad', top: 5 }, /ID/],
    [{ ...inset, from: { x: 0, y: 0, w: 1, h: 20 } }, /from/], [{ ...inset, from: undefined }, /from/], [{ ...inset, to: { x: 0, y: 0, w: 500 } }, /to/], [{ ...inset, to: { x: 1e9, y: 0, w: 50 } }, /to/], [{ ...inset, border: { color: 'url(http://x)' } }, /border/], [{ ...inset, border: { width: 99 } }, /border/],
  ]) assert.match(error(spec, s, s), text, JSON.stringify(spec));
  assert.match(error(inset, size(0, 0)), /読み込めません/);
  assert.deepEqual(C.imageIds({ kind: 'join', images: ['a', 'b'] }), ['a', 'b']);
  assert.deepEqual(C.imageIds(inset), ['a']);
  assert.deepEqual(C.imageIds({ kind: 'pad' }), []);
  assert.deepEqual(C.imageIds(null), []);
});
