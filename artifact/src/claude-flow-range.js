// claude-flow-range.js — 範囲を選んだ指示の進め方（CLMFlow.parts に登録する。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 6 章・14.10。範囲の記録と判定は claude-range.js、指示欄は claude-panel-range.js
//   範囲は CLMFlow.run の o.jobs[].ranges で受け取る。o.draft.ranges がある時は、変更できる所を範囲の中に限る（制限は、下書きが行う）。
//   依頼文に範囲の節を加え、元の内容が変わった範囲を、反映の前と反映する時に調べて、結果に表示する
//   o.textOf は、本文の HTML を文字に直す関数（rangeTools.text）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-flow.js'), require('./claude-protocol.js'), require('./claude-range.js'));
  else factory(root.CLMFlow, root.CLMProtocol, root.CLMRange);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Flow, Protocol, Range) {
  'use strict';
  const TEXT = {
    dropped: '書き直した返事に、含まれていませんでした',
    faded: '描く前の画像に戻したため',
    partial: '途中で終わったため、まだ受け取っていない変更',
    inPlan: '編集案を書く時は、上の操作を plan の operations の中に書いてください。',
    again: 'この依頼の前の返事で書き換えた範囲も、text には書き換える前の文字を載せています。今の文字は「手順書」で確かめ、もう一度直す時は、その範囲の新しい文の全体を書いてください。',
  };

  // この指示の間に反映していない操作 [{ out（範囲の外の変更か）, change: { op, stepId, fields }（場所。ない時は null）, why, text（文だけの時）, unit（利用者の編集で外れた変更） }]。
  // 範囲の外・ほかの理由で断った物、失敗した物、途中で切れて読めなかった物、取り消した返事にあって書き直した返事にない物を含む。
  // 後の操作で直った物（cured）と、元と同じ内容の物は除く。draft は、反映する下書きか、案の下書き
  // only: 調べる記録（F.journal の要素）の集まり。省略した時は、すべて
  function missedOf(F, ranges, draft, only = null) {
    const mine = draft.drafts || (draft === F.main ? [null] : [draft]);
    const plain = (v) => typeof v === 'string' && !!v.replace(/<[^>]*>|&nbsp;/g, '').trim();
    const rangeOf = (op) => ranges.find((r) => r.id === op.range);
    const usable = (x) => (mine[0] === null ? !x.draft : !x.draft || mine.includes(x.draft));
    const isRun = (x) => !!x.command && x.op.op === 'run';
    // 操作の対象 [{ key, n: 数, value: 書いた文（文の操作だけ）, text: 文があるか }]。決められない時は null（直ったと数えない）。表は docs/design-ai-editing.md 6.1
    function goalsOf(x) {
      const { op, fields } = x;
      if (!op || typeof op !== 'object') return null;
      if (F.goals.has(op)) return F.goals.get(op) && [F.goals.get(op)];
      if (x.goals !== undefined && !['replaceRange', 'updateStep'].includes(op.op)) return x.goals && x.goals.length ? x.goals : null;
      if (op.op === 'run') return plain(op.title) ? [{ key: `run:${Protocol.clip(op.title, 60)}`, n: 1 }] : null;
      // 途中で切れた行は、文があったか分からないため、あったとみなす
      const write = (id, value) => ({ key: `文:${id}`, value, text: plain(value) || (!!x.broken && value === undefined) });
      const r = rangeOf(op);
      if (r) return r.kind === 'text' ? [write(r.id, op.text === undefined ? op.html : op.text)] : null;
      if (op.op !== 'updateStep' || !op.stepId) return null;
      const own = ranges.filter((y) => y.kind === 'text' && y.stepId === op.stepId && (fields ? fields.includes(y.field) : typeof op[y.field] === 'string')).map((y) => write(y.id, op[y.field]));
      return own.length ? own : null;
    }
    // 受け付けた後で、下書きからなくなった画像の編集（描く前の画像に戻した時など）は、反映していない操作に数える
    const drawn = new Set(draft.preview().changes.concat(F.dropped.flatMap((u) => (u && u.changes) || [])).map((c) => c.imageId).filter(Boolean));
    const faded = (x) => x.ok && !x.undone && usable(x) && !!x.op && x.op.op === 'editImage' && !drawn.has(x.op.imageId);
    const list = F.journal.map((x, no) => Object.assign({ no, goals: null }, x, faded(x) ? { ok: false, why: TEXT.faded } : null, { goals: goalsOf(x) }));
    const groupOf = (x) => (x.batch ? `取り消し${x.batch}` : x.reply); // まとめて取り消した操作は、1 つの返事と同じに数える
    const reflected = (x) => x.ok && !x.undone;
    const bodyOf = (x) => (isRun(x) ? String(x.op.code || '').trim() : JSON.stringify(x.op));
    // 後の成功で、反映していない操作が直ったか。同じ対象への、同じ内容の繰り返しでない成功だけを数える。迷う時は「直っていない」とする
    function cured(e) {
      const op = e.op && typeof e.op === 'object' ? e.op : {};
      const later = list.filter((x) => reflected(x) && (e.dead || (usable(x) && x.no > e.no)));
      const before = e.dead ? [] : list.filter((x) => reflected(x) && usable(x) && x.no < e.no);
      if (['plan', 'cannot'].includes(op.op)) return later.some((x) => x.command && x.op.op === op.op && (!op.place || x.op.place === op.place) && (op.op !== 'plan' || op.plan === undefined || x.op.plan === op.plan));
      // 範囲の指定だけを直した時は、同じ文で見分ける
      if (op.op === 'replaceRange' && op.range && !rangeOf(op)) return plain(op.text) && later.some((x) => x.op.text === op.text) && !before.some((x) => x.op.text === op.text);
      // 文は、最後に書いた内容で決まる
      const written = (g) => {
        const at = (x) => (x.goals || []).find((y) => y.key === g.key);
        const last = later.filter(at).pop();
        return !!last && (at(last).text || !g.text) && !before.some((x) => at(x) && at(x).value === at(last).value);
      };
      // 図形・図・合成・まとめて編集は、後の返事の物だけを、数で比べる。同じ返事の物は、書き直しではない
      const count = (rows, key) => rows.flatMap((x) => x.goals || []).filter((y) => y.key === key).reduce((n, y) => n + y.n, 0);
      const done = later.filter((x) => (e.dead || x.reply > e.reply) && !before.some((y) => bodyOf(y) === bodyOf(x)));
      const fresh = done.filter((x, i) => done.findIndex((y) => bodyOf(y) === bodyOf(x)) === i);
      const enough = (g) => count(fresh, g.key) >= Math.max(g.n, count(list.filter((x) => !reflected(x) && !x.undone && !x.same && x.draft === e.draft && groupOf(x) === groupOf(e)), g.key));
      // 取り消した返事の中で、同じ範囲を後で書き直していた文は、後の文だけを調べる
      const passed = (g) => e.was && list.some((x) => x.was && x.no > e.no && groupOf(x) === groupOf(e) && (x.goals || []).some((y) => y.key === g.key));
      const met = (goals) => goals.every((g) => ('text' in g ? passed(g) || written(g) : enough(g)));
      if (!e.goals || (e.out && e.goals.some((g) => 'text' in g))) return false;
      return met(e.goals) && (e.inner || []).every((x) => { const goals = x.same ? null : goalsOf(x); return !goals || met(goals); });
    }
    const out = [];
    for (const e of list) {
      if (e.ok || e.same || (only && !only.has(F.journal[e.no])) || (e.draft && !e.out && !e.dead && !mine.includes(e.draft)) || cured(e)) continue;
      if (only) { // 後の返事で、同じ対象か同じ理由で、また断られた。その理由が結果に出る
        const same = (x) => (e.goals ? !!x.goals && e.goals.every((g) => x.goals.some((y) => y.key === g.key)) : !!x.op && !!e.op && x.op.op === e.op.op && x.why === e.why);
        if (list.some((x) => !x.ok && !x.same && x.reply > e.reply && x.line && same(x))) continue;
      }
      const op = e.op && typeof e.op === 'object' ? e.op : {};
      const r = rangeOf(op);
      const fields = e.fields || (r && r.kind === 'text' ? [r.field] : op.op === 'updateStep' ? Object.keys(Range.FIELD_LABEL).filter((k) => typeof op[k] === 'string') : null);
      out.push({ out: !!e.out, change: op.op === 'cannot' ? null : { op: e.name || op.op, stepId: String((r && r.stepId) || e.stepId || op.stepId || op.imageId || '').replace(/#\d+$/, ''), fields: fields && fields.length ? fields : null, title: ['figure', 'run'].includes(op.op) ? Protocol.clip(op.title, 60) : '' }, why: e.why || TEXT.dropped });
    }
    if (!only && !out.some((x) => x.out) && F.result.cannot.some(Flow.tools.beyondWord)) out.push({ out: true, change: null, why: '' });
    if (only) return out;
    for (const u of F.dropped) if (u && typeof u === 'object') out.push({ out: false, change: null, unit: u, why: u.reason });
    if (F.result.partial) out.push({ out: false, change: null, text: TEXT.partial, why: '' });
    return out;
  }

  Flow.parts.push((F) => {
    if (!Array.isArray(F.o.jobs)) return null; // 登録した指示（1 つずつ作る並び。claude-shortcuts.js）は、範囲を使わない。先に取り出すと、順番の記録が狂う
    const ranges = F.o.jobs.flatMap((j) => j.ranges || []);
    if (!ranges.length) return null;
    const { o, result } = F;
    const { ops } = o.common;
    const limit = (o.draft && o.draft.ranges) || null;
    const now = () => (o.now ? o.now() : F.draft.preview().before);
    const lost = new Set(); // 元の内容が変わった範囲の ID
    const titles = new Map((o.now ? o.now() : F.draft.preview().before).map((c) => [c.id, c.title])); // 指示を送った時の手順書の題（待つ間に削除された手順書の表示に使う）

    // 反映しなかった範囲の文。手順の番号と手順書の題は、変更の一覧と同じ書き方にする
    function lostText(x, lists) {
      const r = x.range;
      const step = Range.stepIn(lists, r.stepId, r.checklistId);
      const c = step ? step.checklist : lists.find((y) => y.id === r.checklistId);
      const list = { list: c ? c.id : r.checklistId, title: c ? c.title : titles.get(r.checklistId) || '', text: '' };
      const where = r.kind === 'image' ? `の画像 ${r.index + 1} で囲んだ範囲${Range.nthOf(r, ranges) ? ` ${Range.nthOf(r, ranges)}` : ''}` : `の${Range.FIELD_LABEL[r.field]}「${Range.quoteText(r)}」`;
      const say = { labels: [step ? [list, { id: r.stepId, text: ops.short(step.item.text), at: 'after' }, where] : [list, `削除された手順${where}`]], tail: `: ${Range.check([r], lists)[0].reason || Range.TEXT.changed}`, numbers: { before: [], after: [ops.stepNumbers(lists)] } };
      const text = ops.reasonText(say, {});
      result.reasons.set(text, say);
      return text;
    }
    return {
      limited: !!limit, // 範囲の外を変えない指示か（claude-flow.js の commit）
      rules(S) {
        const lists = S.draft.preview().before; // Claude に見せる内容の元
        const mine = S.job.ranges || ranges;
        const live = Range.check(mine, lists).filter((x) => x.ok).map((x) => x.range);
        if (!live.length) { // 待つ間に、すべての範囲の元の内容が変わった。続けても反映できないため、送らない
          if (limit) throw Object.assign(new Error(Range.TEXT.changed), { text: Range.TEXT.changed });
          return '';
        }
        const text = Range.prompt(live, lists, { only: !!limit, fence: (name, data) => Protocol.fence(o.common.mark, name, data), textOf: o.textOf, make: Object.fromEntries(['figure', 'compose', 'run'].map((k) => [k, !!(S.caps[k] && S.caps[k].ok)])) });
        return [text, limit && F.compare ? TEXT.inPlan : '', limit && !F.compare && S.changed() ? TEXT.again : ''].filter(Boolean).join('\n');
      },
      // 反映できる変更がなくなると、下書きの commit を呼ばないため、ここでも調べる
      ready() {
        if (!limit) return;
        const keep = Range.keepUnits(F.preview.request, F.unitIds, limit, now());
        F.unitIds = keep.unitIds;
        F.dropped.push(...keep.dropped);
        keep.lostIds.forEach((id) => lost.add(id));
      },
      // 反映していない操作が残り、反映すると、選んだ文が消えるだけか、短くなるだけの範囲（claude-flow.js の losses）。範囲 1 つずつ、置き換えの記録（下書きの texts）から判定する
      losing({ draft, preview, unitIds }) {
        if (!limit) return null;
        const steps = new Set(preview.request.units.filter((u) => unitIds.includes(u.id)).flatMap((u) => u.stepIds));
        const items = Range.losses(draft.texts(limit.filter((r) => steps.has(r.stepId))));
        if (!items.length) return null;
        const missed = missedOf(F, limit, draft);
        const { cannots } = F;
        if (missed.length) return { items, missed, cannots };
        // 対応できないと答えた要望だけがある時。移し先を作れずに、元の文だけが消えることがある。関係があるかは決められないため、消える時は確かめる。減るだけの時は、短くする指示と見分けられないため、含めない
        const gone = items.filter((x) => Range.blank(x.now));
        return cannots.length && gone.length ? { items: gone, missed, cannots } : null;
      },
      // 記録 entries に、まだ直っていない操作があるか（claude-flow.js の handle。断った理由を、結果に残すかを決める）
      open: (entries) => !!limit && missedOf(F, limit, F.draft, new Set(entries)).length > 0,
      committed(r) { (r.lostIds || []).forEach((id) => lost.add(id)); },
      finish(r) {
        if (!lost.size || !['applied', 'nothing'].includes(r.ended)) return;
        const lists = now();
        const texts = [...new Set(limit.filter((x) => lost.has(x.id)).map((range) => lostText({ range }, lists)))];
        r.rejected.push(...texts);
        r.lostRanges = texts.length; // 結果の文で、受け付けなかった操作と分けて数える
      },
    };
  });

  return { TEXT };
});
