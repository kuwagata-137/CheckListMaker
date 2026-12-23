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
    inPlan: '編集案を書く時は、上の操作を plan の operations の中に書いてください。',
    again: 'この依頼の前の返事で書き換えた範囲も、text には書き換える前の文字を載せています。今の文字は「手順書」で確かめ、もう一度直す時は、その範囲の新しい文の全体を書いてください。',
  };

  Flow.parts.push((F) => {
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
      // 反映すると、選んだ文が消えるだけか、短くなるだけの範囲（claude-flow.js の losses）
      losing({ request, after }, unitIds) {
        if (!limit) return [];
        const steps = new Set(request.units.filter((u) => unitIds.includes(u.id)).flatMap((u) => u.stepIds));
        return Range.losses(limit.filter((r) => steps.has(r.stepId)), after, o.textOf);
      },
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
