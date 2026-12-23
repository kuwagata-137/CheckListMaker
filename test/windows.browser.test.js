'use strict';
// 窓を開いた時の入力先と、Enter・Space・Ctrl+Enter を押し続けた時（docs/spec-v1.3.0.md の「窓を開いた時・閉じた時・押し続けた時」）
// すべての窓を、実際のボタンから開く。窓を作る関数を増やした時は、WINDOWS に足さないと不合格になる
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./keyboard-harness');
const { wait, until, lines, DONE } = H;

let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });
const STUB = `window.__test__ = {}; window.__late = 0;
  const late = (v) => new Promise((done) => setTimeout(() => done(v), window.__late));
  window.fileAPI = { available: true, saveHtml: async () => ({}), pickImages: async () => ({ canceled: true }) };
  window.recorderAPI = { onState() {}, onDone() {}, startRecording() {}, stopRecording() {}, openShotsDir() {}, markImported: async () => {},
    listSessions: () => late([{ dir: 'D', name: '録画1', startedAt: new Date().toISOString(), shots: 1 }]), readImage: () => late('${H.PNG}'),
    loadSession: () => late({ info: { name: '録画', startedAt: new Date().toISOString(), endedAt: 'x' }, steps: [{ text: '画像', shots: [{ kind: 'click', image: '1.png' }] }] }) };`;
const edit = (stub) => (x, f) => (f === 'index.html' ? x.replace('<head>', () => `<head><script>${stub}</script>`) : x);
function winTest(name, opts, fn) {
  test(name, async (t) => {
    started = started || H.launch();
    const { browser, reason } = await started;
    if (!browser) { t.skip(reason); return; }
    const s = await H.openApp(browser, Object.assign({ edit: edit(opts.desktop ? STUB : 'window.__test__ = {};') }, opts));
    s.page.setDefaultTimeout(8000);
    try { await fn(s); assert.deepEqual(s.errors, []); } finally { await s.close(); }
  });
}
const panel = (app) => app.evaluate(() => { window.__clmClaudePanel.setOpen(true); const d = document.getElementById('cp-dedupe'); if (d.checked) d.click(); });
const home = (app) => app.evaluate(() => window.__clmApp.goHome());
const cp = (label) => `#cp-panel button:has-text("${label}")`;
const send = (app, reply, ms = 50) => app.evaluate(([r, w]) => { window.__reply = r; window.__wait = w; const x = document.getElementById('cp-instr'); x.value = '直して'; x.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.cp-send .btn.primary').click(); }, [reply, ms]);
const idle = (app) => until(() => app.evaluate(() => document.querySelector('.cp-status').hidden), '処理の終わり');
const dialogBy = (app, how) => app.evaluate((h) => { // 確認・入力の窓は、一覧のボタンの代わりに、試験で加えたボタンから開く
  const b = document.createElement('button'); b.id = 'open-it'; b.textContent = '開く'; b.style.cssText = 'position:fixed;left:200px;top:300px;z-index:50';
  b.addEventListener('click', () => { const T = window.__test__; if (h === 'json') T.askJsonImportMode(3); else T.appDialog(Object.assign({ message: '確認', cancel: 'キャンセル' }, h === 'input' ? { input: { value: '' } } : h === 'danger' ? { danger: true } : {})); });
  document.body.appendChild(b);
}, how);
const IMAGE = (ids) => `#app .item[data-item="${ids[0]}"] [data-action="edit-image"]`;
// fn: 窓を作る関数。open: 開くボタン。kind: 窓の見分け方。ends: Enter で閉じてよい窓（最初に選ばれているボタンが、閉じるか決める）
const WINDOWS = {
  置換: { fn: 'openReplaceDialog', open: () => '#topbar [data-action="replace"]', kind: '.rp-find' },
  取り込むものを選ぶ: { fn: 'openImportPicker', desktop: true, open: () => '#topbar [data-action="import-rec"]', kind: '.iw-sessions' },
  画像の取り込み: { fn: 'openImportWizard', desktop: true, prep: async ({ app }) => { await app.click('#topbar [data-action="import-rec"]'); await app.waitForSelector('.iw-session'); }, open: () => '.iw-session', kind: '[data-iw-import]' },
  読み込みの間: { fn: 'whileLoading', desktop: true, prep: ({ app }) => app.evaluate(() => { window.__late = 60000; }), open: () => '#topbar [data-action="import-rec"]', kind: '.is-loading' },
  分類の変更: { fn: 'openCategoryDialog', prep: ({ app }) => home(app), open: () => '[data-action="category"]', kind: '.cat-target', ends: true },
  新しいチェックリスト: { fn: 'openNewDialog', prep: ({ app }) => home(app), open: () => '[data-action="new"]', kind: '.mode-card' },
  共有リンク: { fn: 'openShareDialog', prep: ({ app }) => app.evaluate(() => { const c = window.__clmApp.currentChecklist(); window.__clmApp.store.commit(() => { c.sections[0].items[0].images = []; }); const b = document.createElement('button'); b.dataset.action = 'share'; b.id = 'open-it'; b.textContent = '共有'; document.querySelector('#topbar').append(b); }), open: () => '#open-it', kind: 'textarea[readonly]' },
  印刷プレビュー: { fn: 'openPrintPreview', open: () => '#topbar [data-action="print"]', kind: '.print-preview' },
  確認の窓: { fn: 'appDialog', prep: ({ app }) => dialogBy(app, 'ok'), open: () => '#open-it', kind: '.app-dialog-msg', ends: true },
  確認の窓_失われる時: { fn: 'appDialog', prep: ({ app }) => dialogBy(app, 'danger'), open: () => '#open-it', kind: '.app-dialog-msg', ends: true },
  入力の窓: { fn: 'appDialog', prep: ({ app }) => dialogBy(app, 'input'), open: () => '#open-it', kind: '.app-dialog-msg', ends: true },
  JSONの取り込み方: { fn: 'askJsonImportMode', prep: ({ app }) => dialogBy(app, 'json'), open: () => '#open-it', kind: '.import-modes' },
  表紙の編集: { fn: 'openCoverDialog', open: () => '#topbar [data-action="cover"], #app [data-action="cover"]', kind: '.cover-editor' },
  画像編集: { fn: 'openImageEditor', open: IMAGE, kind: '.img-editor' },
  画像編集の使い方: { fn: 'openImageEditorHelp', prep: async ({ app, ids }) => { await app.click(IMAGE(ids)); await app.waitForSelector('.img-editor'); }, open: () => '.ie-help-btn', kind: '.ie-help-doc' },
  名寄せ辞書: { fn: 'claude-knowledge-editor.js', prep: ({ app }) => panel(app), open: () => cp('名寄せ辞書'), kind: '.ck-names' },
  Claudeメモリ: { fn: 'claude-knowledge-editor.js', prep: ({ app }) => panel(app), open: () => cp('Claudeメモリ'), kind: '.ck-memory' },
  対応できなかった要望: { fn: 'claude-requests.js', prep: ({ app }) => panel(app), open: () => cp('対応できなかった要望'), kind: '.cr-dialog' },
  画像の範囲: { fn: 'claude-range-view.js', prep: ({ app }) => panel(app), open: () => '[data-range-image]', kind: '.crv-dialog' },
  編集案を比べる: { fn: 'claude-compare.js', kind: '.cmp-dialog', open: () => '.cc-offer .btn.primary',
    prep: async ({ app, ids }) => {
      await panel(app);
      await app.click('#cp-compare');
      const plan = (n) => ({ op: 'plan', place: 'p1', plan: n, title: `案${n}`, operations: [{ op: 'updateStep', stepId: ids[1], note: String(n) }] });
      await send(app, [lines(plan(1), plan(2), DONE)]);
    } },
};
// 全画面の表示は、重なりと入力先を、それぞれの試験（player・guide・keys）でも確かめている
const FULL = ['openPlayer', 'openImageZoom'];

test('窓を作る関数は、すべて、この試験の一覧にある', () => {
  const root = path.join(__dirname, '..');
  const found = new Set();
  const scan = (text, name) => {
    let fn = '';
    for (const line of text.split('\n')) {
      const m = line.match(/^ {4,6}(?:async )?function (\w+)\(/);
      if (m) fn = m[1];
      if (fn === 'buildModal') continue; // 窓の枠を作る共通の関数
      if (/ie-overlay';/.test(line)) { found.add('openImageEditor'); continue; } // 中に、ほかの関数がある
      if (/= buildModal\(/.test(line) || /className = '(?:modal-overlay|player-overlay|img-zoom)/.test(line) || /class: 'modal-overlay'/.test(line)) found.add(name || fn);
    }
  };
  scan(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), '');
  const dir = path.join(root, 'artifact', 'src');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) scan(fs.readFileSync(path.join(dir, f), 'utf8'), f);
  assert.deepEqual([...found].sort(), [...new Set([...Object.values(WINDOWS).map((w) => w.fn), ...FULL])].sort());
});

// main プロセスが出す窓。Windows の窓なので、開くと中のボタンへ入力先が移り、開いている間は後ろの画面を操作できない
const NATIVE = {
  openManual: 'メニューを押した直後', showVersion: 'メニューを押した直後', showMcpSettings: 'メニューを押した直後', confirmCloseGadget: '録画ガジェットの✕を押した直後。closeAsking で重ねない',
  askUnsaved: '閉じる前と再読み込みの前の確認。重ならないことと、初めに選ばれるボタンは test/savebeforeclose.test.js で確かめている',
};
test('main プロセスが出す窓も、すべて一覧にある', () => {
  const found = new Set();
  let fn = '';
  for (const line of fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').split('\n')) {
    const m = line.match(/^(?:async )?function (\w+)\(|^const (\w+) = .*=>/);
    if (m) fn = m[1] || m[2];
    if (/dialog\.show(?:MessageBox|ErrorBox)/.test(line)) found.add(fn);
  }
  assert.deepEqual([...found].sort(), Object.keys(NATIVE).sort());
});

const state = (app, kind) => app.evaluate((k) => {
  const all = [...document.querySelectorAll('.modal-overlay')];
  const top = all[all.length - 1];
  return { count: all.filter((x) => x.matches(k) || x.querySelector(k)).length, inside: !!top && top.contains(document.activeElement), at: document.activeElement.outerHTML.slice(0, 80) };
}, kind);
for (const [name, w] of Object.entries(WINDOWS)) {
  winTest(`${name}: 開いた時に入力先が窓の中に入り、続けて押した Enter・Space で重ならず、Tab で後ろの画面へ出ない`, { desktop: !!w.desktop }, async (s) => {
    const { app, page, ids } = s;
    if (w.prep) await w.prep(s);
    const button = w.open(ids);
    const open = async (how) => {
      await app.waitForSelector(button);
      if (how === 'mouse') await app.click(button); else { await app.focus(button); await page.keyboard.press(how); }
      await app.waitForSelector(w.kind.startsWith('.is-') ? `.modal-overlay${w.kind}` : w.kind);
    };
    await open('mouse');
    for (const key of ['Tab', 'Shift+Tab']) for (let i = 0; i < (name === '画像編集' ? 90 : 45); i += 1) {
      const got = await state(app, w.kind);
      assert.equal(got.count, 1);
      assert.equal(got.inside, true, `${key} ${i} 回目: ${got.at}`);
      await page.keyboard.press(key);
    }
    // 入力先のある部品がなくなっても、次のキーで窓へ戻る
    await app.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('Shift');
    assert.equal((await state(app, w.kind)).inside, true, '入力先がなくなった時');
  });
  winTest(`${name}: マウスとキーで開いた直後に Enter・Space・Ctrl+P・Ctrl+H を続けて押しても、同じ窓が重ならない`, { desktop: !!w.desktop }, async (s) => {
    const { app, page, ids } = s;
    if (w.prep) await w.prep(s);
    const button = w.open(ids);
    await app.waitForSelector(button);
    await app.click(button);
    let seen = 0;
    for (const key of ['Enter', 'Space', 'Enter', 'Control+p', 'Control+h', 'Enter']) {
      await page.keyboard.press(key);
      await wait(120);
      const n = (await state(app, w.kind)).count;
      seen = Math.max(seen, n);
      assert.ok(n <= 1, `${key} の後に ${n} つ`);
      if (w.ends && key === 'Enter') break; // 選ばれているボタンが、決めて閉じる
      if (!n) break;
    }
    assert.ok(w.ends || seen === 1, '窓が開いている');
  });
}

winTest('印刷プレビュー: キーを押し続けて開いても 1 つだけで、閉じると、開いたボタンへ入力先が戻る。表紙・置換も同じ', {}, async ({ app, page }) => {
  for (const [button, kind, close] of [['#topbar [data-action="print"]', '.print-preview', '[data-close]'], ['#topbar [data-action="replace"]', '.rp-find', '[data-close]']]) {
    await app.focus(button);
    for (let i = 0; i < 20; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
    await page.keyboard.up('Enter');
    assert.equal((await state(app, kind)).count, 1);
    await app.focus(`.modal-overlay ${close}`);
    for (let i = 0; i < 20; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
    await page.keyboard.up('Enter');
    assert.equal((await state(app, kind)).count, 0, '閉じたキーを押し続けても、開き直さない');
    assert.equal(await app.evaluate((q) => document.activeElement === document.querySelector(q), button), true);
  }
});

// ---- 押し続けた時 ----
winTest('Ctrl+Enter を押し続けても、Claude へ送るのは 1 回だけ。離して押し直すと、もう一度送る', {}, async ({ app, page, ids }) => {
  await panel(app);
  await app.evaluate(([r]) => { window.__wait = 100; window.__reply = Array(6).fill(r); window.__sent = 0; }, [lines({ op: 'updateStep', stepId: ids[1], note: 'z' }, DONE)]);
  await app.click('#cp-instr');
  await page.keyboard.type('hitotsume');
  await page.keyboard.down('Control');
  for (let i = 0; i < 15; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
  await app.evaluate(() => { const x = document.getElementById('cp-instr'); x.value = 'futatsume'; x.dispatchEvent(new Event('input', { bubbles: true })); });
  for (let i = 0; i < 25; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
  await page.keyboard.up('Enter');
  assert.deepEqual(await app.evaluate(() => [window.__sent, document.getElementById('cp-instr').value]), [1, 'futatsume']);
  await page.keyboard.press('Enter');
  await page.keyboard.up('Control');
  await until(() => app.evaluate(() => window.__sent === 2), '2 回目');
});
winTest('Enter を押し続けても、ボタンは 1 回だけ働き、メモの改行は続く。押している間に入力先が移っても、移った先には入らない', {}, async ({ app, page, ids }) => {
  const steps = () => app.evaluate(() => window.__clmApp.currentChecklist().sections.reduce((n, x) => n + x.items.length, 0));
  const was = await steps();
  await app.focus('#topbar [data-action="add-step-here"]');
  for (let i = 0; i < 15; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
  await page.keyboard.up('Enter');
  await wait(100);
  assert.equal(await steps(), was + 1);
  assert.equal(await app.evaluate(() => /\n/.test(document.activeElement.value || document.activeElement.innerText || '')), false);
  await app.evaluate((id) => window.__test__.setDetail({ item: id }), ids[0]);
  await app.evaluate(() => document.activeElement.blur());
  const note = `#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`;
  await app.click(note);
  await page.keyboard.press('Control+End');
  for (let i = 0; i < 5; i += 1) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await app.evaluate((q) => document.querySelector(q).value, note), `メモの一行目${'\n'.repeat(5)}`);
});

winTest('Ctrl+Shift+K を押し続けても、指示欄の表示は 1 回だけ切り替わる', {}, async ({ app, page }) => {
  const on = () => app.evaluate(() => !document.getElementById('cp-panel').hidden);
  const was = await on();
  for (const k of ['Control', 'Shift']) await page.keyboard.down(k);
  for (let i = 0; i < 4; i += 1) await page.keyboard.down('K');
  for (const k of ['K', 'Shift', 'Control']) await page.keyboard.up(k);
  assert.equal(await on(), !was);
});

// ---- 名寄せ辞書・Claudeメモリ・要望 ----
for (const [label, field] of [['名寄せ辞書', 'input[type="text"]'], ['Claudeメモリ', 'textarea']]) {
  const slow = (app) => app.evaluate(() => { for (const k of Object.keys(window.storageAPI)) if (/knowledge/i.test(k)) { const f = window.storageAPI[k]; window.storageAPI[k] = async (...a) => { await new Promise((r) => setTimeout(r, 400)); return f.apply(window.storageAPI, a); }; } });
  const fill = async (app, page) => {
    await panel(app);
    await app.click(cp(label));
    await app.waitForSelector(`.ck-dialog ${field}`);
    const list = await app.$$(`.ck-dialog ${field}`);
    for (const [i, x] of list.slice(0, 2).entries()) { await x.click(); await page.keyboard.type(`go${i}`); }
    await slow(app);
    return list[0];
  };
  winTest(`${label}: 保存の間に欄を押していたら、保存の後も閉じず、続けて打った字が残る。［閉じる］で閉じる`, {}, async ({ app, page }) => {
    const first = await fill(app, page);
    await app.click('.ck-dialog .btn.primary');
    await first.click();
    await page.keyboard.press('End');
    const msg = () => app.evaluate(() => [...document.querySelectorAll('.ck-saved:not([hidden])')].map((x) => x.textContent).join());
    await until(async () => (await msg()) === '保存しました。', '保存しました。');
    assert.equal(await app.evaluate(() => [...document.querySelectorAll('.ck-dialog .modal-actions .btn')].pop().textContent), '閉じる');
    await page.keyboard.type('abc');
    assert.equal(await first.evaluate((x) => x.value), 'go0abc');
    assert.deepEqual([await msg(), await app.evaluate(() => [...document.querySelectorAll('.ck-dialog .modal-actions .btn')].pop().textContent)], ['', 'キャンセル'], '保存した後に変えた');
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Backspace');
    await app.click('.ck-dialog .btn:has-text("閉じる")');
    assert.equal(await app.evaluate(() => document.querySelectorAll('.modal-overlay').length), 0);
  });
  winTest(`${label}: 保存が終わって閉じた後に、続けて Space・Enter を押しても、窓を開き直さない`, {}, async ({ app, page }) => {
    await fill(app, page);
    await app.focus('.ck-dialog .btn.primary');
    await page.keyboard.press('Enter');
    await until(() => app.evaluate(() => !document.querySelector('.modal-overlay')), '保存して閉じる');
    for (const key of ['Space', 'Enter', 'Space']) { await page.keyboard.press(key); await wait(80); }
    assert.deepEqual(await app.evaluate(() => [document.querySelectorAll('.modal-overlay').length, document.activeElement.id]), [0, 'cp-title']);
  });
}
winTest('対応できなかった要望: 記録を消した後の Enter で、窓は閉じず、次の記録も消えない', {}, async ({ app, page }) => {
  await panel(app);
  for (const k of [1, 2, 3]) { await send(app, [lines({ op: 'cannot', request: `頼み${k}`, reason: 'できません' }, DONE)]); await wait(150); await idle(app); }
  await app.click(cp('対応できなかった要望'));
  await app.waitForSelector('.cr-dialog li');
  const now = () => app.evaluate(() => [document.querySelectorAll('.cr-dialog li').length, document.activeElement.tagName, (document.activeElement.querySelector('b') || document.activeElement).textContent]);
  const drop = async (i) => { await (await app.$$('.cr-dialog li button'))[i].focus(); await page.keyboard.press('Enter'); await wait(250); };
  await drop(1);
  assert.deepEqual(await now(), [2, 'LI', '頼み1'], '次の記録へ移る');
  await page.keyboard.press('Enter');
  await wait(150);
  assert.deepEqual(await now(), [2, 'LI', '頼み1']);
  await drop(0);
  await drop(0);
  assert.deepEqual(await now(), [0, 'H3', '対応できなかった要望'], '記録がなくなると、見出しへ移る');
  await page.keyboard.press('Enter');
  assert.equal(await app.evaluate(() => document.querySelectorAll('.modal-overlay').length), 1);
});

// ---- 通知と、［止める］の場所 ----
winTest('消えない通知は 2 件までを表示し、残りをまとめる。打っているメモに重ならない', {}, async ({ app, page, ids }) => {
  const note = `#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`;
  const look = () => app.evaluate((q) => {
    const h = document.getElementById('toast-host');
    const [a, b] = [h, document.querySelector(q)].map((x) => x.getBoundingClientRect());
    const more = h.querySelector('.toast-more');
    return { shown: [...h.querySelectorAll('.is-kept .toast-text')].filter((x) => x.offsetWidth).map((x) => x.textContent), more: more && more.offsetWidth ? more.textContent : '', over: a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top,
      inView: a.top >= 0 && a.left >= 0 && a.bottom <= window.innerHeight && a.right <= window.innerWidth };
  }, note);
  for (const [width, height] of [[1366, 768], [1024, 650], [1920, 1080]]) for (const open of [true, false]) {
    if (open && width === 1024) continue; // 狭い画面では、指示欄が手順の上に重なり、メモを押せない
    await page.setViewportSize({ width, height });
    await app.evaluate((o) => window.__clmClaudePanel.setOpen(o), open);
    await app.click(note);
    await page.keyboard.type('a');
    await app.evaluate(() => { window.__ran = []; for (let i = 0; i < 4; i += 1) window.__clmApp.whenAsked(`知らせ ${i}。ファイルができました。`, '保存する').then((ok) => window.__ran.push(`${i}:${ok}`)); });
    await wait(80);
    const got = await look();
    assert.deepEqual([got.over, got.inView], [false, true], `${width}×${height} 指示欄 ${open}: ${JSON.stringify(got)}`);
    if (got.shown.length) assert.deepEqual([got.shown.map((x) => x.slice(0, 5)), got.more], [['知らせ 2', '知らせ 3'], 'ほか 2 件を表示']); else assert.equal(got.more, '通知 4 件を表示');
    await page.keyboard.type('b');
    assert.equal(await app.evaluate((q) => document.activeElement === document.querySelector(q), note), true, '入力先は動かない');
    await app.click('.toast-more');
    assert.equal((await look()).shown.length, 4, '押すと、すべて表示する');
    await app.click(note);
    await wait(80);
    assert.ok((await look()).shown.length <= 2, '欄へ戻ると、またまとめる');
    await app.evaluate(() => document.activeElement.blur());
    await wait(80);
    for (let i = 0; i < 4; i += 1) await app.evaluate(() => [...document.querySelectorAll('#toast-host .is-kept')].pop().querySelectorAll('button')[1].click());
    await wait(50);
    assert.deepEqual(await app.evaluate(() => [document.querySelectorAll('#toast-host > *').length, window.__ran.sort()]), [0, ['0:false', '1:false', '2:false', '3:false']]);
  }
});
winTest('置換の窓を開いても、消えない通知は消えない', {}, async ({ app }) => {
  await app.evaluate(() => { window.__clmApp.whenAsked('知らせ', '保存する'); window.__clmApp.showToast('すぐ消える'); });
  await app.evaluate(() => { document.activeElement.blur(); });
  await app.evaluate(() => window.__clmApp.showToast('残る', { keep: true }));
  await app.click('#topbar [data-action="replace"]');
  assert.deepEqual(await app.evaluate(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent)), ['残る閉じる']);
});
winTest('処理が終わる瞬間に［止める］を押しても、同じ場所に現れたチェックは切り替わらない。0.5 秒の後は切り替わる', {}, async ({ app, page, ids }) => {
  await panel(app);
  await send(app, [lines({ op: 'updateStep', stepId: ids[1], note: 'z' }, DONE)], 900);
  await wait(200);
  const at = await app.evaluate(() => { const r = [...document.querySelectorAll('.cp-status button')].find((b) => b.textContent === '止める').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await page.mouse.move(...at);
  const same = () => app.evaluate(() => [...document.querySelectorAll('#cp-panel input[type="checkbox"]')].every((x, i) => x.checked === window.__was[i]));
  await idle(app);
  const on = await app.evaluate(([x, y]) => {
    window.__was = [...document.querySelectorAll('#cp-panel input[type="checkbox"]')].map((c) => c.checked);
    const e = document.elementFromPoint(x, y); const l = e.closest('label'); return !!(l && l.querySelector('input[type="checkbox"]')); }, at);
  assert.equal(on, true, '同じ場所にチェックがある（この試験の前提）');
  await page.mouse.down();
  await page.mouse.up();
  assert.equal(await same(), true, '終わった直後');
  await wait(600);
  await page.mouse.down();
  await page.mouse.up();
  assert.equal(await same(), false, '0.5 秒の後');
  // 終わった直後に次の指示を送った時は、また現れた［止める］をすぐに押せる
  await app.evaluate(() => { const x = document.getElementById('cp-revise-mode'); if (x.checked) x.click(); });
  await send(app, [lines({ op: 'updateStep', stepId: ids[1], note: 'y' }, DONE)], 100);
  await idle(app);
  await send(app, [lines({ op: 'updateStep', stepId: ids[1], note: 'x' }, DONE)], 60000);
  await app.click('.cp-status button', { noWaitAfter: true });
  await until(() => app.evaluate(() => /止めました/.test(document.querySelector('.cp-log').textContent)), '止める', 5000);
});
