'use strict';
// 図の無害化と、文字のはみ出しの検査（claude-figure.js）の試験。画像への変換は claudefigure.browser.test.js（docs/design-ai-editing.md 9.1）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { TextEncoder } = require('util');
const { JSDOM, VirtualConsole } = require('jsdom');
const { ROOT } = require('./harness');

const w = new JSDOM('<body></body>', { runScripts: 'outside-only', virtualConsole: new VirtualConsole() }).window;
w.TextEncoder = TextEncoder;
w.eval(fs.readFileSync(path.join(ROOT, 'artifact', 'src', 'claude-figure.js'), 'utf8'));
const F = w.CLMFigure;
const svg = (inner, attrs = 'width="800" height="400"') => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`;
const RECT = '<rect x="0" y="0" width="10" height="10"/>';
const ok = (source) => { const r = F.clean(source); assert.equal(r.ok, true, r.error && r.error.message); return r; };
const error = (source) => { const r = F.clean(source); assert.equal(r.ok, false); return r.error; };

test('無害化: 許した要素と属性だけが残り、落とした物の名前を返す', () => {
  for (const [inner, name] of [
    ['<script>alert(1)</script>', 'script 要素'], ['<style>@import url(http://x/)</style>', 'style 要素'], ['<foreignObject><body xmlns="http://www.w3.org/1999/xhtml" onload="x"/></foreignObject>', 'foreignObject 要素'],
    ['<image href="http://x/a.png"/>', 'image 要素'], ['<use href="#a"/>', 'use 要素'], ['<a href="javascript:alert(1)"><rect width="5" height="5"/></a>', 'a 要素'],
    ['<rect width="5" height="5"><animate attributeName="x" to="9"/></rect>', 'animate 要素'], ['<set attributeName="onload" to="x"/>', 'set 要素'], ['<svg><script/></svg>', 'svg 要素'],
    ['<h:script xmlns:h="http://www.w3.org/1999/xhtml">x</h:script>', 'h:script 要素'], ['<rect xmlns="http://www.w3.org/1999/xhtml"/>', 'rect 要素'], ['<g><filter id="f"><feImage href="http://x/"/></filter></g>', 'filter 要素'],
    ['<pattern id="p"/>', 'pattern 要素'], ['<text x="1" y="1"><textPath href="#a">x</textPath></text>', 'textPath 要素'],
    ['<g onclick="x"/>', 'g の onclick'], ['<g style="background:url(http://x/)"/>', 'g の style'], ['<g filter="url(#f)"/>', 'g の filter'], ['<g clip-path="url(http://x/#a)"/>', 'g の clip-path'],
    ['<g xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="http://x/"/>', 'g の xlink:href'], ['<g fill="url(http://x/#a)"/>', 'g の fill="url(http://x/#a)"'], ['<g fill="red;x:url(//x)"/>', 'g の fill="red;x:url(//x)"'],
    ['<line x1="0" y1="0" x2="9" y2="9" marker-end="url(http://x/#a)"/>', 'line の marker-end="url(http://x/#a)"'], ['<line x2="9" marker-end="url(#none)"/>', 'line の marker-end="url(#none)"'],
    ['<circle cx="1e9" cy="0" r="5"/>', 'circle の cx="1e9"'], ['<circle r="-5"/>', 'circle の r="-5"'], ['<path d="M0 0L99999999 1"/>', 'path の d="M0 0L99999999 1"'], ['<path d="url(#x)"/>', 'path の d="url(#x)"'],
    ['<line x2="9" stroke-dasharray="0.0001"/>', 'line の stroke-dasharray="0.0001"'], ['<g transform="scale(1e30)"/>', 'g の transform="scale(1e30)"'], ['<text font-size="9000">x</text>', 'text の font-size="9000"'],
    ['<g fill="&#x6a;avascript:1"/>', 'g の fill="javascript:1"'],
  ]) {
    const r = ok(svg(RECT + inner));
    assert.ok(r.dropped.includes(name), `${name}: ${r.dropped.join()}`);
    assert.doesNotMatch(r.svg, /script|style|foreign|<image|href|<use|<a |animate|filter|pattern|http:\/\/x|url\(|on[a-z]+=|e\+?9|99999999/, inner);
  }
});

test('無害化: CDATA とコメントと処理命令。文字は文字のまま残り、要素にならない', () => {
  const r = ok(`<?xml version="1.0"?><?xml-stylesheet href="http://x/a.css"?>${svg('<!-- <script/> --><text x="10" y="20">a<![CDATA[<script>alert(1)</script>]]>&lt;b&gt;</text><![CDATA[<script/>]]>')}`);
  assert.match(r.svg, />a&lt;script&gt;alert\(1\)&lt;\/script&gt;&lt;b&gt;</);
  assert.doesNotMatch(r.svg, /<script|stylesheet|<!/);
  assert.deepEqual([...r.dropped], []);
});

test('無害化: 正しい図は形を変えない。割合・em・px は数にし、字体は決めた物に置き換える。もう一度通しても同じ', () => {
  const r = ok(`<svg viewBox="0 0 800 400" role="img" font-family="Comic Sans">
    <title>x</title><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="context-stroke"/></marker></defs>
    <rect width="100%" height="50%" fill="rgba(0, 0, 0, 0.5)"/><g font-size="20px"><text x="50%" y="2em" font-size="0.5em" font-family="x">申<tspan dy="1.5em">請</tspan></text></g>
    <path d="M 10,10 C 20 20, 30 -20, 4e1 10 Z" transform="translate(10, 20) rotate(45 5 5)" marker-end="url('#arrow')" stroke-dasharray="4,2"/></svg>`);
  assert.deepEqual([r.width, r.height], [800, 400]);
  assert.deepEqual([...r.dropped], []);
  for (const part of ['<rect width="800" height="200" fill="rgba(0, 0, 0, 0.5)"/>', 'x="400" y="20" font-size="10">申<tspan dy="15">請</tspan>', 'transform="translate(10 20) rotate(45 5 5)"', 'marker-end="url(#arrow)"', 'stroke-dasharray="4 2"', 'fill="context-stroke"', 'orient="auto-start-reverse"']) assert.ok(r.svg.includes(part), part);
  assert.equal(r.svg.match(/font-family/g).length, 1);
  assert.ok(r.svg.includes('Yu Gothic UI'));
  assert.equal(ok(r.svg).svg, r.svg);
});

test('無害化: 名前空間の接頭辞を付けた正しい要素は、接頭辞のない形で作り直す', () => {
  const r = ok('<s:svg xmlns:s="http://www.w3.org/2000/svg" width="300" height="300"><s:rect width="5" height="5"/><s:script/></s:svg>');
  assert.match(r.svg, /<rect width="5" height="5"\/>/);
  assert.deepEqual([...r.dropped], ['s:script 要素']);
});

test('受け付けない SVG: DOCTYPE・実体・壊れた形・大きさ・要素の数・入れ子', () => {
  assert.match(error('').message, /svg がありません/);
  assert.match(error(null).message, /svg がありません/);
  assert.match(error(`<!DOCTYPE svg [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]>${svg('<text>&b;</text>')}`).message, /DOCTYPE/);
  assert.match(error(`<!doctype svg SYSTEM "http://x/">${svg(RECT)}`).message, /DOCTYPE/);
  assert.match(error('<svg width="300" height="300"><rect></svg>').message, /読み取れません/);
  assert.match(error('<html xmlns="http://www.w3.org/1999/xhtml"/>').message, /一番外/);
  assert.match(error('<svg xmlns="http://www.w3.org/1999/xhtml" width="300" height="300"/>').message, /一番外/);
  assert.match(error(svg('')).message, /描く物がありません/);
  assert.match(error(svg('<script/>')).message, /除いた物: script 要素/);
  for (const attrs of ['width="100" height="300"', 'width="300" height="5000"', '', 'width="1e99" height="300"', 'width="-300" height="300"', 'viewBox="0 0 0 0"']) assert.match(error(svg(RECT, attrs)).message, /幅と高さは、200〜2,400/, attrs);
  assert.equal(error(svg(RECT.repeat(1001))).kind, 'size');
  assert.equal(ok(svg(RECT.repeat(1000))).ok, true);
  assert.equal(error(svg(`${'<g>'.repeat(300)}${RECT}${'</g>'.repeat(300)}`)).kind, 'size');
  assert.equal(error(svg(`<text>${'あ'.repeat(35000)}</text>`)).kind, 'size');
});

test('無害化: 読み取りに時間がかかる文字列でも、すぐに終わる', () => {
  const at = Date.now();
  F.clean('<svg'.repeat(25000));
  F.clean(svg(`<circle r="${'1'.repeat(90000)}x"/>${RECT}`));
  F.clean(svg(`<g transform="${'translate('.repeat(9000)}"/>${RECT}`));
  F.clean(svg(`<path d="${'M1 1'.repeat(20000)}"/>`));
  F.clean(svg(`<polygon points="${'1,'.repeat(40000)}"/>${RECT}`));
  assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
});

// 文字の幅は、1 字を字の大きさと同じとして数える
const problems = (inner, attrs) => [...F.check(ok(svg(inner, attrs)).svg, (t, s) => [...t].length * s.size)];

test('はみ出し: 図の外に出る文字を、向きと量を付けて返す', () => {
  assert.deepEqual(problems('<text x="700" y="100" font-size="20">あいうえおかき</text>'), ['文字「あいうえおかき」が、図の外に出ています（右に 40）。']);
  assert.match(problems('<text x="50" y="100" font-size="20" text-anchor="middle">あいうえおかき</text>')[0], /左に 20/);
  assert.match(problems('<text x="50" y="5" font-size="20">あ</text>')[0], /上に 12/);
  assert.match(problems('<g transform="translate(0 390) scale(2)"><text x="5" y="10">あ</text></g>')[0], /下に/);
  assert.match(problems('<text x="780" y="200" transform="rotate(90 780 200)" font-size="20">あいうえおかきくけこさ</text>')[0], /下に 20/);
  assert.deepEqual(problems('<text x="10" y="100" font-size="20">あいう</text><text x="400" y="50">\n   いい\n   </text>'), []);
});

test('はみ出し: 囲む図形（四角・ひし形・丸）より広い文字を返す。囲まれていない文字は調べない', () => {
  const box = '<rect width="800" height="400" fill="#fff"/><rect x="100" y="100" width="100" height="40"/>';
  assert.match(problems(`${box}<text x="150" y="125" text-anchor="middle" font-size="20">あいうえおか</text>`)[0], /囲む図形から横に 10 はみ出して/);
  assert.deepEqual(problems(`${box}<text x="150" y="125" text-anchor="middle" font-size="20">あいうえ</text>`), []);
  assert.match(problems(`${box}<text x="110" y="125" font-size="20">あいうえお</text>`)[0], /横に 10/);
  assert.deepEqual(problems(`${box}<text x="100" y="90" font-size="20">あいうえおかきく</text>`), [], '四角の上に書いた見出し');
  assert.match(problems(`${box}<text x="150" y="115" text-anchor="middle" font-size="20">あ<tspan x="150" dy="26">い</tspan></text>`)[0], /「い」.*縦に/);
  const diamond = '<polygon points="200,100 300,150 200,200 100,150"/>';
  assert.match(problems(`${diamond}<text x="200" y="157" text-anchor="middle" font-size="20">金額は十万円以上です</text>`)[0], /横に/);
  assert.deepEqual(problems(`${diamond}<text x="200" y="157" text-anchor="middle" font-size="20">十万円以上</text>`), []);
  assert.match(problems('<circle cx="200" cy="200" r="50"/><text x="200" y="205" text-anchor="middle" font-size="20">あいうえおか</text>')[0], /横に/);
});

test('Claude に伝える文: 落とした物と、はみ出しを書く。何もない時は空', () => {
  assert.equal(F.noteText({ dropped: ['script 要素', 'g の style'], problems: ['文字「あ」が、…'] }), '使えないため、図から除いた物: script 要素、g の style\n文字「あ」が、…');
  assert.equal(F.noteText({ dropped: [], problems: [] }), '');
});

test('画像を作れない画面では、理由を返す', async () => {
  assert.equal(await F.available(), false);
  const r = await F.make(svg(RECT));
  assert.deepEqual([r.ok, r.error.kind], [false, 'start']);
});
