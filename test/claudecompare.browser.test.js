'use strict';
// 「編集案を比べる」の窓を、本物の下書き（aiBridge.openDraft）とつないで Chromium で動かす試験（docs/design-ai-editing.md 7 章。基準 7-4〜7-6）
//   CLM_SHOT=フォルダ を付けて実行すると、窓の画像をそのフォルダに保存する（目で確かめる時に使う）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { browserPage, realClick } = require('./browser-harness');
const { LIMIT, fakeDb } = require('./artifact-harness');

const browserTest = browserPage(test, []);
const BODY = '<ul><li>往復のときは「往復」にチェックを付ける</li><li>金額は片道ではなく、実際に払った合計を入れる</li></ul>';
const RECT = { x: 60, y: 70, w: 13, h: 9 }; // 画像の［確認へ進む］の位置（%）

// Claude 版の編集画面を、偽のデータベースで開く。手順 4（b）に、入力画面の画像を 1 枚入れておく
async function open(url, browser, { width = 1366, height = 768, theme = 'light' } = {}) {
  const page = await browser.newPage();
  await (page.setViewportSize || page.setViewport).call(page, { width, height });
  if (page.emulateMedia) await page.emulateMedia({ colorScheme: theme }); // 配色は、パソコンの設定に合わせて切り替わる
  else await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
  await (page.addInitScript || page.evaluateOnNewDocument).call(page, `{
    const LIMIT = ${LIMIT};
    window.__test__ = {};
    window.testDb = (${fakeDb})();
    window.claude = { use: async (name) => (name === 'db' ? window.testDb : null) };
  }`);
  await page.goto(url + '/');
  await page.waitForFunction(() => window.__test__ && window.__test__.store && window.__clmApp);
  await page.evaluate(async ({ BODY, RECT }) => {
    const A = window.__test__;
    const cv = Object.assign(document.createElement('canvas'), { width: 1440, height: 900 });
    const g = cv.getContext('2d');
    const box = (x, y, w, h, fill, line) => { g.fillStyle = fill; g.fillRect(x, y, w, h); if (line) { g.strokeStyle = line; g.lineWidth = 2; g.strokeRect(x, y, w, h); } };
    const say = (t, x, y, size, color) => { g.fillStyle = color; g.font = `${size}px sans-serif`; g.fillText(t, x, y); };
    box(0, 0, 1440, 900, '#f1f3f5'); box(0, 0, 1440, 80, '#0f766e'); say('経費精算システム', 40, 52, 30, '#fff');
    box(100, 170, 1240, 600, '#fff', '#e2e8f0'); say('交通費の入力', 140, 236, 32, '#111');
    ['利用日', '区間', '金額(円)', '目的'].forEach((t, i) => { say(t, 140, 316 + i * 80, 22, '#475569'); box(330, 285 + i * 80, 420, 50, '#fff', '#94a3b8'); });
    say('2,640', 350, 485, 24, '#111');
    const at = (r) => [r.x * 14.4, r.y * 9, r.w * 14.4, r.h * 9];
    box(...at({ ...RECT, x: 45 }), '#fff', '#0f766e'); say('一時保存', 693, 678, 24, '#0f766e');
    box(...at(RECT), '#0f766e'); say('確認へ進む', 897, 678, 24, '#fff');
    window.formUrl = cv.toDataURL('image/png');
    const pair = await A.storeImagePair(window.formUrl);
    const item = (id, text, more) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', images: [], body: '' }, more);
    A.store.commit((s) => {
      s.checklists = [{ id: 'c1', title: '交通費を精算する手順', type: 'template', createdAt: 1, updatedAt: 1000, sections: [
        { id: 's1', title: '準備', items: [item('a', '領収書と経路を確かめる'), item('a2', 'システムにログインする'), item('a3', 'メニューの「交通費精算」を押す')] },
        { id: 's2', title: '入力', items: [item('b', '金額と目的を入力して「確認へ進む」を押す', { body: BODY, images: [pair.thumb], imagesFull: [pair.full], imageEdits: [null] }), item('c', '内容を確かめて「申請する」を押す')] }] }];
    });
    await A.store.flushPending();
    window.__clmApp.goEditor('c1');
    window.__clmApp.showStep('c1', 'b');
    const ranges = [{ id: 'r1', kind: 'text', checklistId: 'c1', stepId: 'b', field: 'body', quote: '金額は片道ではなく、実際に払った合計を入れる' }, { id: 'r2', kind: 'image', checklistId: 'c1', stepId: 'b', index: 0, rect: RECT }];
    // 範囲の置き換えは、開発役 A の部品がつながるまで、文字の置き換えで代える
    const apply = (d, ops) => d.apply(ops.map((o) => (o.op === 'replaceRange' ? { op: 'updateStep', stepId: 'b', body: BODY.replace(ranges[0].quote, o.text) } : o)), { checklistId: 'c1' });
    window.CLMCompare.LIMITS.hold = 0; // 続けて押した操作を受け付けない時間は、専用の試験で確かめる
    window.K = {
      ranges,
      json: () => JSON.stringify(A.store.state.checklists),
      step: (id) => A.store.state.checklists[0].sections.flatMap((s) => s.items).find((x) => x.id === id),
      async images() { await A.store.flushPending(); return [...window.testDb.docs.keys()].filter((k) => k.startsWith('images/') && k.split('/').length === 2).length; },
      // 案を用意して窓を開く。選び終わると、承認の代わりにすべての変更を反映する
      async start(commands, { more, withRanges = true } = {}) {
        const K = window.K;
        K.before = K.json();
        K.depth = A.store.undoStack.length;
        K.plans = window.CLMPlans.create({ open: () => window.__clmApp.aiBridge.openDraft({ lists: ['c1'] }), apply, ranges: withRanges ? ranges : [], here: 'c1' });
        K.added = await K.plans.add(commands);
        K.ctrl = new AbortController();
        K.result = null;
        window.CLMCompare.open({ plans: K.plans, more, signal: K.ctrl.signal }).then(async (choice) => {
          const d = K.plans.choose(choice);
          if (!d) { K.plans.dispose(); K.result = { choice, committed: null }; return; }
          const { dropped } = d.rebase();
          const { request } = d.preview();
          const committed = await d.commit({ request, unitIds: window.CLMApproval.allUnits(request), ready: async () => { if (document.querySelector('.modal-overlay')) throw new Error('窓が開いたまま反映しようとした'); } });
          K.plans.dispose();
          K.result = { choice, committed, dropped, depth: A.store.undoStack.length - K.depth };
        }).catch((e) => { K.plans.dispose(); K.result = { error: e.code || e.message }; });
      },
    };
  }, { BODY, RECT });
  const ui = {
    page,
    text: () => page.evaluate(() => { const d = document.querySelector('.cmp-dialog'); return d && { lead: d.querySelectorAll('p')[0].textContent, rest: d.querySelectorAll('p')[1].textContent, msg: d.querySelector('.cmp-msg').textContent, go: d.querySelector('[type=submit]').textContent,
      titles: [...d.querySelectorAll('.cmp-title')].map((x) => x.textContent), cells: [...d.querySelectorAll('.cmp-card')].map((c) => [...c.querySelectorAll('.cmp-cell')].map((x) => x.textContent)), focus: document.activeElement.value || document.activeElement.textContent }; }),
    press: (label, times) => realClick(page, (t) => [...document.querySelectorAll('.cmp-dialog .btn')].find((b) => !b.hidden && b.textContent === t), label, times),
    result: async () => { await page.waitForFunction(() => window.K.result); return page.evaluate(() => window.K.result); },
    ready: () => page.waitForFunction(() => { const l = [...document.querySelectorAll('.cmp-pics img')]; return document.querySelector('.cmp-dialog') && l.every((i) => i.complete && i.naturalWidth); }),
    async shot(name) { if (process.env.CLM_SHOT) await page.screenshot({ path: path.join(process.env.CLM_SHOT, `${name}.png`) }); },
  };
  return ui;
}
const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const put = (t) => ({ op: 'replaceRange', range: 'r1', text: t });
const draw = (...add) => ({ op: 'editImage', imageId: 'b#0', add });
const FRAME = { type: 'rect', x: 59, y: 68.5, w: 15, h: 12, width: 4 };
const TEXTS = [plan('p1', 1, '短くまとめる', put('往復で払った合計の金額を入力する。')), plan('p1', 2, '例を付ける', put('往復で払った合計の金額を入力する。例: 片道 1,320 円なら「2,640」。')),
  plan('p1', 3, '間違いやすい点を書く', put('往復で払った合計の金額を入力する。片道の金額を入れると、差し戻される。'))];
const PICS = [plan('p2', 1, '赤い枠で囲む', draw(FRAME)), plan('p2', 2, '矢印で指す', draw({ type: 'arrow', x1: 44, y1: 56, x2: 60, y2: 70, width: 5 })), plan('p2', 3, '枠と番号を付ける', draw(FRAME, { type: 'number', x: 59, y: 68.5, n: 1 }))];

browserTest('文章と画像の 2 か所: キーだけで選び、選び直し、1 回で反映して、［元に戻す］1 回で戻る', async ({ url, browser }) => {
  const ui = await open(url, browser);
  const { page } = ui;
  const files = await page.evaluate(() => window.K.images());
  await page.evaluate((c) => window.K.start(c, { more: async () => ({ ok: false }) }), TEXTS.concat(PICS));
  await ui.ready();
  let t = await ui.text();
  assert.equal(t.lead, '手順 4 の本文（1 / 2 か所目）。選んだ案だけを手順書に反映します。');
  assert.equal(t.rest, '残り 1 か所を選ぶと、手順書に反映します。');
  assert.deepEqual(t.titles, ['今の内容', '案 1　短くまとめる', '案 2　例を付ける', '案 3　間違いやすい点を書く']);
  assert.deepEqual([t.cells[0], t.cells[1], t.go, t.focus], [['金額は片道ではなく、実際に払った合計を入れる'], ['往復で払った合計の金額を入力する。'], '案 1 を選んで次へ', '編集案を比べる']);
  // 開いた直後は見出しに入力先があり、Enter・Space を続けて押しても決まらない。矢印で案へ移る
  await page.waitForTimeout?.(600);
  for (const key of ['Enter', 'Enter', 'Space', 'Enter']) await page.keyboard.press(key);
  assert.equal((await ui.text()).lead, t.lead);
  await page.keyboard.press('ArrowRight');
  assert.deepEqual([(await ui.text()).focus, (await ui.text()).go], ['1', '案 1 を選んで次へ']);
  await page.keyboard.press('ArrowRight');
  await ui.shot('01_文章_1366x768_明');
  assert.equal((await ui.text()).go, '案 2 を選んで次へ', '選ぶ場所が残っている間は、反映すると読める名前にしない');
  await page.keyboard.press('Escape');
  assert.match((await ui.text()).msg, /反映しない/);
  await page.keyboard.press('Enter');
  await ui.ready();
  t = await ui.text();
  assert.equal(t.lead, '手順 4 の画像 1（2 / 2 か所目）。囲んだ範囲の周りを拡大しています。選んだ案だけを手順書に反映します。');
  assert.deepEqual([t.rest, t.go], ['選び終わると、前の 1 か所で選んだ案も、まとめて手順書に反映します。', '案 1 を反映する']);
  await ui.shot('02_画像_1366x768_明');
  assert.equal(await page.evaluate(() => window.K.json() === window.K.before), true, '最後の場所を選ぶまで、手順書は変わらない');
  // 前の場所に戻ると、選んだ案が残っている。Tab は窓の中を回る
  const stops = [];
  for (let i = 0; i < 6; i++) { await page.keyboard.press('Tab'); stops.push((await ui.text()).focus); }
  assert.deepEqual(stops, ['1', 'すべて反映しない', '前の場所に戻る', '反映しない', '別の案を作る', '案 1 を反映する']);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  t = await ui.text();
  assert.deepEqual([t.lead.slice(0, 8), t.focus], ['手順 4 の本文', '編集案を比べる']);
  await page.keyboard.press('ArrowRight');
  assert.equal((await ui.text()).focus, '2');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await ui.ready();
  await page.keyboard.press('Enter');
  assert.equal((await ui.text()).go, '案 1 を反映する', '次の場所も、見ないうちに決めない');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  const r = await ui.result();
  assert.deepEqual([Object.values(r.choice), r.committed.ok, r.dropped, r.depth, r.committed.unapplied], [[3, 1], true, [], 1, []]);
  const after = await page.evaluate(async () => {
    const K = window.K;
    const b = K.step('b');
    const img = new Image();
    img.src = await window.__clmApp.resolveImageAsync(b.imagesFull[0]);
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d');
    c.drawImage(img, 0, 0);
    const out = { body: b.body, shapes: b.imageEdits[0].objects.length, dot: [...c.getImageData(Math.round(img.naturalWidth * 0.59), Math.round(img.naturalHeight * 0.74), 1, 1).data].slice(0, 3), files: await K.images(), draft: /draft:\d/.test(K.json()), focus: !document.querySelector('.modal-overlay') };
    window.__test__.store.undo();
    out.back = K.json() === K.before;
    return out;
  });
  assert.equal(after.body, BODY.replace('金額は片道ではなく、実際に払った合計を入れる', '往復で払った合計の金額を入力する。片道の金額を入れると、差し戻される。'));
  assert.ok(after.dot[0] > 200 && after.dot[1] < 110, `枠の色 ${after.dot}`);
  assert.deepEqual([after.shapes, after.files - files, after.draft, after.focus, after.back], [1, 2, false, true, true]);
  await page.close();
});

browserTest('反映しない・1 案だけ・複数の行: 選ばなかった場所は変えない。すべて［反映しない］なら手順書も履歴も変わらない', async ({ url, browser }) => {
  const ui = await open(url, browser);
  const { page } = ui;
  const more = [plan('x', 1, 'まとめて直す', { op: 'updateStep', stepId: 'b', text: '金額を入力する', note: '片道の金額は入れない', body: '<p>合計を入れる。</p><table><tbody><tr><td>片道</td><td>1,320</td></tr></tbody></table>' }), plan('y', 1, '見出しを直す', { op: 'updateStep', stepId: 'c', text: '申請する' })];
  await page.evaluate((c) => window.K.start(c, { withRanges: false }), more);
  await ui.ready();
  let t = await ui.text();
  assert.equal(t.lead, '手順 4 の内容・メモ・本文（1 / 2 か所目）。選んだ案だけを手順書に反映します。');
  assert.deepEqual([t.titles.length, t.cells[0].length, t.go], [2, 3, '案 1 を選んで次へ']);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.cmp-dialog table').length), 1);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.cmp-dialog .btn')].some((b) => b.textContent === '別の案を作る')), false, '送信の関数がない時は表示しない');
  await ui.shot('03_一案だけ_1366x768_明');
  await ui.press('反映しない');
  t = await ui.text();
  assert.deepEqual([t.rest, t.go], ['', '案 1 を反映する'], '前の場所で選んだ案がない時は、まとめて反映する文を表示しない');
  await ui.press('案 1 を反映する');
  const r = await ui.result();
  assert.deepEqual([Object.values(r.choice), r.committed.ok, r.depth], [[null, 1], true, 1]);
  assert.deepEqual(await page.evaluate(() => [window.K.step('b').note, window.K.step('c').text]), ['', '申請する']);
  await page.evaluate((c) => { window.K.result = null; return window.K.start(c); }, TEXTS);
  await ui.press('反映しない');
  assert.equal((await ui.result()).committed, null);
  assert.deepEqual(await page.evaluate(() => [window.K.json() === window.K.before, window.__test__.store.undoStack.length === window.K.depth]), [true, true]);
  await page.close();
});

browserTest('別の案を作る: 成功で入れ替え、失敗で前の案を残す。作っている間も選べる。止めると窓が閉じる', async ({ url, browser }) => {
  const ui = await open(url, browser);
  const { page } = ui;
  await page.evaluate(([c, next]) => window.K.start(c, { more: (id, signal) => {
    window.K.asked = { text: window.K.plans.moreText(id), signal };
    return new Promise((done, fail) => { window.K.answer = async (kind) => { if (kind === 'throw') fail(new Error('混み合っています')); else done(await window.K.plans.replace(id, kind === 'ok' ? next : [], { signal })); }; });
  } }), [TEXTS, [plan('p1', 1, '表にする', put('片道 1,320 円、往復 2,640 円')), plan('p1', 2, '問いかける', put('往復の合計になっていますか。'))]]);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await ui.press('別の案を作る');
  assert.match((await ui.text()).msg, /前の案も選べます/);
  await ui.shot('04_別の案を作っている間_1366x768_明');
  await page.evaluate(() => window.K.answer('throw'));
  await page.waitForFunction(() => document.querySelector('.cmp-msg.is-error'));
  let t = await ui.text();
  assert.deepEqual([t.msg, t.titles.length, t.go], ['別の案を作れませんでした。前の案から選んでください。（混み合っています）', 4, '案 2 を反映する']);
  await ui.press('別の案を作る');
  await page.evaluate(() => window.K.answer('empty'));
  await page.waitForFunction(() => document.querySelector('.cmp-msg.is-error'));
  assert.equal((await ui.text()).titles[1], '案 1　短くまとめる');
  await ui.press('別の案を作る');
  await page.evaluate(() => window.K.answer('ok'));
  await page.waitForFunction(() => /表示しました/.test(document.querySelector('.cmp-msg').textContent));
  t = await ui.text();
  assert.deepEqual([t.titles, t.go, t.focus], [['今の内容', '案 1　表にする', '案 2　問いかける'], '案 1 を反映する', '編集案を比べる']);
  assert.match(await page.evaluate(() => window.K.asked.text), /手順 4 の本文[\s\S]*短くまとめる/);
  // 作っている間に選ぶと、送信を止めて反映する
  await ui.press('別の案を作る');
  await ui.press('案 1 を反映する');
  const r = await ui.result();
  assert.deepEqual([r.committed.ok, r.depth, await page.evaluate(() => window.K.asked.signal.aborted)], [true, 1, true]);
  assert.match(await page.evaluate(() => window.K.step('b').body), /片道 1,320 円、往復 2,640 円/);
  await page.evaluate((c) => { window.__test__.store.undo(); return window.K.start(c); }, TEXTS);
  await page.evaluate(() => window.K.ctrl.abort());
  assert.deepEqual([await ui.result(), await page.evaluate(() => [!!document.querySelector('.modal-overlay'), window.K.json() === window.K.before])], [{ error: 'cancelled' }, [false, true]]);
  await page.close();
});

browserTest('窓を開いた直後から続けて押しても、0.5 秒を過ぎたら進む。すべて反映しない は、場所が 2 か所以上の時だけ表示し、Esc の案内にも書く', async ({ url, browser }) => {
  const ui = await open(url, browser);
  const { page } = ui;
  // ボタンを受け付けない時間は、画面の時計を試験が進めて確かめる（遅い計算機でも、同じ結果にするため）
  await page.evaluate(() => { window.time = 1e6; performance.now = () => window.time; });
  const wait = (ms) => page.evaluate((n) => { window.time += n; }, ms);
  const quit = () => page.evaluate(() => [...document.querySelectorAll('.cmp-dialog .btn')].map((b) => b.textContent)[0]);
  await page.evaluate((c) => { window.CLMCompare.LIMITS.hold = 500; return window.K.start(c); }, TEXTS.concat(PICS));
  await page.waitForSelector('.cmp-dialog');
  await ui.press('案 1 を選んで次へ', 1);
  assert.match((await ui.text()).go, /次へ/, '開いた直後は、進まない');
  await wait(520);
  await ui.press('案 1 を選んで次へ', 2);
  assert.equal((await ui.text()).go, '案 1 を反映する');
  await ui.press('案 1 を反映する', 3);
  assert.ok(await ui.text(), 'ダブルクリックの 2 回目では、反映しない');
  await page.keyboard.press('Escape');
  assert.equal((await ui.text()).msg, '案を選んで進むか、やめる時は［すべて反映しない］を押してください。');
  await wait(520);
  assert.equal(await quit(), 'すべて反映しない');
  await ui.press('すべて反映しない', 4);
  assert.deepEqual([await ui.result(), await page.evaluate(() => [!!document.querySelector('.modal-overlay'), window.K.json() === window.K.before])], [{ choice: {}, committed: null }, [false, true]]);
  await page.evaluate((c) => window.K.start(c), TEXTS);
  await page.waitForSelector('.cmp-dialog');
  assert.notEqual(await quit(), 'すべて反映しない', '場所が 1 か所の時は、［反映しない］が同じ働きをする');
  await page.keyboard.press('Escape');
  assert.equal((await ui.text()).msg, '案を選んで反映するか、［反映しない］を押してください。');
  await page.close();
});

browserTest('窓の配置: 幅 700〜1920px で、ボタンの行が崩れない', async ({ url, browser }) => {
  for (const [width, height] of [[700, 700], [760, 700], [820, 700], [899, 700], [901, 700], [1000, 700], [1366, 768], [1920, 1080]]) {
    const ui = await open(url, browser, { width, height, theme: 'light' });
    const { page } = ui;
    await page.evaluate((c) => window.K.start(c, { more: () => new Promise(() => {}) }), TEXTS.concat(PICS, [plan('p3', 1, '短く', { op: 'updateStep', stepId: 'c', text: '申請する' })]));
    await ui.press('案 1 を選んで次へ');
    const rowOf = () => page.evaluate(() => {
      const d = document.querySelector('.cmp-dialog').getBoundingClientRect();
      const l = [...document.querySelectorAll('.cmp-dialog .btn')].map((b) => [b.textContent, b.getBoundingClientRect()]);
      return { names: l.map((x) => x[0]), lines: new Set(l.map((x) => Math.round(x[1].top))).size, inside: l.every(([, r]) => r.left >= d.left && r.right <= d.right), left: Math.round(l[0][1].left - d.left) < 40 };
    });
    assert.deepEqual(await rowOf(), { names: ['すべて反映しない', '前の場所に戻る', '反映しない', '別の案を作る', '案 1 を選んで次へ'], lines: 1, inside: true, left: true }, `幅 ${width}`);
    await ui.shot(`08_ボタンの行_${width}`);
    await ui.press('別の案を作る');
    assert.deepEqual([(await rowOf()).lines, (await rowOf()).inside], [1, true], `幅 ${width}（作っている間）`);
    await page.close();
  }
});

browserTest('比べている間に利用者が手順書を直した時: その手順の案は反映せず、ほかの場所は反映する', async ({ url, browser }) => {
  const ui = await open(url, browser);
  const { page } = ui;
  await page.evaluate((c) => window.K.start(c), TEXTS.concat(plan('p3', 1, '短く', { op: 'updateStep', stepId: 'c', text: '申請する' })));
  await page.evaluate(() => window.__test__.store.commit((s) => { s.checklists[0].sections[1].items[0].body = '<p>利用者が直した本文</p>'; s.checklists[0].sections[0].items.push({ id: 'n', text: '利用者が足した手順', done: false, note: '', time: '', images: [], body: '' }); }));
  await ui.press('案 1 を選んで次へ');
  await ui.press('案 1 を反映する');
  const r = await ui.result();
  assert.deepEqual([r.dropped.length, r.dropped[0].reason, r.committed.ok, r.depth], [1, 'Claude に送った後に編集されたため、反映しませんでした。', true, 2], '履歴は、利用者の編集と反映の 2 回');
  assert.deepEqual(await page.evaluate(() => [window.K.step('b').body, window.K.step('c').text, window.K.step('n').text]), ['<p>利用者が直した本文</p>', '申請する', '利用者が足した手順']);
  await page.evaluate(() => window.__test__.store.undo());
  assert.deepEqual(await page.evaluate(() => [window.K.step('b').body, window.K.step('c').text]), ['<p>利用者が直した本文</p>', '内容を確かめて「申請する」を押す']);
  await page.close();
});

// 画像をコピーし、コピーに描き、元の画像を消す案を 2 か所で選ぶ。描いたつながりは、案の下書きごとに分かれている
browserTest('2 か所の案がどちらも、コピーした画像に描いて元を消す時: どの順に 1 件ずつ戻しても画像が失われず、全部戻すと元と同じになる', async ({ url, browser }) => {
  const { page } = await open(url, browser);
  for (const split of [false, true]) { // split: コピーして描く案と、元の画像を消す案を、別の場所で選ぶ
    const r = await page.evaluate(async ([FRAME, split]) => {
      const A = window.__test__;
      const K = window.K;
      const [one, two] = [await A.storeImagePair(window.formUrl), await A.storeImagePair(window.formUrl)];
      A.store.commit((s) => {
        const [x, y] = s.checklists[0].sections.map((sec) => sec.items);
        Object.assign(x[2], { images: [two.thumb], imagesFull: [two.full], imageEdits: [null] });
        Object.assign(y[0], { images: [one.thumb], imagesFull: [one.full], imageEdits: [null] });
      });
      const before = JSON.parse(K.json());
      const S = window.CLMPlans.create({ open: () => window.__clmApp.aiBridge.openDraft({ lists: ['c1'] }), apply: (d, o) => d.apply(o, { checklistId: 'c1' }), here: 'c1' });
      const copy = (place, imageId, toStepId) => ({ op: 'plan', place, plan: 1, title: '移して囲む', operations: [{ op: 'copyImage', imageId, toStepId }] });
      const remove = (imageId) => ({ op: 'removeImage', imageId });
      const added = await S.add(split ? [copy('1', 'b#0', 'c'), { op: 'plan', place: '2', plan: 1, title: '消す', operations: [remove('b#0')] }] : [copy('1', 'b#0', 'c'), copy('2', 'a3#0', 'a2')]);
      const [p, q] = S.places().map((x) => x.plans[0].draft);
      const draw = async (d, imageId, more) => (await d.apply([{ op: 'editImage', imageId, add: [FRAME] }].concat(more), { checklistId: 'c1' })).rejected.length;
      const rejected = await draw(p, 'c#0', split ? [] : [remove('b#0')]) + (split ? 0 : await draw(q, 'a2#0', [remove('a3#0')]));
      const d = S.choose(Object.fromEntries(S.places().map((x) => [x.id, 1])));
      const { request } = d.preview();
      const c = await d.commit({ request, unitIds: window.CLMApproval.allUnits(request) });
      S.dispose();
      const pictures = (lists) => lists[0].sections.flatMap((s) => s.items).reduce((n, it) => n + it.images.length, 0);
      const plain = (lists) => JSON.stringify(lists.map((x) => ({ ...x, updatedAt: 0 })));
      const ids = c.request.units.filter((u) => u.keys.length).map((u) => u.id);
      const counts = [ids, ids.slice().reverse()].map((order) => {
        let lists = A.store.state.checklists;
        const undone = new Set();
        const out = order.map((id) => { const u = window.CLMChanges.undo(lists, c.request, [id], { undone }); undone.add(id); lists = u.checklists; return pictures(lists); });
        return { out, back: plain(lists) === plain(before) };
      });
      const all = plain(window.CLMChanges.undo(A.store.state.checklists, c.request, ids).checklists) === plain(before);
      const after = pictures(A.store.state.checklists);
      A.store.undo();
      return { places: added.places, rejected, ok: c.ok, asked: request.units.length, after, had: pictures(before), counts, all, undo: K.json() === JSON.stringify(before), linked: Object.keys(c.record.sources).length };
    }, [FRAME, split]);
    const units = split ? 1 : 2;
    const had = 2;
    const order = { out: Array(units).fill(had), back: true };
    assert.deepEqual(r, { places: 2, rejected: 0, ok: true, asked: units, after: had, had, counts: [order, order], all: true, undo: true, linked: split ? 1 : 2 }, `split ${split}`);
  }
  await page.close();
});

browserTest('窓の配置: 1366×768 と 1920×1080 で、今の内容と 3 案とボタンが画面に収まる。長い案は中だけを送る', async ({ url, browser }) => {
  const long = Array.from({ length: 14 }, (_, i) => `<p>${i + 1} 番目の段落です。往復で払った合計の金額を入力してから、目的を書きます。</p>`).join('');
  for (const [width, height] of [[1366, 768], [1920, 1080]]) {
    for (const theme of ['light', 'dark']) {
      const ui = await open(url, browser, { width, height, theme });
      const { page } = ui;
      const name = `${width}x${height}_${theme === 'dark' ? '暗' : '明'}`;
      const fits = () => page.evaluate(() => {
        const inside = (r) => r.top >= 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
        const d = document.querySelector('.cmp-dialog');
        const s = d.querySelector('.cmp-scroll');
        return { dialog: inside(d.getBoundingClientRect()), buttons: [...d.querySelectorAll('.btn')].filter((b) => !b.hidden).every((b) => inside(b.getBoundingClientRect())),
          cards: [...d.querySelectorAll('.cmp-card')].every((c) => { const r = c.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.width >= 190; }), tall: s.scrollHeight > s.clientHeight + 1, wide: s.scrollWidth > s.clientWidth + 1 };
      });
      await page.evaluate((c) => window.K.start(c, { more: async () => ({ ok: false }) }), TEXTS.concat(PICS));
      await ui.ready();
      assert.deepEqual(await fits(), { dialog: true, buttons: true, cards: true, tall: false, wide: false }, `${name} 文章`);
      await ui.shot(`05_文章_${name}`);
      await ui.press('案 1 を選んで次へ');
      await ui.ready();
      assert.deepEqual(await fits(), { dialog: true, buttons: true, cards: true, tall: false, wide: false }, `${name} 画像`);
      await ui.shot(`06_画像_${name}`);
      await page.evaluate(() => window.K.ctrl.abort());
      await ui.result();
      await page.evaluate(([c]) => window.K.start(c, { withRanges: false, more: async () => ({ ok: false }) }), [[1, 2, 3].map((n) => plan('p1', n, `長い案 ${n}`, { op: 'updateStep', stepId: 'b', text: `入力する ${n}`, body: long.slice(0, long.length * n / 3 | 0).replace(/<[^>]*$|<p>[^<]*$/, '') }, draw({ ...FRAME, width: n * 3 })))]);
      await ui.ready();
      const f = await fits();
      assert.deepEqual([f.dialog, f.buttons, f.cards, f.wide], [true, true, true, false], `${name} 長い案`);
      if (height === 768) assert.equal(f.tall, true);
      await ui.shot(`07_長い案_${name}`);
      await page.close();
    }
  }
});
