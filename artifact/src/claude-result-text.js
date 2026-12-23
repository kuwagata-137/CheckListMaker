// claude-result-text.js — 指示の結果の文を作る（CLMResultText。画面に依存しない処理）
//
// 仕様: docs/spec-ai-panel.md 2.3。
//   結果の文は、最後に手順書へ反映した内容（changes・count・dedupe）と、画像で確かめた記録（verify）だけから作る。
//   処理の途中で起きたことからは作らない。反映していない編集を、行ったように書かないため。
//   Claude の書いた要約は、反映した内容と合わないことがある。できなかった事（missed）を先に書き、要約は「編集案の要約: …」として、その後に出す。
//
// 関数一覧（r は CLMFlow.run の戻り値）
//   notice(r)          一番上の件数の文
//   missed(r)          できなかった事と、反映していない事の文の並び（件数のすぐ下に、目立つ色で出す）。ない時は空の並び
//   incomplete(r)      Claude の書いた内容の一部を、反映していないか
//   summary(r)         要約（重複の整理・まとめて編集した件数・Claude の要約・画像の確認）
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
    if (!r.count && (r.skipped || r.excluded || r.missed.length || r.unable.length || (r.cannot.length && !r.rejected.length))) return NOTHING;
    return ops().summaryText(r.count);
  }
  // 重複の整理のうち、反映した分だけを数えて書く
  function dedupeText(d) {
    if (!d) return '';
    return Job.TEXT.dedupeDone(d) + (d.unapplied ? `このほかの ${d.unapplied} 件は、反映していません。` : '');
  }
  // 図・合成した画像（v.made）は、位置ではなく、見た目を確かめている
  function verifyText(v) {
    return [placedText(v), v.made && v.made.ok ? `${v.made.unsure.length ? `画像 ${v.made.ok} 枚は、` : ''}${v.made.noun}の見た目を確かめ${v.made.fixes ? `、${v.made.fixes} 回直しました` : 'ました'}。` : ''].filter(Boolean).join('');
  }
  const programText = (r) => (r.request ? Changes.programs(r.request.units, r.changes) : []).map((p) => `「${p.title}」として、${p.n} 件をまとめて編集しました。`).join('');
  function placedText(v) {
    if (!v.ok) return '';
    const head = v.unsure.length ? `画像 ${v.ok} 枚は、${v.noun}を画像で確かめ` : `${v.noun}を画像で確かめ`;
    return v.fixes ? `${head}、位置を ${v.fixes} 回直しました。` : `${head}ました。`;
  }
  // 案を比べて選んだ時。chosen がないのは、選べる案がなかった時
  function chosenText({ chosen, count }) {
    if (!count || !chosen) return '';
    return `選んだ案を反映しました${chosen.picked < chosen.places ? `（${chosen.places} か所のうち ${chosen.picked} か所）` : ''}。`;
  }
  // 削除を除いて反映した時。手順書は「冊」、手順とフェーズは「件」で数える（確認のカードと同じ）
  function excludedText({ lists, steps, sections, changes }) {
    const kept = [lists ? `${lists} 冊` : '', steps + sections ? `${steps + sections} 件` : ''].filter(Boolean).join('と ');
    return `削除 ${kept}は反映していません。${changes ? `削除に関わる変更 ${changes} 件も反映していません。` : ''}${steps ? '削除しなかった手順と、同じ内容が重なっていないかを確かめてください。' : ''}`;
  }
  // 受け付けなかった操作のうち、待つ間の編集で外れた分（skipped）を除いた件数
  const refused = (r) => Math.max(0, r.rejected.length - r.skipped);
  const LISTED = '手順と理由は、下の「受け付けなかった操作」に表示しています。';
  function missed(r) {
    if (!shown(r)) return r.unable.slice();
    return [...r.missed, ...r.unable,
      r.excluded ? excludedText(r.excluded) : '',
      r.skipped ? `Claude に送った後に手順書が編集されたため、変更 ${r.skipped} 件は反映していません。${LISTED}` : '',
      refused(r) && r.count ? `受け付けなかった操作 ${refused(r)} 件は、反映していません。理由は、下に表示しています。` : ''].filter(Boolean);
  }
  const incomplete = (r) => shown(r) && (r.partial || missed(r).length > 0 || refused(r) > 0);
  // Claude の要約。反映していない事がある時は、編集案の要約と書く。変更が 0 件の時は出さない。ただし、できなかった事もない時は、変更しなかった理由が書いてあるため、返事として出す
  function claudeText(r) {
    const text = r.summaries.filter(Boolean).join('\n');
    if (!text || (!r.count && incomplete(r))) return '';
    return `${!r.count ? 'Claude の返事: ' : incomplete(r) ? '編集案の要約: ' : ''}${text}`;
  }
  function summary(r) {
    if (!shown(r)) return '';
    // Claude の要約は、選ばなかった案や、使えなかった案のことも書いているため、案が 1 つでも返った時は使わない
    if (r.planned) return [chosenText(r), verifyText(r.verify)].filter(Boolean).join('\n');
    return [dedupeText(r.dedupe), programText(r), claudeText(r), verifyText(r.verify)].filter(Boolean).join('\n');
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
      if (place) out.push(`${placesText([place])} の図「${x.title}」に、読みにくい可能性がある文字があります（${x.texts.slice(0, 5).map((t) => `「${t}」`).join('')}${x.texts.length > 5 ? ` ほか ${x.texts.length - 5} か所` : ''}）。図を確かめてください。直す時は、「文字を枠に収めて」のように指示してください。`);
    }
    for (const x of r.figuresGone) {
      const place = placeOf(x.stepId);
      if (place) out.push(`${placesText([place])} の図「${x.title}」は、モザイクかトリミングをしたため、この後は、Claude への指示で文字や形を直せません。直す所がある時は、この変更を元に戻し、先に直してください。`);
    }
    return out;
  }

  return { notice, missed, incomplete, summary, notes };
});
