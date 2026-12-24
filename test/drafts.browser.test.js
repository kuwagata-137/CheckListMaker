'use strict';
// 入力中の文字の控え（docs/spec-file-storage-migration.md）: 欄を離れる前・保存が終わる前に画面が消えても、打った字を失わない。
// 本物の Chromium で打ち、保存が終わらないうちに読み込み直して確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./keyboard-harness');
const { wait, until } = H;

let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });
// データベースの代わりの中身を、画面を読み込み直しても残す
const PERSIST = (blocked) => `const db = fakeDb(); { const real = window.localStorage; const read = () => new Map(JSON.parse(real.getItem('TESTDB') || '[]'));
  window.__db = { read, write: (m) => real.setItem('TESTDB', JSON.stringify([...m])) };
  for (const [k, v] of read()) db.docs.set(k, v);
  for (const name of ['set', 'delete']) { const f = db.docs[name].bind(db.docs); db.docs[name] = (k, v) => { const r = f(k, v);
    const m = read(); if (name === 'set') m.set(k, v); else m.delete(k); window.__db.write(m); return r; }; }
  if (${blocked}) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('試験', 'SecurityError'); } }); }`;
const draftTest = (name, { blocked = false, framed = false } = {}, fn) => test(name, async (t) => {
  started = started || H.launch();
  const { browser, reason } = await started;
  if (!browser) { t.skip(reason); return; }
  const ctx = await (browser.newContext ? browser.newContext() : browser.createBrowserContext());
  const s = await H.openApp(ctx, { framed, edit: (x, f) => (f === 'index.html' ? x.replace('const db = fakeDb();', () => PERSIST(blocked)) : x) });
  const { page } = s;
  const asked = [];
  page.on('dialog', (d) => { asked.push(d.type()); d.accept().catch(() => {}); });
  const at = (field, id = s.ids[0]) => ({ タイトル: '.title-input', フェーズ名: '#app .section-title' }[field]
    || `#app .item[data-item="${id}"] ${{ 本文: '.rb-body', 手順の内容: '[data-action="edit-item"]', メモ: '[data-action="edit-note"]', 注意: '[data-action="edit-caution"]', 所要時間: '[data-action="edit-time"]' }[field]}`);
  const started2 = (app) => app.evaluate(() => !window.__before && !!window.__clmApp && !!document.getElementById('tb-claude') && !document.getElementById('tb-claude').hidden).catch(() => false);
  const reload = async () => {
    await s.app.evaluate(() => { window.__before = true; });
    await page.reload();
    if (framed) s.app = await until(() => page.frames().find((f) => f.url().includes('localhost')), '枠');
    await until(() => started2(s.app), '読み込み直した画面');
    await wait(250);
  };
  const lists = () => s.app.evaluate(() => JSON.stringify(window.__clmApp.store.state.checklists));
  const settled = () => until(() => s.app.evaluate(() => !window.clmUnsaved()), '保存の終わり');
  const drafts = () => s.app.evaluate((b) => (b ? [...window.__db.read().keys()].filter((k) => k.startsWith('drafts/')) : Object.keys(localStorage).filter((k) => k.startsWith('clm.draft.'))).length, blocked);
  const notes = () => s.app.evaluate(() => [...document.querySelectorAll('.toast, .draft-bar')].map((x) => x.innerText.replace(/\n+/g, ' ')).filter((x) => /前に開いていた画面/.test(x)));
  // 欄を押して、終わりに打つ。保存は終わらせない
  const type = async (field, text, id) => {
    if (id) await s.app.evaluate((x) => { const A = window.__clmApp; A.showStep(A.currentChecklist().id, x); }, id);
    if (field === 'フェーズ名') await s.app.click('#thumbs .tsb-phase-head');
    await s.app.click(at(field, id)); await page.keyboard.press('Control+End'); await page.keyboard.type(text); };
  const hold = () => s.app.evaluate(() => { window.storageAPI.save = () => new Promise(() => {}); }); // 保存が終わらないうちに画面が消える時
  const press = (label) => s.app.evaluate((l) => { [...document.querySelectorAll('.draft-bar button')].find((b) => b.textContent === l).click(); }, label);
  await settled();
  try { await fn(Object.assign(s, { ctx, at, type, hold, reload, lists, settled, drafts, notes, asked, press })); assert.deepEqual(s.errors, []); } finally { await s.close(); await ctx.close(); }
});

for (const field of ['メモ', '手順の内容', '注意', '所要時間', '本文', 'フェーズ名', 'タイトル']) {
  draftTest(`控え: 欄を離れずに読み込み直しても、${field}の字が戻る。元に戻すは 1 回分。保存が終わると控えは消える`, {}, async (s) => {
    const before = await s.lists();
    await s.hold();
    await s.type(field, '123');
    await s.reload();
    assert.match(await s.lists(), /123/);
    assert.match(await s.app.evaluate((q) => { const e = document.querySelector(q); return e.value === undefined ? e.textContent : e.value; }, s.at(field)), /123$/);
    const [note, ...more] = await s.notes();
    assert.match(note, new RegExp(`^前に開いていた画面で保存できていなかった文字を、「月次締め.*${field}.*に戻しました`));
    assert.deepEqual(more, []);
    await s.settled();
    assert.equal(await s.drafts(), 0);
    assert.equal(await s.app.evaluate(() => window.__clmApp.store.undoStack.length), 1);
    await s.app.evaluate(() => window.__clmApp.store.undo());
    const plain = (t) => t.replace(/"updatedAt":\d+/g, '');
    assert.equal(plain(await s.lists()), plain(before));
    await s.settled();
    await s.reload();
    assert.deepEqual([/123/.test(await s.lists()), await s.notes()], [false, []], '2 回は戻さない');
  });
}
draftTest('控え: 保存できないまま閉じる時の確認の窓に、控えがあるかを渡す。保存が終わると、ないと答える', {}, async (s) => {
  const kept = () => s.app.evaluate(() => { const u = window.clmUnsaved(); return u && u.kept; });
  await s.app.evaluate(() => { const real = window.storageAPI.save; window.storageAPI.save = (...a) => new Promise((done) => { window.__go = () => { window.storageAPI.save = real; done(real(...a)); }; }); });
  await s.app.evaluate(() => window.__clmApp.store.commit((x) => { x.checklists[0].category = '試験'; }));
  await until(async () => (await kept()) === false, '打った字がない時');
  await s.type('メモ', '続き');
  await s.app.evaluate(() => { window.clmFlushBeforeUnload(); });
  assert.equal(await kept(), true);
  await s.app.evaluate(() => window.__go());
  await until(async () => (await kept()) === null, '保存の終わり');
});
// 「次に開いた時に戻せます。」は、最後の控えを書けていて、戻す字がある時だけ、書く
for (const desktop of [true, false]) {
  draftTest(`控え: 最後の控えを書けなかった時と、打った字を全部消した時は、戻せるとは答えない（${desktop ? 'デスクトップ版' : 'Claude 版'}）`, { desktop }, async (s) => {
    const kept = async () => { await wait(300); return s.app.evaluate(() => { const u = window.clmUnsaved(); return u && u.kept; }); };
    const full = (on) => s.app.evaluate((x) => { // 画面の保存領域も、手順書の保存先も、控えを書けない
      const w = window;
      w.__real = w.__real || { set: Storage.prototype.setItem, put: w.storageAPI.draftPut };
      Storage.prototype.setItem = x ? function (k, v) { if (String(k).startsWith('clm.draft.')) throw new DOMException('容量', 'QuotaExceededError'); return w.__real.set.call(this, k, v); } : w.__real.set;
      if (w.__real.put) w.storageAPI.draftPut = x ? async () => { throw new Error('容量'); } : w.__real.put;
    }, on);
    await s.hold();
    await s.app.evaluate(() => window.__clmApp.store.commit((x) => { x.checklists[0].category = '試験'; }));
    assert.equal(await kept(), false, '打った字がない');
    await full(true);
    await s.type('メモ', 'あ');
    assert.equal(await kept(), false, '1 回も書けていない');
    await full(false);
    await s.page.keyboard.type('い');
    assert.equal(await kept(), true, '書けた');
    await full(true);
    await s.page.keyboard.type('う');
    assert.equal(await kept(), false, '古い控えだけがある');
    await full(false);
    await s.page.keyboard.type('え');
    assert.equal(await kept(), true);
    for (let i = 0; i < 4; i++) await s.page.keyboard.press('Backspace');
    assert.equal(await kept(), false, '打つ前と同じ内容に戻った');
  });
}
draftTest('控え: 離れた欄の保存が終わる前と、打っている途中の、両方の字が戻る。まとめて 1 回で元に戻る', {}, async (s) => {
  await s.hold();
  await s.type('メモ', 'かきくけこ');
  await s.type('注意', 'さしすせそ');
  await s.type('メモ', 'たちつてと', s.ids[1]);
  await s.reload();
  const text = await s.lists();
  for (const x of ['メモの一行目かきくけこ', 'さしすせそ', 'たちつてと']) assert.ok(text.includes(x), x);
  assert.match((await s.notes())[0], /3 か所の欄に戻しました/);
  assert.equal(await s.app.evaluate(() => window.__clmApp.store.undoStack.length), 1);
});
draftTest('控え: 確認の窓が出ない枠（sandbox）でも、字が戻る', { framed: true }, async (s) => {
  await s.page.evaluate(() => new Promise((done) => { const f = document.getElementById('f'); f.setAttribute('sandbox', 'allow-scripts allow-same-origin'); f.onload = () => done(); f.src = f.src; }));
  await until(() => s.app.evaluate(() => !!window.__clmApp && !!document.getElementById('tb-claude')).catch(() => false), '枠の画面');
  await s.app.evaluate(() => { const A = window.__clmApp; const c = A.store.state.checklists.find((x) => x.title === '月次締め'); A.goEditor(c.id); A.showStep(c.id, c.sections[0].items[0].id); });
  await wait(300);
  await s.hold();
  await s.type('メモ', '終わりの字');
  await s.app.evaluate(() => { location.reload(); });
  await wait(800);
  assert.deepEqual(s.asked, []);
  s.app = await until(() => s.page.frames().find((f) => f.url().includes('localhost')), '枠');
  await until(() => s.app.evaluate(() => !!window.__clmApp && !!window.__clmApp.store).catch(() => false), '読み込み直した枠');
  await until(async () => /メモの一行目終わりの字/.test(await s.lists()), '戻した字');
});
draftTest('控え: 保存済みの時は残らず、欄に入っただけの時も書かない。元に戻すの単位は変わらない', {}, async (s) => {
  const base = await s.app.evaluate(() => window.__clmApp.store.undoStack.length);
  await s.app.click(s.at('メモ'));
  assert.equal(await s.drafts(), 0);
  await s.page.keyboard.type('あいう');
  assert.equal(await s.drafts(), 1);
  assert.equal(await s.app.evaluate(() => window.__clmApp.store.undoStack.length), base, '打っている間は、履歴を増やさない');
  await s.app.click(s.at('注意'));
  await s.settled();
  await until(async () => (await s.drafts()) === 0, '控えが消える');
  await s.page.keyboard.type('えお');
  await s.app.click(s.at('メモ'));
  assert.equal(await s.app.evaluate(() => window.__clmApp.store.undoStack.length), base + 2);
});
draftTest('控え: 欄の内容がほかの窓で変わっている時・手順がない時は、戻さずに選んでもらう', {}, async (s) => {
  const edit = (from, to) => s.app.evaluate(([a, b]) => { const m = window.__db.read(); window.__db.write(new Map(JSON.parse(JSON.stringify([...m]).split(a).join(b)))); }, [from, to]);
  await s.hold();
  await s.type('メモ', 'わたしの字');
  await edit('メモの一行目', 'ほかの窓の字');
  await s.reload();
  assert.match((await s.notes())[0], /「月次締め」の手順「請求書を集める」のメモ）。欄の内容が変わっているため、戻していません。 文字: メモの一行目わたしの字/);
  assert.doesNotMatch(await s.lists(), /わたしの字/);
  await s.reload();
  assert.equal((await s.notes()).length, 1, '選ぶまで、次に開いた時も表示する');
  await s.app.evaluate(() => { const q = window.navigator.clipboard; Object.defineProperty(q, 'writeText', { value: async (t) => { window.__copied = t; } }); });
  await s.press('文字をコピーする');
  await wait(50);
  assert.equal(await s.app.evaluate(() => window.__copied), 'メモの一行目わたしの字');
  await s.press('この文字に替える');
  assert.match(await s.lists(), /"メモの一行目わたしの字"/);
  await s.settled();
  assert.deepEqual([await s.drafts(), (await s.notes()).length], [0, 0]);
  await s.hold();
  await s.type('メモ', '消えた手順の字', s.ids[1]);
  await edit(s.ids[1], 'other-step');
  await s.reload();
  assert.match((await s.notes())[0], /この欄は、今の手順書にありません。/);
  assert.deepEqual(await s.app.evaluate(() => [...document.querySelectorAll('.draft-bar button')].map((b) => b.textContent)), ['文字をコピーする', '消す']);
  await s.press('消す');
  assert.deepEqual([await s.drafts(), (await s.notes()).length], [0, 0]);
});
draftTest('控え: ほかの窓が開いたまま打っている字は、戻さず、知らせず、消さない', {}, async (s) => {
  await s.type('メモ', '打っている途中');
  const other = await s.ctx.newPage();
  await other.goto(s.page.url());
  await until(() => other.evaluate(() => !!window.__clmApp).catch(() => false), 'もう 1 つの窓');
  await wait(3600);
  assert.deepEqual(await other.evaluate(() => [/打っている途中/.test(JSON.stringify(window.__clmApp.store.state)), document.querySelectorAll('.draft-bar').length, Object.keys(localStorage).filter((k) => k.startsWith('clm.draft.')).length]), [false, 0, 1]);
  await other.close();
});
draftTest('控え: ［読み込み直す］（この画面の変更を消す）を選んだ時は、戻さない', {}, async (s) => {
  await s.app.evaluate(() => { window.storageAPI.save = async () => ({ ok: false, conflict: true, error: '試験' }); });
  await s.type('メモ', '消す字');
  await s.app.click(s.at('注意'));
  await s.app.waitForSelector('.save-conflict-bar');
  await s.app.evaluate(() => { window.__before = true; document.querySelector('.save-conflict-bar .btn').click(); });
  await until(() => s.app.evaluate(() => !window.__before && !!window.__clmApp).catch(() => false), '読み込み直した画面');
  await wait(300);
  assert.deepEqual([/消す字/.test(await s.lists()), await s.notes(), await s.drafts()], [false, [], 0]);
});
draftTest('控え: 送る前の指示内容は、指示欄に戻る。送った後は戻さない。窓の欄の字は、知らせてコピーできる', {}, async (s) => {
  await s.app.evaluate(() => window.__clmClaudePanel.setOpen(true));
  await s.app.click('#cp-instr');
  await s.page.keyboard.type('重複を整理して');
  await s.reload();
  assert.equal(await s.app.evaluate(() => document.getElementById('cp-instr').value), '重複を整理して');
  assert.match((await s.notes()).join(), /指示内容を、指示欄に戻しました/);
  assert.equal(await s.drafts(), 1);
  await s.app.evaluate(() => { window.__clmClaudePanel.setOpen(true); window.__reply = [JSON.stringify({ done: true, summary: '済み' })]; const d = document.getElementById('cp-dedupe'); if (d.checked) d.click(); });
  await s.app.click('#cp-instr');
  await s.page.keyboard.press('Control+Enter');
  await until(() => s.app.evaluate(() => document.getElementById('cp-instr').value === '' && window.__sent > 0), '送った後');
  assert.equal(await s.drafts(), 0);
  await until(() => s.app.evaluate(() => document.querySelector('.cp-status').hidden), '処理の終わり');
  const open = async () => { await s.app.click('#cp-panel button:has-text("名寄せ辞書")'); await s.app.waitForSelector('.ck-dialog input[type="text"]'); await s.app.click('.ck-dialog input[type="text"]'); await s.page.keyboard.type('経費精算書'); };
  await open();
  assert.equal(await s.drafts(), 1);
  await s.app.click('.ck-dialog .modal-actions button:has-text("キャンセル")');
  await until(async () => (await s.drafts()) === 0, 'やめた窓の控えは消える');
  await open();
  await s.reload();
  assert.match((await s.notes())[0], /（名寄せ辞書.*）。 文字: 経費精算書/);
});
draftTest('控え: localStorage が使えない時は、データベースに書き、選んで戻せる。書き終わるまでは、閉じる前の確認を出す', { blocked: true }, async (s) => {
  await s.type('メモ', '残る字');
  await wait(500);
  assert.equal(await s.drafts(), 1);
  await s.hold();
  await s.reload();
  await until(async () => (await s.notes()).length, '知らせ');
  assert.match((await s.notes())[0], /ほかの窓で入力している途中のことがあるため、戻していません。 文字: メモの一行目残る字/);
  await s.press('この文字に替える');
  assert.match(await s.lists(), /メモの一行目残る字/);
  await s.settled();
  await until(async () => (await s.drafts()) === 0, '控えが消える');
  s.asked.length = 0;
  await s.app.evaluate(() => { window.storageAPI.draftPut = () => new Promise(() => {}); window.__clmApp.store.adapter.unsaved = () => false; });
  await s.app.click('#tb-claude');
  await s.app.click('#cp-instr');
  await s.page.keyboard.type('まだ');
  await s.reload();
  assert.deepEqual(s.asked, ['beforeunload']);
});
draftTest('控え: 日本語の変換中も、入力先・カーソル・変換を乱さない。変換中に読み込み直した字も戻る', {}, async (s) => {
  for (const field of ['メモ', '本文']) {
    await s.app.click(s.at(field));
    await s.page.keyboard.press('Control+End');
    await s.app.evaluate(() => { window.__seen = []; window.__field = document.activeElement; for (const n of ['compositionstart', 'compositionend', 'blur', 'change']) window.__field.addEventListener(n, () => window.__seen.push(n)); });
    const cdp = await s.ctx.newCDPSession(s.page);
    for (const x of ['に', 'にほ', 'にほん', '日本']) {
      await cdp.send('Input.imeSetComposition', { text: x, selectionStart: x.length, selectionEnd: x.length });
      await wait(30);
      const [same, end, kept] = await s.app.evaluate(() => {
        const a = document.activeElement; const r = window.getSelection();
        const at = a.value === undefined ? [r.anchorOffset, r.anchorNode.textContent.length] : [a.selectionStart, a.value.length];
        return [a === window.__field, at[0] === at[1], Object.keys(localStorage).filter((k) => k.startsWith('clm.draft.')).map((k) => localStorage.getItem(k)).join()];
      });
      assert.deepEqual([same, end, kept.includes(x)], [true, true, true], `${field} ${x}`);
    }
    assert.deepEqual(await s.app.evaluate(() => window.__seen), ['compositionstart']);
    await cdp.send('Input.insertText', { text: '日本語' });
    assert.deepEqual(await s.app.evaluate(() => window.__seen), ['compositionstart', 'compositionend']);
  }
  await s.hold();
  const cdp = await s.ctx.newCDPSession(s.page);
  await cdp.send('Input.imeSetComposition', { text: '変換中', selectionStart: 3, selectionEnd: 3 });
  await s.reload();
  assert.match(await s.lists(), /日本語変換中/);
});
draftTest('控え: 画像 100 枚の手順書でも、1 字の処理は 50 ミリ秒より短い', {}, async (s) => {
  await s.app.evaluate((png) => { window.__clmApp.store.commit((st) => { const c = st.checklists.find((x) => x.title === '月次締め'); const [a] = c.sections[0].items;
    for (let i = 0; i < 100; i += 1) c.sections[0].items.push(Object.assign(JSON.parse(JSON.stringify(a)), { id: `big${i}`, text: `手順 ${i}`, images: [png], imageEdits: [null], imagesFull: [null], imageLabels: undefined })); }); }, H.PNG);
  await s.settled();
  for (const field of ['メモ', '本文']) {
    await s.app.click(s.at(field));
    await s.app.evaluate(() => { window.__ms = []; let t = 0; window.addEventListener('keydown', () => { t = performance.now(); }, true); window.addEventListener('input', () => { setTimeout(() => window.__ms.push(performance.now() - t)); }); });
    await s.page.keyboard.type('abcdefghijklmnopqrst', { delay: 30 });
    await wait(100);
    const ms = await s.app.evaluate(() => window.__ms.sort((a, b) => a - b));
    assert.ok(ms.length >= 20 && ms[Math.floor(ms.length * 0.9)] < 50, `${field}: ${ms.map(Math.round)}`);
  }
});
draftTest('Alt+←・Alt+→ は、文字の欄では画面を移さない（変換中も）。欄の外では、ブラウザの「戻る」「進む」のまま', {}, async (s) => {
  await s.app.evaluate(() => { window.__stopped = []; window.addEventListener('keydown', (e) => { if (e.code.startsWith('Arrow')) window.__stopped.push(e.defaultPrevented); }); });
  await s.app.click(s.at('メモ'));
  for (const k of ['Alt+ArrowLeft', 'Alt+ArrowRight', 'ArrowLeft']) await s.page.keyboard.press(k);
  await s.app.evaluate(() => document.activeElement.blur());
  await s.page.keyboard.press('Alt+ArrowLeft');
  assert.deepEqual(await s.app.evaluate(() => window.__stopped), [true, true, false, false]);
});
test('デスクトップ版: マウスの戻る・進むのボタンで画面を移さない。画面が落ちた時の字も、次に開いた時に戻る', async (t) => {
  started = started || H.launch();
  const { browser, reason } = await started;
  if (!browser) { t.skip(reason); return; }
  const stub = `window.__stuck = false; window.storageAPI = { load: async () => ({ ok: true, json: sessionStorage.getItem('DESK') }),
    save: async (j) => { if (window.__stuck) await new Promise(() => {}); sessionStorage.setItem('DESK', j); return { ok: true }; } };`;
  const s = await H.openApp(browser, { desktop: true, edit: (x, f) => (f === 'index.html' ? x.replace('<head>', () => `<head><script>${stub}</script>`) : x) });
  try {
    const mouse = (type, button) => s.app.evaluate(([n, b]) => { const e = new MouseEvent(n, { button: b, bubbles: true, cancelable: true }); document.body.dispatchEvent(e); return e.defaultPrevented; }, [type, button]);
    assert.deepEqual(await Promise.all([mouse('mouseup', 3), mouse('mouseup', 4), mouse('mouseup', 0), mouse('mousedown', 3)]), [true, true, false, true]);
    await until(() => s.app.evaluate(() => !window.clmUnsaved()), '保存の終わり');
    await s.app.evaluate(() => { window.__stuck = true; });
    await s.app.click(`#app .item[data-item="${s.ids[0]}"] [data-action="edit-note"]`);
    await s.page.keyboard.press('Control+End');
    await s.page.keyboard.type('落ちる前');
    await s.app.evaluate(() => { window.__before = true; });
    await s.page.reload();
    await until(() => s.app.evaluate(() => !window.__before && !!window.__clmApp).catch(() => false), '読み込み直した画面');
    assert.match(await s.app.evaluate(() => JSON.stringify(window.__clmApp.store.state.checklists)), /メモの一行目落ちる前/);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});
