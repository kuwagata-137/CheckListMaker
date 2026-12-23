'use strict';
// 範囲を選んだ指示の、選択から反映までの試験（docs/design-ai-editing.md 6 章・6.1・14.10。基準 7-1〜7-3）。偽の Claude と、本物の下書きを Chromium で動かす
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage, realClick } = require('./browser-harness');
const { row, DONE, note } = require('./panel-browser');
const { start, BODY } = require('./range-browser');

const browserTest = browserPage(test, []);
const put = (range, text) => ({ op: 'replaceRange', range, text });
const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const ASK = { op: 'ask', question: 'どちらにしますか', options: [{ label: '短く' }, { label: '長く' }] };
const OUT = '選んだ範囲の外の変更のため、反映しませんでした';
const MOVED = '元の内容が変わりました。もう一度選んでください。';
const CIRCLE = { x: 45, y: 45, w: 30, h: 30 };
const frame = (box, type = 'rect') => ({ op: 'editImage', imageId: 'a#0', add: [{ type, ...box }] });

browserTest('範囲の指示: 指示欄から送ると、範囲の中だけを変え、外の変更は断る。1 回で元に戻せる（7-1・7-2）', async (s) => {
  const t = await start(s);
  const before = await t.state();
  await t.pick('.rb-body', '払った');
  await t.pickField('edit-caution', '税込み');
  assert.deepEqual(await t.chips(), ['手順 1 の本文「払った」', '手順 1 の注意「税込み」']);
  assert.equal(await t.target(), 'range');
  assert.deepEqual(await t.dedupe(), [false, true, '対象が「選んだ範囲」の時は、使えません。']);
  await t.order('');
  assert.equal(await t.message(), 'Claude への指示を入力してください。', '整理だけの指示は送れない');
  assert.equal((await t.sent()).length, 0);
  await t.order('ここを直して', row(put('r1', '支払った'), put('r2', '税抜き'), note('a', '外'), note('c', '外'), { op: 'deleteStep', stepId: 'd' }, { op: 'addStep', checklistId: 'c1', text: '新しい手順' },
    { op: 'setCover', checklistId: 'c1', title: '外' }, DONE));
  const text = await t.idle();
  assert.match(text, /対象: 「経費精算」の選んだ範囲（2 か所）/);
  assert.match(text, /Claude が 1 件を変更しました。/);
  assert.equal(text.split(OUT).length - 1, 5, '範囲の外の 5 件を断る');
  const [a, c, d] = [await t.step('a'), await t.step('c'), await t.step('d')];
  assert.deepEqual([a.body, a.caution, a.note, c.note, !!d], [BODY.replace('払った', '支払った'), '税抜きで入力する', '', '起動に 1 分かかる', true]);
  assert.deepEqual([await t.chips(), await t.target(), await t.dedupe()], [[], 'current', [true, false, '']], '反映した後は範囲を外し、整理のチェックを戻す');
  const sent = await t.sent();
  assert.equal(sent.length, 1);
  assert.match(sent[0].prompt, /利用者が選んだ対象: 選んだ範囲（変更できるのは、範囲の中だけ）[\s\S]*----- 選んだ範囲 ここから（区切り記号 [\s\S]*"range":"r1"[\s\S]*"range":"r2"[\s\S]*----- 選んだ範囲 ここまで（区切り記号 /);
  assert.equal((await t.state()).depth, before.depth + 1);
  await t.undo();
  assert.equal((await t.state()).json, before.json);
  assert.deepEqual(s.errors, []);
  await t.page.close();
});

browserTest('範囲の指示: 対象が「選んだ範囲」なのに範囲が渡らない時は、制限なしで進まず、送らずに終わる', async (s) => {
  const t = await start(s);
  const before = await t.state();
  await t.pick('.rb-body', '払った');
  await t.run(() => { window.CLMPanelRange.view.list = () => []; }); // 範囲の部品が、渡し忘れた時と同じ状態
  await t.order('直して', row(note('c', '外'), DONE));
  assert.match(await t.idle(), /うまくいきませんでした/);
  assert.equal((await t.sent()).length, 0);
  assert.equal((await t.state()).json, before.json);
  // 下書きは、いつも範囲を受け取る
  await t.page.close();
});

browserTest('範囲の指示: 下書きはすべて、範囲の制限を受け取る（案を比べる時の、案の下書きと、選んだ案をまとめる下書きも）', async (s) => {
  const t = await start(s);
  await t.run(() => { const b = window.__clmApp.aiBridge; const { openDraft } = b; window.opened = []; b.openDraft = (o) => { window.opened.push((o.ranges || []).map((r) => r.id).join()); return openDraft(o); }; });
  const opened = () => t.run(() => window.opened.splice(0));
  await t.pick('.rb-body', '払った');
  await t.order('直して', row(put('r1', '支払った'), DONE));
  await t.idle();
  assert.deepEqual(await opened(), ['r1']);
  await t.pick('.rb-body', '往復');
  await t.run(() => document.getElementById('cp-compare').click());
  await t.order('直して', row(plan('p1', 1, '甲', put('r2', '片道')), plan('p1', 2, '乙', put('r2', '行き帰り')), DONE), row(plan('p1', 1, '丙', put('r2', '帰り')), DONE));
  await t.page.waitForSelector('.cmp-dialog');
  await t.press('別の案を作る', '.cmp-dialog');
  await t.page.waitForFunction(() => /別の案を 1 つ表示/.test(document.querySelector('.cmp-dialog').textContent));
  await realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary'));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  const all = await opened();
  assert.ok(all.length >= 7 && all.every((x) => x === 'r2'), `下書き ${all.length} 件: ${all}`);
  assert.match((await t.step('a')).body, /帰りの時は/);
  await t.page.close();
});

browserTest('範囲の指示と案の比較: 選んだ文字だけを並べ、断った変更は並べない。［別の案を作る］も、その範囲の中だけを変える', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '払った');
  await t.pickField('edit-caution', '税込み');
  await t.run(() => document.getElementById('cp-compare').click());
  assert.deepEqual((await t.dedupe()).slice(0, 2), [false, true]);
  await t.order('直して', row(plan('p1', 1, '丁寧', put('r1', '支払った'), note('a', '外のメモ')), plan('p1', 2, '短く', put('r1', '出した'), note('c', '外のメモ')),
    plan('p2', 1, '税抜き', put('r2', '税抜き')), plan('p2', 2, '外だけ', note('d', '外のメモ')), DONE),
  row(plan('p1', 1, '別の言い方', put('r1', '使った'), note('a', '外のメモ')), plan('p1', 2, '注意を直す', put('r2', '別の所')), DONE));
  const box = () => t.run(() => document.querySelector('.cmp-dialog').textContent);
  await t.page.waitForSelector('.cmp-dialog');
  const first = await box();
  assert.match(first, /手順 1 の本文[\s\S]*払った[\s\S]*支払った[\s\S]*出した/);
  assert.doesNotMatch(first.replace(/1 件目[^。]*。?|2 件目[^。]*。?/g, ''), /外のメモ/, '断った変更を、反映する内容として並べない');
  const [p] = await t.sent();
  assert.match(p.prompt, /選んだ範囲ごとに、別の place[\s\S]*plan の operations の中に書いてください/);
  await t.press('別の案を作る', '.cmp-dialog');
  await t.page.waitForFunction(() => /別の案を 1 つ表示/.test(document.querySelector('.cmp-dialog').textContent));
  const again = (await t.sent())[1].prompt;
  const part = again.slice(again.indexOf('# 選んだ範囲'));
  assert.deepEqual([/"range":"r1"/.test(part), /"range":"r2"/.test(part)], [true, false], 'その場所の範囲だけを送る');
  assert.doesNotMatch(await box(), /外のメモ/);
  await realClick(t.page, () => document.querySelector('.cmp-dialog input[value="1"]'));
  await realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary'));
  await t.page.waitForFunction(() => /税抜き/.test(document.querySelector('.cmp-dialog').textContent));
  assert.doesNotMatch(await box(), /外だけ/, '範囲の中を変えない案は、選ばせない');
  await realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary'));
  const text = await t.idle();
  assert.match(text, /選んだ案を反映しました/);
  const a = await t.step('a');
  assert.deepEqual([a.body, a.caution, a.note, (await t.step('c')).note, (await t.step('d')).note], [BODY.replace('払った', '使った'), '税抜きで入力する', '', '起動に 1 分かかる', '両面で印刷する']);
  assert.deepEqual([await t.chips(), await t.dedupe()], [[], [true, false, '']]);
  assert.deepEqual(s.errors, []);
  await t.page.close();
});

browserTest('範囲の指示: 囲んだ画像を見せ、囲んだ範囲から出る図形は、確認で直した時も断る', async (s) => {
  const t = await start(s);
  await t.circle('a', 0, CIRCLE);
  assert.deepEqual(await t.chips(), ['手順 1 の画像 1 で囲んだ範囲']);
  await t.order('目立つようにして', row(frame({ x: 49, y: 49, w: 12, h: 12 }), frame({ x: 5, y: 5, w: 10, h: 10 }), DONE), row({ image: 'a#0', ok: true }, { done: true }));
  await t.idle();
  const sent = await t.sent();
  assert.deepEqual(sent.map((x) => x.images), [1, 2], '画像の言葉がない指示でも、囲んだ画像を見せる。確認では、全体と拡大を見せる');
  const one = await t.step('a');
  assert.deepEqual(one.imageEdits[0].objects.length, 1);
  assert.match(await t.last(), /囲んだ範囲の外に出るため/);
  // 修正指示でも、同じ範囲の中だけを直す
  assert.equal(await t.run(() => document.getElementById('cp-revise-mode').checked), true);
  await t.order('丸にして', row(frame({ x: 5, y: 5, w: 10, h: 10 }, 'ellipse'), frame({ x: 50, y: 50, w: 10, h: 10 }, 'ellipse'), Object.assign({ reviseReport: [{ request: '丸に', result: 'done', detail: '' }] }, DONE)), row({ image: 'a#0', ok: true }, { done: true }));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  assert.deepEqual((await t.step('a')).imageEdits[0].objects.map((o) => o.type), ['rect', 'ellipse']);
  assert.match((await t.sent())[0].prompt, /"area":\{"x":4/);
  // 反映した後に利用者が画像を編集した時は、囲んだ位置がずれるため、続けて送れない
  await t.run(() => { window.__test__.store.commit((x) => { const it = x.checklists[0].sections[0].items[0]; it.images = [x.checklists[0].sections[0].items[1].images[0]]; }); });
  await t.order('もう少し大きく');
  assert.match(await t.message(), /前回の指示で選んだ範囲が、その後に変わったため、続けて送れません/);
  assert.equal((await t.sent()).length, 0);
  await t.page.close();
});

browserTest('範囲の指示の後の修正指示: 書き換えた後の同じ範囲だけを変える。範囲の外を直した後は、続けて送れない', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '払った');
  await t.order('直して', row(put('r1', '実際に支払った'), DONE));
  await t.idle();
  await t.order('短くして', row(put('r1', '払う'), note('a', '外'), Object.assign({ reviseReport: [{ request: '短く', result: 'done', detail: '' }] }, DONE)));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  assert.match((await t.sent())[0].prompt, /"text":"実際に支払った"/);
  const a = await t.step('a');
  assert.deepEqual([a.body, a.note], [BODY.replace('払った', '払う'), '']);
  assert.match(await t.last(), new RegExp(OUT));
  await t.set('a', { body: a.body.replace('往復', '出張') });
  await t.order('元の言い方に戻して');
  assert.match(await t.message(), /範囲をもう一度選んで、新しい指示として送ってください。/);
  assert.equal((await t.sent()).length, 0);
  // 範囲を選ぶと、修正指示ではなく、新しい指示になる
  await t.pick('.rb-body', '片道');
  assert.deepEqual([await t.run(() => document.getElementById('cp-revise-mode').checked), await t.target(), await t.chips()], [false, 'range', ['手順 1 の本文「片道」']]);
  await t.page.close();
});

browserTest('範囲の指示: 待つ間に、範囲の中・同じ手順の外・別の手順を直した時と、手順を消した時は、違う場所に反映せず、理由を表示する（7-3）', async (s) => {
  const t = await start(s);
  const cases = [
    ['範囲の中', async () => t.set('a', { body: BODY.replace('払った', '払いました') }), true, 1],
    ['同じ手順の、範囲の外', async () => t.set('a', { note: '利用者のメモ' }), false, 1],
    ['別の手順', async () => t.set('b', { note: '利用者のメモ' }), false, 0],
    ['範囲の手順を削除', async () => t.run(() => { window.__test__.store.commit((x) => { x.checklists[0].sections[0].items.shift(); }); }), true, 1],
    ['別の手順書へ移動', async () => t.run(() => { window.__test__.store.commit((x) => { x.checklists.find((c) => c.id === 'c2').sections[0].items.push(x.checklists.find((c) => c.id === 'c1').sections[0].items.shift()); }); }), false, 0],
  ];
  const base = (await t.state()).json;
  // edit を、下書きに入れた後（反映の前の確かめより前）か、反映を始めた後に行う
  await t.run(() => {
    const b = window.__clmApp.aiBridge;
    const { openDraft } = b;
    b.openDraft = (o) => {
      const d = openDraft(o);
      const { apply, commit } = d;
      const at = async (name) => { if (window.when !== name) return; window.when = 'now'; while (window.when === 'now') await new Promise((r) => setTimeout(r, 10)); };
      return Object.assign(d, { apply: async (...a) => { const r = await apply(...a); await at('apply'); return r; }, commit: async (x) => { await at('commit'); return commit(x); } });
    };
  });
  let n = 0;
  for (const [when, [name, edit, lost, skipped]] of ['apply', 'commit'].flatMap((w) => cases.map((c) => [w, c]))) {
    await t.run((json) => { window.__test__.store.commit((x) => { x.checklists = JSON.parse(json); }); }, base);
    await t.show('a');
    await t.pick('.rb-body', '払った');
    await t.pickField('edit-caution', '税込み');
    const ids = await t.run((w) => { window.when = w; return window.CLMPanelRange.view.list().map((r) => r.id); }, when);
    await t.order('直して', row(put(ids[0], '支払った'), DONE));
    await t.page.waitForFunction(() => window.when === 'now');
    await edit();
    await t.run(() => { window.when = ''; });
    n += 1;
    await t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k && document.querySelector('.cp-status').hidden, n);
    const text = await t.last();
    const now = await t.step('a');
    if (['別の手順', '別の手順書へ移動'].includes(name)) assert.match(now.body, /支払った/, name); else if (now) assert.doesNotMatch(now.body, /支払った/, name);
    assert.equal(text.includes(MOVED), lost, `${when} ${name}: ${text}`);
    assert.equal(/手順書が編集されたため、変更 1 件は反映していません/.test(text), !!skipped, `${when} ${name}: ${text}`);
    if (name === '範囲の中') assert.match(text, /手順 1「申請する」の本文「払った」: 元の内容が変わりました/);
    if (name === '別の手順書へ移動') assert.match(text, /「出張の手配」の手順 2「申請する」の本文を変更/, '移った先の題と番号で書く');
    if (name === '範囲の手順を削除') assert.match(text, /削除された手順の本文「払った」: 元の内容が変わりました/);
    await t.run(() => { const v = window.CLMPanelRange.view; v.clear(); const m = document.getElementById('cp-revise-mode'); if (m.checked) m.click(); document.getElementById('cp-instr').value = ''; });
  }
  await t.page.close();
});

browserTest('範囲の指示: 送る時に元の内容が変わっていれば送らない。反映しなかった時・止めた時は、範囲を残す', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '払った');
  await t.set('a', { body: BODY.replace('払った', '出した') });
  assert.match((await t.chips())[0], new RegExp(MOVED));
  await t.order('直して');
  assert.match(await t.message(), /元の内容が変わった範囲があります。/);
  assert.equal((await t.sent()).length, 0);
  await t.pick('.rb-body', '出した');
  assert.deepEqual(await t.chips(), ['手順 1 の本文「出した」'], '選び直すと入れ替わる');
  await t.order('直して', { hang: true });
  await t.page.waitForFunction(() => window.sent.length === 1);
  assert.equal(await t.run(() => [...document.querySelectorAll('[data-range-image]')].every((b) => b.hidden)), true, '処理中は、範囲を加えられない');
  await t.press('止める');
  assert.match(await t.idle(), /止めました/);
  assert.deepEqual([await t.chips(), await t.target(), await t.run(() => document.getElementById('cp-instr').value)], [['手順 1 の本文「出した」'], 'range', '直して']);
  await t.page.close();
});

browserTest('範囲と、ほかの対象: 「この手順書」では「ここ」の場所として伝え、範囲の外も変えられる。使わない範囲は残す', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '払った');
  await t.page.selectOption('#cp-target', 'current');
  const noteText = () => t.run(() => document.getElementById('cp-sel-note').textContent);
  assert.match(await noteText(), /表示中の手順: 1。選んだ範囲の外も変更します/);
  await t.show('x', 'c2');
  await t.page.selectOption('#cp-target', 'current');
  assert.match(await noteText(), /選んだ範囲は使いません/);
  await t.show('a');
  await t.page.selectOption('#cp-target', 'current');
  await t.run(() => { document.getElementById('cp-dedupe').checked = false; });
  await t.order('ここに合わせて', row(note('c', '直した'), put('r1', '支払った'), DONE));
  assert.match(await t.idle(), /1 件を変更/);
  const { prompt } = (await t.sent())[0];
  assert.match(prompt, /変更する場所は、この範囲に限りません。[\s\S]*replaceRange は使えません。/);
  assert.deepEqual([(await t.step('c')).note, (await t.step('a')).body], ['直した', BODY]);
  assert.deepEqual(await t.chips(), []);
  await t.page.close();
});

browserTest('範囲の指示: 範囲の外の変更を断った後の返事でも質問でき、回答の後は、範囲の中だけを変える', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '払った');
  await t.order('直して', row(note('c', '外'), DONE), row(ASK), row(put('r1', '支払った'), note('c', '外'), DONE));
  await t.card('.cc-card');
  await t.press('おまかせで編集する');
  assert.match(await t.idle(), /1 件を変更/);
  assert.deepEqual([(await t.step('a')).body, (await t.step('c')).note], [BODY.replace('払った', '支払った'), '起動に 1 分かかる']);
  assert.deepEqual((await t.sent()).map((x) => /"op":"ask"/.test(x.prompt)), [true, true, false]);
  await t.page.close();
});

browserTest('範囲の指示: 別の手順書を開いて待つ時は題を書き、2 冊の範囲では、いつも題を書く', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '払った');
  await t.order('直して', row(ASK), row(put('r1', '支払った'), note('c', '外'), DONE));
  await t.card('.cc-card');
  await t.run(() => window.__clmApp.goEditor('c2'));
  await t.page.waitForFunction(() => /対象: 「経費精算」の選んだ範囲（1 か所）/.test(document.querySelector('.cc-card').textContent));
  await t.press('おまかせで編集する');
  assert.match(await t.idle(), /「経費精算」の手順 1「申請する」の本文を変更/);
  // 開いている手順書（出張の手配）の範囲と、経費精算の範囲
  await t.pick('.rb-body', '一番安い');
  await t.show('a');
  await t.pick('.rb-body', '支払った');
  assert.deepEqual(await t.chips(), ['「出張の手配」の手順 1 の本文「一番安い」', '手順 1 の本文「支払った」']);
  await t.order('直して', row(put('r2', '近い'), put('r3', '払った'), DONE));
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 2 && document.querySelector('.cp-status').hidden);
  const text = await t.last();
  assert.match(text, /対象: 「出張の手配」「経費精算」の選んだ範囲（2 か所）/);
  assert.match(text, /「経費精算」の手順 1[\s\S]*「出張の手配」の手順 1|「出張の手配」の手順 1[\s\S]*「経費精算」の手順 1/);
  assert.match((await t.step('x')).body, /近い宿/);
  await t.page.close();
});

browserTest('範囲と、手順別AI編集・確認・上限: ボタンの編集は範囲に限らず、範囲は残る。上限では、できた所までを反映できる', async (s) => {
  const t = await start(s);
  await t.pick('.rb-body', '払った');
  await t.run((a) => { window.sent.length = 0; window.answers.push(a); }, row({ op: 'updateStep', stepId: 'a', body: '<p>説明した本文</p>' }, DONE));
  await realClick(t.page, () => document.querySelector('#app .item.is-open [data-claude-tool="describe"]'));
  assert.match(await t.idle(), /1 件を変更/);
  assert.doesNotMatch((await t.sent())[0].prompt, /# 選んだ範囲/);
  assert.match((await t.chips())[0], new RegExp(MOVED), '本文が変わったため、選び直しを求める');
  assert.equal(await t.run(() => document.getElementById('cp-revise-mode').checked), false);
  await t.run(() => window.CLMPanelRange.view.clear());
  // 手順の文字をすべて消す範囲の指示は、反映の前に確認する
  await t.show('c');
  await t.pickField('edit-item', '旧システムを開く');
  await t.pickField('edit-note', '起動に 1 分かかる');
  await t.order('消して', row(put('r2', ''), put('r3', ''), DONE));
  await t.card('.cc-card');
  await t.press('反映しない');
  assert.match(await t.idle(), /反映しませんでした/);
  assert.equal((await t.chips()).length, 2, '反映しなかった時は、範囲を残す');
  // 途中で失敗した時は、できた所までを反映でき、範囲を外す
  await t.order('短くして', JSON.stringify(put('r2', '画面を開く')), { code: 'rate_limited' });
  await t.card('.cc-limit');
  await t.press('できた所までを反映する');
  await t.page.waitForFunction(() => document.querySelectorAll('.cp-entry').length === 3 && document.querySelector('.cp-status').hidden);
  assert.match(await t.last(), /できた所までを反映しました/);
  assert.deepEqual([(await t.step('c')).text, (await t.step('c')).note, await t.chips()], ['画面を開く', '起動に 1 分かかる', []]);
  await t.page.close();
});

browserTest('範囲の行の配置: 1366×768 で、一覧・整理・比較のチェック・入力欄・ボタンが同時に見える。多い時は一覧の中で送る', async (s) => {
  const t = await start(s);
  const inside = () => t.run(() => {
    const f = document.querySelector('.cp-form').getBoundingClientRect();
    const box = (q) => document.querySelector(q).getBoundingClientRect();
    return [...['#cp-target', '.crv-list', '#cp-instr', '#cp-dedupe', '#cp-dedupe-why', '#cp-compare'].map((q) => box(q).top >= f.top - 1 && box(q).bottom <= f.bottom + 1), box('.cp-send').bottom <= window.innerHeight, document.querySelector('.cp-form').scrollHeight <= document.querySelector('.cp-form').clientHeight + 1];
  });
  for (const w of ['往復', '付ける', '片道', '払った', '合計']) await t.pick('.rb-body', w);
  assert.equal((await t.chips()).length, 5);
  assert.deepEqual(await inside(), Array(8).fill(true), '履歴が空の時');
  const list = await t.run(() => { const b = document.querySelector('.crv-list'); const r = [...b.children].pop().getBoundingClientRect(); return [b.scrollHeight > b.clientHeight, r.bottom <= b.getBoundingClientRect().bottom + 1]; });
  assert.deepEqual(list, [true, true], '一覧の中で送り、加えた範囲を見せる');
  await t.order('直して', row(put('r1', '行き帰り'), DONE));
  await t.idle();
  for (const w of ['付ける', '片道', '払った', '合計']) await t.pick('.rb-body', w);
  assert.deepEqual(await inside(), Array(8).fill(true), '履歴がある時');
  assert.ok(await t.run(() => document.querySelector('.cp-log').clientHeight) >= 80);
  await realClick(t.page, () => document.querySelector('.crv-list .cp-x'));
  assert.equal((await t.chips()).length, 3);
  await t.page.close();
});

// ---- 図・合成・まとめて編集との組み合わせ（6 章） ------------------------------------------
const FIGURE = (word) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="400" height="200"><rect x="20" y="40" width="360" height="120" fill="#ffffff" stroke="#333333"/><text x="200" y="110" font-size="32" text-anchor="middle" fill="#111111">${word}</text></svg>`;
const COMPOSE = { op: 'compose', kind: 'inset', image: 'a#0', from: { x: 48, y: 48, w: 14, h: 14 }, to: { x: 5, y: 20, w: 30 } };
const code = (body) => ({ op: 'run', title: 'まとめて直す', code: `const out = []; for (const c of data.checklists) for (const s of c.sections) for (const x of s.steps) { ${body} } return out;` });
const done = (t, n) => t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k && document.querySelector('.cp-status').hidden, n);

browserTest('範囲と、図・合成・まとめて編集: 文章だけの範囲では断り、理由と、次にする事を結果に書く', async (s) => {
  const t = await start(s);
  const before = await t.state();
  await t.pick('.rb-body', '払った');
  await t.order('図を付けて、メモに番号も付けて', row({ op: 'figure', stepId: 'a', title: '流れ', svg: FIGURE('申請') }, COMPOSE, code('out.push({ op: "updateStep", stepId: x.id, note: "1" });'), DONE), row(DONE));
  const text = await t.idle();
  assert.match(text, /図「流れ」と合成した画像は追加していません。選んだ範囲の外を変えるため、作れませんでした。対象を「この手順書」にして、もう一度指示してください。/);
  assert.match(text, /「まとめて直す」は、まとめて編集できませんでした。文章の範囲を選んだ指示では使えません。/);
  assert.equal((await t.state()).json, before.json);
  assert.doesNotMatch((await t.sent())[0].prompt, /"op":"(?:figure|compose|run)"/);
  await t.page.close();
});

browserTest('範囲と、図・合成・まとめて編集: 画像の範囲では、すぐ後ろに合成し、続けて直せる。外を変えるまとめて編集は、全体を断る', async (s) => {
  const t = await start(s);
  const [a0, b0] = [await t.step('a'), await t.step('b')];
  await t.circle('a', 0, CIRCLE);
  await t.order('拡大した画像を付けて', row(COMPOSE, { op: 'figure', stepId: 'a', title: '流れ', svg: FIGURE('申請') }, code('out.push({ op: "updateStep", stepId: x.id, note: "1" });'), DONE), row(DONE), row({ image: 'a#1', ok: true }, { done: true }));
  await t.idle();
  let a = await t.step('a');
  assert.deepEqual([a.images.length, a.images[0], a.note], [2, a0.images[0], '']);
  assert.match(await t.last(), /図「流れ」は追加していません。選んだ範囲の外を変えるため/);
  assert.match((await t.sent())[0].prompt, /compose で作った画像は、選んだ画像のすぐ後ろにだけ追加できる/);
  // 修正指示でも、元の画像を選び続ける。ほかの手順の画像の編集と、前の指示で合成した画像の削除は断る
  await t.order('枠も付けて', row(frame({ x: 50, y: 50, w: 10, h: 10 }), { op: 'removeImage', imageId: 'a#1' }, { op: 'editImage', imageId: 'b#0', add: [{ type: 'rect', x: 50, y: 50, w: 10, h: 10 }] }, Object.assign({ reviseReport: [{ request: '枠', result: 'done', detail: '' }] }, DONE)), row({ image: 'a#0', ok: true }, { done: true }));
  await done(t, 2);
  a = await t.step('a');
  assert.deepEqual([a.images.length, a.imageEdits[0].objects.length, JSON.stringify(await t.step('b'))], [2, 1, JSON.stringify(b0)]);
  assert.equal((await t.last()).split(OUT).length - 1, 2);
  assert.deepEqual(s.errors, []);
  await t.page.close();
});

browserTest('範囲と図: 選んだ画像が Claude の作った図の時は、その図だけを直せる', async (s) => {
  const t = await start(s);
  await t.send('図を付けて', row({ op: 'figure', stepId: 'c', title: '流れ', svg: FIGURE('申請') }, { op: 'figure', stepId: 'c', title: '別の図', svg: FIGURE('経理') }, DONE), row({ image: 'c#0', ok: true }, { image: 'c#1', ok: true }, { done: true }));
  await t.idle();
  await t.run(() => { const m = document.getElementById('cp-revise-mode'); if (m.checked) m.click(); });
  await t.show('c');
  const before = await t.step('c');
  await t.circle('c', 0, { x: 10, y: 10, w: 80, h: 80 });
  await t.order('文字を直して', row({ op: 'figure', imageId: 'c#0', title: '流れ', svg: FIGURE('請求') }, { op: 'figure', imageId: 'c#1', title: '別の図', svg: FIGURE('変更') }, DONE), row(DONE), row({ image: 'c#0', ok: true }, { done: true }));
  await done(t, 2);
  const c = await t.step('c');
  assert.match(c.imageEdits[0].figure.svg, /請求/);
  assert.deepEqual([c.images.length, c.images[1], JSON.stringify(c.imageEdits[1])], [2, before.images[1], JSON.stringify(before.imageEdits[1])]);
  assert.match(await t.last(), /図「別の図」は直していません。選んだ範囲の外を変えるため、直せませんでした。/);
  await t.page.close();
});
