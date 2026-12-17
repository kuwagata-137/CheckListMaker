// claude-job.js — ［Claudeに指示する］の依頼を、長い手順書でも最後まで処理する（CLMJob。画面に依存しない処理）
//
// 仕様: docs/spec-claude-edition-mcp.md 12 章（決定事項 15）。
//   - 1 回に送れる量（maxPromptBytes − 16KiB）と、1 回に添付できる画像の枚数に収まる時は 1 回で送る。
//   - 収まらない時は、手順を前から区切り（12.2 の 1）、添付資料の文字を行の切れ目で区切り（12.2 の 2）、
//     「手順の区切り」×「添付資料の区切り」の組を前から 1 つずつ送る（12.2 の 3）。
//   - 返事は 1 行に 1 件の操作。最後の行（{"done":true}）がない時は途中で切れたものとして、受け取れた操作を適用し、
//     同じ回を、適用した後の手順書で送り直す（12.3）。1 件も変わらなかった時は止める。
//   - 各回の変更は、受け取った時に適用する（12.2 の 6）。［元に戻す］は undoIds を後ろから戻す（12.4）。
//
// 関数一覧
//   run(o)                 依頼を最後まで処理する。戻り値は下の「結果」
//   parseLines(text)       返事を読む { operations, summary, reviseReport, done }
//   splitSteps(list, maxBytes, maxImages)   手順を前から区切る（[[手順の ID]]）
//   splitText(text, maxBytes)               文字を行の切れ目で区切る
//   attachmentChunks(list, maxBytes)        添付資料を区切った組の並び
//   partOutline(full, ids, wholeIds)        区切った手順だけの outline
//   tocText(full, maxBytes)                 手順書の目次
//   bytes(text)                             UTF-8 のバイト数
//   compareImages(a, b)                     続いて並ぶ 2 枚の画像が重複かを、原寸の画素で決める（12.7.2）
//   textGroups(info)・dedupePrompt(groups)・parseDecisions(text)   続いて並ぶ手順の説明文の重複を Claude に聞く（12.7.3）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMJob = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const MARGIN = 16384; // 決まり・目次・前の返事の変更などに残しておく量（12.2）
  const DEFAULT_MAX = 262144;
  const enc = new TextEncoder();
  const bytes = (text) => enc.encode(String(text == null ? '' : text)).length;
  const str = (v) => (v == null ? '' : String(v));

  // ---- 返事を読む（12.3） ----
  function parseLines(text) {
    const out = { operations: [], summary: '', reviseReport: null, done: false };
    const lines = str(text).split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('```')) continue;
      if (line[0] !== '{') continue;
      let v;
      try { v = JSON.parse(line); } catch (_) { continue; } // 途中で切れた最後の行など
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      if (typeof v.op === 'string') { out.operations.push(v); continue; }
      if (v.done === true || 'summary' in v || Array.isArray(v.reviseReport)) {
        if (typeof v.summary === 'string') out.summary = v.summary;
        if (Array.isArray(v.reviseReport)) out.reviseReport = v.reviseReport;
        if (v.done === true) out.done = true;
        if (Array.isArray(v.operations)) out.operations.push(...v.operations); // 3.2 の形で 1 行に書いた時
        if (Array.isArray(v.operations)) out.done = true;
      }
    }
    if (!out.operations.length && !out.done) {
      // 1 行に 1 件の形でなく、3.2 の形（{"operations":[…],"summary":…}）で返した時（12.3）
      const t = str(text);
      const a = t.indexOf('{');
      const b = t.lastIndexOf('}');
      if (a >= 0 && b > a) {
        try {
          const v = JSON.parse(t.slice(a, b + 1));
          if (v && Array.isArray(v.operations)) {
            out.operations = v.operations;
            out.summary = typeof v.summary === 'string' ? v.summary : '';
            if (Array.isArray(v.reviseReport)) out.reviseReport = v.reviseReport;
            out.done = true;
          }
        } catch (_) { /* 読めない返事 */ }
      }
    }
    return out;
  }

  // ---- 区切る（12.2） ----
  // full: CLMOps.outlineState の形。対象の手順を前から並べる
  function stepList(full) {
    const list = [];
    for (const c of (full && full.checklists) || []) {
      for (const s of c.sections || []) {
        for (const st of s.steps || []) list.push({ id: st.id, checklistId: c.id, bytes: bytes(JSON.stringify(st)), images: (st.images || []).map((im) => im.id) });
      }
    }
    return list;
  }
  // 1 区切りは maxBytes と maxImages（画像を送る時）に収める。1 件で超える手順は、その 1 件で 1 区切りにする
  function splitSteps(list, maxBytes, maxImages) {
    const parts = [];
    let cur = [];
    let size = 0;
    let pics = 0;
    for (const st of list) {
      const n = maxImages === Infinity ? 0 : st.images.length;
      if (cur.length && (size + st.bytes > maxBytes || pics + n > maxImages)) {
        parts.push(cur);
        cur = [];
        size = 0;
        pics = 0;
      }
      cur.push(st.id);
      size += st.bytes;
      pics += n;
    }
    if (cur.length) parts.push(cur);
    return parts;
  }
  // 行の切れ目で区切る。1 行で超える時は、その行を字の切れ目で分ける
  function splitText(text, maxBytes) {
    const chunks = [];
    let cur = '';
    const push = () => { if (cur) chunks.push(cur); cur = ''; };
    for (const line of str(text).split('\n')) {
      const piece = cur ? `\n${line}` : line;
      if (bytes(cur) + bytes(piece) <= maxBytes) { cur += piece; continue; }
      push();
      if (bytes(line) <= maxBytes) { cur = line; continue; }
      let part = '';
      for (const ch of line) {
        if (bytes(part) + bytes(ch) > maxBytes) { chunks.push(part); part = ''; }
        part += ch;
      }
      cur = part;
    }
    push();
    return chunks.length ? chunks : [''];
  }
  // 添付資料（{ name, text } か { name, image }）を区切った組の並び。画像は、どの組にも入れる（毎回添付するため）
  function attachmentChunks(list, maxBytes) {
    const texts = (list || []).filter((a) => !a.image && !a.error);
    const images = (list || []).filter((a) => a.image && !a.error);
    const total = texts.reduce((n, a) => n + bytes(a.text), 0);
    if (total <= maxBytes) return [(list || []).filter((a) => !a.error)];
    const pieces = [];
    for (const a of texts) {
      const parts = splitText(a.text, maxBytes);
      parts.forEach((t, i) => pieces.push({ name: parts.length > 1 ? `${a.name}（${i + 1}/${parts.length}）` : a.name, text: t, kind: a.kind }));
    }
    const chunks = [];
    let cur = [];
    let size = 0;
    for (const p of pieces) {
      const n = bytes(p.text);
      if (cur.length && size + n > maxBytes) { chunks.push(cur); cur = []; size = 0; }
      cur.push(p);
      size += n;
    }
    if (cur.length) chunks.push(cur);
    return chunks.map((c) => c.concat(images));
  }
  // 区切った手順（ids）だけを残した outline。wholeIds の手順書（この依頼で作った手順書）は全部を残す。
  // 対象の手順書のうち手順が 1 つもない手順書（空の手順書）も残す（どの区切りにも入らないため）
  function partOutline(full, ids, wholeIds) {
    const keep = ids instanceof Set ? ids : new Set(ids || []);
    const whole = wholeIds instanceof Set ? wholeIds : new Set(wholeIds || []);
    const checklists = [];
    for (const c of (full && full.checklists) || []) {
      const all = (c.sections || []).reduce((n, s) => n + (s.steps || []).length, 0);
      if (whole.has(c.id) || all === 0) { checklists.push(c); continue; }
      const sections = (c.sections || []).map((s) => Object.assign({}, s, { steps: (s.steps || []).filter((st) => keep.has(st.id)) }));
      if (sections.some((s) => s.steps.length)) checklists.push(Object.assign({}, c, { sections }));
    }
    return { checklists, others: (full && full.others) || [] };
  }
  // 手順書の目次（手順書・フェーズ・手順の ID と名前）。maxBytes を超える時はフェーズだけにする
  function tocText(full, maxBytes) {
    const cut = (t) => { const s = str(t).replace(/\s+/g, ' '); return s.length > 40 ? `${s.slice(0, 40)}…` : s; };
    const make = (withSteps) => {
      const lines = [];
      for (const c of (full && full.checklists) || []) {
        lines.push(`手順書「${cut(c.title)}」(${c.id})`);
        for (const s of c.sections || []) {
          const st = s.steps || [];
          const range = st.length ? `手順 ${st[0].no}〜${st[st.length - 1].no}` : '手順なし';
          lines.push(`  フェーズ「${cut(s.title)}」(${s.id}) ${range}`);
          if (withSteps) for (const x of st) lines.push(`    ${x.no}. ${cut(x.text)} (${x.id})`);
        }
      }
      return lines.join('\n');
    };
    const full1 = make(true);
    if (bytes(full1) <= maxBytes) return full1;
    const short = make(false);
    return bytes(short) <= maxBytes ? short : '';
  }
  // 前の返事で適用した変更の一覧（maxBytes に収まる所まで）
  function appliedText(labels, maxBytes) {
    const lines = [];
    let size = 0;
    for (let i = 0; i < labels.length; i++) {
      const line = `- ${labels[i]}`;
      if (size + bytes(line) + 1 > maxBytes) { lines.push(`- ほか ${labels.length - i} 件`); break; }
      lines.push(line);
      size += bytes(line) + 1;
    }
    return lines.join('\n');
  }


  // ［止める］を押した時のエラー。画面は claudeCall.isCancelled で見分ける（12.4）
  const cancelError = () => Object.assign(new Error('止めました。'), { name: 'AbortError', code: 'cancelled' });
  const isCancel = (e) => !!e && typeof e === 'object' && (e.code === 'cancelled' || e.name === 'AbortError');
  const aborted = (signal) => !!(signal && signal.aborted);

  // ---- 重複の整理（12.7）: 決まった手順で行う ----
  // 画像: 手順書の中で続いて並ぶ 2 枚を、原寸の画素で比べる（Claude には聞かない）。
  //   違う所がない、または違う所がクリックした位置の印（録画で描いた赤い枠・赤い輪）の線の上だけなら重複とし、
  //   前の画像を残して後ろの画像を削除する。それ以外の違いが 1 画素でもあれば残す（12.7.2）。
  // 説明文: 続いて並ぶ手順のうち、後ろの文章が前の文章に含まれ、後ろに画像が残らない組だけを Claude に全文で見せ、
  //   同じ作業を誤って重ねて書いたものかを組ごとに 1 行で答えさせる。同じなら、後ろの手順を前の手順へ統合する（12.7.3）。
  const COMPARE = {
    diff: 8, // 違う画素とみなす差（R・G・B のうち最大の差）。原寸の画像は、変わっていない所の差が 0 になる
    color: [239, 68, 68], // 録画で描くクリックした位置の印の色（#ef4444）
    tol: 12, // 印の色とみなす差（R・G・B のそれぞれ）
    minSide: 16, // 印とみなす大きさの下限（短い辺）
    fill: 0.5, // 印とみなす塗りの割合の上限（中が空いている）
    thick: [3, 12], // 印の線の太さ（縁のぼかしを含む）。録画の印は 4px × 画面の拡大率
    thickGap: 2, // 左の辺と上の辺の太さの差の上限
    edge: 2, // 印の線から、縁のぼかしとして除く幅
  };
  // 8 方向につながった画素のまとまり。mask: Uint8Array（1 が対象）。戻り値: [{ x0, y0, x1, y1, n, px（画素の番号） }]
  function components(mask, w, h) {
    const seen = new Uint8Array(w * h);
    const out = [];
    const stack = [];
    for (let i = 0; i < w * h; i++) {
      if (!mask[i] || seen[i]) continue;
      const c = { x0: w, y0: h, x1: -1, y1: -1, n: 0, px: [] };
      seen[i] = 1;
      stack.push(i);
      while (stack.length) {
        const p = stack.pop();
        const x = p % w;
        const y = (p - x) / w;
        c.n += 1;
        c.px.push(p);
        if (x < c.x0) c.x0 = x;
        if (x > c.x1) c.x1 = x;
        if (y < c.y0) c.y0 = y;
        if (y > c.y1) c.y1 = y;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const q = yy * w + xx;
            if (mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
          }
        }
      }
      out.push(c);
    }
    return out;
  }
  // 画素 i が印の色か。d: RGBA の並び
  const markerColor = (d, i) => {
    const k = i * 4;
    const [r, g, b] = COMPARE.color;
    return Math.abs(d[k] - r) <= COMPARE.tol && Math.abs(d[k + 1] - g) <= COMPARE.tol && Math.abs(d[k + 2] - b) <= COMPARE.tol;
  };
  // 印の線の縁（ぼかし）も含めた赤。線の太さを測る時に使う
  const reddish = (d, i) => d[i * 4] - Math.max(d[i * 4 + 1], d[i * 4 + 2]) >= 40;
  const partsCache = new WeakMap();
  // クリックした位置の印とみなせる画素のまとまり（12.7.2）。img: { width, height, data（RGBA） }
  function markerParts(img) {
    if (partsCache.has(img)) return partsCache.get(img);
    const { width: w, height: h, data: d } = img;
    const mask = new Uint8Array(w * h);
    let any = false;
    for (let i = 0; i < w * h; i++) if (markerColor(d, i)) { mask[i] = 1; any = true; }
    const out = [];
    for (const c of any ? components(mask, w, h) : []) {
      const bw = c.x1 - c.x0 + 1;
      const bh = c.y1 - c.y0 + 1;
      if (Math.min(bw, bh) < COMPARE.minSide) continue; // 小さい赤（文字など）は印ではない
      if (c.n / (bw * bh) > COMPARE.fill) continue; // 塗りつぶした赤は印ではない
      // 中が空いている（真ん中の範囲に、このまとまりの画素がない）
      const ix0 = c.x0 + Math.floor(bw * 0.3), ix1 = c.x1 - Math.floor(bw * 0.3);
      const iy0 = c.y0 + Math.floor(bh * 0.3), iy1 = c.y1 - Math.floor(bh * 0.3);
      let hollow = true;
      let left = w;
      let top = h;
      const ym = (c.y0 + c.y1) >> 1;
      const xm = (c.x0 + c.x1) >> 1;
      for (const p of c.px) {
        const x = p % w;
        const y = (p - x) / w;
        if (x >= ix0 && x <= ix1 && y >= iy0 && y <= iy1) { hollow = false; break; }
        if (y === ym && x < left) left = x;
        if (x === xm && y < top) top = y;
      }
      if (!hollow || left === w || top === h) continue;
      // 線の太さ: 真ん中の行の左の辺と、真ん中の列の上の辺で、縁のぼかしを含めた赤の幅を測る
      let l0 = left; while (l0 > 0 && reddish(d, ym * w + l0 - 1)) l0 -= 1;
      let l1 = left; while (l1 < w - 1 && reddish(d, ym * w + l1 + 1)) l1 += 1;
      let t0 = top; while (t0 > 0 && reddish(d, (t0 - 1) * w + xm)) t0 -= 1;
      let t1 = top; while (t1 < h - 1 && reddish(d, (t1 + 1) * w + xm)) t1 += 1;
      const tl = l1 - l0 + 1;
      const tt = t1 - t0 + 1;
      const [lo, hi] = COMPARE.thick;
      if (tl < lo || tl > hi || tt < lo || tt > hi || Math.abs(tl - tt) > COMPARE.thickGap) continue;
      out.push(c);
    }
    partsCache.set(img, out);
    return out;
  }
  // 2 枚から除く、クリックした位置の印の範囲（印の線と、そこから COMPARE.edge 以内）。除けない時は null
  function markerExclusion(a, b) {
    const w = a.width;
    const h = a.height;
    // 相手の同じ位置にも印の色がある印（両方にある印）は、違いにならないので数えない
    const own = (img, other) => markerParts(img).filter((c) => c.px.filter((p) => markerColor(other.data, p)).length < c.n / 2);
    const ua = own(a, b);
    const ub = own(b, a);
    if (ua.length > 1 || ub.length > 1 || !(ua.length + ub.length)) return null; // 1 枚に印は 1 つだけ
    const out = new Uint8Array(w * h);
    const e = COMPARE.edge;
    for (const c of ua.concat(ub)) {
      for (const p of c.px) {
        const x = p % w;
        const y = (p - x) / w;
        for (let yy = Math.max(0, y - e); yy <= Math.min(h - 1, y + e); yy++) {
          for (let xx = Math.max(0, x - e); xx <= Math.min(w - 1, x + e); xx++) out[yy * w + xx] = 1;
        }
      }
    }
    return out;
  }
  // 2 枚の画像を比べる（12.7.2）。a・b: { width, height, data（RGBA）, edited（画像の編集をした画像） }
  // 戻り値: { same（重複とみなす）, reason（same・marker・changed・size）, changed（最初に見つけた、除かない違いの位置） }
  function compareImages(a, b) {
    if (!a || !b || a.width !== b.width || a.height !== b.height) return { same: false, reason: 'size', changed: [] };
    const w = a.width;
    const n = w * a.height;
    const da = a.data;
    const db = b.data;
    const differs = (i) => {
      const k = i * 4;
      return Math.max(Math.abs(da[k] - db[k]), Math.abs(da[k + 1] - db[k + 1]), Math.abs(da[k + 2] - db[k + 2])) > COMPARE.diff;
    };
    const at = (i) => ({ same: false, reason: 'changed', changed: [{ x: i % w, y: Math.floor(i / w) }] });
    let first = -1;
    for (let i = 0; i < n; i++) if (differs(i)) { first = i; break; }
    if (first < 0) return { same: true, reason: 'same', changed: [] };
    // 画像の編集をした画像は、編集で描いた赤い図形を印と取り違えないよう、印を除かない
    if (a.edited || b.edited) return at(first);
    const ex = markerExclusion(a, b);
    if (!ex) return at(first);
    for (let i = first; i < n; i++) if (!ex[i] && differs(i)) return at(i);
    return { same: true, reason: 'marker', changed: [] };
  }

  const DEDUPE_BATCH = 150; // 1 回に送る組の数の目安（返事が長くなりすぎないように）
  const DEDUPE_PARALLEL = 4; // 同時に送る回数
  const DEDUPE_TIER = 'default';
  const DEDUPE_TEXT_RULES = [
    'あなたは、手順書の重複を見分ける担当者です。アプリが、続いて並ぶ 2 つの手順のうち、後ろの手順の文章が前の手順の文章と同じか、その中に含まれる組を挙げています。組ごとに、同じ作業を誤って重ねて書いたものかどうかを、1 行の JSON で返してください。前置きや説明は書かないでください。',
    '',
    '# 判断の決まり',
    '- 同じ作業を誤って重ねて書いた（続けて 2 回書いた・書き写した）時は、同じ（"same":true）。アプリが後ろの手順を削除します。',
    '- 回数に意味がある操作（キーを押す・▲を押す・［次へ］を押す・スクロールするなど、同じ操作を続けて行う手順）は、別（"same":false）。',
    '- 迷う時は、別（"same":false）。',
    '',
    '# 組の形',
    '{"g":組の番号,"before":組の前の手順名,"steps":[前の手順,後ろの手順],"after":組の後の手順名}。手順は {"id","step"（番号付きの手順名）,"note"（メモ）,"body"（説明文）}。',
    '',
    '# 返事の形',
    '1 行に 1 組を書く。例: {"g":1,"same":true}',
    'すべての組を書いた後、最後の行に {"done":true} を書く。',
  ];
  const htmlText = (s) => str(s).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  // 比べる前に、全角と半角をそろえ、続く空白を 1 つにする。記号は除かない（「1.5」と「15」を同じにしないため）
  const normText = (t) => str(t).normalize('NFKC').replace(/\s+/g, ' ').trim();
  // 対象の手順を、手順書の順に並べた情報。
  // 戻り値: Map（手順の ID → { checklistId, sectionId, order, no, name（番号付き）, text, note, body（タグを除いた文字）, time, prev, next, images（画像の ID） }）
  function stepInfo(full) {
    const map = new Map();
    let order = 0;
    for (const c of (full && full.checklists) || []) {
      const steps = [];
      for (const sec of c.sections || []) for (const st of sec.steps || []) steps.push({ st, sectionId: sec.id });
      const name = (x) => (x ? `${x.st.no}. ${str(x.st.text).trim()}` : '');
      steps.forEach((x, i) => {
        const st = x.st;
        order += 1;
        map.set(st.id, {
          checklistId: c.id, sectionId: x.sectionId, order, no: st.no, name: name(x),
          text: str(st.text).trim(), note: str(st.note).trim(), body: htmlText(st.body), time: str(st.time).trim(),
          prev: name(steps[i - 1]), next: name(steps[i + 1]),
          images: (st.images || []).map((im) => (im && typeof im === 'object' ? im.id : im)).filter(Boolean),
        });
      });
    }
    return map;
  }
  // 説明文の候補の組（12.7.3）。同じフェーズの中で続いて並ぶ 2 つの手順のうち、後ろの手順の文章（手順名・メモ・説明文）が
  // 前の手順と同じか、その中に含まれ、標準時間が空か同じ組。後ろの手順を削除しても、失われる文章がない組だけである。
  // 戻り値: [{ g, stepIds（[前, 後ろ]）, line（Claude に送る 1 行） }]
  function textGroups(info) {
    const list = [...info].sort((x, y) => x[1].order - y[1].order);
    const out = [];
    for (let i = 1; i < list.length; i++) {
      const [aId, a] = list[i - 1];
      const [bId, b] = list[i];
      if (a.checklistId !== b.checklistId || a.sectionId !== b.sectionId) continue;
      const name = normText(b.text);
      if (!name || !normText(a.text).includes(name)) continue;
      if (!normText(a.note).includes(normText(b.note)) || !normText(a.body).includes(normText(b.body))) continue;
      if (normText(b.time) && normText(b.time) !== normText(a.time)) continue;
      const g = out.length + 1;
      const steps = [[aId, a], [bId, b]].map(([id, x]) => ({ id, step: x.name, note: x.note, body: x.body }));
      out.push({ g, stepIds: [aId, bId], line: JSON.stringify({ g, before: a.prev, steps, after: b.next }) });
    }
    return out;
  }
  function dedupePrompt(groups) {
    return DEDUPE_TEXT_RULES.concat(['', '# 続いて並ぶ、文章が重なる手順の組'], groups.map((x) => x.line)).join('\n');
  }
  function parseDecisions(text) {
    const out = new Map();
    let done = false;
    for (const raw of str(text).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line.startsWith('{')) continue;
      let v;
      try { v = JSON.parse(line); } catch (_) { continue; }
      if (!v || typeof v !== 'object') continue;
      if (v.done === true) { done = true; continue; }
      if (Number.isInteger(v.g)) out.set(v.g, v);
    }
    return { decisions: out, done };
  }
  // 続いて並ぶ画像を比べて、重複の画像を決める（12.7.2）。
  // 手順書ごとに、手順の並び（同じ手順の中は画像の並び）で前から 1 枚ずつ、直前に残した画像と比べる。
  // 2 枚が見た目の近さ（dHash）の候補の同じ組に入っている時だけ、画素を読んで比べる。1 枚は 1 回だけ読み、
  // 手元には直前に残した画像の画素だけを持つ。
  // 戻り値: { remove（画像の ID）, compared（比べた回数）, failed（読めなかった画像の数）, stopped（［止める］で止めた） }
  // signal が中止になったら、それまでに決めた分を返す（12.7.4）
  async function imageDuplicates(dups, info, loadPixels, onProgress, signal) {
    const remove = [];
    let failed = 0;
    let compared = 0;
    const groupOf = new Map();
    ((dups && dups.images) || []).forEach((d, gi) => { for (const id of d.imageIds || []) groupOf.set(id, gi); });
    const lists = new Map();
    for (const [, s] of [...info].sort((x, y) => x[1].order - y[1].order)) {
      if (!lists.has(s.checklistId)) lists.set(s.checklistId, []);
      lists.get(s.checklistId).push(...(s.images || []));
    }
    const total = [...lists.values()].reduce((k, list) => k + list.filter((id) => groupOf.has(id)).length, 0);
    let done = 0;
    const load = async (id) => {
      let px = null;
      try { px = await loadPixels(id); } catch (_) { px = null; }
      if (!px) failed += 1;
      return px;
    };
    for (const list of lists.values()) {
      let prev = null; // 直前に残した画像の ID
      let prevPx; // その画素（まだ読んでいない時は undefined。読めない時は null）
      for (const id of list) {
        if (aborted(signal)) return { remove, compared, failed, stopped: true };
        const g = groupOf.get(id);
        if (g !== undefined) {
          done += 1;
          if (onProgress) onProgress(done, total);
        }
        if (g === undefined || prev === null || groupOf.get(prev) !== g) { prev = id; prevPx = undefined; continue; }
        if (prevPx === undefined) prevPx = await load(prev);
        if (aborted(signal)) return { remove, compared, failed, stopped: true };
        const px = await load(id); // 読めない画像は、残す
        if (prevPx && px) {
          compared += 1;
          if (compareImages(prevPx, px).same) { remove.push(id); continue; } // 前の画像を残し、後ろを削除する
        }
        prev = id;
        prevPx = px;
      }
    }
    return { remove, compared, failed, stopped: false };
  }
  // 重複の整理を行い、結果を適用する。戻り値: { none, changes, rejected, deleted, undoId, removedImages, mergedSteps, groups, missing, failed, stopped, error }
  // 途中で失敗した時と［止める］を押した時は、それまでに決めた画像の削除と統合を適用して返す（12.7.4）
  async function runDedupe(o, scopeIds, defaultId) {
    const dups = await o.bridge.duplicates(scopeIds());
    const full = await o.bridge.getMany(scopeIds());
    const info = stepInfo(full);
    const imageGroups = ((dups && dups.images) || []).length;
    const tAll = textGroups(info);
    if (!imageGroups && !tAll.length) return { none: true };
    const out = { none: false, groups: imageGroups + tAll.length, changes: [], rejected: [], deleted: [], undoId: null, removedImages: 0, mergedSteps: 0, missing: 0, tooLong: 0, failed: 0, stopped: false, error: null };
    // 画像（Claude には聞かない）
    let removeIds = [];
    if (imageGroups && typeof o.loadPixels === 'function') {
      const r = await imageDuplicates(dups, info, o.loadPixels, (k, n) => {
        if (o.onProgress) o.onProgress({ label: `画像の重複を比べています（${k}/${n} 枚）`, changed: 0 });
      }, o.signal);
      removeIds = r.remove;
      out.failed = r.failed;
      if (r.stopped) { out.stopped = true; out.error = cancelError(); }
    }
    // 説明文（12.7.3）。後ろの手順に画像が残る組は、画像が違うため、聞かずに残す。同時に DEDUPE_PARALLEL 回まで聞く
    const removed = new Set(removeIds);
    const budget = (o.maxPromptBytes || DEFAULT_MAX) - MARGIN;
    const head = bytes(dedupePrompt([]));
    const fits = (grp) => head + bytes(grp.line) + 1 <= budget;
    const tGroups = tAll.filter((grp) => (info.get(grp.stepIds[1]).images || []).every((id) => removed.has(id)));
    out.tooLong = tGroups.filter((grp) => !fits(grp)).length; // 1 組だけで 1 回に送れる量を超える組は、送らずに残す
    const decisions = new Map();
    if (tGroups.length && !out.error) {
      const batchesOf = (list) => {
        const res = [];
        let cur = [];
        let size = head;
        for (const grp of list) {
          const b = bytes(grp.line) + 1;
          if (cur.length && (size + b > budget || cur.length >= DEDUPE_BATCH)) { res.push(cur); cur = []; size = head; }
          cur.push(grp);
          size += b;
        }
        if (cur.length) res.push(cur);
        return res;
      };
      // 返事が途中で切れて判断が抜けた組は、もう 1 回だけ送り直す
      for (let pass = 0; pass < 2 && !out.error; pass++) {
        const todo = tGroups.filter((x) => fits(x) && !decisions.has(x.g));
        if (!todo.length) break;
        const queue = batchesOf(todo);
        if (o.onProgress) o.onProgress({ label: `文章が重なる手順 ${todo.length} 組を Claude が確認しています`, changed: 0 });
        const worker = async () => {
          while (queue.length && !out.error) {
            const batch = queue.shift();
            try {
              const answer = await o.ask(dedupePrompt(batch), [], { modelTier: DEDUPE_TIER });
              const r = parseDecisions(answer && answer.text);
              for (const [g, d] of r.decisions) if (batch.some((x) => x.g === g)) decisions.set(g, d);
            } catch (e) {
              if (!out.error) { out.error = e; out.stopped = isCancel(e); }
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(DEDUPE_PARALLEL, queue.length) }, worker));
      }
    }
    out.missing = tGroups.filter((x) => fits(x) && !decisions.has(x.g)).length;
    // 操作を作る。画像の削除を先に、手順の統合を後に行う（画像の ID は、統合しても変わらない）
    const operations = removeIds.map((id) => ({ op: 'removeImage', imageId: id }));
    const alias = new Map(); // 統合した手順 → 統合先
    const top = (id) => { let x = id; while (alias.has(x)) x = alias.get(x); return x; };
    for (const grp of tGroups) {
      const d = decisions.get(grp.g);
      if (!d || d.same !== true) continue;
      const into = grp.stepIds[0]; // 前の手順へ統合する
      for (const id of grp.stepIds.slice(1)) {
        const f = top(id);
        const t = top(into);
        if (f === t) continue;
        operations.push({ op: 'mergeSteps', stepId: f, intoStepId: t });
        alias.set(f, t);
      }
    }
    if (operations.length) {
      const r = await o.bridge.apply(operations, { checklistId: defaultId(), attachments: [] });
      out.changes = r.changes;
      out.rejected = r.rejected;
      out.deleted = r.deleted || [];
      out.undoId = r.undoId || null;
      out.removedImages = r.changes.filter((c) => c.kind === 'removeImage').length;
      out.mergedSteps = r.changes.filter((c) => c.kind === 'mergeSteps').length;
    }
    return out;
  }

  const TEXT = {
    cutoff: 'Claude の返事が途中で切れ、続きを受け取れませんでした。',
    tooLarge: '1 つの手順が大きすぎて、Claude に送れませんでした。',
    noDuplicates: '重複の候補は見つかりませんでした。手順書は変更していません。',
    dedupeDone: (d) => (d.stopped
      ? `重複の整理: 途中で止めたため、止めるまでに決めた分だけ、画像を ${d.removedImages} 枚削除し、手順を ${d.mergedSteps} 件統合しました。`
      : `重複の整理: 候補 ${d.groups} 組を確かめ、画像を ${d.removedImages} 枚削除し、手順を ${d.mergedSteps} 件統合しました。`
        + (d.missing ? `説明文の ${d.missing} 組は、Claude の判断を受け取れなかったため、そのまま残しています。` : '')
        + (d.tooLong ? `説明文の ${d.tooLong} 組は、長すぎて Claude に送れなかったため、そのまま残しています。` : ''))
      + (d.failed ? `画像 ${d.failed} 枚は読み込めなかったため、残しています。` : ''),
  };

  // o: {
  //   ask(prompt, images, onText) → { text, truncated }（Claude の呼び出し。失敗は例外）
  //   bridge: { getMany(ids, { stepIds }), duplicates(ids), apply(ops, { checklistId, attachments }) }
  //   ops: CLMOps, attachmentSection(list) → 添付資料の節の文字
  //   prepareImages(ids, room, maxEdge) → { blobs, ids }
  //   editEdge（編集のために Claude に見せる画像の長辺）
  //   maxPromptBytes, imageRoom（編集に使える枚数。添付資料の画像を除いた数）, attachmentBlobs, attachedNames
  //   scope: { target（current・all・new）, checklistIds（対象の手順書。all は全部）, checklistId（既定の手順書）, selectedStepIds, label }
  //   instruction, dedupe, dedupeOnly（重複の整理だけ。候補がない時は noDuplicates を返す）, loadPixels(imageId) → { width, height, data }（重複の画像を比べる）, today, attachments, wantsImages（画像の中身を見せるか）, selectedImages（選んだ手順の画像を見せる時の ID）
  //   revise（修正指示の節。ない時は null）, reportRule, onProgress({ round, rounds, again, changed, label }), notes（固定の注記）
  //   signal（［止める］の AbortSignal。中止になったら、次の回を送らずに止める）
  // }
  // 結果: { changes, rejected, created, deleted, undoIds, summaries, reviseReport, error（止めた時のエラー）, rounds, noDuplicates, dedupeOnly }
  async function run(o) {
    const ops = o.ops;
    const maxPrompt = o.maxPromptBytes || DEFAULT_MAX;
    const budget = maxPrompt - MARGIN;
    const res = { changes: [], rejected: [], created: [], deleted: [], undoIds: [], summaries: [], reviseReport: null, error: null, rounds: 0 };
    const sc = o.scope || {};
    const created = new Set();
    const scopeIds = () => (sc.target === 'all' ? undefined : (sc.checklistIds || []).concat([...created]));
    const defaultId = () => sc.checklistId || (created.size ? [...created][0] : null);
    const useDedupe = !!o.dedupe && sc.target !== 'new';
    const dedupeOnly = !!o.dedupeOnly && useDedupe;

    // 重複の整理（12.7）は、指示の処理の前に、決まった手順で行う
    if (useDedupe) {
      const d = await runDedupe(o, scopeIds, defaultId);
      if (d.none) {
        if (dedupeOnly) { res.noDuplicates = true; return res; }
      } else {
        res.changes.push(...d.changes);
        res.rejected.push(...d.rejected);
        res.deleted.push(...d.deleted);
        if (d.undoId) res.undoIds.push(d.undoId);
        res.summaries.push(TEXT.dedupeDone(d));
        res.rounds += 1;
        if (dedupeOnly) res.dedupeOnly = true;
        if (d.error) { res.error = d.error; return res; } // 失敗した時・止めた時は、指示を送らない（12.7.4）
      }
      if (dedupeOnly) { res.dedupeOnly = true; return res; }
      if (aborted(o.signal)) { res.error = cancelError(); return res; }
    }

    const first = await o.bridge.getMany(scopeIds());
    const list = stepList(first);
    const imageIdsOf = (ids) => { const k = new Set(ids); return list.filter((x) => k.has(x.id)).flatMap((x) => x.images); };
    // 画像の中身を見せる画像（3.5）: 選んでいる手順の画像か、指示が画像のことなら対象の画像
    const editAll = o.selectedImages && o.selectedImages.length ? o.selectedImages : o.wantsImages ? list.flatMap((x) => x.images) : [];
    const editSet = new Set(editAll);
    const room = Math.max(0, o.imageRoom || 0);

    const base = (extra) => ops.editPrompt(Object.assign({
      outline: { checklists: [], others: [] }, instruction: o.instruction, today: o.today,
      scope: { checklistId: defaultId(), selectedStepIds: sc.selectedStepIds || [], label: sc.label },
      attachedImages: o.attachedNames || [], lineFormat: true, revise: o.revise || null, reportRule: o.reportRule || null,
    }, extra));
    const attachAll = o.attachmentSection(o.attachments || []);
    // 1 回で送れるか（12.2）
    const whole = base({ outline: first, notes: o.notes || '', attachments: attachAll });
    const oneShot = bytes(whole) <= budget && editAll.length <= room;
    let parts;
    let chunks;
    let toc = '';
    if (oneShot) {
      parts = [list.map((x) => x.id)];
      chunks = [o.attachments || []];
    } else {
      toc = tocText(first, Math.floor(budget / 4));
      const fixed = bytes(base({ job: `${toc}\n`.repeat(1), notes: o.notes || '' })) + 2048;
      const attachBytes = bytes(attachAll);
      const attachMax = Math.max(4096, Math.min(attachBytes, Math.floor((budget - fixed) / 2)));
      chunks = attachmentChunks(o.attachments || [], attachMax);
      const chunkMax = Math.max(...chunks.map((c) => bytes(o.attachmentSection(c))));
      const stepMax = Math.max(8192, budget - fixed - chunkMax - Math.floor(budget / 8));
      // 画像の枚数で区切る時は、中身を見せる画像（editSet）だけを数える
      const counted = list.map((x) => Object.assign({}, x, { images: x.images.filter((id) => editSet.has(id)) }));
      parts = splitSteps(counted, stepMax, editAll.length ? Math.max(1, room) : Infinity);
      if (!parts.length) parts = [[]];
    }
    const rounds = parts.length * chunks.length;
    let k = 0;
    for (let p = 0; p < parts.length; p++) {
      for (let c = 0; c < chunks.length; c++) {
        k += 1;
        const stepSet = new Set(parts[p]);
        const labels = [];
        let again = false;
        for (;;) {
          if (aborted(o.signal)) { res.error = cancelError(); return res; }
          if (o.onProgress) o.onProgress({ round: k, rounds, again, changed: res.changes.length });
          const full = await o.bridge.getMany(scopeIds(), { stepIds: [...stepSet] });
          const ol = oneShot && !again ? full : partOutline(full, stepSet, created);
          // 画像: 編集のための画像（この区切りの手順の画像）
          const notes = o.notes ? [o.notes] : [];
          const editIds = (oneShot ? editAll : imageIdsOf([...stepSet])).filter((id) => editSet.has(id));
          const edit = await o.prepareImages(editIds, room, o.editEdge || 1024);
          if (edit.ids.length) {
            notes.push(`画像の中身を見られるよう、次の画像を、この順に添付しています: ${edit.ids.join(', ')}`);
            if (edit.ids.length < editIds.length) notes.push(`次の画像は、添付できる枚数を超えたため添付していません（中身が見えないため、editImage で図形を描かないでください）: ${editIds.filter((id) => !edit.ids.includes(id)).join(', ')}`);
          }
          if (edit.ids.length) notes.push('添付資料の画像は、その後ろに添付しています。');
          const job = rounds > 1 ? [
            `手順書が長いため、依頼を ${rounds} 回に分けて送っています。これは ${k} 回目です。`,
            parts.length > 1 ? `この回で扱う手順は、下の「手順書」に載っている手順です（全体の目次は下のとおり）。ほかの手順は別の回で扱うので、変更しないでください。手順やフェーズの追加はしてかまいません。` : '',
            chunks.length > 1 ? `添付資料も長いため、区切って送っています。この回の添付資料は ${c + 1}/${chunks.length} 番目の区切りです。この区切りに書かれた内容を反映してください。` : '',
            toc ? `全体の目次:\n${toc}` : '',
          ].filter(Boolean).join('\n') : '';
          const prompt = base({
            outline: ol, notes: notes.join('\n'), job,
            attachments: o.attachmentSection(chunks[c]),
            applied: labels.length ? `前の返事で、次の変更を適用しました（下の「手順書」は適用した後の内容です）。同じ変更を繰り返さず、残りの変更を続けて書いてください。\n${appliedText(labels, Math.floor(budget / 8))}` : '',
          });
          if (bytes(prompt) > maxPrompt) { res.error = TEXT.tooLarge; return res; }
          let answer;
          try {
            answer = await o.ask(prompt, edit.blobs.concat(o.attachmentBlobs || []));
          } catch (e) {
            res.error = e;
            return res;
          }
          res.rounds += 1;
          const parsed = parseLines(answer && answer.text);
          let changed = 0;
          if (parsed.operations.length) {
            const r = await o.bridge.apply(parsed.operations, { checklistId: defaultId(), attachments: o.attachmentBlobs || [] });
            changed = r.changes.length;
            res.changes.push(...r.changes);
            res.rejected.push(...r.rejected);
            res.deleted.push(...(r.deleted || []));
            if (r.undoId) res.undoIds.push(r.undoId);
            for (const id of r.created || []) { created.add(id); res.created.push(id); }
            for (const ch of r.changes) {
              labels.push(ch.label);
              if (ch.stepId) stepSet.add(ch.stepId); // この回で追加した手順も、続きの回で見せる
            }
          }
          if (parsed.summary) res.summaries.push(parsed.summary);
          if (parsed.reviseReport) res.reviseReport = (res.reviseReport || []).concat(parsed.reviseReport);
          if (parsed.done) break;
          if (!changed) { res.error = TEXT.cutoff; return res; } // 続きを送っても進まない（12.3）
          again = true;
        }
      }
    }
    return res;
  }

  return { run, parseLines, splitSteps, splitText, attachmentChunks, partOutline, tocText, appliedText, bytes, TEXT, MARGIN,
    compareImages, markerParts, stepInfo, textGroups, dedupePrompt, parseDecisions, COMPARE, DEDUPE_TIER };
});
