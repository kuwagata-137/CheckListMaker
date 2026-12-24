'use strict';
// 画面のプログラムが、利用者のキー入力を奪わないことの試験（docs/spec-v1.3.0.md の「すべての PR に共通の基準」）
// 利用者の操作（isTrusted）で見分けるため、jsdom ではなく Chromium で、本物のキーを送って確かめる。
// 「壊した版」の試験は、守る仕組みを 1 つずつ外すと、同じ確認が不合格になることを確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./keyboard-harness');
const { until, wait, lines, DONE, PLANS, frame, MAKES, bigImage, made } = H;

let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });
const withApp = (name, options, fn) => test(name, async (t) => {
  started = started || H.launch();
  const { browser, reason } = await started;
  if (!browser) { t.skip(reason); return; }
  const s = await H.openApp(browser, options);
  await s.app.evaluate(() => { window.__step = (id, st = window.__clmApp.store.state) => st.checklists.flatMap((c) => c.sections.flatMap((x) => x.items)).find((x) => x.id === id); });
  try { await fn(s); } finally { await s.close(); }
});
// 部品の一部を外した版を作る。外す所がない時は誤りにする
const broken = (file, from, to) => { let hit = 0; return { edit: (src, f) => { if (f !== file) return src; assert.ok(src.includes(from), `外す所がない: ${from}`); hit += 1; return src.replace(from, () => to); }, used: () => hit }; };
const NO_KEEP = broken('index.html', 'const path = root.contains(a) ? fieldPath(a) : null;', 'const path = null;');
const NO_GUARD = broken('index.html', 'const blocked = (el) => ', 'const blocked = () => false; const unused = (el) => ');

// ---- 画面の外（会話欄）で打っている時 ----
const lost = (r) => r.reduce((n, f) => n + f.typed.length - f.got.length, 0);
withApp('会話欄で打ち続けている間に、送信・質問・確認・案の比較・失敗・点検などのすべての流れが進んでも、1 字も失われない', { framed: true }, async (s) => {
  const r = await H.typeOutside(s);
  assert.deepEqual(r.filter((f) => f.error).map((f) => `${f.name}: ${f.error.message}`), []);
  for (const f of r) assert.equal(f.got, f.typed, f.name);
  assert.ok(r.every((f) => f.typed.length >= 5), JSON.stringify(r.map((f) => [f.name, f.typed.length])));
  assert.deepEqual(s.errors, []);
});
withApp('壊した版: 入力先を守る仕組みを外すと、会話欄の文字が失われる', { framed: true, edit: NO_GUARD.edit }, async (s) => {
  const r = await H.typeOutside(s, ['指示の結果', '質問']);
  assert.ok(lost(r) > 5, `失われた字 ${lost(r)}`);
});

// ---- 画面の中の欄で打っている時 ----
const FIELDS = {
  メモ: (ids) => `#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`,
  手順の内容: (ids) => `#app .item[data-item="${ids[0]}"] [data-action="edit-item"]`,
  本文: (ids) => `#app .item[data-item="${ids[0]}"] .rb-body`,
};
const PAUSES = [500, 1300, 200, 2400]; // 0.5〜2.4 秒手を止めては、続けて打つ（5 秒は、案の比較で確かめる）
const json = (app) => app.evaluate(() => JSON.stringify(window.__clmApp.store.state.checklists));
// プログラムから送る。入力先は、打っている欄のまま
const send = (app, text, ...replies) => app.evaluate(([t, r]) => {
  if (document.getElementById('cp-panel').hidden) window.__clmClaudePanel.setOpen(true);
  window.__reply.push(...r);
  const mode = document.getElementById('cp-revise-mode'); if (mode.checked) mode.click();
  document.getElementById('cp-dedupe').checked = false;
  const i = document.getElementById('cp-instr');
  i.value = t;
  i.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('.cp-send .btn.primary').click();
}, [text, replies]);
const compareOn = (app, on = true) => app.evaluate((v) => { const c = document.getElementById('cp-compare'); if (c.checked !== v) c.click(); }, on);
// 欄に「あいうえお」を入れ、2 字目の後ろにカーソルを置く
async function place(s, name) {
  const sel = FIELDS[name](s.ids);
  await s.app.evaluate(([id, field]) => { window.__clmApp.store.commit((st) => { const it = window.__step(id, st); if (field === '本文') it.body = '<p>あいうえお</p>'; else it[field === 'メモ' ? 'note' : 'text'] = 'あいうえお'; }); window.__clmApp.showStep(window.__clmApp.currentChecklist().id, id); }, [s.ids[0], name]);
  await s.app.click(sel);
  await s.page.keyboard.press('Control+Home');
  await s.page.keyboard.press('ArrowRight');
  await s.page.keyboard.press('ArrowRight');
  const value = () => s.app.evaluate((x) => { const e = document.querySelector(x); return e.matches('.rb-body') ? e.innerText.replace(/\n+$/, '') : e.value; }, sel);
  return { sel, value, focused: () => s.app.evaluate((x) => document.activeElement === document.querySelector(x), sel) };
}
// 打つ → 止める を繰り返しながら、during を動かす。打った文字を返す
async function typeWhile(s, during) {
  let on = true;
  let typed = '';
  const run = (async () => {
    for (let i = 0; on; i += 1) {
      for (const ch of ['a', 'b', ' ', 'c']) { await s.page.keyboard.type(ch); typed += ch; await wait(30); }
      for (const end = Date.now() + PAUSES[i % PAUSES.length]; on && Date.now() < end;) await wait(50);
    }
    await s.page.keyboard.type('z');
    typed += 'z';
  })();
  try { await during(); } finally { on = false; await run; }
  return typed;
}
const idle = (app) => until(() => app.evaluate(() => document.querySelector('.cp-status').hidden && !!document.querySelector('.cp-entry')), '処理の終わり', 25000);
const appear = (app, sel) => until(() => app.evaluate((x) => !!document.querySelector(x), sel), sel, 25000);
const answer = (app, sel, label) => app.evaluate(([x, l]) => { [...document.querySelectorAll(`${x} button`)].find((b) => b.textContent === l).click(); }, [sel, label]);

const EVENTS = {
  async 結果({ app, ids }) { await send(app, '直して', lines({ op: 'updateStep', stepId: ids[1], note: '直した' }, { op: 'addStep', afterStepId: ids[1], text: '加えた手順' }, DONE)); await idle(app); },
  async 質問({ app, ids }) { await send(app, '消して', lines({ op: 'ask', question: 'どれですか。', options: [{ label: 'A' }, { label: 'B' }] }), lines({ op: 'updateStep', stepId: ids[1], note: '回答' }, DONE)); await appear(app, '.cc-question'); await wait(1600); await answer(app, '.cc-question', '回答して編集を始める'); await idle(app); },
  async 確認({ app, ids }) { await send(app, '消して', lines({ op: 'deleteStep', stepId: ids[2] }, DONE)); await appear(app, '.cc-approval'); await wait(1600); await answer(app, '.cc-approval', '反映しない'); await idle(app); },
  async 上限({ app, ids }) { await send(app, '直して', JSON.stringify({ op: 'updateStep', stepId: ids[1], note: '途中' }), ...Array(3).fill({ error: 'boom' })); await appear(app, '.cc-limit'); await wait(1600); await answer(app, '.cc-limit', '反映しない'); await idle(app); await app.evaluate(() => { window.__reply = []; }); },
  async 画像({ app, ids }) { await send(app, '画像に枠を付けて', lines(frame(ids[0], 30), DONE), lines({ image: `${ids[0]}#0`, ok: true }, { done: true })); await idle(app); },
  async 図と合成とまとめて編集({ app, ids }) { await bigImage(app, ids[2]); await send(app, '図と、余白を付けた画像と、時間を入れて', ...MAKES(ids)); await idle(app); await made(app, ids); },
  async 点検({ app }) { await app.evaluate(() => { window.__reply = Array(6).fill('{"done":true}'); [...document.querySelectorAll('#cp-panel button')].find((b) => b.textContent === '手順書点検').click(); }); await idle(app); await app.evaluate(() => { window.__reply = []; }); },
  async 案の比較({ app, ids }) { await compareOn(app); await send(app, '比べたい', PLANS(ids[1])); await appear(app, '.cc-offer'); await wait(6000); assert.equal(await app.evaluate(() => !!document.querySelector('.cmp-dialog')), false, '手を止めても、窓を開かない'); await answer(app, '.cp-status', '止める'); await idle(app); await compareOn(app, false); },
  async 元に戻す({ app }) { await app.evaluate(() => { window.__clmApp.store.undo(); window.__clmApp.store.redo(); }); },
  async 保存の失敗({ app }) { await app.evaluate(() => { const real = window.storageAPI.save; window.storageAPI.save = async () => ({ ok: false, error: '試験' }); window.__clmApp.store.commit((s) => { s.checklists.find((c) => c.title.startsWith('出張申請')).title += '。'; }); setTimeout(() => { window.storageAPI.save = real; }, 1500); }); await appear(app, '.save-retry-bar'); await until(() => app.evaluate(() => !document.querySelector('.save-retry-bar')), '保存し直して、表示が消える'); },
  async 描き直し({ app }) { await app.evaluate(() => { const A = window.__clmApp; A.setStepTools((item, t) => window.CLMStepEdit.html(item, t, '')); A.renderTopbar(); }); await wait(300); },
};
async function typeInside(s, name, events) {
  const f = await place(s, name);
  const typed = await typeWhile(s, async () => { for (const e of events) await EVENTS[e](s); });
  await wait(200);
  const body = await f.value();
  return { want: `あい${typed}うえお`, got: body.replace(/\u00a0/g, ' '), focused: await f.focused(), stored: await s.app.evaluate(([n, id]) => { document.activeElement.blur(); const it = window.__step(id); return (n === '本文' ? it.body.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ') : it[n === 'メモ' ? 'note' : 'text']); }, [name, s.ids[0]]) };
}
for (const [name, events] of [['メモ', Object.keys(EVENTS)], ['本文', ['結果', '質問', '確認', '画像', '図と合成とまとめて編集', '案の比較', '保存の失敗', '描き直し']], ['手順の内容', ['結果', '確認', '上限', '図と合成とまとめて編集', '描き直し']]]) {
  withApp(`${name}を打っては手を止めるのを繰り返す間に、${events.join('・')}が起きても、文字もカーソルの位置も変わらない`, {}, async (s) => {
    const r = await typeInside(s, name, events);
    assert.equal(r.got, r.want);
    assert.equal(r.focused, true, '入力先が移らない');
    assert.equal(r.stored.trim(), r.want.trim(), '打った文字が保存される');
    assert.deepEqual(s.errors, []);
  });
}
withApp('上の検索欄を打っては手を止めるのを繰り返す間に、結果・確認・図・合成・まとめて編集・案の比較・描き直しが起きても、文字が失われない', {}, async (s) => {
  const sel = '.tb-search input';
  await s.app.click(sel);
  const typed = await typeWhile(s, async () => { for (const e of ['結果', '確認', '図と合成とまとめて編集', '案の比較', '描き直し']) await EVENTS[e](s); });
  assert.deepEqual(await s.app.evaluate((x) => { const e = document.querySelector(x); return [e.value, document.activeElement === e]; }, sel), [typed, true]);
  assert.deepEqual(s.errors, []);
});
withApp('壊した版: 描き直す時に欄を引き継がないと、打っている文字が失われる', { edit: NO_KEEP.edit }, async (s) => {
  const r = await typeInside(s, 'メモ', ['描き直し']);
  assert.notEqual(r.got, r.want);
});

// ---- 案の比較の窓 ----
const opened = (app) => app.evaluate(() => !!document.querySelector('.cmp-dialog'));
async function offered(s) {
  const f = await place(s, 'メモ');
  await s.page.keyboard.type('abc ');
  await compareOn(s.app);
  await send(s.app, '比べたい', PLANS(s.ids[1]));
  await appear(s.app, '.cc-offer');
  return f;
}
withApp('案の比較: 打っている間は窓を開かず、印・通知・ボタンで知らせる。欄を離れても、Enter・Space・Esc・矢印を押しても開かない。ボタンで開いた直後の Enter・Space では決まらない', {}, async (s) => {
  const { page, app } = s;
  const f = await offered(s);
  const before = await json(app);
  assert.deepEqual(await app.evaluate(() => [document.querySelector('#tb-claude .tb-wait').textContent, document.querySelector('#toast-host .toast-action').textContent, document.querySelector('.cc-offer .btn').textContent]), ['選択待ち', '編集案を比べる', '編集案を比べる']);
  if (process.env.CLM_SHOT) await page.screenshot({ path: `${process.env.CLM_SHOT}/編集案の選択待ち.png` });
  for (const ms of [500, 1300, 5000]) { await wait(ms); assert.equal(await opened(app), false); await page.keyboard.type('de'); }
  await page.keyboard.press('Enter');
  await page.keyboard.type('f');
  assert.equal(await f.value(), 'あいabc dedede\nfうえお');
  for (const key of ['Escape', 'ArrowDown', 'ArrowUp', 'Space', 'Enter', 'Escape']) { await page.keyboard.press(key); await wait(250); }
  await wait(1500);
  assert.equal(await opened(app), false, '欄を離れても、自動では開かない');
  assert.equal(await app.evaluate(() => document.querySelector('.cp-status-text').textContent), '案を選ぶのを待っています');
  await app.click('.cc-offer .btn');
  await until(() => opened(app), '窓');
  const title = () => app.evaluate(() => document.activeElement.textContent);
  assert.equal(await title(), '編集案を比べる');
  await wait(700);
  for (const key of ['Enter', 'Space', 'Enter', 'Space', 'Escape', 'Enter']) await page.keyboard.press(key);
  assert.deepEqual([await opened(app), await title()], [true, '編集案を比べる']);
  if (process.env.CLM_SHOT) await page.screenshot({ path: `${process.env.CLM_SHOT}/編集案を比べる窓を開いた直後.png` });
  const notes = (text) => JSON.parse(text).flatMap((c) => c.sections.flatMap((x) => x.items)).filter((x) => x.id === s.ids[1]).map((x) => x.note);
  assert.deepEqual(notes(await json(app)), notes(before), '手順書は、まだ変わらない');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await idle(app);
  assert.equal(notes(await json(app))[0], '例のあるメモ');
});
withApp('案の比較: 通知のボタンでも開ける。打っていない時も、自動では開かず、入力先もカードへ移さない', {}, async (s) => {
  const { page, app } = s;
  await offered(s);
  await app.click('#toast-host .toast-action');
  await until(() => opened(app), '窓');
  await wait(600);
  await answer(app, '.cmp-dialog', '反映しない');
  await idle(app);
  await app.click('.cp-log');
  await compareOn(app);
  await send(app, '比べたい', PLANS(s.ids[1]));
  await appear(app, '.cc-offer');
  assert.equal(await app.evaluate(() => document.querySelector('.cc-offer').textContent), '編集案が 2 件できました選ぶまで、手順書は変わりません。編集案を比べる');
  await wait(2500);
  for (const key of ['Enter', 'Space', 'ArrowDown', 'Enter']) await page.keyboard.press(key);
  await wait(300);
  assert.deepEqual([await opened(app), await app.evaluate(() => !!document.activeElement.closest('.cc-offer'))], [false, false]);
});
withApp('壊した版: 手を 1 秒止めたら打ち終えたとみなして窓を開くと、続けて打った文字が失われる', { edit: broken('claude-panel.js', 'await Promise.race([present(entry, wait, (done) => targeted(entry, window.CLMCards.offer(wait.offer, done)), true), whenAborted(signal)]);', 'await waitReady();').edit }, async (s) => {
  const f = await place(s, 'メモ');
  await s.page.keyboard.type('abc ');
  await compareOn(s.app);
  await send(s.app, '比べたい', PLANS(s.ids[1]));
  await wait(1300);
  await until(() => opened(s.app), '窓', 5000);
  await s.page.keyboard.type('def');
  assert.doesNotMatch(await f.value(), /abc def/);
});

// ---- 日本語の変換中 ----
async function compose(s) {
  const f = await place(s, 'メモ');
  const cdp = await (s.page.context && s.page.context().newCDPSession ? s.page.context().newCDPSession(s.page) : s.page.createCDPSession());
  const say = (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await say('に');
  await send(s.app, '直して', lines({ op: 'updateStep', stepId: s.ids[1], note: '直した' }, DONE));
  await s.app.evaluate(() => { window.__ends = 0; document.addEventListener('compositionend', () => { window.__ends += 1; }, true); });
  await say('にほ');
  await wait(1800);
  await s.app.evaluate((id) => { window.__clmApp.store.commit((st) => { window.__step(id, st).text = '別の画面で直した'; }); }, s.ids[2]); // 別の処理の描き直し
  await wait(600);
  await say('にほん');
  const mid = { value: await f.value(), ends: await s.app.evaluate(() => window.__ends), applied: /"note":"直した"/.test(await json(s.app)) };
  await cdp.send('Input.insertText', { text: '日本' });
  await idle(s.app);
  await s.page.keyboard.type('x');
  return { mid, end: await f.value(), applied: /"note":"直した"/.test(await json(s.app)), shown: await s.app.evaluate(() => document.body.innerText.includes('別の画面で直した')) };
}
withApp('日本語の変換中は、描き直しも反映もせず、確定した後に行う。変換を途中で確定させない', {}, async (s) => {
  assert.deepEqual(await compose(s), { mid: { value: 'あいにほんうえお', ends: 0, applied: false }, end: 'あい日本xうえお', applied: true, shown: true });
});
withApp('壊した版: 変換中に描き直すと、変換が途切れる', { edit: (src, f) => NO_KEEP.edit(broken('index.html', "if (CLMInput.composing('#app, #topbar'))", 'if (false)').edit(src, f), f) }, async (s) => {
  const r = await compose(s);
  assert.notDeepEqual([r.mid, r.end], [{ value: 'あいにほんうえお', ends: 0, applied: false }, 'あい日本xうえお']);
});

// ---- 指示欄の窓とカード ----
withApp('質問のカードの答えを打っている間に、手順書が変わって履歴を書き直しても、文字が失われない', {}, async (s) => {
  const { page, app, ids } = s;
  await send(app, '消して', lines({ op: 'ask', question: 'どれですか。', options: [{ label: 'A' }, { label: 'B' }] }), lines(DONE));
  await appear(app, '.cc-question');
  await app.click('.cc-question input[type="text"]');
  await page.keyboard.type('abc');
  await app.evaluate((id) => { window.__clmApp.store.commit((st) => { const l = st.checklists.find((c) => c.title === '月次締め').sections[0].items; l.push(l.splice(l.findIndex((x) => x.id === id), 1)[0]); }); }, ids[1]);
  await page.keyboard.type('def');
  assert.equal(await app.evaluate(() => document.activeElement.value), 'abcdef');
});
withApp('名寄せ辞書: 保存の間に続けて打った文字があれば、窓を閉じない', {}, async (s) => {
  const { page, app } = s;
  await app.evaluate(() => { window.__clmClaudePanel.setOpen(true); for (const k of ['knowledgeGet', 'knowledgeSave']) { const real = window.storageAPI[k]; window.storageAPI[k] = async (...a) => { await new Promise((r) => setTimeout(r, 900)); return real(...a); }; } });
  const dictionary = () => app.evaluate(() => { [...document.querySelectorAll('#cp-panel button')].find((b) => b.textContent.startsWith('名寄せ辞書')).click(); });
  await dictionary();
  await until(() => app.evaluate(() => !!document.querySelector('.ck-dialog tbody tr')), '辞書');
  const box = (label) => app.click(`.ck-dialog [aria-label="${label}"]`);
  await box('誤表記');
  await page.keyboard.type('foo');
  await box('正しい表記');
  await page.keyboard.type('ba');
  await app.evaluate(() => { [...document.querySelectorAll('.ck-dialog button')].find((b) => b.textContent === '保存').click(); });
  await page.keyboard.type('rr');
  await until(() => app.evaluate(() => { const x = document.querySelector('.ck-dialog .cp-errors'); return !!x && !!x.textContent; }), '保存した後の文'); // 決めた時間で待つと、パソコンが混んでいる時に、保存が終わる前に確かめてしまう
  assert.deepEqual(await app.evaluate(() => [document.activeElement.value, document.querySelector('.ck-dialog .cp-errors').textContent]), ['barr', '保存しました。保存している間に入力した内容は、まだ保存していません。']);
  await app.click('.ck-dialog .btn.primary'); // 実際に押して、欄から入力先を外す。欄に入力先がある間は、保存しても閉じない（windows.browser.test.js）
  await until(() => app.evaluate(() => !document.querySelector('.ck-dialog')), '閉じる');
});

// ---- デスクトップ版 ----
const DESKTOP = (src, f) => (f === 'index.html' ? src.replace('<head>', '<head><script>window.aiBridgeAPI = { onRequest(fn) { window.__tool = (tool, args) => new Promise((done) => { window.__done = done; fn({ id: 1, tool, args }); }); }, respond(r) { window.__done(r); } };</script>') : src);
withApp('デスクトップ版: 打っている間に、AI エージェントの編集・取り込み・画面の切り替えの依頼や、画像の失敗があっても、文字が失われない', { desktop: true, edit: DESKTOP }, async (s) => {
  const { page, app, ids } = s;
  let dialogs = 0;
  page.on('dialog', (d) => { dialogs += 1; d.dismiss(); });
  const f = await place(s, 'メモ');
  let open;
  const typed = await typeWhile(s, async () => {
    const tool = (name, args) => app.evaluate(([n, a]) => window.__tool(n, a), [name, args]);
    const edit = await tool('edit_checklist', { operations: [{ op: 'updateStep', stepId: ids[1], note: '直した' }] });
    assert.equal(edit.ok, true, edit.error);
    const list = JSON.parse(await json(app)).find((c) => c.title === '出張申請');
    const file = await tool('import_checklist', { name: 'a.json', text: JSON.stringify({ checklists: [Object.assign({}, list, { title: '取り込み' })] }) });
    assert.equal(file.ok, true, file.error);
    open = await tool('open_checklist', { checklistId: list.id });
    await app.evaluate(() => { const dt = new DataTransfer(); dt.items.add(new File(['壊れた画像'], 'x.png', { type: 'image/png' })); document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); });
    await wait(1500);
  });
  await wait(200);
  assert.equal(await f.value(), `あい${typed}うえお`);
  assert.equal(await f.focused(), true);
  assert.deepEqual([open.result.opened, dialogs], [false, 0]);
  assert.match(await app.evaluate(() => document.getElementById('toast-host').textContent), /Claude が「取り込み」を開こうとしています。開く/);
  assert.deepEqual(s.errors, []);
});

// ---- 通知の高さが変わった時の配置 ----
withApp('保存できていない事の通知の行数が変わっても、手順一覧が上の帯に重ならない', {}, async ({ app }) => {
  const gap = () => app.evaluate(() => Math.round(document.getElementById('thumbs').getBoundingClientRect().top - document.getElementById('topbar').getBoundingClientRect().bottom) || 0);
  const fail = (r) => app.evaluate((x) => { window.storageAPI.save = async () => x; window.__clmApp.store.commit((s) => { s.checklists[0].title += '。'; }); }, r);
  await wait(300);
  const usual = await gap();
  await fail({ ok: false, code: 'locked', error: '試験' });
  await appear(app, '.save-retry-bar');
  await fail({ ok: false, error: 'ENOSPC: 試験' });
  await until(() => app.evaluate(() => /空き容量/.test(document.querySelector('.save-retry-bar').textContent)), '通知の文章');
  await wait(300);
  assert.equal(await gap(), usual);
});
