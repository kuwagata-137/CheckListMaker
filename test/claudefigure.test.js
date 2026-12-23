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
    ['<g onclick="x"/>', 'g の onclick'], ['<g style="background:url(http://x/)"/>', 'g の style の background'], ['<g filter="url(#f)"/>', 'g の filter'], ['<g clip-path="url(http://x/#a)"/>', 'g の clip-path'],
    ['<g xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="http://x/"/>', 'g の xlink:href'], ['<g fill="url(http://x/#a)"/>', 'g の fill="url(http://x/#a)"'], ['<g fill="red;x:url(//x)"/>', 'g の fill="red;x:url(//x)"'],
    ['<line x1="0" y1="0" x2="9" y2="9" marker-end="url(http://x/#a)"/>', 'line の marker-end="url(http://x/#a)"'], ['<line x2="9" marker-end="url(#none)"/>', 'line の marker-end="url(#none)"'],
    ['<circle cx="1e9" cy="0" r="5"/>', 'circle の cx="1e9"'], ['<circle r="-5"/>', 'circle の r="-5"'], ['<path d="M0 0L99999999 1"/>', 'path の d="M0 0L99999999 1"'], ['<path d="url(#x)"/>', 'path の d="url(#x)"'],
    ['<line x2="9" stroke-dasharray="0.0001"/>', 'line の stroke-dasharray="0.0001"'], ['<g transform="scale(1e30)"/>', 'g の transform="scale(1e30)"'], ['<text font-size="9000">x</text>', 'text の font-size="9000"'],
    ['<g fill="&#x6a;avascript:1"/>', 'g の fill="javascript:1"'],
    ['<g style="fill:url(http://x/#a)"/>', 'g の style の fill="url(http://x/#a)"'], ['<g style="fill:u\\72l(http://x/)"/>', 'g の style の fill="u\\72l(http://x/)"'], ['<g style="@import url(http://x/)"/>', 'g の style の @import url(http'],
    ['<g style="fill:red;behavior:url(http://x/)"/>', 'g の style の behavior'], ['<g style="fill:/**/url(http://x/#a)"/>', 'g の style の fill="url(http://x/#a)"'], ['<g style="fill:var(--a, url(http://x/))"/>', 'g の style の fill="var(--a, url(http://x/))"'],
    ['<g style="fill:image-set(\'http://x/a\' 1x)"/>', 'g の style の fill="image-set(\'http://x/a\' 1x)"'], ['<g style="fill:url(#a);marker-mid:url(http://x/#a)"/>', 'g の style の marker-mid'], ['<circle r="5" style="d:path(\'M0 0\')"/>', 'circle の style の d'],
    ['<linearGradient id="a" href="http://x/#b"><stop offset="0"/></linearGradient>', 'linearGradient の href'], ['<linearGradient id="a" xmlns:l="http://www.w3.org/1999/xlink" l:href="http://x/#b"><stop offset="0"/></linearGradient>', 'linearGradient の l:href'],
    ['<radialGradient id="a"><stop offset="0" stop-color="url(http://x/#a)"/></radialGradient>', 'stop の stop-color="url(http://x/#a)"'], ['<radialGradient id="a"><stop offset="0" style="stop-color:url(http://x/#a)" onload="x"/></radialGradient>', 'stop の onload'],
    ['<radialGradient id="a"><stop offset="0"/><script>x</script><animate/></radialGradient>', 'script 要素'], ['<stop offset="0"/>', 'stop 要素'], ['<linearGradient id="a"><rect/></linearGradient>', 'rect 要素'],
  ]) {
    const r = ok(svg(RECT + inner));
    assert.ok(r.dropped.includes(name), `${name}: ${r.dropped.join()}`);
    assert.doesNotMatch(r.svg, /script|style|foreign|<image|href|<use|<a |animate|filter|pattern|http:\/\/x|url\((?!#)|import|\son[a-z]+=|e\+?9|99999999/, inner);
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

test('色: グラデーション（図の中の id だけ）と style 属性は、確かめてから使う', () => {
  const r = ok(svg(`<defs><linearGradient id="g" x1="0" x2="100%" gradientTransform="rotate(90)"><stop offset="0%" stop-color="#eff6ff"/><stop offset="100%" style="stop-color:#bfdbfe;stop-opacity:.5"/></linearGradient>
    <radialGradient id="丸" gradientUnits="userSpaceOnUse" cx="50%" cy="50%" r="30"><stop offset="0.5" stop-color="red"/></radialGradient><marker id="矢印"><path d="M0 0L9 5L0 9z"/></marker></defs>
    <rect width="9" height="9" fill="url(#g)" stroke="url('#丸') red"/><rect fill="red" width="9" height="9" style=" FILL : blue !important; stroke-width:2px;; font-family:x"/><line x2="9" y2="9" style="stroke:red;marker-end:url(#矢印)"/><text style="font-size:12pt;font-weight:bolder;text-anchor:middle">字<tspan font-size="2rem" font-weight="lighter">2</tspan></text>`));
  assert.deepEqual([...r.dropped, r.recolored], [false]);
  for (const part of ['<linearGradient id="g" x1="0" x2="1" gradientTransform="rotate(90)"><stop offset="0" stop-color="#eff6ff"/><stop offset="1" stop-color="#bfdbfe" stop-opacity="0.5"/>', 'cx="400" cy="200" r="30"', 'fill="url(#g)" stroke="url(#丸)"', '<rect fill="blue" width="9" height="9" stroke-width="2"/>', 'stroke="red" marker-end="url(#矢印)"', '<text font-size="16" font-weight="bold" text-anchor="middle">字<tspan font-size="32" font-weight="normal">']) assert.ok(r.svg.includes(part), `${part}\n${r.svg}`);
  assert.equal(ok(r.svg).svg, r.svg);
  assert.match(ok(svg('<rect width="9" height="9" fill="hsl(210deg 50% 50%)"/>')).svg, /fill="hsl\(210deg 50% 50%\)"/);
});

test('色: 読み取れない時は黒にせず、図形は薄い灰色、線と文字は濃い色にして知らせる', () => {
  const lost = (inner) => { const r = ok(svg(inner)); assert.equal(r.recolored, true, inner); assert.match(F.noteText(r), /fill="#RRGGBB"/); return r.svg; };
  const LIGHT = 'fill="#e5e7eb"';
  for (const fill of ['fill="url(#none)"', 'fill="url(#p)"', 'fill="var(--main)"', 'style="fill:var(--main)"', 'class="box"', 'fill="url(#empty)"']) assert.ok(lost(`<defs><linearGradient id="empty"/></defs><rect ${fill} width="9" height="9"/>`).includes(LIGHT), fill);
  assert.ok(lost('<g fill="url(#none)"><rect width="9" height="9"/></g>').includes(LIGHT), '親の色');
  const sheet = lost('<style>.b{fill:#eff6ff;stroke:#2563eb}.t{fill:#fff}</style><rect class="b" width="90" height="90"/><path d="M0 0H9V9"/><line x2="9" y2="9"/><text class="t">字<tspan class="t">2</tspan></text>');
  assert.ok(sheet.includes('<rect width="90" height="90" fill="#e5e7eb" stroke="#334155"/><path d="M0 0H9V9" fill="none" stroke="#334155"/><line x2="9" y2="9" stroke="#334155"/><text fill="#111827">字<tspan>2</tspan></text>'), sheet);
  assert.ok(lost('<defs><linearGradient id="g"><stop offset="0" stop-color="var(--x)"/></linearGradient></defs><rect fill="url(#g)" width="9" height="9"/>').includes('stop-color="#e5e7eb"'));
  // 正しい色がある物と、色に関わらない style 要素では変えない
  const keep = ok(svg('<style>text{font-family:x}</style><g fill="red"><rect class="a" width="9" height="9"/></g><rect width="9" height="9"/>'));
  assert.equal(keep.recolored, false);
  assert.doesNotMatch(keep.svg, /e5e7eb|stroke/);
});

test('よくある書き方: 注釈・背景・予備の色・font の一括指定・px と deg・id の重なり・色のない stop', () => {
  const has = (r, ...parts) => { for (const p of parts) assert.ok(r.svg.includes(p), `${p}\n${r.svg}`); assert.deepEqual([...r.dropped], []); assert.equal(ok(r.svg).svg, r.svg); };
  has(ok(svg('<rect width="9" height="9" style="/* 箱; */ fill:#eff6ff /* 青 */; stroke:/**/red"/>')), 'fill="#eff6ff" stroke="red"');
  has(ok(svg(RECT, 'viewBox="10 20 400 400" width="800" height="400" style="background:#0f172a; font-family:x"')), '<rect x="-190" y="20" width="800" height="400" fill="#0f172a" stroke="none"/><rect x="0"');
  has(ok(svg(RECT, 'width="300" height="300" style="background:red;background-color:#f1f5f9"')), 'fill="#f1f5f9"');
  assert.doesNotMatch(ok(svg(RECT, 'width="300" height="300" style="background:none"')).svg, /stroke="none"/);
  assert.deepEqual([...ok(svg(RECT, 'width="300" height="300" style="background:url(http://x/)"')).dropped], ['svg の style の background']);
  has(ok(svg('<rect width="9" height="9" fill="url(#none) #dcfce7" stroke="url(http://x/#a) blue"/>')), 'fill="#dcfce7" stroke="blue"');
  has(ok(svg('<text style="font:italic bold 20px/1.5 \'Yu Gothic\', sans-serif">字</text><text style="font:small-caps 700 1.5em serif">字</text>')), '<text font-style="italic" font-weight="bold" font-size="20">', '<text font-weight="700" font-size="24">');
  has(ok(svg('<g style="transform:translate(20px, 30px) rotate(45deg) scaleX(2)"><rect width="9" height="9"/></g>')), 'transform="translate(20 30) rotate(45) scale(2 1)"');
  has(ok(svg('<defs><marker id="a"><path d="M0 0L9 4L0 9z"/></marker><linearGradient id="a"><stop offset="0" stop-color="red"/></linearGradient><linearGradient id="g1"><stop offset="0" stop-color="blue"/></linearGradient></defs><line x1="0" y1="0" x2="9" y2="9" stroke="url(#a)" marker-end="url(#a)"/>')), '<marker id="a">', '<linearGradient id="g2">', 'stroke="url(#g2)" marker-end="url(#a)"');
  assert.match(ok(svg(`${RECT}<linearGradient id="g"><stop offset="0"/></linearGradient>`)).svg, /stop-color="#e5e7eb"/);
  for (const v of ['initial', 'unset', 'revert']) assert.match(ok(svg(`<rect width="9" height="9" style="fill:${v}"/>`)).svg, /#e5e7eb/);
  assert.equal(ok(svg('<g fill="red"><rect width="9" height="9" fill="inherit"/></g>')).recolored, false);
  // 水平・垂直の線のグラデーションは、消えないように 1 つの色にする
  const line = ok(svg('<g stroke="url(#g)"><line x1="0" y1="50" x2="90" y2="50"/><path d="M5 5V90"/><line x2="90" y2="50"/></g><linearGradient id="g"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>')).svg;
  assert.ok(line.includes('y2="50" stroke="blue"/><path d="M5 5V90" stroke="blue"/><line x2="90" y2="50"/>'), line);
});

test('隠した物は描かない。定義の中だけの図と、すべて隠した図は、描く物がないとする', () => {
  const r = ok(svg(`${RECT}<rect width="77" height="9" display="none"/><g style="visibility:hidden"><text>秘密</text></g><g visibility="visible" display="inline"><circle r="5"/></g><defs style="display:none"><marker id="m"/></defs><line x2="9" marker-end="url(#m)"/>`));
  assert.doesNotMatch(r.svg, /77|秘密|display|visibility/);
  assert.match(r.svg, /<circle r="5"\/>.*url\(#m\)/);
  assert.deepEqual([...r.dropped], []);
  for (const inner of [`<defs>${RECT}<g><text>字</text></g></defs>`, `<g display="none">${RECT}</g>`, `<defs><marker id="m">${RECT}</marker></defs>`]) assert.match(error(svg(inner)).message, /描く物がありません/, inner);
  assert.ok(ok(svg('<g display="none"><linearGradient id="g"><stop offset="0"/></linearGradient></g><rect width="9" height="9" fill="url(#g)"/>')).svg.includes('#e5e7eb'));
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
  F.clean(svg(`<g style="${'fill:url(#'.repeat(9000)}"/><g style="${'a:b;'.repeat(20000)}"/><g style="${':'.repeat(20000)}"/>${RECT}`));
  F.clean(svg(`<style>${' fill '.repeat(15000)}</style><g fill="hsl(${'deg'.repeat(20000)}"/>${RECT}`));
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

test('はみ出し: path で描いた図形（円弧・曲線・直線）を、画面に入れずに調べる', () => {
  const can = (text, attrs = '') => problems(`<path d="M100 80v120a60 18 0 00120 0v-120a60 18 0 00-120 0a60 18 0 00120 0" fill="#fff" ${attrs}/><text x="160" y="150" text-anchor="middle" font-size="16">${text}</text>`);
  assert.match(can('とても長い台帳の名前')[0], /囲む図形から横に 20 /);
  assert.deepEqual(can('台帳の名前'), []);
  assert.deepEqual(can('とても長い台帳の名前', 'style="fill:none"'), []);
  const diamond = '<path d="M150 20l100 80L150 180 50 100Z" fill="#eee"/>';
  assert.match(problems(`${diamond}<text x="150" y="60" text-anchor="middle" font-size="14">ひし形からはみ出す</text>`)[0], /横に/);
  assert.deepEqual(problems('<path d="M50 20q0-10 10-10H240Q250 10 250 20C250 50 250 50 240 50s-190 0-190-10T50 20z" fill="#eee"/><text x="60" y="35" font-size="10">収まる文字</text>'), []);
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
