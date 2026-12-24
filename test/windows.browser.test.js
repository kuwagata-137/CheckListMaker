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
  b.addEventListener('click', () => { const T = window.__test__; if (h === 'json') T.askJsonImportMode(3); else if (h === 'color') T.ocdOpen({ current: '#ff0000', onOK() {} }); else T.appDialog(Object.assign({ message: '確認', cancel: 'キャンセル' }, h === 'input' ? { input: { value: '' } } : h === 'danger' ? { danger: true } : {})); });
  document.body.appendChild(b);
}, how);
// 手本がないまま、手本を使う指示を送る。［手本を選ぶ］が出る
const askExample = async (app) => { await panel(app); await app.evaluate(() => { const x = document.getElementById('cp-instr'); x.value = '手本にそろえて'; x.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.cp-send .btn.primary').click(); }); };
// 登録した指示を n 件、記録に入れる
const keepShortcuts = (app, n) => app.evaluate((k) => window.storageAPI.knowledgeSave('claude_shortcuts', { entries: Array.from({ length: k }, (_, i) => ({ id: `s${i}`, name: `指示${i}`, target: 'checklist', steps: [`直す${i}`], example: null })) }), n);
const slowSave = (app) => app.evaluate(() => { const f = window.storageAPI.knowledgeSave; window.storageAPI.knowledgeSave = async (...a) => { await new Promise((r) => setTimeout(r, 400)); return f.apply(window.storageAPI, a); }; });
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
  色の設定: { fn: 'ocdOpen', prep: ({ app }) => dialogBy(app, 'color'), open: () => '#open-it', kind: '#ocd-dlg', ends: true },
  名寄せ辞書: { fn: 'claude-knowledge-editor.js', prep: ({ app }) => panel(app), open: () => cp('名寄せ辞書'), kind: '.ck-names' },
  Claudeメモリ: { fn: 'claude-knowledge-editor.js', prep: ({ app }) => panel(app), open: () => cp('Claudeメモリ'), kind: '.ck-memory' },
  対応できなかった要望: { fn: 'claude-requests.js', prep: ({ app }) => panel(app), open: () => cp('対応できなかった要望'), kind: '.cr-dialog' },
  手本の手順書: { fn: 'claude-examples.js', open: () => '.cp-gate .btn:has-text("手本を選ぶ")', kind: '.cx-dialog', prep: ({ app }) => askExample(app) },
  登録した指示: { fn: 'claude-shortcuts.js', prep: ({ app }) => panel(app), open: () => '.cs-edit', kind: '.cs-dialog' },
  登録した指示の一覧: { fn: 'claude-shortcuts.js', prep: async ({ app }) => { await panel(app); await keepShortcuts(app, 2); }, open: () => '.cs-edit', kind: '.cs-list' },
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
const OTHER = ['artifact-boot.js']; // 起動の前に開く、許可の窓（この下の専用の試験）

test('窓を作る関数は、すべて、この試験の一覧にある', () => {
  const root = path.join(__dirname, '..');
  const found = new Set();
  const scan = (text, name) => {
    let fn = '';
    for (const line of text.split('\n')) {
      const m = line.match(/^ {4,6}(?:async )?function (\w+)\(/);
      if (m) fn = m[1];
      if (fn === 'buildModal') continue; // 窓の枠を作る共通の関数
      if (/ie-overlay'|modal img-editor/.test(line)) { found.add('openImageEditor'); continue; } // 中に、ほかの関数がある
      if (/OCD_HTML =/.test(line)) fn = 'ocdOpen'; // 「色の設定」の中身
      if (/= buildModal\(/.test(line) || /className = '(?:modal-overlay|player-overlay|img-zoom)/.test(line) || /class: 'modal-overlay'/.test(line) || /aria-modal/.test(line)) found.add(name || fn);
    }
  };
  scan(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), '');
  const dir = path.join(root, 'artifact', 'src');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) scan(fs.readFileSync(path.join(dir, f), 'utf8'), f);
  assert.deepEqual([...found].sort(), [...new Set([...Object.values(WINDOWS).map((w) => w.fn), ...FULL, ...OTHER])].sort());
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
  const all = [...document.querySelectorAll('.modal-overlay, #ocd-dlg')];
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

winTest('印刷プレビュー: キーを押し続けて開いても 1 つだけで、閉じた後の Enter・Space では開き直さず、Tab は開いたボタンの続きから移る。置換も同じ', {}, async ({ app, page }) => {
  for (const [button, kind, close] of [['#topbar [data-action="print"]', '.print-preview', '[data-close]'], ['#topbar [data-action="replace"]', '.rp-find', '[data-close]']]) {
    await app.focus(button);
    for (let i = 0; i < 20; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
    await page.keyboard.up('Enter');
    assert.equal((await state(app, kind)).count, 1);
    await app.focus(`.modal-overlay ${close}`);
    for (let i = 0; i < 20; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
    await page.keyboard.up('Enter');
    assert.equal((await state(app, kind)).count, 0, '閉じたキーを押し続けても、開き直さない');
    for (const key of ['Enter', 'Space']) await page.keyboard.press(key);
    assert.deepEqual([(await state(app, kind)).count, await app.evaluate(() => document.activeElement === document.body)], [0, true], '離して押し直しても、開き直さない');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    assert.equal(await app.evaluate((q) => document.activeElement === document.querySelector(q), button), true, 'Tab の続きの位置は、開いたボタン');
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
    assert.deepEqual(await app.evaluate(() => [document.querySelectorAll('.modal-overlay').length, document.activeElement.id]), [0, '']);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    assert.ok((await app.evaluate(() => document.activeElement.textContent)).startsWith(label), 'Tab の続きの位置は、開いたボタン');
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

// ---- 手本の手順書・登録した指示 ----
winTest('登録した指示: 保存の間に打った字が残る。欄に入力先がある時は窓の中を描き直さず、［キャンセル］は［一覧に戻る］になる', {}, async ({ app, page }) => {
  await panel(app);
  await keepShortcuts(app, 1);
  await slowSave(app);
  await app.click('.cs-edit');
  await app.click('.cs-list button:has-text("直す")');
  const said = () => app.evaluate(() => document.querySelector('.cs-said').textContent);
  const acts = () => app.evaluate(() => [...document.querySelectorAll('.cs-dialog .modal-actions .btn')].map((x) => x.textContent));
  await app.evaluate(() => { window.__area = document.getElementById('cs-step-0'); });
  await app.click('#cs-step-0');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('abc');
  await app.click('.cs-dialog .btn.primary');
  await app.click('#cs-step-0'); // 保存の間に、欄へ戻る
  await page.keyboard.press('Control+End');
  await until(async () => (await said()) === '保存しました。', '保存しました。');
  assert.deepEqual(await acts(), ['一覧に戻る', '保存する']);
  await page.keyboard.type('d');
  assert.deepEqual([await said(), await acts()], ['', ['キャンセル', '保存する']], '保存した後に変えた');
  await app.click('.cs-dialog .btn.primary');
  await app.click('#cs-step-0');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('efg');
  await until(async () => /まだ保存していません/.test(await said()), '保存の間に打った時');
  await page.keyboard.type('h');
  assert.deepEqual(await app.evaluate(() => [window.__area === document.activeElement, window.__area.value]), [true, '直す0abcdefgh'], '欄を作り直さず、1 字も失わない');
  await app.focus('.cs-dialog .btn.primary');
  await page.keyboard.press('Enter');
  await app.waitForSelector('.cs-list');
  assert.deepEqual(await app.evaluate(async () => [document.activeElement.tagName, (await window.storageAPI.knowledgeGet('claude_shortcuts')).entries[0].steps]), ['LI', ['直す0abcdefgh']], '入力先は、保存した指示の行');
  for (const key of ['Enter', 'Space']) await page.keyboard.press(key);
  assert.equal(await app.evaluate(() => !!document.querySelector('.cs-list')), true, '続けて押しても、窓は閉じず、開き直さない');
  // 閉じた後
  await app.focus('.cs-dialog .btn.primary');
  await page.keyboard.press('Enter');
  for (const key of ['Enter', 'Space']) { await page.keyboard.press(key); await wait(60); }
  assert.deepEqual(await app.evaluate(() => [document.querySelectorAll('.modal-overlay').length, document.activeElement === document.body]), [0, true], '閉じた後の Enter・Space で開き直さない');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.equal(await app.evaluate(() => document.activeElement.textContent), '登録・編集…', 'Tab の続きの位置は、開いたボタン');
});
winTest('登録した指示: 指示を足し、順番を変え、外しても、打った欄を作り直さない。文字の控えも残る。窓を閉じると控えを消す', {}, async ({ app, page }) => {
  await panel(app);
  await app.click('.cs-edit');
  await app.waitForSelector('#cs-step-0');
  assert.equal(await app.evaluate(() => document.activeElement.id), 'cs-title', '読み込みの後に、入力先を移さない');
  const kept = () => app.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('clm.draft.')).flatMap((k) => Object.values(JSON.parse(localStorage.getItem(k)).entries).map((e) => `${e.place}: ${e.text}`)));
  await app.click('#cs-name');
  await page.keyboard.type('namae');
  await app.click('#cs-step-0');
  await page.keyboard.type('hitotsume');
  await app.evaluate(() => { window.__one = document.getElementById('cs-step-0'); });
  await app.click('.cs-more .btn');
  await page.keyboard.type('futatsume');
  await app.click('.cs-form button:has-text("上へ移動"):not([disabled])');
  await app.click('.cs-more .btn');
  await page.keyboard.type('mittsume');
  assert.deepEqual(await app.evaluate(() => [...document.querySelectorAll('.cs-dialog textarea')].map((x) => [x.id, x.value])), [['cs-step-0', 'futatsume'], ['cs-step-1', 'hitotsume'], ['cs-step-2', 'mittsume']]);
  assert.equal(await app.evaluate(() => window.__one === document.getElementById('cs-step-1')), true);
  await app.evaluate(() => window.__clmApp.store.commit((s) => { s.checklists[0].title = '別の題'; })); // 保存が済むと、なくなった欄の控えが消える
  await wait(900);
  assert.deepEqual((await kept()).map((x) => x.replace(/^.*の「(.+?)」: /, '$1: ')).sort(), ['ボタンの名前: namae', '指示 1: futatsume', '指示 2: hitotsume', '指示 3: mittsume'].sort(), JSON.stringify(await kept()));
  await app.click('.cs-form button:has-text("外す") >> nth=2');
  await app.click('.cs-dialog .btn:has-text("キャンセル")');
  await app.evaluate(() => window.__clmApp.store.commit((s) => { s.checklists[0].title = '元の題'; }));
  await until(async () => !(await kept()).length, '控えを消す');
});
winTest('登録した指示: 削除と並べ替えの後に続けて押した Enter で、次の指示を消さない', {}, async ({ app, page }) => {
  await panel(app);
  await keepShortcuts(app, 3);
  await app.click('.cs-edit');
  await app.waitForSelector('.cs-list');
  const now = () => app.evaluate(() => [[...document.querySelectorAll('.cs-list b')].map((x) => x.textContent).join(), document.activeElement.tagName, document.activeElement.textContent.slice(0, 5)]);
  await app.focus('.cs-list button:has-text("下へ移動")');
  await page.keyboard.press('Enter');
  await wait(200);
  assert.deepEqual(await now(), ['指示1,指示0,指示2', 'BUTTON', '下へ移動'], '続けて動かせるように、同じボタンに戻す');
  await page.keyboard.press('Enter');
  await wait(200);
  assert.deepEqual(await now(), ['指示1,指示2,指示0', 'LI', '指示0直す'], '動かせなくなると、行へ移る');
  await app.focus('.cs-list button:has-text("削除")');
  await page.keyboard.press('Enter');
  await app.focus('.cs-list .btn.danger');
  await page.keyboard.press('Enter');
  await wait(200);
  assert.deepEqual(await now(), ['指示2,指示0', 'LI', '指示2直す']);
  for (const key of ['Enter', 'Space', 'Enter']) { await page.keyboard.press(key); await wait(100); }
  assert.deepEqual(await now(), ['指示2,指示0', 'LI', '指示2直す']);
});
winTest('手本の手順書: 検索の欄で Enter を押し続けても、登録は 1 冊だけ。保存の間に打った字は消えない。外した後の Enter で、次の手本を外さない', {}, async ({ app, page }) => {
  await app.evaluate(() => window.__clmApp.store.commit((s) => { const [one] = s.checklists; for (const n of [1, 2]) s.checklists.push(Object.assign(JSON.parse(JSON.stringify(one)), { id: `m${n}`, title: `見本${n}` })); }));
  await askExample(app);
  await app.click('.cp-gate .btn:has-text("手本を選ぶ")');
  await until(() => app.evaluate(() => !document.getElementById('cx-query').disabled), '読み込み');
  assert.equal(await app.evaluate(() => document.activeElement.id), 'cx-title', '読み込みの後に、入力先を移さない');
  const now = () => app.evaluate(() => [document.querySelectorAll('.cx-list li').length, document.activeElement.id || document.activeElement.tagName, document.getElementById('cx-query').value]);
  await app.click('#cx-query');
  await page.keyboard.type('見本1');
  for (let i = 0; i < 15; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
  await page.keyboard.up('Enter');
  await until(async () => (await now())[0] === 1, '登録');
  await page.keyboard.type('見本');
  await wait(100);
  assert.deepEqual(await now(), [1, 'cx-query', '見本'], '登録し終えた語は消し、続けて打てる');
  for (let i = 0; i < 15; i += 1) { await page.keyboard.down('Enter'); await wait(20); }
  await page.keyboard.up('Enter');
  await until(async () => (await now())[0] === 2, '2 冊目');
  await slowSave(app);
  await page.keyboard.type('月次');
  await page.keyboard.press('Enter');
  await wait(100);
  await page.keyboard.type('X'); // 保存の間に打つ
  await until(async () => (await now())[0] === 3, '3 冊目');
  await page.keyboard.type('Y');
  assert.deepEqual(await now(), [3, 'cx-query', '月次XY'], '保存の間に打った字がある時は、語を消さない');
  await app.focus('.cx-list button');
  await page.keyboard.press('Enter');
  await until(async () => (await now())[0] === 2, '外す');
  for (const key of ['Enter', 'Space', 'Enter']) { await page.keyboard.press(key); await wait(100); }
  assert.deepEqual((await now()).slice(0, 2), [2, 'LI']);
});
winTest('手本の確かめと、書きかけの知らせが消えても、打っている［指示内容］の欄は動かない。欄を離れてから、場所を詰める', {}, async ({ app, page }) => {
  await askExample(app);
  const at = () => app.evaluate(() => { const r = document.getElementById('cp-instr').getBoundingClientRect(); const g = document.querySelector('.cp-gate'); return [Math.round(r.top), g.hidden, g.style.visibility]; });
  await app.click('#cp-instr');
  await page.keyboard.press('Control+Home');
  const [top, , ] = await at();
  assert.deepEqual((await at()).slice(1), [false, '']);
  await page.keyboard.press('Delete');
  await page.keyboard.type('abc');
  await wait(500);
  assert.deepEqual(await at(), [top, false, 'hidden'], '指示が変わったため、見えなくする。欄は動かない');
  await app.evaluate(() => document.activeElement.blur());
  await until(async () => (await at())[1], '場所を詰める');
  assert.deepEqual((await at()).slice(1), [true, '']);
});

// ---- 通知と、［止める］の場所 ----
winTest('消えない通知は 2 件までを表示し、残りをまとめる。打っているメモに重ならない', {}, async ({ app, page, ids }) => {
  const note = `#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`;
  const look = () => app.evaluate((q) => {
    const h = document.getElementById('toast-host');
    const [a, b] = [h, document.querySelector(q)].map((x) => x.getBoundingClientRect());
    const more = h.querySelector('.toast-more');
    return { shown: [...h.querySelectorAll('.is-kept .toast-text')].filter((x) => x.offsetWidth).map((x) => x.textContent), more: more && more.offsetWidth ? more.textContent : '', over: a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top,
      buttons: [...document.querySelectorAll('#app button, #app input, #app textarea, #cp-panel button')].filter((x) => { const r = x.getBoundingClientRect(); const e = r.width && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return e && e.closest('#toast-host'); }).map((x) => x.textContent),
      gap: Math.round(window.innerHeight - a.bottom), inView: a.top >= 0 && a.left >= 0 && a.bottom <= window.innerHeight && a.right <= window.innerWidth };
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
    assert.deepEqual([got.over, got.inView, got.gap], [false, true, 16], `${width}×${height} 指示欄 ${open}: ${JSON.stringify(got)}`);
    if (got.shown.length) assert.deepEqual([got.shown.map((x) => x.slice(0, 5)), got.more], [['知らせ 2', '知らせ 3'], 'ほか 2 件を表示']); else assert.deepEqual([got.more, got.buttons], ['通知 4 件を表示', []], `${width}×${height}: ボタンにも欄にも重ならない`);
    await page.keyboard.type('b');
    assert.equal(await app.evaluate((q) => document.activeElement === document.querySelector(q), note), true, '入力先は動かない');
    await app.click('.toast-more');
    assert.equal((await look()).shown.length, 4, '押すと、すべて表示する');
    await app.click(note);
    await wait(80);
    assert.ok((await look()).shown.length <= 2, '欄へ戻ると、またまとめる');
    await app.click('.toast-more');
    await page.keyboard.type('c');
    await page.mouse.move(2, 2);
    await page.keyboard.type('d');
    await wait(80);
    assert.equal((await look()).over, false, 'すべて表示したまま打ち始めても、打っているメモに重ならない');
    await app.click(note);
    await app.evaluate(() => document.activeElement.blur());
    await wait(80);
    for (let i = 3; i >= 0; i -= 1) {
      await app.evaluate(() => [...document.querySelectorAll('#toast-host .is-kept')].pop().querySelectorAll('button')[1].click());
      await wait(50);
      const [text, shown] = await app.evaluate(() => [document.querySelector('.toast-more')?.textContent || '', [...document.querySelectorAll('#toast-host > .is-kept')].filter((x) => x.offsetWidth).length]);
      assert.equal(text, i && !shown ? `通知 ${i} 件を表示` : i > 2 ? `ほか ${i - 2} 件を表示` : '', '隠れている時も、件数を誤らない');
    }
    await wait(50);
    assert.deepEqual(await app.evaluate(() => [document.querySelectorAll('#toast-host > *').length, window.__ran.sort()]), [0, ['0:false', '1:false', '2:false', '3:false']]);
  }
});
// 画面のボタンに重なる時は、［通知 N 件を表示］の形にする。2 件でも同じ（1件表示）。
// 全件表示では、手順のボタンに重なっても通知を小さくしない。隠れたボタンは、画面を送ると押せる（docs/spec-split-view.md 2.7）
for (const [width, height] of [[1024, 768], [1000, 700], [1024, 650], [1100, 768], [1200, 768], [1200, 1000], [1280, 768], [1366, 768], [1920, 1080]]) {
  winTest(`消えない通知は、画面のボタンに重ならない（${width}×${height}）`, {}, async ({ app, page }) => {
    await page.setViewportSize({ width, height });
    await app.click('[data-action="view-one"]');
    await app.click('#app [data-action="edit-note"]');
    for (const [open, text] of [[true, '録画の画像を取り込めます。続きは、ボタンを押すと表示します。'], [false, '録画の画像を取り込めます。続きは、ボタンを押すと表示します。'], [true, 'ファイルができました。']]) {
      await app.evaluate((o) => { window.__clmClaudePanel.setOpen(o); document.activeElement.blur(); }, open);
      for (const n of [1, 2, 3]) {
        await app.evaluate(([i, x]) => window.__clmApp.showToast(`知らせ ${i}。${x}`, { keep: true, action: { label: '保存する', run() {} } }), [n, text]);
        await wait(350); // せり上がりが終わるまで待ち、止まった位置を調べる
        const got = await app.evaluate(() => {
          const h = document.getElementById('toast-host');
          const seen = [...h.children].filter((x) => x.offsetWidth).map((x) => x.getBoundingClientRect());
          const hit = (r) => seen.some((a) => a.left < r.right && a.right > r.left && a.top < r.bottom && a.bottom > r.top);
          const visible = (x, r) => { const e = document.elementsFromPoint(Math.min(r.right - 1, Math.max(r.left, r.left + r.width / 2)), r.top + r.height / 2).find((y) => !h.contains(y)); return e && (x === e || x.contains(e)); };
          return { covered: [...document.querySelectorAll('button')].filter((x) => !h.contains(x)).filter((x) => { const r = x.getBoundingClientRect(); return r.width && hit(r) && visible(x, r); }).map((x) => x.textContent.trim()), text: [...h.children].filter((x) => x.offsetWidth).map((x) => x.textContent.slice(0, 12)), inside: seen.every((r) => r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight), gap: Math.round(window.innerHeight - h.getBoundingClientRect().bottom) };
        });
        if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/toast-${width}-${open ? 'open' : 'closed'}-${n}.png` });
        assert.deepEqual([got.covered, got.inside, got.gap], [[], true, 16], `指示欄 ${open} ${n} 件: ${JSON.stringify(got)}`);
        if (got.text.length === 1 && got.text[0].startsWith('通知')) {
          assert.equal(got.text[0], `通知 ${n} 件を表示`);
          await app.click('.toast-more');
          assert.equal(await app.evaluate(() => [...document.querySelectorAll('#toast-host > .is-kept')].filter((x) => x.offsetWidth).length), n, '押すと、すべて表示する');
          assert.equal(await app.evaluate(() => document.querySelector('.toast-more').textContent), 'まとめて表示');
          await app.click('.toast-more');
          await app.evaluate(() => document.activeElement.blur());
          await page.mouse.move(2, 2);
        }
      }
      await app.evaluate(() => document.querySelectorAll('#toast-host > .is-kept').forEach((x) => x.remove()));
      await wait(60);
    }
  });
}
winTest('全件表示: 消えない通知は、手順のボタンに重なっても小さくしない。いちばん下まで送ると、最後のボタンが通知の上に出る', {}, async ({ app, page }) => {
  for (const [width, height] of [[1024, 650], [1366, 768], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await app.evaluate(() => { document.activeElement.blur(); for (const i of [1, 2]) window.__clmApp.showToast(`録画が終わりました ${i}。`, { keep: true, action: { label: '取り込む', run() {} } }); window.scrollTo(0, 1e6); });
    await wait(400);
    const got = await app.evaluate(() => {
      const shown = [...document.querySelectorAll('#toast-host > .is-kept')].filter((x) => x.offsetWidth).map((x) => x.getBoundingClientRect().top);
      return { n: shown.length, clear: document.querySelector('.sec-add-tail').getBoundingClientRect().bottom <= Math.min(...shown) };
    });
    assert.deepEqual(got, { n: 2, clear: true }, `${width}×${height}`);
    await app.evaluate(() => document.querySelectorAll('#toast-host > .is-kept').forEach((x) => x.remove()));
  }
});
// 通知のボタンをマウスで押しても、打っている欄から入力先を移さない。変換中も同じ
winTest('通知のボタンを、欄で打っている途中と変換中にマウスで押しても、続けて打てる。キーボードでは、ボタンへ移って押せる', {}, async (s) => {
  const { app, page, ids } = s;
  const cdp = await page.context().newCDPSession(page);
  const shown = (id) => app.evaluate((x) => { const A = window.__clmApp; A.showStep(A.currentChecklist().id, x); }, id);
  const steps = () => app.evaluate(() => window.__clmApp.currentChecklist().sections.flatMap((x) => x.items).length);
  const all = await steps();
  let used = 0;
  for (const field of ['[data-action="edit-note"]', '.rb-body']) {
    const q = `#app .item[data-item="${ids[0]}"] ${field}`;
    const value = () => app.evaluate((x) => { const e = document.querySelector(x); return e.value === undefined ? e.textContent : e.value; }, q);
    for (const composing of [false, true]) for (const label of ['を表示', '閉じる', '元に戻す', '開く']) {
      await app.evaluate(() => { document.activeElement.blur(); document.querySelectorAll('#toast-host > *').forEach((x) => x.remove()); window.__opened = 0; });
      if (label === '元に戻す') {
        await shown(ids[1]);
        await app.evaluate(() => document.querySelector('#app .item.is-open [data-action="delete-item"]').click());
        assert.equal(await steps(), all - 1);
      } else {
        await app.evaluate((n) => { for (let i = 0; i < n; i++) window.__clmApp.showToast(`知らせ ${i}`, { keep: true, action: { label: '開く', run() { window.__opened += 1; } } }); }, label === 'を表示' ? 4 : 1);
      }
      await shown(ids[0]);
      await app.click(q);
      await page.keyboard.press('Control+End');
      const was = await value();
      await page.keyboard.type('abc');
      if (composing) await cdp.send('Input.imeSetComposition', { text: 'へんかん', selectionStart: 4, selectionEnd: 4 });
      await wait(350);
      const name = `${field} ${composing ? '変換中' : '打鍵'} ${label}`;
      const at = await app.evaluate((t) => { const b = [...document.querySelectorAll('#toast-host button')].find((x) => x.textContent.includes(t) && x.offsetWidth); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, label);
      if (!at) { if (composing) await cdp.send('Input.insertText', { text: '変換' }); continue; } // 狭くて［通知 N 件を表示］の形の時は、そのボタンだけを試す
      used += 1;
      await page.mouse.click(...at);
      if (label === '開く') { // 別の画面や窓を開くボタンは、欄を確定してから動く
        await until(() => app.evaluate(() => window.__opened === 1), name);
        assert.ok((await value()).startsWith(`${was}abc`), name);
        continue;
      }
      assert.equal(await app.evaluate((x) => document.activeElement === document.querySelector(x), q), true, `${name}: 入力先は動かない`);
      if (composing) { assert.equal(await app.evaluate(() => window.CLMInput.composing()), true, `${name}: 変換は続く`); await cdp.send('Input.insertText', { text: '変換' }); }
      await page.keyboard.type('def');
      assert.equal(await value(), `${was}abc${composing ? '変換' : ''}def`, name);
      if (label === '元に戻す') assert.equal(await steps(), all, `${name}: 手順が戻る`);
    }
  }
  assert.ok(used >= 14, `押した回数 ${used}`);
  // 打った字を失う［元に戻す］は、行わずに知らせる。欄がなくなる手順（複製した手順）の欄で打っている時
  await app.evaluate(() => { document.activeElement.blur(); document.querySelectorAll('#toast-host > *').forEach((x) => x.remove()); });
  await shown(ids[0]);
  await app.evaluate(() => document.querySelector('#app .item.is-open [data-action="duplicate-item"]').click());
  const copy = '#app .item.is-open [data-action="edit-note"]';
  assert.notEqual(await app.evaluate(() => document.querySelector('#app .item.is-open').dataset.item), ids[0]);
  await app.click(copy);
  await page.keyboard.press('Control+End');
  await page.keyboard.type('xyz');
  await wait(350);
  const undo = await app.evaluate(() => { const b = [...document.querySelectorAll('#toast-host button')].find((x) => x.textContent === '元に戻す' && x.offsetWidth); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  assert.ok(undo, '複製の通知');
  await page.mouse.click(...undo);
  await page.keyboard.type('w');
  assert.equal(await steps(), all + 1, '元に戻さない');
  assert.match(await app.evaluate((x) => document.querySelector(x).value, copy), /xyzw$/);
  assert.match(await app.evaluate(() => document.getElementById('toast-host').textContent), /入力している欄がなくなるため、元に戻していません。/);
  // キーボード: Tab で移って Enter で押せる
  await app.evaluate(() => { document.activeElement.blur(); document.querySelectorAll('#toast-host > *').forEach((x) => x.remove()); window.__opened = 0; window.__clmApp.showToast('知らせ', { keep: true, action: { label: '開く', run() { window.__opened += 1; } } }); });
  await app.evaluate(() => document.querySelector('#toast-host .toast-action').focus());
  await page.keyboard.press('Enter');
  assert.equal(await app.evaluate(() => window.__opened), 1);
});
winTest('置換の窓を開いても、消えない通知は消えない', {}, async ({ app }) => {
  await app.evaluate(() => { window.__clmApp.whenAsked('知らせ', '保存する'); window.__clmApp.showToast('すぐ消える'); });
  await app.evaluate(() => { document.activeElement.blur(); });
  await app.evaluate(() => window.__clmApp.showToast('残る', { keep: true }));
  await app.click('#topbar [data-action="replace"]');
  assert.deepEqual(await app.evaluate(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent)), ['残る閉じる']);
});
// 処理が終わった後の［止める］の場所: 押せる物も欄もないこと、押した後もキーと字がそのまま使えること
for (const [width, height] of [[1366, 768], [1024, 650], [1366, 650], [1280, 720], [1920, 1080]]) {
  winTest(`［止める］があった場所には、処理が終わった後に、押せる物も欄もない。押した後も、キーと字がそのまま使える（${width}×${height}）`, {}, async ({ app, page, ids }) => {
    await page.setViewportSize({ width, height });
    await panel(app);
    for (const draft of ['', 'つぎのしじ', 'つぎのしじ'.repeat(30)]) {
      await send(app, [lines({ op: 'updateStep', stepId: ids[1], note: `z${draft.length}` }, DONE)], 900);
      await app.click('#cp-instr');
      if (draft) await page.keyboard.insertText(draft);
      const box = await app.evaluate(() => { const r = document.querySelector('.cp-status .btn').getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; });
      assert.ok(box[2] - box[0] > 30 && box[3] <= height, `［止める］が見える: ${box}`);
      await page.mouse.move((box[0] + box[2]) / 2, (box[1] + box[3]) / 2);
      await idle(app);
      const under = await app.evaluate(([x0, y0, x1, y1]) => { const out = new Set(); for (let x = x0 + 1; x < x1; x += 6) for (let y = y0 + 1; y < y1; y += 4) { const e = document.elementFromPoint(x, y).closest('button, input, textarea, select, label, a'); if (e) out.add(e.outerHTML.slice(0, 80)); } return [...out]; }, box);
      assert.deepEqual(under, [], `下書き ${draft.length} 字`);
      await page.mouse.down();
      await page.mouse.up();
      const checked = () => app.evaluate(() => document.getElementById('cp-revise-mode').checked);
      const was = await checked();
      await app.focus('#cp-revise-mode');
      await page.keyboard.press('Space');
      assert.equal(await checked(), !was, '押した後すぐに、キーでチェックを切り替えられる');
      await app.click('#cp-instr');
      await page.keyboard.press('Control+End');
      await page.keyboard.type('abc');
      assert.equal(await app.evaluate(() => document.getElementById('cp-instr').value), `${draft}abc`);
    }
  });
}
winTest('窓が閉じた直後に、窓のボタンがあった場所の欄を押して打っても、字を失わない', {}, async ({ app, page, ids }) => {
  const note = `#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`;
  for (const [width, height] of [[1366, 768], [1024, 650], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    for (const how of ['確認の窓', '読み込みの窓']) {
      const at = await app.evaluate((q) => { const r = document.querySelector(q).getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; }, note);
      await app.evaluate((h) => { if (h === '確認の窓') window.__test__.appDialog({ message: '確認' }); else window.__test__.openImportWizard({ load: () => new Promise((done, fail) => { window.__end = fail; }), loadErrorMessage: 'x' }); }, how);
      await app.evaluate(([x, y]) => { const b = document.querySelector('.modal-overlay button'); b.style.cssText = `position:fixed;left:${x - 10}px;top:${y - 10}px`; }, at); // 欄と重なる所にボタンがあった時
      if (how === '確認の窓') await page.mouse.click(...at); else await app.evaluate(() => { document.querySelector('.modal-overlay').remove(); });
      await page.mouse.click(...at);
      await page.keyboard.press('Control+End');
      const was = await app.evaluate((q) => document.querySelector(q).value, note);
      await page.keyboard.type('abc');
      assert.equal(await app.evaluate((q) => document.querySelector(q).value, note), `${was}abc`, `${how} ${width}×${height}`);
      await app.evaluate(() => document.activeElement.blur());
    }
  }
});

// ---- 窓を閉じた後 ----
const count = (app) => app.evaluate(() => window.__clmApp.currentChecklist().sections.reduce((n, x) => n + x.items.length, 0));
for (const [name, button] of [['元に戻す', '#topbar [data-action="undo"]'], ['手順を複製', '#app .item.is-open [data-action="duplicate-item"]'], ['画像インポート', '#topbar [data-action="import-rec"]']]) for (const key of ['Enter', 'Space']) {
  winTest(`取り込みが終わって窓が閉じた後の ${key} は、前に使っていたボタン（${name}）を押さない`, { desktop: true }, async ({ app, page }) => {
    await app.click('#app .item.is-open [data-action="duplicate-item"]');
    await app.focus(button);
    await app.evaluate(() => window.__test__.openImportWizard(window.__test__.makeSessionSource('D')));
    await app.waitForSelector('[data-iw-import]');
    await app.focus('[data-iw-import]');
    await page.keyboard.press(key);
    await until(() => app.evaluate(() => !document.querySelector('.modal-overlay')), '取り込み');
    const n = await count(app);
    for (let i = 0; i < 3; i += 1) { await page.keyboard.press(key); await wait(60); }
    assert.deepEqual([await count(app), await app.evaluate(() => [document.querySelectorAll('.modal-overlay').length, document.activeElement === document.body])], [n, [0, true]]);
    if (name === '手順を複製') return; // 取り込みで、手順詳細が描き直される
    // 取り込みの後に一覧を送っても、Tab の続きの位置は、前に使っていたボタンにある
    const next = await app.evaluate((q) => { const all = [...document.querySelectorAll('button, input, a[href]')].filter((x) => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length); return all[all.indexOf(document.querySelector(q)) + 1].outerHTML.slice(0, 90); }, button);
    await page.keyboard.press('Tab');
    assert.equal(await app.evaluate(() => document.activeElement.outerHTML.slice(0, 90)), next);
  });
}
winTest('窓を続けて取り込んでも、前の通知が［取り込む］に重ならない', { desktop: true }, async ({ app, page }) => {
  for (const [width, height] of [[1366, 768], [1024, 650], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    for (let i = 0; i < 2; i += 1) {
      await app.evaluate(() => { window.__clmApp.showToast('3件の手順を取り込みました（Ctrl+Z で取り消せます）。'); window.__test__.openImportWizard(window.__test__.makeSessionSource('D')); });
      await app.waitForSelector('[data-iw-import]');
      await wait(60);
      const hidden = await app.evaluate(() => [...document.querySelectorAll('.modal-overlay button, .modal-overlay textarea, .modal-overlay input')].filter((b) => { const r = b.getBoundingClientRect(); const e = r.width && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return e && e.closest('#toast-host'); }).map((b) => b.textContent));
      assert.deepEqual(hidden, [], `${width}×${height}`);
      await app.click('[data-iw-import]', { timeout: 2000 });
      await until(() => app.evaluate(() => !document.querySelector('.modal-overlay')), '取り込み');
    }
  }
});
test('パソコンのファイルを使う許可の窓: 入力先が窓の中にあり、Tab で外へ出ない。［許可する］を押した後も、窓の中に残る', async (t) => {
  started = started || H.launch();
  const { browser, reason } = await started;
  if (!browser) { t.skip(reason); return; }
  const desk = `(() => { const use = window.claude.use; window.__asked = 0; window.claude.use = async (n) => (n === 'desktop' ? { fs: {}, app: {}, permissions: {
    state: async () => 'prompt', request: () => { window.__asked += 1; return new Promise((done, fail) => { window.__deny = () => fail(new Error('試験')); }); } } } : use(n)); })();`;
  const during = async (page) => {
    await page.waitForSelector('.artifact-access-box');
    const inside = () => page.evaluate(() => !!document.activeElement.closest('.artifact-access-overlay'));
    for (const key of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) { assert.equal(await inside(), true, key); await page.keyboard.press(key); }
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('Shift');
    assert.equal(await inside(), true);
    await page.focus('.artifact-access-box .btn.primary');
    await page.keyboard.press('Enter');
    assert.equal(await inside(), true, '確かめている間');
    await page.keyboard.press('Tab');
    assert.equal(await inside(), true);
    await page.evaluate(() => window.__deny());
    await page.waitForFunction(() => !document.querySelector('.artifact-access-box .btn').disabled);
    await page.keyboard.press('Tab');
    assert.deepEqual([await inside(), await page.evaluate(() => [document.activeElement.textContent, window.__asked])], [true, ['許可する', 1]]);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
  };
  const s = await H.openApp(browser, { during, edit: (x, f) => (f === 'index.html' ? x.replace('</head>', () => `<script>${desk}</script></head>`) : x) });
  try { assert.deepEqual(s.errors, []); assert.equal(await s.app.evaluate(() => document.querySelectorAll('.artifact-access-overlay').length), 0); } finally { await s.close(); }
});
// 戻す処理は watchCovers にある。窓の側の片付け（asideToasts）を変えた時に、処理の入口が消えたままにならないようにする
for (const name of ['置換', '画像の取り込み', '画像の範囲']) winTest(`押すまで消えない通知は、窓を開いている間だけ隠し、閉じると、また表示する: ${name}`, WINDOWS[name], async (s) => {
  const { app, page } = s;
  const w = WINDOWS[name];
  if (w.prep) await w.prep(s);
  await app.evaluate(() => { window.__clmApp.showToast('続きがあります。', { keep: true, action: { label: '開く', run() {} } }); });
  const shown = () => app.evaluate(() => [...document.querySelectorAll('#toast-host > .is-kept')].map((x) => getComputedStyle(x).display !== 'none'));
  const covered = () => app.evaluate((kind) => [...document.querySelectorAll('.modal-overlay')].some((x) => x.querySelector(kind)), w.kind);
  if (name !== '画像の取り込み') assert.deepEqual(await shown(), [true]); // この窓だけは、前の窓から続けて開く
  await app.click(await w.open(s));
  await until(covered, '窓を開く');
  await wait(150);
  assert.deepEqual(await shown(), [false], '窓を開いている間');
  if (name === '画像の取り込み') await app.click('.modal-actions button:has-text("キャンセル")'); // Esc では閉じない窓
  else await page.keyboard.press('Escape');
  await until(() => app.evaluate(() => !document.querySelector('.modal-overlay')), '窓を閉じる');
  await wait(150);
  assert.deepEqual(await shown(), [true], '窓を閉じた後');
});
winTest('押した印と Tab の印は、時間がたっても・画面が混んでいても残らない。プログラムが移した欄を、利用者の欄に数えない', {}, async ({ app, page, ids }) => {
  const Q = (id) => `#app .item[data-item="${id}"] [data-action="edit-note"]`;
  const owned = () => app.evaluate(() => window.CLMInput.owned());
  const back = (q) => app.evaluate((x) => { document.activeElement.blur(); document.querySelector(x).focus(); return window.CLMInput.owned(); }, q); // プログラムが、同じ欄へ移す
  await app.click(Q(ids[0]));
  assert.equal(await owned(), true);
  for (const press of [() => app.click(Q(ids[0]), { button: 'right' }), async () => { await app.focus(Q(ids[0])); await page.keyboard.press('Shift'); }]) {
    await press();
    await app.evaluate(() => { document.querySelector('.title-input').focus(); });
    await page.click('.title-input'); // ほかの欄を使う
    assert.equal(await owned(), true);
    assert.equal(await back(Q(ids[0])), false);
  }
  // Tab を押したまま、時計が遅れている時
  await app.evaluate(() => { document.activeElement.blur(); const real = window.setTimeout; window.setTimeout = (f, ms, ...a) => real(f, (ms || 0) + 3000, ...a); });
  await page.click('.title-input');
  await page.keyboard.press('Tab');
  assert.equal(await back(Q(ids[0])), false);
});
winTest('窓を閉じた後の Tab で移った欄は、利用者が使っている欄に数える', {}, async ({ app, page, ids }) => {
  await app.evaluate(() => { const b = document.createElement('button'); b.id = 'b0'; b.textContent = '開く'; const i = document.createElement('input'); i.id = 'i0'; document.body.prepend(b, i); window.CLMInput.backTo(b); });
  assert.equal(await app.evaluate(() => document.activeElement === document.body), true);
  await page.keyboard.press('Tab');
  assert.deepEqual(await app.evaluate(() => [document.activeElement.id, window.CLMInput.owned()]), ['i0', true]);
  assert.ok(ids.length);
});
