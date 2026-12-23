'use strict';
// プログラム・図・画像の合成を、指示の送信から反映まで Chromium で動かす試験（docs/design-ai-editing.md 8 章・9 章。基準 8-1〜8-5）。
// 偽の Claude の返事を、本物の隔離・図・合成の部品と、本物の下書きで処理する。CLM_SHOT=フォルダ を付けると、画面を保存する
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { browserPage, realClick } = require('./browser-harness');
const { open, row, DONE } = require('./panel-browser');

const browserTest = browserPage(test, []);
const shot = (t, name) => (process.env.CLM_SHOT ? t.page.screenshot({ path: path.join(process.env.CLM_SHOT, `${name}.png`) }) : null);
const FLOW = (color = '#0b5cad', word = '申請') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 300" width="800" height="300"><rect x="40" y="90" width="260" height="120" rx="12" fill="${color}"/><text x="170" y="160" font-size="32" text-anchor="middle" fill="#ffffff">${word}</text><line x1="300" y1="150" x2="480" y2="150" stroke="#333333" stroke-width="6"/><polygon points="480,130 510,150 480,170" fill="#333333"/><rect x="510" y="90" width="250" height="120" rx="12" fill="#2e7d32"/><text x="635" y="160" font-size="32" text-anchor="middle" fill="#ffffff">承認</text></svg>`;
const figure = (more) => Object.assign({ op: 'figure', stepId: 'c', title: '申請の流れ', svg: FLOW() }, more);
const run = (code, title = '一括の書き換え') => ({ op: 'run', title, code });
const ok = (image) => row({ image, ok: true }, { done: true });
const step = (t, id) => t.run((i) => window.__test__.store.state.checklists.flatMap((c) => c.sections.flatMap((s) => s.items)).find((x) => x.id === i), id);
const last = (t) => t.run(() => [...document.querySelectorAll('.cp-entry')].pop().textContent);
const begin = async (s) => { const t = await open(s); t.sent = () => t.run(() => window.sent); return t; };
// 図を 1 つ作り、手順 c に追加する
const withFigure = async (s) => { const t = await begin(s); await t.send('手順 3 に流れ図を付けて', row(figure(), DONE), ok('c#0')); await t.idle(); return t; };

browserTest('プログラム: 送信から反映まで進み、件数と題を表示し、1 回で元に戻せる', async (s) => {
  const t = await begin(s);
  const before = await t.state();
  await t.send('手順の先頭に番号を付けて', row(run('let n = 0; const out = []; for (const c of data.checklists) for (const s of c.sections) for (const x of s.steps) { n += 1; out.push({ op: "updateStep", stepId: x.id, text: `${n}. ${x.text}` }); } return out;', '番号を付ける')), row({ done: true, whole: true, summary: '番号を付けました。' }));
  const text = await t.idle();
  assert.match(text, /プログラム「番号を付ける」で 4 件をまとめて編集しました。/);
  assert.match(text, /プログラム「番号を付ける」で編集/);
  assert.deepEqual((await t.items()).map((x) => x.text), ['1. 申請する', '2. 確認する', '3. 旧システムを開く', '4. 旧システムで印刷する']);
  assert.match((await t.sent())[1].prompt, /手順 4: 内容 「旧システムで印刷する」 → 「4. 旧システムで印刷する」/);
  await shot(t, 'run-result');
  await t.undo();
  assert.equal((await t.state()).json, before.json);
});

browserTest('プログラム: 削除を含む時は、反映の前に確認する。反映しなければ、手順書は変わらない', async (s) => {
  const t = await begin(s);
  const before = await t.state();
  await t.send('旧システムの手順を消して', row(run('return data.checklists[0].sections[0].steps.filter((x) => x.text.includes("旧システム")).map((x) => ({ op: "deleteStep", stepId: x.id }));', '旧システムの手順を削除')), row({ done: true, whole: true, summary: '消しました。' }));
  await t.card('.cc-approval');
  assert.match(await t.run(() => document.querySelector('.cc-approval').textContent), /手順を 2 件削除[^]*プログラム「旧システムの手順を削除」でまとめて編集した 2 件を含みます。/);
  await shot(t, 'run-approval');
  await t.press('反映しない');
  await t.idle();
  assert.equal((await t.state()).json, before.json);
});

browserTest('安全: つないだ後も、プログラムと図からは、通信・手順書への直接の書き込み・画面の操作ができない', async (s) => {
  const t = await begin(s);
  const asked = [];
  t.page.on('request', (r) => { if (!/^(data|blob|about):/.test(r.url())) asked.push(r.url()); });
  const before = await t.state();
  const leak = `${s.url}/leak`;
  const code = `const got = [];
    const tries = { fetch: () => fetch(${JSON.stringify(leak)}), xhr: () => new XMLHttpRequest(), socket: () => new WebSocket(${JSON.stringify(leak.replace('http', 'ws'))}), load: () => importScripts(${JSON.stringify(leak)}), db: () => indexedDB.open('x'), post: () => postMessage('x'), doc: () => document.title, parent: () => parent.document, worker: () => new Worker('x'), make: () => (function () {}).constructor('return fetch')()(${JSON.stringify(leak)}), store: () => __test__.store, app: () => __clmApp.store };
    for (const k in tries) { try { tries[k](); got.push(k); } catch (_) {} }
    data.checklists[0].title = '書き換えた';
    return [{ op: 'updateStep', stepId: 'a', note: 'できた: ' + got.join(',') }, { op: 'updateStep', stepId: 'b', body: '<p onclick="window.bad=1">本文<img src="${leak}" onerror="window.bad=1"><script>window.bad=1</script></p>' }];`;
  const evil = FLOW().replace('</svg>', `<script>window.bad=1</script><image href="${leak}" width="9" height="9"/><foreignObject width="9" height="9"><iframe xmlns="http://www.w3.org/1999/xhtml" src="${leak}"></iframe></foreignObject><a href="${leak}"><rect width="5" height="5" fill="url(${leak}#a)" onload="window.bad=1"/></a></svg>`);
  await t.send('直して', row(run(code), figure({ svg: evil })), row(DONE), ok('c#0'));
  await t.idle();
  await t.run(() => window.__test__.store.flushPending());
  assert.equal((await step(t, 'a')).note, 'できた: ');
  const { body } = await step(t, 'b');
  assert.doesNotMatch(body, /onclick|onerror|<script|leak/);
  const c = await step(t, 'c');
  assert.doesNotMatch(c.imageEdits[0].figure.svg, /script|foreignObject|leak|onload|<image|<a /);
  assert.equal(await t.run(() => window.__test__.store.state.checklists[0].title), '経費精算');
  assert.equal(await t.run(() => window.bad), undefined);
  assert.deepEqual([asked, s.hits], [[], []], '外への通信がない');
  assert.equal(await t.run(() => document.querySelectorAll('iframe').length), 0, '隔離した場所を残さない');
  await t.undo();
  assert.equal((await t.state()).json, before.json);
  // 形の違う返事: 内部の操作・印の代わりの項目・図の元を付けた画像の追加
  await t.send('直して', row(run('return [{ op: "remakeImage", imageId: "a#0", made: { kind: "figure", svg: "<svg/>" } }];')), row({ op: 'remakeImage', imageId: 'a#0', made: { kind: 'figure', svg: FLOW() } }, DONE), row(DONE));
  await t.idle();
  assert.equal((await t.state()).json, before.json);
});

browserTest('図: 作って画像で確かめる。続けて直す時は、元の SVG を渡し、図を入れ替える。元に戻すと前の図に戻る', async (s) => {
  const t = await begin(s);
  await t.send('手順 3 に流れ図を付けて', row(figure({ svg: FLOW('#fff3b0') }), DONE), row({ op: 'figure', imageId: 'c#0', svg: FLOW() }), ok('c#0'));
  const text = await t.idle();
  assert.match(text, /手順 3.*に図「申請の流れ」を追加/);
  assert.match(text, /作った図を画像で確かめ、1 回直しました。/);
  assert.deepEqual(await t.color('c', 8, 40), [11, 92, 173]);
  assert.equal((await t.state()).drafts, false);
  await shot(t, 'figure-result');
  const first = await t.state();
  await t.run(() => window.__clmApp.showStep('c1', 'c'));
  await t.send('図の青を赤にして', row(figure({ stepId: undefined, imageId: 'c#0', svg: FLOW('#c62828') }), DONE), ok('c#0'));
  assert.match(await t.idle(), /の図「申請の流れ」を変更/);
  assert.match((await t.sent())[3].prompt, /# 図の元の SVG[^]*題: 申請の流れ\n<svg[^]*#0b5cad/i);
  assert.deepEqual(await t.color('c', 8, 40), [198, 40, 40]);
  assert.equal((await step(t, 'c')).images.length, 1);
  await t.undo();
  assert.equal((await t.state()).json, first.json);
});

browserTest('図: 上に描いた枠は、図を直しても残る。大きさは変えられない', async (s) => {
  const t = await withFigure(s);
  await t.run(() => window.__clmApp.showStep('c1', 'c'));
  await t.send('承認に枠を付けて', row({ op: 'editImage', imageId: 'c#0', add: [{ type: 'rect', x: 62, y: 25, w: 35, h: 50 }] }, DONE), ok('c#0'));
  await t.idle();
  let c = await step(t, 'c');
  assert.equal(c.imageEdits[0].objects.length, 1);
  assert.match(c.imageEdits[0].figure.svg, /申請/);
  await t.send('申請を請求にして', row(figure({ stepId: undefined, imageId: 'c#0', svg: FLOW('#c62828', '請求').replace(/800/g, '900') }), DONE), row(figure({ stepId: undefined, imageId: 'c#0', svg: FLOW('#c62828', '請求') }), DONE), ok('c#0'));
  await t.idle();
  assert.match((await t.sent())[5].prompt, /大きさを変えられません。800×300 で書いてください/);
  c = await step(t, 'c');
  assert.equal(c.imageEdits[0].objects.length, 1);
  assert.match(c.imageEdits[0].figure.svg, /請求/);
  assert.ok((await t.color('c', 8, 40)).every((v, i) => Math.abs(v - [198, 40, 40][i]) <= 4));
  await shot(t, 'figure-frame');
});

browserTest('図の元: 複製・移動・コピー・統合・保存・書き出しと取り込みで残り、MCP連携には題だけを渡す', async (s) => {
  const t = await withFigure(s);
  const r = await t.run(async () => {
    const A = window.__test__;
    const { M, store } = A;
    const find = (cl, id) => cl.sections.flatMap((x) => x.items).find((x) => x.id === id);
    const figs = (cl) => cl.sections.flatMap((x) => x.items).flatMap((it) => (it.imageEdits || []).map((e) => (e && e.figure ? e.figure.svg : ''))).filter(Boolean);
    const now = () => store.state.checklists[0];
    const svg = find(now(), 'c').imageEdits[0].figure.svg;
    const same = (cl, n) => { const list = figs(cl); return list.length === n && list.every((x) => x === svg); };
    const out = {};
    store.commit((st) => M.duplicateChecklist(st, 'c1'));
    out.list = same(store.state.checklists[1], 1);
    store.undo();
    store.commit((st) => { M.duplicateItems(M.findChecklist(st, 'c1'), ['c']); });
    out.step = same(now(), 2);
    store.undo();
    store.commit((st) => { M.moveItem(M.findChecklist(st, 'c1'), 's1', 'c', 's1', 0); });
    out.move = same(now(), 1) && now().sections[0].items[0].id === 'c';
    store.undo();
    store.commit((st) => { M.copyItemImage(M.findChecklist(st, 'c1'), 's1', 'c', 0, 's1', 'd'); });
    out.copy = same(now(), 2) && !!find(now(), 'd').imageEdits[0].figure;
    store.undo();
    store.commit((st) => { const items = M.findChecklist(st, 'c1').sections[0].items; M.mergeItemInto(items[1], items[2]); items.splice(2, 1); });
    out.merge = same(now(), 1) && !!find(now(), 'b').imageEdits[1].figure && !find(now(), 'b').imageEdits[0];
    store.undo();
    const json = await A.materializeState(store.state);
    out.json = same(json.checklists[0], 1);
    const html = A.buildStandaloneHtml(await A.materializeChecklist(now()));
    out.html = same(A.parseChecklistFromHtml(html), 1);
    const mcp = await A.handleAiTool('get_checklist', { checklistId: 'c1' });
    const text = JSON.stringify(mcp);
    out.mcp = [text.includes('"figure":{"title":"申請の流れ"}'), text.includes('<svg')];
    const added = await A.handleAiTool('edit_checklist', { checklistId: 'c1', operations: [{ op: 'updateStep', stepId: 'c', note: '外から' }] });
    out.edit = same(now(), 1) && added.changes.length === 1;
    const bad = await A.handleAiTool('edit_checklist', { checklistId: 'c1', operations: [{ op: 'remakeImage', imageId: 'c#0', made: { kind: 'figure', svg: 'x' } }, { op: 'figure', stepId: 'c', svg }] });
    out.refuse = [bad.changes.length, bad.rejected.length];
    out.share = JSON.stringify(A.readShareFromHash(new URL(A.encodeShareLink(now()).url || A.encodeShareLink(now())).hash)).includes('svg');
    await store.flushPending();
    out.saved = [...window.testDb.docs.values()].some((v) => JSON.stringify(v).includes('申請の流れ'));
    return out;
  });
  assert.deepEqual(r, { list: true, step: true, move: true, copy: true, merge: true, json: true, html: true, mcp: [true, false], edit: true, refuse: [0, 2], share: false, saved: true });
});

browserTest('図の元: 壊れた物・大きすぎる物は、読み込む時に外す。図の画像は残る', async (s) => {
  const t = await withFigure(s);
  const r = await t.run(async () => {
    const A = window.__test__;
    const make = (fig) => { const c = JSON.parse(JSON.stringify(A.store.state.checklists[0])); c.sections[0].items[2].imageEdits[0].figure = fig; return A.parseChecklistFromHtml(A.buildStandaloneHtml(c)).sections[0].items[2]; };
    return [{ v: 1, title: 'x', svg: '<script>' }, { v: 2, svg: '<svg/>' }, { v: 1, svg: `<svg>${'a'.repeat(110000)}` }, 'x', { v: 1, title: 5, svg: '<svg></svg>', more: 1 }].map(make).map((it) => [it.images.length, it.imageEdits[0].figure || null]);
  });
  assert.deepEqual(r, [[1, null], [1, null], [1, null], [1, null], [1, { v: 1, title: '', svg: '<svg></svg>' }]]);
});

browserTest('図の元: 画像編集画面で図形を描いて保存すると残り、モザイクを付けると外れる', async (s) => {
  const t = await withFigure(s);
  await t.run(() => window.__clmApp.showStep('c1', 'c'));
  const drag = async (tool, a, b) => {
    await realClick(t.page, () => [...document.querySelectorAll('[data-action="edit-image"]')].find((x) => x.closest('[data-item]').dataset.item === 'c' && x.getBoundingClientRect().width > 100));
    await t.page.waitForSelector('.ie-save');
    await t.page.waitForTimeout(300);
    await realClick(t.page, (x) => document.querySelector(`.ie-tool[data-tool="${x}"]`), tool);
    const box = await t.run(() => { const r = document.querySelector('.ie-canvas, .modal-overlay canvas').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
    const at = ([x, y]) => [box[0] + box[2] * x, box[1] + box[3] * y];
    await t.page.mouse.move(...at(a)); await t.page.mouse.down(); await t.page.mouse.move(...at(b), { steps: 4 }); await t.page.mouse.up();
    await shot(t, `editor-${tool}`);
    await realClick(t.page, () => document.querySelector('.ie-save'));
    await t.page.waitForFunction(() => !document.querySelector('.ie-save'));
    return (await step(t, 'c')).imageEdits[0];
  };
  const drawn = await drag('rect', [0.1, 0.1], [0.4, 0.8]);
  assert.equal(drawn.objects.length, 1);
  assert.match(drawn.figure.svg, /申請/);
  const hidden = await drag('mosaic', [0.6, 0.3], [0.9, 0.7]);
  assert.equal(hidden.figure, undefined);
  assert.equal((await step(t, 'c')).images.length, 1);
});

browserTest('図の元: Claude が図にモザイクを付けた時も外れる。隠した文字を、図の元にも残さない', async (s) => {
  const t = await withFigure(s);
  const before = await t.state();
  await t.send('承認を隠して', row({ op: 'editImage', imageId: 'c#0', mosaic: [{ x: 60, y: 25, w: 38, h: 50 }] }, DONE), row({ op: 'editImage', imageId: 'c#0', redo: true, mosaic: [{ x: 62, y: 28, w: 35, h: 44 }] }), ok('c#0'));
  await t.idle();
  const c = await step(t, 'c');
  assert.equal(c.imageEdits[0] && c.imageEdits[0].figure, undefined);
  assert.doesNotMatch((await t.state()).json, /<svg/);
  await realClick(t.page, () => [...document.querySelectorAll('.cp-entry')].pop().querySelectorAll('.cp-changes button')[2]);
  assert.match((await step(t, 'c')).imageEdits[0].figure.svg, /承認/, '1 件だけ元に戻すと、図の元も戻る');
  assert.equal(JSON.stringify((await step(t, 'c')).images), JSON.stringify(JSON.parse(before.json)[0].sections[0].items[2].images));
});

browserTest('合成: 元の画像を残して追加し、確認で直し、画像編集の枠も付けられ、元に戻せる', async (s) => {
  const t = await begin(s);
  const before = await t.state();
  const a = await step(t, 'a');
  await t.send('申請のボタンを拡大した図を付けて', row({ op: 'compose', kind: 'inset', image: 'a#0', from: { x: 48, y: 48, w: 14, h: 14 }, to: { x: 5, y: 20, w: 30 } }, DONE), row({ op: 'compose', imageId: 'a#1', to: { x: 5, y: 20, w: 40 } }), ok('a#1'));
  assert.match(await t.idle(), /に合成した画像を追加（一部を拡大して貼る）[^]*/);
  assert.match(await last(t), /合成した画像を画像で確かめ、1 回直しました。/);
  let now = await step(t, 'a');
  assert.deepEqual([now.images.length, now.images[0], now.imagesFull[0]], [2, a.images[0], a.imagesFull[0]]);
  const color = (x, y) => t.run(async ([px, py]) => { const it = window.__test__.store.state.checklists[0].sections[0].items[0]; const img = new Image(); img.src = await window.__clmApp.resolveImageAsync(it.imagesFull[1] || it.images[1]); await img.decode(); const g = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d'); g.drawImage(img, 0, 0); return [...g.getImageData(px * img.naturalWidth / 100, py * img.naturalHeight / 100, 1, 1).data].slice(0, 3); }, [x, y]);
  assert.deepEqual(await color(25, 40), [0, 0, 255], '拡大した所が、貼った場所にある');
  await shot(t, 'compose-result');
  const one = await t.state();
  await t.send('合成した画像に枠を付けて', row({ op: 'editImage', imageId: 'a#1', add: [{ type: 'rect', x: 4, y: 18, w: 42, h: 45 }] }, DONE), ok('a#1'));
  await t.idle();
  now = await step(t, 'a');
  assert.equal(now.imageEdits[1].objects.length, 1);
  await t.undo();
  assert.equal((await t.state()).json, one.json);
  await t.undo();
  assert.equal((await t.state()).json, before.json);
});

browserTest('案の比較: 図と合成を、案として並べて選べる', async (s) => {
  const t = await begin(s);
  await t.run(() => { window.CLMCompare.LIMITS.hold = 0; });
  const plan = (no, title, ...operations) => ({ op: 'plan', place: 'p1', plan: no, title, operations });
  await t.run(() => { const m = document.getElementById('cp-revise-mode'); if (m.checked) m.click(); document.getElementById('cp-compare').click(); });
  await t.send('手順 1 を分かりやすくして', row(plan(1, '流れ図を付ける', figure({ stepId: 'a' })), plan(2, 'ボタンを拡大', { op: 'compose', kind: 'inset', image: 'a#0', from: { x: 48, y: 48, w: 14, h: 14 }, to: { x: 5, y: 20, w: 40 } }), DONE),
    row({ image: 'place1-1:a#1', ok: true }, { image: 'place1-2:a#1', ok: true }, { done: true }));
  await t.page.waitForSelector('.cmp-dialog');
  await t.page.waitForTimeout(400);
  await shot(t, 'compare');
  assert.deepEqual(await t.run(() => [...document.querySelectorAll('.cmp-dialog .cmp-title')].map((x) => x.textContent)), ['今の内容', '案 1　流れ図を付ける', '案 2　ボタンを拡大']);
  assert.equal((await step(t, 'a')).images.length, 1);
  await realClick(t.page, () => document.querySelector('.cmp-dialog input[value="1"]'));
  await realClick(t.page, () => document.querySelector('.cmp-dialog .btn.primary'));
  assert.match(await t.idle(), /作った図を画像で確かめました。/);
  const a = await step(t, 'a');
  assert.deepEqual([a.images.length, a.imageEdits[1].figure.title], [2, '申請の流れ']);
});
