// claude-figure.js — Claude が書いた図（SVG）を、許した物だけで作り直し、PNG の画像にする（CLMFigure）
//
// 仕様: docs/design-ai-editing.md 9.1
//   available()            この画面で図を画像にできるか（結果は、画面を閉じるまで覚える）
//   make(source)           無害化・読めない文字の直し・はみ出しの検査・画像への変換を順に行う。{ ok:true, svg, width, height, dataUrl, imageWidth, imageHeight, dropped, recolored, problems } か { ok:false, error }
//   clean(source)          許した要素と属性だけで作り直す。{ ok:true, svg, width, height, dropped, recolored } か { ok:false, error }
//                          recolored は、色を読み取れず、決めた色で描いた物がある時に true
//   readable(svg, w, h)    後ろの色と似ていてほとんど見えない文字を、読める色に直す。読みにくい文字は、説明だけを返す。{ svg, problems, poor（読みにくいまま残った文字） }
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
    'paint-order': ['normal', 'stroke', 'stroke fill'], 'text-decoration': ['none', 'underline', 'line-through'], transform: 'transform',
  };
  const ENDS = { 'marker-start': 'ref', 'marker-end': 'ref' };
  const SHADE = { gradientUnits: ['objectBoundingBox', 'userSpaceOnUse'], gradientTransform: 'transform', spreadMethod: ['pad', 'reflect', 'repeat'], id: 'shade' };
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
  // style の注釈（/* */）を除く
  function stripComments(css) {
    let out = '';
    let i = 0;
    for (let at = css.indexOf('/*'); at >= 0; at = css.indexOf('/*', i)) {
      out += css.slice(i, at);
      const end = css.indexOf('*/', at + 2);
      if (end < 0) return out;
      i = end + 2;
    }
    return out + css.slice(i);
  }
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
    const rest = v.replace(/(translate|scale|rotate|skew|matrix)([XY]?)\s*\(([^()]*)\)[\s,]*/g, (_, fn, axis, args) => {
      const a = numberList(args.replace(/(\d|\.)(px|deg)(?![\w%])/g, '$1')); // style の transform は、px と deg を付けて書く
      if (!a || (axis && a.length !== 1)) out.push([fn, null]);
      else if (axis && fn === 'translate') out.push([fn, axis === 'X' ? [a[0], 0] : [0, a[0]]]);
      else if (axis && fn === 'scale') out.push([fn, axis === 'X' ? [a[0], 1] : [1, a[0]]]);
      else out.push([fn + axis, a]);
      return '';
    });
    const count = { translate: [1, 2], scale: [1, 2], rotate: [1, 3], skewX: [1], skewY: [1], matrix: [6] };
    return !rest.trim() && out.length && out.length <= 10 && out.every(([fn, a]) => a && has(count, fn) && count[fn].includes(a.length)) ? out : null;
  }
  // 属性の値を、決まった書き方に直す。許さない値は null
  function attrValue(type, raw, box) {
    const v = raw.trim();
    if (type !== 'path' && type !== 'points' && v.length > 500) return null;
    if (Array.isArray(type)) return type.includes(v) ? v : null;
    if ((type === 'color' || type === 'paint') && /^(initial|unset|revert|revert-layer)$/i.test(v)) return null; // 黒になるため、読み取れない色とする
    if (type === 'color') return v !== 'none' && isColor(v) ? v : null;
    if (type === 'paint') {
      const m = URL_REF.exec(v);
      if (m && box.paints.has(m[2])) return `url(#${box.paints.get(m[2])})`;
      const c = v.replace(/^url\([^()]*\)/i, '').trim(); // 参照する物がない時は、後ろに書いた予備の色を使う
      return isColor(c) ? c : null;
    }
    if (type === 'weight') return { bolder: 'bold', lighter: 'normal' }[v] || (/^(normal|bold|[1-9]00)$/.test(v) ? v : null);
    if (type === 'id' || type === 'shade') return !ID.test(v) ? null : (type === 'shade' && box.paints.get(v)) || v;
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
  const tooBig = (text) => new TextEncoder().encode(text).length > LIMITS.bytes;
  const TOO_BIG = `SVG が ${LIMITS.bytes / 1024}KB を超えています。要素を減らしてください。`;
  function clean(source) {
    let text = typeof source === 'string' ? source.trim() : '';
    if (!text) return bad('format', 'svg がありません。<svg> から始まる文字で書いてください。');
    if (tooBig(text)) return bad('size', TOO_BIG);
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
      for (const part of stripComments(el.getAttribute('style') || '').split(';')) {
        const at = part.indexOf(':');
        const key = part.slice(0, Math.max(0, at)).trim().toLowerCase();
        const value = part.slice(at + 1).replace(/!\s*important\s*$/i, '').trim();
        const font = key === 'font' && value.length <= 500 ? fontParts(value) : null;
        if (font) for (const [k, v] of font) rows.push({ key: k, label: 'style の font', value: v, type: has(list, k) ? list[k] : null });
        else if (key) rows.push({ key, label: `style の ${key}`, value, type: has(list, key) && (has(PAINT, key) || has(ENDS, key) || key.startsWith('stop-')) ? list[key] : null });
        else if (part.trim()) drop(`${el.localName} の style`);
      }
      return rows;
    }
    // font の一括指定（例: bold 16px sans-serif）を、太さ・傾き・大きさに分ける。大きさがない時は null
    function fontParts(value) {
      const parts = [];
      for (const w of value.split(/\s+/)) {
        const size = w.split('/')[0];
        if (/^(italic|oblique)$/.test(w)) parts.push(['font-style', w]);
        else if (/^(bold|bolder|lighter|[1-9]00)$/.test(w)) parts.push(['font-weight', w]);
        else if (LENGTH.test(size)) return parts.concat([['font-size', size]]);
        else if (w !== 'normal' && w !== 'small-caps') return null;
      }
      return null;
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
    const css = stripComments([...src.getElementsByTagNameNS(NS, 'style')].map((el) => el.textContent).join('\n'));
    const sheet = { fill: /(^|[\s;{])fill\s*:/.test(css), stroke: /(^|[\s;{])stroke\s*:/.test(css) };
    const out = document.implementation.createDocument(NS, 'svg', null);
    let drawn = 0;
    let tooDeep = false;
    let recolored = false;
    const fontOf = (el, box) => Number(attrValue('font', styled(el, 'font-size'), Object.assign({}, box, { parent: box.font }))) || box.font;
    // 属性を写す。戻り値は、子に引き継ぐ色の状態（fill・stroke。set: 正しい色がある、lost: 色を読み取れなかった、class: class だけがある、空: 書いていない）と、線の色（line）
    function copyAttrs(from, to, list, box) {
      const state = { fill: box.fill, stroke: box.stroke, line: box.line };
      const lose = (k) => { if (k === 'fill' || k === 'stroke') state[k] = 'lost'; };
      const name = from.localName;
      if (from.hasAttribute('class') && !state.fill) state.fill = 'class'; // style 要素のない class。図形は黒のままにしない（文字は黒でよい）
      for (const r of attrsOf(from, list)) {
        if (r.value.trim() === 'inherit' && ['paint', 'font', 'weight'].includes(r.type)) continue; // 書かない時と同じ
        const v = r.type ? attrValue(r.type, r.value, box) : null;
        if (v !== null) {
          to.setAttribute(r.key, v);
          if (r.key === 'fill' || r.key === 'stroke') state[r.key] = 'set';
          if (r.key === 'stroke') state.line = v;
        } else {
          if (r.type && !to.hasAttribute(r.key)) lose(r.key);
          if (!QUIET_ATTR.test(r.key)) drop(`${name} の ${r.label}${r.type ? `="${r.value.trim().slice(0, 40)}"` : ''}`);
        }
      }
      const put = (k, v) => { if (!to.hasAttribute(k)) { to.setAttribute(k, v); recolored = true; } };
      if (SHAPES.includes(name)) {
        // 閉じていない線は塗らない（つなぎの線の内側が、塗りつぶされないように）
        const open = name === 'line' || name === 'polyline' || (name === 'path' && !/z\s*$/i.test(to.getAttribute('d') || ''));
        if ((state.fill === 'lost' || state.fill === 'class') && name !== 'line') put('fill', open ? 'none' : LOST.shape);
        if (state.stroke === 'lost') put('stroke', LOST.line);
      } else if (name === 'text' || name === 'tspan') {
        if (state.fill === 'lost' && (name === 'text' || box.fill !== 'lost')) put('fill', LOST.text);
      } else if (name === 'stop') put('stop-color', LOST.shape);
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
          if (/^url/.test(here.line || '') && isFlat(el)) flat.push([el, here.line.slice(5, -1)]);
        } else {
          walk(n, el, here, { text: t === 'text' || t === 'tspan', marker: at.marker || t === 'marker', shade: GRADIENTS.includes(t), defs: at.defs || DEFS.includes(t) }, depth + 1);
          if (t === 'text' && !at.defs && el.textContent.trim()) drawn += 1;
        }
        to.appendChild(el);
      }
    }
    // 水平・垂直の線に、図形に対する割合のグラデーションを付けると、線が消える。中ほどの色に置き換える
    const flat = [];
    function isFlat(el) {
      if (el.localName === 'line') return num(el, 'x1') === num(el, 'x2') || num(el, 'y1') === num(el, 'y2');
      const p = el.localName === 'path' ? flatten(el.getAttribute('d') || '') : el.localName === 'polyline' ? pairs(numberList(el.getAttribute('points') || '') || []) : [];
      const b = p.length ? boundsOf(p) : null;
      return !!b && (b[0] === b[2] || b[1] === b[3]);
    }
    function paintFlat() {
      const shades = new Map(GRADIENTS.flatMap((t) => [...out.getElementsByTagNameNS(NS, t)]).map((g) => [g.getAttribute('id'), g]));
      for (const [el, id] of flat) {
        const g = shades.get(id);
        if (g && g.children.length && g.getAttribute('gradientUnits') !== 'userSpaceOnUse') el.setAttribute('stroke', g.children[g.children.length >> 1].getAttribute('stop-color'));
      }
    }
    // marker とグラデーションの id が同じ時は、グラデーションの id を変える
    const markers = idsOf(['marker']);
    const paints = new Map([...idsOf(GRADIENTS)].map((id) => [id, id]));
    let no = 0;
    for (const id of paints.keys()) if (markers.has(id)) { do no += 1; while (markers.has(`g${no}`) || paints.has(`g${no}`)); paints.set(id, `g${no}`); }
    // 一番外の svg の背景の色（style の background・background-color）
    const back = attrsOf(src, {}).filter((a) => /^style の background(-color)?$/.test(a.label)).map((a) => a.value.trim()).pop() || '';
    const backColor = isColor(back) && !/^(none|transparent|inherit|initial|unset|revert)$/i.test(back) ? back : '';
    const root = out.documentElement;
    const box = { w: vb ? vb[2] : width, h: vb ? vb[3] : height, parent: 16, font: 16, rem: 16, markers, paints, fill: sheet.fill ? 'lost' : '', stroke: sheet.stroke ? 'lost' : '' };
    box.font = box.rem = fontOf(src, box);
    const rootList = Object.assign({}, PAINT);
    delete rootList.transform;
    Object.assign(box, copyAttrs(src, root, rootList, box));
    for (const k of ['width', 'height', 'viewBox', 'style の width', 'style の height']) dropped.delete(`svg の ${k}`);
    root.setAttribute('viewBox', view || `0 0 ${width} ${height}`);
    root.setAttribute('width', String(width));
    root.setAttribute('height', String(height));
    root.setAttribute('font-family', FONT);
    if (backColor || /^(none|transparent)$/.test(back)) for (const k of ['background', 'background-color']) dropped.delete(`svg の style の ${k}`);
    if (backColor) {
      const [x, y] = vb || [0, 0];
      const k = Math.min(width / box.w, height / box.h);
      const w = width / k, h = height / k; // viewBox と図の縦横の比が違う時も、図の全体を塗る
      const rect = out.createElementNS(NS, 'rect');
      for (const [n, v] of [['x', x - (w - box.w) / 2], ['y', y - (h - box.h) / 2], ['width', w], ['height', h]]) rect.setAttribute(n, String(round(v)));
      rect.setAttribute('fill', backColor);
      rect.setAttribute('stroke', 'none');
      root.appendChild(rect);
    }
    walk(src, root, box, {}, 1);
    paintFlat();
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
  // path の形を、線の上の点の並びにする。曲線は 6 点、円弧は 8 点に分ける（入力の長さに比例する時間で終わる）
  function flatten(d) {
    const out = [];
    const NUMBER = new RegExp(`[\\s,]*(${NUM})`, 'y'), FLAG = /[\s,]*([01])/y, COMMAND = /[\s,]*([a-zA-Z])/y;
    let i = 0;
    const read = (re) => { re.lastIndex = i; const m = re.exec(d); if (m) i = re.lastIndex; return m ? m[1] : null; };
    let cmd = '', x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, before = '';
    const go = (a, b) => { x = a; y = b; out.push([x, y]); };
    const curve = (p) => { // p は制御点の並び（始点を含む）
      for (let k = 1; k <= 6; k++) {
        const t = k / 6;
        let q = p;
        while (q.length > 1) q = q.slice(1).map((b, n) => [q[n][0] + (b[0] - q[n][0]) * t, q[n][1] + (b[1] - q[n][1]) * t]);
        out.push(q[0]);
      }
      [cx, cy] = p[p.length - 2];
      [x, y] = p[p.length - 1];
    };
    for (;;) {
      const next = read(COMMAND);
      if (next) cmd = next;
      else if (!cmd || /z/i.test(cmd)) break;
      else if (cmd === 'M') cmd = 'L';
      else if (cmd === 'm') cmd = 'l';
      const up = cmd.toUpperCase();
      if (up === 'Z') { go(sx, sy); before = up; continue; }
      const count = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 }[up];
      const a = [];
      while (a.length < count) { const v = read(up === 'A' && (a.length === 3 || a.length === 4) ? FLAG : NUMBER); if (v === null) return out; a.push(Number(v)); }
      const rel = cmd !== up;
      const pt = (k) => [a[k] + (rel ? x : 0), a[k + 1] + (rel ? y : 0)];
      if (up === 'M') { go(...pt(0)); sx = x; sy = y; } else if (up === 'L') go(...pt(0));
      else if (up === 'H') go(a[0] + (rel ? x : 0), y);
      else if (up === 'V') go(x, a[0] + (rel ? y : 0));
      else if (up === 'C') curve([[x, y], pt(0), pt(2), pt(4)]);
      else if (up === 'S') curve([[x, y], /[CS]/.test(before) ? [2 * x - cx, 2 * y - cy] : [x, y], pt(0), pt(2)]);
      else if (up === 'Q') curve([[x, y], pt(0), pt(2)]);
      else if (up === 'T') curve([[x, y], /[QT]/.test(before) ? [2 * x - cx, 2 * y - cy] : [x, y], pt(0)]);
      else arc(a, pt(5));
      before = up;
    }
    // 円弧。両端の点から中心を求める（SVG の仕様の計算）
    function arc([rx, ry, turn, large, sweep], [ex, ey]) {
      rx = Math.abs(rx);
      ry = Math.abs(ry);
      if (!rx || !ry || (x === ex && y === ey)) { go(ex, ey); return; }
      const c = Math.cos(turn * DEG), n = Math.sin(turn * DEG);
      const dx = (x - ex) / 2, dy = (y - ey) / 2;
      const px = c * dx + n * dy, py = c * dy - n * dx;
      const grow = Math.max(1, Math.hypot(px / rx, py / ry));
      rx *= grow;
      ry *= grow;
      const q = (rx * py) ** 2 + (ry * px) ** 2;
      const f = Math.sqrt(Math.max(0, ((rx * ry) ** 2 - q) / q)) * (large === sweep ? -1 : 1);
      const ox = f * rx * py / ry, oy = -f * ry * px / rx;
      const mx = c * ox - n * oy + (x + ex) / 2, my = n * ox + c * oy + (y + ey) / 2;
      const from = Math.atan2((py - oy) / ry, (px - ox) / rx);
      let sum = Math.atan2((-py - oy) / ry, (-px - ox) / rx) - from;
      if (sweep && sum < 0) sum += 2 * Math.PI;
      if (!sweep && sum > 0) sum -= 2 * Math.PI;
      for (let k = 1; k < 8; k++) { const t = from + sum * k / 8, u = rx * Math.cos(t), v = ry * Math.sin(t); out.push([mx + c * u - n * v, my + n * u + c * v]); }
      go(ex, ey);
    }
    return out;
  }
  function boundsOf(p) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of p) { if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; }
    return b;
  }
  const pairs = (p) => Array.from({ length: p.length >> 1 }, (_, i) => [p[i * 2], p[i * 2 + 1]]);
  const num = (el, k) => Number(el.getAttribute(k)) || 0;
  // 囲む図形を、多角形の頂点にする（囲む図形でない時は null）
  function outlineOf(el, fill) {
    const tag = el.localName;
    if (tag === 'path') { const d = el.getAttribute('d') || ''; return fill !== 'none' || /z\s*$/i.test(d) ? flatten(d) : null; } // 塗りがなく閉じていない path は、つなぎの線
    if (tag === 'rect') { const x = num(el, 'x'), y = num(el, 'y'), w = num(el, 'width'), h = num(el, 'height'); return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]; }
    if (tag === 'circle' || tag === 'ellipse') {
      const rx = num(el, tag === 'circle' ? 'r' : 'rx'), ry = num(el, tag === 'circle' ? 'r' : 'ry');
      return Array.from({ length: 48 }, (_, i) => [num(el, 'cx') + rx * Math.cos(i * 7.5 * DEG), num(el, 'cy') + ry * Math.sin(i * 7.5 * DEG)]);
    }
    if (tag !== 'polygon') return null;
    return pairs(numberList(el.getAttribute('points') || '') || []);
  }
  // 高さ y の所での、多角形の左端と右端（ない時は null）
  function spanAt(poly, y) {
    let left = Infinity, right = -Infinity;
    for (let i = 0, k = poly.length - 1; i < poly.length; k = i, i += 1) {
      const a = poly[k], b = poly[i];
      if ((a[1] <= y) === (b[1] <= y)) continue;
      const x = a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]);
      if (x < left) left = x;
      if (x > right) right = x;
    }
    return right >= left ? [left, right] : null;
  }
  const areaOf = (p) => Math.abs(p.reduce((a, [x, y], i) => { const [x2, y2] = p[(i + 1) % p.length]; return a + x * y2 - x2 * y; }, 0)) / 2;
  const HEIGHT = { middle: [0.5, 0.5], central: [0.5, 0.5], hanging: [0, 0.95], 'text-before-edge': [0, 1], 'text-after-edge': [1, 0] }; // 基準の線から上と下（字の大きさに対する割合）
  // 1 つの text を、行（x か y を書いた tspan で始まる）に分ける
  function linesOf(textEl, style, measure) {
    const lines = [];
    let cur = null;
    const pen = { x: 0, y: 0 };
    const begin = (anchor) => { cur = { x: pen.x, text: '', width: 0, runs: [], top: Infinity, bottom: -Infinity, anchor, size: 0 }; lines.push(cur); };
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
        const w = measure(t, s);
        if (t.trim()) cur.runs.push({ el, text: t, from: cur.width, width: w, top: pen.y - up * s.size, bottom: pen.y + down * s.size, style: s });
        cur.text += t;
        cur.width += w;
        cur.top = Math.min(cur.top, pen.y - up * s.size);
        cur.bottom = Math.max(cur.bottom, pen.y + down * s.size);
        cur.size = Math.max(cur.size, s.size);
      }
    })(textEl, style, true);
    return lines.filter((l) => l.text.trim()).map((l) => Object.assign(l, { left: l.x - l.width * ({ middle: 0.5, end: 1 }[l.anchor] || 0) }));
  }
  function styleOf(el, st) {
    const g = (k, v) => el.getAttribute(k) || v;
    return { size: Number(g('font-size', st.size)), weight: g('font-weight', st.weight), italic: g('font-style', st.italic), anchor: g('text-anchor', st.anchor), baseline: g('dominant-baseline', st.baseline), fill: g('fill', st.fill), stroke: g('stroke', st.stroke) };
  }
  let ruler = null;
  function measureText(t, s) {
    if (!ruler) ruler = document.createElement('canvas').getContext('2d');
    // 字体の切り替えは遅いため、大きさは 100px で測り、割合で求める
    const font = `${s.italic} ${s.weight} 100px ${FONT}`;
    if (ruler.name !== font) { ruler.name = font; ruler.font = font; }
    return ruler.measureText(t).width * s.size / 100;
  }
  const START = { size: 16, weight: 'normal', italic: 'normal', anchor: 'start', baseline: 'auto', fill: '', stroke: '' };
  // 図の中の図形と文字の行を、描く順に渡す
  function eachItem(root, onShape, onText) {
    (function walk(el, m, st) {
      for (const c of el.children) {
        if (c.localName === 'defs' || c.localName === 'marker') continue;
        const cm = matrixOf(c, m);
        if (c.localName === 'g') walk(c, cm, styleOf(c, st));
        else if (c.localName === 'text') onText(c, cm, st);
        else if (onShape) onShape(c, cm, st);
      }
    })(root, [1, 0, 0, 1, 0, 0], styleOf(root, START));
  }
  function check(svg, measure = measureText) {
    const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    if (!root.getElementsByTagName('text').length) return [];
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
      const holds = (s) => { const w = spanAt(s.poly, gy); return w && w[0] < gx && gx < w[1]; };
      let around = null;
      for (const s of shapes) if (s.box[0] < gx && gx < s.box[2] && s.box[1] <= gy && gy <= s.box[3] && (!around || s.area < around.area) && holds(s)) around = s;
      if (!around) return;
      const spans = [0.2, 0.5, 0.8].map((k) => spanAt(around.edge, y1 + (y2 - y1) * k)).filter(Boolean);
      const wide = Math.max(Math.max(...spans.map((s) => s[0])) - x1, x2 - Math.min(...spans.map((s) => s[1])));
      const top = Math.min(...around.edge.map((p) => p[1])), bottom = Math.max(...around.edge.map((p) => p[1]));
      if (wide > slack) say(line, `囲む図形から横に ${Math.ceil(wide)} はみ出しています。文字を短くするか、行を分けるか、図形を広げてください。`);
      else if (Math.max(top - y1, y2 - bottom) > slack) say(line, `囲む図形から縦に ${Math.ceil(Math.max(top - y1, y2 - bottom))} はみ出しています。`);
    }
    eachItem(root, (c, m, st) => {
      const p = outlineOf(c, styleOf(c, st).fill);
      if (!p || p.length < 3) return;
      const all = p.map((q) => at(m, q));
      const box = boundsOf(all);
      const step = Math.ceil(all.length / 200); // 点が多い図形は、間引いて調べる
      const poly = step > 1 ? all.filter((_, i) => i % step === 0) : all;
      const square = [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]];
      // 曲線のある path（円柱・角の丸い箱など）は、中にあるかを線の形で、はみ出しを外接する四角で調べる
      const edge = c.localName === 'path' && /[csqta]/i.test(c.getAttribute('d')) ? square : poly;
      shapes.push({ poly, box, edge, area: areaOf(edge) });
    }, (c, m, st) => { for (const line of linesOf(c, st, measure)) checkLine(line, m); });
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
  async function draw(svg, width, height, k, options) {
    const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    const cv = document.createElement('canvas');
    cv.width = Math.round(width * k);
    cv.height = Math.round(height * k);
    const ctx = cv.getContext('2d', options);
    if (!ctx) throw new Error('canvas を使えません');
    ctx.fillStyle = '#ffffff'; // 塗りのない所は白にする（暗い配色と印刷で読めるように）
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.drawImage(img, 0, 0, cv.width, cv.height);
    return { cv, ctx };
  }
  // 拡大と印刷で文字がぼやけないよう、2 倍の細かさで描く（長辺は 2560px まで）
  async function toPng(svg, width, height) {
    const { cv } = await draw(svg, width, height, Math.min(2, LIMITS.outEdge / Math.max(width, height)));
    const dataUrl = cv.toDataURL('image/png');
    if (!/^data:image\/[^,]*,./.test(dataUrl)) throw new Error('中身のない画像になりました'); // 大きすぎる時など
    return { dataUrl, imageWidth: cv.width, imageHeight: cv.height };
  }
  // ---- 読めない文字の直し ----------------------------------------------------
  // どの書き方でも同じように確かめるため、実際に描いた画像で、文字の色と後ろの色を比べる。
  // 直すのは、ほとんど見えない文字だけにする。色分けの色と、わざと薄くした大きい文字（透かし・背景の番号）は変えず、Claude に知らせる
  const CONTRAST = 2.5; // 文字と後ろの色の明るさの比が、これより小さい時は読みにくいとする
  const HIDDEN = 1.5; // これより小さい時は、ほとんど見えないとする
  const NEAR_BLACK = 0.03; // 明るさがこれより小さい文字は、色分けではないため、CONTRAST より小さければ直す
  const BIG = 48; // 透かしとみなす、文字の大きさの下限
  const INVISIBLE = 1.03; // 文字のどこを見てもこれより小さい時は、まったく見えないとする
  const LAYERS = 3; // 重なる文字を分けて調べる層の数の上限
  const NOTE = { // 変えずに知らせる文字の説明
    pale: '後ろの色との明るさの差が小さく、読みにくい可能性があります。必要な時は、文字か後ろの色を変えてください。',
    big: '大きい文字で、後ろの色と似ているか、図形に隠れています。透かしや背景の番号の時は、このままで構いません。読ませる文字の時は、場所か色を変えてください。',
    kept: 'ほかの図形に隠れているか、後ろの色と似ていて読めませんが、直すと重なるほかの文字が読みにくくなるため、変えていません。文字の場所を変えてください。',
  };
  const UNREAD = 'まだ読めません。文字の場所を変えるか、重なる図形を減らしてください。';
  const LINEAR = Array.from({ length: 256 }, (_, v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  const light = (r, g, b) => 0.2126 * LINEAR[r] + 0.7152 * LINEAR[g] + 0.0722 * LINEAR[b];
  const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const DARK = light(0x11, 0x18, 0x27);
  const LOST_SHAPE = light(...[1, 3, 5].map((i) => parseInt(LOST.shape.slice(i, i + 2), 16)));
  const pickAt = (list, part = 0.5) => list.sort((a, b) => a - b)[Math.floor(list.length * part)];
  const textsIn = (root) => [...root.getElementsByTagName('text')];
  const parseSvg = (t) => new DOMParser().parseFromString(t, 'image/svg+xml').documentElement;
  const svgText = (el) => new XMLSerializer().serializeToString(el);
  // keep が true の文字（text 要素。番号は図の中の順）だけを残した図
  function keepTexts(source, keep) {
    const x = source.cloneNode(true);
    textsIn(x).forEach((el, i) => { if (!keep(i)) el.remove(); });
    return x;
  }
  // 文字だけを黒で描いた図（文字のある点と、その濃さが分かる）
  function inkOnly(x) {
    for (const el of [x, ...x.getElementsByTagName('*')]) {
      if (el !== x && !['g', 'text', 'tspan'].includes(el.localName)) { el.remove(); continue; }
      for (const a of ['opacity', 'fill-opacity', 'stroke', 'fill']) el.removeAttribute(a);
    }
    return x;
  }
  // 1 つの文字の続き（同じ要素の中の、同じ行の文字）を、1 字くらいの幅のます目に分け、いちばん読みにくいます目の明るさの比を返す。
  //   now: 今の色、dark: 黒にした時、white: 白にした時、color: 文字の明るさ、back: 後ろの色の明るさ、best: いちばん読みやすいます目の比。文字が見つからない時は null
  //   shown: 文字のある図、behind: その文字がない図、mask: その文字だけを黒で描いた図。part: 点を比の小さい順に並べた時に、どの位置の点で比べるか
  function contrastOf(r, { shown, behind, mask, cells, points, part = 0.5 }) {
    const W = shown.width, H = shown.height;
    // 縁取りを付けた文字は、後ろの色ではなく縁取りと比べる。文字の色がそのまま見えていれば読める
    const fill = r.el.getAttribute('fill');
    const edge = r.el.getAttribute('paint-order') === 'stroke' && r.el.hasAttribute('stroke') && [LOST.text, '#ffffff'].includes(fill)
      ? (fill === '#ffffff' ? { text: 1, line: [0x11, 0x18, 0x27] } : { text: DARK, line: [255, 255, 255] }) : null;
    const worst = { now: Infinity, dark: Infinity, white: Infinity, color: 0, back: 0, best: 0 };
    for (let c = 0; c < cells; c++) {
      const b = boxIn(r, c / cells, (c + 1) / cells);
      const l = Math.max(0, Math.floor(b[0])), t = Math.max(0, Math.floor(b[1])), e = Math.min(W, Math.ceil(b[2])), d = Math.min(H, Math.ceil(b[3]));
      if (!(e > l && d > t)) continue;
      const step = Math.max(1, Math.floor(Math.sqrt((e - l) * (d - t) / points)));
      const now = [], dark = [], white = [], colors = [], backs = [];
      for (let y = t; y < d; y += step) {
        for (let x = l; x < e; x += step) {
          const i = (y * W + x) * 4;
          if (Math.max(mask.data[i], mask.data[i + 1], mask.data[i + 2]) > 153) continue; // 文字が 4 割より薄い点は使わない
          // 線の端の、後ろの色と混ざった点から、文字の色を求める
          const rgb = [0, 1, 2].map((q) => { const B = edge ? edge.line[q] : behind.data[i + q]; return Math.max(0, Math.min(255, Math.round(B + (shown.data[i + q] - B) * 255 / (255 - mask.data[i + q])))); });
          const color = light(...rgb);
          const B = light(behind.data[i], behind.data[i + 1], behind.data[i + 2]);
          now.push(!edge ? ratio(color, B) : ratio(color, edge.text) < 1.3 ? 21 : 1);
          dark.push(ratio(DARK, B));
          white.push(ratio(1, B));
          colors.push(color);
          backs.push(B);
        }
      }
      if (now.length < 3) continue;
      const value = pickAt(now, part);
      if (value < worst.now) Object.assign(worst, { now: value, color: pickAt(colors), back: pickAt(backs) });
      worst.best = Math.max(worst.best, value);
      worst.dark = Math.min(worst.dark, pickAt(dark));
      worst.white = Math.min(worst.white, pickAt(white));
    }
    return worst.now === Infinity ? null : worst;
  }
  // 画像の中の、文字の続きの from〜to（0〜1）の範囲
  function boxIn(r, from = 0, to = 1) {
    const [x1, x2] = [r.left + r.width * from, r.left + r.width * to];
    return boundsOf([[x1, r.top], [x2, r.top], [x2, r.bottom], [x1, r.bottom]].map((p) => at(r.m, p)));
  }
  const touches = (a, b) => a.textNo !== b.textNo && a.box[0] < b.box[2] && b.box[0] < a.box[2] && a.box[1] < b.box[3] && b.box[1] < a.box[3];
  // 図の中の文字の続き。layer: 重なる文字の下から何番目か。size: 図の中での大きさ
  function runsIn(root, W, H, k) {
    const [vx, vy, vw, vh] = numberList(root.getAttribute('viewBox'));
    const s = Math.min(W / vw, H / vh);
    const view = [s, 0, 0, s, (W - vw * s) / 2 - vx * s, (H - vh * s) / 2 - vy * s];
    const order = new Map(textsIn(root).map((el, i) => [el, i]));
    const runs = [];
    const layers = [];
    eachItem(root, null, (textEl, m, st) => {
      const textNo = order.get(textEl);
      const mine = linesOf(textEl, st, measureText).flatMap((line) => line.runs.map((r) => Object.assign(r, { textEl, textNo, left: line.left + r.from, m: mul(view, m) })));
      for (const r of mine) Object.assign(r, { box: boxIn(r), size: r.style.size * Math.sqrt(Math.abs(r.m[0] * r.m[3] - r.m[1] * r.m[2])) / k });
      layers[textNo] = 0;
      for (const o of runs) if (layers[textNo] < LAYERS - 1 && layers[o.textNo] >= layers[textNo] && mine.some((r) => touches(r, o))) layers[textNo] = Math.min(LAYERS - 1, layers[o.textNo] + 1);
      for (const r of mine) runs.push(Object.assign(r, { no: runs.length, layer: layers[textNo] }));
    });
    return { runs, layers };
  }
  // 文字の不透明度（親の要素の分も掛ける）
  function opacityOf(r) {
    let opacity = 1;
    for (let el = r.el; el && el.getAttribute; el = el.parentNode) opacity *= Number(el.getAttribute('opacity') || 1);
    const fill = r.el.closest('[fill-opacity]');
    return opacity * Number((fill && fill.getAttribute('fill-opacity')) || 1);
  }
  // 透かしや背景の番号のように、わざと薄くした大きい文字か
  function isBackdrop(r, runs, w) {
    if (r.size < BIG || w.best < INVISIBLE) return false;
    const opacity = opacityOf(r);
    // 後ろの色より黒い、濃い色の題と、色を読み取れなかった図形の上の題は、わざと薄くした物ではない
    if (opacity >= 0.5 && ((w.color < NEAR_BLACK && w.color < w.back) || Math.abs(w.back - LOST_SHAPE) < 0.002)) return false;
    const others = runs.map((x) => x.size).filter((x) => Math.abs(x - r.size) > r.size * 0.1).sort((a, b) => a - b);
    if (others.length && r.size >= others[others.length >> 1] * 3) return true;
    return runs.every((x) => x.size <= r.size * 1.01) && opacity < 0.5;
  }
  // 影や縁取りのために、同じ文字を少しだけずらして重ねた時の、下の文字か
  const isShadow = (r, runs) => runs.some((o) => o.textNo > r.textNo && o.text.trim() === r.text.trim() && [0, 1, 2, 3].every((i) => Math.abs(o.box[i] - r.box[i]) < (r.box[3] - r.box[1]) / 2));
  // 文字の色を、読める色にする。同じ色を引き継ぐ中の tspan の色は変えずに、この要素の文字だけを変える
  function recolor(r, w) {
    const el = r.el;
    for (const c of el.children) if (!c.hasAttribute('fill')) c.setAttribute('fill', r.style.fill || '#000000');
    const dark = w.dark >= w.white;
    el.setAttribute('fill', dark ? LOST.text : '#ffffff');
    el.setAttribute('fill-opacity', '1');
    el.removeAttribute('opacity');
    if (Math.max(w.dark, w.white) >= CONTRAST) {
      if (r.style.stroke && r.style.stroke !== 'none') el.setAttribute('stroke', 'none');
      return `文字の色を${dark ? '黒' : '白'}にしました`;
    }
    // 明るい所と暗い所にまたがる文字は、縁取りを付ける
    for (const [a, v] of [['stroke', dark ? '#ffffff' : LOST.text], ['stroke-width', String(round(r.style.size / 5))], ['stroke-linejoin', 'round'], ['stroke-opacity', '1'], ['paint-order', 'stroke']]) el.setAttribute(a, v);
    return `文字の色を${dark ? '黒' : '白'}にし、縁取りを付けました`;
  }
  // ほかの図形の下に隠れた文字と、親の要素が薄い文字は、図の一番手前に移す
  function raise(root, el) {
    const chain = [];
    for (let p = el.parentNode; p !== root; p = p.parentNode) chain.push(p);
    if (root.getElementsByTagName('*').length + chain.length > LIMITS.elements) return;
    root.appendChild(chain.reduce((node, p) => { const g = p.cloneNode(false); g.removeAttribute('opacity'); g.appendChild(node); return g; }, el));
  }
  const nameOf = (r) => `「${r.text.trim().slice(0, 30)}」`;
  function messagesOf(done, told) {
    const all = [...done].map(([r, why]) => `文字${nameOf(r)}が、${why}`);
    return (all.length > 6 ? all.slice(0, 5).concat(`ほかに ${all.length - 5} か所の文字も、読めるように直しました。`) : all)
      .concat(Object.entries(told).filter(([, rs]) => rs.length).map(([k, rs]) => `文字${rs.slice(0, 5).map(nameOf).join('')}${rs.length > 5 ? `など ${rs.length} か所` : ''}は、${NOTE[k]}`));
  }
  async function readable(svg, width, height) {
    const source = parseSvg(svg);
    if (!textsIn(source).length) return { svg, problems: [], poor: [] };
    const k = Math.min(2, 1280 / Math.max(width, height));
    const paint = async (x) => { const { cv, ctx } = await draw(svgText(x), width, height, k, { willReadFrequently: true }); return ctx.getImageData(0, 0, cv.width, cv.height); };
    const plain = await paint(keepTexts(source, () => false));
    const { runs: found, layers } = runsIn(source, plain.width, plain.height, k);
    // 重なる文字は、下の文字を後ろの色とみなす。upTo[n]: n 番目の層までの文字を描いた図、masks[n]: n 番目の層の文字だけを黒で描いた図
    const top = Math.max(...layers);
    const levels = Array.from({ length: top + 1 }, (_, n) => n);
    const [upTo, masks] = await Promise.all([levels.map((n) => paint(n === top ? source : keepTexts(source, (i) => layers[i] <= n))), levels.map((n) => paint(inkOnly(keepTexts(source, (i) => layers[i] === n))))].map((x) => Promise.all(x)));
    const most = Math.max(1, Math.min(40, Math.floor(4000 / found.length)));
    const cellsOf = (r) => Math.max(1, Math.min(most, Math.ceil(r.width / r.style.size)));
    const points = Math.max(150, Math.min(900, 600000 / found.reduce((n, r) => n + cellsOf(r), 1))); // 1 つのます目で調べる点の数
    const measure = (r, shown, more) => contrastOf(r, Object.assign({ shown, behind: r.layer ? upTo[r.layer - 1] : plain, mask: masks[r.layer], cells: cellsOf(r), points }, more));

    // 直す文字と、知らせるだけの文字に分ける
    const told = { pale: [], big: [], kept: [] };
    const bad = [];
    for (const r of found) {
      const w = measure(r, upTo[r.layer]);
      if (!w || w.now >= CONTRAST || isShadow(r, found)) continue;
      if (isBackdrop(r, found, w)) told.big.push(r);
      else if (w.now >= HIDDEN && w.color >= NEAR_BLACK) told.pale.push(r);
      else bad.push([r.no, w]);
    }

    // skip の番号の文字のほかを直す。直した文字に重なるほかの文字が、前より読みにくくなった時は、原因の文字の番号を harm に返す
    async function fix(skip) {
      const root = source.cloneNode(true);
      const { runs } = runsIn(root, plain.width, plain.height, k);
      const texts = textsIn(root);
      const fixes = bad.filter(([no]) => !skip.has(no)).map(([no, w]) => [runs[no], w]);
      const done = new Map(fixes.map(([r, w]) => [r, `後ろの色と似ていて読めないため、${recolor(r, w)}。`]));
      const poor = (shown) => fixes.map(([r]) => [r, measure(r, shown)]).filter(([, w]) => w && w.now < CONTRAST);
      let shown = await paint(root);
      let left = poor(shown);
      if (left.length) {
        for (const el of new Set(left.map(([r]) => r.textEl))) raise(root, el);
        for (const [r, w] of left) { recolor(r, w); done.set(r, 'ほかの図形に隠れていたか、薄くて読めないため、図の一番手前に移しました。'); }
        shown = await paint(root);
        left = poor(shown);
        for (const [r] of left) done.set(r, UNREAD);
      }
      const changed = fixes.map(([r]) => r);
      const near = runs.filter((o) => !changed.includes(o) && changed.some((r) => touches(r, o)));
      const culprits = (list) => changed.filter((r) => list.some((o) => touches(r, o))).map((r) => r.no);
      if (!near.length) return { root, done, harm: [], all: [] };
      const nos = new Set(near.map((o) => o.textNo));
      const now = textsIn(root).map((el) => texts.indexOf(el)); // 手前に移した文字は、図の中の順が変わっている
      const [was, is, mask] = await Promise.all([keepTexts(source, (i) => !nos.has(i)), keepTexts(root, (i) => !nos.has(now[i])), inkOnly(keepTexts(source, (i) => nos.has(i)))].map(paint));
      const harm = culprits(near.filter((o) => {
        const [a, b] = [measure(o, upTo[top], { behind: was, mask, part: 0.2 }), measure(o, shown, { behind: is, mask, part: 0.2 })];
        return a && b && b.now < CONTRAST && b.now < a.now * 0.9;
      }));
      return { root, done, harm, all: culprits(near) };
    }
    const skip = new Set();
    let r = null;
    for (let tries = 1; bad.length > skip.size; tries++) {
      r = await fix(skip);
      if (!r.harm.length) break;
      for (const no of tries < 3 ? r.harm : r.all) skip.add(no); // 3 回目は、ほかの文字に重なる物をすべて元に戻す
      r = null;
    }
    told.kept = [...skip].map((no) => found[no]);
    const done = r ? r.done : new Map();
    const poor = [...[...done].filter(([, why]) => why === UNREAD).map(([x]) => x), ...told.pale, ...told.kept].map((x) => x.text.trim().slice(0, 30));
    return { svg: r ? svgText(r.root) : svg, problems: messagesOf(done, told), poor };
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
      const fixed = await readable(c.svg, c.width, c.height);
      if (tooBig(fixed.svg)) return bad('size', TOO_BIG); // 直して長くなった図は、次に読む時に断られる
      const over = check(fixed.svg);
      const poor = [...new Set(over.map((t) => (/^文字「(.*?)」が、/.exec(t) || [])[1]).concat(fixed.poor).filter(Boolean))];
      return Object.assign(c, await toPng(fixed.svg, c.width, c.height), { svg: fixed.svg, problems: over.concat(fixed.problems), poor });
    } catch (e) { return bad('render', `図を画像にできませんでした: ${e.message}`); }
  }
  function noteText(r) {
    const out = [];
    if (r.dropped && r.dropped.length) out.push(`使えないため、図から除いた物: ${r.dropped.join('、')}`);
    if (r.recolored) out.push('色を読み取れなかった物は、図形を薄い灰色、線と文字を濃い色で描きました。色は、style 要素と class ではなく、fill="#RRGGBB"・stroke="#RRGGBB" の属性で書いてください。');
    if (r.problems) out.push(...r.problems);
    return out.join('\n');
  }

  return { LIMITS, FONT, available, make, clean, readable, check, toPng, noteText };
});
