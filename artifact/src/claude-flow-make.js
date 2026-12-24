// claude-flow-make.js — プログラム・図・合成を、指示の処理（CLMFlow）につなぐ（CLMFlowMake）
//
// 仕様: docs/design-ai-editing.md 8 章・9 章・14.10（基準 8-1〜8-5）
//   run      隔離した場所（claude-sandbox.js）で動かし、返った操作を、Claude が書いた操作と同じ所で確かめてから下書きに入れる
//   figure・compose  操作の並びの中に残し、下書きに入れる直前に画像を作って、画像の追加か作り直し（印 MADE が付いた操作）に替える
//   使えるかどうかは、使える働きの判定（CLMFlow.probes）で、指示を送る前に確かめる
//
// 関数一覧
//   sampleText(before, after)   プログラムの前と後で変わった手順の見本（先頭・中央・末尾から LIMITS.samples 件まで）
//   missedTexts(list)           作れなかった物の文（「図「○○」は追加していません。」と、理由と、次にする事）
//   howText(spec)               合成の仕方を表す文（「画像 2 枚を横に並べる」など。変更の一覧に書く）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./claude-flow.js'), require('./claude-protocol.js'), require('./claude-job.js'), () => ({
      ops: require('../../checklist-ops.js'), sandbox: require('./claude-sandbox.js'), figure: require('./claude-figure.js'), compose: require('./claude-compose.js'), changes: require('./claude-changes.js'), texts: require('./claude-result-text.js') }));
  } else root.CLMFlowMake = factory(root.CLMFlow, root.CLMProtocol, root.CLMJob, () => ({ ops: root.CLMOps, sandbox: root.CLMSandbox, figure: root.CLMFigure, compose: root.CLMCompose, changes: root.CLMChanges, texts: root.CLMResultText })); // 使う時に参照する
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Flow, Protocol, Job, lib) {
  'use strict';
  const LIMITS = { samples: 20, value: 200, title: 60, svgText: 60000, reasons: 20 };
  const TEXT = {
    run: 'まとめて編集しています',
    figure: '図を作成しています',
    compose: '画像を合成しています',
    noRun: 'この画面ではプログラムを使えないことが分かりました。操作を 1 件ずつ書いてください。',
    empty: '変更する操作が 1 件も返りませんでした。条件を確かめて直してください。変える所がない時は、その理由を summary に書いて終わってください。',
  };
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const { clip } = Protocol;
  const idOf = (v) => (typeof v === 'string' ? v : '');
  const stepOf = (imageId) => imageId.replace(/#\d+$/, '');

  // ---- 作れなかった理由（利用者に見せる文） ---------------------------------------------------
  // どれも、理由と、次にする事を書く（一覧は docs/design-ai-editing.md 9.4）。{V} は「作れませんでした」か「直せませんでした」
  const WHY = {
    grow: '図の上に枠などが描いてあるため、図を広げられませんでした。画像編集で枠を消してから、もう一度指示してください。',
    shrink: '図の上に枠などが描いてあるため、図を小さくできませんでした。画像編集で枠を消してから、もう一度指示してください。',
    edited: 'モザイクかトリミングをした図は、指示で直せません。新しい図を作るように指示してください。',
    other: '指定した画像は Claude が作った図ではないため、指示で直せません。新しい図を作るように指示してください。',
    gone: '直す図が見つかりませんでした。図がある手順を選んで、もう一度指示してください。',
    outside: '指定した画像が、対象の手順書にないため、{V}。使う画像がある手順書を対象に選んで、もう一度指示してください。',
    step: '入れる手順が分からないため、{V}。手順の番号を書いて、もう一度指示してください。',
    unseen: '図の今の内容を読み込む前に終わったため、{V}。図がある手順を選んで、もう一度指示してください。',
    format: 'Claude の書いた図に誤りがあるため、{V}。図に入れる内容を具体的に書いて、もう一度指示してください。',
    size: '図の内容が多いか、図の大きさが範囲を超えているため、{V}。内容を減らすか、図を 2 つに分けて、もう一度指示してください。',
    render: '図を画像に変換できないため、{V}。もう一度指示してください。',
    layout: '並べ方か、拡大する範囲の指定に誤りがあるため、{V}。使う画像と範囲を具体的に書いて、もう一度指示してください。',
    image: '使う画像を読み込めないため、{V}。画像が手順に表示されていることを確かめて、もう一度指示してください。',
    old: '前の指示で合成した画像は、そのままでは直せません。元の画像から合成し直すように指示してください。',
    edit: '使う画像を同時に編集したため、{V}。合成だけを、もう一度指示してください。',
    off: '', // 使えない画面の文は、Protocol.unavailable が出す
    run: '対象の手順を減らすか、条件を具体的に書いて、もう一度指示してください。',
    byHand: 'Claude が 1 件ずつ書き換えた所がある時は、計算の結果を確かめてください。',
  };
  // 後で、ほかの物が作れた時は、次にする事（WHY の最後の文）の前に、この文を入れる。題を変えて作り直した物か、別の物かは、アプリでは見分けられない
  const MAYBE = { figure: '追加した図', compose: '追加した画像', run: 'まとめて編集した結果' };
  const nextOf = (x) => (x.maybe && x.why !== 'byHand' ? WHY[x.why].replace(/[^。]+。$/, (next) => `${MAYBE[x.kind]}で足りる時は、このままで構いません。足りない時は、${next}`) : WHY[x.why]);
  // 反映の前の確認に書く、短い理由（WHY の最初の文）
  const shortWhy = (why, fix) => (WHY[why] ? WHY[why].split('。')[0].replace('{V}', fix ? '直せませんでした' : '作れませんでした') : 'この画面では使えません');
  const RUN_TITLE = '計算と書き換え';
  const NO_CHANGE = '変更する所が見つかりませんでした';
  const NAMES = { figure: '図', compose: '合成した画像' };
  // まとめて編集で受け付けなかった理由。書いた操作を受け付けなかった時と同じ文にし、同じ文は 1 回だけ、2 つまで書く
  function whyText(reasons) {
    const list = [...new Set((reasons || []).filter((x) => typeof x === 'string').map((x) => lib().texts.rejection(x)))];
    return list.length ? `受け付けなかった操作の理由は、${list.slice(0, 2).map((x) => `「${x}」`).join('と')}${list.length > 2 ? `（ほか ${list.length - 2} 件）` : ''}です。` : '';
  }
  // 「図「申請の流れ」は追加していません。」に、理由と次にする事を続ける。x: { kind, title, fix（直す指示か）, why }。同じ理由の物は、1 つの文にまとめる
  function missedTexts(list) {
    const by = new Map();
    for (const x of list) {
      const end = x.kind === 'run' ? `${x.turn ? `は、${x.turn > 2 ? `${x.turn - 1} 回目までの` : '1 回目の'}変更だけを反映しました。${x.turn} 回目は` : 'は'}、まとめて編集できませんでした。${whyText(x.reasons)}` : x.fix ? 'は直していません。' : 'は追加していません。';
      const tail = end + (x.why === 'run' && whyText(x.reasons) ? '条件を具体的に書いて、もう一度指示してください。' : nextOf(x)).replace('{V}', x.fix ? '直せませんでした' : '作れませんでした');
      by.set(tail, (by.get(tail) || new Set()).add(x.kind === 'run' ? `「${x.title || RUN_TITLE}」` : `${NAMES[x.kind]}${x.title ? `「${x.title}」` : ''}`));
    }
    return [...by].map(([tail, names]) => [...names].join('と') + tail);
  }

  // ---- 使える働き ------------------------------------------------------------------------
  // 前に確かめた結果がある時は、待たずに使う（返事のない画面で、指示のたびに待たせないため）。確かめ直しは裏で続ける
  let sandbox = null;
  Flow.probes.run = async () => {
    const check = lib().sandbox.available().then((r) => { sandbox = { ok: r.ok, reason: r.ok ? null : 'unsupported' }; return sandbox; });
    return sandbox || check;
  };
  Flow.probes.figure = async () => ((await lib().figure.available()) ? { ok: true, reason: null } : { ok: false, reason: 'unsupported' });
  Flow.probes.compose = async () => {
    const ok = typeof document !== 'undefined' && !!document.createElement('canvas').getContext('2d');
    return { ok, reason: ok ? null : 'unsupported' };
  };

  // ---- 命令の説明 -------------------------------------------------------------------------
  Protocol.register({
    op: 'run',
    inOrder: true, // 同じ返事の操作と、書いた順に行う（claude-flow.js の handle）
    cap: 'run',
    rule: () => ['- {"op":"run","title":"プログラムですること（40 字まで）","code":"const out = []; …; return out;"}',
      '  JavaScript のプログラムで、まとめて編集する。計算（時間の合計・日付・番号の付け直し）と、同じ規則に沿う多くの手順（目安は 10 件以上）の書き換えに使う。文章の言い回しを考える書き換えと、数件の変更には使わず、操作を書く。',
      '  code は関数の中身（20KB まで）。変数 data = { today, checklistId, selectedStepIds, checklists }（checklists は「手順書」の JSON と同じ形で、対象の全体）を読み、操作の配列を return する。返せるのは、上の「操作」のうち addImage を除いた物だけ。変わる手順の操作だけを返す。',
      '  使えるのは、JavaScript の標準の計算・文字列・日付・正規表現だけ。通信・画面・保存の機能はない。3 秒で止まる。body は HTML のため、タグを壊さないように書き換える。',
      '  1 件でも正しくない操作があれば、全部を適用せず、誤りを次の依頼で伝える。成功すると、件数と見本を次の依頼で伝える。1 つの返事に run は 1 つだけ書く。',
      '  同じ返事の操作と run は、書いた順に行う。data は、run より前に書いた操作を反映した後の内容になる。run が誤りの時も、後に書いた操作は反映する。'].join('\n'),
    check: (cmd) => (typeof cmd.code === 'string' && cmd.code.trim() ? '' : 'code に、プログラムを書いてください'),
    run: (cmd, F, ctx, entry) => F.make.run(cmd, F, ctx, entry),
  });
  Protocol.register({
    op: 'figure',
    cap: 'figure',
    edit: true,
    rule: () => ['- {"op":"figure","stepId":"手順の ID","index":0,"title":"図の題（40 字まで）","svg":"<svg xmlns=\\"http://www.w3.org/2000/svg\\" viewBox=\\"0 0 960 540\\" width=\\"960\\" height=\\"540\\">…</svg>"}',
      '  流れ図・構成図・関係図などの図を作り、手順の画像として追加する。index は入れる位置（0 が先頭。省略すると最後）。図は、頼まれた時と、図を作ると答えた時だけ作る。',
      '  前に figure で作った図（「手順書」の画像に figure がある物）を直す時は、stepId の代わりに "imageId":"画像の ID" を書き、元の SVG を直した図の全体を書く。元の SVG が下にない時は、先に look でその画像を求める。',
      '  使える要素は svg・g・rect・circle・ellipse・line・polyline・polygon・path・text・tspan・defs・marker・linearGradient・radialGradient・stop だけ。色は、要素ごとに fill="#RRGGBB"・stroke="#RRGGBB" の属性で書く（style 要素・class・var() は使わない）。',
      '  文字は後ろの色とはっきり違う色にし、図形の中に収める。日本語 1 文字の幅は、font-size と同じ。長い文は tspan で行を分ける。文字は 16 以上の大きさにする。大きさは 200〜2,400。',
      '  誤りを伝えられて書き直す時は、同じ stepId（か imageId）と、同じ title を書く。'].join('\n'),
  });
  Protocol.register({
    op: 'compose',
    cap: 'compose',
    edit: true,
    rule: () => ['- 画像の合成。手順書の画像から、新しい画像を 1 枚作って追加する。元の画像は消さずに残す（置き換えを頼まれた時だけ、removeImage も書く）',
      '  {"op":"compose","kind":"join","images":["画像の ID","画像の ID"],"direction":"row"}  2〜4 枚を並べる。direction は row（横）か column（縦）。"gap"（間。0〜20）と "background"（"#RRGGBB"）は省略できる',
      '  {"op":"compose","kind":"inset","image":"画像の ID","from":{"x":..,"y":..,"w":..,"h":..},"to":{"x":..,"y":..,"w":..},"border":{"color":"#ff3b30","width":3}}  from の範囲を拡大して、to の場所に貼る。大事な所と from に重ならない場所に貼る',
      '  {"op":"compose","kind":"pad","image":"画像の ID","top":0,"right":30,"bottom":0,"left":0,"background":"#ffffff"}  余白を広げる',
      '  位置と大きさは、元の画像の幅と高さを 100 とした割合。追加する場所は、元の画像のすぐ後ろ。変える時は "stepId" と "index" を書く。同じ返事で枠などを付けた画像は使えないため、付けた後の返事で合成する。',
      '  何回かに分けて合成した時は、途中で作った画像を removeImage で消す。残すのは、元の画像と、完成した画像だけ。',
      '  前の指示で合成した画像を直す時は、元の画像から新しく合成し、前に合成した画像を removeImage で消す。'].join('\n'),
  });

  function howText(spec) {
    if (spec.kind === 'join') return `画像 ${spec.images.length} 枚を${spec.direction === 'column' ? '縦' : '横'}に並べる`;
    return spec.kind === 'inset' ? '一部を拡大して貼る' : '余白を広げる';
  }

  // ---- プログラムの結果の見本 -----------------------------------------------------------------
  const FIELDS = [['text', '内容'], ['caution', '注意'], ['note', 'メモ'], ['time', '時間'], ['body', '本文'], ['done', 'チェック']];
  function sampleText(before, after) {
    const stepsIn = (lists) => new Map(lists.flatMap((c) => (c.sections || []).flatMap((s) => (s.steps || []).map((st) => [st.id, { st, place: `${c.id}:${s.id}` }]))));
    const [a, b] = [stepsIn(before), stepsIn(after)];
    const cut = (v) => { // 変わった所が見えるように、長い値は、違いの始まる所の前後を書く
      const s = String(v == null ? '' : v);
      return (from) => { const at = Math.max(0, Math.min(from - 40, s.length - LIMITS.value)); return `「${at ? '…' : ''}${s.slice(at, at + LIMITS.value)}${at + LIMITS.value < s.length ? '…' : ''}」`; };
    };
    const lines = [];
    for (const [id, { st, place }] of b) {
      const old = a.get(id);
      if (!old) { lines.push(`手順 ${st.no}（追加）: ${cut(st.text)(0)}`); continue; }
      const diffs = FIELDS.filter(([k]) => (old.st[k] || '') !== (st[k] || '')).map(([k, name]) => {
        const [x, y] = [old.st[k], st[k]].map((v) => String(v == null ? '' : v));
        let i = 0;
        while (i < x.length && x[i] === y[i]) i += 1;
        return `${name} ${cut(x)(i)} → ${cut(y)(i)}`;
      });
      if (JSON.stringify(old.st.images) !== JSON.stringify(st.images)) diffs.push('画像を変更');
      if (old.place !== place) diffs.push('位置を変更');
      if (diffs.length) lines.push(`手順 ${st.no}: ${diffs.join('、')}`);
    }
    for (const [id, { st }] of a) if (!b.has(id)) lines.push(`手順 ${st.no}（変更前の番号。削除）: ${cut(st.text)(0)}`);
    const n = lines.length;
    if (n <= LIMITS.samples) return lines.join('\n');
    const third = Math.floor(LIMITS.samples / 3);
    const mid = Math.floor((n - third) / 2);
    return [...lines.slice(0, third), '（略）', ...lines.slice(mid, mid + third), '（略）', ...lines.slice(n - (LIMITS.samples - third * 2))].join('\n');
  }

  // ---- 1 件の指示の分 -----------------------------------------------------------------------
  Flow.parts.push((F) => {
    const { o, result, limits } = F;
    const { MADE } = lib().ops;
    const seen = new Set(); // Claude に渡した図の元の SVG。見ていない図を、想像で書き直させないため
    const asked = new Set(); // look で求めた画像
    const done = []; // 実行して適用したプログラム { title, count, code }
    let made = []; // 作れた図と合成の操作（JSON）。同じ物をもう一度作った時は、前の誤りを直した事にしない
    let lost = []; // 直していない誤り { kind, place（直す画像の ID か、追加する手順の ID）, title, fix（直す指示か）, why（WHY の名前）, uses（合成の仕方と使う画像）, maybe（後で、ほかの物が作れた）, reasons（まとめて編集で受け付けなかった理由）, turn（同じ題の何回目か。1 回目は書かない）, code, round（返事の番号） }
    let runFails = 0;
    let byHand = false; // まとめて編集できなかった後に、Claude が操作を 1 件ずつ書いた
    let hints = []; // 案の中で作れなかった理由。案の説明（利用者に見せる）には短く書くため、Claude には次の依頼で伝える
    // 手順別AI編集と指摘の修正は、使える操作が決まっているため、使わせない
    const limited = () => !!(F.job && F.job.only && F.job.only.ops);
    const capOf = (name) => (o.caps && o.caps[name]) || { ok: false, reason: 'none' };
    // 変更できる所を、選んだ範囲の中に限る時（docs/design-ai-editing.md 6 章）。文章の範囲だけの時は、画像を作る操作とプログラムを使わせない
    const limit = (o.draft && o.draft.ranges) || null;
    const wordsOnly = !!limit && !limit.some((r) => r.kind === 'image');
    const spotsOf = (draft) => (limit && draft.rangeImages ? draft.rangeImages() : []); // 選んだ画像の、今の位置
    const pictures = () => !!(o.caps && o.caps.images && o.caps.images.ok);
    const live = (name, off = () => null) => ({ // off: 使わせない時の理由（none と range は、説明にも、使えない働きの表示にも出さない）
      get ok() { return capOf(name).ok && !limited() && !wordsOnly && !off(); },
      get reason() { return limited() ? 'none' : off() || (wordsOnly && capOf(name).ok ? 'range' : capOf(name).reason); },
    });
    const caps = {
      run: live('run', () => (o.compare || runFails > limits.fixes ? 'none' : null)), // 案を比べる時は、案の中に操作を書かせる
      figure: live('figure'),
      compose: live('compose', () => (pictures() ? null : 'unsupported')), // 画像を見ないと、並べる順と範囲を決められない
    };
    const blockCap = (name) => { if (o.caps.block) o.caps.block(name); else Object.assign(o.caps[name], { ok: false, reason: 'blocked' }); F.wanted.add(name); };

    const wrong = (why, text, more) => Object.assign(new Error(text), { make: true, why }, more);
    const STATE = { edited: '図の元の SVG がない（モザイクかトリミングをしたか、figure で作った図ではない）', other: 'figure で作った図ではない', outside: '対象の手順書にない画像の', gone: '見つからない' };
    // 追加する手順がない時は、画像を作る前に断る。同じ返事で作る手順（ref）は、下書きに入れる時に確かめる
    const checkStep = (draft, id, refs) => { if (id && draft.hasStep && !draft.hasStep(id) && !refs.has(id)) throw wrong('step', `手順「${clip(id, 80)}」が見つかりません。stepId に、下の「手順書」にある手順の ID を書いてください`); };
    function refsIn(v, out = new Set()) {
      if (Array.isArray(v)) v.forEach((x) => refsIn(x, out));
      else if (isObj(v)) { if (typeof v.ref === 'string') out.add(v.ref); refsIn(v.steps, out); refsIn(v.sections, out); }
      return out;
    }
    // 作った画像の参照。この指示で作った物だけ
    const refAt = (draft, imageId, kind) => { for (const [ref, x] of F.drawn) if (x.made && x.made.kind === kind && (x.draft || F.draft) === draft && draft.imageIdOf(ref) === imageId) return ref; return null; };

    async function figure(draft, op, { refs }) {
      const imageId = idOf(op.imageId);
      if (!imageId && !idOf(op.stepId)) throw wrong('step', 'stepId（追加する手順）か imageId（直す図）を書いてください');
      if (limit && !refAt(draft, imageId, 'figure') && !spotsOf(draft).some((p) => `${p.stepId}#${p.index}` === imageId)) throw wrong('range', imageId ? '直せるのは、選んだ範囲の画像だけです' : '選んだ範囲の中だけを変更するため、新しい図は追加できません');
      if (!imageId) checkStep(draft, op.stepId, refs);
      let now = null;
      if (imageId) {
        now = draft.figureOf(imageId);
        const state = now ? '' : draft.imageState(imageId) || 'gone';
        if (!now) throw wrong(state, `画像「${clip(imageId, 80)}」は、${STATE[state]}ため、直せません。${state === 'gone' || state === 'outside' ? '下の「手順書」にある画像の ID を書いてください' : '新しい図を作る時は、stepId を書いてください'}`);
        if (!seen.has(now.svg)) { asked.add(imageId); throw wrong('unseen', '元の SVG を見ずに書いた図は使えません。下に付けた元の SVG を直して、もう一度書いてください', { later: true }); }
      }
      if (typeof op.svg !== 'string' || !op.svg.trim()) throw wrong('format', 'svg に、図の全体を書いてください');
      const r = await lib().figure.make(op.svg);
      if (!r.ok) {
        if (r.error.kind === 'start') { blockCap('figure'); throw wrong('off', 'この画面では図を作れません。本文の箇条書きか表で表してください', { later: true }); }
        throw wrong({ size: 'size', render: 'render' }[r.error.kind] || 'format', r.error.message);
      }
      if (now && now.marked) {
        const old = lib().figure.clean(now.svg);
        if (old.ok && (old.width !== r.width || old.height !== r.height)) throw wrong(r.width < old.width || r.height < old.height ? 'shrink' : 'grow', `図の上に図形が描いてあるため、大きさを変えられません。${old.width}×${old.height} で書いてください`);
      }
      const title = clip(op.title, LIMITS.title) || (now && now.title) || '図';
      const note = lib().figure.noteText(r);
      seen.add(r.svg);
      const made = { kind: 'figure', title, svg: r.svg, data: r.dataUrl, how: '', poor: r.poor || [], note };
      // 画像を見せられない画面では、画像での確認の代わりに、読みにくい所をここで直させる
      const tell = !F.caps.images.ok && made.poor.length ? `図「${title}」を作りましたが、読みにくい所があります。figure に "imageId" を書いて直してください（画像の ID は、下の「手順書」にあります）。\n${Protocol.fence((o.common || {}).mark, '読みにくい所', note)}` : '';
      return { operation: imageId ? { op: 'remakeImage', imageId, [MADE]: made } : { op: 'addImage', stepId: op.stepId, index: op.index, data: r.dataUrl, [MADE]: made }, tell };
    }

    async function compose(draft, op, { edited, refs: created }) {
      const { op: _op, imageId: id, stepId, index, ...items } = op;
      const imageId = idOf(id);
      const Compose = lib().compose;
      let spec = items;
      const refs = new Map();
      if (imageId) {
        const ref = refAt(draft, imageId, 'compose');
        if (!ref) throw wrong('old', '直せるのは、この指示で合成した画像だけです。新しい合成として書いてください');
        const old = F.drawn.get(ref).made;
        spec = Object.assign({}, old.spec, items);
        if (spec.kind === old.spec.kind) old.refs.forEach((v, k) => refs.set(k, v)); // 後の操作で画像の ID が変わっても、同じ画像を使う
      }
      const ids = Compose.imageIds(spec);
      const spots = spotsOf(draft);
      const spot = spots.find((p) => ids.includes(`${p.stepId}#${p.index}`)) || spots[0]; // 範囲に限る時は、選んだ画像のすぐ後ろに追加する
      if (limit && !imageId && (!spot || (idOf(stepId) && stepId !== spot.stepId) || (Number.isInteger(index) && index !== spot.index + 1))) throw wrong('range', '選んだ範囲の中だけを変更するため、合成した画像は、選んだ画像のすぐ後ろにだけ追加できます。stepId と index を書かずに、もう一度書いてください');
      const far = ids.filter((x) => !refs.has(x) && draft.imageState && draft.imageState(x) === 'outside');
      if (far.length) throw wrong('outside', `対象の手順書にない画像です: ${far.map((x) => clip(x, 80)).join(', ')}。下の「手順書」にある画像だけを使ってください`);
      if (!imageId) checkStep(draft, idOf(stepId), created);
      if (ids.some((x) => edited.has(x) && !refs.has(x))) throw wrong('edit', '同じ返事で変えた画像は、まだ使えません。変えた後の画像を使って、次の返事で合成してください', { later: true });
      const r = await Compose.make(spec, async (x) => {
        if (refs.has(x)) return draft.urlOf(refs.get(x));
        const full = await draft.fullImage(x);
        refs.set(x, full.ref);
        return full.url;
      });
      if (!r.ok) {
        if (r.error.kind === 'start') { blockCap('compose'); throw wrong('off', 'この画面では画像を合成できません', { later: true }); }
        throw wrong(r.error.kind === 'image' ? 'image' : 'layout', r.error.message);
      }
      const made = { kind: 'compose', title: '', svg: '', data: r.dataUrl, how: howText(spec), spec, refs, round: F.replies, note: r.notes.join('\n') };
      if (imageId) return { operation: { op: 'remakeImage', imageId, [MADE]: made } };
      const to = limit ? spot.stepId : idOf(stepId) || stepOf(ids[0]);
      const places = ids.filter((x) => stepOf(x) === to).map((x) => Number(x.slice(to.length + 1)) + 1).filter(Number.isInteger);
      const at = limit ? spot.index + 1 : Number.isInteger(index) ? index : places.length ? Math.max(...places) : undefined;
      return { operation: { op: 'addImage', stepId: to, index: at, data: r.dataUrl, [MADE]: made } };
    }

    // 後の返事の物（list: 作れた物か、また誤った物）に対応する記録を、直していない誤りから外す。
    // 対応が確かな時だけ外す。確かでない時は残す（作れなかった事が結果から消えるより、作れたのに失敗も残る方が、害が小さい）
    function settle(list, ok) {
      const rest = new Set(list);
      const take = (x) => { lost = lost.filter((y) => y !== x); };
      const pair = (test) => { for (const w of rest) { const x = lost.find((y) => y.kind === w.kind && y.round !== w.round && test(y, w)); if (x) { take(x); rest.delete(w); } } };
      const same = (x, w) => x.kind === w.kind && !!x.place && x.place === w.place; // 同じ画像を直す物か、同じ手順に追加する物
      const titled = (x, w) => !!x.title && x.title === w.title;
      pair((x, w) => same(x, w) && titled(x, w));
      // 題が違っても、同じ所の誤りと、後の返事の物の数が合う時は、その書き直しとみなす
      for (const w of [...rest]) {
        const [old, now] = [lost.filter((x) => x.round !== w.round && same(x, w)), // 同じ返事の物は、書き直しではない
          [...rest].filter((x) => same(x, w))];
        if (old.length && old.length <= now.length) { old.forEach(take); now.slice(0, old.length).forEach((x) => rest.delete(x)); }
      }
      pair((x, w) => (x.kind === 'run' || x.why === 'step') && titled(x, w)); // 場所がない物は、題で見分ける
      pair((x, w) => x.why === 'step' && !!x.uses && x.uses === w.uses); // 合成には題がないため、追加する場所の誤りは、使う画像と仕方で見分ける
      // 直せない図の代わりに、同じ手順に新しい図を作った
      if (ok) pair((x, w) => x.fix && !w.fix && ['edited', 'other', 'gone', 'old'].includes(x.why) && stepOf(x.place) === w.place);
      if (ok) for (const w of rest) if (!w.fix) for (const x of lost) if (x.kind === w.kind) x.maybe = true;
    }
    const usesOf = (spec) => JSON.stringify([spec.kind, lib().compose.imageIds(spec).sort()]); // 合成の仕方と、使う画像
    // 図と合成の対象 { key, n }。後の操作で直ったかを見分ける（claude-flow-range.js の missedOf）。図と合成の作り直しは、直す画像。新しい合成は、合成の仕方と使う画像。
    // 画像は、位置が変わっても同じ物を指す名前で書く。決められない時と、範囲を選んでいない時は null
    function goalOf(draft, op) {
      if (!limit || !draft.imageKey) return null;
      const fix = idOf(op.imageId);
      const ids = fix ? [fix] : op.op === 'compose' ? lib().compose.imageIds(op) : [];
      const keys = ids.map((id) => draft.imageKey(id));
      return keys.length && keys.every(Boolean) ? { key: JSON.stringify([op.op, fix ? '作り直し' : op.kind, ...keys.sort()]), n: 1 } : null;
    }
    async function convert(S, draft, operations) {
      const out = { operations: [], failed: [], notes: [], denied: [], from: new Map() };
      const edited = new Set(); // 前の行で変えた画像
      const settled = [];
      const failed = [];
      const known = { edited, refs: refsIn(operations) };
      for (const [i, op] of operations.entries()) {
        const kind = isObj(op) ? op.op : '';
        if (kind !== 'figure' && kind !== 'compose') {
          if (kind === 'editImage') edited.add(op.imageId);
          out.operations.push(op);
          continue;
        }
        const place = idOf(op.imageId) || idOf(op.stepId) || stepOf(idOf(kind === 'compose' ? lib().compose.imageIds(op)[0] : ''));
        const fix = !!idOf(op.imageId);
        const title = clip(op.title, LIMITS.title) || (fix && kind === 'figure' && (draft.figureOf(op.imageId) || {}).title) || '';
        const uses = kind === 'compose' && !fix ? usesOf(op) : '';
        const ref = idOf(op.imageId) ? refAt(draft, op.imageId, kind) : null;
        const round = F.replies;
        F.goals.set(op, goalOf(draft, op));
        try {
          if (o.signal && o.signal.aborted) throw Job.cancelError();
          if (caps[kind].reason === 'range') throw wrong('range', `選んだ範囲の文章だけを変更するため、${kind} は使えません`);
          if (!caps[kind].ok) { if (caps[kind].reason !== 'none') F.wanted.add(kind); throw wrong('off', `この画面では ${kind} を使えません`, { later: true, blocked: true }); }
          S.progress({ phase: 'edit', label: TEXT[kind] });
          const r = await (kind === 'figure' ? figure : compose)(draft, op, known);
          if (idOf(op.imageId)) edited.add(op.imageId);
          out.operations.push(r.operation);
          out.from.set(r.operation, op);
          if (r.tell) out.notes.push(r.tell);
          const text = JSON.stringify(op);
          if (!made.includes(text)) settled.push({ kind, place, title, fix, uses, round });
          made.push(text);
        } catch (e) {
          if (!e || !e.make) throw e;
          if (e.why === 'range') { // 選んだ範囲の外の変更。結果とカードの文は、ほかの操作と同じに、断った場所から作る
            out.denied.push({ op: kind === 'figure' && fix ? 'figureFix' : kind, stepId: stepOf(place), fields: null, uses, ref, why: e.message, reason: `${i + 1} 件目（${kind}）: ${e.message}`, round, source: op });
            continue;
          }
          const mine = !ref && !o.compare && !e.blocked ? { kind, place, title, fix, uses, round, why: e.why } : null;
          out.failed.push({ op, name: kind === 'figure' && fix ? 'figureFix' : kind, stepId: stepOf(place), reason: shortWhy(e.why, fix), text: `${kind}${title ? `「${title}」` : ''}: 誤り — ${e.message}`, later: !!e.later, ref, why: e.message, short: missedTexts([{ kind, title, fix, why: e.why }])[0] });
          // 前に作った画像を直せなかった時は、その画像が残る。案の時は、案の説明に理由を書く。使えない画面の時は、使えない働きの文を表示する
          if (o.compare) hints.push(Protocol.plain(out.failed[out.failed.length - 1].text, 500));
          if (mine) failed.push(mine);
        }
      }
      settle(settled, true);
      settle(failed, false); // 直した物がまた誤りの時は、数を増やさない
      lost.push(...failed);
      return out;
    }

    // ---- プログラム ----
    const scopeIds = () => { const sc = F.job.scope || {}; return sc.target === 'all' ? undefined : sc.checklistIds || []; };
    const read = async () => { const r = await F.draft.getMany(scopeIds(), { stepIds: [] }); return (r && r.checklists) || []; };
    // entry: 操作の結果の記録（F.journal）の、この命令の分。結果を書き入れる
    async function run(cmd, S, ctx, entry) {
      const named = clip(cmd.title, LIMITS.title);
      const title = named || RUN_TITLE;
      const mine = { kind: 'run', place: '', title: named, fix: false, code: cmd.code.trim(), round: F.replies };
      const earlier = done.filter((x) => named && x.title === title); // 同じ題で、前に適用した分
      const mark = (o.common || {}).mark;
      const name = `プログラム「${title}」`;
      // text には、手順書の文字や、プログラムが書いた文字が入るため、区切り記号で囲む
      const again = done.some((x) => x.code === mine.code); // 適用した計算の繰り返し。成功しても、間にあった誤りを直した事にはならない
      // inner: 受け付けなかった操作の記録。同じ題のまとめて編集が後で成功しても、その操作の対象が残っていれば、直ったと数えない
      const failed = (text, reasons = [], inner = null) => {
        runFails += 1;
        if (!again) settle([mine], false);
        // 適用したプログラムを、そのままもう一度書いた時は、前の結果だけを見せる。別のプログラムの時は、何回目が失敗したかを書く
        const failure = Object.assign({}, mine, { why: 'run', reasons }, earlier.length ? { turn: earlier.length + 1 } : null);
        if (!again) lost.push(failure);
        Object.assign(entry, { ok: false, same: again, inner, why: reasons.length ? lib().texts.rejection(reasons[0]) : '計算に誤りがありました' });
        const spent = runFails > limits.fixes;
        const beside = () => (F.alongside ? `同じ返事のほかの操作による変更 ${F.alongside} 件は、下書きに入っています（もう一度書かないでください）。` : '');
        return { stuck: true, again: true, feedback: () => `${name}: 誤り\n${Protocol.fence(mark, '誤りの内容', text)}\nこのプログラムの変更は、1 件も入っていません。${beside()}${spent ? 'この指示では、もう run を使えません。操作を 1 件ずつ書いてください。' : 'プログラムを直し、同じ title で、もう一度書いてください。'}` };
      };
      S.progress({ phase: 'edit', label: TEXT.run });
      const before = await read();
      const sc = F.job.scope || {};
      const r = await lib().sandbox.run({ code: cmd.code, signal: o.signal,
        data: { today: (o.common || {}).today || '', checklistId: sc.checklistId || null, selectedStepIds: sc.selectedStepIds || [], checklists: before } });
      if (!r.ok) {
        if (r.error.kind === 'aborted') throw Job.cancelError();
        if (r.error.kind === 'start') { blockCap('run'); Object.assign(entry, { ok: false, why: 'この画面では使えません' }); return { again: true, feedback: TEXT.noRun }; }
        return failed(lib().sandbox.errorText(r.error));
      }
      if (!r.operations.length) { runFails += 1; if (!again) settle([mine], false); Object.assign(entry, { ok: false, same: again, why: NO_CHANGE }); return { stuck: true, again: true, feedback: `${name}: ${TEXT.empty}` }; }
      const s = await S.screen(r.operations, F.draft, { part: {} });
      const copied = s.rejected.concat(s.held); // 手本を写した操作がある時も、プログラムの変更を 1 件も入れない
      const refused = copied.concat(s.failed.map((x) => x.text)).map((x) => Protocol.plain(x, 500));
      const listed = (list, reasons = [], log = null) => failed(`次の操作を受け付けませんでした。\n${list.slice(0, LIMITS.reasons).join('\n')}${list.length > LIMITS.reasons ? `\nほか ${list.length - LIMITS.reasons} 件` : ''}`, reasons, log || r.operations.map((op) => ({ op })));
      if (refused.length && !s.denied.length) return listed(refused, copied);
      const applied = await ctx.apply(s.operations, { whole: true, denied: s.denied });
      if (!applied) return { stop: true };
      if (applied.held) { F.record(applied, r.operations, s); return { held: applied }; } // 選んだ範囲の外の変更がある。Claude が書いた操作と同じに扱う（claude-flow.js の hold）
      if (applied.rejected.length && !applied.changes.length) return listed(applied.rejected.map((x) => Protocol.plain(x, 500)), applied.rejected, applied.log);
      F.record(applied, r.operations, s);
      if (!applied.changes.length) { runFails += 1; if (!again) settle([mine], false); Object.assign(entry, { ok: false, same: again, why: NO_CHANGE }); return { stuck: true, again: true, feedback: `${name}: ${TEXT.empty}` }; }
      if (!again) settle([mine], true);
      runFails = 0;
      for (const c of applied.changes) c.program = title;
      for (const d of applied.drawn || []) Flow.tools.noteDrawn(F, d);
      done.push({ title, count: applied.changes.length, code: mine.code });
      return { again: true, changed: applied.changes.length, moves: applied.moves, feedback: [`${name}: 受け付けました（${applied.changes.length} 件を変更）。変更の見本です。`,
        Protocol.fence(mark, '変更の見本', sampleText(before, await read())),
        '見本が指示どおりで、ほかに編集がない時は、{"done":true,"whole":true,"summary":"…"} だけを書いて終わってください。違う所がある時は、違う所だけを直す操作か run を書いてください（終わった変更を繰り返さない）。'].join('\n') };
    }
    // ran: 適用した物と同じプログラムか。繰り返しは、使う回数の上限で断った時も、反映していない操作に数えない
    F.make = { run, goalOf: (op) => (['figure', 'compose'].includes(op.op) ? goalOf(F.draft, op) : null), ran: (cmd) => typeof cmd.code === 'string' && done.some((x) => x.code === cmd.code.trim()) };

    // 直せるように渡す、図の元の SVG。look で求めた図・選んだ手順・表示中の手順の順に、合計の長さまで
    function sources() {
      if (!caps.figure.ok || !F.draft.figuresIn) return '';
      const job = F.job || {};
      const sc = job.scope || {};
      const ids = new Set([...asked].map(stepOf).concat(sc.selectedStepIds || [], sc.shownStepId || [], (job.only && job.only.steps) || [], (job.ranges || []).filter((r) => r.kind === 'image').map((r) => r.stepId)));
      const list = ids.size ? F.draft.figuresIn([...ids]) : [];
      list.sort((x, y) => asked.has(y.imageId) - asked.has(x.imageId));
      const out = [];
      let left = LIMITS.svgText;
      for (const f of list) {
        if (out.length && f.svg.length > left) continue;
        left -= f.svg.length;
        seen.add(f.svg);
        out.push(Protocol.fence((o.common || {}).mark, `画像 ${f.imageId} の図の元の SVG`, `題: ${f.title}${f.marked ? '\n（上に図形が描いてあるため、図の大きさは変えられない）' : ''}\n${f.svg}`));
      }
      return out.length ? ['# 図の元の SVG', '次の図を直す時は、figure に "imageId" を書き、下の SVG を直して、図の全体を書いてください。', ...out].join('\n') : '';
    }

    return {
      caps, convert,
      // 断った時に、この働きの記録も、下書きと一緒に戻す（claude-flow.js の hold）。後から作れなかった物の記録は残す
      mark() {
        const was = { lost: lost.slice(), done: done.length, made: made.length, byHand };
        return () => { lost = was.lost.concat(lost.filter((x) => !was.lost.includes(x))); done.length = was.done; made = made.slice(0, was.made); byHand = was.byHand; };
      },
      // 断った合成 x を、後で、選んだ範囲の中に作って反映したか
      remade: (x) => x.op === 'compose' && !!x.uses && [...F.drawn].some(([ref, d]) => F.reflected.has(ref) && d.made && d.made.kind === 'compose' && d.made.round > x.round && usesOf(d.made.spec) === x.uses),
      reply(S, { edits, commands }) {
        for (const { cmd } of commands) if (cmd.op === 'look') for (const x of Array.isArray(cmd.images) ? cmd.images : [cmd.imageId || cmd.id]) asked.add(idOf(isObj(x) ? x.id : x));
        const denied = commands.filter(({ cmd }) => cmd.op === 'run' && caps.run.reason === 'range').map(({ cmd }) => ({ op: 'run', stepId: '', fields: null, source: cmd, why: '', reason: `run「${clip(cmd.title, LIMITS.title) || RUN_TITLE}」: 選んだ範囲の文章だけを変更するため、run は使えません` }));
        if (edits.length && lost.some((x) => x.kind === 'run' && x.why === 'run') && !commands.some((x) => x.cmd.op === 'run')) byHand = true;
        return { edits, commands, denied };
      },
      rules: () => [sources(), hints.length ? ['# 作れなかった図と合成', ...hints.splice(0)].join('\n') : '', done.length ? ['# 実行したプログラム', '次のプログラムの結果は、下書きに入っています。同じプログラムを、もう一度書かないでください。', ...done.map((x) => `- 「${x.title}」: ${x.count} 件を変更`)].join('\n') : ''].filter(Boolean).join('\n\n'),
      drawing: () => (caps.figure.ok || caps.compose.ok ? `- ${[caps.figure.ok ? '図は「命令」の figure' : '', caps.compose.ok ? '画像の合成は「命令」の compose' : ''].filter(Boolean).join('、')} で作る。写真や、実際の画面の画像を、想像で作ることはできない。` : ''),
      finish() {
        if (result.excluded && lib().changes.programs(F.preview.request.units).some((p) => p.mixed)) result.excluded.mixed = true;
        if (!['applied', 'nothing'].includes(result.ended)) return;
        // まとめて編集できず、その後で Claude が書いた編集を反映した時は、その計算を確かめるように書く
        const kept = new Set(result.changes.map((c) => c.program).filter(Boolean)); // 反映したまとめて編集の題
        result.missed.push(...missedTexts(lost.map((x) => (x.kind !== 'run' ? x : Object.assign({}, x, x.why === 'run' && byHand && result.count ? { why: 'byHand' } : null, kept.has(x.title) ? null : { turn: 0 })))));
      },
    };
  });

  return { LIMITS, TEXT, WHY, sampleText, howText, missedTexts };
});
