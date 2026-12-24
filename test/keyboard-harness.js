'use strict';
// キーボードの入力先を奪わないことの試験の準備（docs/spec-v1.3.0.md の「すべての PR に共通の基準」）
//   - framed: 別サイトの枠（iframe）の中に Claude 版の画面を入れる。claude.ai の会話の中に表示した時と同じ形にする。枠の外の #chat は会話欄にあたる
//   - 画面の部品は CLM_ROOT（省くと、このリポジトリ）から読む。直す前の版と比べる時に使う
const fs = require('fs');
const http = require('http');
const path = require('path');
const { fakeDb, LIMIT } = require('./artifact-harness');

const ROOT = process.env.CLM_ROOT || path.join(__dirname, '..');
const { buildHtml, DXTM, PANEL } = require(path.join(ROOT, 'tools', 'build-artifact'));
const SRC = path.join(ROOT, 'artifact', 'src');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// 画面の中で先に動かす。__reply（返事の文字の列）を、__wait ミリ秒待ってから 1 件ずつ返す
const FAKE = `(() => { const LIMIT = ${LIMIT}; ${fakeDb.toString()}
  const db = fakeDb(); window.__reply = []; window.__sent = 0; window.__wait = 250;
  const sample = async (prompt, opts) => { window.__sent++; const a = window.__reply.shift();
    await new Promise((done, fail) => { setTimeout(done, window.__wait); if (opts && opts.signal) opts.signal.addEventListener('abort', () => fail(Object.assign(new Error('cancelled'), { code: 'cancelled' }))); });
    if (a === undefined) throw new Error('返事を用意していません');
    if (a.error) throw Object.assign(new Error(a.error), { code: a.error });
    return { text: a, truncated: false }; };
  sample.json = async () => ({});
  sample.limits = async () => ({ maxPromptBytes: 262144, images: { mediaTypes: ['image/jpeg', 'image/png'], maxCount: 4, maxInputBytes: 5000000 } });
  window.claude = { use: async (n) => ({ sample, db }[n] || null) }; })();`;

async function launch() {
  const tried = [];
  for (const name of ['puppeteer', 'playwright', '/opt/node22/lib/node_modules/playwright']) {
    let lib;
    try { lib = require(name); } catch (_) { tried.push(`${name} がない`); continue; }
    const args = ['--site-per-process'];
    try { return { browser: name === 'puppeteer' ? await lib.launch({ headless: true, args: [...args, '--no-sandbox'] }) : await lib.chromium.launch({ headless: true, args }) }; } catch (e) { tried.push(String(e.message).split('\n')[0]); }
  }
  return { reason: `Chromium が見つからないため省略: ${tried.join('、')}` };
}
function listen(handler) {
  const server = http.createServer((req, res) => {
    const at = req.url.split('?')[0];
    const body = handler(at);
    res.writeHead(body == null ? 404 : 200, { 'content-type': at.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8' });
    res.end(body == null ? '' : body);
  });
  server.unref(); // 画面を開けなかった時に、試験を終えられなくしない
  return new Promise((done) => server.listen(0, () => done({ server, port: server.address().port })));
}
// edit は、部品の中身を書き換える（壊したプログラムで不合格になることを確かめるため）
const files = (edit) => (at) => {
  if (at === '/') return edit(buildHtml().replace('<head>', () => `<head><script>${FAKE}</script>`), 'index.html');
  if (at === '/desktop') return edit(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), 'index.html');
  const f = at.slice(1);
  if (['checklist-ops.js', 'data-files.js'].includes(f)) return fs.readFileSync(path.join(ROOT, f), 'utf8');
  const known = ['artifact-boot.js', 'artifact-pdf.js', ...PANEL, ...DXTM.map((x) => `dxtm/${x}`)];
  return known.includes(f) ? edit(fs.readFileSync(path.join(SRC, f), 'utf8'), f) : null;
};

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(fn, label, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(40)) { const v = await fn(); if (v) return v; }
  throw new Error(`${label} を待ちましたが、${ms / 1000} 秒で現れませんでした`);
}
const STEPS = [{ text: '請求書を集める', note: 'メモの一行目' }, { text: '金額を確かめる' }, { text: '旧システムを開く' }];
// framed: 枠に入れるか。page（枠の外を含む画面）と app（アプリの画面）を返す
// during: アプリが起動する前の画面（許可の窓）の操作
async function openApp(browser, { framed = false, desktop = false, edit = (x) => x, during = null } = {}) {
  const site = await listen(files(edit));
  const outer = await listen(() => `<!DOCTYPE html><textarea id="chat" rows="3" cols="80"></textarea><br><iframe id="f" src="http://localhost:${site.port}/" width="1240" height="640"></iframe>`);
  const page = await browser.newPage();
  await (page.setViewport ? page.setViewport({ width: 1300, height: 800 }) : page.setViewportSize({ width: 1300, height: 800 }));
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  await page.goto(framed ? `http://127.0.0.1:${outer.port}/` : `http://localhost:${site.port}/${desktop ? 'desktop' : ''}`);
  if (during) await during(page);
  const app = framed ? await until(() => page.frames().find((f) => f.url().includes(`localhost:${site.port}`)), '枠') : page.mainFrame();
  await until(() => app.evaluate((d) => !!window.__clmApp && (d || !!(document.getElementById('tb-claude') && !document.getElementById('tb-claude').hidden)), desktop), 'アプリの起動');
  const ids = await app.evaluate(async ({ steps, png }) => {
    const A = window.__clmApp;
    const r = await A.aiBridge.apply([{ op: 'createChecklist', title: '月次締め', sections: [{ title: '準備', steps }, { title: '確認', steps: [{ text: 'まとめる' }] }] }, { op: 'createChecklist', title: '出張申請', sections: [{ title: '準備', steps: [{ text: '予定を書く' }] }] }]);
    A.store.commit((s) => { s.checklists.find((c) => c.id === r.created[0]).sections[0].items[0].images = [png]; });
    A.goEditor(r.created[0]);
    await new Promise((done) => setTimeout(done, 300));
    return A.currentChecklist().sections.flatMap((s) => s.items.map((x) => x.id));
  }, { steps: STEPS, png: PNG });
  const close = async () => { await page.close(); for (const s of [site.server, outer.server]) { s.closeAllConnections(); s.close(); } };
  return { page, app, ids, errors, close };
}
// 打ち続ける。stop() で止め、打った文字を返す
function keepTyping(page, { gap = 20 } = {}) {
  let on = true;
  let typed = '';
  const run = (async () => { while (on) { const ch = 'abcdefghijklmnopqrstuvwxyz'[typed.length % 26]; await page.keyboard.type(ch); typed += ch; await wait(gap); } })();
  return { async stop() { on = false; await run; return typed; } };
}

module.exports = { ROOT, launch, openApp, keepTyping, until, wait, PNG };

// ---- 枠の外で打ち続けながら動かす流れ ----
const lines = (...x) => x.map((v) => JSON.stringify(v)).join('\n');
const DONE = { done: true, summary: '直しました。' };
const frame = (id, x) => ({ op: 'editImage', imageId: `${id}#0`, add: [{ type: 'rect', x, y: 20, w: 20, h: 10 }] });
// go は、利用者と同じように［Claudeに送る］をマウスで押し、すぐに会話欄へ戻って打ち始める（back）。
// press（ボタンを押す）は、画面の中のプログラムで行う。枠の中を押さないので、枠の外の入力先は変わらないはずである
const inApp = (app, back = async () => {}) => ({
  go: async (text, ...replies) => { await app.evaluate(([t, r]) => { window.__reply.push(...r); const i = document.getElementById('cp-instr'); if (document.getElementById('cp-panel').hidden) document.getElementById('tb-claude').click(); i.value = t; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('cp-dedupe').checked = false; const v = document.getElementById('cp-revise-mode'); if (v && v.checked) v.click(); }, [text, replies]); await app.click('.cp-send .btn.primary'); await back(); },
  press: (sel, label) => until(() => app.evaluate(([s, l]) => { const b = [...document.querySelectorAll(`${s} button`)].filter((x) => x.textContent.trim() === l && !x.disabled).pop(); if (b) b.click(); return !!b; }, [sel, label]), `ボタン ${label}`),
  idle: () => until(() => app.evaluate(() => document.querySelector('.cp-status').hidden && !!document.querySelector('.cp-entry')), '処理の終わり'),
  last: () => app.evaluate(() => [...document.querySelectorAll('.cp-entry')].pop().innerText),
});
const plan = (no, title, op) => ({ op: 'plan', place: 'p1', plan: no, title, operations: [op] });
const PLANS = (id) => lines(plan(1, '短く', { op: 'updateStep', stepId: id, note: '短いメモ' }), plan(2, '例を付ける', { op: 'updateStep', stepId: id, note: '例のあるメモ' }), DONE);
// 図を描く・画像を合成する・まとめて編集する指示の返事。打っている手順（ids[0]）への変更は、利用者の入力を優先して反映しないため、ids[1] と ids[2] で確かめる。
// プログラムは 1.2 秒かけ、その間も打ち続ける。画像は、合成できる大きさにする（bigImage）
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 200" width="640" height="200"><rect x="20" y="60" width="240" height="80" fill="#e3f2fd" stroke="#1565c0"/><text x="140" y="108" font-size="24" text-anchor="middle" fill="#111111">申請</text></svg>';
const bigImage = (app, id) => app.evaluate((stepId) => {
  const c = Object.assign(document.createElement('canvas'), { width: 1200, height: 800 });
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, 1200, 800); g.fillStyle = '#0000ff'; g.fillRect(600, 400, 120, 80);
  window.__clmApp.store.commit((s) => { Object.assign(s.checklists.flatMap((x) => x.sections.flatMap((y) => y.items)).find((x) => x.id === stepId), { images: [c.toDataURL('image/png')], imagesFull: [null], imageEdits: [null] }); });
}, id);
const MAKES = (ids) => [
  lines({ op: 'figure', stepId: ids[1], title: '流れ図', svg: SVG }, { op: 'compose', kind: 'pad', image: `${ids[2]}#0`, right: 20, stepId: ids[2] }, { op: 'run', title: '時間の割り当て', code: 'const end = Date.now() + 1200; while (Date.now() < end); return data.checklists.flatMap((c) => c.sections.flatMap((s) => s.steps)).map((s) => ({ op: "updateStep", stepId: s.id, time: "5" }));' }),
  lines({ done: true, whole: true, summary: '作りました。' }),
  lines({ image: `${ids[1]}#0`, ok: true }, { image: `${ids[2]}#1`, ok: true }, { done: true }),
];
// 作った物がそろったか（作れずに終わると、打ち続けた試験の意味がないため）
const made = (app, ids) => app.evaluate(([, b, c]) => { const by = (id) => window.__clmApp.store.state.checklists.flatMap((c) => c.sections.flatMap((s) => s.items)).find((x) => x.id === id); return [by(b).images.length, by(c).images.length, by(b).time, by(c).time]; }, ids).then((v) => { if (JSON.stringify(v) !== '[1,2,"5","5"]') throw new Error(`作れなかった: ${JSON.stringify(v)}`); });
const FLOWS = {
  async 指示の結果({ x, ids }) { await x.go('メモを直して', lines({ op: 'updateStep', stepId: ids[1], note: '直した' }, DONE)); await x.idle(); },
  async 質問({ x, ids }) { await x.go('古い手順を消して', lines({ op: 'ask', question: 'どれですか。', options: [{ label: 'A' }, { label: 'B' }] }), lines({ op: 'updateStep', stepId: ids[1], note: '回答' }, DONE)); await wait(600); await x.press('.cc-question', '回答して編集を始める'); await x.idle(); },
  async 確認({ x, ids }) { await x.go('旧システムを消して', lines({ op: 'deleteStep', stepId: ids[2] }, DONE)); await wait(600); await x.press('.cc-approval', 'すべて反映する'); await x.idle(); },
  async 元に戻す({ x }) { await x.press('.cp-entry', '元に戻す'); await wait(200); },
  async 案の比較({ x, ids, app }) {
    await app.evaluate(() => { const c = document.getElementById('cp-compare'); if (c && !c.checked) c.click(); });
    await x.go('メモの書き方を比べたい', PLANS(ids[1]));
    // 自動で開かず、ボタンを押すと開く（ボタンのない前の版は、自動で開く）
    await until(() => app.evaluate(() => { const b = document.querySelector('.cc-offer .btn'); if (b) b.click(); return !!document.querySelector('.cmp-dialog'); }), '編集案を比べる窓');
    await wait(700);
    await app.evaluate(() => { const b = [...document.querySelectorAll('.cmp-dialog .btn')].find((y) => y.textContent === '反映しない'); b.click(); });
    await x.idle();
    await app.evaluate(() => { const c = document.getElementById('cp-compare'); if (c.checked) c.click(); });
  },
  async 失敗({ app, x }) { await app.evaluate(() => { window.__reply = [{ error: 'boom' }, { error: 'boom' }, { error: 'boom' }]; }); await x.go('直して'); await wait(900); await app.evaluate(() => { const b = [...document.querySelectorAll('.cc-card button')].filter((y) => y.textContent.trim() === '反映しない').pop(); if (b) b.click(); }); await until(() => app.evaluate(() => document.querySelector('.cp-status').hidden), '失敗の終わり', 20000); await app.evaluate(() => { window.__reply = []; }); },
  async 画像({ x, ids }) { await x.go('画像に枠を付けて', lines(frame(ids[0], 30), DONE), lines({ image: `${ids[0]}#0`, ok: true }, { done: true })); await x.idle(); },
  async 図と合成とまとめて編集({ app, x, ids }) { await bigImage(app, ids[2]); await x.go('図と、余白を付けた画像と、時間を入れて', ...MAKES(ids)); await x.idle(); await made(app, ids); },
  async 点検({ app, x }) { await wait(100); await app.evaluate(() => { window.__reply = Array.from({ length: 6 }, () => '{"done":true}'); }); await x.press('#cp-panel', '手順書点検'); await wait(300); await x.idle(); await app.evaluate(() => { window.__reply = []; }); },
  async 止める({ x, app }) { await x.go('直して', lines(DONE)); await wait(60); await x.press('.cp-status', '止める'); await x.idle(); await app.evaluate(() => { window.__reply = []; }); },
  async 辞書({ app, x }) { await app.evaluate(() => { [...document.querySelectorAll('#cp-panel button')].find((b) => b.textContent.startsWith('名寄せ辞書')).click(); }); await until(() => app.evaluate(() => { const b = document.querySelector('#toast-host .toast-action'); if (b && b.textContent === '開く') b.click(); return !!document.querySelector('.modal-overlay'); }), '辞書の窓'); await wait(150); await app.evaluate(() => { [...document.querySelectorAll('.modal-overlay button')].pop().click(); }); await wait(150); void x; },
  async 確認の窓({ app }) { await app.evaluate(() => { window.__clmApp.store.adapter.lastError = null; [...document.querySelectorAll('[data-action="reset"], [data-action="reset-checklist"]')].forEach((b) => b.click()); }); await wait(200); await app.evaluate(() => { document.querySelectorAll('.modal-overlay').forEach((m) => { const b = m.querySelector('[data-dlg="cancel"], [data-close]'); if (b) b.click(); }); }); await wait(100); },
};
const SENDS = ['指示の結果', '質問', '確認', '案の比較', '失敗', '画像', '図と合成とまとめて編集', '止める'];
// 会話欄で打ち続けながら、すべての流れを動かす。戻り値は、流れごとの { name, typed（打った字）, got（会話欄に入った字）, error }
async function typeOutside({ page, app, ids }, names = Object.keys(FLOWS)) {
  const out = [];
  for (const name of names) {
    let t = null;
    const back = async () => { await page.click('#chat'); if (t) return; await page.evaluate(() => { document.getElementById('chat').value = ''; }); t = keepTyping(page); };
    if (!SENDS.includes(name)) await back();
    let error = null;
    try { await FLOWS[name]({ app, x: inApp(app, back), ids }); } catch (e) { error = e; }
    await wait(250);
    const typed = t ? await t.stop() : '';
    out.push({ name, typed, got: await page.evaluate(() => document.getElementById('chat').value), error });
  }
  return out;
}

Object.assign(module.exports, { FLOWS, inApp, typeOutside, lines, DONE, frame, PLANS, MAKES, bigImage, made });
// 失われる字数を測る: CLM_MEASURE=1 CLM_ROOT=<版のフォルダ> node test/keyboard-harness.js（npm test は test/ の全ファイルを動かすため、CLM_MEASURE がない時は何もしない）
if (require.main === module && process.env.CLM_MEASURE) {
  (async () => {
    const { browser, reason } = await launch();
    if (!browser) throw new Error(reason);
    const s = await openApp(browser, { framed: true });
    await s.app.click('#tb-claude'); // 利用者が、枠の中を 1 度押した後に、会話欄へ戻った形にする
    const r = await typeOutside(s);
    for (const f of r) console.log(`${f.name}\t打った字 ${f.typed.length}\t入った字 ${f.got.length}\t失われた字 ${f.typed.length - f.got.length}${f.error ? `\t${f.error.message}` : ''}`);
    console.log('合計', r.reduce((n, f) => n + f.typed.length, 0), '失われた字', r.reduce((n, f) => n + f.typed.length - f.got.length, 0), s.errors);
    await browser.close();
    process.exit(0);
  })();
}
