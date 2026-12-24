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
    const value = () => s.app.evaluate((q) => { const e = document.querySelector(q); return e.value === undefined ? e.textContent : e.value; }, s.at(field)); // 欄の値だけを見る（手順書全体には、ID と時刻の数字がある）
    await s.type(field, 'ぬゎ');
    await s.reload();
    if (field === 'フェーズ名') await s.app.click('#thumbs .tsb-phase-head');
    assert.match(await value(), /ぬゎ$/);
    const [note, ...more] = await s.notes();
    assert.match(note, new RegExp(`^前に開いていた画面で保存できていなかった文字を、「月次締め.*${field === '手順の内容' ? '手順 1「.*」の内容' : field}.*に戻しました（Ctrl\\+Z で取り消せます）。.*表示`));
    assert.deepEqual(more, []);
    await s.settled();
    assert.equal(await s.drafts(), 0);
    assert.equal(await s.app.evaluate(() => window.__clmApp.store.undoStack.length), 1);
    await s.app.evaluate(() => window.__clmApp.store.undo());
    const plain = (t) => t.replace(/"updatedAt":\d+/g, '');
    assert.equal(plain(await s.lists()), plain(before));
    await s.settled();
    await s.reload();
    if (field === 'フェーズ名') await s.app.click('#thumbs .tsb-phase-head');
    assert.deepEqual([/ぬゎ/.test(await value()), await s.notes()], [false, []], '2 回は戻さない');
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
  assert.match((await s.notes())[0], /「月次締め」の手順 \d+「[^」]*」の\S+ ほか 2 か所に戻しました/);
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
  assert.match((await s.notes())[0], /文字があります（「月次締め」の手順 1「請求書を集める」のメモ）。欄の内容が変わっているため、戻していません。 文字: メモの一行目わたしの字 今の内容: ほかの窓の字/);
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
  assert.doesNotMatch((await s.notes())[0], /今の内容/, '欄がない時は書かない');
  await s.press('消す');
  assert.deepEqual([await s.drafts(), (await s.notes()).length], [0, 0]);
});
const toastButton = (s, label) => s.app.evaluate((l) => { [...document.querySelectorAll('.toast button')].find((b) => b.textContent === l).click(); }, label);
draftTest('控え: 2 件以上ある時は、残りの件数を 1 行目に書く。［消す］は、通知の［元に戻す］で取り消せる', {}, async (s) => {
  const bars = () => s.app.evaluate(() => [...document.querySelectorAll('.draft-bar .app-notice-text')].map((x) => x.textContent.split('\n')));
  await s.hold();
  await s.type('メモ', '一つ目');
  await s.type('手順の内容', '二つ目', s.ids[1]);
  await s.app.evaluate(() => { const m = window.__db.read(); window.__db.write(new Map(JSON.parse(JSON.stringify([...m]).split('メモの一行目').join('').split('金額を確かめる').join('ほかの窓')))); });
  await s.reload();
  const first = await bars();
  assert.equal(first.length, 1);
  assert.match(first[0][0], /文字があります（残り 2 件）（「月次締め」の手順 \d+「/);
  const now = { 一つ目: '今の内容: （なし）', 二つ目: '今の内容: ほかの窓' };
  const which = (b) => Object.keys(now).find((k) => b[0][1].endsWith(k));
  assert.equal(first[0][2], now[which(first)]);
  await s.press('消す');
  const second = await bars();
  assert.notEqual(which(second), which(first));
  assert.doesNotMatch(second[0][0], /残り/);
  assert.equal(second[0][2], now[which(second)]);
  await toastButton(s, '元に戻す');
  assert.deepEqual(await bars(), first, '消した文字を、元の順で出し直す');
  await s.reload();
  assert.match((await bars())[0][0], /（残り 2 件）/, '戻した控えは、次に開いた時も残っている');
  await s.press('消す'); await s.press('消す');
  assert.deepEqual([await s.drafts(), await bars()], [0, []]);
  await toastButton(s, '元に戻す');
  assert.deepEqual([await s.drafts(), (await bars()).length], [1, 1], '最後の 1 件も戻せる');
});
// 開いたままの画面 A の控えがある時に、同じ場所をもう 1 つの画面で開く
const tab = async (s) => {
  const page = await s.ctx.newPage();
  page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.goto(s.page.url());
  await until(() => page.evaluate(() => !!window.__clmApp && !!document.getElementById('tb-claude') && !document.getElementById('tb-claude').hidden).catch(() => false), 'もう 1 つの画面');
  return { page, notes: () => page.evaluate(() => [...document.querySelectorAll('.toast, .draft-bar')].map((x) => x.innerText.replace(/\n+/g, ' ')).filter((x) => /前に開いていた画面/.test(x))),
    value: (field) => page.evaluate((q) => document.querySelector(q).value, s.at(field)), put: () => page.evaluate(() => JSON.stringify(window.__clmApp.store.state.checklists)) };
};
draftTest('控え: 遅れて戻す時に、その欄に入力していると、打っている字を残して選んでもらう。ほかの欄に入力している時は戻す', {}, async (s) => {
  for (const [field, back] of [['メモ', false], ['注意', true]]) {
    await s.hold();
    await s.type('メモ', 'きのう');
    const b = await tab(s);
    await b.page.click(s.at(field)); await b.page.keyboard.press('Control+End'); await b.page.keyboard.type('xy');
    await s.page.goto('about:blank'); // 前の画面が消え、控えを受け取れるようになる
    await until(async () => (await b.notes()).length, '知らせ');
    await b.page.keyboard.type('z');
    assert.equal(await b.value('メモ'), back ? 'メモの一行目きのう' : 'メモの一行目xyz');
    if (back) { assert.equal(await b.value('注意'), 'xyz'); assert.match((await b.notes())[0], /メモに戻しました/); } else {
      await b.page.evaluate(() => document.activeElement.blur());
      await until(async () => /文字: メモの一行目きのう 今の内容: メモの一行目xyz/.test((await b.notes())[0]), '選んでもらう通知');
      assert.match((await b.notes())[0], /この欄に入力していたため、戻していません。/);
      await b.page.evaluate(() => { [...document.querySelectorAll('.draft-bar button')].find((x) => x.textContent === 'この文字に替える').click(); });
      assert.match(await b.put(), /"メモの一行目きのう"/);
    }
    await until(() => b.page.evaluate(() => !window.clmUnsaved()), '保存の終わり');
    await b.page.evaluate(() => { const A = window.__clmApp; const c = A.currentChecklist(); A.store.commit((x) => { Object.assign(A.M.findChecklist(x, c.id).sections[0].items[0], { note: 'メモの一行目', caution: '' }); }); });
    await until(() => b.page.evaluate(() => !window.clmUnsaved()), '保存の終わり');
    const url = b.page.url();
    await b.page.close();
    await s.page.goto(url);
    await until(() => s.app.evaluate(() => !!window.__clmApp && !!document.getElementById('tb-claude') && !document.getElementById('tb-claude').hidden).catch(() => false), '開き直した画面');
    await wait(250);
  }
});
draftTest('控え: 保存の途中に戻って打ち足した時・画面を隠した時・Claude が同じ欄を変えた時も、自動で戻る', {}, async (s) => {
  const slow = () => s.app.evaluate(() => { const f = window.storageAPI.save; window.__stop = false; window.storageAPI.save = async (...a) => { while (window.__stop) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 200)); return f(...a); }; });
  const lastPart = async (more) => { // 初めの分だけが保存された後に、画面が消える
    await s.settled();
    await s.app.evaluate(() => { window.__stop = true; });
    await s.page.keyboard.type(more);
    await s.reload();
    assert.deepEqual([await s.app.evaluate(() => document.querySelectorAll('.draft-bar').length), (await s.notes()).length], [0, 1]);
  };
  await slow();
  await s.type('メモ', 'aaa');
  await s.app.click(s.at('注意'));
  await s.type('メモ', 'bbb');
  await lastPart('c');
  assert.match(await s.lists(), /メモの一行目aaabbbc/);
  await slow();
  await s.type('メモ', 'd');
  await s.app.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); delete document.visibilityState; });
  await lastPart('e');
  assert.match(await s.lists(), /メモの一行目aaabbbcde/);
  await slow();
  await s.type('メモ', 'f');
  await s.app.evaluate((i) => window.__clmApp.aiBridge.apply([{ op: 'updateStep', checklistId: window.__clmApp.currentChecklist().id, stepId: i, note: 'Claude のメモ' }]), s.ids[0]);
  await lastPart('g');
  assert.match(await s.lists(), /メモの一行目aaabbbcdefg/);
});
draftTest('控え: 元に戻した字は、保存の前に画面が消えても戻らない。やり直した字は残る', {}, async (s) => {
  for (const [keys, want] of [[['Control+z'], false], [['Control+z', 'Control+y'], true]]) {
    for (const first of [false, true]) { // 打った字の保存が終わった後と、終わる前
      if (!first) await s.hold();
      await s.type('メモ', 'もどす');
      await s.app.evaluate(() => document.activeElement.blur());
      if (first) { await s.settled(); await s.hold(); }
      await wait(50);
      for (const k of keys) await s.page.keyboard.press(k);
      await s.reload();
      assert.deepEqual([/もどす/.test(await s.lists()), await s.app.evaluate(() => document.querySelectorAll('.draft-bar').length)], [want, 0], `${keys} ${first}`);
      await s.app.evaluate(() => { const A = window.__clmApp; const c = A.currentChecklist(); A.store.commit((x) => { A.M.findChecklist(x, c.id).sections[0].items[0].note = 'メモの一行目'; }); });
      await s.settled();
    }
  }
});
draftTest('控え: 前の画面が 4 つあり、それぞれの字を戻した時も、通知は 1 件にまとめ、戻した所の数を書く', {}, async (s) => {
  await s.hold();
  const typed = { タイトル: 'ゑあ', 手順の内容: 'ゑい', 注意: 'ゑう', メモ: 'ゑえ' };
  for (const [field, text] of Object.entries(typed)) await s.type(field, text);
  await wait(100);
  const url = s.page.url();
  await s.page.goto(new URL('/none', url).href);
  const n = await s.page.evaluate(() => { // 1 つの画面の控えを、欄ごとに別の画面の控えに分ける
    const [key] = Object.keys(localStorage).filter((k) => k.startsWith('clm.draft.') && k !== 'clm.draft.probe');
    const { at, entries } = JSON.parse(localStorage.getItem(key));
    localStorage.removeItem(key);
    Object.entries(entries).forEach(([k, e], i) => localStorage.setItem(`clm.draft.old${i}`, JSON.stringify({ at, entries: { [k]: e } })));
    return Object.keys(entries).length;
  });
  assert.equal(n, 4);
  await s.page.goto(url);
  await until(() => s.app.evaluate(() => !!window.__clmApp && !!document.getElementById('tb-claude') && !document.getElementById('tb-claude').hidden).catch(() => false), '開き直した画面');
  await wait(300);
  const lists = await s.lists();
  for (const text of Object.values(typed)) assert.ok(lists.includes(text), text);
  const notes = await s.notes();
  assert.equal(notes.length, 1, notes.join(' / '));
  assert.match(notes[0], / ほか 3 か所に戻しました/);
});
draftTest('控え: 入力先が欄に残ったまま、確定と同じ欄の書き換えが続いても、控えを残さない。次に開いても、古い字は戻らない', {}, async (s) => {
  for (const mode of ['ok', 'fail']) {
    await s.type('メモ', '古い字');
    await s.app.evaluate((m) => {
      const A = window.__clmApp;
      const { save } = window.storageAPI;
      if (m === 'fail') { window.storageAPI.save = async () => ({ ok: false, error: '試験' }); setTimeout(() => { window.storageAPI.save = save; A.store.adapter.flush(); }, 300); }
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange')); // 欄から入力先を外さずに、手順書へ保存する
      delete document.visibilityState;
      const next = JSON.parse(JSON.stringify(A.store.state));
      A.M.findChecklist(next, A.currentChecklist().id).sections[0].items[0].note = '新しい内容';
      A.store.replaceState(next);
    }, mode);
    await wait(500);
    await s.settled();
    assert.equal(await s.drafts(), 0, mode);
    await s.reload();
    assert.deepEqual([await s.app.evaluate((q) => document.querySelector(q).value, s.at('メモ')), await s.notes()], ['新しい内容', []], mode);
  }
});
draftTest('控え: 打っている途中の手順がなくなった時は、打った字をすぐに知らせる。元に戻すと、この文字に替えられる', {}, async (s) => {
  await s.type('メモ', '消えない字');
  await s.app.evaluate((i) => { const A = window.__clmApp; const { id } = A.currentChecklist(); A.store.commit((x) => { const sec = A.M.findChecklist(x, id).sections[0]; sec.items = sec.items.filter((y) => y.id !== i); }); }, s.ids[0]);
  const bar = () => s.app.evaluate(() => { const b = document.querySelector('.draft-bar'); return b ? b.innerText.replace(/\n+/g, ' ') : ''; });
  await until(async () => /欄がなくなった/.test(await bar()), '知らせ');
  assert.match(await bar(), /入力していた欄がなくなったため、手順書に入っていない文字があります（「月次締め」の手順 1「請求書を集める」のメモ）。 文字: メモの一行目消えない字 文字をコピーする 消す/);
  await s.app.evaluate((i) => { document.activeElement.blur(); const { store } = window.__clmApp; while (!JSON.stringify(store.state.checklists).includes(i)) store.undo(); }, s.ids[0]);
  await until(async () => /今の内容: メモの一行目 この文字に替える/.test(await bar()), '欄が戻った後の通知');
  await s.press('この文字に替える');
  assert.match(await s.lists(), /メモの一行目消えない字/);
});
draftTest('控え: localStorage が使えない時、開いている窓の指示内容は、もう 1 つの窓の指示欄に入れず、選んでもらう', { blocked: true }, async (s) => {
  await s.app.evaluate(() => window.__clmClaudePanel.setOpen(true));
  await s.app.click('#cp-instr');
  await s.page.keyboard.type('とちゅうの指示');
  await wait(600);
  const b = await tab(s);
  await until(async () => (await b.notes()).length, '知らせ');
  assert.equal(await b.page.evaluate(() => (document.getElementById('cp-instr') || { value: '' }).value), '');
  assert.match((await b.notes())[0], /（指示内容）。 文字: とちゅうの指示/);
  assert.equal(await s.drafts(), 1);
  await b.page.close();
});
draftTest('控え: 選ぶ前に控えを書けなくなっても、選んだ控えは消える。選ばなかった控えは、内容が打つ前と同じでも、次も選んでもらう', {}, async (s) => {
  await s.hold();
  await s.type('メモ', 'わたし');
  await s.app.evaluate(() => { const m = window.__db.read(); window.__db.write(new Map(JSON.parse(JSON.stringify([...m]).split('メモの一行目').join('ほか')))); });
  await s.reload();
  await s.app.evaluate(() => { const A = window.__clmApp; const c = A.currentChecklist(); A.store.commit((x) => { A.M.findChecklist(x, c.id).sections[0].items[0].note = 'メモの一行目'; }); });
  await s.settled();
  await s.reload();
  assert.doesNotMatch(await s.lists(), /わたし/);
  assert.match((await s.notes())[0], /前に開いた時に、まだ選んでいないため、戻していません。/);
  await s.app.evaluate(() => { const f = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k.startsWith('clm.draft.')) throw new DOMException('試験', 'QuotaExceededError'); return f.call(this, k, v); }; });
  await s.type('注意', '続き');
  await s.app.evaluate(() => document.activeElement.blur());
  await s.settled();
  await s.press('消す');
  await s.reload();
  assert.deepEqual([await s.drafts(), await s.notes()], [0, []]);
});
draftTest('控え: 戻した通知の［表示］を押した時だけ、その手順へ移る', {}, async (s) => {
  await s.hold();
  await s.type('メモ', '遠い字', s.ids[3]);
  await s.reload();
  const cur = () => s.app.evaluate((q) => { const r = document.querySelector(q); return !!r && r.getBoundingClientRect().top < innerHeight && r.getBoundingClientRect().bottom > 0; }, `#app .item[data-item="${s.ids[3]}"]`);
  const place = () => s.app.evaluate(() => [document.activeElement.tagName, scrollY, location.hash]);
  assert.match((await s.notes())[0], /手順 4「[^」]*」のメモに戻しました/);
  await s.app.evaluate(() => { location.hash = '#/'; });
  await wait(200);
  const before = await place();
  await wait(300);
  assert.deepEqual([await place(), await cur()], [before, false], '押すまで移らない');
  await toastButton(s, '表示');
  await until(cur, '手順 4 の表示');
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
  assert.match((await s.notes())[0], /（「名寄せ辞書[^」]*」の「[^」]+」）。 文字: 経費精算書/);
});
draftTest('控え: localStorage が使えない時は、データベースに書き、選んで戻せる。書き終わるまでは、閉じる前の確認を出す', { blocked: true }, async (s) => {
  await s.type('メモ', '残る字');
  await wait(500);
  assert.equal(await s.drafts(), 1);
  await s.hold();
  await s.reload();
  await until(async () => (await s.notes()).length, '知らせ');
  assert.match((await s.notes())[0], /ほかの窓で入力している途中のことがあるため、戻していません。 文字: メモの一行目残る字 今の内容: メモの一行目/);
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
