'use strict';
// 時間がたってから動く処理（読み込みの後に開く窓・取り込み・出力・録画・AI への送信）の前後に打った文字が、失われないことの試験
//（docs/spec-v1.3.0.md の「時間がたってから動く処理」）。実際のキー操作で、処理の遅れを 0・0.3・1.5 秒に変えて確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./keyboard-harness');
const { wait, until, lines, DONE } = H;

const DELAYS = [0, 300, 1500];
const TEXT = 'abcdefghijklmnopqrstuvwxyz';
let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });

// デスクトップ版の窓口（preload.js）の代わり。window.__late ミリ秒待ってから答え、呼ばれた順番を __log に残す
const DESKTOP = `window.__late = 0; window.__log = [];
  const late = (v) => new Promise((done) => setTimeout(() => done(typeof v === 'function' ? v() : v), window.__late));
  const saved = (name) => async ({ ticket }) => { await late(); window.__log.push(name); return { saved: true, name: 'x', ticket }; };
  window.saveAPI = { choose: async ({ kind }) => { window.__log.push('保存先 ' + kind); return { ticket: 't1', name: 'x.' + kind }; }, text: saved('書き込み'), open: async () => ({ ok: true }), drop: async (t) => { window.__log.push('取りやめ ' + t); } };
  window.docxAPI = { available: true, save: saved('書き込み') }; window.xlsxAPI = { available: true, save: saved('書き込み') }; window.csvAPI = { available: true, save: saved('書き込み') };
  window.fileAPI = { available: true, saveHtml: saved('書き込み'), pickImages: async () => ({ canceled: true }) }; window.printAPI = { available: true, savePdf: saved('書き込み') };
  window.recorderAPI = { onState() {}, onDone(f) { window.__recDone = f; }, startRecording() {}, stopRecording() {}, openShotsDir() {}, markImported: async () => {},
    listSessions: () => late([]), readImage: () => late('${H.PNG}'),
    loadSession: () => late({ info: { name: '録画', startedAt: new Date().toISOString(), endedAt: 'x' }, steps: [1, 2, 3].map((i) => ({ text: '画像' + i, shots: [{ kind: 'click', image: i + '.png' }] })) }) };`;
const withTest = (more = '') => (x, f) => (f === 'index.html' ? x.replace('<head>', () => `<head><script>window.__test__ = {};${more}</script>`) : x);

function lateTest(name, opts, fn) {
  test(name, async (t) => {
    started = started || H.launch();
    const { browser, reason } = await started;
    if (!browser) { t.skip(reason); return; }
    const s = await H.openApp(browser, opts);
    s.page.setDefaultTimeout(8000);
    try { await fn(s, t); assert.deepEqual(s.errors, []); } finally { await s.close(); }
  });
}
const noteOf = (ids, i = 0) => `#app .item[data-item="${ids[i]}"] [data-action="edit-note"]`;
const type = async (page, s, gap = 30) => { for (const c of s) { await page.keyboard.type(c); await wait(gap); } };
const value = (app, sel) => app.evaluate((q) => { const e = document.querySelector(q); return e && (e.value === undefined ? e.textContent : e.value); }, sel);
const active = (app, sel) => app.evaluate((q) => document.activeElement === document.querySelector(q), sel);
const item = (app, id) => app.evaluate((i) => window.__clmApp.store.state.checklists.flatMap((c) => c.sections.flatMap((x) => x.items)).find((x) => x.id === i), id);
const lists = (app) => app.evaluate(() => JSON.stringify(window.__clmApp.store.state.checklists.map((c) => [c.title, c.sections.map((x) => [x.title, x.items.map((y) => [y.text, y.images.length])])])));
const modals = (app) => app.evaluate(() => document.querySelectorAll('.modal-overlay').length);
const toasts = (app) => app.evaluate(() => [...document.querySelectorAll('#toast-host .toast')].map((x) => x.textContent));
// 欄に入り、末尾まで動かして打つ。後で、打った字がすべて欄に残り、入力先も残ることを確かめる
async function startNote({ app, page, ids }) { await app.click(noteOf(ids)); await page.keyboard.press('Control+End'); return value(app, noteOf(ids)); }
async function kept({ app, ids }, before, typed) { assert.equal(await value(app, noteOf(ids)), before + typed); assert.equal(await active(app, noteOf(ids)), true, '入力先が残る'); }

// ---- 画像の取り込み ----
const wizard = (app, n, ms) => app.evaluate(([k, d, png]) => {
  window.__removed = [];
  const real = window.storageAPI && window.storageAPI.imageDelete;
  if (real) window.storageAPI.imageDelete = async (r) => { window.__removed.push(r); return real.call(window.storageAPI, r); };
  window.__test__.openImportWizard({ kind: 'files', canOpenDir: false, loadErrorMessage: 'x', openDir() {}, markImported() { window.__marked = true; },
    load: async () => ({ headerHtml: '', newListTitle: '新', defaultTitle: '取り込み', steps: Array.from({ length: k }, (_, i) => ({ text: `画像${i}`, shots: [{ kind: 'file', name: `${i}.png`, image: `${i}.png`, choice: 'full' }] })) }),
    read: async () => { await new Promise((r) => setTimeout(r, d)); return png; } });
}, [n, ms, H.PNG]);
for (const dest of ['今の手順書', '新しい手順書']) {
  lateTest(`画像の取り込み: 途中で［キャンセル］を押すと止まり、手順書に何も加えず、続けて打った字も残る（${dest}）`, { edit: withTest() }, async (s) => {
    const { app, page } = s;
    const was = await lists(app);
    for (const ms of [50, 300, 1500]) {
      await wizard(app, 5, ms);
      await app.waitForSelector('[data-iw-import]');
      if (dest === '新しい手順書') await app.evaluate(() => { const e = [...document.querySelectorAll('.modal-overlay select')].find((x) => [...x.options].some((o) => o.value === '__new__')); e.value = '__new__'; e.dispatchEvent(new Event('change', { bubbles: true })); });
      await app.click('[data-iw-import]');
      await app.click('.modal-overlay [data-close]');
      const before = await startNote(s);
      await type(page, TEXT);
      await until(async () => (await toasts(app)).some((x) => x.includes('取り込みを中止しました。手順書は変更していません。')), '中止の通知');
      await wait(300);
      await kept(s, before, TEXT);
      assert.equal(await lists(app), was);
      assert.equal(await app.evaluate(() => !!window.__marked), false);
      await app.evaluate(() => { document.activeElement.blur(); document.querySelectorAll('.toast').forEach((x) => x.remove()); });
    }
  });
}
lateTest('画像の取り込み: 取り込みの画面の欄で打つ間は、画面を描き直さず、窓も閉じない。もう一度押すと、打った内容で取り込む', { edit: withTest() }, async ({ app, page, ids }) => {
  for (const ms of DELAYS) {
    await wizard(app, 3, ms / 3);
    await app.waitForSelector('[data-iw-import]');
    await app.click('[data-iw-import]');
    if (!await modals(app)) continue; // 遅れがなく、欄へ移る前に終わった
    try { await app.click('.iw-text', { timeout: 700 }); } catch (_) { assert.equal(await modals(app), 0); continue; }
    await page.keyboard.press('End');
    await type(page, TEXT + TEXT);
    await until(() => app.evaluate(() => /画像の用意ができました/.test(document.querySelector('.iw-ready').textContent)), '用意ができた知らせ');
    await type(page, 'xyz');
    assert.equal(await value(app, '.iw-text'), `画像0${TEXT}${TEXT}xyz`);
    await app.click('[data-iw-import]');
    await until(async () => !(await modals(app)), '取り込み');
    assert.equal(await app.evaluate((x) => window.__clmApp.store.state.checklists.some((c) => c.sections.some((y) => y.items.some((z) => z.text === x && z.images.length === 1))), `画像0${TEXT}${TEXT}xyz`), true);
    await app.evaluate(() => { document.querySelectorAll('.toast').forEach((x) => x.click()); }); // 通知は 10 秒残る。閉じてから、次へ進む
  }
  assert.ok(ids.length);
});
lateTest('欄を押して、マウスのボタンを離す前に処理が終わっても、押した欄を使っている扱いにし、続けて打った字を残す', { edit: withTest() }, async ({ app, page }) => {
  await wizard(app, 2, 400);
  await app.waitForSelector('[data-iw-import]');
  await app.click('[data-iw-import]');
  const at = await app.evaluate(() => { const r = document.querySelector('.iw-text').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await page.mouse.move(...at);
  await page.mouse.down();
  await wait(1500);
  await page.mouse.up();
  await page.keyboard.press('Control+End');
  await type(page, 'abc');
  assert.equal(await value(app, '.iw-text'), '画像0abc');
});
lateTest('画像の取り込み: 枠の外の会話欄で打っている間に終わった時は、画面を移さず、「○ 枚を取り込みました。」の［開く］だけを出す', { framed: true, edit: withTest() }, async ({ app, page }) => {
  for (const ms of DELAYS) {
    await page.evaluate(() => { document.getElementById('chat').value = ''; });
    const was = await app.evaluate(() => window.__clmApp.currentChecklist().id);
    await wizard(app, 4, ms / 4);
    await app.waitForSelector('[data-iw-import]');
    await app.evaluate(() => { const e = [...document.querySelectorAll('.modal-overlay select')].find((x) => [...x.options].some((o) => o.value === '__new__')); e.value = '__new__'; e.dispatchEvent(new Event('change', { bubbles: true })); });
    await app.click('[data-iw-import]');
    await page.click('#chat');
    await type(page, TEXT);
    await until(async () => !(await modals(app)), '取り込み');
    await type(page, 'xyz');
    assert.equal(await page.evaluate(() => document.getElementById('chat').value), `${TEXT}xyz`);
    const now = () => app.evaluate(() => window.__clmApp.currentChecklist().id);
    if (ms === 1500) {
      assert.equal(await now(), was, '画面を移さない');
      await app.click('#toast-host .toast:has-text("4 枚を取り込みました。") .toast-action:has-text("開く")');
      await until(async () => (await now()) !== was, '開く');
    }
    await app.evaluate((c) => { document.querySelectorAll('.toast').forEach((x) => x.remove()); window.__clmApp.goEditor(c); }, was);
  }
});

// ---- 画面が移る・閉じる前の保存 ----
const FIELDS = { メモ: ['[data-action="edit-note"]', 'note', 'abcdef'], 手順の文: ['[data-action="edit-item"]', 'text', 'abcdef'], 本文: ['.rb-body', 'body', 'abcdef'], 所要時間: ['[data-action="edit-time"]', 'time', '45'] };
const MOVES = {
  戻る: ({ app }) => app.evaluate(() => { history.back(); }),
  アドレスの変更: ({ app }) => app.evaluate(() => { location.hash = '#/'; }),
  別の手順書を開く: ({ app }) => app.evaluate(() => { const A = window.__clmApp; A.goEditor(A.store.state.checklists.find((c) => c.id !== A.currentChecklist().id).id); }),
  ほかの手順を表示する: ({ app, ids }) => app.evaluate((i) => window.__clmApp.showStep(window.__clmApp.currentChecklist().id, i), ids[2]),
  再読み込み: async ({ page, app }) => { await page.reload(); await until(() => app.evaluate(() => !!window.__clmApp), '再読み込み'); },
};
for (const [name, move] of Object.entries(MOVES)) {
  lateTest(`打った直後に画面が移っても、保存する: ${name}`, { desktop: true, edit: withTest() }, async (s) => {
    const { app, page, ids } = s;
    const cid = await app.evaluate(() => window.__clmApp.currentChecklist().id);
    for (const [label, [sel, key, text]] of Object.entries(FIELDS)) {
      await app.evaluate(() => { location.hash = '#/'; });
      await wait(150);
      await app.evaluate(([c, i]) => { window.__clmApp.goEditor(c); window.__clmApp.showStep(c, i); }, [cid, ids[0]]);
      await wait(150);
      await app.click(`#app .item[data-item="${ids[0]}"] ${sel}`);
      await page.keyboard.press('End');
      await type(page, text, 10);
      await move(s);
      await wait(150);
      assert.ok(String((await item(app, ids[0]))[key]).includes(text), `${label}: ${(await item(app, ids[0]))[key]}`);
    }
  });
}
lateTest('打った直後に画面が移っても、手順書の題とフェーズ名を、元の手順書に保存する', { edit: withTest() }, async ({ app, page }) => {
  for (const sel of ['.title-input', '#app .section-title']) {
    const cid = await app.evaluate(() => window.__clmApp.currentChecklist().id);
    if (sel !== '.title-input') await app.evaluate(() => window.__test__.setDetail({ section: window.__clmApp.currentChecklist().sections[0].id }));
    await app.click(sel);
    await page.keyboard.press('End');
    await type(page, 'abc');
    await app.evaluate(() => { const A = window.__clmApp; A.goEditor(A.store.state.checklists.find((c) => c.id !== A.currentChecklist().id).id); });
    await wait(300);
    const all = await app.evaluate((c) => window.__clmApp.store.state.checklists.map((x) => [x.id === c, `${x.title}/${x.sections[0].title}`]), cid);
    assert.deepEqual(all.map(([mine, x]) => x.includes('abc') === mine), [true, true], JSON.stringify(all));
    await app.evaluate((c) => window.__clmApp.goEditor(c), cid);
    await app.evaluate((c) => window.__clmApp.store.commit((st) => { const x = st.checklists.find((y) => y.id === c); x.title = '月次締め'; x.sections[0].title = '準備'; }), cid);
    await wait(200);
  }
});

// ---- 読み込みを待つ窓 ----
for (const label of ['名寄せ辞書', 'Claudeメモリ', '対応できなかった要望']) {
  lateTest(`${label}: 押した時にすぐ開き、読み込みの後に、窓を開くことも入力先を移すこともしない`, {}, async ({ app, page }) => {
    await app.evaluate(() => { window.__clmClaudePanel.setOpen(true); window.__late = 0; const real = window.storageAPI.knowledgeGet; window.storageAPI.knowledgeGet = async (...a) => { await new Promise((r) => setTimeout(r, window.__late)); if (window.__fail) throw new Error('読めない'); return real.apply(window.storageAPI, a); }; });
    for (const ms of DELAYS) {
      await app.evaluate((d) => { window.__late = d; }, ms);
      const opened = await app.evaluate((l) => { [...document.querySelectorAll('#cp-panel button')].find((b) => b.textContent.startsWith(l)).click(); return document.querySelectorAll('.modal-overlay').length; }, label);
      assert.equal(opened, 1, '押した時に開く');
      const at = () => app.evaluate(() => { const o = document.querySelector('.modal-overlay'); return o.contains(document.activeElement) && document.activeElement.tagName; });
      const first = await at();
      assert.ok(first && !/INPUT|TEXTAREA/.test(first), `入力先は窓の中（${first}）`);
      for (const k of ['Control+c', 'Control+b', 'Alt', 'F7']) await page.keyboard.press(k);
      await until(() => app.evaluate(() => !/読み込んでいます/.test(document.querySelector('.modal-overlay').textContent)), '読み込み');
      assert.equal(await at(), first, '読み込みの後も、入力先を移さない');
      await page.keyboard.press('Escape');
      await until(async () => !(await modals(app)), '閉じる');
    }
    // 読み込めない時は、窓の中に理由を示し、もう一度読み込める
    await app.evaluate((l) => { window.__late = 0; window.__fail = true; [...document.querySelectorAll('#cp-panel button')].find((b) => b.textContent.startsWith(l)).click(); }, label);
    await wait(200);
    const text = await app.evaluate(() => document.querySelector('.modal-overlay').textContent);
    if (/読み込めませんでした/.test(text)) {
      await app.evaluate(() => { window.__fail = false; [...document.querySelectorAll('.modal-overlay button')].find((b) => b.textContent === 'もう一度読み込む').click(); });
      await until(() => app.evaluate(() => !/読み込めませんでした|読み込んでいます/.test(document.querySelector('.modal-overlay').textContent)), '読み直し');
    }
  });
}
lateTest('画像インポート・印刷プレビュー: 押した時にすぐ開き、［キャンセル］の後に打った字を奪わない', { desktop: true, edit: withTest(DESKTOP) }, async (s) => {
  const { app, page, ids } = s;
  for (const ms of DELAYS) {
    await app.evaluate((d) => { window.__late = d; }, ms);
    const opened = await app.evaluate(() => { window.__test__.openImportPicker(); return document.querySelectorAll('.modal-overlay').length; });
    assert.equal(opened, 1, '画像インポート');
    if (ms) {
      await app.click('.modal-overlay [data-close]');
      const before = await startNote(s);
      await type(page, TEXT);
      await wait(ms);
      await kept(s, before, TEXT);
      assert.equal(await modals(app), 0, 'キャンセルした後に開かない');
    } else {
      await wait(150);
      await app.click('.modal-overlay [data-close]');
    }
  }
  assert.equal(await app.evaluate(() => { window.__test__.openPrintPreview(window.__clmApp.currentChecklist()); return document.querySelectorAll('.modal-overlay').length; }), 1, '印刷プレビュー');
  await app.waitForSelector('.modal-overlay .pp-sheets > :not(.loading-text)');
  assert.equal(await modals(app), 1);
  assert.ok(ids.length);
});
lateTest('画像編集: 画像を読む間は、押した時に開いた窓を表示する。［キャンセル］を押すと、後から開かず、続けて打った字も残る', { edit: withTest() }, async (s) => {
  const { app, page, ids } = s;
  await app.evaluate(async ([id, png]) => { // 画像を、別に保存した画像の参照にし、読み込みを遅らせる
    const { ref } = await window.storageAPI.imageSave(png);
    const real = window.storageAPI.imageGet;
    window.storageAPI.imageGet = async (...a) => { await new Promise((r) => setTimeout(r, window.__late)); return real.apply(window.storageAPI, a); };
    window.__clmApp.store.commit((st) => { st.checklists.flatMap((c) => c.sections.flatMap((x) => x.items)).find((x) => x.id === id).images = [ref]; });
  }, [ids[0], H.PNG]);
  await wait(300);
  const press = () => app.evaluate((id) => { window.__test__.imageCache.clear(); const c = window.__clmApp.currentChecklist(); window.__test__.openImageEditor(c, c.sections[0].id, id, 0); return document.querySelectorAll('.modal-overlay.is-loading').length; }, ids[0]);
  for (const ms of DELAYS) {
    await app.evaluate((d) => { window.__late = d; }, ms);
    assert.equal(await press(), 1, '押した時に開く');
    if (ms) {
      await app.click('.modal-overlay [data-close]');
      const before = await startNote(s);
      await type(page, TEXT);
      await wait(ms);
      await kept(s, before, TEXT);
      assert.equal(await app.evaluate(() => !!document.querySelector('.ie-canvas')), false);
      await app.evaluate(() => { document.activeElement.blur(); });
      await press();
    }
    await app.waitForSelector('.ie-canvas');
    assert.equal(await app.evaluate(() => document.querySelectorAll('.is-loading').length), 0);
    await app.evaluate(() => { [...document.querySelectorAll('.ie-overlay button, .modal-overlay button')].find((b) => /^(キャンセル|閉じる)$/.test(b.textContent.trim())).click(); });
    await until(() => app.evaluate(() => !document.querySelector('.ie-canvas')), '閉じる');
  }
});

// ---- ファイルの出力 ----
lateTest('ファイルの出力（デスクトップ版）: 保存先は、押した時にすぐ選ぶ。準備の間に打った字は残り、後から窓を開かない', { desktop: true, edit: withTest(DESKTOP) }, async (s, t) => {
  const { app, page } = s;
  await app.evaluate((png) => { // 準備に時間がかかるように、画像の多い手順書にする
    const c = Object.assign(document.createElement('canvas'), { width: 1200, height: 800 });
    const g = c.getContext('2d');
    for (let k = 0; k < 300; k += 1) { g.fillStyle = `hsl(${k} 60% 60%)`; g.fillRect((k * 37) % 1200, (k * 71) % 800, 90, 60); }
    const pic = c.toDataURL('image/jpeg', 0.7) || png;
    window.__clmApp.store.commit((st) => { st.checklists.find((x) => x.id === window.__clmApp.currentChecklist().id).sections[1].items = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, text: `手順${i}`, done: false, note: '', time: '', body: '<p>本文</p>', caution: '', images: [pic], imagesFull: [pic], imageEdits: [null] })); });
  }, H.PNG);
  for (const [label, kind, ms] of [['PDF', 'pdf'], ['Word', 'docx'], ['Excel', 'xlsx'], ['HTML', 'html']].flatMap((x) => DELAYS.map((d) => [...x, d]))) {
    await app.evaluate((d) => { window.__late = d; window.__log = []; document.querySelectorAll('.toast').forEach((x) => x.remove()); }, ms);
    await app.click('#topbar [data-action="menu-export"]');
    const log = await app.evaluate((l) => { [...document.querySelectorAll('.tb-menu button')].find((b) => b.textContent.includes(l)).click(); return window.__log.slice(); }, label);
    assert.deepEqual(log, [`保存先 ${kind}`], `${label}: 押した時に、保存先を選ぶ`);
    const before = await startNote(s);
    let typed = '';
    while (!(await app.evaluate(() => window.__log.length > 1)) && typed.length < 2000) { await type(page, 'k', 15); typed += 'k'; }
    await type(page, 'xyz');
    typed += 'xyz';
    await kept(s, before, typed);
    assert.deepEqual(await app.evaluate(() => window.__log), [`保存先 ${kind}`, '書き込み']);
    if (ms === 1500) assert.ok(typed.length > 20, '準備の間にも打っている');
    assert.equal(await modals(app), 0);
    assert.ok((await toasts(app)).some((x) => /を保存しました。/.test(x)));
    t.diagnostic(`${label}（遅れ ${ms} ミリ秒）: 準備の間に打った字 ${typed.length}`);
    await app.evaluate(() => { document.activeElement.blur(); });
  }
  // 準備の途中で失敗した時は、書き込まず、選んだ保存先を取りやめる
  await app.evaluate(() => { window.__log = []; window.__real = window.docxAPI.save; window.docxAPI.save = async () => ({ error: '失敗の理由' }); });
  await app.click('#topbar [data-action="menu-export"]');
  await app.click('.tb-menu button:has-text("Word")');
  await until(async () => (await toasts(app)).some((x) => /出力に失敗しました: 失敗の理由/.test(x)), '失敗の通知');
  assert.deepEqual(await app.evaluate(() => window.__log), ['保存先 docx', '取りやめ t1']);
});
lateTest('ファイルの出力（Claude 版）: 作る間に打ち始めた時は、保存の確認を出さず、通知の［保存する］を押した時に出す', {}, async (s) => {
  const { app, page } = s;
  for (const ms of DELAYS) {
    await app.evaluate((d) => {
      window.__saves = 0;
      document.querySelectorAll('.toast').forEach((x) => x.remove());
      window.__use = window.__use || window.claude.use;
      const real = window.__use;
      window.claude.use = async (n) => { if (n !== 'downloads') return real(n); await new Promise((r) => setTimeout(r, d)); return { save: async () => { window.__saves += 1; } }; };
    }, ms);
    await app.evaluate(() => { window.__done = window.__clmArtifactDownload('a.json', '{}'); });
    const before = await startNote(s);
    await type(page, TEXT);
    await wait(ms);
    await kept(s, before, TEXT);
    if (await app.evaluate(() => window.__saves)) { assert.equal(ms, 0, '打ち始める前に終わった時だけ'); continue; }
    await app.click('#toast-host .toast-action:has-text("保存する")');
    await until(() => app.evaluate(() => window.__saves === 1), '保存の確認');
  }
});

// ---- 録画の後 ----
lateTest('録画の後: 打っている時は取り込みの画面を開かず、押すまで消えない通知を出す。打っていない時は開く', { desktop: true, edit: withTest(DESKTOP) }, async (s) => {
  const { app, page } = s;
  for (const ms of DELAYS) {
    await app.evaluate((d) => { window.__late = d; }, ms);
    const before = await startNote(s);
    await type(page, 'abc');
    await app.evaluate(() => { window.__recDone({ dir: 'D', shots: 3 }); });
    await type(page, 'defghij');
    await wait(ms + 200);
    await kept(s, before, 'abcdefghij');
    assert.equal(await modals(app), 0);
    assert.ok((await toasts(app)).some((x) => x.includes('録画が終わりました')));
    await app.evaluate(() => { for (let i = 0; i < 6; i += 1) window.__clmApp.showToast(`ほかの通知 ${i}`); });
    await app.click('#toast-host .toast-action:has-text("取り込む")');
    await app.waitForSelector('[data-iw-import]');
    await app.click('.modal-overlay [data-close]');
    await app.evaluate(() => { document.querySelectorAll('.toast').forEach((x) => x.remove()); document.activeElement.blur(); window.__recDone({ dir: 'D', shots: 3 }); });
    await app.waitForSelector('[data-iw-import]');
    await app.click('.modal-overlay [data-close]');
  }
});

// ---- AI への送信 ----
const instr = (app) => app.evaluate(() => { const x = document.getElementById('cp-instr'); return [x.value, document.activeElement === x]; });
for (const how of ['Ctrl+Enter', '点検']) {
  lateTest(`送った後も続けて打った字を、次の指示として受け取る（${how}）`, {}, async ({ app, page, ids }) => {
    await app.evaluate(() => { window.__clmClaudePanel.setOpen(true); const d = document.getElementById('cp-dedupe'); if (d.checked) d.click(); window.__node = document.getElementById('cp-instr'); });
    for (const ms of DELAYS) {
      await app.evaluate(([w, r]) => { window.__wait = w; window.__reply = r; window.__sent = 0; const v = document.getElementById('cp-revise-mode'); if (v.checked) v.click(); }, [ms, how === '点検' ? Array(6).fill('{"done":true}') : [lines({ op: 'updateStep', stepId: ids[1], note: `直した ${ms}` }, DONE)]]);
      await app.click('#cp-instr');
      await page.keyboard.press('Control+a');
      await type(page, 'naoshite');
      if (how === '点検') { await app.click('#cp-panel button:has-text("手順書点検")'); await app.click('#cp-instr'); await page.keyboard.press('End'); } else await page.keyboard.press('Control+Enter');
      const before = how === '点検' ? 'naoshite' : '';
      await type(page, 'abcdefghij');
      if (ms === 1500) {
        const sent = await app.evaluate(() => window.__sent);
        await page.keyboard.press('Control+Enter');
        assert.equal(await app.evaluate(() => window.__sent), sent, '処理の間は送らない');
        assert.equal(await app.evaluate(() => document.querySelector('.cp-send .btn.primary').disabled), true);
        assert.match(await value(app, '#cp-panel'), /Claude の処理が終わると、送れます。/);
      }
      await until(() => app.evaluate(() => document.querySelector('.cp-status').hidden), '処理の終わり');
      await type(page, 'klm');
      assert.deepEqual(await instr(app), [`${before}abcdefghijklm`, true]);
      assert.equal(await app.evaluate(() => window.__node === document.getElementById('cp-instr')), true, '欄を作り直さない');
      assert.equal(await app.evaluate(() => document.querySelector('.cp-send .btn.primary').disabled), false);
    }
  });
}
lateTest('フェーズ名の変換中と、画像を拡大している間に、処理が終わっても、変換を止めず、入力先も移さない', { edit: withTest() }, async ({ app, page, ids }) => {
  const send = (note) => app.evaluate(([r]) => { window.__clmClaudePanel.setOpen(true); window.__wait = 300; window.__reply = [r]; const d = document.getElementById('cp-dedupe'); if (d.checked) d.click(); const v = document.getElementById('cp-revise-mode'); if (v.checked) v.click(); const x = document.getElementById('cp-instr'); x.value = '直して'; x.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.cp-send .btn.primary').click(); }, [lines({ op: 'updateStep', stepId: ids[1], note }, DONE)]);
  const done = () => until(() => app.evaluate(() => document.querySelector('.cp-status').hidden), '終わり');
  await app.evaluate(() => window.__test__.setDetail({ section: window.__clmApp.currentChecklist().sections[0].id }));
  const name = '#app .section-title';
  await app.click(name);
  await page.keyboard.press('Control+End');
  const cdp = await (page.context && page.context().newCDPSession ? page.context().newCDPSession(page) : page.createCDPSession());
  const say = (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await say('に');
  await app.evaluate(() => { window.__ends = 0; document.addEventListener('compositionend', () => { window.__ends += 1; }, true); });
  await send('変換中に直した');
  await say('にほ');
  await wait(1500);
  await say('にほん');
  assert.deepEqual([await value(app, name), await app.evaluate(() => window.__ends)], ['準備にほん', 0], '変換を止めない');
  await cdp.send('Input.insertText', { text: '日本' });
  await type(page, 'xy');
  await done();
  assert.deepEqual([await value(app, name), await active(app, name)], ['準備日本xy', true]);
  assert.equal((await item(app, ids[1])).note, '変換中に直した');
  await app.evaluate((png) => { document.activeElement.blur(); window.__clmApp.openImageZoom({ images: [png, png] }); }, H.PNG);
  await app.click('[data-iz="next"]');
  await send('拡大の間に直した');
  const at = () => app.evaluate(() => [document.querySelectorAll('.img-zoom').length, !!document.activeElement.closest('.img-zoom')]);
  const from = await at();
  await done();
  await wait(300);
  assert.deepEqual([from, await at()], [[1, true], [1, true]], '拡大の画面のキー操作を続けられる');
  await page.keyboard.press('Escape');
  assert.equal(await app.evaluate(() => document.querySelectorAll('.img-zoom').length), 0);
});
lateTest('高さ 650px の画面でも、処理の間に、進み具合・［止める］・指示内容の欄が見える', {}, async ({ app, page, ids }) => {
  for (const [w, h] of [[1300, 650], [1024, 650]]) {
    await (page.setViewport ? page.setViewport({ width: w, height: h }) : page.setViewportSize({ width: w, height: h }));
    await app.evaluate(([r]) => { window.__clmClaudePanel.setOpen(true); window.__wait = 1500; window.__reply = [r]; const d = document.getElementById('cp-dedupe'); if (d.checked) d.click(); const x = document.getElementById('cp-instr'); x.value = '直して'; x.dispatchEvent(new Event('input', { bubbles: true })); x.focus(); document.querySelector('.cp-send .btn.primary').click(); }, [lines({ op: 'deleteStep', stepId: ids[2] }, DONE)]);
    const seen = () => app.evaluate(() => ['.cp-status-text', '.cp-status button', '#cp-instr'].map((q) => { const e = document.querySelector(q); const r = e.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.height > 10 && r.top >= 0 && r.bottom <= innerHeight && (e.contains(top) || top.contains(e)); }));
    await wait(300);
    assert.deepEqual(await seen(), [true, true, true], `処理中 ${w}`);
    await until(() => app.evaluate(() => !!document.querySelector('.cc-approval')), '確認のカード');
    assert.deepEqual(await seen(), [true, true, true], `確認の間 ${w}`);
    await app.evaluate(() => { [...document.querySelectorAll('.cc-approval button')].find((b) => b.textContent.trim() === '反映しない').click(); });
    await until(() => app.evaluate(() => document.querySelector('.cp-status').hidden), '終わり');
  }
});
