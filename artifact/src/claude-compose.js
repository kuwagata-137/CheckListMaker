// claude-compose.js — 画像を合成して、新しい 1 枚の画像を作る（CLMCompose）
//
// 仕様: docs/design-ai-editing.md 9.2
//   imageIds(spec)          元にする画像の ID の一覧（形が正しくない時は空）
//   plan(spec, sizes)       大きさと位置の計算（画面に依存しない処理）。sizes は [{ width, height }]。{ ok:true, width, height, background, draws, frames, notes } か { ok:false, error }
//   make(spec, load)        load(id) は、図形を描き込んだ後の原寸の画像の URL を返す。{ ok:true, dataUrl, imageWidth, imageHeight, notes } か { ok:false, error }
//   spec: { kind:'join', images:[ID,…], direction:'row'|'column', gap, background }
//         { kind:'inset', image:ID, from:{x,y,w,h}, to:{x,y,w,h}, border:{color,width} }
//         { kind:'pad', image:ID, top, right, bottom, left, background }
//   位置と大きさは %。error は { kind, message }。message と notes は、Claude に渡して直させる
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMCompose = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const LIMITS = Object.freeze({ maxEdge: 2560, images: 4, gap: 20, pad: 100, border: 20, loadMs: 10000 });
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const within = (v, min, max) => typeof v === 'number' && v >= min && v <= max;
  const bad = (kind, message) => ({ ok: false, error: { kind, message } });

  function imageIds(spec) {
    const list = !isObj(spec) ? [] : spec.kind === 'join' ? spec.images : [spec.image];
    return Array.isArray(list) && list.every((id) => typeof id === 'string' && id) ? list : [];
  }
  // 項目の誤り（ない時は空）
  function problem(s) {
    if (!isObj(s) || !['join', 'inset', 'pad'].includes(s.kind)) return 'kind は、join（並べる）・inset（拡大図を貼る）・pad（余白を広げる）のどれかにしてください。';
    if (s.background !== undefined && !/^#[0-9a-fA-F]{6}$/.test(s.background)) return 'background は、"#RRGGBB" の形で書いてください。';
    const ids = imageIds(s);
    if (s.kind === 'join') {
      if (ids.length < 2 || ids.length > LIMITS.images) return `images に、画像の ID を 2〜${LIMITS.images} 個書いてください。`;
      if (s.direction !== undefined && !['row', 'column'].includes(s.direction)) return 'direction は、row（横に並べる）か column（縦に並べる）にしてください。';
      if (s.gap !== undefined && !within(s.gap, 0, LIMITS.gap)) return `gap（画像の間）は、0〜${LIMITS.gap} の数にしてください。`;
      return '';
    }
    if (ids.length !== 1) return 'image に、画像の ID を書いてください。';
    if (s.kind === 'pad') {
      const sides = ['top', 'right', 'bottom', 'left'].filter((k) => s[k] !== undefined);
      if (sides.some((k) => !within(s[k], 0, LIMITS.pad))) return `top・right・bottom・left は、0〜${LIMITS.pad} の数にしてください。`;
      return sides.some((k) => s[k] > 0) ? '' : 'top・right・bottom・left のどれかに、0 より大きい数を書いてください。';
    }
    const { from, to, border } = s;
    if (!isObj(from) || !['x', 'y', 'w', 'h'].every((k) => within(from[k], -1000, 1000)) || from.w < 2 || from.h < 2) return 'from（拡大する範囲）は、x・y・w・h を数で書いてください。w と h は 2 以上です。';
    if (!isObj(to) || !['x', 'y', 'w'].every((k) => within(to[k], -1000, 1000)) || !within(to.w, 2, 100) || (to.h !== undefined && !within(to.h, 2, 100))) return 'to（貼る場所）は、x・y・w を数で書いてください。w と h は 2〜100 です。h は省けます。';
    if (border !== undefined && (!isObj(border) || (border.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(border.color)) || (border.width !== undefined && !within(border.width, 0, LIMITS.border)))) {
      return `border は、color を "#RRGGBB"、width を 0〜${LIMITS.border} の数で書いてください。`;
    }
    return '';
  }

  // draws: { image（sizes の番号）, sx, sy, sw, sh（元の画像の範囲。px）, x, y, w, h（描く場所。px） }。frames: { x, y, w, h, line, color }。位置と大きさは整数
  function plan(spec, sizes) {
    const wrong = problem(spec);
    if (wrong) return bad('format', wrong);
    if (sizes.length !== imageIds(spec).length || !sizes.every((s) => s && s.width > 0 && s.height > 0)) return bad('image', '画像を読み込めませんでした。');
    const background = spec.background || '#ffffff';
    const whole = (i) => ({ image: i, sx: 0, sy: 0, sw: sizes[i].width, sh: sizes[i].height });
    const notes = [];
    const frames = [];
    let W, H, draws;
    // 大きさと位置は、整数の画素にする（小数にすると、元の画像の文字がぼやけるため）
    const px = (n) => Math.max(1, Math.round(n));
    if (spec.kind === 'join') {
      // 並べる方向と交わる辺を、一番大きい画像にそろえる
      const row = spec.direction !== 'column';
      const side = Math.max(...sizes.map((s) => (row ? s.height : s.width)));
      const gap = Math.round(side * (spec.gap === undefined ? 2 : spec.gap) / 100);
      let at = 0;
      draws = sizes.map((s, i) => {
        const long = px(row ? s.width * side / s.height : s.height * side / s.width);
        const d = Object.assign(whole(i), row ? { x: at, y: 0, w: long, h: side } : { x: 0, y: at, w: side, h: long });
        at += long + gap;
        return d;
      });
      [W, H] = row ? [at - gap, side] : [side, at - gap];
    } else if (spec.kind === 'pad') {
      const { width: w, height: h } = sizes[0];
      const part = (k, n) => Math.round(n * (spec[k] || 0) / 100);
      W = w + part('left', w) + part('right', w);
      H = h + part('top', h) + part('bottom', h);
      draws = [Object.assign(whole(0), { x: part('left', w), y: part('top', h), w, h })];
    } else {
      [W, H] = [sizes[0].width, sizes[0].height];
      // 拡大する範囲のうち、画像の中の部分だけを使う
      const { from, to } = spec;
      const x1 = Math.max(0, from.x), y1 = Math.max(0, from.y), x2 = Math.min(100, from.x + from.w), y2 = Math.min(100, from.y + from.h);
      if (x2 - x1 < 1 || y2 - y1 < 1) return bad('format', 'from（拡大する範囲）が、画像の外にあります。左上を (0, 0)、右下を (100, 100) として書いてください。');
      if (x1 !== from.x || y1 !== from.y || x2 !== from.x + from.w || y2 !== from.y + from.h) notes.push('拡大する範囲が画像の外に出ていたため、画像の中の部分だけを拡大しました。');
      const cut = { x: Math.min(W - 1, Math.round(x1 / 100 * W)), y: Math.min(H - 1, Math.round(y1 / 100 * H)) };
      cut.w = px(x2 / 100 * W - cut.x);
      cut.h = px(y2 / 100 * H - cut.y);
      // 縦横の比を保って、to の幅（h がある時は、その高さも）に収め、画像の中に入る所へ寄せる
      const k = Math.min(to.w / 100 * W / cut.w, (to.h === undefined ? 100 : to.h) / 100 * H / cut.h);
      const w = px(cut.w * k), h = px(cut.h * k);
      const x = Math.max(0, Math.min(W - w, Math.round(to.x / 100 * W))), y = Math.max(0, Math.min(H - h, Math.round(to.y / 100 * H)));
      if (Math.abs(x - to.x / 100 * W) > 1 || Math.abs(y - to.y / 100 * H) > 1) notes.push('貼る場所が画像の外に出ていたため、画像の中に寄せました。');
      if (k < 1.2) notes.push(`貼った図は、元の範囲の ${Math.round(k * 100)}% の大きさです。拡大するには、to の w を大きくするか、from を狭くしてください。`);
      if (x < cut.x + cut.w && cut.x < x + w && y < cut.y + cut.h && cut.y < y + h) notes.push('貼った図が、拡大する範囲に重なっています。重ならない場所に貼ってください。');
      draws = [Object.assign(whole(0), { x: 0, y: 0, w: W, h: H }), { image: 0, sx: cut.x, sy: cut.y, sw: cut.w, sh: cut.h, x, y, w, h }];
      const border = spec.border || {};
      const line = (border.width === undefined ? 3 : border.width) * Math.max(W, H) / 1000; // 長辺が 1,000 の画像での太さ
      if (line > 0) for (const r of [cut, { x, y, w, h }]) frames.push(Object.assign({ line, color: border.color || '#ff3b30' }, r));
    }
    const k = Math.min(1, LIMITS.maxEdge / Math.max(W, H));
    [W, H] = [px(W * k), px(H * k)];
    // 縮める時も、隣り合う端がずれないように、両端の位置を整数にする
    const scale = (o) => {
      const x = Math.min(W - 1, Math.round(o.x * k)), y = Math.min(H - 1, Math.round(o.y * k));
      return Object.assign(o, { w: px((o.x + o.w) * k - x), h: px((o.y + o.h) * k - y), x, y });
    };
    draws.forEach(scale);
    // 線は範囲の境目に描く。画像の端に接する所は、内側に寄せて、太さを保つ（x・y・w・h は、線の外側）
    for (const f of frames) {
      scale(f);
      f.line = px(f.line * k);
      const out = Math.floor(f.line / 2);
      const x1 = Math.max(0, f.x - out), y1 = Math.max(0, f.y - out);
      Object.assign(f, { w: Math.min(W, f.x + f.w + out) - x1, h: Math.min(H, f.y + f.h + out) - y1, x: x1, y: y1 });
    }
    const shrunk = Math.min(...draws.map((d) => d.w / d.sw));
    if (shrunk < 0.5) notes.push(`長辺を ${LIMITS.maxEdge.toLocaleString('en-US')} に収めるため、元の画像を ${Math.max(1, Math.round(shrunk * 100))}% に縮小しました。文字が読めるかを確かめてください。`);
    return { ok: true, width: W, height: H, background, draws, frames, notes };
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const timer = setTimeout(() => reject(new Error('timeout')), LIMITS.loadMs);
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); reject(new Error('load')); };
      img.src = url;
    });
  }
  async function make(spec, load) {
    const wrong = problem(spec);
    if (wrong) return bad('format', wrong);
    const images = [];
    const urls = [];
    for (const id of imageIds(spec)) {
      try {
        const url = await load(id);
        images.push(await loadImage(url));
        urls.push(String(url));
      } catch (_) { return bad('image', `画像「${id.slice(0, 80)}」を読み込めませんでした。`); }
    }
    if (images.some((m) => !m.naturalWidth || !m.naturalHeight)) return bad('image', '画像の大きさを読み取れないため、合成できませんでした。');
    const p = plan(spec, images.map((m) => ({ width: m.naturalWidth, height: m.naturalHeight })));
    if (!p.ok) return p;
    try {
      const cv = document.createElement('canvas');
      cv.width = p.width;
      cv.height = p.height;
      const ctx = cv.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = p.background; // 透明の所も、この色になる
      ctx.fillRect(0, 0, cv.width, cv.height);
      for (const d of p.draws) ctx.drawImage(images[d.image], d.sx, d.sy, d.sw, d.sh, d.x, d.y, d.w, d.h);
      for (const f of p.frames) {
        ctx.strokeStyle = f.color;
        ctx.lineWidth = f.line;
        ctx.strokeRect(f.x + f.line / 2, f.y + f.line / 2, Math.max(0, f.w - f.line), Math.max(0, f.h - f.line));
      }
      // 元がすべて JPEG の時は JPEG、ほかは PNG（文字と線がにじまないように）
      const jpeg = urls.every((u) => /^data:image\/jpeg/i.test(u));
      const dataUrl = jpeg ? cv.toDataURL('image/jpeg', 0.92) : cv.toDataURL('image/png');
      if (!/^data:image\/[^,]*,./.test(dataUrl)) return bad('image', '合成した画像を作れませんでした。'); // 大きすぎる時などは、中身のない画像になる
      return { ok: true, dataUrl, imageWidth: cv.width, imageHeight: cv.height, notes: p.notes };
    } catch (_) { return bad('start', 'この画面では画像を合成できません。'); }
  }

  return { LIMITS, imageIds, plan, make };
});
