'use strict';
// 図の画像への変換（claude-figure.js）と、画像の合成（claude-compose.js）を Chromium で動かす試験（docs/design-ai-editing.md 9 章）
//   CLM_SHOT=フォルダ を付けて実行すると、作った画像をそのフォルダに保存する（目で確かめる時に使う）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { browserPage, cpuClock } = require('./browser-harness');

const browserTest = browserPage(test, ['claude-figure.js', 'claude-compose.js']);
const shot = (name, r) => { if (process.env.CLM_SHOT) fs.writeFileSync(path.join(process.env.CLM_SHOT, name), Buffer.from(r.dataUrl.split(',')[1], 'base64')); };
const make = async (page, svg, name) => { const r = await page.evaluate((s) => window.CLMFigure.make(s), svg); if (r.ok && name) shot(name, r); return r; };
// 画像の点の色 [r, g, b, a] の一覧
const colors = (page, dataUrl, points) => page.evaluate(async ([url, list]) => {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d');
  c.drawImage(img, 0, 0);
  return list.map(([x, y]) => [...c.getImageData(Math.round(x), Math.round(y), 1, 1).data]);
}, [dataUrl, points]);
const close = (a, b, label) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= 12), `${label || ''} ${a} と ${b}`);
const [RED, GREEN, BLUE, WHITE] = [[255, 0, 0, 255], [0, 128, 0, 255], [0, 0, 255, 255], [255, 255, 255, 255]];

const FLOW = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 420" width="900" height="420">
  <defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L10 5L0 10z" fill="#334155"/></marker></defs>
  <rect width="100%" height="100%" fill="#ffffff"/><text x="30" y="44" font-size="24" font-weight="bold">交通費の精算の流れ</text>
  <g font-size="18" text-anchor="middle"><g fill="#e0ecff" stroke="#1d4ed8" stroke-width="2"><rect x="30" y="120" width="180" height="70" rx="8"/><polygon points="430,90 560,155 430,220 300,155"/><rect x="660" y="120" width="200" height="70" rx="8"/><rect x="330" y="310" width="200" height="70" rx="8"/></g>
  <text x="120" y="161">申請書を作成する</text><text x="430" y="161">1万円以上か</text><text x="760" y="150">課長が承認する<tspan x="760" dy="24">（2営業日）</tspan></text><text x="430" y="351">総務が確認する</text></g>
  <g stroke="#334155" stroke-width="2" fill="none"><line x1="210" y1="155" x2="298" y2="155" marker-end="url(#a)"/><line x1="560" y1="155" x2="658" y2="155" marker-end="url(#a)"/><line x1="430" y1="220" x2="430" y2="308" marker-end="url(#a)"/><path d="M760 190V345H532" marker-end="url(#a)"/></g>
  <text x="590" y="145" font-size="16">はい</text><text x="440" y="270" font-size="16">いいえ</text></svg>`;

browserTest('図: 流れ図を PNG にする。色・矢印の先・塗りのない所の白', async ({ page }) => {
  assert.equal(await page.evaluate(() => window.CLMFigure.available()), true);
  const r = await make(page, FLOW, 'figure-flow.png');
  assert.equal(r.ok, true);
  assert.deepEqual([r.width, r.height, r.imageWidth, r.imageHeight, r.dropped, r.problems], [900, 420, 1800, 840, [], []]);
  assert.match(r.dataUrl, /^data:image\/png;base64,/);
  const [box, arrow, back] = await colors(page, r.dataUrl, [[80, 260], [589, 310], [10, 800]]);
  close(box, [224, 236, 255, 255], '四角');
  close(arrow, [51, 65, 85, 255], '矢印の先');
  close(back, WHITE, '背景');
  const plain = await make(page, '<svg width="300" height="2400"><circle cx="150" cy="150" r="20" fill="red"/></svg>');
  assert.deepEqual([plain.imageWidth, plain.imageHeight], [320, 2560]); // 長辺は 2,560 まで
  const [center, none] = await colors(page, plain.dataUrl, [[160, 160], [10, 2000]]);
  close(center, RED);
  close(none, WHITE);
});

browserTest('図: グラデーション・style 属性・style 要素の図で、箱が黒くならず、文字が読める', async ({ page }) => {
  const svg = (defs, box) => `<svg viewBox="0 0 400 200" width="400" height="200">${defs}<rect x="50" y="50" width="300" height="100" ${box}/><text x="200" y="105" text-anchor="middle" font-size="20">申請書を作成</text></svg>`;
  const grad = '<defs><linearGradient id="色" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#ffffff"/><stop offset="100%" stop-color="#0000ff"/></linearGradient></defs>';
  for (const [name, defs, box, top, bottom] of [
    ['gradient', grad, 'fill="url(#色)"', WHITE, BLUE], ['style-attr', '', 'style="fill:#eff6ff;stroke:#2563eb"', [239, 246, 255, 255], [239, 246, 255, 255]],
    ['style-tag', '<style>.b{fill:#eff6ff}</style>', 'class="b"', [229, 231, 235, 255], [229, 231, 235, 255]], ['bad-color', '', 'fill="reddish"', [229, 231, 235, 255], [229, 231, 235, 255]], ['pattern', '', 'fill="url(#none)"', [229, 231, 235, 255], [229, 231, 235, 255]],
  ]) {
    const r = await make(page, svg(defs, box), `figure-${name}.png`);
    assert.equal(r.ok, true, name);
    const [a, b] = await colors(page, r.dataUrl, [[120, 106], [120, 294]]);
    close(a, top, name);
    close(b, bottom, name);
  }
  const arrow = await make(page, '<svg width="300" height="200"><defs><marker id="矢印" markerWidth="10" markerHeight="10" refX="0" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L10 5L0 10z" fill="red"/></marker></defs><line x1="10" y1="100" x2="100" y2="100" stroke="blue" marker-end="url(#矢印)"/></svg>');
  close((await colors(page, arrow.dataUrl, [[205, 203]]))[0], RED, '日本語の id の矢印の先');
});

browserTest('図: path で描いた図形からの文字のはみ出し。つなぎの線と、収まる文字では知らせない', async ({ page }) => {
  const can = (text, attrs = 'fill="#fff" stroke="#333"') => `<svg viewBox="0 0 400 300"><path d="M100 80 v120 a60 18 0 0 0 120 0 v-120 a60 18 0 0 0 -120 0 a60 18 0 0 0 120 0" ${attrs}/><text x="160" y="150" text-anchor="middle" font-size="16">${text}</text></svg>`;
  assert.match((await make(page, can('とても長いデータベースの名前です'))).problems[0], /囲む図形から横に/);
  assert.deepEqual((await make(page, can('台帳'))).problems, []);
  assert.deepEqual((await make(page, can('とても長いデータベースの名前です', 'fill="none" stroke="#333"'))).problems, []);
  // 曲がった形の、外接する四角の中にあるが、形の外にある文字
  assert.deepEqual((await make(page, '<svg viewBox="0 0 400 300"><path d="M50 50H70V250H250V270H50z" fill="#ccc"/><text x="150" y="150" font-size="16">形の外にある長い文字</text></svg>')).problems, []);
});

browserTest('図: 読めない文字は、読める色にして知らせる。どの書き方でも、文字と後ろの色に差がある', async ({ page }) => {
  const T = (attrs = '') => `<text x="150" y="105" text-anchor="middle" font-size="20" ${attrs}>申請を承認</text>`;
  const R = (attrs) => `<rect x="40" y="60" width="220" height="80" ${attrs}/>`;
  const shades = '<defs><linearGradient id="g"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>';
  for (const [name, inner, want] of [
    ['濃い箱に、class の白い文字', `<style>.t{fill:#fff}</style>${R('fill="#1e3a8a"')}${T('class="t"')}`, /白に/],
    ['class の濃い箱に、白い文字', `<style>.b{fill:#1e3a8a}</style>${R('class="b"')}${T('fill="#fff"')}`, /黒に/],
    ['var() の箱に、白い文字', R('fill="var(--navy)"') + T('fill="white"'), /黒に/],
    ['白い背景に、白い文字', T('fill="#fff"'), /黒に/],
    ['薄い文字', T('opacity="0.1"'), /黒に/],
    ['黒いままの箱', R('') + T(), /白に/],
    ['箱の下に隠れた文字', T() + R('fill="#eff6ff"'), /手前に移しました/],
    ['薄い g の中の文字', `<g opacity="0.1" transform="translate(0 10)">${T()}</g>`, /手前に移しました/],
    ['明るい所と暗い所にまたがる文字', `<rect width="150" height="200" fill="#000"/>${T()}`, /縁取り/],
    ['濃淡のグラデーション', shades + R('fill="url(#g)"') + T('fill="#fff"'), /./],
    ['傾けた文字', `${R('fill="#111"')}<g transform="rotate(20 150 100)">${T()}</g>`, /白に/],
    ['読める文字（灰色の説明）', T('fill="#94a3b8"'), null],
    ['読める文字（緑に白）', R('fill="#16a34a"') + T('fill="#fff"'), null],
    ['読める文字（線の上）', `<path d="M10 98H290" stroke="#333" stroke-width="3"/>${T()}`, null],
  ]) {
    const r = await make(page, `<svg viewBox="0 0 300 200">${inner}</svg>`);
    assert.equal(r.ok, true, name);
    if (want) assert.match(r.problems.join(), want, name); else assert.deepEqual(r.problems, [], name);
    // 画像の文字の所に、明るさの大きく違う点がある（読めない図が残っていない）
    const range = await page.evaluate(async (url) => {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = Object.assign(document.createElement('canvas'), { width: 600, height: 400 }).getContext('2d');
      c.drawImage(img, 0, 0);
      const spans = [];
      for (const x of [215, 340]) { const d = c.getImageData(x, 170, 45, 50).data; let lo = 255, hi = 0; for (let i = 0; i < d.length; i += 4) { lo = Math.min(lo, d[i]); hi = Math.max(hi, d[i]); } spans.push(hi - lo); }
      return Math.min(...spans);
    }, r.dataUrl);
    assert.ok(range > 90, `${name}: ${range}`);
    const again = await make(page, r.svg); // 直した図をもう一度通しても、同じ図になる
    assert.deepEqual([again.svg === r.svg, again.problems], [true, r.problems.filter((p) => /」は、/.test(p))], name); // 変えずに知らせた文字だけを、もう一度知らせる
  }
  // 縁取りを付けた、図の外に出る文字を、「まだ読めません」と誤って知らせない
  const edged = await make(page, '<svg viewBox="0 0 300 200"><path d="M20 20H250V180" stroke="#333"/><text x="150" y="60">線の内側の長い説明の文字</text></svg>');
  assert.match(edged.problems.join(), /縁取りを付けました/);
  assert.doesNotMatch(edged.problems.join(), /まだ読めません/);
  // 直して上限を超えた図は、保存した後に読めなくなるため、ここで断る
  const long = await make(page, `<svg viewBox="0 0 2000 2000">${Array.from({ length: 900 }, (_, i) => `<text x="${i % 30 * 60 + 5}" y="${Math.floor(i / 30) * 60 + 30}" fill="#fff">字${'あ'.repeat(19)}</text>`).join('')}</svg>`);
  assert.equal(long.error && long.error.kind, 'size');
  const mixed = await make(page, '<svg viewBox="0 0 300 200"><rect width="300" height="100" fill="#1e3a8a"/><text x="20" y="50" fill="#fff" font-size="20">上の行<tspan x="20" y="150">下の行</tspan></text></svg>');
  assert.match(mixed.svg, /fill="#fff"[^>]*>上の行<tspan x="20" y="150" fill="#111827"/);
});

browserTest('図: 色分け・透かし・背景の番号・影の文字は変えない。直すとほかの文字が読みにくくなる時は元に戻す', async ({ page }) => {
  const { good, told } = require('./fixtures/figures-keep');
  const run = (source) => page.evaluate(async (s) => {
    const c = window.CLMFigure.clean(s);
    const r = await window.CLMFigure.make(s);
    return { same: c.svg === r.svg, problems: r.problems || [], error: r.error, svg: r.svg };
  }, source);
  for (const [name, source] of [['流れ図', FLOW], ...good]) {
    const r = await run(source);
    assert.deepEqual([r.error, r.same], [undefined, true], name);
    assert.deepEqual(r.problems.filter((p) => !/はみ出し/.test(p)), [], name);
  }
  assert.equal(good.length, 12);
  for (const [name, want] of [['fills', /6 か所は、後ろの色との明るさの差が小さく/], ['water', /「社外秘」は、大きい文字で/], ['bignum', /^文字「1」は、大きい文字で/], ['shadow', /^$/]]) {
    const r = await run(told[name]);
    assert.equal(r.same, true, name);
    assert.match(r.problems.join('\n'), want, name);
  }
  // 1.5 未満の 2 つだけを直し、色分けの色は残す
  const colors = await run(told.texts);
  assert.match(colors.problems.join('\n'), /#cbd5e1」が、[^\n]*黒に[\s\S]*#d1d5db」が、[^\n]*黒に[\s\S]*#f59e0b」「字 #fbbf24」「字 #22c55e」「字 #38bdf8」は、/);
  for (const c of ['#f59e0b', '#fbbf24', '#22c55e', '#38bdf8', '#a3a3a3', '#f472b6']) assert.ok(colors.svg.includes(`fill="${c}"`), c);
  const box = (inner) => run(`<svg viewBox="0 0 400 200">${inner}</svg>`);
  for (const [name, inner] of [
    ['白い文字の上の説明', '<text x="20" y="110" font-size="46" fill="#fdfdfd" font-weight="bold">背景の文字</text><text x="30" y="100" font-size="16">申請書を作る</text>'],
    ['手前に移すと重なる文字', '<text x="40" y="110" font-size="40">隠れた字</text><rect x="20" y="40" width="300" height="120" fill="#dbeafe"/><text x="50" y="102" font-size="16">見える説明の文</text>'],
  ]) {
    const r = await box(inner);
    assert.equal(r.same, true, name);
    assert.match(r.problems.join(), /直すと重なるほかの文字が読みにくくなるため、変えていません/, name);
  }
  const part = await box('<text x="20" y="60" font-size="16" fill="#f3f4f6">薄い</text><text x="20" y="110" font-size="46" fill="#fdfdfd">背景</text><text x="30" y="100" font-size="16">申請書</text>');
  assert.match(part.problems.join('\n'), /「薄い」が、[^\n]*黒に[^\n]*\n文字「背景」は、/);
  assert.ok(part.svg.includes('#fdfdfd') && !part.svg.includes('#f3f4f6'));
  assert.match((await box('<text x="20" y="110" font-size="60" opacity="0.1">社外秘</text><text x="20" y="180" font-size="30">題の文字</text>')).problems.join(), /「社外秘」は、大きい文字で/);
  // 読めない大きい題は、透かしとみなさず直す
  const small = '<text x="30" y="150" font-size="14">本文の説明です</text><text x="30" y="175" font-size="14">二つ目の説明です</text>';
  const title = (fill, y = 80) => `<text x="30" y="${y}" font-size="48" fill="${fill}">申請の流れ</text>`;
  const panel = (fill) => `<rect x="20" y="20" width="360" height="90" fill="${fill}"/>`;
  for (const [name, inner, want] of [
    ['class の色が失われた帯の白い題', `<style>.h{fill:#1e3a8a}</style><rect class="h" width="400" height="90"/>${title('#fff', 65)}${small}`, /黒に/],
    ['背景の画像が失われた白い題', title('#fff') + small, /黒に/],
    ['図形の下に隠れた題', title('#111') + panel('#eff6ff') + small, /一番手前に移しました/],
    ['濃い箱の黒い題', panel('#1e3a8a') + title('#111827') + small, /白に/],
  ]) {
    const r = await box(inner);
    assert.match(r.problems.join('\n'), new RegExp(`^文字「申請の流れ」が、[^\\n]*${want.source}[^\\n]*$`), name);
    assert.equal((await run(r.svg)).problems.length, 0, `${name}: 直した後は読める`);
  }
  // 一部が図形に隠れた透かしと、暗い配色の背景の番号は、変えない
  for (const [name, inner] of [
    ['一部が隠れた透かし', `<text x="20" y="130" font-size="90" opacity="0.1">社外秘</text><rect x="20" y="40" width="120" height="90" fill="#eff6ff"/>${small}`],
    ['暗い配色の番号', `<rect width="400" height="200" fill="#0f172a"/><text x="20" y="130" font-size="120" fill="#1e293b" font-weight="bold">1</text>${small.replace(/<text/g, '<text fill="#fff"')}`],
  ]) {
    const r = await box(inner);
    assert.deepEqual([r.same, r.problems.length], [true, 1], `${name}: ${r.problems}`);
    assert.match(r.problems[0], /は、大きい文字で/, name);
  }
  assert.match((await box('<text x="20" y="110" font-size="50" fill="#fff">大きい題</text><text x="20" y="180" font-size="30">説明</text>')).problems.join(), /「大きい題」が、[^\n]*黒に/);
});

browserTest('図: 上限いっぱいの入力でも、はみ出しの検査は 0.3 秒以内に終わる', async ({ page }) => {
  const clock = await cpuClock(page);
  const t = '<text x="20" y="20">字</text>';
  const r = '<rect width="99" height="99"/>';
  for (const [name, inner] of [
    ['点の多い多角形', `<polygon points="${'0,0 9,99 99,9 '.repeat(4600)}"/>${t.repeat(900)}`],
    ['四角', r.repeat(500) + t.repeat(490)],
    ['丸', '<circle cx="20" cy="20" r="50"/>'.repeat(500) + t.repeat(490)],
    ['円柱', '<path d="M0 9v50a60 18 0 0 0 120 0v-50a60 18 0 0 0 -120 0a60 18 0 0 0 120 0"/>'.repeat(500) + t.repeat(490)],
    ['曲線の path', '<path d="M0 0c9 99 99 0 99 99a9 9 0 0 1 5 5S9 9 0 99T9 9Q0 9 0 0z"/>'.repeat(500) + t.repeat(490)],
    ['長い円弧の path', `<path d="M10 10${'a9 9 0 1 1 5 5'.repeat(330)}z"/>`.repeat(20) + t.repeat(100)],
    ['1 つの長い円弧の path', `<path d="M0 0${'a9 9 0 114 4'.repeat(5500)}z"/>${t.repeat(900)}`],
    ['1 つの長い曲線の path', `<path d="M0 0c${'9 9 9 9 1 1 '.repeat(7000)}z"/>${t.repeat(500)}`],
    ['大きさの違う文字', r + Array.from({ length: 900 }, (_, i) => `<text x="9" y="9" font-size="${1 + i / 9}">あ${i}</text>`).join('')],
    ['長い文字', `${r}<text x="9" y="20">${'長い文字'.repeat(8000)}</text>`],
  ]) {
    await page.evaluate((s) => {
      const c = window.CLMFigure.clean(s);
      if (!c.ok) throw new Error(c.error.message);
      window.__svg = c.svg;
    }, `<svg viewBox="0 0 300 200">${inner}</svg>`);
    let ms = Infinity;
    for (let i = 0; i < 5 && ms >= 200; i += 1) { // CPU の時間で測り、最も速い回で判定する
      const from = await clock();
      await page.evaluate(() => { window.CLMFigure.check(window.__svg); });
      ms = Math.min(ms, await clock() - from);
    }
    assert.ok(ms < 300, `${name}: ${Math.round(ms)} ms`);
  }
});

browserTest('図: 日本語の文字が欠けない（どの字にも線があり、字のない時の記号や、ほかの字と違う）', async ({ page }, t) => {
  const chars = [...'申請書承認課長確認済あアー漢髙﨑①㈱～'];
  const cell = (c, i) => `<text x="${20 + (i % 10) * 40}" y="${40 + Math.floor(i / 10) * 40}" font-size="30">${c}</text>`;
  const r = await make(page, `<svg width="440" height="200">${chars.concat('\u{E123}', '\u{10FFFD}').map(cell).join('')}</svg>`, 'figure-japanese.png');
  assert.equal(r.ok, true);
  const prints = await page.evaluate(async ([url, n]) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d');
    c.drawImage(img, 0, 0);
    return Array.from({ length: n }, (_, i) => { const d = c.getImageData((18 + (i % 10) * 40) * 2, (12 + Math.floor(i / 10) * 40) * 2, 72, 72).data; let s = ''; for (let k = 0; k < d.length; k += 4) s += d[k] < 128 ? 1 : 0; return s; });
  }, [r.dataUrl, chars.length + 2]);
  const [none1, none2] = prints.slice(-2);
  const same = chars.filter((c, i) => prints[i] === none1 || prints[i] === none2 || !prints[i].includes('1'));
  if (same.length === chars.length) { t.skip('このパソコンに日本語の字体がない'); return; }
  assert.deepEqual(same, []);
  const seen = new Map(chars.map((c, i) => [prints[i], c]));
  assert.equal(seen.size, new Set(chars).size);
});

browserTest('図: はみ出しの検査は、実際に描いた文字の幅と合う', async ({ page }) => {
  const text = (x) => `<svg width="600" height="200"><text x="${x}" y="100" font-size="24">申請書を ABC で作成する</text></svg>`;
  const right = (await make(page, text(10))).dataUrl;
  // 描いた文字の右の端
  const edge = await page.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d');
    c.drawImage(img, 0, 0);
    const d = c.getImageData(0, 0, img.naturalWidth, img.naturalHeight).data;
    let max = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 128) max = Math.max(max, i / 4 % img.naturalWidth);
    return max / 2;
  }, right);
  const width = edge - 10;
  assert.deepEqual((await make(page, text(600 - width - 6))).problems, []);
  assert.match((await make(page, text(600 - width + 10))).problems[0], /図の外に出ています（右に/);
});

browserTest('図: 危ない SVG を渡しても、プログラムも通信も動かず、画面の要素も増えない', async ({ page, url, hits }) => {
  const L = `${url}/leak/`;
  const before = await page.evaluate(() => document.querySelectorAll('*').length);
  const inner = `<script>parent.hacked=1;window.hacked=1</script><script href="${L}script"/><style>@import url(${L}css);@font-face{font-family:x;src:url(${L}font)}text{font-family:x}rect{fill:url(${L}fill)}</style>
    <image href="${L}image" width="9" height="9"/><image xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="${L}xlink" width="9" height="9"/><use href="${L}use#a"/><foreignObject width="9" height="9"><iframe xmlns="http://www.w3.org/1999/xhtml" src="${L}frame"/><img xmlns="http://www.w3.org/1999/xhtml" src="${L}img" onerror="parent.hacked=1"/></foreignObject>
    <filter id="f"><feImage href="${L}filter"/></filter><rect width="99" height="99" fill="red" filter="url(${L}f#a)" mask="url(${L}mask#a)" onload="window.hacked=1" style="background:url(${L}style)"/><animate attributeName="href" values="${L}anim"/><linearGradient id="g" href="${L}grad#a"><stop offset="0" stop-color="red" style="stop-color:url(${L}stop)"/></linearGradient><g style="fill:url(${L}st1);@import url(${L}st2);marker-end:url(${L}st3#a);background:image-set('${L}st4' 1x);--a:url(${L}st5)"><rect x="200" width="9" height="9" fill="url(#g)"/></g><a href="javascript:window.hacked=1"><text>x</text></a><line x2="9" y2="9" stroke="red" marker-end="url(${L}marker#a)"/>`;
  const r = await make(page, `<?xml-stylesheet href="${L}pi"?><svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" onload="window.hacked=1">${inner}</svg>`);
  assert.equal(r.ok, true);
  assert.ok(!r.svg.includes('leak') && !r.svg.includes('hacked'), r.svg);
  close((await colors(page, r.dataUrl, [[50, 50]]))[0], RED);
  for (const bad of [`<!DOCTYPE svg SYSTEM "${L}dtd"><svg width="300" height="300"><rect width="9" height="9"/></svg>`, `<!DOCTYPE svg [<!ENTITY x SYSTEM "${L}entity">]><svg width="300" height="300"><text>&x;</text></svg>`]) assert.equal((await make(page, bad)).ok, false);
  await new Promise((done) => setTimeout(done, 300));
  assert.deepEqual(hits, []);
  assert.equal(await page.evaluate(() => window.hacked), undefined);
  assert.equal(await page.evaluate(() => document.querySelectorAll('*').length), before);
});

browserTest('図: 上限いっぱいの図でも、10 秒以内に終わる', async ({ page }) => {
  const at = Date.now();
  const marker = `<defs><marker id="m" markerWidth="9" markerHeight="9">${'<rect width="9" height="9"/>'.repeat(490)}</marker></defs>`;
  assert.equal((await make(page, `<svg width="2400" height="2400">${marker}${'<path d="M0 0L2400 2400" stroke="red" marker-start="url(#m)" marker-end="url(#m)"/>'.repeat(480)}</svg>`)).ok, true);
  assert.equal((await make(page, `<svg width="2400" height="2400"><path stroke="red" stroke-width="5" stroke-dasharray="0.5" d="M0 0${'L2400 2400L0 0'.repeat(6000)}"/></svg>`)).ok, true);
  assert.ok(Date.now() - at < 10000, `${Date.now() - at} ms`);
});

// 試験用の画像: 単色の画像（alpha が 0 の所を作る時は clear）
const picture = (page, w, h, color, type = 'image/png', clear = false) => page.evaluate(([W, H, c, t, k]) => {
  const cv = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const g = cv.getContext('2d');
  g.fillStyle = c;
  g.fillRect(0, 0, k ? W / 2 : W, H);
  return cv.toDataURL(t);
}, [w, h, color, type, clear]);
const compose = async (page, spec, images, name) => {
  const r = await page.evaluate(([s, m]) => window.CLMCompose.make(s, async (id) => { if (!m[id]) throw new Error('なし'); return m[id]; }), [spec, images]);
  if (r.ok && name) shot(name, r);
  return r;
};

browserTest('合成: 大きさの違う 3 枚を並べる。透明の所は背景の色になる', async ({ page }) => {
  const images = { a: await picture(page, 400, 200, 'red'), b: await picture(page, 100, 300, 'blue'), c: await picture(page, 200, 200, 'green', 'image/png', true) };
  const r = await compose(page, { kind: 'join', images: ['a', 'b', 'c'], direction: 'row', gap: 10, background: '#ffffff' }, images, 'compose-join.png');
  assert.deepEqual([r.ok, r.imageWidth, r.imageHeight], [true, 600 + 30 + 100 + 30 + 300, 300]);
  assert.match(r.dataUrl, /^data:image\/png/);
  const got = await colors(page, r.dataUrl, [[300, 150], [615, 150], [680, 5], [800, 150], [1040, 150]]);
  [RED, WHITE, BLUE, GREEN, WHITE].forEach((want, i) => close(got[i], want, String(i)));
});

browserTest('合成: 拡大図は、範囲の中身を大きくして貼り、両方を線で囲む', async ({ page }) => {
  const base = await page.evaluate(() => {
    const cv = Object.assign(document.createElement('canvas'), { width: 1000, height: 600 });
    const g = cv.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, 1000, 600);
    g.fillStyle = '#0000ff'; g.fillRect(100, 60, 100, 60);
    g.fillStyle = '#ffffff'; g.font = '22px sans-serif'; g.fillText('申請する', 105, 98);
    return cv.toDataURL('image/png');
  });
  const r = await compose(page, { kind: 'inset', image: 'a', from: { x: 9, y: 9, w: 12, h: 12 }, to: { x: 50, y: 40, w: 40 } }, { a: base }, 'compose-inset.png');
  assert.deepEqual([r.ok, r.imageWidth, r.imageHeight, r.notes], [true, 1000, 600, []]);
  // 拡大図は (500,240) から 400×240。元の (100,60) は、拡大図の (533,260) になる
  const got = await colors(page, r.dataUrl, [[545, 275], [510, 300], [500, 300], [90, 80], [819, 440], [150, 65]]);
  [BLUE, WHITE, [255, 59, 48, 255], [255, 59, 48, 255], BLUE, BLUE].forEach((want, i) => close(got[i], want, String(i)));
});

browserTest('合成: 余白を広げる。JPEG は JPEG のまま。大きい画像は長辺 2,560px に収める', async ({ page }) => {
  const a = await picture(page, 6000, 1000, 'red', 'image/jpeg');
  const r = await compose(page, { kind: 'pad', image: 'a', bottom: 100, background: '#0000ff' }, { a }, 'compose-pad.jpg');
  assert.deepEqual([r.ok, r.imageWidth, r.imageHeight], [true, 2560, 853]);
  assert.match(r.dataUrl, /^data:image\/jpeg/);
  const [top, bottom] = await colors(page, r.dataUrl, [[1280, 200], [1280, 650]]);
  close(top, RED);
  close(bottom, BLUE);
});

browserTest('合成: 原寸のまま置いた画像の画素は、1 点も変わらない（割り切れない大きさと割合）', async ({ page }) => {
  const diffs = await page.evaluate(async () => {
    const W = 733, H = 511;
    const cv = Object.assign(document.createElement('canvas'), { width: W, height: H });
    const g = cv.getContext('2d');
    g.fillStyle = '#eef2ff'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#111111'; g.font = '14px sans-serif';
    for (let y = 20; y < H; y += 23) g.fillText('保存ボタンを押して、申請書を送る。', y % 37, y);
    g.fillStyle = '#ff0000'; for (let x = 0; x < W; x += 5) g.fillRect(x, 0, 1, H);
    const url = cv.toDataURL('image/png');
    const want = g.getImageData(0, 0, W, H).data;
    const out = [];
    for (const [spec, x, y, rows] of [
      [{ kind: 'pad', image: 'a', left: 5, top: 5 }, 37, 26, H], [{ kind: 'pad', image: 'a', right: 7.3, bottom: 3.3 }, 0, 0, H], [{ kind: 'join', images: ['a', 'a'] }, 743, 0, H],
      [{ kind: 'join', images: ['a', 'a', 'a'], direction: 'column', gap: 1.7 }, 0, 2 * (H + 12), H], [{ kind: 'inset', image: 'a', from: { x: 61.3, y: 71.7, w: 11.1, h: 9.9 }, to: { x: 60, y: 82, w: 20 } }, 0, 0, 350],
    ]) {
      const r = await window.CLMCompose.make(spec, async () => url);
      const img = new Image();
      img.src = r.dataUrl;
      await img.decode();
      const c = Object.assign(document.createElement('canvas'), { width: W, height: rows }).getContext('2d');
      c.drawImage(img, -x, -y);
      out.push(c.getImageData(0, 0, W, rows).data.reduce((n, v, i) => n + (v !== want[i]), 0));
    }
    return out;
  });
  assert.deepEqual(diffs, [0, 0, 0, 0, 0]);
});

browserTest('合成: 画像の端に接する枠も、4 辺が同じ太さになる', async ({ page }) => {
  const a = await picture(page, 1000, 500, 'white');
  const r = await compose(page, { kind: 'inset', image: 'a', from: { x: 0, y: 0, w: 20, h: 20 }, to: { x: 60, y: 60, w: 40 }, border: { color: '#0000ff', width: 6 } }, { a });
  const got = await colors(page, r.dataUrl, [[0, 50], [5, 50], [7, 50], [100, 0], [100, 5], [100, 7], [999, 400], [994, 400], [992, 400], [800, 499], [800, 494], [800, 492]]);
  got.forEach((c, i) => close(c, i % 3 === 2 ? WHITE : BLUE, String(i)));
});

browserTest('合成: 読み込めない画像と、正しくない指定は、理由を返す', async ({ page }) => {
  assert.match((await compose(page, { kind: 'pad', image: 'x', top: 5 }, {})).error.message, /画像「x」を読み込めません/);
  assert.match((await compose(page, { kind: 'pad', image: 'x', top: 5 }, { x: 'data:image/png;base64,AAAA' })).error.message, /読み込めません/);
  assert.equal((await compose(page, { kind: 'none' }, {})).error.kind, 'format');
});
