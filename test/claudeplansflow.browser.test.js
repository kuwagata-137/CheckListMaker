'use strict';
// 案を比べてから反映する指示の、送信から反映までの試験（docs/design-ai-editing.md 7 章・14.10）。偽の Claude と、本物の下書きを Chromium で動かす
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { open, row, DONE, note } = require('./panel-browser');

const browserTest = browserPage(test, []);
const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const body = (stepId, text) => ({ op: 'updateStep', stepId, body: `<p>${text}</p>` });
const frame = (imageId, type = 'rect') => ({ op: 'editImage', imageId, add: [{ type, x: 49, y: 49, w: 12, h: 12 }] });
const TWO = [plan('p1', 1, '短く', note('c', '短いメモ')), plan('p1', 2, '例を付ける', note('c', '例のあるメモ'))];
const done = (summary = '案を作りました。') => ({ done: true, summary });

// 「案を比べてから反映する」にチェックを付けて送る関数などを加える
async function start(s) {
  const t = await open(s);
  await t.run(() => { window.CLMCompare.LIMITS.hold = 0; });
  t.compare = async (text, ...answers) => {
    await t.run(() => { const m = document.getElementById('cp-revise-mode'); if (m.checked) m.click(); const c = document.getElementById('cp-compare'); if (!c.checked) c.click(); });
    await t.run(([v, list]) => {
      window.sent.length = 0;
      window.answers.push(...list);
      const box = document.getElementById('cp-instr');
      box.value = v;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.cp-send .btn.primary').click();
    }, [text, answers]);
  };
  // 窓は自動では開かない。会話の履歴のカードのボタンを、マウスで押して開く
  t.window = async () => { await t.card('.cc-offer'); assert.equal(await t.run(() => !!document.querySelector('.cmp-dialog')), false); await t.press('編集案を比べる'); return t.page.waitForSelector('.cmp-dialog'); };
  t.gone = () => t.page.waitForFunction(() => !document.querySelector('.cmp-dialog'));
  t.pick = (no) => realClick(t.page, (n) => document.querySelector(`.cmp-dialog input[value="${n}"]`), no);
  t.go = () => realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary'));
  t.open = () => realClick(t.page, () => document.getElementById('tb-claude'));
  t.push = (label) => t.press(label, '.cmp-dialog');
  t.titles = () => t.run(() => [...document.querySelectorAll('.cmp-dialog .cmp-title')].map((x) => x.textContent));
  t.sent = () => t.run(() => window.sent);
  t.last = () => t.run(() => { const e = [...document.querySelectorAll('.cp-entry')].pop(); return e.querySelector('.cp-result').textContent; });
  t.checks = () => t.run(() => ['cp-compare', 'cp-dedupe'].map((id) => { const x = document.getElementById(id); return [x.checked, x.disabled]; }));
  t.status = () => t.run(() => document.querySelector('.cp-status-text').textContent);
  return t;
}

browserTest('案の比較: 送信から、画像の確認・選択・反映まで進み、1 回で元に戻せる', async (s) => {
  const t = await start(s);
  const before = await t.state();
  await t.compare('手順 1 の画像を分かりやすくして、手順 3 のメモも直して',
    row(plan('p1', 1, '枠で囲む', frame('a#0')), plan('p1', 2, '丸で囲む', frame('a#0', 'ellipse')), plan('p2', 1, '短く', note('c', '短いメモ')), plan('p2', 2, '例を付ける', note('c', '例のあるメモ')), done()),
    row({ image: 'place1-1:a#0', ok: true }, { image: 'place1-2:a#0', ok: true }, { done: true }));
  await t.window();
  assert.equal(await t.status(), '案を選ぶのを待っています');
  assert.equal((await t.state()).json, before.json, '選ぶまで、手順書は変わらない');
  const sent = await t.sent();
  assert.equal(sent.length, 2);
  assert.match(sent[0].prompt, /"op":"plan"[\s\S]*# 編集案で答える[\s\S]*質問せず、それぞれを別の案/);
  assert.equal(sent[1].images, 4, '2 つの案の画像を、1 回で確かめる');
  assert.match(sent[1].prompt, /画像 place1-1:a#0 の全体[\s\S]*画像 place1-2:a#0 の全体[\s\S]*編集案「枠で囲む」の画像/);
  assert.deepEqual(await t.titles(), ['今の内容', '案 1　枠で囲む', '案 2　丸で囲む']);
  await t.pick(2);
  await t.go();
  await t.pick(1);
  await t.go();
  const text = await t.idle();
  assert.match(text, /Claude が 2 件を変更しました。/);
  assert.match(await t.last(), /選んだ案を反映しました。\n?付けた枠を画像で確かめました。/);
  assert.doesNotMatch(text, /案を作りました|枠で囲む|例を付ける/, '選ばなかった案と、Claude の要約に触れない');
  const after = await t.state();
  assert.equal(after.depth, before.depth + 1);
  assert.equal(after.drafts, false);
  assert.equal((await t.items())[2].note, '短いメモ');
  assert.match(after.json, /"type":"ellipse"/);
  assert.doesNotMatch(after.json, /"type":"rect"/);
  assert.deepEqual(await t.checks(), [[false, false], [true, false]], '反映した後は外れ、整理は前の状態に戻る');
  await t.undo();
  assert.equal((await t.state()).json, before.json, '元に戻すのは 1 回');
  await t.page.close();
});

browserTest('案の比較: 一部だけ選ぶ・すべて反映しない・止める', async (s) => {
  const t = await start(s);
  const three = [...TWO, plan('p2', 1, '題', { op: 'updateStep', stepId: 'd', text: '印刷します' })];
  await t.compare('直して', row(...three, done()));
  await t.window();
  await t.go();
  await t.push('反映しない');
  assert.match(await t.idle(), /1 件を変更しました。.*選んだ案を反映しました（2 か所のうち 1 か所）。/s);
  const kept = (await t.state()).json;
  await t.compare('直して', row(...TWO, done()));
  await t.window();
  await t.push('反映しない');
  await t.gone();
  assert.match(await t.idle(), /反映しませんでした。/);
  assert.equal((await t.state()).json, kept);
  assert.deepEqual([await t.run(() => document.getElementById('cp-instr').value), (await t.checks())[0][0]], ['直して', true], '指示とチェックを残す');
  // 場所が 2 か所以上の時は、窓の［すべて反映しない］で終える。指示欄の［止める］は、窓が覆っていて押せない
  await t.compare('直して', row(...TWO, plan('p2', 1, '題', { op: 'updateStep', stepId: 'd', text: '申請書を印刷する' }), done()));
  await t.window();
  await assert.rejects(t.press('止める'), /modal-overlay/);
  await t.go();
  await t.push('すべて反映しない');
  await t.gone();
  assert.match(await t.idle(), /反映しませんでした。手順書は、指示を送る前のままです。/);
  assert.equal((await t.state()).json, kept);
  assert.deepEqual([await t.run(() => document.getElementById('cp-instr').value), (await t.checks())[0][0]], ['直して', true], '指示とチェックを残す');
  // 案を作っている間は、［止める］で終える
  await t.compare('直して', { hang: true });
  await t.press('止める');
  assert.match(await t.idle(), /止めました。手順書は変更していません。/);
  assert.equal((await t.state()).json, kept);
  await t.page.close();
});

browserTest('案の比較: 指示欄を閉じている時は、窓を急に出さず、通知と印で知らせる。待つ間に直した手順の案は使わない', async (s) => {
  const t = await start(s);
  await t.compare('直して', { code: 'upstream_error' }, row(...TWO, plan('p2', 1, '題', { op: 'updateStep', stepId: 'd', text: '印刷します' }), done()));
  await t.run(() => window.__clmClaudePanel.setOpen(false)); // 送り直すまでの 3 秒の間に閉じる
  await t.page.waitForFunction(() => document.querySelector('.tb-wait'));
  assert.equal(await t.run(() => document.querySelector('.tb-wait').textContent), '選択待ち');
  assert.match(await t.run(() => document.body.textContent), /Claude の編集案ができました。選ぶまで、手順書は変わりません。/);
  await t.run(async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 75)); }); // 窓を出さないことの確かめなので、待つ物がない
  assert.equal(await t.run(() => !!document.querySelector('.cmp-dialog')), false);
  await t.run(() => window.__test__.store.commit((x) => { x.checklists[0].sections[0].items[2].note = '利用者のメモ'; }));
  await t.open();
  await t.window();
  assert.deepEqual(await t.titles(), ['今の内容', '案 1　題'], '利用者が直した手順の案は、選ばせない');
  await t.go();
  const text = await t.idle();
  assert.match(text, /手順 3/);
  assert.match(text, /手順書が編集されたため、変更 1 件は反映していません/);
  assert.deepEqual((await t.items()).slice(2).map((x) => [x.text, x.note]), [['旧システムを開く', '利用者のメモ'], ['印刷します', '']]);
  await t.page.close();
});

browserTest('案の比較: 待つ間に別の手順書を開いた時は、場所の名前に手順書の題を付ける', async (s) => {
  const t = await start(s);
  await t.run(() => window.__test__.store.commit((x) => { x.checklists.push({ id: 'c2', title: '出張の手配', type: 'template', createdAt: 1, updatedAt: 5, sections: [{ id: 'z1', title: '章', items: [{ id: 'x', text: '宿を予約する', done: false, caution: '', note: '', time: '', body: '', images: [] }] }] }); }));
  const lead = () => t.run(() => document.querySelector('.cmp-dialog p').textContent);
  await t.compare('直して', { code: 'upstream_error' }, row(...TWO, done()));
  await t.run(() => { window.__clmClaudePanel.setOpen(false); window.__clmApp.goEditor('c2'); });
  await t.page.waitForFunction(() => document.querySelector('.tb-wait'));
  await t.open();
  await t.window();
  assert.match(await lead(), /^「経費精算」の手順 3 のメモ。/);
  await t.push('反映しない');
  await t.idle();
  await t.run(() => window.__clmApp.goEditor('c1'));
  await t.compare('直して', row(...TWO, done()));
  await t.window();
  assert.match(await lead(), /^手順 3 のメモ。/, '開いている手順書だけの時は、題を付けない');
  await t.push('反映しない');
  await t.gone();
  await t.idle();
  // 待つ間に利用者が別の手順書へ移した手順には、移った先の手順書の題を付ける
  await t.compare('直して', { code: 'upstream_error' }, row(...TWO, done()));
  await t.page.waitForFunction(() => window.sent.length > 0); // 送った後に移す
  await t.run(() => { window.__clmClaudePanel.setOpen(false); window.__test__.store.commit((x) => { const from = x.checklists[0].sections[0].items; x.checklists.find((c) => c.id === 'c2').sections[0].items.push(from.splice(from.findIndex((it) => it.id === 'c'), 1)[0]); }); });
  await t.page.waitForFunction(() => document.querySelector('.tb-wait'));
  await t.open();
  await t.window();
  assert.match(await lead(), /^「出張の手配」の手順 2 のメモ。/);
  await t.go();
  await t.gone();
  assert.match(await t.idle(), /「出張の手配」の手順 2「[^」]*」のメモを変更/);
  await t.page.close();
});

browserTest('案の比較: 選べる案がない時は、Claude の要約を表示しない', async (s) => {
  const t = await start(s);
  // 待つ間に、案の手順を消した
  await t.compare('直して', { code: 'upstream_error' }, row(...TWO, done('短い案と、例を付ける案を作りました。')));
  await t.run(() => window.__clmClaudePanel.setOpen(false));
  await t.page.waitForFunction(() => document.querySelector('.tb-wait'));
  await t.run(() => window.__test__.store.commit((x) => { x.checklists[0].sections[0].items.splice(2, 1); }));
  await t.open();
  await t.press('編集案を比べる');
  await t.idle();
  assert.equal(await t.run(() => !!document.querySelector('.cmp-dialog')), false);
  assert.match(await t.last(), /手順書は変更していません。/);
  assert.doesNotMatch(await t.last(), /案を作りました|例を付ける案/);
  // 使える案が 3 回返らなかった
  const bad = () => row(plan('p1', 1, '題', note('nai', 'x')), done('手順 9 を直す案を作りました。'));
  await t.compare('直して', bad(), bad(), bad());
  await t.idle();
  assert.equal((await t.sent()).length, 3);
  assert.match(await t.last(), /編集案の一部を作れませんでした/);
  assert.doesNotMatch(await t.last(), /案を作りました/);
  // 案が 1 つも返らなかった時は、変えなかった理由が書いてあるため、表示する
  await t.compare('誤字を直して', row(done('誤字はありませんでした。')));
  await t.idle();
  assert.match(await t.last(), /誤字はありませんでした。/);
  await t.page.close();
});

browserTest('案の比較: 比べている間に手順書が変わった時は、入れられなかった変更を結果に書く', async (s) => {
  const t = await start(s);
  await t.compare('直して', row(...TWO, plan('p2', 1, '題', { op: 'updateStep', stepId: 'd', text: '印刷します' }), done()));
  await t.window();
  await t.run(() => window.__test__.store.commit((x) => { x.checklists[0].sections[0].items[2].note = '別の画面で直したメモ'; }));
  await t.go();
  await t.go();
  const text = await t.idle();
  assert.match(text, /1 件を変更しました。Claude に送った後に手順書が編集されたため、変更 1 件は反映していません。[\s\S]*選んだ案を反映しました。/);
  assert.match(text, /手順 3「旧システムを開く」のメモ[\s\S]*Claude に送った後に編集されたため、反映しませんでした。/);
  assert.equal((await t.items())[2].note, '別の画面で直したメモ');
  await t.page.close();
});

browserTest('案の比較: 質問の後に案を選び、削除のある案は、反映の前に確認する', async (s) => {
  const t = await start(s);
  await t.compare('古い手順を消して', row({ op: 'ask', question: 'どの手順ですか。', options: ['手順 3', '手順 4'] }),
    row(plan('p1', 1, '削除する', { op: 'deleteStep', stepId: 'c' }), plan('p1', 2, '注意を書く', { op: 'updateStep', stepId: 'c', caution: '旧システム' }), done()));
  await t.card('.cc-question');
  await t.press('回答して編集を始める');
  await t.window();
  assert.doesNotMatch((await t.sent())[1].prompt, /質問せず、それぞれを/);
  await t.go();
  await t.card('.cc-approval');
  assert.equal((await t.items()).length, 4);
  await t.press('すべて反映する', '.cc-approval');
  await t.idle();
  assert.deepEqual((await t.items()).map((x) => x.id), ['a', 'b', 'd']);
  await t.page.close();
});

browserTest('案の比較: plan を使わない返事は書き直させ、それでも残る時は 1 つの案にする。使えない案は理由を付けて書き直させる', async (s) => {
  const t = await start(s);
  await t.compare('直して', row(note('c', '外のメモ'), done()), row(note('c', '外のメモ'), done()));
  await t.window();
  assert.match((await t.sent())[1].prompt, /plan の外に書かれていたため/);
  assert.deepEqual(await t.titles(), ['今の内容', '案 1　Claude の編集案']);
  await t.go();
  assert.match(await t.idle(), /1 件を変更/);
  await t.compare('直して', row(plan('p1', 1, '短く', note('zz', 'x')), done()), row(plan('p1', 1, '短く', note('d', 'x')), done()));
  await t.window();
  assert.match((await t.sent())[1].prompt, /次の編集案は使えません。直して書き直してください。\n案「短く」は使えません/);
  await t.go();
  assert.doesNotMatch(await t.idle(), /作れませんでした/, '書き直した案がある時は、前の誤りを表示しない');
  // 3 回続けて使えない時は、手順書を変えずに理由を表示する
  const bad = row(plan('p1', 1, '短く', note('zz', 'x')), done());
  const before = (await t.state()).json;
  await t.compare('直して', bad, bad, bad);
  assert.match(await t.idle(), /編集案の一部を作れませんでした/);
  assert.equal((await t.state()).json, before);
  await t.page.close();
});

browserTest('案の比較: 途中で切れた返事は続け、失敗した時は、できた案から選べる', async (s) => {
  const t = await start(s);
  const cut = row(TWO[0]).concat('\n{"op":"plan","pl');
  await t.compare('直して', cut, { code: 'rate_limited' });
  await t.card('.cc-limit');
  assert.match((await t.sent())[1].prompt, /次の編集案を受け取りました。[\s\S]*手順 3 のメモ: 案 1「短く」/);
  assert.match(await t.run(() => document.querySelector('.cc-limit').textContent), /ここまでに 1 か所の編集案を作りました。[\s\S]*できた案から選ぶ続ける反映しない/);
  await t.press('できた案から選ぶ', '.cc-limit');
  await t.window();
  await t.go();
  assert.match(await t.idle(), /1 件を変更しました。[\s\S]*できた所までを反映しました/);
  assert.equal((await t.checks())[0][0], true, '残りを続けて頼めるよう、チェックを残す');
  await t.page.close();
});

browserTest('案の比較: 画像の位置を案ごとに直し、［別の案を作る］の画像も確かめる', async (s) => {
  const t = await start(s);
  await t.compare('手順 1 の画像を分かりやすくして',
    row(plan('p1', 1, '枠', frame('a#0')), plan('p1', 2, '丸', frame('a#0', 'ellipse')), done()),
    row({ image: 'place1-2:a#0', ok: true }, { op: 'editImage', imageId: 'place1-1:a#0', update: [{ id: '__SHAPE__', x: 30, y: 30, w: 12, h: 12 }] }, { done: true }),
    row({ image: 'place1-1:a#0', ok: true }, { done: true }));
  await t.window();
  await t.page.waitForFunction(() => [...document.querySelectorAll('.cmp-pics img')].every((x) => x.naturalWidth));
  const n = (await t.sent()).length;
  // 1 回目は失敗し、窓の中に理由を表示する。前の案は残る
  await t.run(() => window.answers.push({ code: 'rate_limited' }));
  await t.push('別の案を作る');
  await t.page.waitForFunction(() => document.querySelector('.cmp-msg.is-error'));
  assert.deepEqual(await t.titles(), ['今の内容', '案 1　枠', '案 2　丸']);
  assert.equal(await t.run(() => !!document.querySelector('.cc-limit')), false, '進行の選択のカードは表示しない');
  await t.run((list) => window.answers.push(...list), [row(plan('p1', 1, 'ばつ印', frame('a#0', 'cross')), done()), row({ image: 'place1-1:a#0', ok: true }, { done: true })]);
  await t.push('別の案を作る');
  await t.page.waitForFunction(() => document.querySelectorAll('.cmp-title').length === 2);
  const more = (await t.sent()).slice(n + 1);
  assert.match(more[0].prompt, /# 別の案を作る場所: 手順 1 の画像/);
  assert.doesNotMatch(more[0].prompt.split('# 手順書').pop().split('\n').slice(0, 40).join(''), /"id":"c"/);
  assert.equal(more[1].images, 2);
  await t.go();
  assert.match(await t.idle(), /付けた×印を画像で確かめました。/);
  assert.match((await t.state()).json, /"type":"cross"/);
  await t.page.close();
});

browserTest('案の比較: 整理のチェックとの関係。修正指示と手順別AI編集では使わない', async (s) => {
  const t = await start(s);
  assert.deepEqual(await t.checks(), [[false, false], [true, false]]);
  await t.run(() => document.getElementById('cp-compare').click());
  assert.deepEqual(await t.checks(), [[true, false], [false, true]]);
  assert.equal(await t.run(() => document.getElementById('cp-dedupe-why').hidden), false);
  await t.run(() => document.querySelector('.cp-send .btn.primary').click());
  assert.equal(await t.run(() => document.querySelector('.cp-foot > .cp-msg').textContent), 'Claude への指示を入力してください。');
  // 手順別AI編集は、チェックがあっても、案を作らずに反映する
  await t.run((a) => { window.answers.push(a); document.querySelector('#app .item.is-open [data-claude-tool="describe"]').click(); }, row(body('a', '本文'), DONE));
  assert.match(await t.idle(), /1 件を変更/);
  assert.doesNotMatch((await t.sent())[0].prompt, /"op":"plan"|編集案で答える/);
  assert.equal((await t.checks())[0][0], true, '入力欄の設定は変えない');
  await t.run(() => document.getElementById('cp-revise-mode').click());
  assert.equal(await t.run(() => { const r = document.getElementById('cp-compare').closest('label'); return r.hidden || getComputedStyle(r).display === 'none'; }), true);
  await t.run((a) => { window.answers.push(a); document.getElementById('cp-instr').value = '短くして'; document.querySelector('.cp-send .btn.primary').click(); }, row(body('a', '短い本文'), Object.assign({ reviseReport: [{ request: '短く', result: 'done', detail: '' }] }, DONE)));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  assert.doesNotMatch((await t.sent())[1].prompt, /"op":"plan"|編集案で答える/);
  await t.run(() => { const m = document.getElementById('cp-revise-mode'); if (m.checked) m.click(); document.getElementById('cp-compare').click(); });
  assert.deepEqual(await t.checks(), [[false, false], [true, false]]);
  await t.page.close();
});
