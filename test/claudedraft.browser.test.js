'use strict';
// Claude の下書き（aiBridge.openDraft）の画像の描画を Chromium で動かす試験（docs/design-ai-editing.md 4.1・14.1・14.7）
//   CLM_SHOT=フォルダ を付けて実行すると、作った画像をそのフォルダに保存する（目で確かめる時に使う）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { browserPage } = require('./browser-harness');
const { LIMIT, fakeDb } = require('./artifact-harness');

const browserTest = browserPage(test, []);
const shot = (name, base64) => { if (process.env.CLM_SHOT) fs.writeFileSync(path.join(process.env.CLM_SHOT, name), Buffer.from(base64, 'base64')); };
const [RED, BLUE, WHITE] = [[255, 59, 48], [0, 0, 255], [255, 255, 255]];
const close = (a, b, label, by = 14) => assert.ok(b.every((v, i) => Math.abs(v - a[i]) <= by), `${label}: ${a} と ${b}`);

// Claude 版の画面を、偽のデータベースで開く。手順 a に、保存済みの 1920×1080 の画像を 1 枚入れておく
async function open(url, browser) {
  const page = await browser.newPage();
  await (page.addInitScript || page.evaluateOnNewDocument).call(page, `{
    const LIMIT = ${LIMIT};
    window.__test__ = {};
    window.testDb = (${fakeDb})();
    window.claude = { use: async (name) => (name === 'db' ? window.testDb : null) };
  }`);
  await page.goto(url + '/');
  await page.waitForFunction(() => window.__test__ && window.__test__.store && window.__clmApp);
  await page.evaluate(async () => {
    const A = window.__test__;
    const cv = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 });
    const g = cv.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, 1920, 1080);
    g.fillStyle = '#0f172a'; g.fillRect(0, 0, 1920, 54);
    g.font = '26px sans-serif'; g.fillStyle = '#ffffff'; g.fillText('経費精算システム', 24, 37);
    g.fillStyle = '#0000ff'; g.fillRect(960, 540, 192, 108); // 50〜60%
    g.fillStyle = '#ffffff'; g.fillText('申請する', 1004, 604);
    g.fillStyle = '#334155'; g.font = '18px sans-serif';
    for (let i = 0; i < 9; i++) g.fillText(`${i + 1} 行目  交通費  ${(i + 1) * 1200} 円`, 120, 160 + i * 40);
    for (let i = 0; i < 48; i++) { g.fillStyle = i % 2 ? '#000000' : '#ffffff'; g.fillRect(1440 + i * 4, 216, 4, 108); } // 75〜85% の細かい縞（モザイクの確かめ用）
    window.shotUrl = cv.toDataURL('image/png');
    const pair = await A.storeImagePair(window.shotUrl);
    const item = (id, text, more) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', images: [], body: '' }, more);
    A.store.commit((s) => { s.checklists = [{ id: 'c1', title: '経費精算', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 's1', title: '申請', items: [
      item('a', '申請する', { images: [pair.thumb], imagesFull: [pair.full], imageEdits: [null] }), item('b', '確認する'), item('c', '印刷する')] }] }]; });
    await A.store.flushPending();
    Object.assign(window, {
      T: {
        bridge: window.__clmApp.aiBridge,
        step: (id) => A.store.state.checklists[0].sections[0].items.find((x) => x.id === id),
        json: () => JSON.stringify(A.store.state.checklists),
        async images() { await A.store.flushPending(); return [...window.testDb.docs.keys()].filter((k) => k.startsWith('images/') && k.split('/').length === 2).length; },
        all: (d) => { const p = d.preview(); return { request: p.request, unitIds: window.CLMApproval.allUnits(p.request) }; },
        apply: (d, ops) => d.apply(ops, { checklistId: 'c1' }),
        // 参照の画像の、点の色（位置は割合）と大きさ
        async look(ref, points) {
          const img = new Image();
          img.src = await A.resolveImageAsyncForTest(ref);
          await img.decode();
          const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d');
          c.drawImage(img, 0, 0);
          return { w: img.naturalWidth, h: img.naturalHeight, at: points.map(([x, y]) => [...c.getImageData(Math.round(x / 100 * img.naturalWidth), Math.round(y / 100 * img.naturalHeight), 1, 1).data].slice(0, 3)) };
        },
      },
    });
    A.resolveImageAsyncForTest = window.__clmApp.resolveImageAsync;
  });
  return page;
}
const FRAME = { op: 'editImage', imageId: 'a#0', add: [{ type: 'rect', x: 48, y: 48, w: 14, h: 14, width: 6 }] };

browserTest('下書きの画像: 枠を付けても反映するまで保存せず、直しても元の画像を劣化させない', async ({ url, browser }) => {
  const page = await open(url, browser);
  const r = await page.evaluate(async (FRAME) => {
    const { T } = window;
    const orig = JSON.parse(JSON.stringify(T.step('a')));
    const [json, files] = [T.json(), await T.images()];
    const d = T.bridge.openDraft({ lists: ['c1'] });
    const r1 = await T.apply(d, [FRAME]);
    const it1 = d.preview().after[0].sections[0].items[0];
    const one = await T.look(it1.imagesFull[0], [[48, 55], [55, 48], [57, 58], [30, 90]]);
    const shape = (await d.getMany(['c1'])).checklists[0].sections[0].steps[0].images[0];
    // 画像を前に 1 枚足し、位置を直す
    await T.apply(d, [{ op: 'addImage', stepId: 'a', data: window.shotUrl, index: 0 }]);
    const moved = d.imageIdOf(r1.drawn[0].ref);
    const r2 = await T.apply(d, [{ op: 'editImage', imageId: moved, update: [{ id: shape.shapes[0].id, x: 10, y: 80, w: 20, h: 10 }] }]);
    const it2 = d.preview().after[0].sections[0].items[0];
    const two = await T.look(it2.imagesFull[1], [[48, 55], [10, 85], [57, 58]]);
    const img = Object.assign(document.createElement('img'), { src: await window.__clmApp.resolveImageAsync(r2.drawn[0].ref) });
    await img.decode();
    const mid = { same: T.json() === json, files: await T.images() - files, old: await window.__clmApp.resolveImageAsync(r1.drawn[0].ref), labels: d.preview().request.units.map((u) => u.labels) };
    const n = window.__test__.store.undoStack.length;
    const c = await d.commit(T.all(d));
    d.dispose();
    const end = JSON.parse(JSON.stringify(T.step('a')));
    const last = await T.look(end.imagesFull[1], [[10, 85]]);
    const pic = (await T.bridge.image('a#1', 1024, { area: { x: 0, y: 40, w: 65, h: 60 } })).data;
    const out = { orig, r1: r1.drawn, area2: r2.drawn[0].area, bases: [it1.imageEdits[0].base, it2.imageEdits[1].base, end.imageEdits[1].base], one, two, last, pic, moved, mid, ok: c.ok, end,
      undo: window.__test__.store.undoStack.length - n, added: await T.images() - files, draft: /draft:\d/.test(JSON.stringify([{ ...c, images: null }, window.__test__.store.state])), shape };
    window.__test__.store.undo();
    out.back = T.json() === json;
    return out;
  }, FRAME);
  assert.deepEqual(r.r1.map(({ stepId, area }) => ({ stepId, area })), [{ stepId: 'a', area: { x: 43, y: 43, w: 24, h: 24 } }]);
  close(r.one.at[0], RED, '枠の左'); close(r.one.at[1], RED, '枠の上'); close(r.one.at[2], BLUE, '枠の中'); close(r.one.at[3], WHITE, '枠の外');
  assert.deepEqual([r.one.w, r.one.h, r.shape.width, r.shape.shapes.length], [1920, 1080, 1920, 1]);
  assert.equal(r.moved, 'a#1');
  assert.deepEqual(r.area2, { x: 5, y: 75, w: 30, h: 20 });
  close(r.two.at[0], WHITE, '前の枠は残らない'); close(r.two.at[1], RED, '直した枠');
  close(r.two.at[2], BLUE, '元の画像の色', 4);
  assert.deepEqual(r.bases, Array(3).fill(r.orig.imagesFull[0]), '元の画像の参照をそのまま使う');
  assert.deepEqual([r.mid.same, r.mid.files, r.mid.old], [true, 0, ''], '反映するまで保存せず、直す前の画像は捨てる');
  assert.equal(r.mid.labels.length, 1);
  assert.deepEqual([r.ok, r.undo, r.added, r.draft, r.back], [true, 1, 4, false, true], '保存するのは、結果が使う 2 枚の、縮小した画像と原寸だけ');
  close(r.last.at[0], RED, '反映した後の画像');
  shot('draft-frame.jpg', r.pic);
  await page.close();
});

browserTest('下書きの画像: モザイクとトリミングは redo で描く前の画像から描き直す。redo だけの時は描く前に戻る', async ({ url, browser }) => {
  const page = await open(url, browser);
  const r = await page.evaluate(async () => {
    const { T } = window;
    const d = T.bridge.openDraft({ lists: ['c1'] });
    const cur = (id = 'a') => d.preview().after[0].sections[0].items.find((x) => x.id === id);
    const units = () => d.preview().request.units.map((u) => u.labels);
    // 縞の所の、色の種類の数（モザイクをかけると、縞が消えて灰色になる）
    const stripes = async (ref) => new Set((await T.look(ref, Array.from({ length: 24 }, (_, i) => [75.2 + i * 0.4, 25]))).at.map((c) => (c[0] < 60 ? 'k' : c[0] > 195 ? 'w' : 'g'))).size;
    const out = { plain: await T.look(cur().imagesFull[0], [[77, 25]]) };
    const r1 = await T.apply(d, [{ op: 'editImage', imageId: 'a#0', mosaic: [{ x: 74, y: 18, w: 12, h: 14 }, { x: 48, y: 48, w: 14, h: 14 }], add: [{ type: 'number', x: 20, y: 20 }] }]);
    out.area1 = r1.drawn[0].area;
    out.blur = await stripes(cur().imagesFull[0]);
    const r2 = await T.apply(d, [{ op: 'editImage', imageId: 'a#0', crop: { x: 50, y: 0, w: 50, h: 100 } }]);
    out.crop = [await T.look(cur().imagesFull[0], [[1, 1]]), r2.drawn[0].area];
    out.labels2 = units();
    const r3 = await T.apply(d, [{ op: 'editImage', imageId: 'a#0', redo: true, mosaic: [{ x: 48, y: 48, w: 14, h: 14 }] }]);
    out.after = [await stripes(cur().imagesFull[0]), await T.look(cur().imagesFull[0], [[1, 1]]), cur().imageEdits[0].objects.length, r3.rejected];
    out.labels3 = units();
    const r4 = await T.apply(d, [{ op: 'editImage', imageId: 'a#0', redo: true }]);
    out.back = [r4.changes.map((c) => c.label), r4.drawn, cur(), d.preview().changes.length, T.all(d).unitIds.length, T.step('a')];
    // 下書きで追加した画像は、追加した時の画像から描き直す
    await T.apply(d, [{ op: 'addImage', stepId: 'b', data: window.shotUrl }]);
    const added = cur('b').imagesFull[0];
    await T.apply(d, [{ op: 'editImage', imageId: 'b#0', crop: { x: 0, y: 0, w: 50, h: 50 } }]);
    const r5 = await T.apply(d, [{ op: 'editImage', imageId: 'b#0', redo: true, add: [{ type: 'rect', x: 10, y: 10, w: 10, h: 10 }] }]);
    out.added = [r5.rejected, (await T.look(cur('b').imagesFull[0], [])).w, cur('b').imageEdits[0].base === added];
    // 描いた画像をコピーし、元の方だけを描き直す
    await T.apply(d, [{ op: 'copyImage', imageId: 'b#0', toStepId: 'c' }]);
    await T.apply(d, [{ op: 'editImage', imageId: 'b#0', redo: true }]);
    out.copy = [(cur('b').imageEdits || [null])[0], cur('c').imageEdits[0].objects.length, /^data:/.test(await window.__clmApp.resolveImageAsync(cur('c').images[0]))];
    const c = await d.commit(T.all(d));
    d.dispose();
    out.commit = [c.ok, c.unapplied.length, T.step('b').images.length, T.step('c').images.length, /draft:\d/.test(T.json())];
    return out;
  });
  // 番号（中心 20, 20）の丸の左上から、モザイクの右下（86, 62）まで。丸の大きさは、画面の大きさで決まる
  const a = r.area1;
  assert.deepEqual([Math.round((a.x + a.w) * 10), Math.round((a.y + a.h) * 10)], [910, 670]);
  assert.ok(a.x > 11 && a.x < 15 && a.y > 10 && a.y < 15, JSON.stringify(a));
  assert.equal(r.blur, 1, '縞が消える');
  assert.deepEqual([r.crop[0].w, r.crop[0].h, r.crop[1]], [960, 1080, null], '図形を足していない時は、範囲を返さない');
  assert.deepEqual(r.labels2, [['手順 1「' + r.labels2[0][0].slice(5).split('」')[0] + '」の画像を編集（番号 1 つを追加・モザイク 2 か所・トリミング）']], '同じ画像を続けて直した時は、1 件にまとめる');
  assert.ok(r.after[0] > 1, '最初のモザイクは残らない');
  assert.deepEqual([r.after[1].w, r.after[2], r.after[3]], [1920, 0, []]);
  assert.equal(r.labels3.length, 1);
  assert.deepEqual(r.labels3[0].length, 1, '描き直した編集だけを一覧に残す');
  assert.match(r.labels3[0][0], /モザイク 1 か所/);
  const [labels, drawn, item, n, units, orig] = r.back;
  assert.match(labels[0], /この指示の前の画像に戻す/);
  assert.deepEqual([drawn, n, units], [[], 0, 0], '元に戻した画像は、変更と数えない');
  assert.deepEqual(item, orig);
  assert.deepEqual(r.added, [[], 1920, true]);
  assert.deepEqual(r.copy, [null, 1, true]);
  assert.deepEqual(r.commit, [true, 0, 1, 1, false]);
  await page.close();
});

browserTest('下書きの画像: 失敗と中止で、手順書も保存した画像の件数も変わらない', async ({ url, browser }) => {
  const page = await open(url, browser);
  const r = await page.evaluate(async (FRAME) => {
    const { T } = window;
    const [json, files] = [T.json(), await T.images()];
    const S = window.storageAPI;
    const real = S.imageSave;
    const d = T.bridge.openDraft({ lists: ['c1'] });
    const bad = await T.apply(d, [{ op: 'addImage', stepId: 'c', data: 'data:image/png;base64,AAAA' }, FRAME]);
    const out = { bad: [bad.rejected.length, bad.changes.map((c) => c.kind)] };
    const check = async () => [T.json() === json, await T.images() - files];
    let k = 0;
    S.imageSave = async (u) => (++k === 2 ? { ok: false, error: '容量の上限' } : real(u));
    out.failed = [(await d.commit(T.all(d))).code, await check()];
    const ctrl = new AbortController();
    k = 0;
    S.imageSave = async (u) => { if (++k === 2) ctrl.abort(); return real(u); };
    out.stopped = [await d.commit({ ...T.all(d), signal: ctrl.signal }).then(() => 'ok', (e) => e.code), await check()];
    S.imageSave = real;
    // 大きさの上限。前の画像と合わせて超える時も、下書きは前のまま
    const small = T.bridge.openDraft({ lists: ['c1'], maxImageBytes: 1000 });
    out.full = [await T.apply(small, [FRAME]).then(() => 'ok', (e) => e.code), small.preview().changes.length, await check()];
    small.dispose();
    out.again = (await d.commit(T.all(d))).ok;
    d.dispose();
    const one = T.bridge.openDraft({ lists: ['c1'] });
    await T.apply(one, [Object.assign({}, FRAME, { imageId: 'a#0' })]);
    const now = T.json();
    one.dispose();
    out.disposed = T.json() === now;
    return out;
  }, FRAME);
  assert.deepEqual(r.bad, [1, ['editImage']], '1 枚の失敗は、受け付けなかった操作に入れて続ける');
  assert.deepEqual(r.failed, ['image_failed', [true, 0]]);
  assert.deepEqual(r.stopped, ['cancelled', [true, 0]]);
  assert.deepEqual(r.full, ['draft_full', 0, [true, 0]]);
  assert.deepEqual([r.again, r.disposed], [true, true]);
  await page.close();
});

browserTest('下書き: 入力中の欄は、反映の前に確定し、利用者の文字と入力位置を残す', async ({ url, browser }) => {
  const page = await open(url, browser);
  await page.evaluate(() => window.__clmApp.goEditor('c1'));
  await page.waitForSelector('.item[data-item="a"]');
  await page.focus('.item[data-item="a"] textarea');
  await page.keyboard.type('入力中の文字');
  const r = await page.evaluate(async () => {
    const { T } = window;
    const d = T.bridge.openDraft({ lists: ['c1'] });
    await T.apply(d, [{ op: 'updateStep', stepId: 'a', time: '5' }, { op: 'updateStep', stepId: 'b', time: '5' }]);
    const before = JSON.stringify(T.step('a')).includes('入力中の文字');
    const c = await d.commit(T.all(d));
    d.dispose();
    return { before, ok: c.ok, a: T.step('a'), b: T.step('b').time, unapplied: c.unapplied.length, focus: document.activeElement.tagName, value: document.activeElement.value || document.activeElement.textContent };
  });
  assert.equal(r.before, false, '反映の前は、まだ保存していない文字');
  assert.ok(JSON.stringify(r.a).includes('入力中の文字'));
  assert.deepEqual([r.ok, r.a.time, r.b, r.unapplied], [true, '', '5', 1]);
  assert.match(r.value, /入力中の文字/, '入力位置を戻す');
  await page.close();
});

browserTest('画像の切り出し: 範囲を原寸から切り出して 4 倍まで拡大し、位置の目盛りを付ける', async ({ url, browser }) => {
  const page = await open(url, browser);
  const r = await page.evaluate(async () => {
    const { T } = window;
    const d = T.bridge.openDraft({ lists: ['c1'] });
    const size = async (x) => { const img = new Image(); img.src = `data:${x.mimeType};base64,${x.data}`; await img.decode(); return [img.naturalWidth, img.naturalHeight]; };
    const colorAt = async (x, px, py) => { const img = new Image(); img.src = `data:${x.mimeType};base64,${x.data}`; await img.decode(); const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d'); c.drawImage(img, 0, 0); return [...c.getImageData(px, py, 1, 1).data].slice(0, 3); };
    const out = {};
    const whole = await T.bridge.image('a#0', 1024);
    out.whole = [await size(whole), whole.width, whole.height, whole.area];
    const cut = await d.image('a#0', 1024, { area: { x: 45, y: 45, w: 20, h: 20 } });
    out.cut = [await size(cut), cut.width, cut.height, cut.area];
    out.color = await colorAt(cut, Math.round((55 - 45) / 20 * 1024), Math.round((51 - 45) / 20 * 576));
    const tiny = await d.image('a#0', 1024, { area: { x: 99.5, y: -5, w: 3, h: 6 } });
    out.tiny = [await size(tiny), tiny.area];
    const grid = await d.image('a#0', 1024, { grid: true });
    out.grid = [await size(grid), grid.area, await colorAt(grid, 512, 500)];
    const both = await d.image('a#0', 1024, { area: { x: 45, y: 45, w: 20, h: 20 }, grid: true });
    out.pics = { grid: grid.data, both: both.data };
    out.bad = await d.image('a#0', 1024, { area: { x: 'a', y: 0, w: 1, h: 1 } }).catch((e) => e.message);
    d.dispose();
    return out;
  });
  shot('draft-grid-whole.jpg', r.pics.grid);
  shot('draft-grid-area.jpg', r.pics.both);
  assert.deepEqual(r.whole, [[1024, 576], 1920, 1080, null]);
  assert.deepEqual(r.cut, [[1024, 576], 1920, 1080, { x: 45, y: 45, w: 20, h: 20 }]);
  close(r.color, BLUE, '切り出した所の色');
  assert.deepEqual(r.tiny[0], [156, 88], '2% を 4 倍まで');
  assert.deepEqual([r.tiny[1].x, r.tiny[1].y, Math.round(r.tiny[1].w), Math.round(r.tiny[1].h)], [97.97, 0, 2, 2]);
  assert.deepEqual(r.grid.slice(0, 2), [[1024, 576], null]);
  assert.ok(r.grid[2][2] - r.grid[2][0] > 40, `目盛りの線は青: ${r.grid[2]}`);
  assert.match(r.bad, /画像の範囲は/);
  await page.close();
});

browserTest('今までの適用（MCP連携）: 画像の編集を、1 回の履歴で手順書に入れる。目盛りと下書きの処理は加わらない', async ({ url, browser }) => {
  const page = await open(url, browser);
  const r = await page.evaluate(async (FRAME) => {
    const { T } = window;
    const json = T.json();
    const files = await T.images();
    const full = T.step('a').imagesFull[0];
    const x = await T.bridge.apply([Object.assign({ redo: true }, FRAME)], { checklistId: 'c1' });
    const it = JSON.parse(JSON.stringify(T.step('a')));
    const seen = await T.look(it.imagesFull[0], [[48, 55]]);
    const y = await T.bridge.apply([{ op: 'editImage', imageId: 'a#0', mosaic: [{ x: 10, y: 10, w: 10, h: 10 }] }], { checklistId: 'c1' });
    return { x: [x.rejected.length, x.changes.length, 'drawn' in x], base: it.imageEdits[0].base === full, img: it.images[0].startsWith('img:'), files: await T.images() - files, seen,
      undo: [T.bridge.undo(y.undoId).ok, T.bridge.undo(x.undoId).ok, T.json() === json] };
  }, FRAME);
  assert.deepEqual(r.x, [0, 1, false]);
  assert.deepEqual([r.base, r.img, r.files], [true, true, 5]);
  close(r.seen.at[0], RED, '枠');
  assert.deepEqual(r.undo, [true, true, true]);
  await page.close();
});

// 1 件ずつの［元に戻す］で、画像が失われないか。元の画像は、写しか、写しに描いた画像が 1 枚でもあれば、残っているとみなす
browserTest('下書きの画像: 複製・移動・描画・削除・統合を無作為に重ねても、どの順に 1 件ずつ戻しても画像が失われず、全部戻すと元と同じになる', async ({ url, browser }) => {
  const page = await open(url, browser);
  const seeds = Number(process.env.CLM_SEEDS) || 25;
  const r = await page.evaluate(async (count) => {
    const { T } = window;
    const A = window.__test__;
    const colors = ['#dc2626', '#16a34a', '#2563eb', '#ca8a04'];
    const pairs = [];
    for (const c of colors) {
      const cv = Object.assign(document.createElement('canvas'), { width: 160, height: 90 });
      const g = cv.getContext('2d');
      g.fillStyle = c; g.fillRect(0, 0, 160, 90);
      pairs.push(await A.storeImagePair(cv.toDataURL('image/png')));
    }
    const plain = (lists) => JSON.stringify(lists.map((c) => ({ ...c, updatedAt: 0 })));
    const out = { bad: [], units: 0, linked: 0 };
    for (let seed = 1; seed <= count; seed++) {
      let n = seed * 7919;
      const rand = (k) => { n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff; return Math.floor(n / 2147483648 * k); };
      const pick = (list) => list[rand(list.length)];
      A.store.commit((s) => { s.checklists = [{ id: 'c1', title: '題', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 's1', title: '章', items: [0, 1, 2, 3, 4].map((i) => {
        const p = pairs[i];
        return { id: `k${i}`, text: `手順 ${i}`, done: false, caution: '', note: '', time: '', body: '', images: p ? [p.thumb] : [], imagesFull: p ? [p.full] : [], imageEdits: p ? [null] : [] };
      }) }] }]; });
      const before = JSON.parse(T.json());
      const d = T.bridge.openDraft({ lists: ['c1'] });
      const log = [];
      for (let i = 0; i < 9; i++) {
        const items = d.preview().after[0].sections[0].items;
        const ids = items.flatMap((it) => it.images.map((_, k) => `${it.id}#${k}`));
        if (!ids.length || items.length < 2) break;
        const id = pick(ids);
        const op = [() => ({ op: 'copyImage', imageId: id, toStepId: pick(items).id }), () => ({ op: 'copyImage', imageId: id, toStepId: pick(items).id }), () => ({ op: 'moveImage', imageId: id, toStepId: pick(items).id }),
          () => ({ op: 'editImage', imageId: id, add: [{ type: 'rect', x: 10 + rand(40), y: 10 + rand(40), w: 20, h: 20, width: 4 }] }), () => ({ op: 'editImage', imageId: id, redo: true, add: [{ type: 'rect', x: 10 + rand(40), y: 10, w: 30, h: 20, width: 4 }] }),
          () => ({ op: 'removeImage', imageId: id }), () => ({ op: 'removeImage', imageId: id }), () => (rand(2) ? { op: 'deleteStep', stepId: pick(items).id } : { op: 'mergeSteps', stepId: items[1].id, intoStepId: items[0].id })][rand(8)]();
        log.push(op);
        await T.apply(d, [op]);
      }
      const c = await d.commit(T.all(d));
      d.dispose();
      if (!c.ok) { out.bad.push({ seed, why: c.message }); continue; }
      if (!c.record) continue;
      const { sources } = c.record;
      out.linked += Object.keys(sources).length;
      const rootOf = (ref) => (sources[ref] ? rootOf(sources[ref]) : ref);
      const roots = (lists) => new Set(lists.flatMap((x) => x.sections.flatMap((s) => s.items.flatMap((it) => it.images.map(rootOf)))));
      const kept = [...roots(before)].filter((x) => roots(c.record.after).has(x));
      const ids = c.request.units.filter((u) => u.keys.length).map((u) => u.id);
      out.units += ids.length;
      for (let turn = 0; turn < 4; turn++) {
        const order = ids.map((x) => [rand(1000), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
        let lists = JSON.parse(T.json());
        const undone = new Set();
        for (const id of order) {
          const u = window.CLMChanges.undo(lists, c.request, [id], { undone });
          if (u.failed.length) out.bad.push({ seed, why: u.failed[0].reason, log });
          undone.add(id);
          lists = u.checklists;
          const now = roots(lists);
          if (kept.some((x) => !now.has(x))) out.bad.push({ seed, why: '画像が失われた', log });
        }
        if (plain(lists) !== plain(before)) out.bad.push({ seed, why: '元と違う', log });
      }
    }
    return out;
  }, seeds);
  assert.deepEqual(r.bad.slice(0, 3).map((b) => JSON.stringify(b)), []);
  assert.ok(r.units > seeds && r.linked > seeds / 2, JSON.stringify({ units: r.units, linked: r.linked }));
  if (process.env.CLM_SEEDS) console.log(r.units, r.linked);
  await page.close();
});
