// claude-change-rows.js — 変更の一覧の 1 件について、変更前と変更後を並べる（CLMChangeRows。画面に依存しない処理）
//
// 仕様: docs/spec-ai-panel.md 3.2。比較はアプリが行い、Claude には送らない。
//
// 関数一覧
//   describe(request, id)   変更箇所 [{ title, field, before, after } | { title, field, images: { before, after }, full: { before, after } } | { title, field, note }]。field が空の時は、見出しだけの変更
//                           list（手順書の ID。手順書の全体の時はない）と stepId・removed（消えた手順か）も付ける。手順の番号は、変更の一覧の文と同じにする（反映の前は CLMChanges.foresee、後は renumber で決める）。request は CLMChanges.build の戻り値、id は unit の ID
//   diffText(a, b)          違う語に印を付けた文字 { before: [{ text, hit }], after: [...] }
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const ops = require('../../checklist-ops.js');
    module.exports = factory(() => ops);
  } else root.CLMChangeRows = factory(() => root.CLMOps); // 読み込みの順序に左右されないよう、使う時に参照する
})(typeof globalThis !== 'undefined' ? globalThis : this, function (ops) {
  'use strict';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const itemsOf = (s) => (Array.isArray(s.items) ? s.items : []);
  const sectionsOf = (c) => (Array.isArray(c.sections) ? c.sections : []);
  const doneOf = (e) => !!(e && e.value.done);

  // ---- 変更箇所 ---------------------------------------------------------------------
  const STEP_FIELDS = [['text', '手順の内容'], ['caution', '注意'], ['time', '所要時間'], ['note', 'メモ'], ['body', '本文']];
  const COVER_FIELDS = [['enabled', '表紙の使用'], ['includeToc', '目次'], ['title', '表紙の題'], ['subtitle', '副題'], ['author', '作成者'], ['date', '日付'],
    ['version', '版数'], ['docNumber', '文書番号'], ['preset', 'デザイン'], ['accent', '色']];
  const show = (v) => (v === true ? 'あり' : v === false ? 'なし' : v == null ? '' : String(v));
  // 大きく表示する時の画像。原寸の画像がない時は、縮小した画像
  const fullOf = (it) => ((it && it.images) || []).map((src, i) => (it.imagesFull && it.imagesFull[i]) || src);
  function stepRows(e, numbers) {
    const a = e.before && e.before.value;
    const b = e.after && e.after.value;
    const no = numbers && numbers[b ? 'after' : 'before'].concat(numbers[b ? 'before' : 'after']).find((m) => m.has((b || a).id));
    const text = [b, a].map((it) => String((it && it.text) || '').trim()).find(Boolean);
    const { nameOf } = numbers || {}; // 反映の前に見せる時（claude-changes.js の foresee）
    const title = nameOf ? nameOf((b || a).id, text) : `手順${no ? ` ${no.get((b || a).id)}` : ''}「${text || '（未入力）'}」`;
    const done = nameOf ? '変更します' : '変更しました';
    const value = (it, k) => (!it ? '' : k === 'body' ? ops().htmlToText(it.body) : show(it[k]));
    const state = !a ? (nameOf ? '' : '（追加）') : !b ? '（削除）' : '';
    const rows = STEP_FIELDS.map(([k, field]) => ({ title: title + state, field, before: value(a, k), after: value(b, k) })).filter((r) => r.before !== r.after);
    if (a && b && !rows.some((r) => r.field === '本文') && String(a.body || '') !== String(b.body || '')) {
      rows.push({ title, field: '本文', note: `文字の書式を${done}。` });
    }
    const images = [a, b].map((it) => (it && Array.isArray(it.images) ? it.images : []));
    if (!same(...images)) rows.push({ title: title + state, field: '画像', images: { before: images[0], after: images[1] }, full: { before: fullOf(a), after: fullOf(b) } });
    if (a && b && e.moved) rows.push({ title, field: '位置', note: `手順の位置を${done}。` });
    if (a && b && doneOf(e.before) !== doneOf(e.after)) rows.push({ title, field: 'チェック', before: doneOf(e.before) ? 'あり' : 'なし', after: doneOf(e.after) ? 'あり' : 'なし' });
    return rows;
  }
  const revisionText = (cp) => ((cp && cp.revisions) || []).map((r) => [r.version, r.date, r.author, r.note].filter(Boolean).join('  ')).join('\n');
  function metaRows(e) {
    const a = e.before.value;
    const b = e.after.value;
    const title = '手順書';
    const rows = [{ title, field: '題', before: show(a.title), after: show(b.title) },
      { title, field: '分類', before: show(a.category), after: show(b.category) }];
    const [p, q] = [a.coverPage || {}, b.coverPage || {}];
    for (const [k, field] of COVER_FIELDS) rows.push({ title, field, before: show(p[k]), after: show(q[k]) });
    rows.push({ title, field: '改訂履歴', before: revisionText(p), after: revisionText(q) });
    return rows.filter((r) => r.before !== r.after);
  }
  const listText = (e) => (!e ? '' : [e.value.title].concat(sectionsOf(e.value).flatMap((s) => [`■ ${s.title || ''}`].concat(itemsOf(s).map((it, i) => `${i + 1}. ${it.text || ''}`)))).join('\n'));
  function rowsOf(e, numbers) {
    const early = !!(numbers && numbers.nameOf); // 反映の前に見せる時。フェーズは、今の名前で書く
    const fresh = early && !e.before ? '新しい' : '';
    if (e.type === 'step') return stepRows(e, numbers);
    if (e.type === 'meta') return metaRows(e);
    if (e.type === 'list') return [{ title: `${fresh}手順書「${show((e.before || e.after).value.title) || '無題'}」`, field: '手順の一覧', before: listText(e.before), after: listText(e.after) }];
    const title = `フェーズ「${show(((early && e.before) || e.after || e.before).value.title) || '無題'}」`;
    if (!e.before || !e.after) return [{ title: `${title}を${e.before ? '削除' : '追加'}`, field: '' }];
    const rows = [{ title, field: 'フェーズ名', before: show(e.before.value.title), after: show(e.after.value.title) }];
    if (e.moved) rows.push({ title, field: '位置', note: `${e.after.behind == null ? '先頭' : `フェーズ「${e.after.behind.trim() || '無題'}」の後ろ`}へ移動${early ? 'します' : 'しました'}。` });
    return rows.filter((r) => r.note || r.before !== r.after);
  }
  function describe(request, id) {
    const u = request.units.find((x) => x.id === id);
    if (!u) return [];
    return u.keys.flatMap((key) => {
      const hits = request.layers.filter((l) => l.touch.has(key)).map((l) => l.touch.get(key));
      const e = { type: hits[0].type, before: hits[0].before, after: hits[hits.length - 1].after, moved: hits.some((h) => h.moved) };
      if (!e.before && !e.after) return []; // 同じ回の中で追加して削除した物は表示しない
      const early = !!(u.numbers && u.numbers.nameOf);
      const more = { list: e.type === 'list' ? null : ((early && e.before) || e.after || e.before).cid, stepId: e.type === 'step' ? hits[0].id : null, sectionId: e.type === 'section' ? hits[0].id : null, removed: !e.after };
      return rowsOf(e, u.numbers).map((r) => Object.assign(r, more));
    });
  }

  // ---- 文章の比較 --------------------------------------------------------------------
  const MAX_CELLS = 4000000; // 比較の表の大きさの上限。超える時は、違う範囲の全体に印を付ける
  function wordsOf(text) {
    if (typeof Intl === 'undefined' || !Intl.Segmenter) return Array.from(text);
    return Array.from(new Intl.Segmenter('ja', { granularity: 'word' }).segment(text), (s) => s.segment);
  }
  function pushPart(list, text, hit) {
    if (!text) return;
    const last = list[list.length - 1];
    if (last && last.hit === hit) last.text += text;
    else list.push({ text, hit });
  }
  // 最長の共通部分（LCS）で、共通の語と違う語に分ける
  function diffWords(x, y, before, after) {
    const w = y.length + 1;
    const t = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    }
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { pushPart(before, x[i], false); pushPart(after, y[j], false); i++; j++; }
      else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) pushPart(before, x[i++], true);
      else pushPart(after, y[j++], true);
    }
    while (i < x.length) pushPart(before, x[i++], true);
    while (j < y.length) pushPart(after, y[j++], true);
  }
  function diffText(a, b) {
    const x = wordsOf(String(a || ''));
    const y = wordsOf(String(b || ''));
    let head = 0;
    while (head < x.length && head < y.length && x[head] === y[head]) head++;
    let tail = 0;
    while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
    const before = [];
    const after = [];
    pushPart(before, x.slice(0, head).join(''), false);
    pushPart(after, y.slice(0, head).join(''), false);
    const mx = x.slice(head, x.length - tail);
    const my = y.slice(head, y.length - tail);
    if ((mx.length + 1) * (my.length + 1) > MAX_CELLS) {
      pushPart(before, mx.join(''), true);
      pushPart(after, my.join(''), true);
    } else diffWords(mx, my, before, after);
    pushPart(before, x.slice(x.length - tail).join(''), false);
    pushPart(after, y.slice(y.length - tail).join(''), false);
    return { before, after };
  }

  return { describe, diffText };
});
