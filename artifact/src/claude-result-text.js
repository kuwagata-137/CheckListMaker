// claude-result-text.js — 指示の結果の文を作る（CLMResultText。画面に依存しない処理）
//
// 仕様: docs/spec-ai-panel.md 2.3。
//   結果の文は、最後に手順書へ反映した内容（changes・count・dedupe）と、画像で確かめた記録（verify）だけから作る。
//   処理の途中で起きたことからは作らない。反映していない編集を、行ったように書かないため。
//   Claude の書いた要約は、反映した内容と合わないことがある。一部を反映しなかった時は、編集案の要約だと分かるように書く。
//
// 関数一覧（r は CLMFlow.run の戻り値）
//   notice(r)          一番上の件数の文
//   summary(r)         要約（重複の整理・プログラムで編集した件数・Claude の要約・画像の確認）
//   skipped(r)         待つ間に手順書が編集されたため、反映しなかった変更の件数の文。ない時は空
//   notes(r, placeOf)  補足の文の並び。placeOf(stepId) は、今の手順書での { no（番号）, where（「○○」の。表示中の手順書だけの時は空） }。手順がない時は null
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const ops = require('../../checklist-ops.js');
    module.exports = factory(() => ops, require('./claude-job.js'), require('./claude-changes.js'));
  } else root.CLMResultText = factory(() => root.CLMOps, root.CLMJob, root.CLMChanges);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (ops, Job, Changes) {
  'use strict';
  const NOTHING = '手順書は変更していません。';
  const shown = (r) => ['applied', 'nothing'].includes(r.ended); // 中止・失敗・［反映しない］の時は、理由だけを表示する

  function notice(r) {
    if (r.dedupeOnly) return r.count ? `重複の整理で ${r.count} 件を変更しました。` : '重複の整理で変更したものはありませんでした。';
    if (!r.count && (r.skipped || r.excluded || (r.cannot.length && !r.rejected.length))) return NOTHING;
    return ops().summaryText(r.count);
  }
  // 重複の整理のうち、反映した分だけを数えて書く
  function dedupeText(d) {
    if (!d) return '';
    return Job.TEXT.dedupeDone(d) + (d.unapplied ? `このほかの ${d.unapplied} 件は、反映していません。` : '');
  }
  // 図・合成した画像（v.made）は、位置ではなく、できばえを確かめている
  function verifyText(v) {
    return [placedText(v), v.made && v.made.ok ? `${v.made.unsure.length ? `画像 ${v.made.ok} 枚は、` : ''}${v.made.noun}を画像で確かめ${v.made.fixes ? `、${v.made.fixes} 回直しました` : 'ました'}。` : ''].filter(Boolean).join('');
  }
  const programText = (r) => (r.request ? Changes.programs(r.request.units, r.changes) : []).map((p) => `プログラム「${p.title}」で ${p.n} 件をまとめて編集しました。`).join('');
  function placedText(v) {
    if (!v.ok) return '';
    const head = v.unsure.length ? `画像 ${v.ok} 枚は、${v.noun}を画像で確かめ` : `${v.noun}を画像で確かめ`;
    return v.fixes ? `${head}、位置を ${v.fixes} 回直しました。` : `${head}ました。`;
  }
  // 案を比べて選んだ時。chosen がないのは、選べる案がなかった時
  function chosenText({ chosen, count }, why) {
    if (!count || !chosen) return '';
    const more = [chosen.picked < chosen.places ? `${chosen.places} か所のうち ${chosen.picked} か所` : '', why].filter(Boolean).join('。');
    return `選んだ案を反映しました${more ? `（${more}）` : ''}。`;
  }
  function summary(r) {
    if (!shown(r)) return '';
    const claude = r.summaries.filter(Boolean).join('\n');
    const why = r.excluded ? '削除は反映していません' : r.skipped ? '反映していない変更があります' : '';
    // Claude の要約は、選ばなかった案や、使えなかった案のことも書いているため、案が 1 つでも返った時は使わない
    if (r.planned) return [chosenText(r, why), verifyText(r.verify)].filter(Boolean).join('\n');
    return [dedupeText(r.dedupe), programText(r), claude && why ? `編集案の要約（${why}）: ${claude}` : claude, verifyText(r.verify)].filter(Boolean).join('\n');
  }
  function skipped(r) {
    return shown(r) && r.skipped ? `Claude に送った後に手順書が編集されたため、変更 ${r.skipped} 件は反映していません。手順と理由は、下の「受け付けなかった操作」に表示しています。` : '';
  }
  // 「○○」の手順 1・3、「△△」の手順 2
  function placesText(places) {
    const by = new Map();
    for (const p of places) by.set(p.where, (by.get(p.where) || new Set()).add(p.no));
    return [...by].map(([where, nos]) => `${where}手順 ${[...nos].sort((a, b) => a - b).join('・')}`).join('、');
  }
  function notes(r, placeOf) {
    const out = r.notices.slice();
    if (!shown(r)) return out;
    const places = r.verify.unsure.map(placeOf).filter(Boolean);
    if (places.length) out.push(`${placesText(places)} の画像は、${r.verify.noun}の位置${r.verify.tried ? `を ${r.verify.tried} 回直しましたが、` : 'が'}合っていることを確かめられませんでした。位置を確かめてください。`);
    const made = r.verify.made || { unsure: [], poor: [] };
    const doubts = made.unsure.map(placeOf).filter(Boolean);
    if (doubts.length) out.push(`${placesText(doubts)} の${made.noun}は、${made.tried ? `${made.tried} 回直しましたが、` : ''}正しくできていることを確かめられませんでした。画像を確かめてください。`);
    for (const x of made.poor) {
      const place = placeOf(x.stepId);
      if (place) out.push(`${placesText([place])} の図「${x.title}」に、読みにくい可能性がある文字があります（${x.texts.slice(0, 5).map((t) => `「${t}」`).join('')}${x.texts.length > 5 ? ` ほか ${x.texts.length - 5} か所` : ''}）。図を確かめてください。`);
    }
    if (r.excluded) {
      const { lists, steps, sections, changes } = r.excluded; // 手順書は「冊」、手順とフェーズは「件」で数える（確認のカードと同じ）
      const kept = [lists ? `${lists} 冊` : '', steps + sections ? `${steps + sections} 件` : ''].filter(Boolean).join('と ');
      out.push(`削除 ${kept}は反映していません。${changes ? `削除に関わる変更 ${changes} 件も反映していません。` : ''}${steps ? '削除しなかった手順と、同じ内容が重なっていないかを確かめてください。' : ''}`);
    }
    return out;
  }

  return { notice, summary, skipped, notes };
});
