// claude-figure.js — Claude が書いた図（SVG）を、許した物だけで作り直し、PNG の画像にする（CLMFigure）
//
// 仕様: docs/design-ai-editing.md 9.1
//   available()            この画面で図を画像にできるか（結果は、画面を閉じるまで覚える）
//   make(source)           下の 3 つを順に行う。{ ok:true, svg, width, height, dataUrl, imageWidth, imageHeight, dropped, recolored, problems } か { ok:false, error }
//   clean(source)          許した要素と属性だけで作り直す。{ ok:true, svg, width, height, dropped, recolored } か { ok:false, error }
//                          recolored は、色を読み取れず、決めた色で描いた物がある時に true
//   check(svg, measure)    はみ出した文字の説明の一覧。svg は clean の結果。measure を省くと、canvas で文字の幅を測る
//   toPng(svg, w, h)       { dataUrl, imageWidth, imageHeight }
//   noteText(result)       落とした物、色を変えたこと、はみ出した文字を Claude に伝える文（ない時は空）
// error は { kind, message }。message は Claude に渡して直させる。
// 受け取った SVG は、画面に入れない。作り直した SVG も、画像として読むだけにする（画像の中では、プログラムも外部の読み込みも動かない）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMFigure = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const LIMITS = Object.freeze({ bytes: 100 * 1024, elements: 1000, depth: 20, minEdge: 200, maxEdge: 2400, number: 10000, fontSize: 400, outEdge: 2560, loadMs: 10000 });
  const FONT = '"Yu Gothic UI","Meiryo","Hiragino Sans","Noto Sans CJK JP",sans-serif';

  // ---- 許した要素と属性 ------------------------------------------------------
  // 属性の型: x・y・r（長さ。% は図の幅・高さ・対角に対する割合）、size（0 以上の長さ）、num、color、paint（色か、図の中のグラデーションの参照）、points、path、dash、transform、ref（marker の参照）、[…]（決まった語）
  const PAINT = {
    fill: 'paint', stroke: 'paint', color: 'color', 'stroke-width': 'size', opacity: 'num', 'fill-opacity': 'num', 'stroke-opacity': 'num',
    'stroke-dasharray': 'dash', 'stroke-dashoffset': 'num', 'stroke-miterlimit': 'num',
    'stroke-linecap': ['butt', 'round', 'square'], 'stroke-linejoin': ['miter', 'round', 'bevel'], 'fill-rule': ['nonzero', 'evenodd'],
    'font-size': 'font', 'font-weight': 'weight', 'font-style': ['normal', 'italic', 'oblique'],
    'text-anchor': ['start', 'middle', 'end'], 'dominant-baseline': ['auto', 'middle', 'central', 'hanging', 'text-before-edge', 'text-after-edge', 'alphabetic'],
    'text-decoration': ['none', 'underline', 'line-through'], transform: 'transform',
  };
  const ENDS = { 'marker-start': 'ref', 'marker-end': 'ref' };
  const SHADE = { gradientUnits: ['objectBoundingBox', 'userSpaceOnUse'], gradientTransform: 'transform', spreadMethod: ['pad', 'reflect', 'repeat'], id: 'id' };
  const PLACE = { x: 'x', y: 'y', dx: 'x', dy: 'y' };
  const TAGS = {
    g: {}, defs: {}, text: PLACE, tspan: PLACE,
    rect: { x: 'x', y: 'y', width: 'w', height: 'h', rx: 'size', ry: 'size' },
    circle: { cx: 'x', cy: 'y', r: 'r' }, ellipse: { cx: 'x', cy: 'y', rx: 'w', ry: 'h' },
    line: { x1: 'x', y1: 'y', x2: 'x', y2: 'y', ...ENDS }, polyline: { points: 'points', ...ENDS }, polygon: { points: 'points', ...ENDS }, path: { d: 'path', ...ENDS },
    linearGradient: { x1: 'x', y1: 'y', x2: 'x', y2: 'y', ...SHADE }, radialGradient: { cx: 'x', cy: 'y', r: 'r', fx: 'x', fy: 'y', fr: 'r', ...SHADE },
    stop: { offset: 'num', 'stop-color': 'color', 'stop-opacity': 'num' },
    marker: { id: 'id', viewBox: 'box', refX: 'num', refY: 'num', markerWidth: 'size', markerHeight: 'size', orient: 'orient', markerUnits: ['strokeWidth', 'userSpaceOnUse'] },
  };
  // 落としても図が変わらない物（Claude に伝えない）
  const QUIET_TAGS = ['title', 'desc', 'metadata'];
  const QUIET_ATTR = /^(xmlns.*|xml:.*|font-family|version|class|role|id|preserveAspectRatio|display|visibility|shape-rendering|text-rendering|cursor|max-width|aria-.*|data-.*)$/;
  const GRADIENTS = ['linearGradient', 'radialGradient'];
  const SHAPES = ['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path'];
  // 色を読み取れない時の色。何も書かないと黒になり、上の文字が読めなくなるため
  const LOST = { shape: '#e5e7eb', line: '#334155', text: '#111827' };

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const NUM = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
  const LENGTH = new RegExp(`^(${NUM})(px|em|%|pt|rem)?$`);
  const ID = /^[\p{L}_][\p{L}\p{M}\p{N}_.-]{0,63}$/u;
  const URL_REF = /^url\(\s*(["']?)#([^"')\s]+)\1\s*\)/;
  const COLOR = /^(?:#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|[a-zA-Z]{3,24}|(?:rgb|hsl)a?\((?:[\d.,%\s/-]|deg){5,60}\))$/;
  const isColor = (v) => /^context-(fill|stroke)$/.test(v) || (COLOR.test(v) && (typeof CSS === 'undefined' || !CSS.supports || CSS.supports('color', v) || v === 'none'));
  const round = (n) => Math.round(n * 1000) / 1000;
  const sane = (n) => Number.isFinite(n) && Math.abs(n) <= LIMITS.number;
  const numbers = (v) => (v.match(new RegExp(NUM, 'g')) || []).map(Number);
  // 数だけの並び（区切りは空白とコンマ）。正しくない時は null
  function numberList(v) {
    if (!/^[\d\s,.eE+-]*$/.test(v)) return null;
    const list = numbers(v);
    return list.length && list.every(sane) ? list.map(round) : null;
  }
  function transformList(v) {
    const out = [];
    const rest = v.replace(/(translate|scale|rotate|skewX|skewY|matrix)\s*\(([^()]*)\)[\s,]*/g, (_, fn, args) => { out.push([fn, numberList(args)]); return ''; });
    const count = { translate: [1, 2], scale: [1, 2], rotate: [1, 3], skewX: [1], skewY: [1], matrix: [6] };
    return !rest.trim() && out.length && out.length <= 10 && out.every(([fn, a]) => a && count[fn].includes(a.length)) ? out : null;
  }
  // 属性の値を、決まった書き方に直す。許さない値は null
  function attrValue(type, raw, box) {
    const v = raw.trim();
    if (type !== 'path' && type !== 'points' && v.length > 500) return null;
    if (Array.isArray(type)) return type.includes(v) ? v : null;
    if (type === 'color') return v !== 'none' && isColor(v) ? v : null;
    if (type === 'paint') { const m = URL_REF.exec(v); return m ? (box.paints.has(m[2]) ? `url(#${m[2]})` : null) : isColor(v) ? v : null; }
    if (type === 'weight') return { bolder: 'bold', lighter: 'normal' }[v] || (/^(normal|bold|[1-9]00)$/.test(v) ? v : null);
    if (type === 'id') return ID.test(v) ? v : null;
    if (type === 'ref') { const m = URL_REF.exec(v); return v === 'none' ? v : m && m[0] === v && box.markers.has(m[2]) ? `url(#${m[2]})` : null; }
    if (type === 'points') { const l = numberList(v); return l && l.length % 2 === 0 ? l.join(' ') : null; }
    if (type === 'path') return /^\s*[Mm][MmLlHhVvCcSsQqTtAaZz\d\s,.eE+-]*$/.test(raw) && numbers(v).every(sane) ? v : null;
    if (type === 'dash') { const l = v === 'none' ? null : numberList(v); return v === 'none' ? v : l && l.length <= 20 && l.every((n) => n === 0 || n >= 0.5) && l.some((n) => n > 0) ? l.join(' ') : null; }
    if (type === 'transform') { const l = transformList(v); return l && l.map(([fn, a]) => `${fn}(${a.join(' ')})`).join(' '); }
    if (type === 'box') { const l = numberList(v); return l && l.length === 4 && l[2] > 0 && l[3] > 0 ? l.join(' ') : null; }
    if (type === 'orient' && /^auto(-start-reverse)?$/.test(v)) return v;
    const m = LENGTH.exec(v);
    if (!m) return null;
    const base = { x: box.w, w: box.w, y: box.h, h: box.h, r: Math.hypot(box.w, box.h) / Math.SQRT2, font: box.parent }[type];
    if (m[2] === '%' && base === undefined) return type === 'num' && sane(Number(m[1])) ? String(round(m[1] / 100)) : null;
    const n = Number(m[1]) * (m[2] === '%' ? base / 100 : m[2] === 'em' ? (type === 'font' ? box.parent : box.font) : m[2] === 'rem' ? box.rem : m[2] === 'pt' ? 4 / 3 : 1);
    if (!sane(n) || (['w', 'h', 'r', 'size'].includes(type) && n < 0)) return null;
    if (type === 'font' && (n < 1 || n > LIMITS.fontSize)) return null;
    return String(round(n));
  }

  const bad = (kind, message) => ({ ok: false, error: { kind, message } });
  function clean(source) {
    let text = typeof source === 'string' ? source.trim() : '';
    if (!text) return bad('format', 'svg がありません。<svg> から始まる文字で書いてください。');
    if (new TextEncoder().encode(text).length > LIMITS.bytes) return bad('size', `SVG が ${LIMITS.bytes / 1024}KB を超えています。要素を減らしてください。`);
    if (/<!\s*(doctype|entity)/i.test(text)) return bad('format', 'DOCTYPE と実体の宣言は使えません。<svg> から書いてください。');
    const head = text.search(/<svg[\s>]/);
    if (head >= 0 && !/\sxmlns\s*=/.test(text.slice(head, text.indexOf('>', head)))) text = `${text.slice(0, head + 4)} xmlns="${NS}"${text.slice(head + 4)}`;
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const broken = doc.getElementsByTagName('parsererror')[0];
    if (broken) return bad('format', `SVG を読み取れません: ${broken.textContent.replace(/\s+/g, ' ').trim().slice(0, 300)}`);
    const src = doc.documentElement;
    if (src.localName !== 'svg' || src.namespaceURI !== NS) return bad('format', '一番外の要素を <svg xmlns="http://www.w3.org/2000/svg"> にしてください。');
    const all = src.getElementsByTagName('*');
    if (all.length > LIMITS.elements) return bad('size', `要素が ${LIMITS.elements.toLocaleString('en-US')} 個を超えています。減らしてください。`);

    // 大きさ。width・height がない時と割合の時は、viewBox の大きさにする
    const px = (k) => { const m = LENGTH.exec((src.getAttribute(k) || '').trim()); return m && (!m[2] || m[2] === 'px') ? Number(m[1]) : 0; };
    const view = attrValue('box', src.getAttribute('viewBox') || '', {});
    const vb = view ? view.split(' ').map(Number) : null;
    let width = px('width');
    let height = px('height');
    if (vb && !(width && height)) {
      if (width) height = width * vb[3] / vb[2];
      else if (height) width = height * vb[2] / vb[3];
      else [, , width, height] = vb;
    }
    width = Math.round(width);
    height = Math.round(height);
    if (![width, height].every((n) => n >= LIMITS.minEdge && n <= LIMITS.maxEdge)) {
      return bad('size', `図の幅と高さは、${LIMITS.minEdge}〜${LIMITS.maxEdge.toLocaleString('en-US')} にしてください（今は 幅 ${width || 'なし'}・高さ ${height || 'なし'}）。`);
    }

    const dropped = new Set();
    const drop = (what) => { if (dropped.size < 20) dropped.add(what.slice(0, 80)); };
    // 要素の属性。style 属性の中身は、見た目の属性に限って加える（同じ名前なら style が優先。ブラウザと同じ）
    function attrsOf(el, list) {
      const rows = [...el.attributes].filter((a) => a.name !== 'style' || a.namespaceURI).map((a) => ({ key: a.name, label: a.name, value: a.value, type: !a.namespaceURI && has(list, a.name) ? list[a.name] : null }));
      for (const part of (el.getAttribute('style') || '').split(';')) {
        const at = part.indexOf(':');
        const key = part.slice(0, Math.max(0, at)).trim().toLowerCase();
        if (key) rows.push({ key, label: `style の ${key}`, value: part.slice(at + 1).replace(/!\s*important\s*$/i, ''), type: has(list, key) && (has(PAINT, key) || has(ENDS, key) || key.startsWith('stop-')) ? list[key] : null });
        else if (part.trim()) drop(`${el.localName} の style`);
      }
      return rows;
    }
    const styled = (el, key) => { const row = attrsOf(el, {}).filter((r) => r.key === key).pop(); return row ? row.value.trim() : ''; };
    const isHidden = (el) => styled(el, 'display') === 'none' || ['hidden', 'collapse'].includes(styled(el, 'visibility'));
    const DEFS = ['defs', 'marker', ...GRADIENTS, 'stop'];
    // 参照できる marker とグラデーションの id。隠した要素の中の物と、色のないグラデーションは使えない
    const idsOf = (tags) => new Set(tags.flatMap((tag) => [...src.getElementsByTagNameNS(NS, tag)]).filter((el) => {
      if (!ID.test(el.getAttribute('id') || '') || (GRADIENTS.includes(tag(el)) && ![...el.children].some((c) => tag(c) === 'stop'))) return false;
      for (let p = el.parentNode; p && p !== src; p = p.parentNode) if (!has(TAGS, tag(p)) || (!DEFS.includes(tag(p)) && isHidden(p))) return false;
      return true;
    }).map((el) => el.getAttribute('id')));
    const tag = (el) => (el.namespaceURI === NS ? el.localName : '');
    // style 要素で決めた色は使えない。色を決めている時だけ、色を書いていない物を「読み取れなかった」とする（字体だけの style 要素で、線が増えないように）
    const css = [...src.getElementsByTagNameNS(NS, 'style')].map((el) => el.textContent).join('\n');
    const sheet = { fill: /(^|[\s;{])fill\s*:/.test(css), stroke: /(^|[\s;{])stroke\s*:/.test(css) };
    const out = document.implementation.createDocument(NS, 'svg', null);
    let drawn = 0;
    let tooDeep = false;
    let recolored = false;
    const fontOf = (el, box) => Number(attrValue('font', styled(el, 'font-size'), Object.assign({}, box, { parent: box.font }))) || box.font;
    // 属性を写す。戻り値は、子に引き継ぐ色の状態（fill・stroke。set: 正しい色がある、lost: 色を読み取れなかった、空: 書いていない）
    function copyAttrs(from, to, list, box) {
      const state = { fill: box.fill, stroke: box.stroke };
      const lose = (k) => { if (has(state, k)) state[k] = 'lost'; };
      const name = from.localName;
      if (from.hasAttribute('class') && state.fill !== 'set') lose('fill');
      for (const r of attrsOf(from, list)) {
        const v = r.type ? attrValue(r.type, r.value, box) : null;
        if (v !== null) {
          to.setAttribute(r.key, v);
          if (has(state, r.key)) state[r.key] = 'set';
        } else {
          if (r.type && !to.hasAttribute(r.key)) lose(r.key);
          if (!QUIET_ATTR.test(r.key)) drop(`${name} の ${r.label}${r.type ? `="${r.value.trim().slice(0, 40)}"` : ''}`);
        }
      }
      const put = (k, v) => { if (!to.hasAttribute(k)) { to.setAttribute(k, v); recolored = true; } };
      if (SHAPES.includes(name)) {
        // 閉じていない線は塗らない（つなぎの線の内側が、塗りつぶされないように）
        const open = name === 'line' || name === 'polyline' || (name === 'path' && !/z\s*$/i.test(to.getAttribute('d') || ''));
        if (state.fill === 'lost' && name !== 'line') put('fill', open ? 'none' : LOST.shape);
        if (state.stroke === 'lost') put('stroke', LOST.line);
      } else if (name === 'text' || name === 'tspan') {
        if (state.fill === 'lost' && (name === 'text' || box.fill !== 'lost')) put('fill', LOST.text);
      } else if (name === 'stop' && !to.hasAttribute('stop-color') && (styled(from, 'stop-color') || from.hasAttribute('class'))) put('stop-color', LOST.shape);
      return state;
    }
    // from の中の許した要素を、作り直して to に入れる。at は今の場所 { text: 文字の中, marker: marker の中, shade: グラデーションの中, defs: 定義の中（そのままでは表示しない） }
    function walk(from, to, box, at, depth) {
      if (depth > LIMITS.depth) { tooDeep = true; return; }
      for (const n of from.childNodes) {
        if (n.nodeType === 3 || n.nodeType === 4) {
          if (at.text) to.appendChild(out.createTextNode(n.nodeValue));
          continue;
        }
        if (n.nodeType !== 1) continue; // コメントと処理命令
        const t = tag(n);
        const fits = has(TAGS, t) && (at.text ? t === 'tspan' : at.shade ? t === 'stop' : t !== 'tspan' && t !== 'stop') && !(t === 'marker' && at.marker); // 矢印の先に、さらに矢印の先は付けない
        if (!fits) {
          if (!QUIET_TAGS.includes(t)) drop(`${n.nodeName} 要素`);
          continue;
        }
        if (!DEFS.includes(t) && isHidden(n)) continue; // 隠した物は描かない
        const el = out.createElementNS(NS, t);
        const font = fontOf(n, box);
        const here = Object.assign({}, box, { parent: box.font, font });
        let list = GRADIENTS.includes(t) || t === 'stop' ? Object.assign({}, TAGS[t]) : Object.assign({}, PAINT, TAGS[t]);
        if (at.marker) for (const k of Object.keys(ENDS)) delete list[k];
        // グラデーションの位置は、図形に対する割合（0〜1 か %）。userSpaceOnUse の時だけ、図の中の位置
        if (GRADIENTS.includes(t) && n.getAttribute('gradientUnits') !== 'userSpaceOnUse') list = Object.fromEntries(Object.entries(list).map(([k, v]) => [k, ['x', 'y', 'r'].includes(v) ? 'num' : v]));
        Object.assign(here, copyAttrs(n, el, list, here));
        if (SHAPES.includes(t)) {
          for (const c of n.children) if (!QUIET_TAGS.includes(c.localName)) drop(`${c.nodeName} 要素`); // アニメーションなど
          if (!at.defs) drawn += 1;
        } else {
          walk(n, el, here, { text: t === 'text' || t === 'tspan', marker: at.marker || t === 'marker', shade: GRADIENTS.includes(t), defs: at.defs || DEFS.includes(t) }, depth + 1);
          if (t === 'text' && !at.defs && el.textContent.trim()) drawn += 1;
        }
        to.appendChild(el);
      }
    }
    const root = out.documentElement;
    const box = { w: vb ? vb[2] : width, h: vb ? vb[3] : height, parent: 16, font: 16, rem: 16, markers: idsOf(['marker']), paints: idsOf(GRADIENTS), fill: sheet.fill ? 'lost' : '', stroke: sheet.stroke ? 'lost' : '' };
    box.font = box.rem = fontOf(src, box);
    const rootList = Object.assign({}, PAINT);
    delete rootList.transform;
    Object.assign(box, copyAttrs(src, root, rootList, box));
    for (const k of ['width', 'height', 'viewBox', 'style の width', 'style の height']) dropped.delete(`svg の ${k}`);
    root.setAttribute('viewBox', view || `0 0 ${width} ${height}`);
    root.setAttribute('width', String(width));
    root.setAttribute('height', String(height));
    root.setAttribute('font-family', FONT);
    walk(src, root, box, {}, 1);
    if (tooDeep) return bad('size', `要素の入れ子が ${LIMITS.depth} 段を超えています。浅くしてください。`);
    if (!drawn) return bad('format', `図に描く物がありません。使える要素は ${Object.keys(TAGS).join('・')} です。${dropped.size ? `使えないため除いた物: ${[...dropped].join('、')}` : ''}`);
    return { ok: true, svg: new XMLSerializer().serializeToString(out), width, height, dropped: [...dropped], recolored };
  }

  // ---- 文字のはみ出し --------------------------------------------------------
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const at = (m, [x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const DEG = Math.PI / 180;
  function matrixOf(el, m) {
    for (const [fn, a] of transformList(el.getAttribute('transform') || '') || []) {
      const c = Math.cos(a[0] * DEG), s = Math.sin(a[0] * DEG);
      if (fn === 'translate') m = mul(m, [1, 0, 0, 1, a[0], a[1] || 0]);
      else if (fn === 'scale') m = mul(m, [a[0], 0, 0, a.length > 1 ? a[1] : a[0], 0, 0]);
      else if (fn === 'rotate') m = mul(mul(mul(m, [1, 0, 0, 1, a[1] || 0, a[2] || 0]), [c, s, -s, c, 0, 0]), [1, 0, 0, 1, -(a[1] || 0), -(a[2] || 0)]);
      else if (fn === 'matrix') m = mul(m, a);
      else m = mul(m, fn === 'skewX' ? [1, 0, Math.tan(a[0] * DEG), 1, 0, 0] : [1, Math.tan(a[0] * DEG), 0, 1, 0, 0]);
    }
    return m;
  }
  // path の形を、線の上の点の並びにする（画面には入れない。測れない画面では null）
  function pathPoints(d) {
    if (d.length > 5000) return null;
    const p = document.createElementNS(NS, 'path');
    if (typeof p.getTotalLength !== 'function') return null;
    p.setAttribute('d', d);
    const length = p.getTotalLength();
    return length > 0 ? Array.from({ length: 64 }, (_, i) => { const q = p.getPointAtLength(length * i / 64); return [q.x, q.y]; }) : null;
  }
  const num = (el, k) => Number(el.getAttribute(k)) || 0;
  // 囲む図形を、多角形の頂点にする（囲む図形でない時は null）
  function outlineOf(el, fill) {
    const tag = el.localName;
    if (tag === 'path') { const d = el.getAttribute('d') || ''; return fill !== 'none' || /z\s*$/i.test(d) ? pathPoints(d) : null; } // 塗りがなく閉じていない path は、つなぎの線
    if (tag === 'rect') { const x = num(el, 'x'), y = num(el, 'y'), w = num(el, 'width'), h = num(el, 'height'); return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]; }
    if (tag === 'circle' || tag === 'ellipse') {
      const rx = num(el, tag === 'circle' ? 'r' : 'rx'), ry = num(el, tag === 'circle' ? 'r' : 'ry');
      return Array.from({ length: 48 }, (_, i) => [num(el, 'cx') + rx * Math.cos(i * 7.5 * DEG), num(el, 'cy') + ry * Math.sin(i * 7.5 * DEG)]);
    }
    if (tag !== 'polygon') return null;
    const p = numberList(el.getAttribute('points') || '') || [];
    return Array.from({ length: p.length / 2 }, (_, i) => [p[i * 2], p[i * 2 + 1]]);
  }
  // 高さ y の所での、多角形の左端と右端（ない時は null）
  function spanAt(poly, y) {
    const xs = [];
    poly.forEach(([x1, y1], i) => { const [x2, y2] = poly[(i + 1) % poly.length]; if ((y1 <= y) !== (y2 <= y)) xs.push(x1 + (y - y1) / (y2 - y1) * (x2 - x1)); });
    return xs.length ? [Math.min(...xs), Math.max(...xs)] : null;
  }
  const areaOf = (p) => Math.abs(p.reduce((a, [x, y], i) => { const [x2, y2] = p[(i + 1) % p.length]; return a + x * y2 - x2 * y; }, 0)) / 2;
  const HEIGHT = { middle: [0.5, 0.5], central: [0.5, 0.5], hanging: [0, 0.95], 'text-before-edge': [0, 1], 'text-after-edge': [1, 0] }; // 基準の線から上と下（字の大きさに対する割合）
  // 1 つの text を、行（x か y を書いた tspan で始まる）に分ける
  function linesOf(textEl, style, measure) {
    const lines = [];
    let cur = null;
    const pen = { x: 0, y: 0 };
    const begin = (anchor) => { cur = { x: pen.x, text: '', width: 0, top: Infinity, bottom: -Infinity, anchor, size: 0 }; lines.push(cur); };
    (function walk(el, st, first) {
      const s = styleOf(el, st);
      if (first || el.hasAttribute('x') || el.hasAttribute('y')) {
        if (cur) pen.x = cur.x + cur.width;
        if (first || el.hasAttribute('x')) pen.x = num(el, 'x');
        if (first || el.hasAttribute('y')) pen.y = num(el, 'y');
        pen.x += num(el, 'dx');
        pen.y += num(el, 'dy');
        begin(s.anchor);
      } else { cur.width += num(el, 'dx'); pen.y += num(el, 'dy'); }
      for (const n of el.childNodes) {
        if (n.nodeType === 1) { walk(n, s, false); continue; }
        let t = n.nodeValue.replace(/\s+/g, ' ');
        if (!cur.text || cur.text.endsWith(' ')) t = t.replace(/^ /, '');
        if (!t) continue;
        const [up, down] = HEIGHT[s.baseline] || [0.85, 0.12];
        cur.text += t;
        cur.width += measure(t, s);
        cur.top = Math.min(cur.top, pen.y - up * s.size);
        cur.bottom = Math.max(cur.bottom, pen.y + down * s.size);
        cur.size = Math.max(cur.size, s.size);
      }
    })(textEl, style, true);
    return lines.filter((l) => l.text.trim()).map((l) => Object.assign(l, { left: l.x - l.width * ({ middle: 0.5, end: 1 }[l.anchor] || 0) }));
  }
  function styleOf(el, st) {
    const g = (k, v) => el.getAttribute(k) || v;
    return { size: Number(g('font-size', st.size)), weight: g('font-weight', st.weight), italic: g('font-style', st.italic), anchor: g('text-anchor', st.anchor), baseline: g('dominant-baseline', st.baseline), fill: g('fill', st.fill) };
  }
  let ruler = null;
  function measureText(t, s) {
    if (!ruler) ruler = document.createElement('canvas').getContext('2d');
    ruler.font = `${s.italic} ${s.weight} ${s.size}px ${FONT}`;
    return ruler.measureText(t).width;
  }
  function check(svg, measure = measureText) {
    const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    const [vx, vy, vw, vh] = numberList(root.getAttribute('viewBox'));
    const problems = [];
    const shapes = [];
    const say = (line, what) => { if (problems.length < 10) problems.push(`文字「${line.text.trim().slice(0, 30)}」が、${what}`); };
    function checkLine(line, m) {
      const right = line.left + line.width;
      const pts = [[line.left, line.top], [right, line.top], [right, line.bottom], [line.left, line.bottom]].map((p) => at(m, p));
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
      const slack = line.size * Math.hypot(m[0], m[1]) * 0.1;
      const over = [['左', vx - x1], ['右', x2 - vx - vw], ['上', vy - y1], ['下', y2 - vy - vh]].filter(([, d]) => d > slack);
      if (over.length) { say(line, `図の外に出ています（${over.map(([k, d]) => `${k}に ${Math.ceil(d)}`).join('・')}）。`); return; }
      if (Math.abs(m[1]) > 1e-6 || Math.abs(m[2]) > 1e-6) return; // 傾けた文字は、図の外に出ていないかだけを見る
      // 文字の始まり（中央そろえなら中央）を囲む、一番小さい図形
      const inner = Math.min(line.width, line.size) / 2;
      const px = line.anchor === 'middle' ? line.x : line.anchor === 'end' ? line.x - inner : line.x + inner;
      const [gx, gy] = at(m, [px, (line.top + line.bottom) / 2]);
      const around = shapes.filter((s) => { const w = spanAt(s.poly, gy); return w && w[0] < gx && gx < w[1]; }).sort((a, b) => a.area - b.area)[0];
      if (!around) return;
      const spans = [0.2, 0.5, 0.8].map((k) => spanAt(around.edge, y1 + (y2 - y1) * k)).filter(Boolean);
      const wide = Math.max(Math.max(...spans.map((s) => s[0])) - x1, x2 - Math.min(...spans.map((s) => s[1])));
      const top = Math.min(...around.edge.map((p) => p[1])), bottom = Math.max(...around.edge.map((p) => p[1]));
      if (wide > slack) say(line, `囲む図形から横に ${Math.ceil(wide)} はみ出しています。文字を短くするか、行を分けるか、図形を広げてください。`);
      else if (Math.max(top - y1, y2 - bottom) > slack) say(line, `囲む図形から縦に ${Math.ceil(Math.max(top - y1, y2 - bottom))} はみ出しています。`);
    }
    (function walk(el, m, st) {
      for (const c of el.children) {
        if (c.localName === 'defs' || c.localName === 'marker') continue;
        const cm = matrixOf(c, m);
        if (c.localName === 'g') walk(c, cm, styleOf(c, st));
        else if (c.localName === 'text') for (const line of linesOf(c, st, measure)) checkLine(line, cm);
        else { 
          const p = outlineOf(c, styleOf(c, st).fill);
          if (!p || p.length < 3) continue;
          const poly = p.map((q) => at(cm, q));
          const xs = poly.map((q) => q[0]), ys = poly.map((q) => q[1]);
          const box = [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)], [Math.min(...xs), Math.max(...ys)]];
          // path は、中にあるかを線の形で、はみ出しを外接する四角で調べる
          shapes.push({ poly, edge: c.localName === 'path' ? box : poly, area: areaOf(c.localName === 'path' ? box : poly) });
        }
      }
    })(root, [1, 0, 0, 1, 0, 0], styleOf(root, { size: 16, weight: 'normal', italic: 'normal', anchor: 'start', baseline: 'auto', fill: '' }));
    return problems;
  }

  // ---- 画像への変換 ----------------------------------------------------------
  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const timer = setTimeout(() => reject(new Error('時間内に読み込めませんでした')), LIMITS.loadMs);
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); reject(new Error('画像として読み込めませんでした')); };
      img.src = url;
    });
  }
  async function draw(svg, width, height, k) {
    const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    const cv = document.createElement('canvas');
    cv.width = Math.round(width * k);
    cv.height = Math.round(height * k);
    const ctx = cv.getContext('2d');
    if (!ctx) throw new Error('canvas を使えません');
    ctx.fillStyle = '#ffffff'; // 塗りのない所は白にする（暗い配色と印刷で読めるように）
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.drawImage(img, 0, 0, cv.width, cv.height);
    return { cv, ctx };
  }
  // 拡大と印刷で文字がぼやけないよう、2 倍の細かさで描く（長辺は 2560px まで）
  async function toPng(svg, width, height) {
    const { cv } = await draw(svg, width, height, Math.min(2, LIMITS.outEdge / Math.max(width, height)));
    return { dataUrl: cv.toDataURL('image/png'), imageWidth: cv.width, imageHeight: cv.height };
  }
  let checking = null;
  function available() {
    if (!checking) {
      checking = (async () => {
        if (typeof document === 'undefined' || !document.createElement('canvas').getContext('2d')) return false;
        const { ctx } = await draw(`<svg xmlns="${NS}" width="8" height="8"><rect width="8" height="8" fill="#ff0000"/></svg>`, 8, 8, 1);
        const d = ctx.getImageData(4, 4, 1, 1).data;
        return d[0] > 250 && d[1] < 5 && d[2] < 5;
      })().catch(() => false);
    }
    return checking;
  }
  async function make(source) {
    if (!await available()) return bad('start', 'この画面では図を作れません。');
    const c = clean(source);
    if (!c.ok) return c;
    try {
      return Object.assign(c, await toPng(c.svg, c.width, c.height), { problems: check(c.svg) });
    } catch (e) { return bad('render', `図を画像にできませんでした: ${e.message}`); }
  }
  function noteText(r) {
    const out = [];
    if (r.dropped && r.dropped.length) out.push(`使えないため、図から除いた物: ${r.dropped.join('、')}`);
    if (r.recolored) out.push('色を読み取れなかった物は、図形を薄い灰色、線と文字を濃い色で描きました。色は、style 要素と class ではなく、fill="#RRGGBB"・stroke="#RRGGBB" の属性で書いてください。');
    if (r.problems) out.push(...r.problems);
    return out.join('\n');
  }

  return { LIMITS, FONT, available, make, clean, check, toPng, noteText };
});
