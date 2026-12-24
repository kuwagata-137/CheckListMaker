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
//   rejection(text)    受け付けなかった理由の文を、画面の言葉に直す（英語の操作名・ID・項目名を書かない）。Claude と MCP連携へ返す文は、checklist-ops.js の文のまま
//   outsideText(r, to（変えた後の対象の名前。送れない時は ''）)・outsideChanges(r, placeOf)   範囲の外の変更を断った時（r.outside）の、結果の先頭の文と、断った変更の場所。outsidePlaces(changes, placeOf) は、場所だけの文。missedText は、反映の前の確認に書く、反映しない変更と理由。cannotText は、対応できなかった事と理由
//   notes(r, placeOf)  補足の文の並び。placeOf(stepId) は、今の手順書での { no（番号）, text（名前）, where（「○○」の。表示中の手順書だけの時は空） }。手順がない時は null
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
    if (!r.count && (r.skipped || r.lostRanges || r.excluded || r.missed.length || r.unable.length || (r.cannot.length && !r.rejected.length))) return NOTHING;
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
  const programText = (r) => (r.request ? Changes.programs(r.request.units, r.changes) : []).map((p) => `${p.n} 件をまとめて編集しました（${p.title}）。`).join('');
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
  // mixed: 除いた削除と同じまとまりに、ほかの変更もある（まとめて編集）
  function excludedText({ lists, steps, sections, changes, mixed }) {
    const kept = [lists ? `${lists} 冊` : '', steps + sections ? `${steps + sections} 件` : ''].filter(Boolean).join('と ');
    return `削除 ${kept}は反映していません。${changes ? `削除に関わる変更 ${changes} 件も反映していません。` : ''}${steps ? '削除しなかった手順と、同じ内容が重なっていないかを確かめてください。' : ''}${mixed ? `番号や時間が合っているか${steps ? 'も' : 'を'}確かめてください。` : ''}`;
  }
  // 受け付けなかった操作のうち、待つ間の編集で外れた分（skipped）を除いた件数
  const refused = (r) => Math.max(0, r.rejected.length - r.skipped - r.lostRanges);
  const LISTED = '手順と理由は、下の「受け付けなかった操作」に表示しています。';
  function missed(r) {
    if (!shown(r)) return r.unable.slice();
    return [...r.missed, ...r.unable,
      r.excluded ? excludedText(r.excluded) : '',
      r.skipped ? `Claude に送った後に手順書が編集されたため、変更 ${r.skipped} 件は反映していません。${LISTED}` : '',
      r.lostRanges ? `選んだ範囲 ${r.lostRanges} か所は、元の内容が変わったため、反映していません。範囲をもう一度選んでください。` : '',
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
  // 「○○」の手順 1「申請する」・手順 3「印刷する」、「△△」の手順 2「確認する」
  function placesText(places) {
    const by = new Map();
    for (const p of places) by.set(p.where, (by.get(p.where) || new Map()).set(p.no, p.text));
    return [...by].map(([where, steps]) => where + [...steps].sort(([a], [b]) => a - b).map(([no, text]) => `手順 ${no}「${ops().short(text) || '（未入力）'}」`).join('・')).join('、');
  }

  // ---- 受け付けなかった理由（2.3） -------------------------------------------------------
  const OP_NAME = {
    updateStep: '手順の変更', addStep: '手順の追加', deleteStep: '手順の削除', moveStep: '手順の移動', mergeSteps: '手順の統合',
    removeImage: '画像の削除', moveImage: '画像の移動', copyImage: '画像のコピー', editImage: '画像の編集', addImage: '画像の追加', figure: '図の作成', figureFix: '図の変更', compose: '画像の合成', remakeImage: '画像の作り直し', run: 'まとめて編集',
    resetChecks: 'チェックの解除', clearCompleted: 'チェックの付いた手順の削除',
    addSection: 'フェーズの追加', renameSection: 'フェーズ名の変更', moveSection: 'フェーズの移動', deleteSection: 'フェーズの削除',
    createChecklist: '手順書の作成', duplicateChecklist: '手順書の複製', deleteChecklist: '手順書の削除', updateChecklist: '手順書の題・分類の変更',
    replaceRange: '選んだ範囲の書き換え', updateCover: '表紙の変更', addRevision: '改訂履歴の追加', updateRevision: '改訂履歴の変更', removeRevision: '改訂履歴の削除',
  };
  const items = (keys) => ops().shapeFieldText(keys.split('・'));
  const SHAPE = '(矢印|直線|四角|丸|×印|多角形|テキスト|吹き出し|番号)';
  // 画像を描く時・保存する時の誤り（index.html）。ブラウザの英語の文は書かない
  const JAPANESE = /[ぁ-んァ-ヶ一-龠]/;
  const IMAGE = /^画像(?:「[^」]*」)?を(編集|追加|作り直)(?:でき|せ)ませんでした: ([^]*)$/;
  const imageWhy = (text) => { const [, act, why] = IMAGE.exec(text); return JAPANESE.test(why) ? why : `画像を${act === '作り直' ? '作り直せ' : `${act}でき`}ませんでした`; };
  // 理由の文 → 画面の文。上から順に、初めに合った物を使う。ここにない文は、そのまま表示する
  // （checklist-ops.js のすべての理由を、test/claudereject.test.js で確かめる。理由を増やした時は、ここにも加える）
  const WHY = [
    [/^(手順|フェーズ|画像|手順書|改訂履歴)「[^]*」が見つかりません$/, '対象の$1が見つかりませんでした'],
    [/^画像や図は、本文に入れられません/, '画像や図は、本文に入れられません'],
    [/^手順書が見つかりません/, '対象の手順書が見つかりませんでした'],
    [/^手順「[^]*」がフェーズの中に見つかりません$/, '追加する位置の手順が、フェーズの中に見つかりませんでした'],
    [/^手順「[^]*」が移動先のフェーズに見つかりません$/, '移動する位置の手順が、移動先のフェーズに見つかりませんでした'],
    [/^フェーズ「[^]*」が(?:この|同じ)手順書に見つかりません$/, '入れる位置のフェーズが、手順書の中に見つかりませんでした'],
    [/^注意（caution）は/, 'ToDo型の手順書には、注意を書けません'],
    [/^操作の形が正しくありません$/, '内容を読み取れませんでした'],
    [/^「[^]*」という操作はありません$/, 'アプリにない操作です'],
    [/^done は/, 'チェックの指定が正しくありません'],
    [/^enabled は/, '表紙を使うかどうかの指定が正しくありません'],
    [/^includeToc は/, '目次を付けるかどうかの指定が正しくありません'],
    [/^表紙のデザイン「[^]*」はありません/, '指定された表紙のデザインはありません'],
    [/^差し色「/, '表紙の色の指定が正しくありません'],
    [/^(日付「[^]*」)は YYYY-MM-DD /, '$1は、暦にある日付ではありません'],
    [/^題（title）がありません$/, '題がありません'],
    [/^題を指定してください$/, '題がありません'],
    [/^(所要時間「[^]*」は 0〜\d+ の整数)で指定してください$/, '$1ではありません'],
    [/^変える項目（title か category）がありません$/, '変える項目がありません'],
    [/^削除する手順書の checklistId を/, '削除する手順書が指定されていません'],
    // 選んだ範囲（claude-range.js、index.html の rangeTools）
    [/^範囲が見つかりません（range: /, '対象の範囲が見つかりませんでした'],
    [/^画像の範囲は、editImage で/, '画像の範囲は、文章の操作では変更できません'],
    [/^text（新しい文）がありません$/, '新しい文が書かれていません'],
    [/^html は、本文の範囲だけで/, '書式の付いた文は、本文の範囲だけに入れられます'],
    [/^同じ(本文|欄)に範囲が 2 つ以上ある時は、/, '同じ$1に範囲が 2 つ以上あり、どの範囲の変更かを分けられませんでした'],
    [/^(図形とペン・マーカーの線をすべて削除する操作)（clear）は、範囲の外も変わるため、行いませんでした$/, '$1は、範囲の外も変わるため、行いませんでした'],
    [/^html に、本文で使える文字がありません/, '書き換える文に、本文で使える文字がありません'],
    [/^範囲が段落・箇条書きの項目・表の全体ではないため、/, '範囲が段落・箇条書きの項目・表の全体ではないため、段落・箇条書き・表を入れられません'],
    [/^範囲が表の複数のセルにまたがっています/, '範囲が表の複数のセルにまたがっているため、セルに分けられない文は入れられません'],
    [/^選んだ段落に、記入欄（/, '選んだ段落の記入欄（下線などの付いた空白）が、書き換えると消えるため、反映しませんでした'],
    [/^記入欄（下線などの付いた空白）のある行は、/, '記入欄（下線などの付いた空白）のある行を、ほかの行へ移せないため、反映しませんでした'],
    // 図・合成（claude-flow-make.js）の、アプリの中だけの操作
    [/^「remakeImage」/, 'アプリにない操作です'],
    [/^code に、/, '内容を読み取れませんでした'],
    // 編集案（claude-plans.js の check）
    [/^(?:place|plan|title|operations)（(場所の名前|案の番号|案の特徴|変更の一覧)）(?:がありません|は、).*$/, '編集案の$1が正しくありません'],
    [/^案の中では run（[^）]*）を使えません$/, 'まとめて編集は、案を比べる指示では使えません'],
    [/^案の中では (\w+)（([^）]*)）を使えません$/, '編集案の中では、使えない操作です（$2）'],
    [/^(場所が \d+ か所を超えています)。/, '$1'],
    [/^path か attachment の/, '追加する画像が正しく指定されていません'],
    [/^attachment は、/, '追加する画像の番号が正しくありません'],
    [/^画像ファイルの場所（path）は、/, '画像ファイルの場所からは追加できません。［添付資料追加］で画像を添付してください'],
    [/^同じ画像の editImage は、/, '同じ画像の編集が 2 つに分かれていたため、後の編集は行いませんでした'],
    [/^追加した画像の編集は、/, 'この指示で追加した画像は、続けて指示すると編集できます'],
    [/^画像に対する変更がありません/, '画像に対する変更がありません'],
    [/^図形「[^]*」がこの画像に見つかりません$/, '対象の図形が、画像に見つかりませんでした'],
    [/^図形の種類「[^]*」はありません/, 'アプリにない種類の図形です'],
    [/^remove は/, '削除する図形の指定が正しくありません'],
    [/^(update|add|mosaic) は (\d+) 個まで/, (_, k, n) => `${{ update: '変更する図形', add: '追加する図形', mosaic: 'モザイク' }[k]}の指定が正しくないか、${n} 個を超えています`],
    [/^(.+?)は \{x, y, w, h\}/, '$1の指定が正しくありません'],
    [new RegExp(`^${SHAPE}で使える項目がありません`), '$1では使えない項目だけが指定されていました'],
    [new RegExp(`^${SHAPE}の (\\w+) がありません$`), (_, t, k) => `${t}の${items(k)}が指定されていません`],
    [new RegExp(`^${SHAPE}の (\\w+) は、画像の幅`), (_, t, k) => `${t}の${items(k)}の指定が正しくありません`],
    [new RegExp(`^${SHAPE}の w・h は`), '$1の幅と高さは、0 より大きい値だけを使えます'],
    [new RegExp(`^${SHAPE}の text が空です$`), '$1の文字が空です'],
    [/^多角形の points は/, '多角形の頂点の位置の指定が正しくありません'],
    [/^番号の n は (1〜\d+) の整数/, '番号の数字は、$1 の整数だけを使えます'],
    [/^番号は (\d+) までです/, '番号に使える数字は $1 までのため、追加できませんでした'],
    [/^番号の color（/, '番号の丸の色は、「なし」にできません'],
    [/^textColor（/, '文字の色は、「なし」にできません'],
    [/^(color|fill|textColor) は "/, (_, k) => `${items(k)}の指定が正しくありません`],
    [/^(fontSize|width|opacity)(?:（.*?）| )は (\d+〜\d+) に/, (_, k, range) => `${items(k)}は、${range} だけを使えます`],
    [/^rotation は (\d+〜\d+) の/, '回転の角度は、$1 だけを使えます'],
  ];
  function reasonOf(why) {
    if (IMAGE.test(why)) return imageWhy(why);
    const s = why.replace(/^図形「[^」]*」: /, ''); // 変更する図形の ID
    const rule = WHY.find(([re]) => re.test(s));
    return rule ? s.replace(new RegExp(`${rule[0].source}[^]*$`), rule[1]) : s;
  }
  function rejection(text) {
    const op = /^\d+ 件目（([^]*?)）: ([^]*)$/.exec(text);
    if (op) return `${Object.prototype.hasOwnProperty.call(OP_NAME, op[1]) ? OP_NAME[op[1]] : '編集'}: ${reasonOf(op[2])}`;
    if (IMAGE.test(text)) return `画像の${IMAGE.exec(text)[1].replace(/直$/, '直し')}: ${imageWhy(text)}`;
    // 編集案の理由。「案「○○」は使えません: 」の後に、その案で受け付けなかった操作の理由が、「、」でつながる
    const plan = /^((?:編集案の一部を作れませんでした: )?)(?:(案「[^]*?」は使えません: )|plan: |(?=場所が \d+ か所を超えています))([^]*)$/.exec(text);
    if (plan) {
      const whys = plan[3].split(/、(?=\d+ 件目（|画像(?:「[^」]*」)?を(?:編集でき|追加でき|作り直せ)ませんでした)/).map((x) => (/^\d+ 件目（/.test(x) || IMAGE.test(x) ? rejection(x) : reasonOf(x)));
      return `${plan[1]}${plan[2] || ''}${whys.length > 1 ? whys.map((x) => `\n・${x}`).join('') : whys[0]}`; // 理由が 2 つ以上の時は、1 つずつ行を分ける
    }
    return text; // 反映しなかった変更の文。手順の名前など、利用者の文字を含むため、書き換えない
  }
  // ---- 範囲の外の変更を断った時（docs/design-ai-editing.md 6 章） ---------------------------------
  const FIELD = { text: '内容', caution: '注意', body: '本文', note: 'メモ', time: '所要時間', done: 'チェック' };
  // 結果の先頭に書く文。to は、変える対象の名前（「この手順書」など）
  function outsideText(r, to) {
    const { kind, plans } = r.outside;
    if (kind === 'loss' && plans && (r.ended === 'applied' || r.chosen)) return `編集案 ${plans} 件は、受け付けられない変更があり、選んだ範囲の文が消えるだけになるため、表示していません。`;
    if (kind === 'loss') return '受け付けられない変更があり、残りを反映すると、選んだ範囲の文が消えるだけになるため、何も反映しませんでした。指示を変えて、もう一度送ってください。';
    const next = to && `「対象」を「${to}」に変えて送ってください。`;
    if (r.ended !== 'applied' && !r.chosen) return `範囲の外の変更が必要な指示です。${next}`;
    return `${plans ? `範囲の外を変える編集案 ${plans} 件は、` : '範囲の外の変更は、'}反映していません。${next && `範囲の外も変える時は、${next}`}`;
  }
  // 断った変更の場所「手順 3「申請する」の注意」。長くならないよう、5 件まで書く
  function outsidePlaces(changes, placeOf) {
    const list = [...new Set(changes.map(({ op, stepId, fields, areas, title }) => {
      const p = stepId && placeOf(stepId);
      const names = (areas || []).map((x) => x.name).filter(Boolean).join('・');
      const what = names ? `${names} の編集` : fields && fields.length ? fields.map((k) => FIELD[k]).join('・') : `${OP_NAME[op] || '編集'}${title ? `「${title}」` : ''}`;
      return p ? `${p.where}手順 ${p.no}「${ops().short(p.text) || '（未入力）'}」の${what}`.replace(/」の手順の/, '」の') : what;
    }))];
    return `${list.slice(0, 5).join('、')}${list.length > 5 ? ` ほか ${list.length - 5} 件` : ''}`;
  }
  // 反映の前の確認に書く、反映しない変更「手順 1「申請する」の注意（選んだ範囲の外）」。長くならないよう、5 件まで書く。missed は、claude-flow-range.js の missedOf。unitText は、外れた変更の文を作る処理
  function missedText(missed, placeOf, unitText) {
    const list = [...new Set(missed.map(({ out, change, why, text, unit }) => {
      if (unit) return unitText(unit).replace(/^([^]*?): ([^]*)$/, '$1（$2）');
      if (text) return text;
      if (!change) return out ? '選んだ範囲の外の変更' : '対応できない要望';
      const reason = out ? '選んだ範囲の外' : (why && reasonOf(why)).replace(/。$/, '');
      return `${outsidePlaces([change], placeOf)}${reason && `（${reason}）`}`;
    }))];
    return `${list.slice(0, 5).join('、')}${list.length > 5 ? ` ほか ${list.length - 5} 件` : ''}`;
  }
  // 反映の前の確認に書く、対応できなかった事「画像に書き写す（理由）」。長くならないよう、3 件まで書く
  function cannotText(list) {
    const cut = (v) => { const s = String(v || '').replace(/。$/, ''); return s.length > 80 ? `${s.slice(0, 80)}…` : s; };
    const texts = list.map(({ request, reason }) => `${cut(request) || '要望'}${reason ? `（${cut(reason)}）` : ''}`);
    return `${texts.slice(0, 3).join('、')}${texts.length > 3 ? ` ほか ${texts.length - 3} 件` : ''}`;
  }
  function outsideChanges(r, placeOf) {
    const places = outsidePlaces(r.outside.changes, placeOf);
    return places && `反映していない、範囲の外の変更: ${places}`;
  }
  function notes(r, placeOf) {
    const out = r.notices.slice();
    if (!shown(r)) return out;
    const places = r.verify.unsure.map(placeOf).filter(Boolean);
    if (places.length) out.push(`${placesText(places)}の画像は、${r.verify.noun}の位置${r.verify.tried ? `を ${r.verify.tried} 回直しましたが、` : 'が'}合っていることを確かめられませんでした。位置を確かめてください。`);
    const made = r.verify.made || { unsure: [], poor: [] };
    const doubts = made.unsure.map(placeOf).filter(Boolean);
    if (doubts.length) out.push(`${placesText(doubts)}の${made.noun}は、${made.tried ? `${made.tried} 回直しましたが、` : ''}正しくできていることを確かめられませんでした。画像を確かめてください。`);
    for (const x of made.poor) {
      const place = placeOf(x.stepId);
      if (place) out.push(`${placesText([place])}の図「${x.title}」に、読みにくい可能性がある文字があります（${x.texts.slice(0, 5).map((t) => `「${t}」`).join('')}${x.texts.length > 5 ? ` ほか ${x.texts.length - 5} か所` : ''}）。図を確かめてください。直す時は、「文字を枠に収めて」のように指示してください。`);
    }
    for (const x of r.figuresGone) {
      const place = placeOf(x.stepId);
      if (place) out.push(`${placesText([place])}の図「${x.title}」は、モザイクかトリミングをしたため、この後は、Claude への指示で文字や形を直せません。直す所がある時は、この変更を元に戻し、先に直してください。`);
    }
    return out;
  }

  return { notice, missed, incomplete, summary, notes, rejection, outsideText, outsidePlaces, missedText, cannotText, outsideChanges };
});
