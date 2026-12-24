'use strict';
// 画面の一番上の案内（.app-notice-bar）が、利用者の打っている欄を動かさないことと、ツールの段の右端のボタンが切れないことの試験（docs/spec-v1.3.0.md）。
// 本物のキーで打ちながら、欄の位置と、入った字を確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { buildRecorder } = require('../tools/build-artifact');
const H = require('./keyboard-harness');
const { until, wait } = H;

const HOME = 'C:\\Users\\u';
const USUAL = `${HOME}\\AppData\\Roaming\\CheckListMaker\\data`;
const REAL = 'D:\\Prof\\Roaming\\CheckListMaker\\data';
// インストールした Windows の Claude 版。ファイルは画面のメモリに置く。録画のプログラムは、渡された処理（window.__rec）だけを受け取る
const DESKTOP = `(() => {
  const files = new Map([['${`${USUAL}\\checklists.json`.replace(/\\/g, '\\\\')}', '{"checklists":[]}'], ['${`${REAL}\\checklists.json`.replace(/\\/g, '\\\\')}', '{"checklists":[]}']]);
  const none = () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); };
  const fs = { exists: async (p) => files.has(p), readFile: async (p) => (files.has(p) ? files.get(p) : none()), writeFile: async (p, d) => { files.set(p, d); }, mkdir: async () => {}, readdir: async (dir) => [...files.keys()].filter((p) => p.startsWith(dir + '\\\\') && !p.slice(dir.length + 1).includes('\\\\')).map((p) => p.slice(dir.length + 1)), rm: async (p) => { files.delete(p); },
    rename: async (a, b) => { if (!files.has(a)) none(); files.set(b, files.get(a)); files.delete(a); }, stat: async (p) => (files.has(p) ? { mtimeMs: 1, size: files.get(p).length } : none()) };
  const desktop = { fs, permissions: { state: async () => 'granted', request: async () => ({}) }, os: { platform: async () => 'win32', homedir: async () => '${HOME.replace(/\\/g, '\\\\')}' }, childProcess: { exec: async () => ({ stdout: '', stderr: '', code: 0 }) } };
  const use = window.claude.use;
  window.claude.use = async (n) => (n === 'desktop' ? desktop : use(n));
  let rec; Object.defineProperty(window, 'CLMRecorder', { configurable: true, get: () => rec, set: () => { rec = { create: (o) => { window.__rec = o; return { __active: () => false, __idle: async () => {} }; } }; } });
  window.CLMRecorder = {};
})();`;
// 組み立てた本物の recorder.js を使う版。起動するプログラムだけを偽物にする
async function withRecorder() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clm-recjs-')), 'recorder.js');
  await buildRecorder(out);
  const js = fs.readFileSync(out, 'utf8');
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  const desktop = DESKTOP.replace(/  let rec;[\s\S]*window\.CLMRecorder = \{\};\n/, `  window.__spawned = []; window.__files = files;
  desktop.childProcess.spawn = (file, args) => { const on = {}; window.__spawned.push({ at: performance.now(), args, say: (o) => on.data(JSON.stringify(o) + '\\n') });
    return { stdout: { on: (e, f) => { on.data = f; } }, stderr: { on() {} }, stdin: { write: async () => {} }, on() {}, kill: async () => {} }; };
`);
  return (src, name) => (name === 'index.html' && src.includes('window.__reply = []') ? src.replace('</head>', () => `<script>${desktop}</script><script>${js}</script></head>`) : src);
}
const installed = (src, name) => (name === 'index.html' && src.includes('window.__reply = []') ? src.replace('</head>', () => `<script>${DESKTOP}</script></head>`) : src);

let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });
const withApp = (name, options, fn) => test(name, async (t) => {
  if (typeof options === 'function') options = { edit: await options() };
  started = started || H.launch();
  const { browser, reason } = await started;
  if (!browser) { t.skip(reason); return; }
  const s = await H.openApp(browser, options);
  await s.app.evaluate(() => document.querySelectorAll('.app-notice-bar').forEach(window.CLMNotice.drop)); // 起動の時の案内は、ここでは使わない
  try { await fn(s); assert.deepEqual(s.errors, []); } finally { await s.close(); }
});
const NOTE = (ids) => `#app .item[data-item="${ids[0]}"] [data-action="edit-note"]`;
const top = (app, sel) => app.evaluate((q) => Math.round(document.querySelector(q).getBoundingClientRect().top), sel);
const bars = (app) => app.evaluate(() => [...document.querySelectorAll('.app-notice-bar')].map((x) => [x.parentElement.id || 'top', x.style.visibility || 'visible', x.querySelector('.app-notice-text').textContent]));
const shot = (page, name) => (process.env.SHOT_DIR ? page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }) : null);
// 欄に打つ → fn → 1.3 秒止める → 続けて打つ。字が失われず、欄が動かないことを確かめる
async function typeAround({ page, app }, sel, fn) {
  await app.click(sel);
  await app.evaluate((q) => { document.querySelector(q).value = ''; }, sel);
  await page.keyboard.type('mae');
  const before = await top(app, sel);
  await fn();
  await page.keyboard.type('naka');
  await wait(1300);
  await page.keyboard.type('ato');
  assert.equal(await top(app, sel), before, '打っている欄を動かさない');
  assert.equal(await app.evaluate((q) => document.querySelector(q).value, sel), 'maenakaato');
  assert.equal(await app.evaluate((q) => document.activeElement === document.querySelector(q), sel), true);
}
const leave = ({ app }) => app.click('.item.is-open .detail-no'); // 押しても何も起きない所（手順の番号）を押す

withApp('上の案内: デスクトップ版のデータの場所は、打っている間は出さず、欄を離れてから出す。欄から欄へ移っただけでは出さない', { edit: installed }, async (s) => {
  const { app, page, ids } = s;
  const note = NOTE(ids);
  await typeAround(s, note, () => app.evaluate(() => window.__rec.onAppData('D:\\Prof\\Roaming')));
  assert.deepEqual(await bars(app), []);
  await page.keyboard.press('Shift+Tab');
  await wait(500);
  assert.deepEqual(await bars(app), []);
  await leave(s);
  const [[at, , text]] = await until(async () => { const b = await bars(app); return b.length && b; }, '案内');
  assert.deepEqual([at, text], ['top', `デスクトップ版のデータは、別の場所にあります。開いても、今のデータは消えません。\n今開いているデータ: ${USUAL}\nデスクトップ版のデータ: ${REAL}`]);
  await shot(page, 'notice-place');
  // 押している途中では、画面を動かさない
  await app.evaluate(() => { const b = document.createElement('div'); b.className = 'app-notice-bar'; b.innerHTML = '<span class="app-notice-text">試験</span>'; window.__bar = b; });
  const undo = await app.evaluate(() => { const r = document.querySelector('#topbar .tb-back').getBoundingClientRect(); return [r.left + 5, r.top + 5]; });
  await page.mouse.move(...undo);
  await page.mouse.down();
  await app.evaluate(() => window.CLMNotice.show(window.__bar));
  await wait(500);
  assert.equal((await bars(app)).length, 1);
  await page.mouse.up();
  await until(async () => (await bars(app)).length === 2, '離した後の案内');
});

withApp('上の案内: 録画ガジェットの知らせは、打っている欄を動かさずに出し、表示した後は文を変えて、10 秒ほどで消す', { edit: installed }, async (s) => {
  const { app, page, ids } = s;
  const note = NOTE(ids);
  const PREP = '録画ガジェットを準備しているため、表示されるまで、文字を打たないでください（別の窓が一瞬手前に出ることがあります）。';
  const AFTER = '録画ガジェットの準備中に、別の窓が手前に出ました。その間に打った文字は、入っていないことがあります。';
  await typeAround(s, note, () => app.evaluate(() => window.__rec.onPreparing(true, true)));
  assert.deepEqual(await bars(app), [['notice-float', 'visible', PREP]]);
  assert.equal(await top(app, '#notice-float'), 0);
  await shot(page, 'notice-preparing');
  const from = Date.now();
  await typeAround(s, note, () => app.evaluate(() => { window.__rec.onPreparing(false); window.__rec.onShownWindow(); }));
  assert.deepEqual(await bars(app), [['notice-float', 'visible', AFTER]]);
  await until(async () => !(await bars(app)).length, '10 秒で消える');
  assert.ok(Date.now() - from > 8500 && Date.now() - from < 13500, `${Date.now() - from} ミリ秒`);
  // 上に出ている案内を、打っている間に消す時も、欄を動かさない。欄を離れると、場所も詰める
  await leave(s);
  await app.evaluate(() => window.__rec.onPreparing(true, false));
  assert.deepEqual(await bars(app), [['top', 'visible', '録画ガジェットを準備しています。']]);
  const open = await top(app, note);
  await typeAround(s, note, () => app.evaluate(() => window.__rec.onPreparing(false)));
  assert.equal((await bars(app))[0][1], 'hidden');
  await leave(s);
  await until(async () => !(await bars(app)).length, '欄を離れた後');
  assert.ok(await top(app, note) < open);
});

// ［キャプチャ撮影］を押した時に、ファイルの読み書きを待たずに、準備中の表示と起動の指示が済む（仕様 11.6）
withApp('上の案内: ［キャプチャ撮影］を押すと、すぐに準備中と表示して起動を始める。コンパイルから始める時だけ、数秒かかると表示する', withRecorder, async (s) => {
  const { app, page, ids } = s;
  await until(() => app.evaluate(() => !!window.recorderAPI), '録画の準備');
  for (const from of ['欄で打っていた時', '欄を離れていた時']) {
    if (from === '欄で打っていた時') await app.click(NOTE(ids)); else await leave(s);
    await app.evaluate(() => {
      window.__spawned.length = 0;
      window.__t = null;
      const b = document.querySelector('[data-action="record"]');
      b.addEventListener('click', () => { // 画面の処理の後に動く
        const from = performance.now();
        setTimeout(() => { window.__t = { bar: !!document.querySelector('.artifact-recorder-preparing'), spawned: window.__spawned.length }; });
        requestAnimationFrame(() => requestAnimationFrame(() => { window.__painted = Math.round(performance.now() - from); }));
      }, { once: true, capture: true });
    });
    await page.click('[data-action="record"]');
    assert.deepEqual(await until(() => app.evaluate(() => window.__painted != null && window.__t), '押した後'), { bar: true, spawned: 1 }, from);
    console.log(`  ${from}: 押してから、準備中と表示されるまで ${await app.evaluate(() => { const t = window.__painted; window.__painted = null; return t; })} ミリ秒`);
    const [[, shown, text]] = await bars(app);
    assert.deepEqual([shown, text], ['visible', '録画ガジェットを準備しています。']);
    await shot(page, 'notice-recorder');
    // 組み立てた物に入れたハッシュは、書き出す Recorder.cs の中身と合う
    await app.evaluate(() => window.__spawned[0].say({ ev: 'compile' }));
    await until(async () => /表示されるまで、数秒かかります。$/.test((await bars(app))[0][2]), 'コンパイルの表示');
    await shot(page, 'notice-recorder-compile');
    const [script, source] = await until(() => app.evaluate(() => { const cs = [...window.__files.keys()].find((x) => x.endsWith('claude-recorder\\Recorder.cs')); return cs && [window.__spawned[0].args.at(-1), window.__files.get(cs)]; }), 'ソースの書き出し');
    const key = /\$key = '([0-9A-F]{16})'/.exec(Buffer.from(script, 'base64').toString('utf16le'))[1];
    assert.equal(key, crypto.createHash('sha256').update(source).digest('hex').slice(0, 16).toUpperCase());
    await app.evaluate(() => { window.__files.clear(); window.__spawned[0].say({ ev: 'fatal', b64: '' }); });
    await until(async () => (await bars(app)).every((x) => !/準備/.test(x[2])), '準備中の表示が消える');
    await app.evaluate(() => document.querySelectorAll('.app-notice-bar').forEach(window.CLMNotice.drop));
  }
});

withApp('上の案内: 保存を止めた時は、打っている間も画面に重ねてすぐに出し、欄を離れてから一番上に入れる。検索欄で打っている時は、下に出す', { edit: installed }, async (s) => {
  const { app, page, ids } = s;
  const stop = () => app.evaluate(() => { window.storageAPI.save = async () => ({ ok: false, conflict: true }); window.__clmApp.store.commit((x) => { x.checklists[0].title += '。'; }); });
  await typeAround(s, NOTE(ids), stop);
  const [[at, , text]] = await until(async () => { const b = await bars(app); return b.length && b; }, '保存を止めた案内');
  assert.equal(at, 'notice-float');
  assert.match(text, /保存を止めました/);
  await shot(page, 'notice-conflict');
  await leave(s);
  await until(async () => (await bars(app))[0][0] === 'top', '一番上に入る');
  await app.evaluate(() => document.querySelectorAll('.app-notice-bar').forEach(window.CLMNotice.drop));
  await typeAround(s, '#tb-search', () => app.evaluate(() => window.__rec.notify('録画を続けられません。')));
  assert.equal(await app.evaluate(() => { const [f, b] = ['#tb-search', '#notice-float'].map((q) => document.querySelector(q).getBoundingClientRect()); return b.top > f.bottom && Math.round(b.bottom) === window.innerHeight; }), true, '検索欄を隠さない');
});

// 壊れたデータの知らせ（data-files.js）は起動の時に出るため、同じ処理を、打っている間に呼ぶ
const damaged = (src, name) => installed(name === 'index.html' ? src.replace(/^    showDataNotices\(\);$/m, () => '    window.__data = (text) => { dataNotices.push(text); showDataNotices(); };')
  : name === 'artifact-boot.js' ? src.replace('  function showDamaged(', () => '  window.__damaged = (x) => showDamaged(x);\n  function showDamaged(') : src, name);
withApp('上の案内: 壊れたデータと読めないデータの知らせも、打っている欄を動かさずに出し、打っている間に閉じても動かさない', { edit: damaged }, async (s) => {
  const { app, page, ids } = s;
  for (const [name, fn] of Object.entries({
    手順書のファイル: () => window.__data('手順書のデータのファイルが壊れていたため、読めた手順書 2 件を戻しました。\n壊れたファイルは、名前を変えて残しています: a'),
    登録内容のファイル: () => window.__damaged({ records: true, count: 3, kept: ['b'] }),
    データベースの手順書: () => window.__damaged({ lists: [{ id: 'x', title: '欠けた手順書', stamp: 's', rescued: { count: 0 } }], kept: {} }),
  })) {
    await typeAround(s, NOTE(ids), () => app.evaluate(fn));
    const [[at, seen, text]] = await bars(app);
    assert.deepEqual([at, seen], ['notice-float', 'visible'], name);
    assert.match(text, /壊れて|欠けて/);
    if (name === '手順書のファイル') await shot(page, 'notice-damaged');
    await leave(s);
    await until(async () => (await bars(app))[0][0] === 'top', '一番上に入る');
    await typeAround(s, NOTE(ids), () => app.evaluate(() => document.querySelector('.app-notice-bar .btn').click()));
    await leave(s);
    await until(async () => !(await bars(app)).length, '閉じる');
  }
});

// 壊した版: 守る仕組みを外すと、同じ確認が不合格になる
withApp('壊した版: 案内をすぐに入れると、打っている欄が動く', { edit: (src, f) => (f === 'index.html' ? installed(src.replace('const layout = () => { if (busy())', () => 'const layout = () => { if (false)'), f) : src) }, async (s) => {
  await assert.rejects(typeAround(s, NOTE(s.ids), () => s.app.evaluate(() => window.__rec.onPreparing(true, false))), /打っている欄を動かさない/);
});

for (const desktop of [false, true]) {
  withApp(`ツールの段: 幅 1000px の${desktop ? 'デスクトップ版' : 'Windows の Claude 版'}の窓で、右端のボタンが切れない`, desktop ? { desktop } : { edit: installed }, async ({ app, page }) => {
    for (const width of [1920, 1366, 1180, 1100, 1040, 1000, ...(desktop ? [] : [900, 640])]) {
      await page.setViewportSize({ width, height: 700 });
      await wait(120);
      const r = await app.evaluate((d) => {
        document.querySelectorAll('.topbar-tools [data-action="import-rec"], .topbar-tools [data-action="record"]').forEach((b) => { b.hidden = false; b.style.display = ''; }); // Windows の画面と同じにする
        const box = document.querySelector('.topbar-tools');
        const mark = document.querySelector('#tb-claude');
        if (!d && !mark.querySelector('.tb-wait')) mark.append(Object.assign(document.createElement('span'), { className: 'tb-wait', textContent: '選択待ち' }));
        const seen = [...box.querySelectorAll('.icon, .tb-wait')].filter((b) => b.offsetWidth).filter((b) => { const q = b.getBoundingClientRect(); return [q.left + 2, q.right - 2].some((x) => !b.contains(document.elementFromPoint(x, q.top + q.height / 2)) && !document.elementFromPoint(x, q.top + q.height / 2)?.closest('.tb-wait')); }).map((b) => b.textContent.trim());
        return { cut: seen, scroll: box.scrollWidth - box.clientWidth };
      }, desktop);
      if (width >= 1000) assert.deepEqual(r, { cut: [], scroll: 0 }, `幅 ${width}`);
      else { assert.ok(r.scroll > 0); assert.ok(!r.cut.some((x) => /Claudeに指示する|選択待ち/.test(x)), `幅 ${width}: ${r.cut}`); }
      if (width === 1000 || width === 640) await shot(page, `tools-${desktop ? 'desktop' : 'claude'}-${width}`);
    }
    if (desktop) return;
    // 横に送ると、右端のボタンの下に隠れていたボタンも押せる
    assert.equal(await app.evaluate(() => { const box = document.querySelector('.topbar-tools'); box.scrollLeft = 9999; const b = [...box.querySelectorAll('.tb-editor-main .icon')].pop(); return b.getBoundingClientRect().right <= document.querySelector('.tb-claude-box').getBoundingClientRect().left; }), true);
  });
}

// 打っている間に重ねる帯は、1 行目とボタンだけにし、ツールの段を隠さない。欄を離れたら、全文を上に出す
withApp('保存の帯: 打っている間は 1 行目とボタンだけを重ね、ツールのボタンを隠さない。欄を離れたら全文を出す', { edit: installed }, async ({ app, page, ids }) => {
  const size = (width, height) => (page.setViewport ? page.setViewport({ width, height }) : page.setViewportSize({ width, height }));
  const real = { conflict: { ok: false, conflict: true }, retry: { ok: false, error: 'ENOSPC: no space left on device, write' } };
  await app.evaluate(() => { window.storageAPI.save = async (j, o) => (o && o.force ? { ok: true } : window.__res); });
  for (const [w, h] of [[1366, 768], [1000, 700]]) {
    await size(w, h);
    for (const kind of ['conflict', 'retry']) {
      const cls = `.save-${kind}-bar`;
      await app.click(NOTE(ids));
      await page.keyboard.type('a');
      await app.evaluate((r) => { window.__res = r; window.__clmApp.store.commit((st) => { st.checklists[0].title += '。'; }); }, real[kind]);
      await until(() => app.evaluate((q) => !!document.querySelector(`#notice-float ${q}`), cls), '重ねた帯');
      await app.evaluate(() => window.__rec.onPreparing(true, true)); // 録画の準備の知らせも重なった時
      await page.keyboard.type('b');
      await wait(150);
      await shot(page, `float-${kind}-${w}-2`);
      await app.evaluate(() => window.__rec.onPreparing(false));
      await wait(150);
      await shot(page, `float-${kind}-${w}`);
      const hidden = await app.evaluate(() => [...document.querySelectorAll('#topbar button[data-action]')].filter((b) => b.offsetHeight && !b.closest('.topbar-brand-row')).filter((b) => { const r = b.getBoundingClientRect(); const t = document.elementFromPoint(r.left + r.width / 2, r.top + 3); return r.left > 0 && r.right < window.innerWidth && !b.disabled && !(t && b.contains(t)); }).map((b) => b.dataset.action));
      assert.deepEqual(hidden, [], `${kind} ${w}: 隠れるツール`);
      assert.equal(await app.evaluate(() => document.querySelector('#notice-float .app-notice-rest').offsetHeight), 0);
      await leave({ app });
      await until(() => app.evaluate((q) => !!document.querySelector(`body > ${q}`), cls), '上の帯');
      await wait(150);
      await shot(page, `dock-${kind}-${w}`);
      assert.ok(await app.evaluate((q) => document.querySelector(`body > ${q} .app-notice-rest`).offsetHeight, cls) > 0);
      await app.evaluate(() => { window.__res = { ok: true }; const b = [...document.querySelectorAll('.save-conflict-bar button')].find((x) => x.textContent === 'この画面の内容で上書きする'); if (b) b.click(); return window.__clmApp.store.flushPending(); });
      await until(() => app.evaluate(() => !document.querySelector('.save-conflict-bar, .save-retry-bar')), '終わり');
      assert.match(await app.evaluate(() => document.querySelector('.tb-saved').textContent), /^保存済み/);
    }
  }
});

withApp('上の案内 2 つと、消えない通知 3 件が同時に出ても、互いにも、打っている欄にも重ならない', {}, async ({ app, page, ids }) => {
  await app.evaluate(() => {
    const bar = (text) => { const b = document.createElement('div'); b.className = 'app-notice-bar'; const m = document.createElement('span'); m.className = 'app-notice-text'; window.CLMNotice.text(m, text); b.append(m); return b; };
    window.__bars = [bar('ほかのアプリが先に保存したため、保存を止めました。\n二行目\n三行目'), bar('録画ガジェットを準備しています。\n二行目')];
    window.__put = () => window.__bars.forEach((b, i) => window.CLMNotice.show(b, { rank: i ? 'urgent' : 'save' }));
    window.__toasts = () => { for (let i = 0; i < 3; i += 1) window.__clmApp.showToast(`知らせ ${i}。ファイルができました。`, { keep: true, action: { label: '保存する', run() {} } }); };
  });
  const look = () => app.evaluate(() => {
    const of = (sel) => [...document.querySelectorAll(sel)].map((x) => x.getBoundingClientRect()).filter((r) => r.width && r.height);
    const hit = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
    const notices = of('.app-notice-bar');
    const toasts = of('#toast-host > *');
    const field = document.activeElement.getBoundingClientRect();
    const typing = document.activeElement !== document.body;
    return { notices: notices.length, toasts: toasts.length, low: !!document.querySelector('#notice-float.is-low'), across: notices.some((a) => toasts.some((b) => hit(a, b))), over: typing && [...notices, ...toasts].some((a) => hit(a, field)),
      view: [...notices, ...toasts].every((r) => r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth) };
  });
  for (const width of [1366, 1000]) for (const first of ['案内', '通知']) for (const sel of [NOTE(ids), '#topbar input[type="search"], #topbar .tb-search input']) {
    await page.setViewportSize({ width, height: 768 });
    await app.click(sel);
    const at = await top(app, sel);
    await app.evaluate((x) => { if (x === '案内') { window.__put(); window.__toasts(); } else { window.__toasts(); window.__put(); } }, first);
    await wait(150);
    const got = await look();
    const where = `${width} ${first} ${sel.slice(0, 12)} ${JSON.stringify(got)}`;
    assert.deepEqual([got.notices, got.across, got.over, got.view], [2, false, false, true], where);
    assert.ok(got.toasts >= 1 && got.toasts <= 3, where);
    assert.equal(got.low, sel.startsWith('#topbar'), where);
    assert.equal(await top(app, sel), at, where);
    await shot(page, `both-${width}-${got.low ? 'low' : 'top'}-${first === '案内' ? 'a' : 'b'}`);
    await app.evaluate(() => document.activeElement.blur());
    await until(async () => (await app.evaluate(() => document.querySelectorAll('body > .app-notice-bar').length)) === 2, '一番上へ入る');
    await wait(100);
    const out = await look();
    assert.deepEqual([out.across, out.view], [false, true], `離れた後 ${where}`);
    assert.equal(await app.evaluate(() => Math.round(window.innerHeight - document.getElementById('toast-host').getBoundingClientRect().bottom)), 16, '右下の通知は、画面の下の端へ戻る');
    await shot(page, `both-${width}-out`);
    await app.evaluate(() => { window.__bars.forEach(window.CLMNotice.drop); document.querySelectorAll('#toast-host .toast').forEach((x) => x.remove()); });
    await wait(50);
  }
});
