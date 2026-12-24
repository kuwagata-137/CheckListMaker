// claude-flow.js — 1 件の指示を、編集・結果の確認・承認・反映の順に進める（CLMFlow。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 2 章・14.3・14.4・14.8・14.10。
//   - 編集は、手順書の複製（下書き。aiBridge.openDraft）に行い、最後に 1 回で反映する。途中で止めた時・失敗した時は、手順書を変えない。
//   - Claude は次の命令を返すだけとし、状態・回数・時間は、ここで管理する。
//   - 利用者を待つ所は、o.ui の Promise で表す（ask・approve・limit）。画面は claude-panel.js と claude-cards.js が作る。
//
// 関数一覧
//   run(o)            1 件の指示を最後まで進める。o.compare が true の時は、案を比べてから反映する（claude-flow-plans.js）。中止・失敗でも投げず、結果（FlowResult）の ended で返す（14.3）
//   capabilities({ imageLimits, runtime })   使える働き（14.8）。指示を送るたびに呼ぶ
//   LIMITS            回数と時間の上限
//     結果の outside: 範囲の外の変更を断った時の { kind, changes: [{ op, stepId, fields }], plans: 断った編集案の数 }。kind は 'outside'（範囲の外の変更が必要）か 'loss'（範囲の文が消えるだけになる）。ない時は null。
//       断った内容は、書き直した返事が届いた後も、指示が終わるまで残す（F.refused）
//     結果の wider: 反映の前の確認で、［対象を「この手順書」に変えて依頼］を選んだ時は true
//   probes            自己診断の関数の表（働きの名前 → 関数。14.10。PR 8 で登録する）
//   parts             進行に差し込む働きの並び（14.10）。part(F) が、その指示で使う関数の表を返す。使わない指示では null
//     caps（使える命令）・rules(F)（依頼文に加える節）・reply(F, { edits, commands })（返事の読み替え）・made()（選ばせる案がある場所の数）・
//     choose(F)（反映する内容を選ばせる）・ready(F)（確認の前に、反映する変更を減らす）・losing({ draft, preview, unitIds })（反映していない操作が残り、反映すると、文が消えるか短くなるだけの範囲がある時に { items: [{ range, now }], missed: [反映していない操作], cannots: [対応できない要望 { request, reason }] }。ない時は null）・limited（範囲の外を変えない指示か）・committed(r)（draft.commit の戻り値を受け取る）・redrawn(draft, drawn)（位置を直した画像）・finish(result)・dispose()
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-job.js'), require('./claude-approval.js'), require('./claude-protocol.js'), require('./claude-verify.js'));
  else root.CLMFlow = factory(root.CLMJob, root.CLMApproval, root.CLMProtocol, root.CLMVerify);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Job, Approval, Protocol, Verify) {
  'use strict';
  const MINUTE = 60000;
  const LIMITS = {
    sends: 8, // 区切り 1 つの送信
    looks: 3, // 区切り 1 つで画像を求める回数
    fixes: 2, // 続けて誤りを直させる回数
    shows: 3, // 結果の確認で見せる回数
    verifyFixes: 2, // 結果の確認で直す回数
    parallel: 4, // 結果の確認を同時に送る数
    time: 10 * MINUTE,
    timePerRound: 2 * MINUTE, // 区切りが 1 つ増えるごとに足す時間
    retryDelay: 3000,
    edge: 1024, // 結果の確認で見せる画像の長辺
    aside: 5 * MINUTE, // 利用者が選ぶ間に行う送信（［別の案を作る］）の時間
  };
  const TEXT = {
    sends: '1 つの指示で Claude に送る回数の上限に達しました。',
    time: '1 つの指示の処理時間の上限に達しました。',
    unreadable: 'Claude の返事を読み取れませんでした。指示を短く分けて、もう一度お試しください。',
    noImage: '画像を添付できませんでした。画像の中身が必要な変更はしないでください。',
    unread: '前の返事に、読み取れる操作も最後の行もありませんでした。決められた形（1 行に 1 件の JSON と、最後の行）で書いてください。',
    held: {
      outside: ['範囲の外の変更が含まれていたため、この返事の操作は、範囲の中の物も含めて、まだ何も適用していません。範囲の中の変更だけで、最初から書き直してください。',
        '範囲の文をほかの欄や手順へ移す・写す・分けるように、範囲の外へ書く必要がある指示は、範囲の文を消すだけの操作にせず、何も変更しないで、"outside":true を加えた cannot を返してください。'].join(''),
      loss: ['受け付けられない操作があり、範囲の文が消えるだけになるため、この返事の操作は、まだ何も適用していません。すべての操作を、最初から書き直してください。',
        '対応できない時は、範囲の文を消すだけの操作にせず、何も変更しないで cannot を返してください。'].join(''),
      reasons: '受け付けなかった操作と理由:',
    },
    split: '次の操作だけを、受け付けませんでした。ほかの操作は、もう適用しています。次の操作の分だけを、範囲ごとに分けて書き直してください。',
    splitAll: '次の操作は、受け付けませんでした。範囲ごとに分けて書き直してください。',
    blind: '画像を見て位置を決められない画面のため、変更しませんでした',
    broken: '返事が途中で切れました',
    askAgain: 'もう質問はできません。手順書の内容から決めて編集し、決めた内容を summary に書いてください。',
  };
  const probes = {};
  const parts = [];
  const blocked = new WeakMap(); // 画面（runtime）→ 使えないと分かった働き。画面を閉じるまで覚える
  const isCancel = Job.isCancel;
  const isEnd = (e) => !!e && e.code === 'flow_end';
  const flowEnd = () => Object.assign(new Error('flow_end'), { code: 'flow_end' });

  // ---- 時計。待つ処理は、signal の中止で終わる ---------------------------------------------
  const realClock = {
    now: () => Date.now(),
    delay: (ms, signal) => new Promise((done, reject) => {
      const stop = () => { clearTimeout(timer); reject(Job.cancelError()); };
      const timer = setTimeout(() => { if (signal) signal.removeEventListener('abort', stop); done(); }, ms);
      if (signal && signal.aborted) stop();
      else if (signal) signal.addEventListener('abort', stop, { once: true });
    }),
  };
  // 中止と競わせる
  function untilAbort(promise, signal) {
    if (!signal) return promise;
    let stop = null;
    const aborted = new Promise((_, reject) => {
      stop = () => reject(Job.cancelError());
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    });
    promise.catch(() => {}); // 中止の後に届いた失敗を、処理されない例外にしない
    return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', stop));
  }

  // ---- 使える働き（14.8） --------------------------------------------------------------
  async function capabilities({ imageLimits = null, runtime = null } = {}) {
    const key = runtime && (typeof runtime === 'object' || typeof runtime === 'function') ? runtime : null; // sample は関数
    const known = (key && blocked.get(key)) || new Set();
    const images = !imageLimits || !(imageLimits.maxCount > 0) ? { ok: false, reason: 'unsupported' } : known.has('images') ? { ok: false, reason: 'blocked' } : { ok: true, reason: null };
    const caps = {
      images: Object.assign({ maxCount: 0, mediaTypes: [], maxInputBytes: 0 }, imageLimits || {}, images),
      run: { ok: false, reason: 'none' }, figure: { ok: false, reason: 'none' }, compose: { ok: false, reason: 'none' },
    };
    for (const [name, probe] of Object.entries(probes)) if (caps[name]) caps[name] = await probe({ runtime });
    caps.block = (name) => { // 使っている途中で、使えないと分かった時
      Object.assign(caps[name], { ok: false, reason: 'blocked' });
      if (key) blocked.set(key, new Set([...(blocked.get(key) || []), name]));
    };
    return caps;
  }

  // ---- 送信 ------------------------------------------------------------------------------
  // 送る関数を作る。回数・時間・送信の誤りを扱い、続ける時は、同じ依頼文を送り直す。
  //   F: pause・wait・decision・region を使う状態。timeLeft(): 残りの時間、addTime(): ［続ける］の時に時間を足す
  //   opts.needImages の時は、画像を渡せなければ送り直さず、null を返す（画像を見ていない返事を、確かめた結果として扱わないため）
  //   region: 送信の回数を数える区切り（重複の整理と結果の確認では数えない）
  function createAsk(F, { signal, timeLeft, addTime = () => {} }) {
    const { o, limits } = F;
    const clock = o.clock || realClock;
    // 1 回だけ送る。［止める］と時間切れを合わせた signal を渡す
    async function callOnce(prompt, blobs, opts) {
      const ctl = new AbortController();
      const timer = new AbortController();
      let late = false;
      const stop = () => ctl.abort();
      if (signal) { if (signal.aborted) throw Job.cancelError(); signal.addEventListener('abort', stop, { once: true }); }
      clock.delay(Math.max(0, timeLeft()), timer.signal).then(() => { late = true; ctl.abort(); }, () => {});
      try {
        return await untilAbort(Promise.resolve(o.ask(prompt, blobs, Object.assign({}, opts, { signal: ctl.signal }))), ctl.signal);
      } catch (e) {
        if (late && !(signal && signal.aborted)) throw Object.assign(new Error('time'), { code: 'flow_time' });
        throw e;
      } finally {
        timer.abort();
        if (signal) signal.removeEventListener('abort', stop);
      }
    }
    return async (prompt, blobs, opts, region = F.region) => {
      let text = prompt;
      let pics = blobs || [];
      let retried = false;
      for (;;) {
        if (F.decision) throw flowEnd();
        if (signal && signal.aborted) throw Job.cancelError();
        if (region && region.sends >= region.maxSends) { await F.pause({ kind: 'limit', reason: TEXT.sends, extend: () => { region.maxSends += limits.sends; } }); continue; }
        if (timeLeft() <= 0) { await F.pause({ kind: 'limit', reason: TEXT.time, extend: addTime }); continue; }
        if (region) region.sends += 1;
        try { return await callOnce(text, pics, opts); } catch (e) {
          if (isEnd(e)) throw e;
          if (e && e.code === 'flow_time') continue; // 送る前の確認で「上限」に進む
          if (isCancel(e)) throw e;
          const code = e && e.code;
          if (code === 'upstream_error' && !retried) {
            retried = true;
            await F.wait(clock.delay(limits.retryDelay, signal));
            continue;
          }
          if ((code === 'images_unavailable' || code === 'image_rejected') && pics.length) {
            if (code === 'images_unavailable') { if (F.caps.block) F.caps.block('images'); else Object.assign(F.caps.images, { ok: false, reason: 'blocked' }); if (region) F.wanted.add('look'); }
            if (opts && opts.needImages) return null;
            pics = [];
            text = `${prompt}\n\n# 画像の添付\n${TEXT.noImage}上に書いた画像は、添付していません。`;
            continue;
          }
          retried = false;
          await F.pause({ kind: 'error', reason: F.errorText(e), error: e });
        }
      }
    };
  }

  // ---- 1 件の処理の状態（F） -------------------------------------------------------------
  function createState(o) {
    const limits = Object.assign({}, LIMITS, o.limits);
    const clock = o.clock || realClock;
    const signal = o.signal || null;
    // 下書きを開くのは、すべてここを通す。o.draft は、openDraft に加える引数（選んだ範囲など）
    const reasons = new Map(); // 受け付けなかった理由の文 → 文の材料（指示欄が、手順書の題と番号を書き直すため）
    let first = null; // 初めに開いた下書き。対象の手順は、後で開く下書きにも引き継ぐ
    const openDraft = (more) => {
      const opened = o.bridge.openDraft(Object.assign({ lists: o.lists === undefined ? null : o.lists }, first && first.stepIds ? { steps: first.stepIds() } : null, o.draft, more));
      first = first || opened;
      return Object.assign({}, opened, { apply: async (...args) => { const r = await opened.apply(...args); for (const [text, x] of r.reasons || []) reasons.set(text, x); return r; } });
    };
    const draft = openDraft();
    const result = { ended: 'nothing', changes: [], count: 0, skipped: 0, rejected: [], lostRanges: 0, created: [], deleted: [], request: null, summaries: [], reviseReport: null, lastLines: [], asked: false, rounds: 0,
      dedupe: null, chosen: null, outside: null, wider: false, planned: false, noDuplicates: false, dedupeOnly: false, error: null, partial: false, verify: { ok: 0, unsure: [], fixes: 0, tried: 0, noun: '' }, cannot: [], question: null, excluded: null, waitedMs: 0, notices: [], missed: [], unable: [], figuresGone: [], reasons };
    const t0 = clock.now();
    let waiting = null; // 上限と失敗の選択を表示している間の Promise
    let extraTime = 0;
    const F = { o, limits, openDraft, draft, main: draft, told: new Set(), caps: o.caps, result, drawn: new Map(), looks: [], decision: null, job: null, jobAt: 0, unitIds: null, answer: null, dropped: [], reflected: new Set(), figuresGone: new Map(), wanted: new Set(),
      held: null, refused: [], journal: [], cannots: [], blank: false, region: null, viewing: null, regions: 1, retracted: [], alongside: 0, goals: new WeakMap(), replies: 0, applyOptions: {}, known: new Set(o.now ? o.common.ops.stepNumbers(o.now()).keys() : []) };
    F.imagesOf = (other) => (typeof o.images.on === 'function' ? o.images.on(other) : o.images);
    // 下書きに操作を入れるのは、すべてここを通す。applyOptions は、差し込んだ働きが加える条件（選んだ範囲など）
    F.applyTo = async (other, operations, opts) => {
      const r = await other.apply(operations, Object.assign({}, opts, F.applyOptions));
      if (r && !r.held) for (const id of r.areas || []) redrawnIn(other).add(id);
      return r;
    };

    // 操作の結果の記録（F.journal。時間順）{ op, ok（下書きに入っているか）, why, out（範囲の外か）, same（元と同じか）, fields, stepId, goals（操作の対象 [{ key, n }]。画像の操作だけ。claude-range.js の cut）, line（受け付けなかった理由の文）, reply（何番目の返事か）, batch（範囲の外を断って、まとめて取り消した時の番号）, was（取り消す前は受け付けていたか）, undone（取り消したまとめて編集か）, inner（まとめて編集の、受け付けなかった操作の記録）, broken（読めなかった行か）, draft（編集案の下書き）, dead（使えない案の物か）, command（操作以外の命令か） }。F.goals は、図と合成の操作 → 対象 { key, n }。
    // 反映の前に、反映していない操作が残っているかを調べる（claude-flow-range.js の losing）
    // screened は F.screen の戻り値。図と合成は、画像の操作に替える前の、Claude が書いた操作で記録する
    F.nextReply = () => { F.replies += 1; };
    F.note = (entry) => { F.journal.push(Object.assign({ reply: F.replies }, entry)); };
    F.record = (applied, operations, screened, draft = null) => {
      const dead = !!draft && (!applied || !!applied.held || !applied.changes.length);
      const { originalOf, failed, denied, whys } = screened;
      const known = new Set(screened.operations.map(originalOf).concat(failed.map((x) => x.op), denied.map((x) => x.source)));
      for (const op of operations.filter((x) => !known.has(x))) F.note({ op, ok: false, why: whys.has(op) ? whys.get(op) : draft && !applied ? '' : TEXT.blind, draft, dead });
      for (const { op, name, stepId, reason } of failed) F.note({ op, name, ok: false, why: reason, stepId, draft, dead });
      for (const x of (applied && applied.log) || []) F.note(Object.assign({}, x, { op: originalOf(x.op), draft, dead }));
    };

    const progress = (p) => { if (o.onProgress) o.onProgress(p); };
    F.progress = progress;
    F.changed = () => Approval.total(Approval.measure(F.draft.preview()));
    F.wait = async (promise) => {
      const from = clock.now();
      try { return await untilAbort(promise, signal); } finally { result.waitedMs += clock.now() - from; }
    };
    const timeLeft = () => limits.time + limits.timePerRound * (F.regions - 1) + extraTime - (clock.now() - t0 - result.waitedMs);

    // 上限と失敗の選択。同時に呼ばれた時は、同じ選択を待つ
    F.pause = async (info) => {
      if (F.decision) throw flowEnd();
      if (!waiting) {
        waiting = (async () => {
          const changed = F.changed();
          const places = F.parts.reduce((n, p) => n + (p.made ? p.made() : 0), 0);
          if (info.kind === 'error' && !changed && !places) throw info.error || new Error(info.reason);
          const a = await F.wait(Promise.resolve(o.ui.limit({ kind: info.kind, reason: info.reason, changed, places, canContinue: info.canContinue !== false, request: F.draft.preview().request, job: { n: F.jobAt, total: o.jobs.length } })));
          if (a === 'continue') { if (info.extend) info.extend(); return; }
          result.error = info.error || info.reason;
          F.decision = a === 'apply' ? 'apply' : 'discard';
          F.blank = !changed && !places;
          throw flowEnd();
        })();
        waiting.catch(() => {}).then(() => { waiting = null; });
      }
      return waiting;
    };

    const errorText = (e) => (o.errorText ? o.errorText(e) : typeof e === 'string' ? e : String((e && e.message) || e));
    F.errorText = errorText;
    F.ask = createAsk(F, { signal, timeLeft, addTime: () => { extraTime += limits.time - Math.min(0, timeLeft()); } });
    // 利用者が選ぶのを待つ間に送るための状態。書き換えた項目は F に残らない。上限と失敗では、選択を表示せずに誤りを投げる
    F.aside = (stop) => {
      const until = clock.now() + limits.aside;
      const G = Object.create(F);
      Object.assign(G, { canAsk: false, looks: [], retracted: [], region: null, viewing: null, decision: null, progress() {}, wait: (promise) => untilAbort(promise, stop),
        pause: async (info) => { throw info.error && typeof info.error === 'object' ? info.error : Object.assign(new Error(info.reason), { text: info.reason }); } });
      G.ask = createAsk(G, { signal: stop, timeLeft: () => until - clock.now() });
      return G;
    };
    F.discard = () => { F.decision = 'discard'; throw flowEnd(); };
    F.parts = parts.map((part) => part(F)).filter(Boolean);
    F.caps = Object.assign({}, o.caps, ...F.parts.map((p) => p.caps));
    return F;
  }

  // ---- 返事の命令の処理（14.4） ------------------------------------------------------------
  function createCommands(F) {
    const { limits } = F;
    let current = null;
    let queue = []; // まだ渡していない、求められた画像
    let shown = []; // 今の送信で見せている、求められた画像
    // 質問できるのは、最初の区切りで、Claude の操作をまだ 1 件も下書きに入れていない間（書き直しと、画像を求めた後も）。1 つの指示で 1 回まで
    let edited = false;
    let batches = 0; // 範囲の外を断って、まとめて取り消した回数
    let badAsks = 0; // 形に誤りのある質問。書き直しは 1 回だけ受け付ける
    let offered = false; // 今の依頼文に、質問の決まりを書いたか。受け付ける時も、これだけで判定する（依頼文と食い違わないようにするため）
    const canAsk = (round) => F.canAsk && !F.answer && round === 1 && !edited && badAsks < 2;

    const idsText = (ids) => ids.map((x) => Protocol.plain(x, 80)).join(', ');
    async function takeImages(ctx) {
      const room = F.caps.images.ok ? ctx.room : 0;
      if (!room) { const ids = queue.map((x) => x.id); queue = []; return { feedback: `求められた画像は、添付できませんでした（添付資料の画像で、1 回に送れる枚数に達しています）: ${idsText(ids)}` }; }
      const now = queue.slice(0, room);
      queue = queue.slice(room);
      shown = now;
      const where = await F.stepsText(now.map((x) => x.id));
      F.viewing = () => (where() ? `画像を確認しています（${where()}）` : '画像を確認しています'); // 次の送信の間、表示する
      const got = await F.imagesOf(F.draft).prepare(now, room, limits.edge);
      const items = got.items || got.ids.map((id) => ({ id, area: null }));
      const notes = [];
      if (items.length) {
        notes.push(`求められた画像を、この順に添付しています: ${items.map((x) => (x.area ? `${Protocol.plain(x.id, 80)}（${Protocol.areaText(x.area)} の範囲を拡大。目盛りの数字は、画像全体の割合）` : Protocol.plain(x.id, 80))).join(', ')}`);
      }
      const missing = now.filter((x) => !items.some((y) => y.id === x.id)).map((x) => x.id);
      const lines = [];
      if (missing.length) lines.push(`次の画像は、ないか、読み込めませんでした: ${idsText(missing)}`);
      if (queue.length) lines.push(`求められた画像のうち、残りの ${queue.length} 枚は、次の依頼で添付します。今回の画像で編集できる分を、先に書いてください: ${idsText(queue.map((x) => x.id))}`);
      return { feedback: lines.join('\n'), images: { blobs: got.blobs, ids: got.ids, notes } };
    }
    // 画像を見せられない画面では、位置を決める画像の編集をしない（13 章の 2）
    function withoutBlindEdits(edits) {
      if (F.caps.images.ok) return edits;
      const blind = (x) => !!x && x.op === 'editImage' && (x.add || x.update || x.mosaic || x.crop);
      if (edits.some(blind)) F.wanted.add('look'); // 理由は、結果の notices に表示する
      return edits.filter((x) => !blind(x));
    }
    // 下書きに入れる前に、操作を調べる。図と合成は、ここで画像を作り、画像の追加か作り直しの操作に替える（parts の convert）。part は、書き直させるのを 1 回までにする単位（指定しない時は、今の区切り）。
    // 戻り値: rejected（断った理由。結果に書く）、feedback（Claude に直させる文）、held（直させる操作を、直さなかった時に、結果に書く理由）、waiting（直させる操作。CLMProtocol.filters の形）、whys（検査で断った操作 → 短い理由。F.journal に使う）、
    //   failed（作れなかった物 [{ op, name, stepId, reason, text, later, ref, why, short }]。short は、利用者に見せる文、reason は短い理由。Claude に直させる）、notes（作れたが、直させる所）、denied（選んだ範囲の外の変更として断った物 [{ op, stepId, fields, reason, why, source（Claude が書いた操作）, round（返事の番号） }]。下書きに入れる時に渡し、範囲の外のほかの変更と 1 か所で判定する）、
    //   originalOf(操作)（検査が書き替えたか、画像の操作に替える前の、Claude が書いた操作）
    F.screen = async (operations, draft = F.draft, { part = F.region } = {}) => {
      let edits = withoutBlindEdits(operations);
      const rejected = [];
      const held = [];
      const waiting = [];
      const feedback = [];
      const from = new Map();
      const whys = new Map();
      for (const filter of Protocol.filters) {
        const r = filter(edits, F, { part });
        edits = r.operations;
        rejected.push(...(r.rejected || []));
        held.push(...(r.held || []));
        waiting.push(...(r.waiting || []));
        if (r.feedback) feedback.push(r.feedback);
        (r.from || new Map()).forEach((was, now) => from.set(now, from.get(was) || was));
        (r.whys || new Map()).forEach((why, op) => whys.set(from.get(op) || op, why));
        (r.reasons || new Map()).forEach((say, text) => F.result.reasons.set(text, say));
      }
      const failed = [];
      const denied = [];
      const notes = [];
      for (const p of F.parts) {
        if (!p.convert) continue;
        const r = await p.convert(F, draft, edits);
        edits = r.operations;
        failed.push(...r.failed.map((x) => Object.assign(x, { op: from.get(x.op) || x.op })));
        denied.push(...r.denied.map((x) => Object.assign(x, { source: from.get(x.source) || x.source })));
        notes.push(...r.notes);
        for (const [now, was] of from) if (F.goals.has(now) && !F.goals.has(was)) F.goals.set(was, F.goals.get(now)); // 検査が書き替えた図・合成の対象は、Claude が書いた操作でも引けるようにする
        r.from.forEach((was, now) => from.set(now, from.get(was) || was));
      }
      return { operations: edits, rejected, held, waiting, feedback: feedback.join('\n'), whys, failed, notes, denied, originalOf: (x) => from.get(x) || x };
    };

    async function askUser(q, ctx, seen) {
      const a = await F.wait(Promise.resolve(F.o.ui.ask(q)));
      const answer = !a || a.kind === 'auto' ? null : a.kind === 'option' ? q.options[a.index].label + (q.options[a.index].detail ? `（${q.options[a.index].detail}）` : '') : a.text;
      F.answer = { question: q.question, answer };
      F.result.question = { question: q.question, answer: answer == null ? null : a.kind === 'option' ? q.options[a.index].label : a.text };
      current.mark = null; // 控えは、入れ直した後の下書きから取り直す
      noteDropped(F, F.draft.rebase()); // 待っている間に編集された手順を、下書きに入れる
      if (!seen.length) return { next: 'again' };
      queue.unshift(...seen); // 質問の前に見せた画像を、編集する時にも見せる（求める回数には数えない）
      const { feedback, images } = await takeImages(ctx);
      return { next: 'again', feedback, images };
    }

    // 断った時に取り消せるよう、この区切りで初めて下書きに入れる前の控えを取る
    function markOnce() {
      if (current.mark || !F.draft.mark) return;
      F.draft.mark();
      current.mark = { edited, drawn: new Map(F.drawn), gone: new Map(F.figuresGone), retracted: F.retracted.length, dropped: F.dropped.length, journal: F.journal.length, redrawn: [...redrawnIn(F.draft)], parts: F.parts.map((p) => p.mark && p.mark()) };
    }
    // 範囲の外の変更を含む返事は、下書きに入っていない。1 回だけ書き直させ、それでも含む時は、何も反映せずに終える。
    // applied: 下書きの apply の戻り値（held がある物）。戻り値: 書き直させる文。終える時は null
    function hold(applied, ctx) {
      F.held = { kind: applied.held, reasons: applied.rejected, outside: applied.outside || [] };
      F.refused.push(F.held);
      // 途中で切れた前の返事の変更も取り消す。残すと、文を消した所だけが反映されることがあり、下の「まだ何も適用していません」とも食い違う
      if (current.mark) {
        F.draft.back();
        F.drawn = current.mark.drawn;
        F.figuresGone = current.mark.gone;
        F.retracted.length = current.mark.retracted;
        F.dropped.length = current.mark.dropped;
        edited = current.mark.edited;
        redrawn.set(F.draft, new Set(current.mark.redrawn));
        batches += 1;
        F.journal.slice(current.mark.journal).forEach((x) => { // 書き直した返事に含まれていなければ、反映していない操作に数える
          if (x.ok && x.command) { if (x.op.op === 'run') x.undone = true; } else if (x.ok || x.reply === F.replies) Object.assign(x, { batch: batches }, x.ok && { ok: false, was: true, why: '' });
        });
        current.mark.parts.forEach((back) => { if (back) back(); });
        current.mark = null;
        ctx.forget();
      } else F.retracted.push(...applied.rejected);
      for (const x of F.held.outside.flatMap((c) => c.areas || [])) redrawnIn(F.draft).delete(x.id); // 断った後に描いた物だけを数える
      if (current.held || current.errors >= limits.fixes) { F.stopped = true; return null; }
      current.held = true;
      return [TEXT.held[applied.held], TEXT.held.reasons, ...applied.rejected.map((x) => Protocol.plain(x, 500))].join('\n');
    }

    async function handle(parsed, ctx0) {
      const ctx = Object.assign({}, ctx0, { apply: (...args) => { markOnce(); return ctx0.apply(...args); } }); // プログラムの結果も、ここを通る
      F.nextReply();
      let { edits: all, commands, ask } = Protocol.split(parsed.operations); // eslint-disable-line prefer-const
      const feedback = []; // 文か、文を返す関数
      const say = () => feedback.map((x) => (typeof x === 'function' ? x() : x)).join('\n');
      let again = false;
      let stuck = false; // 直させる誤りがある
      let broken = false; // 図・合成・プログラムの誤り。直す回数を使い切ったら、この区切りを終える
      const early = []; // 返事を読んだ時に、範囲の外の変更として断った命令
      const seen = shown;
      shown = [];
      if (ask && offered) {
        const q = Protocol.readAsk(ask);
        if (!q.error) return askUser(q, ctx, seen);
        badAsks += 1;
        if (!all.length) {
          feedback.push(badAsks > 1 ? TEXT.askAgain : Protocol.errorLine(1, 'ask', q.error));
          again = true;
        }
      } else if (ask && !all.length) { feedback.push(TEXT.askAgain); again = true; }

      for (const p of F.parts) {
        if (!p.reply) continue;
        const [before, count] = [all, commands.length];
        const r = p.reply(F, { edits: all, commands });
        all = r.edits;
        commands = r.commands;
        early.push(...(r.denied || []));
        if (r.feedback) { feedback.push(r.feedback); again = true; stuck = true; }
        if (before.length && !r.edits.length && commands.length === count) before.forEach((op) => F.note({ op, ok: false, why: '', dead: true })); // 案の外に書かれ、書き直させた操作
      }

      // 編集の操作と、順番のある命令（まとめて編集）を、書いた順に行う。命令の後に操作がない時は、操作を 1 回で入れる。
      // steps: [{ edits } か { command }]。最初は、操作がない時も edits
      const steps = [{ edits: [] }];
      const placeOf = new Map((parsed.operations || []).map((op, i) => [op, i]));
      const ordered = early.length ? [] : commands.filter((x) => x.command.inOrder);
      let left = all;
      for (const x of ordered) {
        const cut = left.filter((op) => placeOf.get(op) < x.no - 1);
        left = left.filter((op) => !cut.includes(op));
        if (cut.length) steps.push({ edits: cut });
        steps.push({ command: x });
      }
      if (left.length) steps.push({ edits: left });
      if (steps[1] && steps[1].edits) steps.shift();
      const parted = steps.filter((x) => x.edits).length > 1 || (ordered.length > 0 && left.length > 0); // 操作を分けて入れるか
      const limit = (F.o.draft && F.o.draft.ranges) || null;
      const blankNow = () => new Set(limit && F.draft.texts ? F.draft.texts(limit.filter((r) => r.kind === 'text')).filter((x) => x.now === '').map((x) => x.range.id) : []);
      const blankWas = parted ? blankNow() : null;
      const follow = follower();
      const lines = []; // 受け付けなかった理由
      const others = []; // そのうち、範囲の外の変更でも、元と同じ内容でもない物
      let applied = null;
      let changed = 0;
      let failed = 0;
      let told = 0;
      let held = false;
      // 手本の写しの検査で断った操作。書き直させるのは、この指示の区切りで 1 回まで（1 つの返事の中で分けて入れる時は、まとめて 1 回と数える）
      if (current.asking) Object.assign(current, { asked: current.asking, asking: null });
      const copiedWas = current.copied;
      const waited = []; // この返事で断り、直させる操作
      const reasons = []; // 適用しない理由
      current.copied = Protocol.unanswered(copiedWas, all, (F.job && F.job.ranges) || []); // 前の返事で直させた操作のうち、この返事で書き直していない物
      if (parsed.done) F.held = null; // 書き直した返事が届いた
      noteCannot(F, commands.map((x) => x.cmd));

      // 断った返事の、まだ行っていない分。書き直した返事に含まれていなければ、反映していない操作に数える
      const skip = (rest) => {
        for (const x of rest) {
          for (const op of x.edits || []) F.note({ op, ok: false, why: '' });
          if (x.command) F.note({ op: x.command.cmd, ok: false, why: '', command: true, same: !!F.make && F.make.ran(x.command.cmd) });
        }
      };
      // 返事のすべてを取り消して、書き直させる。続けない時は false
      function refuse(r, at) {
        noteCannot(F, commands.map((x) => x.cmd));
        for (const { cmd } of commands) if (beyondWord(cmd)) F.note({ op: cmd, ok: false, why: '', out: true });
        skip(steps.slice(at + 1));
        const text = hold(reasons.length ? Object.assign({}, r, { rejected: r.rejected.concat(reasons) }) : r, ctx);
        current.copied = copiedWas.concat(waited); // すべてを書き直させるため、次の返事で対応させる
        held = true;
        changed = 0;
        told = 0;
        commands = commands.filter((x) => !['cannot', 'run'].includes(x.cmd.op)); // 書き直した返事で、もう一度書かせる
        if (text === null) return false;
        for (let i = feedback.length - 1; i >= 0; i--) if (feedback[i].undone) feedback.splice(i, 1); // 取り消したまとめて編集の結果
        feedback.push(text);
        again = true;
        stuck = true;
        return true;
      }

      // 操作をまとめて下書きに入れる。戻り値: 'stop'（続けられない）・'end'（この指示を終える）・''
      async function takeEdits(at) {
        const list = steps[at].edits.map(follow.fix);
        if (list.length || early.length) markOnce(); // 図・合成の記録も戻せるよう、画像を作る前に取る
        const part = current.asked || {};
        let screened = await F.screen(list, F.draft, { part });
        const { operations: edits, rejected, held: copied, waiting, feedback: wrong, failed: unmade, notes, denied } = screened;
        reasons.push(...rejected, ...copied);
        waited.push(...waiting);
        current.copied = current.copied.concat(waiting);
        if (wrong) { current.asking = part; feedback.push(Object.assign(() => wrong, { undone: true })); again = true; stuck = true; } // すべてを書き直させる時は、一部だけを直させる文を送らない
        denied.unshift(...early);
        F.dropped.push(...rejected);
        for (const x of unmade) { feedback.push(Protocol.plain(x.text, 500)); again = true; if (!x.later) { stuck = true; broken = true; } }
        if (notes.length) { feedback.push(...notes); again = true; stuck = true; broken = true; }
        if (!edits.length && !denied.length) { F.record(null, list, screened); return ''; }
        // missing: 同じ返事の操作の一部を、手本の写しの検査で外した。残りで範囲の文が消えるだけになる時は、何も入れない
        const more = Object.assign({}, denied.length && { denied }, parted && { later: true }, reasons.length && { missing: true });
        applied = await ctx.apply(edits, more);
        if (!applied) return 'stop';
        let done = list;
        if (applied.held) { // 後に書かれた操作の、範囲の外の変更も、まとめて伝える。1 件でも範囲の外があれば、何も入らない
          const rest = steps.slice(at + 1).flatMap((x) => (x.edits || []).filter((op) => !Protocol.commandOf(op && op.op)));
          if (rest.length) {
            for (const x of steps.slice(at + 1)) if (x.edits) x.edits = x.edits.filter((op) => !rest.includes(op));
            const union = rest.map(follow.fix);
            applied = await ctx.apply(edits.concat(union), more);
            if (!applied) return 'stop';
            done = list.concat(union);
            screened = Object.assign({}, screened, { operations: edits.concat(union) });
          }
        }
        F.record(applied, done, screened);
        for (const d of applied.drawn || []) noteDrawn(F, d);
        F.held = null;
        if (applied.held) return refuse(applied, at) ? '' : 'end';
        changed += applied.changes.length;
        lines.push(...applied.rejected);
        others.push(...(applied.log || []).filter((x) => !x.ok && !x.same && !x.out && x.line).map((x) => x.line));
        follow.take(applied.moves);
        return '';
      }

      // 命令を 1 つ行う。戻り値は takeEdits と同じか、返す内容
      async function takeCommand({ no, cmd, command }, at = steps.length) {
        const bad = !Protocol.usable(command, F.caps) ? ((F.caps[command.cap] || {}).reason === 'range' ? '選んだ範囲の中だけを変更するため、使えません' : 'この画面では使えません') : command.check(cmd, F);
        const entry = { reply: F.replies, op: cmd, ok: !bad, why: bad, command: true, out: !!bad && beyondWord(cmd), same: cmd.op === 'run' && !!F.make && F.make.ran(cmd) }; // まとめて編集（run）の失敗は、command.run が書き入れる
        if (cmd.op !== 'look') F.journal.push(entry);
        if (bad) { feedback.push(Protocol.errorLine(no, cmd.op, bad)); failed += 1; return ''; }
        const r = (await command.run(cmd, F, ctx, entry)) || {};
        if (r.held) { // プログラムの結果に、範囲の外の変更があった
          entry.undone = true;
          return refuse(r.held, at) ? { next: 'again', feedback: say() } : 'end';
        }
        if (r.changed) edited = true; // プログラムの変更を下書きに入れた
        follow.take(r.moves);
        if (r.feedback) feedback.push(r.changed ? Object.assign(() => r.feedback, { undone: true }) : r.feedback);
        if (r.stop) return 'stop';
        if (r.again) again = true;
        if (r.stuck) { stuck = true; broken = true; } else told += command.end ? 0 : 1;
        return '';
      }

      for (let at = 0; at < steps.length && !held; at++) {
        const r = steps[at].edits ? await takeEdits(at) : await takeCommand(steps[at].command, at);
        if (r) return typeof r === 'string' ? { next: r } : r;
      }
      // 操作を分けて入れた時は、文が消えるだけになるかを、返事の終わりに調べる（1 回で入れる時は、claude-range.js の cut が調べる）
      if (parted && !held && (others.length || reasons.length) && [...blankNow()].some((id) => !blankWas.has(id))) {
        applied = { held: 'loss', rejected: others.slice(), outside: [] };
        if (!refuse(applied, steps.length)) return { next: 'end' };
      }
      for (const op of (parsed.broken || []).map(readBroken).filter(Boolean)) {
        const goal = F.make ? F.make.goalOf(op) : null;
        if (goal) F.goals.set(op, goal);
        F.note({ op, ok: false, why: TEXT.broken, broken: true });
      }
      if (changed) edited = true;
      // 前の返事で 1 件も通らなかった操作を、この返事で書き直した。直っていない操作の理由は、結果に残す
      if (applied && current.pending) {
        // 範囲を選んでいない時は、同じ種類の操作を書いたかで見分ける（ID の誤りを直すことがあるため、場所では比べない）
        const kinds = all.map((op) => op && op.op);
        const rewritten = ({ kind }) => { const i = kinds.indexOf(kind); if (i >= 0) kinds.splice(i, 1); return i >= 0; };
        const open = current.pending.filter((x) => (limit ? F.parts.some((p) => p.open && p.open(x.entries)) : !rewritten(x)));
        F.retracted.push(...current.pending.filter((x) => !open.includes(x)).map((x) => x.line));
        current.pending = open.length ? open : null;
      }
      F.alongside = changed; // 同じ返事の、ほかの操作で変えた件数（プログラムの誤りの文に使う）
      // 同じ欄に範囲が 2 つ以上ある時に、欄の全体を書いた操作は、どこまでがどの範囲の文かを決められないため、範囲ごとに書き直させる。
      // ほかの操作が通った時も、1 回だけ書き直させる（ほかの理由の書き直しの回数には数えない）。直った時は、断った理由を結果に書かない
      if (changed && current.split) { F.retracted.push(...current.split); current.split = null; }
      const split = applied && !held && !current.splitAsked ? lines.filter((x) => /replaceRange で範囲ごとに書き換えてください/.test(x)) : [];
      if (split.length) {
        Object.assign(current, { split, splitAsked: true });
        feedback.push(changed ? TEXT.split : TEXT.splitAll, ...split.map((x) => Protocol.plain(x, 500)));
        again = true;
      }

      // ほかの命令。書いた順に行う
      for (const x of commands) {
        if (ordered.includes(x)) continue;
        const r = await takeCommand(x);
        if (r) return typeof r === 'string' ? { next: r } : r;
      }
      // 1 回の返事の分をまとめて行う命令
      let gained = false;
      for (const command of new Set(commands.map((x) => x.command).filter((x) => x.end && Protocol.usable(x, F.caps)))) {
        const r = await command.end(F, ctx);
        if (r.feedback) feedback.push(r.feedback);
        if (r.again) { again = true; stuck = true; }
        if (r.ok) { told += 1; gained = true; }
        if (r.stop) return { next: 'end' };
      }
      if (gained) edited = true; // 編集案を受け取った後は、質問させない
      if (failed && !told && !changed) again = true;

      let images;
      if (F.looks.length) {
        if (current.looks >= limits.looks) feedback.push(`画像を求められるのは ${limits.looks} 回までです。見えている画像と文章だけで編集してください。`);
        else { queue.push(...F.looks); current.looks += 1; }
        F.looks = [];
      }
      if (queue.length) {
        const r = await takeImages(ctx);
        if (r.feedback) feedback.push(r.feedback);
        images = r.images;
        again = true;
      }

      // 操作が 1 件も通らなかった時は、理由を付けて 1 回だけ送り直す
      if (!again && applied && !held && !changed && lines.length && !commands.length && !current.refused) {
        current.refused = true;
        current.pending = lines.map((line, i) => ({ line, kind: (all[Math.min(i, all.length - 1)] || {}).op, entries: F.journal.filter((x) => x.reply === F.replies && x.line === line) })); // 書き直した時は、この回の理由を結果に表示しない
        feedback.push('書かれた操作は、次の理由で 1 件も受け付けませんでした。直して書き直してください。', ...lines.map((x) => Protocol.plain(x, 500)));
        again = true;
      }
      for (const w of Array.isArray(parsed.last && parsed.last.wanted) ? parsed.last.wanted : []) F.wanted.add(String(w));

      if (again) {
        const useful = changed || images || told;
        current.errors = useful && !stuck ? 0 : current.errors + 1;
        if (current.errors <= limits.fixes) return { next: 'again', feedback: say(), images };
        if (parsed.done || broken) return { next: 'done' };
      }
      if (parsed.done) return { next: parsed.last && parsed.last.whole === true ? 'end' : 'done' };

      // 途中で切れた返事と、読めない返事
      if (changed || gained) { current.sends -= 1; current.blank = 0; return { next: 'again', feedback: say() }; } // 進んでいる間は、回数に数えない
      current.blank += 1;
      const unread = !all.length && !commands.length && !ctx.truncated;
      if (current.blank > 1) {
        const reason = unread ? TEXT.unreadable : Job.TEXT.cutoff;
        await F.pause({ kind: 'error', reason, error: reason });
        current.blank = 0;
      }
      return { next: 'again', feedback: unread ? TEXT.unread : say() };
    }

    return {
      begin({ rounds }) {
        F.regions = Math.max(F.regions, rounds);
        noteCopied(F);
        current = { sends: 0, maxSends: limits.sends, looks: 0, errors: 0, blank: 0, refused: false, pending: null, copied: [], asked: null, asking: null, held: false, mark: null, split: null, splitAsked: false };
        F.region = current;
        queue = [];
        shown = [];
        F.looks = [];
      },
      rules: ({ round }) => {
        offered = canAsk(round);
        F.mayAsk = offered; // 働きごとの依頼文でも、質問できるかをそろえる
        return [Protocol.rules(F.caps, { canAsk: offered, answer: F.answer }), ...F.parts.map((p) => (p.rules ? p.rules(F) : ''))].filter(Boolean).join('\n\n');
      },
      drawing: () => F.parts.map((p) => (p.drawing ? p.drawing(F) : '')).find(Boolean) || '',
      handle,
    };
  }

  // ---- 段階（14.3） ------------------------------------------------------------------
  // Claude とやり取りして、下書きを編集する（CLMJob を、この進行の命令・送信・下書きで動かす）
  function runJob(F, job, signal) {
    const { o } = F;
    const bridge = Object.assign({}, F.draft, { apply: (operations, opts) => F.applyTo(F.draft, operations, opts), rebase: () => { const r = F.draft.rebase(); noteDropped(F, r); return r; } });
    const images = F.imagesOf(F.draft); // 画像は、下書きから読む
    noteCopied(F);
    F.region = null;
    F.stepsText = (ids) => stepsText(F, job, ids);
    const attached = (job.attachmentBlobs || []).length;
    return Job.run(Object.assign({}, o.common, job, {
      ask: (prompt, blobs, opts) => F.ask(prompt, blobs, opts), bridge, ready: null, commands: createCommands(F), signal,
      prepareImages: images.prepare, loadPixels: images.pixels, encodeSheet: images.encodeSheet, sheetMax: F.caps.images.ok ? F.caps.images.maxCount : 0,
      imageRoom: F.caps.images.ok ? Math.max(0, F.caps.images.maxCount - attached) : 0,
      onProgress: (p) => { const write = F.viewing; F.viewing = null; F.progress(Object.assign({ phase: 'edit' }, p, p.changed ? { changed: F.changed() } : null, write ? { phase: 'look', label: write(), write } : null)); },
    }));
  }
  // 編集（調べる → 編集する）
  async function edit(F) {
    const { o, result } = F;
    for (const job of o.jobs) {
      F.job = job;
      F.jobAt += 1;
      F.canAsk = !job.only; // 手順別AI編集と指摘の修正は、対象と目的が決まっている
      const r = await runJob(F, job, o.signal);
      for (const text of F.retracted) { const at = r.rejected.indexOf(text); if (at >= 0) r.rejected.splice(at, 1); }
      F.retracted = [];
      result.rejected.push(...r.rejected);
      result.summaries.push(...r.summaries);
      result.lastLines.push(...r.lastLines);
      if (r.reviseReport) result.reviseReport = (result.reviseReport || []).concat(r.reviseReport);
      result.asked = result.asked || r.asked;
      result.rounds += r.rounds;
      if (r.dedupe) F.dedupe = r.dedupe;
      result.noDuplicates = !!r.noDuplicates;
      result.dedupeOnly = !!r.dedupeOnly;
      if (F.stopped) throw flowEnd();
      if (!r.error) continue;
      if (isEnd(r.error) || isCancel(r.error)) throw r.error;
      await F.pause({ kind: 'error', reason: F.errorText(r.error), error: r.error, canContinue: false });
    }
  }
  // 描いた画像の記録 F.drawn（描いた画像 → { stepId, area, kind（mark・figure・compose）, made（図・合成の内容）, edits, ok（画像で確かめたか）, fixes（位置を直した回数）, draft（画像がある下書き。省略時は F.draft）, tag・about（編集案の画像の時の、呼び名と説明）}）。
  // 同じ画像を続けて直した時は、引き継ぐ
  function noteDrawn(F, d, fixed = false, more = null) {
    // モザイクかトリミングで、元の SVG がなくなった図。指示の前の画像から描き直した時（redo）は、その描き直しだけで決まる
    const gone = d.figureGone ? { title: d.figureGone, stepId: d.stepId } : d.edit && d.edit.redo ? null : F.figuresGone.get(d.from);
    if (gone) F.figuresGone.set(d.ref, gone);
    const old = F.drawn.get(d.from);
    const edits = fixed && old ? old.edits : (old && !(d.edit && d.edit.redo) ? old.edits : []).concat(d.edit || []); // 位置を直しただけの時は、付けた物の呼び方を変えない
    if (old) F.drawn.delete(d.from);
    const made = d.made || (old && old.made) || null; // 図・合成の時は、作った内容（checklist-ops.js の MADE の値）
    if (!made && !edits.some(Verify.placed)) return null; // 図形を消しただけの画像は、位置を確かめない
    const x = { stepId: d.stepId, area: d.area || (fixed && old && old.area) || null, kind: made ? made.kind : 'mark', made, edits, ok: false, fixes: old ? old.fixes + (fixed ? 1 : 0) : 0, draft: null, tag: '', about: '' };
    Object.assign(x, old ? { draft: old.draft, tag: old.tag, about: old.about } : null, more);
    F.drawn.set(d.ref, x);
    return x;
  }
  // 作った画像だけの時は「作った図の見た目を」、枠などがある時は「付けた枠を画像で」
  const wayOf = (noun) => (Object.values(MADE_NOUN).includes(noun) || noun === Object.values(MADE_NOUN).join('と、') ? 'の見た目を' : 'を画像で');
  const MADE_NOUN = { figure: '作った図', compose: '合成した画像' };
  // 確かめる物の呼び方（「付けた枠」「作った図」「作った図と、付けた枠」）
  function nounOf(list) {
    const edits = list.flatMap((x) => x.edits).filter(Verify.placed);
    const names = Object.keys(MADE_NOUN).filter((k) => list.some((x) => x.kind === k)).map((k) => MADE_NOUN[k]);
    return names.concat(edits.length || !names.length ? Verify.noun(edits.map((e) => Object.assign({ op: 'editImage' }, e))) : []).join('と、');
  }
  // 直させた操作を、書き直さずに終えた時は、理由を結果に残す（黙って捨てない）
  function noteCopied(F) {
    for (const x of (F.region && F.region.copied.splice(0)) || []) {
      if (!x.rest || x.rest.some((k) => x.keys.includes(k))) { F.dropped.push(x.reason); continue; }
      const [text, say] = x.left(x.rest); // 写した項目は直し、同じ操作のほかの項目を書かなかった時
      F.result.reasons.set(text, say);
      F.dropped.push(text);
    }
  }
  function noteDropped(F, r) {
    F.dropped.push(...((r && r.dropped) || []));
  }
  // 反映しなかった変更の文。反映した後の手順書がある時は、変更の一覧と同じ数え方の番号にする
  function unappliedText(F, u) {
    if (typeof u === 'string') return u;
    const { request, reasons } = F.result;
    const numbers = (request && request.numbers) || u.numbers;
    if (!numbers || !u.changes) return `${(u.labels || []).join('、')}: ${u.reason}`;
    const x = { labels: u.changes.map((c) => c.parts || c.label), tail: `: ${u.reason}`, numbers };
    const text = F.o.common.ops.reasonText(x, {});
    reasons.set(text, x);
    return text;
  }
  // 画像がある手順（処理の状況に表示する）。文を作る処理を返す。まだ反映していないため、番号は、下書きではなく今の手順書（o.now）で数える。
  // 下書きで追加した手順は「新しい手順」、待つ間に利用者が削除した手順は書かない。対象が「すべての手順書」の時は、手順書の題も書く
  async function stepsText(F, job, imageIds) {
    const sc = job.scope || {};
    const { ops } = F.o.common;
    const want = new Set(imageIds.map((id) => String(id).replace(/#\d+$/, '')));
    const full = await F.draft.getMany(sc.target === 'all' ? undefined : sc.checklistIds || [], { stepIds: [] });
    const lists = ((full && full.checklists) || []).map((c) => ({ id: c.id, title: c.title, steps: (c.sections || []).flatMap((s) => s.steps || []).filter((st) => want.has(st.id)) }));
    return () => {
      const today = F.o.now ? F.o.now() : null;
      const numbers = today && ops.stepNumbers(today);
      let left = 5; // 長くならないよう、5 件まで書く
      const texts = placesOf(lists, today || []).map((c) => {
        const nos = c.steps.map((st) => (!numbers ? st.no : numbers.get(st.id))).filter(Boolean).sort((x, y) => x - y);
        const added = numbers && c.steps.some((st) => !numbers.has(st.id) && !F.known.has(st.id));
        const shown = nos.slice(0, Math.max(0, left));
        const names = [shown.length ? `手順 ${shown.join('・')}` : '', added && left > nos.length ? '新しい手順' : ''].filter(Boolean).join('・');
        left -= nos.length + (added ? 1 : 0);
        return names ? `${sc.target === 'all' || (sc.target === 'range' && lists.length > 1) || !lists.some((x) => x.id === c.id) ? `「${ops.shortTitle(c.title, lists.map((x) => x.title)) || '無題'}」の` : ''}${names}` : '';
      });
      return texts.filter(Boolean).join('、') + (left < 0 ? ' ほか' : '');
    };
  }

  // 手順を、今ある手順書ごとに分ける（待つ間に、利用者が別の手順書へ移した手順がある）。今の手順書にない手順は、元の手順書に入れる
  function placesOf(lists, today) {
    const home = new Map(today.flatMap((c) => (c.sections || []).flatMap((s) => s.items || []).map((it) => [it.id, c])));
    const out = new Map(lists.map((c) => [c.id, { id: c.id, title: c.title, steps: [] }]));
    for (const c of lists) {
      for (const st of c.steps) {
        const at = home.get(st.id) || c;
        if (!out.has(at.id)) out.set(at.id, { id: at.id, title: at.title, steps: [] });
        out.get(at.id).steps.push(st);
      }
    }
    return [...out.values()];
  }

  // 結果の確認（結果を見て直す。基準 6-3）。pick: 確かめる画像を限る時の条件
  const draftOf = (F, x) => x.draft || F.draft;
  async function verify(F, pick = () => true) {
    const { limits } = F;
    if (!F.caps.images.ok) return;
    let fixes = 0;
    for (let show = 1; show <= limits.shows; show++) {
      for (const [ref, x] of [...F.drawn]) if (!draftOf(F, x).imageIdOf(ref)) F.drawn.delete(ref); // 後の操作で、別の画像に替わったか、削除された
      // key: 依頼文での画像の呼び名。編集案では、同じ画像を案の数だけ見せるため、案ごとに変える
      const items = [...F.drawn].filter(([, x]) => !x.ok && pick(x)).map(([ref, x]) => { const id = draftOf(F, x).imageIdOf(ref); return { ref, x, id, key: x.tag ? `${x.tag}:${id}` : id, area: x.area }; });
      if (!items.length) return;
      const noun = nounOf([...F.drawn.values()].filter(pick));
      const last = fixes >= limits.verifyFixes || show === limits.shows;
      F.progress({ phase: 'verify', label: `${noun}${wayOf(noun)}確かめています（${show} 回目）` });
      const wrong = await showAll(F, items, last);
      if (!wrong.length || last || !F.caps.images.ok) return;
      F.progress({ phase: 'verify', label: `${noun}${wrong.some((x) => x.operation.op !== 'editImage') ? '' : 'の位置'}を直しています` });
      if (!(await fixAll(F, wrong))) return;
      fixes += 1;
    }
  }
  // 確かめた結果。反映した画像だけを数える。made は、図と合成した画像がある時の、その分（poor: 読みにくい文字が残った図）
  function verified(F) {
    const all = [...F.drawn].filter(([ref]) => F.reflected.has(ref)).map(([, x]) => x);
    const own = all.filter((x) => x.made);
    const poor = own.filter((x) => (x.made.poor || []).length).map((x) => ({ stepId: x.stepId, title: x.made.title, texts: x.made.poor }));
    return Object.assign(countsOf(all.filter((x) => !x.made)), own.length ? { made: Object.assign(countsOf(own), { poor }) } : null);
  }
  function countsOf(list) {
    const ok = list.filter((x) => x.ok);
    const unsure = list.filter((x) => !x.ok);
    const tried = new Set(unsure.map((x) => x.fixes)); // 回数が画像ごとに違う時は、書かない（0）
    return { ok: ok.length, unsure: [...new Set(unsure.map((x) => x.stepId))], fixes: Math.max(0, ...ok.map((x) => x.fixes)), tried: tried.size === 1 ? [...tried][0] : 0, noun: nounOf(list) };
  }
  // 画像を見せて、合っている画像に印（ok）を付ける。戻り値は、直す操作 [{ draft, operation }]
  async function showAll(F, items, last) {
    const { o, limits } = F;
    const room = F.caps.images.maxCount;
    const outlines = new Map(); // 下書き → 確かめる手順の内容
    for (const { x } of items) {
      const d = draftOf(F, x);
      if (!outlines.has(d)) outlines.set(d, await d.getMany(undefined, { stepIds: [...new Set(items.filter((y) => draftOf(F, y.x) === d).map((y) => y.x.stepId))] }));
    }
    const sourceOf = (x) => (x.made && x.made.svg) || '';
    const queue = Verify.group(items, room, (y) => sourceOf(y.x).length);
    const wrong = [];
    // 1 組の画像を用意する。続けて並ぶ、同じ下書きの画像は、まとめて読む
    async function shotsOf(part) {
      const out = { blobs: [], sent: [] };
      for (let i = 0; i < part.items.length;) {
        const d = draftOf(F, part.items[i].x);
        const run = [];
        while (i < part.items.length && draftOf(F, part.items[i].x) === d) run.push(part.items[i++]);
        const got = await F.imagesOf(d).prepare(run.flatMap((x) => (part.whole && x.area ? [{ id: x.id }] : []).concat({ id: x.id, area: x.area || null, grid: !!x.area || x.x.kind !== 'figure' })), room - out.blobs.length, limits.edge);
        out.blobs.push(...got.blobs);
        out.sent.push(...(got.items || got.ids.map((id) => ({ id, area: null }))).map((s) => ({ item: run.find((x) => x.id === s.id), area: s.area })));
      }
      return out;
    }
    const work = async () => {
      while (queue.length) {
        const part = queue.shift();
        const { blobs, sent } = await shotsOf(part);
        const shown = part.items.map((x) => ({ item: x, imageId: x.key, kinds: [x.x.kind].concat(x.x.made && x.x.edits.some(Verify.placed) ? 'mark' : []), info: Object.assign(x.x.about ? { note: x.x.about } : {}, Verify.describe(outlines.get(draftOf(F, x.x)), x.id), madeInfo(x.x)), shots: sent.filter((s) => s.item === x) })).filter((x) => x.shots.length);
        if (!shown.length) continue;
        const r = await F.ask(Verify.prompt({ items: shown, instruction: F.job.instruction, mark: o.common && o.common.mark, last }), blobs, { needImages: true }, null);
        if (!r) return; // 画像を渡せなかった。確かめていないままにする
        const a = Verify.parse(r && r.text, shown.map((x) => x.imageId));
        for (const { imageId, item } of shown) {
          if (a.ok.has(imageId)) item.x.ok = true;
          wrong.push(...a.operations.filter((op) => op.imageId === imageId).map((op) => ({ draft: draftOf(F, item.x), operation: Object.assign({}, op, { imageId: item.id }) })));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limits.parallel, queue.length) }, work));
    return wrong;
  }
  // 図・合成の時に、直すのに必要な内容
  function madeInfo({ made, about, trouble }) {
    if (!made) return null;
    const note = [about, made.note, trouble ? `前の直し方は使えませんでした: ${trouble}` : ''].filter(Boolean).join('\n');
    return Object.assign(made.kind === 'figure' ? { figure: { title: made.title, svg: made.svg } } : { compose: made.spec }, note ? { note } : null);
  }
  // 直す操作を下書きに適用し、描き直した画像の記録に替える。範囲の外に出る直しだけを外す（partly。描いた物は、すでに範囲の中にあるため）
  async function fixAll(F, wrong) {
    const { job } = F;
    let changed = 0;
    for (const draft of new Set(wrong.map((x) => x.draft))) {
      const { operations, rejected, held, failed, denied } = await F.screen(wrong.filter((x) => x.draft === draft).map((x) => x.operation), draft);
      F.dropped.push(...rejected, ...held);
      for (const x of [...failed, ...denied]) { const y = F.drawn.get(x.ref); if (y) { y.trouble = x.why; changed += 1; } } // 理由を付けて、もう一度見せる
      if (!operations.length) continue;
      const r = await F.applyTo(draft, operations, { checklistId: (job.scope || {}).checklistId || null, attachments: [], only: job.only || null, partly: true });
      for (const d of r.drawn || []) noteDrawn(F, d, true);
      for (const p of F.parts) if (p.redrawn) p.redrawn(draft, r.drawn || []);
      changed += r.changes.length;
    }
    return changed > 0;
  }

  // 反映する内容を、利用者に選ばせる（編集案の比較。claude-flow-plans.js）
  async function choose(F) {
    for (const p of F.parts) if (p.choose) await p.choose(F);
  }

  // 範囲の外の変更が必要なことを答えた cannot か
  const beyondWord = (x) => (x.op === undefined || x.op === 'cannot') && (x.outside === true || /範囲/.test(x.reason || ''));
  // 対応できないと答えた要望を、後で書き直させた返事の物も含めて残す（F.cannots）。反映の前の確認に使う
  // 同じ返事の操作を分けて入れる間に変わった、画像の ID（手順の ID#位置）と、手順などに付けた名前（ref）を、後の操作に適用する。
  // Claude は、返事を書く前の ID で書いているため、そのまま入れると、別の画像を変えることがある
  function follower() {
    const maps = [];
    const refs = new Map();
    const image = (id) => maps.reduce((v, m) => (!m.has(v) ? v : m.get(v) === null ? `${v}（削除した画像）` : m.get(v)), id);
    const walk = (v, key) => {
      if (Array.isArray(v)) return v.map((x) => walk(x, key));
      if (v && typeof v === 'object') return Object.assign({}, v, Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)])));
      if (typeof v !== 'string') return v;
      return ['imageId', 'image', 'images'].includes(key) ? image(v) : /Ids?$/.test(key) && refs.has(v) ? refs.get(v) : v;
    };
    return {
      take(moves) {
        if (!moves) return;
        maps.push(moves.images);
        (moves.refs || []).forEach((v, k) => refs.set(k, v));
      },
      fix: (op) => (maps.length && op && typeof op === 'object' && !Array.isArray(op) ? walk(op, '') : op),
    };
  }
  function noteCannot(F, commands) {
    for (const x of commands) if (x.op === 'cannot' && !F.cannots.some((y) => y.request === x.request)) F.cannots.push({ request: Protocol.clip(x.request, Protocol.LIMITS.cannotText), reason: Protocol.clip(x.reason, Protocol.LIMITS.cannotText), outside: x.outside === true });
  }
  // 途中で切れたなどで読めなかった行から、分かる項目だけを取り出す。操作でない行（最後の行・画像の要求・質問）は null
  function readBroken(line) {
    const [, key, closed] = /^\{\s*"?(\w*)("?)/.exec(line);
    if (key && ['done', 'summary', 'reviseReport', 'wanted', 'whole'].some((k) => (closed ? k === key : k.startsWith(key)))) return null;
    const op = {};
    for (const [, name, text, end] of line.matchAll(/"(op|range|stepId|imageId|place|title|text|html|body|caution|note)"\s*:\s*"((?:[^"\\]|\\.)*)("?)/g)) {
      if (!(name in op) && (end || (text && ['op', 'text', 'html', 'body', 'caution', 'note'].includes(name)))) op[name] = text;
    }
    return ['look', 'ask'].includes(op.op) ? null : op;
  }
  // 反映していない操作（claude-flow-range.js の missedOf）が残っている指示で、draft の unitIds を反映すると、選んだ文が消えるか短くなるだけの範囲 { items, missed, cannots }。対応できない要望（cannot）だけがある時は、消える範囲だけを返す。ない時は null。
  const losses = (F, draft, preview, unitIds) => F.parts.map((p) => (p.losing ? p.losing({ draft, preview, unitIds }) : null)).find(Boolean) || null;

  // 反映の前の確認（基準 6-5）
  // again: 確認の判定の後に、反映の直前で、もう一度調べる時
  async function approve(F, again = false) {
    const { draft, result } = F;
    noteDropped(F, draft.rebase());
    const preview = draft.preview();
    F.preview = preview;
    F.unitIds = Approval.allUnits(preview.request);
    for (const p of F.parts) if (p.ready) p.ready(F);
    if (!F.unitIds.length) return;
    const measure = Approval.measure(preview);
    if (again && result.excluded) F.unitIds = Approval.withoutDeletion(preview.request, measure).unitIds;
    // 選んだ文が消えるだけの時。「短くして」のように正しい時もあるため、断らずに確かめる。返事の順番や、途中で切れたかに関係なく、最後の下書きで判定する
    const loss = losses(F, draft, preview, F.unitIds);
    const lossKey = (x) => JSON.stringify([x.range.id, x.now]);
    if (again ? !loss || loss.items.every((x) => F.told.has(lossKey(x))) : !measure.needs && !loss) return; // 一度確かめた文は、もう一度は確かめない
    const kept = Approval.withoutDeletion(preview.request, measure);
    F.progress({ phase: 'approve' });
    const a = await F.wait(Promise.resolve(F.o.ui.approve({ measure, request: preview.request, canExclude: kept.unitIds.length > 0, loss, unitText: (u) => unappliedText(F, u) })));
    if (a === 'wider') { result.wider = true; F.stopped = true; throw flowEnd(); }
    if (a === 'withoutDeletion') { F.unitIds = kept.unitIds; result.excluded = kept.excluded; return; }
    if (a !== 'all') { F.decision = 'discard'; throw flowEnd(); }
    if (loss) loss.items.forEach((x) => F.told.add(lossKey(x)));
  }

  // 反映。手順書を変えるのは、ここの 1 回だけ
  async function commit(F) {
    const { o, draft, result } = F;
    if (!F.unitIds.length) return;
    // 利用者が欄に入力していて反映を待つ間に、変更の一部が外れることがある。外れて、選んだ文が消えるだけになる時は、確かめてから反映する
    const limited = F.parts.some((p) => p.limited);
    if (limited && o.ready) {
      await F.wait(Promise.resolve(o.ready()));
      await approve(F, true);
      if (!F.unitIds.length) return;
    }
    for (let tries = 0; ; tries++) {
      F.progress({ phase: 'commit' });
      // 画像を保存する間などに利用者が直すと、変更の一部だけが外れることがある。選んだ範囲の指示では、外さずに戻り、文が消えるだけにならないかを、もう一度確かめる
      // （ほかの範囲へ移した文は、消える文に数えないため、消える文が今あるかでは決めない）
      const whole = limited && tries < 5;
      const r = await draft.commit({ request: F.preview.request, unitIds: F.unitIds, ready: o.ready, signal: o.signal, whole });
      if (r.code === 'dropped') {
        await approve(F, true);
        if (!F.unitIds.length) return;
        continue;
      }
      if (r.ok) {
        F.dropped.push(...(r.unapplied || []));
        for (const p of F.parts) if (p.committed) p.committed(r);
        F.reflected = new Set(r.images || []);
        for (const [ref, x] of [...F.drawn, ...F.figuresGone]) x.stepId = (draft.imageIdOf(ref) || x.stepId).replace(/#\d+$/, ''); // 描いた後に、画像が別の手順へ移った時
        if (!r.record) return;
        const m = Approval.measure(Object.assign({ request: r.request }, r.record));
        Object.assign(result, { ended: 'applied', request: r.request, changes: r.changes, count: Approval.total(m), rows: Approval.rowsOf(r.request, m), created: r.created, deleted: r.deleted });
        return;
      }
      F.decision = null; // 反映に失敗した時は、もう一度選べるようにする
      try { await F.pause({ kind: 'error', reason: r.message, error: Object.assign(new Error(r.message), { code: r.code, text: r.message }), canContinue: false }); } catch (e) {
        if (!isEnd(e) || F.decision !== 'apply') throw e;
      }
    }
  }

  // 重複の整理のうち、反映した分。待つ間の編集か［削除以外を反映する］で外れた分は、unapplied に数える
  function dedupeOf(F) {
    const d = F.dedupe;
    if (!d) return null;
    const count = (list, kind) => new Set(list.filter((c) => c.by === 'dedupe' && c.kind === kind)).size;
    const applied = F.result.changes;
    const units = F.preview && F.unitIds ? F.preview.request.units.filter((u) => u.keys.length && !F.unitIds.includes(u.id)) : [];
    const lost = F.dropped.concat(units).flatMap((u) => u.changes || []).filter((c) => !applied.includes(c));
    return Object.assign({}, d, { removedImages: count(applied, 'removeImage'), mergedSteps: count(applied, 'mergeSteps'), unapplied: count(lost, 'removeImage') + count(lost, 'mergeSteps') });
  }

  // 下書き → 画像を描いた範囲の ID
  const redrawn = new WeakMap();
  function redrawnIn(draft) {
    if (!redrawn.has(draft)) redrawn.set(draft, new Set());
    return redrawn.get(draft);
  }
  // 範囲の外の変更（結果の先頭に書く）のほかの、受け付けなかった理由
  const restOf = ({ reasons, outside }) => [...new Set(reasons)].filter((x) => !outside.some((y) => y.reason === x && !/、(?:描き|変更し|削除し|付け|行い)ませんでした$/.test(x)));
  // この指示で断った、範囲の外の変更のすべて（結果の outside の形）
  function refusedOf(F) {
    return { kind: !F.refused.length || F.refused.some((x) => x.kind === 'outside') ? 'outside' : 'loss', changes: F.refused.flatMap((x) => x.outside), plans: 0 };
  }
  // 何も反映せず、範囲の外の変更が必要なことだけを書く（書き直した返事にも範囲の外の変更があった時と、確認で対象を変えて依頼した時）
  function refuseAll(F) {
    Object.assign(F.result, { ended: 'nothing', outside: refusedOf(F), summaries: [], reviseReport: null, cannot: [], chosen: null, planned: false, rejected: [...new Set(F.refused.flatMap(restOf))] });
    F.dedupe = null;
    F.dropped = [];
    if (F.region) Object.assign(F.region, { copied: [], pending: null }); // 理由は、上の rejected に書いた
  }
  // 書き直した返事で終わった時も、断った内容を結果に書く。書かないと、指示の一部が反映されていないことが分からない
  function tellRefused(F) {
    const { result } = F;
    if (!F.refused.length || result.outside) return;
    const outside = refusedOf(F);
    if (result.ended === 'applied') {
      // 囲んだ範囲から出た図形などを、範囲の中に描き直した画像は、反映した物に入る
      // 場所を直して作った合成も、同じ
      // 同じ手順に、断られたままの画像か範囲があることもあるため、囲んだ範囲ごとに対応させる
      const steps = new Set(result.changes.filter((c) => c.kind === 'editImage').map((c) => c.stepId));
      const left = (c) => (c.areas && steps.has(c.stepId) ? Object.assign({}, c, { areas: c.areas.filter((x) => !redrawnIn(F.draft).has(x.id)) }) : c);
      outside.changes = outside.changes.map(left).filter((c) => !(c.areas && !c.areas.length) && !F.parts.some((p) => p.remade && p.remade(c)));
      if (outside.kind === 'outside' && outside.changes.length) result.outside = outside;
    } else if (['nothing', 'discarded'].includes(result.ended) && result.cannot.length) { // できない理由を答えた時は、その理由だけを表示する。対象を変えて依頼できるようにする
      if (outside.kind === 'outside') result.cannot = result.cannot.map((x) => Object.assign({}, x, { outside: true }));
    } else if (result.ended === 'nothing') {
      Object.assign(result, { outside, summaries: [], reviseReport: null, rejected: [...new Set(F.refused.flatMap(restOf))].concat(result.rejected) });
    } else if (result.ended === 'failed' || (result.ended === 'discarded' && (F.blank || outside.kind === 'outside'))) result.outside = outside; // 書き直しの途中で終わった時と、確認で［反映しない］を選んだ時
  }

  const STAGES = [edit, verify, choose, approve, commit];

  async function run(o) {
    const F = createState(o);
    const { result, draft } = F;
    try {
      for (let i = 0; i < STAGES.length; i++) {
        try { await STAGES[i](F); } catch (e) {
          if (F.held && F.decision === 'apply') F.stopped = true; // 書き直しの途中で上限になった。できた所だけを反映すると、文が失われることがある
          if (!isEnd(e) || F.stopped || F.decision !== 'apply' || i >= STAGES.indexOf(choose)) throw e;
          result.partial = true;
          i = STAGES.indexOf(choose) - 1; // できた所までを、案の選択（ない時は確認の判定）から進める
        }
      }
    } catch (e) {
      if (isEnd(e) && F.stopped) refuseAll(F);
      else if (isEnd(e)) result.ended = 'discarded';
      else if (isCancel(e) || (o.signal && o.signal.aborted)) { result.ended = 'cancelled'; result.error = Job.cancelError(); } else { result.ended = 'failed'; result.error = e; }
    } finally {
      draft.dispose(); // F.draft は、選んだ案をまとめた物に替わることがある
      for (const p of F.parts) if (p.dispose) p.dispose();
    }
    tellRefused(F);
    for (const p of F.parts) if (p.finish) p.finish(result);
    noteCopied(F);
    result.verify = verified(F);
    result.dedupe = dedupeOf(F);
    result.rejected.push(...new Set(F.dropped.map((u) => unappliedText(F, u))));
    result.skipped = new Set(F.dropped.filter((u) => typeof u !== 'string').map((u) => unappliedText(F, u))).size;
    if (result.ended !== 'cancelled') for (const name of F.wanted) { const t = Protocol.unavailable(name, F.caps[(Protocol.commandOf(name) || {}).cap], { part: result.changes.some((c) => c.kind === 'editImage'), none: !result.count }); const list = name === 'run' && result.count ? result.notices : result.unable; if (t && !list.includes(t)) list.push(t); }
    result.figuresGone = [...F.figuresGone].filter(([ref]) => F.reflected.has(ref)).map(([, x]) => x);
    return result;
  }

  return { run, capabilities, probes, parts, tools: { noteDrawn, verify, runJob, losses, redrawnIn, beyondWord, unappliedText }, LIMITS, TEXT };
});
