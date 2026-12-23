// claude-flow-plans.js — 案を比べてから反映する指示の進め方（CLMFlow.parts と CLMProtocol に登録する。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 7 章・14.10。案の用意とまとめ方は claude-plans.js、並べて選ぶ窓は claude-compare.js
// CLMFlow.run の o.compare が true の時だけ働く。o.here は、手順書の題を書かずに場所を表示する手順書の ID（開いている手順書）を返す関数
//   編集の段階: Claude の返事の命令 plan を集め、案ごとの下書きに入れる。手順書の下書き（F.draft）には、何も入れない
//   確認の段階: すべての案の画像を確かめる（F.drawn に、案ごとの下書きと呼び名を付けて加える）
//   選択の段階: o.ui.choose({ plans, ready, more }) → { [場所の id]: 案の番号 | null }。選んだ案をまとめた下書きを、F.draft にする
//     ready(): 窓を開く直前に呼ぶ。案を今の手順書に合わせ、選べる案があるかを返す。more(id, signal): ［別の案を作る］
//   F.compare: 命令 plan の受け取り先 { commands, plain（普通の編集を書き直させたか）, place（［別の案を作る］の場所）, take(round, rounds) }
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-flow.js'), require('./claude-protocol.js'), require('./claude-plans.js'));
  else factory(root.CLMFlow, root.CLMProtocol, root.CLMPlans);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Flow, Protocol, Plans) {
  'use strict';
  const TITLE = 'Claude の編集案'; // 案に分けずに返った編集の題
  const TEXT = {
    plain: '手順書の変更が、plan の外に書かれていたため、まだ使っていません。同じ変更も含めて、すべて plan の operations の中に書き直してください。',
    full: `編集案が ${Plans.LIMITS.places} か所になったため、残りの手順の編集案は作っていません。残りは、続けて指示してください。`,
    lost: '編集案の一部を作れませんでした',
    none: '案が返りませんでした',
    outside: '選んだ範囲の外の変更を含む編集案は、範囲の中の変更も含めて使えません。範囲の中の変更だけで書き直してください。範囲の外へ書く必要がある指示（ほかの欄や手順へ移す・写す・分ける）は、範囲の文を消すだけの案にせず、plan の代わりに、"outside":true を加えた cannot を返してください。',
  };
  const isOp = (x) => !!x && typeof x === 'object' && typeof x.op === 'string';

  Protocol.register({
    op: 'plan',
    cap: 'plan',
    rule: (caps) => Plans.rule({ ranges: !!caps.plan.ranges }),
    check: () => '', // 誤りは、返事の命令をまとめて受け取る時に、場所ごとに調べる
    run: async (cmd, F) => { F.compare.commands.push(cmd); return {}; },
    end: (F, ctx) => F.compare.take(ctx.round, ctx.rounds),
  });

  Flow.parts.push((F) => {
    if (!F.o.compare) return null;
    const { o, result } = F;
    const scope = o.jobs[0].scope || {};
    const ranges = o.jobs.flatMap((j) => j.ranges || []);
    const lost = new Map(); // 区切りの番号 → 使える案ができなかった場所の理由。後の返事で書き直した時は消す
    // 区切りの番号 → 範囲の外の変更を含むため、使えなかった案 { hidden（同じ場所に、ほかの案がある物）, failed（場所ごと使えず、書き直させた物） }
    const outside = new Map();
    let heldNow = []; // 今の返事で、範囲の外の変更を含んでいた案
    let sender = F; // 送っている状態（［別の案を作る］の間は、その状態）
    let chosen = false;
    const plans = Plans.create({
      open: ({ from }) => F.openDraft({ from }),
      lists: () => F.draft.preview().before, // Claude に見せた内容を基準にする
      now: () => F.openDraft(),
      ranges, warn: (plan) => warn(plan),
      here: o.here || (scope.target === 'current' ? scope.checklistId : null),
      list: scope.checklistId || null,
      async apply(draft, operations) {
        const screened = await sender.screen(operations, draft, { part: {} });
        const { operations: edits, rejected, held, failed, denied, originalOf } = screened;
        if (held.length) { // 直させる操作がある案は、その分を抜いて見せずに、案を作り直させる
          sender.record(null, operations, screened, draft);
          return { rejected: [], refused: operations, unusable: held.join('、') };
        }
        const r = await sender.applyTo(draft, edits, { checklistId: (F.job.scope || {}).checklistId || null, attachments: F.job.attachmentBlobs || [], only: F.job.only || null, denied, missing: rejected.length > 0 });
        sender.record(r, operations, screened, draft);
        if (r.held) { const x = { kind: r.held, reasons: r.rejected.concat(rejected), outside: r.outside || [] }; heldNow.push(x); F.refused.push(x); }
        const kept = new Set(r.held ? [] : edits.map(originalOf));
        return Object.assign({}, r, { rejected: rejected.concat(failed.map((x) => x.short), r.rejected), refused: operations.filter((x) => !kept.has(x)).concat((r.refused || []).map(originalOf)) });
      },
    });
    // 案の下に書く注意。反映していない操作がある指示で、その案では選んだ文が消えるか短くなるだけの時
    const warn = (plan) => {
      const preview = plan.draft.preview();
      const loss = Flow.tools.losses(F, plan.draft, preview, preview.request.units.map((u) => u.id));
      return !loss ? '' : `選んだ文が${loss.items.some((x) => x.now === '') ? '消えます' : '短くなります'}。${loss.missed.length ? `${loss.missed.some((x) => x.out) ? '範囲の外の' : '受け付けられない'}変更は含みません。` : '対応できなかった事があります。'}`;
    };
    const made = () => (chosen ? 0 : plans.places().length);
    const countPlans = () => plans.places().reduce((n, p) => n + p.plans.length, 0);

    // 案で描いた画像を、画像の確認の対象にする。作り直した案の、前の画像は外す
    function noteImages() {
      const all = plans.places().flatMap((p) => p.plans.map((plan) => ({ id: p.id, plan })));
      for (const [ref, x] of [...F.drawn]) if (x.draft && !all.some(({ plan }) => plan.draft === x.draft)) F.drawn.delete(ref);
      for (const { id, plan } of all) {
        const about = `編集案「${plan.title}」の画像`;
        for (const d of plan.drawn.filter((x) => plan.draft.imageIdOf(x.ref))) {
          const old = F.drawn.get(d.ref);
          if (old) Object.assign(old, { tag: `${id}-${plan.no}`, about }); else Flow.tools.noteDrawn(F, d, false, { draft: plan.draft, tag: `${id}-${plan.no}`, about });
        }
      }
    }
    const plain = (text) => Protocol.plain(text, 500); // 案の題と、場所の名前（手順書の文字）が入る文
    // 受け取った案の一覧。返事が続く時に、同じ案を繰り返させないため
    const received = () => {
      const list = plans.places();
      return list.length ? ['次の編集案を受け取りました。同じ案を繰り返さず、残りの案だけを書いてください。', ...list.map((p) => plain(`- ${p.name}: ${p.plans.map((x) => `案 ${x.no}「${x.title}」`).join('、')}`))].join('\n') : '';
    };

    F.compare = {
      commands: [], plain: false, place: null,
      async take(round, rounds) {
        const before = countPlans();
        if (this.commands.length) result.planned = true;
        heldNow = [];
        const r = await plans.add(this.commands.splice(0), { round });
        noteImages();
        // 範囲の外の変更のために使えなかった案は、結果の outside に書くため、ここには書かない
        const other = r.failed.filter((x) => !heldNow.some((h) => h.kind === 'outside' && h.reasons.some((why) => x.includes(why))));
        if (other.length) lost.set(round, other); else lost.delete(round);
        const old = (outside.get(round) || { hidden: [] }).hidden;
        outside.set(round, r.failed.length ? { hidden: old, failed: heldNow.slice() } : { hidden: old.concat(heldNow), failed: [] });
        const full = round < rounds && !r.failed.length && r.places >= Plans.LIMITS.places;
        if (full && !result.unable.includes(TEXT.full)) result.unable.push(TEXT.full);
        return { ok: r.plans > before, stop: full, again: r.failed.length > 0,
          feedback: [r.failed.length ? `次の編集案は使えません。直して書き直してください。\n${r.failed.map(plain).join('\n')}` : '', r.failed.length && heldNow.length ? TEXT.outside : '', received()].filter(Boolean).join('\n') };
      },
    };

    // ［別の案を作る］。その場所の手順だけを送り、返った案と入れ替える。進行の回数と時間は使わない
    async function more(id, signal) {
      F.draft.rebase();
      const G = F.aside(signal);
      let done = false;
      let reason = TEXT.none;
      G.compare = {
        commands: [], plain: false, place: id,
        async take() {
          const r = await plans.replace(id, this.commands.splice(0), { signal });
          done = r.ok;
          reason = r.reason;
          return { ok: done, stop: done, again: !done, feedback: done ? '' : `編集案は使えません（${plain(reason)}）。直して書き直してください。` };
        },
      };
      const steps = plans.stepIds(id);
      const mine = (imageId) => steps.includes(imageId.replace(/#\d+$/, ''));
      const job = Object.assign({}, F.job, { dedupe: false, dedupeOnly: false, only: steps.length ? Object.assign({}, F.job.only, { steps }) : F.job.only || null, ranges: plans.rangesOf(id), selectedImages: (F.job.selectedImages || []).filter(mine) });
      G.job = job;
      sender = G;
      try {
        const r = await Flow.tools.runJob(G, job, signal);
        if (!done) return { ok: false, reason: r.error ? F.errorText(r.error) : reason };
        noteImages();
        const drafts = plans.places().find((p) => p.id === id).plans.map((p) => p.draft);
        // 画像を確かめる送信に失敗しても、作れた案は選べるようにする（確かめられなかったことは、結果に書く）
        try { await Flow.tools.verify(G, (x) => drafts.includes(x.draft)); } catch (e) { if (signal && signal.aborted) throw e; }
        return { ok: true, reason: '' };
      } finally { sender = F; }
    }

    return {
      caps: { plan: { ok: true, reason: null, ranges: !!(o.draft && o.draft.ranges) } }, // 変更できる所を範囲の中に限る時だけ、範囲ごとに案を分けさせる
      rules: (S) => (S.compare.place ? plans.moreText(S.compare.place, (o.common || {}).mark) : ['# 編集案で答える',
        'この指示では、利用者が案を比べて選んだ後に、手順書へ反映します。手順書の変更は、すべて命令 plan で書いてください。',
        !S.mayAsk ? '' : '仕上がりが 2 通り以上に分かれる時は、質問せず、それぞれを別の案にしてください。削除や統合の対象が分からない時だけ、質問してください。'].filter(Boolean).join('\n')),
      // plan の外の編集。初めは書き直させ、それでも残る時は、案 1 つとして扱う（黙って捨てない）
      reply(S, { edits, commands }) {
        if (!edits.length) return { edits, commands };
        const c = S.compare;
        result.planned = true;
        if (!c.plain) { c.plain = true; if (!commands.some((x) => x.cmd.op === 'plan')) return { edits: [], commands, feedback: TEXT.plain }; }
        c.outside = (c.outside || 0) + 1;
        const cmd = { op: 'plan', place: c.place ? 'p1' : `（plan の外 ${c.outside}）`, plan: 1, title: TITLE, operations: edits.filter(isOp) };
        return { edits: [], commands: commands.concat({ no: 0, cmd, command: Protocol.commandOf('plan') }) };
      },
      made,
      redrawn: plans.redrawn,
      async choose() {
        if (!made()) return;
        F.progress({ phase: 'choose' });
        const ready = () => {
          F.draft.rebase();
          F.dropped.push(...plans.rebase()); // 送ってから窓を開くまでに、利用者が直した所
          noteImages();
          return plans.places().length > 0;
        };
        const choice = (await F.wait(Promise.resolve(o.ui.choose({ plans, ready, more })))) || {};
        const list = plans.places();
        const picked = list.map((p) => p.plans.find((x) => x.no === choice[p.id])).filter(Boolean);
        if (!list.length) return; // 待っている間の利用者の編集で、選べる案がなくなった
        result.chosen = { places: list.length, picked: picked.length };
        if (!picked.length) F.discard();
        for (const plan of picked) F.dropped.push(...plan.lost, ...plan.notes.slice(0, plan.notes.length - plan.lost.length)); // lost の分の文は、notes の後ろにある
        F.draft = plans.choose(choice);
        for (const id of picked.flatMap((plan) => [...Flow.tools.redrawnIn(plan.draft)])) Flow.tools.redrawnIn(F.draft).add(id);
        chosen = true;
      },
      finish(r) {
        if (!['applied', 'nothing'].includes(r.ended)) return;
        // 窓に並べなかった案がある時は、その件数も書く。書き直させた案は、claude-flow.js の tellRefused が書く
        const hidden = [...outside.values()].flatMap((x) => x.hidden);
        if (hidden.length) r.outside = Object.assign({ kind: hidden.some((x) => x.kind === 'outside') ? 'outside' : 'loss', changes: hidden.flatMap((x) => x.outside) }, r.outside, { plans: hidden.length });
        r.rejected.push(...new Set([...lost.values()].flat().map((x) => `${TEXT.lost}: ${x}`)));
      },
      dispose: () => plans.dispose(),
    };
  });

  return { TEXT, TITLE };
});
