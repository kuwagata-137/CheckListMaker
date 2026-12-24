// claude-protocol.js — Claude が返事に書く命令の説明・読み取り・検証（CLMProtocol。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 3 章・11 章・14.4・14.10・16 章（質問の決まり）。
// 返事は 1 行に 1 件の JSON。手順書を変える「操作」は checklist-ops.js が検証し、ここでは操作以外の「命令」（質問・画像を求める・対応できない）を扱う。
//
// 関数一覧
//   register(command)   命令 { op, cap, rule(caps), check(cmd, F), run(cmd, F, ctx), end(F, ctx) } を登録する（14.10）。同じ op は入れ替える
//                       inOrder: true の命令（まとめて編集）は、同じ返事の操作と、書いた順に行う。ほかの命令は、操作の後に行う
//                       edit: true の命令（図・合成）は、操作の並びの中に残し、下書きに適用する直前に、画像の追加に替える（claude-flow-make.js）
//                       run の戻り値 { feedback（文か、文を返す関数。返事の処理が終わる時に呼ぶ）, moves（適用で変わった画像の ID と、手順に付けた名前。下書きの apply の戻り値）, again, stuck（直させる誤りがある）, stop（処理を続けられない） }。end は省略でき、1 回の返事の命令をすべて受け取った後に 1 回呼ぶ。
//                       end の戻り値 { feedback, again（直させる誤りがある）, ok（受け取った物がある）, stop（この指示の送信を終える） }
//   aboutImages(text)   指示が、画像のことを書いているか（画像の中身を見せるかを決める）
//   filters             操作を下書きに適用する前に検査する関数の並び。fn(operations, F, { part }) → { operations, rejected: [文] }。省略できる戻り値: feedback（Claude に直させる文）、
//                       held（直さなかった時に、結果に書く理由の文）、waiting（直させる操作の並び { op, keys（直させる項目）, reason（直さなかった時の理由）, left(項目) → [理由の文, 材料]（直させる項目のほかだけが残った時の理由） }。held と同じ並び）、from（書き替えた操作 → 元の操作の Map）、reasons（理由の文 → CLMOps.reasonText の材料の Map）、whys（断った操作 → 場所を書かない理由の文の Map。反映していない操作の記録に使う）
//   unanswered(waiting, operations, ranges)   直させた操作のうち、次の返事 operations で、まだ書き直されていない物。場所（手順・画像・フェーズ・手順書）と項目ごとに対応させる
//   split(operations)   操作と命令に分ける { edits: [操作], commands: [{ no（返事の中の番号）, cmd, command }], ask（質問。ない時は null） }
//   rules(caps, { canAsk, answer })   使える命令の説明（依頼文に加える節）
//   readAsk(cmd)        質問を読む { question, options } か { error }
//   readArea(area)      画像の範囲を読む（% の x・y・w・h）。ない時は null、正しくない時は undefined
//   areaText(area)      範囲を依頼文に書く形（横 40〜95、縦 50〜95）
//   errorLine(no, op, text)   誤りの通知文の 1 行
//   fence(mark, name, text)   データを、依頼ごとに変わる区切り記号の行で囲む（6-10）
//   plain(v, max)       手順書や返事から来た短い文字を、依頼文に入れる形（1 行）にする。長い文は fence で囲む
//   unavailable(name, cap)    使えない働きの、利用者への表示文。表示しない時は空
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(() => require('../../checklist-ops.js'));
  else root.CLMProtocol = factory(() => root.CLMOps);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (ops) {
  'use strict';
  const LIMITS = { question: 200, label: 40, detail: 80, options: 4, cannot: 5, cannotText: 300, minArea: 2 };
  const table = new Map();
  const filters = [];
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  // 依頼文に入れる短い文字は、すべて checklist-ops.js の plain を通す（改行と見出しの記号をなくし、長さを切る）
  const plain = (v, max) => ops().plain(v, max);
  const clip = (v, max) => (typeof v === 'string' ? plain(v, max) : '');

  const register = (command) => { table.set(command.op, command); };
  function split(operations) {
    const out = { edits: [], commands: [], ask: null };
    (operations || []).forEach((cmd, i) => {
      const op = isObj(cmd) ? cmd.op : null;
      if (op === 'ask') { out.ask = out.ask || cmd; return; }
      if (table.has(op) && !table.get(op).edit) out.commands.push({ no: i + 1, cmd, command: table.get(op) });
      else out.edits.push(cmd);
    });
    return out;
  }
  const errorLine = (no, op, text) => `${no} 件目（${op}）: 誤り — ${text}`;

  // ---- 直させた操作と、書き直した操作の対応 ------------------------------------------------
  const PLACE = ['stepId', 'imageId', 'revisionId', 'sectionId', 'checklistId']; // 変える所の ID。先にある物で比べる
  const isPlace = (k) => k === 'op' || k === 'ref' || /Id$/.test(k);
  const REMOVES = { updateStep: ['deleteStep', 'mergeSteps'], editImage: ['removeImage'], renameSection: ['deleteSection'], updateRevision: ['removeRevision'], updateChecklist: ['deleteChecklist'], updateCover: ['deleteChecklist'] };
  function unanswered(waiting, operations, ranges = []) {
    const all = operations.filter(isObj);
    // 範囲の書き換えと手順の変更は、範囲のある手順の項目の変更として比べる。範囲の書き換えどうしは、範囲の ID で比べる
    const asStep = (x) => { const r = x.op === 'replaceRange' ? ranges.find((y) => y.id === x.range) : null; return r ? { op: 'updateStep', stepId: r.stepId, [r.field]: '' } : x; };
    const steps = all.map(asStep);
    const used = new Set(); // 追加の操作は、1 つを 1 回だけ対応させる
    const same = (a, b) => { const k = PLACE.find((x) => a[x]); return !k || a[k] === b[k] || (k === 'checklistId' && !b[k]); };
    const adds = (x) => /^(add|create|duplicate)/.test(x.op);
    const pairOf = (x) => {
      const free = all.filter((y) => y.op === x.op && !used.has(y));
      const y = (x.ref && free.find((z) => z.ref === x.ref)) || free.find((z) => same(x, z) && !(z.ref && waiting.some((w) => w.op.ref === z.ref)));
      if (y) used.add(y);
      return y ? [y] : [];
    };
    return waiting.map((w) => {
      if (w.op.op === 'replaceRange' && all.some((y) => y.op === 'replaceRange' && y.range === w.op.range)) return null;
      const x = asStep(w.op);
      const list = w.op.op === 'replaceRange' ? all : steps;
      if ((REMOVES[x.op] || []).some((name) => all.some((y) => y.op === name && same(x, y)))) return null; // 変える所がなくなった
      const answers = adds(x) ? pairOf(x) : list.filter((y) => y.op === x.op && same(x, y));
      if (!answers.length) return w;
      const left = (w.rest || Object.keys(x).filter((k) => !isPlace(k))).filter((k) => !answers.some((y) => k in y));
      return left.length ? Object.assign({}, w, { rest: left }) : null;
    }).filter(Boolean);
  }

  // ---- 質問（6-4） -------------------------------------------------------------------
  function readAsk(cmd) {
    const question = clip(cmd && cmd.question, LIMITS.question);
    const seen = new Set();
    const options = [];
    for (const o of Array.isArray(cmd && cmd.options) ? cmd.options : []) {
      const label = clip(isObj(o) ? o.label : o, LIMITS.label);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      options.push({ label, detail: clip(isObj(o) ? o.detail : '', LIMITS.detail) });
    }
    if (!question) return { error: 'question（質問）がありません' };
    if (options.length < 2) return { error: 'options（選択肢）を 2〜4 個書いてください' };
    return { question, options: options.slice(0, LIMITS.options) };
  }
  // 質問する場面は、具体的な条件と例で書く。「結果が大きく変わる時だけ」という書き方では、Claude は推測で編集した（16 章の試験）
  const ASK_RULES = [
    '- {"op":"ask","question":"質問（200 字まで）","options":[{"label":"選択肢（40 字まで）","detail":"選んだ時にすること（80 字まで。省略可）"},…]}',
    '  編集の前に、利用者へ質問する。この返事では ask の 1 行だけを書き、操作と最後の行は書かない。質問は 1 つ、選択肢は 2〜4 個。質問できるのは、1 つの指示につき 1 回だけ。操作を適用した後は、質問できない。',
    '  次のどちらかに当てはまる時は、推測で決めずに、必ず質問する。',
    '  (1) 手順・フェーズ・画像の削除、手順の統合、広い範囲の書き換えを頼まれ、その対象を、番号・名前・引用した文・画面で選んでいる手順のどれでも特定していない時。',
    '      例: 「古い手順を消して」 → どれが古い手順かは指示に書かれていない。旧システムの手順らしい物が見つかっても削除せず、候補の手順（番号と名前）を選択肢にして、どれを消すかを聞く。',
    '      例: 「いらない画像を消して」「似た手順をまとめて」 → 候補を選択肢にして聞く。',
    '  (2) 仕上がりが 2 通り以上に分かれ、どれを選ぶかで、本文か画像の大半が変わる時。',
    '      例: 「新人向けにして」 → 本文に操作を詳しく書き足すのか、画像に枠を付けるのか、用語の説明を加えるのかを聞く。',
    '      例: 「画面の説明が分かりにくいので、直して」 → 本文を書き足すのか、画像に枠を付けるのか、両方かを聞く。',
    '  次の時は質問せず、この返事で編集する。',
    '  - 対象が、番号・名前・引用した文で分かる時。例: 「手順 7 を消して」「旧システムの手順を消して」「「申請する」に枠を付けて」。',
    '  - 言い回し・文末・誤字・表記の修正。例: 「文末を「〜します」にそろえて」「誤字を直して」。',
    '  - 添付資料に、書く内容がある時。',
  ];
  function answerRules({ question, answer }) {
    return ['# 編集の前の質問と、利用者の回答',
      `質問: ${question}`,
      answer == null ? '回答: 利用者は「おまかせで編集する」を選びました。手順書の内容から最も合う方法を選び、選んだ方法を summary に書いてください。手順の削除は、対象が明らかな物だけにしてください。'
        : `回答: ${answer}`,
      'この回答に合わせて編集してください。もう一度質問することはできません。'].join('\n');
  }

  // ---- 画像を求める（6-2） --------------------------------------------------------------
  const inside = (v) => Math.min(100, Math.max(0, v));
  function readArea(area) {
    if (area == null) return null;
    if (!isObj(area) || !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(area[k]))) return undefined;
    const x = inside(area.x);
    const y = inside(area.y);
    const w = inside(area.x + area.w) - x;
    const h = inside(area.y + area.h) - y;
    return w < LIMITS.minArea || h < LIMITS.minArea ? undefined : { x, y, w, h };
  }
  const num = (v) => Math.round(v * 10) / 10;
  const areaText = (a) => `横 ${num(a.x)}〜${num(a.x + a.w)}、縦 ${num(a.y)}〜${num(a.y + a.h)}`;
  const lookList = (cmd) => (Array.isArray(cmd.images) ? cmd.images : [cmd.imageId || cmd.id].filter(Boolean)).map((x) => (typeof x === 'string' ? { id: x } : x));
  register({
    op: 'look',
    cap: 'images',
    rule: () => ['- {"op":"look","images":[{"id":"画像の ID"},{"id":"画像の ID","area":{"x":..,"y":..,"w":..,"h":..}}]}',
      '  画像の中身を見る。編集に必要な画像が、この依頼に添付されていない時に書く。対象の手順書のどの画像も見られる。次の依頼で、求めた画像を添付する。',
      '  area を書くと、その範囲を拡大し、位置の目盛りを付けて添付する（画像の左上を (0, 0)、右下を (100, 100) とした割合）。小さい文字やボタンの位置を確かめる時に使う。',
      '  見なくても編集できる手順の操作は、look と同じ返事に書いてよい。添付された画像を見れば足りる時は、書かない。'].join('\n'),
    check(cmd) {
      const list = lookList(cmd);
      if (!list.length || list.some((x) => !isObj(x) || typeof x.id !== 'string' || !x.id)) return 'images に、画像の ID を書いてください';
      return list.some((x) => readArea(x.area) === undefined) ? 'area は、x・y・w・h を 0〜100 の数で書き、w と h は 2 以上にしてください' : '';
    },
    run: async (cmd, F) => {
      // 対象の手順書だけを扱うと画面に示しているため、ほかの手順書の画像は渡さない
      const [out, list] = [true, false].map((v) => lookList(cmd).filter((x) => (!!F.draft.imageState && F.draft.imageState(x.id) === 'outside') === v));
      for (const x of list) F.looks.push({ id: x.id, area: readArea(x.area), grid: !!x.area });
      return { again: true, stuck: !list.length, feedback: out.length ? `対象の手順書にない画像です。見られるのは、下の「手順書」にある画像だけです: ${out.map((x) => plain(x.id, 80)).join(', ')}` : '' };
    },
  });

  // ---- 対応できない要望（6-7） ------------------------------------------------------------
  register({
    op: 'cannot',
    rule: () => ['- {"op":"cannot","request":"対応できない要望","reason":"理由","alternative":"代わりの方法"}',
      '  指示の一部か全部が、上の操作と命令では実現できない時に書く。できる部分は、同じ返事で編集する。できないことを、できたように書かない。',
      '  例: 動画・音声を入れる、ファイルを書き出す、印刷する。alternative には、このアプリの操作でできる方法を「〜します」の形で書く。ない時は空にする。'].join('\n'),
    check: (cmd) => (clip(cmd.request, LIMITS.cannotText) && clip(cmd.reason, LIMITS.cannotText) ? '' : 'request（要望）と reason（理由）を書いてください'),
    run: async (cmd, F) => {
      const x = { request: clip(cmd.request, LIMITS.cannotText), reason: clip(cmd.reason, LIMITS.cannotText), alternative: clip(cmd.alternative, LIMITS.cannotText) };
      if (cmd.outside === true) x.outside = true; // 選んだ範囲の外の変更が必要なため（claude-range.js の prompt）
      const list = F.result.cannot;
      if (list.length < LIMITS.cannot && !list.some((y) => y.request === x.request)) list.push(x);
      return {};
    },
  });

  // ---- 使える命令の説明 ---------------------------------------------------------------
  const usable = (command, caps) => !command.cap || !!(caps[command.cap] && caps[command.cap].ok);
  // 使えない働きのうち、その版にはある物（reason が none と range の働きは、説明にも表示にも出さない）
  const quiet = (cap) => ['none', 'range'].includes(cap.reason); // range: 選んだ範囲が文章だけのため、使わせない
  const blockedOps = (caps) => [...table.values()].filter((c) => c.cap && !usable(c, caps) && caps[c.cap] && !quiet(caps[c.cap]));
  const BLOCKED = {
    look: '- この画面では、画像の中身を見られません。画像の中身が必要な変更（枠・矢印・番号・モザイクを付けるなど）はしないでください。',
    run: '- この画面では、プログラム（run）を使えません。計算や規則に沿う一括の書き換えも、操作を 1 件ずつ書いてください。',
    figure: '- この画面では、図（figure）を作れません。図を頼まれた時は、本文の箇条書きか表で、順序や関係を表してください。',
    compose: '- この画面では、画像の合成（compose）を使えません。',
  };
  function rules(caps, { canAsk = false, answer = null } = {}) {
    const lines = ['# 命令',
      '操作のほかに、次の命令も、1 行に 1 件の JSON で書けます。必要な時だけ使ってください。',
      `指示の対象と仕上がりが分かり、必要な画像も見えている時は、${canAsk ? '質問や画像の要求をせず、' : ''}この返事に必要な操作をすべて書き、最後の行（{"done":true,…}）で終わってください。`,
      ...(canAsk ? ASK_RULES : [])];
    for (const c of table.values()) if (usable(c, caps)) lines.push(c.rule(caps));
    const blocked = blockedOps(caps);
    if (blocked.length) {
      lines.push(...blocked.map((c) => BLOCKED[c.op]).filter(Boolean),
        `  使えない働きが必要な変更を頼まれた時は、最後の行に "wanted":${JSON.stringify(blocked.map((c) => c.op))} を加えてください（必要だった物だけを書く）。`);
    }
    if (answer) lines.push('', answerRules(answer));
    return lines.join('\n');
  }

  // ---- 使えない働きの表示（6-9） ---------------------------------------------------------
  const UNAVAILABLE = {
    look: 'この画面では画像を Claude に送れないため、画像の編集は行いませんでした。画像の枠や矢印は、画像を押すと開く画像編集画面で描けます。',
    run: '計算をまとめて行えないため、Claude が 1 件ずつ書き換えました。計算の結果を確かめてください。',
    figure: 'この画面では図を作れません。Word などで作った図は、画像として手順に貼れます。',
    compose: 'この画面では画像を合成できません。画像は、1 つの手順に何枚も貼れます。',
  };
  // 途中で使えなくなり、それまでの編集は反映した時の文
  const UNAVAILABLE_PART = {
    look: '途中から画像を Claude に送れなくなったため、画像の編集の一部は行っていない場合があります。画像の枠や矢印は、画像を押すと開く画像編集画面で描けます。',
  };
  // 何も変更しなかった時の文
  const UNAVAILABLE_NONE = {
    run: 'この画面では、計算をまとめて行えません。対象の手順を減らして、もう一度指示してください。',
  };
  const unavailable = (name, cap, { part = false, none = false } = {}) => (cap && !cap.ok && !quiet(cap) ? (part && UNAVAILABLE_PART[name]) || (none && UNAVAILABLE_NONE[name]) || UNAVAILABLE[name] || '' : '');

  // ---- 画像の中身を見せるか（docs/spec-ai-panel.md 2.2） ------------------------------------
  // 画像の編集を頼んでいると読める指示（この時だけ、画像そのものを Claude に添付する。2.2）
  const IMAGE_WORDS = /画像|写真|スクショ|スクリーンショット|図形|矢印|四角|枠|囲|丸|×印|バツ|印を|モザイク|ぼかし|隠し|隠す|トリミング|切り抜|切り取|吹き出し|番号を(?:付|つけ|振|ふ|入れ|置)|[①-⑳]|注釈|マーク|強調|目立|マスクし|黒塗/;
  // 画像と関係のない言い回し。ここに合う所を除いてから、上の言葉を探す。「丸ごと削除して」で画像も送ると、依頼が 2 回になるためである。
  // 画像の指示を見落とす方が困るため、画像の指示にも使う言い方（周囲・チェックマーク・強調・矢印ボタンなど）は入れない
  // 範囲・番号・印・枠組みは、どちらにも使うため、後に続く言葉まで見て、文章の指示と分かる時だけ除く
  const TALK = '(?:手順|説明|時|場合|作業|方法|ルール|こと|よう|と書|と記)'; // 「受付番号を付ける手順」「社印を押す所の説明」「実印をもらうと書いて」
  const NOT_IMAGE = new RegExp([
    '丸(?:ごと|々|投げ|暗記|一日|め[るてた])', '枠組み?(?!み?[をがにでは]?(?:付|つけ|描|かい|入れ|囲|示|足|引))', '(?:予算|時間|採用|募集|予約|定員|申込|申し込み)枠', '雰囲気', '矢印キー', '切り取り線(?!を?(?:付け|つけ|描い|入れ|引い)て)',
    '(?:印刷|適用|業務|担当|影響|権限|責任)範囲', '手順[ 　]*[0-9０-９]+[ 　]*(?:[〜～~-]|から)[ 　]*[0-9０-９]+[ 　]*の?範囲',
    '範囲(?![^。、\\n]{0,8}(?:拡大|残|消|塗|赤|青|黄|黒|目立|見え|ぼか|隠|付け|つけ|描|切|示|マスク))(?=[^。、\\n]{0,12}(?:書|追記|記載|説明|選|まとめ))',
    '隠し(?:ファイル|フォルダー?|シート)', '(?:ブック|ベンチ|トレード)マーク', 'マーク(?:ダウン|シート|アップ)',
    `(?:認|社|実|角|受領|検|訂正|割|公|職|代表者?|銀行)印を(?=(?:押|捺|もら|受け|取|用意|準備|依頼)[^。、\\nを]{0,10}${TALK})`,
    `(?:手順|申請|受付|受注|発注|注文|伝票|請求書?|社員|職員|顧客|会員|電話|郵便|口座|管理|文書|契約|整理|部品|製品|品|型)番号を(?=(?:付け|つけ|振|ふ|入れ|置)[^。、\\nを]{0,10}${TALK})`,
    // フェーズ名の頭の番号（「④のフェーズ」「④の旧システムのフェーズ」「④ 旧システムでの申請」）。「①を置いて」「①、②を付けて」は、画像の番号
    '[①-⑳](?:[ 　]*[と・、〜～-][ 　]*[①-⑳])*(?![をにはが])(?=[^。、\\nをに①-⑳]{0,30}(?:フェーズ|セクション)|[ 　]*の?手順)', '(?:フェーズ|セクション)[ 　]*[「『]?[①-⑳]',
    '[①-⑳][ 　]+(?!(?:付け|つけ|置い|振っ|描い)て)(?=[^ 　をにはがのと、。\\n])',
  ].join('|'), 'g');
  const COLORED = /(?:赤|青|黄|緑|黒|白|紫|オレンジ|太|細|点線)[いのく色]{0,2}枠組/; // 「赤い枠組みにして」は、画像の枠
  const aboutImages = (text) => COLORED.test(text) || IMAGE_WORDS.test(text.replace(NOT_IMAGE, ' '));

  // ---- データを囲む（6-10） ------------------------------------------------------------
  function fence(mark, name, text) {
    const body = String(text == null ? '' : text);
    if (!mark) return body;
    return `----- ${name} ここから（区切り記号 ${mark}） -----\n${body.split(mark).join('')}\n----- ${name} ここまで（区切り記号 ${mark}） -----`;
  }

  return { LIMITS, aboutImages, register, filters, unanswered, split, usable, rules, readAsk, readArea, areaText, errorLine, fence, plain, unavailable, clip, commandOf: (op) => table.get(op) || null };
});
