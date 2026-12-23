// claude-flow.js — 1 件の指示を、編集・結果の確認・承認・反映の順に進める（CLMFlow。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 2 章・14.3・14.4・14.8・14.10。
//   - 編集は、手順書の複製（下書き。aiBridge.openDraft）に行い、最後に 1 回で反映する。途中で止めた時・失敗した時は、手順書を変えない。
//   - Claude は次の命令を返すだけとし、状態・回数・時間は、ここで管理する。
//   - 利用者を待つ所は、o.ui の Promise で表す（ask・approve・limit）。画面は claude-panel.js と claude-cards.js が作る。
//
// 関数一覧
//   run(o)            1 件の指示を最後まで進める。中止・失敗でも投げず、結果（FlowResult）の ended で返す（14.3）
//   capabilities({ imageLimits, runtime })   使える働き（14.8）。指示を送るたびに呼ぶ
//   LIMITS            回数と時間の上限
//   probes            自己診断の関数の表（働きの名前 → 関数。14.10。PR 8 で登録する）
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
  };
  const TEXT = {
    sends: '1 つの指示で Claude に送る回数の上限に達しました。',
    time: '1 つの指示の処理時間の上限に達しました。',
    unreadable: 'Claude の返事を読み取れませんでした。指示を短く分けて、もう一度お試しください。',
    noImage: '画像を添付できませんでした。画像の中身が必要な変更はしないでください。',
    unread: '前の返事に、読み取れる操作も最後の行もありませんでした。決められた形（1 行に 1 件の JSON と、最後の行）で書いてください。',
    askAgain: 'もう質問はできません。手順書の内容から決めて編集し、決めた内容を summary に書いてください。',
  };
  const probes = {};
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

  // ---- 1 件の処理の状態（F） -------------------------------------------------------------
  function createState(o) {
    const limits = Object.assign({}, LIMITS, o.limits);
    const clock = o.clock || realClock;
    const signal = o.signal || null;
    const reasons = new Map(); // 受け付けなかった理由の文 → 文の材料（指示欄が、手順書の題と番号を書き直すため）
    const opened = o.bridge.openDraft({ lists: o.lists === undefined ? null : o.lists });
    const draft = Object.assign({}, opened, { apply: async (...args) => { const r = await opened.apply(...args); for (const [text, x] of r.reasons || []) reasons.set(text, x); return r; } });
    const result = { ended: 'nothing', changes: [], count: 0, skipped: 0, rejected: [], created: [], deleted: [], request: null, summaries: [], reviseReport: null, lastLines: [], asked: false, rounds: 0,
      dedupe: null, noDuplicates: false, dedupeOnly: false, error: null, partial: false, verify: { ok: 0, unsure: [], fixes: 0, tried: 0, noun: '' }, cannot: [], question: null, excluded: null, waitedMs: 0, notices: [], reasons };
    const t0 = clock.now();
    let waiting = null; // 上限と失敗の選択を表示している間の Promise
    let extraTime = 0;
    const images = typeof o.images.on === 'function' ? o.images.on(draft) : o.images; // 画像は、下書きから読む
    const F = { o, limits, draft, images, caps: o.caps, result, drawn: new Map(), looks: [], decision: null, job: null, jobAt: 0, unitIds: null, answer: null, dropped: [], reflected: new Set(), wanted: new Set(),
      region: null, viewing: null, regions: 1, retracted: [], known: new Set(o.now ? o.common.ops.stepNumbers(o.now()).keys() : []) };

    const progress = (p) => { if (o.onProgress) o.onProgress(p); };
    F.progress = progress;
    F.changed = () => Approval.total(Approval.measure(draft.preview()));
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
          if (info.kind === 'error' && !changed) throw info.error || new Error(info.reason);
          const a = await F.wait(Promise.resolve(o.ui.limit({ kind: info.kind, reason: info.reason, changed, canContinue: info.canContinue !== false, request: draft.preview().request, job: { n: F.jobAt, total: o.jobs.length } })));
          if (a === 'continue') { if (info.extend) info.extend(); return; }
          result.error = info.error || info.reason;
          F.decision = a === 'apply' ? 'apply' : 'discard';
          throw flowEnd();
        })();
        waiting.catch(() => {}).then(() => { waiting = null; });
      }
      return waiting;
    };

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
    const errorText = (e) => (o.errorText ? o.errorText(e) : typeof e === 'string' ? e : String((e && e.message) || e));
    F.errorText = errorText;
    // opts.needImages の時は、画像を渡せなければ送り直さず、null を返す（画像を見ていない返事を、確かめた結果として扱わないため）
    // 送る。回数・時間・送信の誤りを扱い、続ける時は、同じ依頼文を送り直す。region: 送信の回数を数える区切り（重複の整理と結果の確認では数えない）
    F.ask = async (prompt, blobs, opts, region = F.region) => {
      let text = prompt;
      let pics = blobs || [];
      let retried = false;
      for (;;) {
        if (F.decision) throw flowEnd();
        if (signal && signal.aborted) throw Job.cancelError();
        if (region && region.sends >= region.maxSends) { await F.pause({ kind: 'limit', reason: TEXT.sends, extend: () => { region.maxSends += limits.sends; } }); continue; }
        if (timeLeft() <= 0) { await F.pause({ kind: 'limit', reason: TEXT.time, extend: () => { extraTime += limits.time - Math.min(0, timeLeft()); } }); continue; }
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
          await F.pause({ kind: 'error', reason: errorText(e), error: e });
        }
      }
    };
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
    let badAsks = 0; // 形に誤りのある質問。書き直しは 1 回だけ受け付ける
    let offered = false; // 今の依頼文に、質問の決まりを書いたか。受け付ける時も、これだけで判定する（依頼文と食い違わないようにするため）
    const canAsk = (round) => F.canAsk && !F.answer && round === 1 && !edited && badAsks < 2;

    async function takeImages(ctx) {
      const room = F.caps.images.ok ? ctx.room : 0;
      if (!room) { const ids = queue.map((x) => x.id); queue = []; return { feedback: `求められた画像は、添付できませんでした（添付資料の画像で、1 回に送れる枚数に達しています）: ${ids.join(', ')}` }; }
      const now = queue.slice(0, room);
      queue = queue.slice(room);
      shown = now;
      const where = await F.stepsText(now.map((x) => x.id));
      F.viewing = () => (where() ? `画像を確認しています（${where()}）` : '画像を確認しています'); // 次の送信の間、表示する
      const got = await F.images.prepare(now, room, limits.edge);
      const items = got.items || got.ids.map((id) => ({ id, area: null }));
      const notes = [];
      if (items.length) {
        notes.push(`求められた画像を、この順に添付しています: ${items.map((x) => (x.area ? `${x.id}（${Protocol.areaText(x.area)} の範囲を拡大。目盛りの数字は、画像全体の割合）` : x.id)).join(', ')}`);
      }
      const missing = now.filter((x) => !items.some((y) => y.id === x.id)).map((x) => x.id);
      const lines = [];
      if (missing.length) lines.push(`次の画像は、ないか、読み込めませんでした: ${missing.join(', ')}`);
      if (queue.length) lines.push(`求められた画像のうち、残りの ${queue.length} 枚は、次の依頼で添付します。今回の画像で編集できる分を、先に書いてください: ${queue.map((x) => x.id).join(', ')}`);
      return { feedback: lines.join('\n'), images: { blobs: got.blobs, ids: got.ids, notes } };
    }
    // 画像を見せられない画面では、位置を決める画像の編集をしない（13 章の 2）
    function withoutBlindEdits(edits) {
      if (F.caps.images.ok) return edits;
      const blind = (x) => !!x && x.op === 'editImage' && (x.add || x.update || x.mosaic || x.crop);
      if (edits.some(blind)) F.wanted.add('look'); // 理由は、結果の notices に表示する
      return edits.filter((x) => !blind(x));
    }

    async function askUser(q, ctx, seen) {
      const a = await F.wait(Promise.resolve(F.o.ui.ask(q)));
      const answer = !a || a.kind === 'auto' ? null : a.kind === 'option' ? q.options[a.index].label + (q.options[a.index].detail ? `（${q.options[a.index].detail}）` : '') : a.text;
      F.answer = { question: q.question, answer };
      F.result.question = { question: q.question, answer: answer == null ? null : a.kind === 'option' ? q.options[a.index].label : a.text };
      noteDropped(F, F.draft.rebase()); // 待っている間に編集された手順を、下書きに入れる
      if (!seen.length) return { next: 'again' };
      queue.unshift(...seen); // 質問の前に見せた画像を、編集する時にも見せる（求める回数には数えない）
      const { feedback, images } = await takeImages(ctx);
      return { next: 'again', feedback, images };
    }

    async function handle(parsed, ctx) {
      const { edits: all, commands, ask } = Protocol.split(parsed.operations);
      const feedback = [];
      let again = false;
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

      // 編集の操作
      let applied = null;
      let edits = withoutBlindEdits(all);
      for (const filter of Protocol.filters) {
        const r = filter(edits, F);
        edits = r.operations;
        F.dropped.push(...(r.rejected || []));
      }
      if (edits.length) {
        applied = await ctx.apply(edits);
        if (!applied) return { next: 'stop' };
        for (const d of applied.drawn || []) noteDrawn(F, d);
      }
      const changed = applied ? applied.changes.length : 0;
      if (changed) edited = true;

      // 操作以外の命令。登録した順に行う
      let failed = 0;
      let told = 0;
      for (const { no, cmd, command } of commands) {
        const bad = !Protocol.usable(command, F.caps) ? 'この画面では使えません' : command.check(cmd, F);
        if (bad) { feedback.push(Protocol.errorLine(no, cmd.op, bad)); failed += 1; continue; }
        const r = (await command.run(cmd, F, ctx)) || {};
        if (r.feedback) feedback.push(r.feedback);
        if (r.again) again = true;
        told += 1;
      }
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
      if (!again && applied && !changed && applied.rejected.length && !commands.length && !current.refused) {
        current.refused = true;
        F.retracted.push(...applied.rejected); // 送り直すため、この回の理由は結果に表示しない
        feedback.push('書かれた操作は、次の理由で 1 件も受け付けませんでした。直して書き直してください。', ...applied.rejected);
        again = true;
      }
      for (const w of Array.isArray(parsed.last && parsed.last.wanted) ? parsed.last.wanted : []) F.wanted.add(String(w));

      if (again) {
        const useful = changed || images || told;
        current.errors = useful ? 0 : current.errors + 1;
        if (current.errors <= limits.fixes) return { next: 'again', feedback: feedback.join('\n'), images };
        if (parsed.done) return { next: 'done' };
      }
      if (parsed.done) return { next: parsed.last && parsed.last.whole === true ? 'end' : 'done' };

      // 途中で切れた返事と、読めない返事
      if (changed) { current.sends -= 1; current.blank = 0; return { next: 'again' }; } // 進んでいる間は、回数に数えない
      current.blank += 1;
      const unread = !all.length && !commands.length && !ctx.truncated;
      if (current.blank > 1) {
        const reason = unread ? TEXT.unreadable : Job.TEXT.cutoff;
        await F.pause({ kind: 'error', reason, error: reason });
        current.blank = 0;
      }
      return { next: 'again', feedback: unread ? TEXT.unread : feedback.join('\n') };
    }

    return {
      begin({ rounds }) {
        F.regions = Math.max(F.regions, rounds);
        current = { sends: 0, maxSends: limits.sends, looks: 0, errors: 0, blank: 0, refused: false };
        F.region = current;
        queue = [];
        shown = [];
        F.looks = [];
      },
      rules: ({ round }) => {
        offered = canAsk(round);
        return Protocol.rules(F.caps, { canAsk: offered, answer: F.answer });
      },
      handle,
    };
  }

  // ---- 段階（14.3） ------------------------------------------------------------------
  // 編集（調べる → 編集する）
  async function edit(F) {
    const { o, result } = F;
    const bridge = Object.assign({}, F.draft, { rebase: () => { const r = F.draft.rebase(); noteDropped(F, r); return r; } });
    for (const job of o.jobs) {
      F.job = job;
      F.jobAt += 1;
      F.region = null;
      F.canAsk = !job.only; // 手順別AI編集と指摘の修正は、対象と目的が決まっている
      F.stepsText = (ids) => stepsText(F, job, ids);
      const attached = (job.attachmentBlobs || []).length;
      const r = await Job.run(Object.assign({}, o.common, job, {
        ask: (prompt, blobs, opts) => F.ask(prompt, blobs, opts), bridge, ready: null, commands: createCommands(F), signal: o.signal,
        prepareImages: F.images.prepare, loadPixels: F.images.pixels, encodeSheet: F.images.encodeSheet, sheetMax: F.caps.images.ok ? F.caps.images.maxCount : 0,
        imageRoom: F.caps.images.ok ? Math.max(0, F.caps.images.maxCount - attached) : 0,
        onProgress: (p) => { const write = F.viewing; F.viewing = null; F.progress(Object.assign({ phase: 'edit' }, p, p.changed ? { changed: F.changed() } : null, write ? { phase: 'look', label: write(), write } : null)); },
      }));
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
      if (!r.error) continue;
      if (isEnd(r.error) || isCancel(r.error)) throw r.error;
      await F.pause({ kind: 'error', reason: F.errorText(r.error), error: r.error, canContinue: false });
    }
  }
  // 描いた画像の記録 F.drawn（描いた画像 → { stepId, area, kind, edits, ok（画像で確かめたか）, fixes（位置を直した回数）}）。同じ画像を続けて直した時は、引き継ぐ
  function noteDrawn(F, d, fixed = false) {
    const old = F.drawn.get(d.from);
    const edits = fixed && old ? old.edits : (old && !(d.edit && d.edit.redo) ? old.edits : []).concat(d.edit || []); // 位置を直しただけの時は、付けた物の呼び方を変えない
    if (old) F.drawn.delete(d.from);
    if (!edits.some(Verify.placed)) return null; // 図形を消しただけの画像は、位置を確かめない
    const x = { stepId: d.stepId, area: d.area || (fixed && old && old.area) || null, kind: 'mark', edits, ok: false, fixes: old ? old.fixes + (fixed ? 1 : 0) : 0 };
    F.drawn.set(d.ref, x);
    return x;
  }
  const nounOf = (list) => Verify.noun(list.flatMap((x) => x.edits).map((e) => Object.assign({ op: 'editImage' }, e)));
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
        return names ? `${sc.target === 'all' || !lists.some((x) => x.id === c.id) ? `「${ops.shortTitle(c.title, lists.map((x) => x.title)) || '無題'}」の` : ''}${names}` : '';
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

  // 結果の確認（結果を見て直す。基準 6-3）
  async function verify(F) {
    const { limits } = F;
    if (!F.caps.images.ok) return;
    let fixes = 0;
    for (let show = 1; show <= limits.shows; show++) {
      for (const ref of [...F.drawn.keys()]) if (!F.draft.imageIdOf(ref)) F.drawn.delete(ref); // 後の操作で、別の画像に替わったか、削除された
      const items = [...F.drawn].filter(([, x]) => !x.ok).map(([ref, x]) => ({ ref, imageId: F.draft.imageIdOf(ref), stepId: x.stepId, area: x.area, kind: x.kind }));
      if (!items.length) return;
      const noun = nounOf([...F.drawn.values()]);
      const last = fixes >= limits.verifyFixes || show === limits.shows;
      F.progress({ phase: 'verify', label: `${noun}を画像で確かめています（${show} 回目）` });
      const operations = await showAll(F, items, last);
      if (!operations.length || last || !F.caps.images.ok) return;
      F.progress({ phase: 'verify', label: `${noun}の位置を直しています` });
      if (!(await fixAll(F, operations))) return;
      fixes += 1;
    }
  }
  // 確かめた結果。反映した画像だけを数える
  function verified(F) {
    const list = [...F.drawn].filter(([ref]) => F.reflected.has(ref)).map(([, x]) => x);
    const ok = list.filter((x) => x.ok);
    const unsure = list.filter((x) => !x.ok);
    const tried = new Set(unsure.map((x) => x.fixes)); // 回数が画像ごとに違う時は、書かない（0）
    return { ok: ok.length, unsure: [...new Set(unsure.map((x) => x.stepId))], fixes: Math.max(0, ...ok.map((x) => x.fixes)), tried: tried.size === 1 ? [...tried][0] : 0, noun: nounOf(list) };
  }
  // 画像を見せて、合っている画像に印（ok）を付ける。戻り値は、直す操作
  async function showAll(F, items, last) {
    const { o, limits } = F;
    const room = F.caps.images.maxCount;
    const outline = await F.draft.getMany(undefined, { stepIds: [...new Set(items.map((x) => x.stepId))] });
    const queue = Verify.group(items, room);
    const operations = [];
    const work = async () => {
      while (queue.length) {
        const part = queue.shift();
        const shots = part.items.flatMap((x) => (part.whole && x.area ? [{ id: x.imageId }] : []).concat({ id: x.imageId, area: x.area || null, grid: true }));
        const got = await F.images.prepare(shots, room, limits.edge);
        const sent = got.items || got.ids.map((id) => ({ id, area: null }));
        const shown = part.items.map((x) => ({ ref: x.ref, imageId: x.imageId, kind: x.kind, info: Verify.describe(outline, x.imageId) || {}, shots: sent.filter((s) => s.id === x.imageId) })).filter((x) => x.shots.length);
        if (!shown.length) continue;
        const r = await F.ask(Verify.prompt({ items: shown, instruction: F.job.instruction, mark: o.common && o.common.mark, last }), got.blobs, { needImages: true }, null);
        if (!r) return; // 画像を渡せなかった。確かめていないままにする
        const a = Verify.parse(r && r.text, shown.map((x) => x.imageId));
        for (const x of shown) if (a.ok.has(x.imageId)) F.drawn.get(x.ref).ok = true;
        operations.push(...a.operations);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limits.parallel, queue.length) }, work));
    return operations;
  }
  // 直す操作を下書きに適用し、描き直した画像の記録に替える
  async function fixAll(F, operations) {
    const { draft, job } = F;
    const r = await draft.apply(operations, { checklistId: (job.scope || {}).checklistId || null, attachments: [], only: job.only || null });
    for (const d of r.drawn || []) noteDrawn(F, d, true);
    return r.changes.length > 0;
  }

  // 編集案の比較（PR 7 で作る。F.places がある時だけ、利用者に聞く）
  async function choose(F) {
    if (F.places && F.places.length) F.chosen = await F.wait(Promise.resolve(F.o.ui.choose({ places: F.places })));
  }

  // 反映の前の確認（基準 6-5）
  async function approve(F) {
    const { draft, result } = F;
    noteDropped(F, draft.rebase());
    const preview = draft.preview();
    F.preview = preview;
    F.unitIds = Approval.allUnits(preview.request);
    if (!F.unitIds.length) return;
    const measure = Approval.measure(preview);
    if (!measure.needs) return;
    const kept = Approval.withoutDeletion(preview.request, measure);
    F.progress({ phase: 'approve' });
    const a = await F.wait(Promise.resolve(F.o.ui.approve({ measure, request: preview.request, canExclude: kept.unitIds.length > 0 })));
    if (a === 'withoutDeletion') { F.unitIds = kept.unitIds; result.excluded = kept.excluded; return; }
    if (a !== 'all') { F.decision = 'discard'; throw flowEnd(); }
  }

  // 反映。手順書を変えるのは、ここの 1 回だけ
  async function commit(F) {
    const { o, draft, result } = F;
    if (!F.unitIds.length) return;
    for (;;) {
      F.progress({ phase: 'commit' });
      const r = await draft.commit({ request: F.preview.request, unitIds: F.unitIds, ready: o.ready, signal: o.signal });
      if (r.ok) {
        F.dropped.push(...(r.unapplied || []));
        F.reflected = new Set(r.images || []);
        for (const [ref, x] of F.drawn) x.stepId = (draft.imageIdOf(ref) || x.stepId).replace(/#\d+$/, ''); // 描いた後に、画像が別の手順へ移った時
        if (!r.record) return;
        const m = Approval.measure(Object.assign({ request: r.request }, r.record));
        Object.assign(result, { ended: 'applied', request: r.request, changes: r.changes, count: Approval.total(m), counts: Approval.countsOf(m), created: r.created, deleted: r.deleted });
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

  const STAGES = [edit, verify, choose, approve, commit];

  async function run(o) {
    const F = createState(o);
    const { result } = F;
    try {
      for (let i = 0; i < STAGES.length; i++) {
        try { await STAGES[i](F); } catch (e) {
          if (!isEnd(e) || F.decision !== 'apply' || i >= STAGES.indexOf(approve)) throw e;
          result.partial = true;
          i = STAGES.indexOf(approve) - 1; // できた所までを、確認の判定から進める
        }
      }
    } catch (e) {
      if (isEnd(e)) result.ended = 'discarded';
      else if (isCancel(e) || (o.signal && o.signal.aborted)) { result.ended = 'cancelled'; result.error = Job.cancelError(); } else { result.ended = 'failed'; result.error = e; }
    } finally { F.draft.dispose(); }
    result.verify = verified(F);
    result.dedupe = dedupeOf(F);
    result.rejected.push(...new Set(F.dropped.map((u) => unappliedText(F, u))));
    result.skipped = new Set(F.dropped.filter((u) => typeof u !== 'string').map((u) => unappliedText(F, u))).size;
    if (result.ended !== 'cancelled') for (const name of F.wanted) { const t = Protocol.unavailable(name, F.caps[(Protocol.commandOf(name) || {}).cap], { part: result.changes.some((c) => c.kind === 'editImage') }); if (t && !result.notices.includes(t)) result.notices.push(t); }
    return result;
  }

  return { run, capabilities, probes, LIMITS, TEXT };
});
