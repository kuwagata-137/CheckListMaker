'use strict';
// 窓を閉じる前・再読み込みの前の保存（v1.0.14・計画外。docs/spec-file-storage-migration.md「閉じる前と再読み込みの前の保存」）の試験。
// 手順名・メモ・本文などの欄は、change・focusout（欄を離れた時）に保存する作り。閉じる前と再読み込みの前に
// フォーカスを外して確定させ、ファイルへの書き込みが終わってから閉じる。
// main プロセス側（save-before-close.js）は、BrowserWindow の代わりの簡単な窓で確認する。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { bootApp, createMainStorage, waitFor } = require('./harness');
const { flushRenderer, guardCloseUntilSaved, reloadAfterSave } = require('../save-before-close');

const STORAGE_KEY = 'checklistmaker.v1';
const seedState = () => ({
  checklists: [{
    id: 't1', title: '保存の確認', type: 'template', createdAt: 1, updatedAt: 1,
    sections: [{ id: 's1', title: '準備', items: [{ id: 'j1', text: '手順1', done: false, note: '', time: '', body: '<p>本文</p>', images: [] }] }],
  }],
  settings: { theme: 'auto' },
});
const firstItem = (state) => state.checklists[0].sections[0].items[0];

async function openChecklist(app) {
  app.window.location.hash = '#/c/t1';
  return waitFor(() => app.document.querySelector('#app [data-rb-edit]'), { label: '手順の本文' });
}

test('本文を編集したまま閉じる前の確定を呼ぶと、本文が手順書データに保存される（ブラウザ版）', async (t) => {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify(seedState()) } });
  t.after(() => app.close());
  const api = await app.api();
  const editor = await openChecklist(app);
  editor.focus();
  editor.innerHTML = '<p>本文（PDF でも可）</p>';
  assert.doesNotMatch(firstItem(api.store.state).body, /PDF/, 'フォーカスがあるうちは、まだ保存されていない');
  assert.equal(typeof app.window.clmFlushBeforeUnload, 'function');
  await app.window.clmFlushBeforeUnload();
  assert.match(firstItem(api.store.state).body, /PDF でも可/);
  assert.match(app.window.localStorage.getItem(STORAGE_KEY), /PDF でも可/);
});

// 手順名・メモの欄（change で保存）は、jsdom がプログラムで入れた値では change を発火しないため、
// 実物の Electron で確認する（入力した後にフォーカスを外すと change が発火する）。

test('閉じる前の確定は、フォーカスがある欄からフォーカスを外す', async (t) => {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify(seedState()) } });
  t.after(() => app.close());
  await app.api();
  await openChecklist(app);
  const input = await waitFor(() => app.document.querySelector('#app [data-action="edit-item"]'), { label: '手順名の欄' });
  input.focus();
  assert.equal(app.document.activeElement, input);
  await app.window.clmFlushBeforeUnload();
  assert.notEqual(app.document.activeElement, input);
});

test('beforeunload でもフォーカスを外し、本文を保存する（ブラウザ版・単体 HTML）', async (t) => {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify(seedState()) } });
  t.after(() => app.close());
  const api = await app.api();
  const editor = await openChecklist(app);
  editor.focus();
  editor.innerHTML = '<p>本文（読み直し前）</p>';
  app.window.dispatchEvent(new app.window.Event('beforeunload'));
  assert.match(firstItem(api.store.state).body, /読み直し前/);
});

test('Electron 版: 閉じる前の確定は、ファイルへの書き込みが終わるまで待つ', async (t) => {
  const storage = createMainStorage();
  t.after(() => storage.cleanup());
  fs.mkdirSync(storage.dataDir, { recursive: true });
  fs.writeFileSync(path.join(storage.dataDir, 'checklists.json'), JSON.stringify(seedState()));
  const app = bootApp({ storage });
  t.after(() => app.close());
  await app.api();
  const editor = await openChecklist(app);
  editor.focus();
  editor.innerHTML = '<p>本文（PDF でも可）</p>';
  await app.window.clmFlushBeforeUnload();
  const saved = JSON.parse(fs.readFileSync(path.join(storage.dataDir, 'checklists.json'), 'utf8'));
  assert.match(firstItem(saved).body, /PDF でも可/);
});

// ---- main プロセス側（save-before-close.js）----
// BrowserWindow の代わり。close() は 'close' を発火し、止められなければ閉じる（Electron と同じ）。
function fakeWindow(flush) {
  const win = new EventEmitter();
  let destroyed = false;
  win.closeCalls = 0;
  win.scripts = [];
  win.isDestroyed = () => destroyed;
  win.webContents = {
    executeJavaScript: (code) => { win.scripts.push(code); return flush(); },
    reload: () => {},
    reloadIgnoringCache: () => {},
  };
  win.close = () => {
    win.closeCalls++;
    let prevented = false;
    win.emit('close', { preventDefault: () => { prevented = true; } });
    if (!prevented) destroyed = true;
  };
  win.destroy = () => { destroyed = true; };
  return win;
}

test('閉じる操作を一度止め、ページ側の確定が終わってから閉じる', async () => {
  let done;
  const win = fakeWindow(() => new Promise((r) => { done = r; }));
  guardCloseUntilSaved(win);
  win.close();
  assert.equal(win.isDestroyed(), false, '確定が終わるまでは閉じない');
  await waitFor(() => win.scripts.length === 1, { label: 'ページ側の確定を呼ぶ' });
  assert.match(win.scripts[0], /clmFlushBeforeUnload/);
  win.close(); // 確定の途中でもう一度閉じても、確定は 1 回だけ
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(win.scripts.length, 1);
  assert.equal(win.isDestroyed(), false);
  done(true);
  await waitFor(() => win.isDestroyed(), { label: '確定の後に閉じる' });
  assert.equal(win.closeCalls, 3);
});

// 保存できない画面。state は { saved, conflict, why, saving }。answers は、確認の窓で押すボタン（番号か、待つ約束）
function stuck(state, answers) {
  const win = fakeWindow(() => {});
  const asked = [];
  win.webContents.executeJavaScript = (code) => {
    win.scripts.push(code);
    if (state.dead) return new Promise(() => {});
    if (/clmFlushBeforeUnload/.test(code)) return state.flush ? state.flush() : Promise.resolve(state.saved);
    if (/clmSaving/.test(code)) return Promise.resolve(!!state.saving);
    if (/clmUnsaved/.test(code)) return Promise.resolve(state.saved ? null : { conflict: !!state.conflict, why: state.why || '', kept: !!state.kept });
    if (/clmExportAll/.test(code)) return Promise.resolve(!!state.exported);
    return Promise.resolve(true);
  };
  const ask = (o) => {
    asked.push(o);
    const a = answers.shift();
    return new Promise((done) => {
      o.signal.addEventListener('abort', () => done({ response: o.cancelId }), { once: true });
      Promise.resolve(typeof a === 'function' ? a() : a).then((response) => { if (response !== undefined) done({ response }); });
    });
  };
  return { win, asked, ask, flushes: () => win.scripts.filter((x) => /clmFlushBeforeUnload/.test(x)).length };
}
const TEXT = '保存できていません。閉じると、最後に保存した後の変更は消えます。';
const ESC = '閉じるのをやめる時は、Esc キーを押してください。';

test('保存できない時は、閉じずに確認の窓を出す。初めに選ばれるのは［もう一度保存する］で、保存できたら閉じる', async () => {
  const state = { saved: false, why: '理由: 空き容量' };
  const s = stuck(state, [0, () => { state.saved = true; return 0; }]);
  guardCloseUntilSaved(s.win, { ask: s.ask });
  s.win.close();
  await waitFor(() => s.win.isDestroyed(), { label: '保存できた後に閉じる' });
  assert.equal(s.asked.length, 2);
  const [o] = s.asked;
  assert.deepEqual([o.message, o.detail, o.buttons, o.defaultId, o.buttons[o.cancelId]], [TEXT, `理由: 空き容量\n${ESC}`, ['もう一度保存する', 'JSON で出力する', '保存せずに閉じる'], 0, undefined]);
  assert.equal(s.flushes(), 3);
});

test('確認の窓: 打っている途中の欄の文字が控えに残っている時だけ、戻せることを補足に書く', async () => {
  const s = stuck({ saved: false, why: '理由: 空き容量', kept: true }, [2]);
  guardCloseUntilSaved(s.win, { ask: s.ask });
  s.win.close();
  await waitFor(() => s.win.isDestroyed(), { label: '閉じる' });
  assert.equal(s.asked[0].detail, '理由: 空き容量\n打っている途中の欄の文字は、次に開いた時に戻せます。\n閉じるのをやめる時は、Esc キーを押してください。');
  const r = stuck({ saved: false, kept: true }, [2]);
  r.win.webContents.reload = () => {};
  await reloadAfterSave(r.win, false, { ask: r.ask });
  assert.equal(r.asked[0].detail, '打っている途中の欄の文字は、再読み込みの後に戻せます。\n再読み込みをやめる時は、Esc キーを押してください。');
});

test('確認の窓: ［保存せずに閉じる］で閉じる。Esc では画面に戻り、もう一度✕を押すと、また確かめる', async () => {
  const s = stuck({ saved: false }, [3, 2]);
  let stay = 0;
  guardCloseUntilSaved(s.win, { ask: s.ask, onStay: () => { stay += 1; } });
  s.win.close();
  await waitFor(() => stay === 1, { label: '画面に戻る' });
  assert.equal(s.win.isDestroyed(), false);
  s.win.close();
  await waitFor(() => s.win.isDestroyed(), { label: '閉じる' });
  assert.equal(s.asked.length, 2);
});

test('確認の窓: ［JSON で出力する］の後は、出力できたかを書いて、もう一度選んでもらう', async () => {
  const state = { saved: false, exported: true };
  const s = stuck(state, [1, () => { state.exported = false; return 1; }, 2]);
  guardCloseUntilSaved(s.win, { ask: s.ask });
  s.win.close();
  await waitFor(() => s.win.isDestroyed(), { label: '閉じる' });
  assert.deepEqual(s.asked.map((o) => o.detail), [ESC, `JSON で出力しました。\n${ESC}`, `JSON で出力していません。\n${ESC}`]);
});

test('確認の窓: 競合で保存を止めている時は、理由を書き、［画面に戻って選ぶ］で画面に戻る', async () => {
  const s = stuck({ saved: false, conflict: true }, [0]);
  let stay = 0;
  guardCloseUntilSaved(s.win, { ask: s.ask, onStay: () => { stay += 1; } });
  s.win.close();
  await waitFor(() => stay, { label: '画面に戻る' });
  const [{ detail, buttons }] = s.asked;
  assert.equal(detail, 'ほかのアプリが先に保存したため、保存を止めています。［画面に戻って選ぶ］を押した後に、画面の上の［読み込み直す］か［この画面の内容で上書きする］を選んでください。');
  assert.deepEqual(buttons, ['画面に戻って選ぶ', 'JSON で出力する', '保存せずに閉じる']);
  assert.equal(s.win.isDestroyed(), false);
});

test('画面が応答しない時も、確認の窓を出す。JSON で出力できない事を書き、［保存せずに閉じる］で閉じる', async () => {
  const s = stuck({ dead: true }, [1, 2]);
  guardCloseUntilSaved(s.win, { ask: s.ask, timeoutMs: 30 });
  s.win.close();
  await waitFor(() => s.win.isDestroyed(), { label: '閉じる', timeout: 8000 });
  assert.deepEqual(s.asked.map((o) => [o.message, o.detail]), [[TEXT, ESC], [TEXT, `JSON で出力していません。\n${ESC}`]]);
});

test('保存を待つ間に、もう一度✕を押すと、確認の窓を出す。その間に保存できたら、窓を閉じて終わる。続けて押しただけの時は出さない', async () => {
  let done;
  const s = stuck({ saving: true, flush: () => new Promise((r) => { done = r; }) }, [undefined]);
  guardCloseUntilSaved(s.win, { ask: s.ask, againMs: 60 });
  s.win.close();
  s.win.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.asked.length, 0);
  await waitFor(() => s.asked.length === 1, { label: '確認の窓' });
  assert.equal(s.asked[0].detail, `まだ保存の途中です。\n${ESC}`);
  assert.equal(s.flushes(), 1, '同じ保存を待ち続ける');
  done(true);
  await waitFor(() => s.win.isDestroyed(), { label: '保存できたので閉じる' });
  // すぐに終わる時
  const q = stuck({ saved: true }, []);
  guardCloseUntilSaved(q.win, { ask: q.ask });
  q.win.close();
  q.win.close();
  await waitFor(() => q.win.isDestroyed(), { label: '閉じる' });
  assert.equal(q.asked.length, 0);
});

test('確認の窓は重ならない: 再読み込みの確認の間に閉じると、閉じる確認に替わり、閉じる確認の間の再読み込みは何もしない', async () => {
  const s = stuck({ saved: false }, [undefined, undefined]);
  let open = 0;
  let most = 0;
  let reloads = 0;
  s.win.webContents.reload = () => { reloads += 1; };
  const ask = async (o) => { open += 1; most = Math.max(most, open); try { return await s.ask(o); } finally { open -= 1; } };
  const guard = guardCloseUntilSaved(s.win, { ask });
  const first = reloadAfterSave(s.win, false, { ask });
  await waitFor(() => s.asked.length === 1, { label: '再読み込みの確認' });
  s.win.close();
  await first;
  await waitFor(() => s.asked.length === 2, { label: '閉じる確認' });
  await reloadAfterSave(s.win, false, { ask });
  s.win.close();
  await new Promise((r) => setTimeout(r, 1300));
  assert.deepEqual([most, s.asked.length, reloads, s.asked[1].message], [1, 2, 0, TEXT]);
  guard.end();
  await waitFor(() => s.win.isDestroyed(), { label: '閉じる' });
});

test('OS の終了の時は、確認の窓を出さずに閉じる。出している時は、窓を閉じて進む', async () => {
  const s = stuck({ saved: false }, [undefined]);
  const guard = guardCloseUntilSaved(s.win, { ask: s.ask });
  s.win.close();
  await waitFor(() => s.asked.length === 1, { label: '確認の窓' });
  guard.end();
  await waitFor(() => s.win.isDestroyed(), { label: '進む' });
  const q = stuck({ saved: false }, []);
  guardCloseUntilSaved(q.win, { ask: q.ask }).end();
  q.win.close();
  await waitFor(() => q.win.isDestroyed(), { label: '閉じる' });
  assert.equal(q.asked.length, 0);
});

test('画面のプログラムが異常終了した後は、確かめる物がないため、そのまま閉じる', async () => {
  const s = stuck({ saved: false }, []);
  s.win.webContents.isCrashed = () => true;
  guardCloseUntilSaved(s.win, { ask: s.ask });
  s.win.close();
  await waitFor(() => s.win.isDestroyed(), { label: '閉じる' });
  assert.equal(s.asked.length, 0);
});

test('再読み込みも、保存できない時は確かめる。Esc では読み直さない', async () => {
  const s = stuck({ saved: false }, [3, 2]);
  let n = 0;
  s.win.webContents.reload = () => { n += 1; };
  await reloadAfterSave(s.win, false, { ask: s.ask });
  assert.equal(n, 0);
  await reloadAfterSave(s.win, false, { ask: s.ask });
  assert.equal(n, 1);
  assert.deepEqual([s.asked[0].message, s.asked[0].buttons[2]], ['保存できていません。再読み込みすると、最後に保存した後の変更は消えます。', '保存せずに再読み込みする']);
});

test('再読み込みは、ページ側の確定が終わってから読み直す', async () => {
  const order = [];
  const win = fakeWindow(() => { order.push('確定'); return Promise.resolve(true); });
  win.webContents.reload = () => order.push('再読み込み');
  win.webContents.reloadIgnoringCache = () => order.push('強制的に再読み込み');
  await reloadAfterSave(win, false);
  await reloadAfterSave(win, true);
  assert.deepEqual(order, ['確定', '再読み込み', '確定', '強制的に再読み込み']);
});

test('窓が無い時・閉じた後は何もしない', async () => {
  await reloadAfterSave(null, false);
  assert.equal(await flushRenderer(null), false);
  const win = fakeWindow(() => Promise.resolve(true));
  win.close = () => {};
  win.isDestroyed = () => true;
  assert.equal(await flushRenderer(win), false);
});

test('画面が応答しない時の［保存せずに閉じる］は、画面を待たずに窓を消す。応答する時は、これまでどおり閉じる', async () => {
  for (const dead of [true, false]) {
    const s = stuck({ dead, saved: false }, [2]);
    let destroyed = 0;
    const { destroy } = s.win;
    s.win.destroy = () => { destroyed += 1; destroy(); };
    guardCloseUntilSaved(s.win, { ask: s.ask, timeoutMs: 30, hungMs: 60 });
    s.win.close();
    await waitFor(() => s.win.isDestroyed(), { label: '閉じる', timeout: 8000 });
    assert.equal(destroyed, dead ? 1 : 0);
  }
});

test('再読み込みでも、画面が応答しない時の［保存せずに再読み込みする］は、画面を終えてから読み直す', async () => {
  for (const dead of [true, false]) {
    const s = stuck({ dead, saved: false }, [2]);
    const done = [];
    Object.assign(s.win.webContents, { forcefullyCrashRenderer: () => done.push('終える'), reload: () => done.push('読み直す') });
    await reloadAfterSave(s.win, false, { ask: s.ask, timeoutMs: 30, hungMs: 60 });
    assert.deepEqual(done, dead ? ['終える', '読み直す'] : ['読み直す']);
  }
});

test('確認の窓を出している間に、自動の保存し直しで保存できたら、窓を閉じて終わる。保存できない間は、出したままにする', async () => {
  const state = { saved: false, why: '理由: 試験' };
  const s = stuck(state, [undefined]);
  guardCloseUntilSaved(s.win, { ask: s.ask, lookMs: 20 });
  s.win.close();
  await waitFor(() => s.asked.length === 1, { label: '確認の窓' });
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual([s.win.isDestroyed(), s.asked.length, s.flushes()], [false, 1, 1]);
  state.saved = true;
  await waitFor(() => s.win.isDestroyed(), { label: '保存できたので閉じる' });
  assert.deepEqual([s.asked.length, s.flushes()], [1, 2]);
});
