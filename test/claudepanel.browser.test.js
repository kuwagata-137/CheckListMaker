'use strict';
// 指示欄と、本物の下書き（aiBridge.openDraft）・承認の件数（CLMApproval）をつないだ試験（docs/design-ai-editing.md 12 章・14.9）
// 偽物は Claude とデータベースだけ。画像の描画を含むため、Chromium で動かす
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');
const { LIMIT, fakeDb } = require('./artifact-harness');

const browserTest = browserPage(test, []);
const row = (...x) => x.map((v) => JSON.stringify(v)).join('\n');
const DONE = { done: true, summary: '直しました。' };
const GOOD = { x: 49, y: 49, w: 12, h: 12 }; // 見本の画像の「申請する」（50〜60%）を囲む位置
const note = (stepId, text) => ({ op: 'updateStep', stepId, note: text });

// 手順 a〜d（a と b に画像が 1 枚ずつ）を開き、指示欄を表示する
async function open({ url, browser }) {
  const page = await browser.newPage();
  await (page.addInitScript || page.evaluateOnNewDocument).call(page, `{
    const LIMIT = ${LIMIT};
    window.testDb = (${fakeDb})();
    window.sent = [];
    window.answers = [];
    // 返事: 文字、{ code }（失敗）、{ hang: true }（返事をしない）。図形の ID は __SHAPE__ と書く
    const sample = async (prompt, o) => {
      window.sent.push({ prompt, images: (o.images || []).length });
      const a = window.answers.shift();
      if (!a) throw new Error('返事を用意していない送信');
      if (a.hang) await new Promise((_, no) => o.signal.addEventListener('abort', () => no(Object.assign(new Error('x'), { code: 'cancelled' }))));
      if (a.code) throw Object.assign(new Error('x'), { code: a.code });
      const shape = /"shapes":\\[\\{"id":"([^"]+)"/.exec(prompt);
      return { text: a.replace('__SHAPE__', shape ? shape[1] : ''), truncated: false };
    };
    sample.json = async () => ({});
    sample.limits = async () => ({ maxPromptBytes: 262144, images: { mediaTypes: ['image/jpeg', 'image/png'], maxCount: 4, maxInputBytes: 5000000 } });
    window.claude = { use: async (name) => ({ db: window.testDb, sample }[name] || null) };
    window.__test__ = {};
  }`);
  await page.goto(url + '/');
  await page.waitForFunction(() => window.__test__.store && window.__clmApp && document.getElementById('cp-panel'));
  await page.evaluate(async () => {
    const A = window.__test__;
    const shot = async (label) => {
      const cv = Object.assign(document.createElement('canvas'), { width: 1200, height: 800 });
      const g = cv.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, 1200, 800);
      g.fillStyle = '#0000ff'; g.fillRect(600, 400, 120, 80);
      g.fillStyle = '#000000'; g.font = '24px sans-serif'; g.fillText(label, 60, 80);
      return A.storeImagePair(cv.toDataURL('image/png'));
    };
    const item = (id, text, pair) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', body: '', images: [] }, pair && { images: [pair.thumb], imagesFull: [pair.full], imageEdits: [null] });
    const items = [item('a', '申請する', await shot('申請')), item('b', '確認する', await shot('確認')), item('c', '旧システムを開く'), item('d', '旧システムで印刷する')];
    A.store.commit((s) => { s.checklists = [{ id: 'c1', title: '経費精算', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 's1', title: '申請', items }] }]; });
    await A.store.flushPending();
    window.__clmApp.goEditor('c1');
    window.__clmClaudePanel.setOpen(true);
  });
  await page.waitForSelector('#app .item.is-open');
  const run = (fn, ...a) => page.evaluate(fn, ...a);
  const t = {
    page, run,
    press: (label, root = '.cp-panel') => run(([l, r]) => { [...document.querySelectorAll(`${r} button`)].filter((b) => b.textContent === l && !b.disabled).pop().click(); }, [label, root]),
    async send(text, ...answers) {
      await run(([v, list]) => {
        window.answers.push(...list);
        document.getElementById('cp-dedupe').checked = false;
        const mode = document.getElementById('cp-revise-mode');
        if (mode.checked) mode.click();
        const box = document.getElementById('cp-instr');
        box.value = v;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('.cp-send .btn.primary').click();
      }, [text, answers]);
    },
    card: (sel) => page.waitForSelector(`.cp-log ${sel}`),
    idle: async () => { await page.waitForFunction(() => document.querySelector('.cp-status').hidden && document.querySelector('.cp-entry')); return run(() => [...document.querySelectorAll('.cp-entry')].pop().textContent); },
    // 手順書の JSON・元に戻す履歴の数・保存した画像の数
    state: () => run(async () => {
      const A = window.__test__;
      await A.store.flushPending();
      return { json: JSON.stringify(A.store.state.checklists), depth: A.store.undoStack.length, images: [...window.testDb.docs.keys()].filter((k) => /^images\/[^/]+$/.test(k)).length, drafts: JSON.stringify(A.store.state).includes('draft:') };
    }),
    items: () => run(() => window.__test__.store.state.checklists[0].sections[0].items.map((x) => ({ id: x.id, text: x.text, note: x.note }))),
    // 手順の画像の、割合の位置の色
    color: (id, x, y) => run(async ([i, px, py]) => {
      const A = window.__test__;
      const it = A.store.state.checklists[0].sections[0].items.find((v) => v.id === i);
      const img = new Image();
      img.src = await window.__clmApp.resolveImageAsync(it.imagesFull[0] || it.images[0]);
      await img.decode();
      const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d');
      c.drawImage(img, 0, 0);
      return [...c.getImageData(Math.round(px * img.naturalWidth / 100), Math.round(py * img.naturalHeight / 100), 1, 1).data].slice(0, 3);
    }, [id, x, y]),
    undo: () => run(() => { window.__test__.store.undo(); }),
  };
  return t;
}
const isRed = ([r, g, b]) => r > 200 && g < 130 && b < 130;
const frame = (area, id = 'a') => ({ op: 'editImage', imageId: `${id}#0`, add: [Object.assign({ type: 'rect' }, area)] });

browserTest('指示欄と本物の下書き: 枠を付け、確かめて位置を直し、1 回で反映する。元に戻すと、画像も元に戻る', async (s) => {
  const t = await open(s);
  const before = await t.state();
  await t.send('この手順の画像のボタンに枠を付けて', row(frame({ x: 20, y: 20, w: 12, h: 12 }), DONE),
    row({ op: 'editImage', imageId: 'a#0', update: [Object.assign({ id: '__SHAPE__' }, GOOD)] }, { done: true }), row({ image: 'a#0', ok: true }, { done: true }));
  const text = await t.idle();
  assert.match(text, /付けた枠を画像で確かめ、位置を 1 回直しました。/);
  assert.deepEqual(await t.run(() => window.sent.map((x) => x.images)), [1, 2, 2]);
  const after = await t.state();
  assert.equal(after.depth, before.depth + 1);
  assert.equal(after.drafts, false, '下書きの画像の参照を残さない');
  assert.ok(isRed(await t.color('a', GOOD.x, 55)), '直した位置に枠がある');
  assert.ok(!isRed(await t.color('a', 20, 26)), '初めの位置の枠は残らない');
  await t.undo();
  assert.equal((await t.state()).json, before.json);
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 反映の前の確認で、変更箇所の画像を表示する。中止・反映しないでは、手順書と保存した画像を変えない', async (s) => {
  const t = await open(s);
  const before = await t.state();
  const answers = [row({ op: 'deleteStep', stepId: 'c' }, { op: 'deleteStep', stepId: 'd' }, frame(GOOD), note('b', 'メモ'), DONE), row({ image: 'a#0', ok: true }, { done: true })];
  await t.send('旧システムの手順を消し、画像のボタンに枠を付けて', ...answers);
  await t.card('.cc-approval');
  const card = await t.run(() => document.querySelector('.cc-approval').textContent);
  assert.match(card, /手順を 2 件削除・メモを 1 件変更・画像を 1 件変更します。/);
  assert.match(card, /手順 3　旧システムを開く[^]*手順 4　旧システムで印刷する/);
  await t.press('2 件の変更を表示', '.cc-approval');
  await t.page.waitForFunction(() => { const p = [...document.querySelectorAll('.cc-more img')]; return p.length === 2 && p.every((x) => x.naturalWidth > 0); });
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before), '答えるまで変えない');
  await t.press('反映しない', '.cc-approval');
  await t.idle();
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  // 確認を待っている間の［止める］
  await t.send('旧システムの手順を消して', ...answers);
  await t.card('.cc-approval');
  await t.press('止める');
  assert.match(await t.idle(), /止めました。手順書は変更していません。/);
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  // 削除以外を反映する
  await t.send('旧システムの手順を消して', ...answers);
  await t.card('.cc-approval');
  await t.press('削除以外を反映する', '.cc-approval');
  assert.match(await t.idle(), /削除 2 件は反映していません。/);
  assert.deepEqual((await t.items()).map((x) => [x.id, x.note]), [['a', ''], ['b', 'メモ'], ['c', ''], ['d', '']]);
  assert.ok(isRed(await t.color('a', GOOD.x, 55)));
  assert.equal((await t.state()).depth, before.depth + 1);
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 途中で失敗した時の、続ける・できた所までを反映する・反映しない', async (s) => {
  const t = await open(s);
  const before = await t.state();
  const start = async () => {
    const was = await t.state();
    await t.send('この手順の画像のボタンに枠を付け、メモも書いて', row(frame(GOOD), note('a', 'メモ'), DONE), { code: 'rate_limited' });
    await t.card('.cc-limit');
    assert.match(await t.run(() => document.querySelector('.cc-limit').textContent), /使用量の上限[^]*ここまでに 1 件を編集しました。/);
    assert.equal(JSON.stringify(await t.state()), JSON.stringify(was));
  };
  await start();
  await t.press('反映しない', '.cc-limit');
  await t.idle();
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  await start();
  await t.press('できた所までを反映する', '.cc-limit');
  const half = await t.idle();
  assert.match(half, /できた所までを反映しました。/);
  assert.match(half, /手順 1 の画像は、枠の位置が合っていることを確かめられませんでした。/);
  assert.equal((await t.state()).depth, before.depth + 1);
  await t.undo();
  await start();
  await t.run((a) => { window.answers.push(a); }, row({ image: 'a#0', ok: true }, { done: true }));
  await t.press('続ける', '.cc-limit');
  assert.doesNotMatch(await t.idle(), /できた所までを反映/);
  assert.equal((await t.items())[0].note, 'メモ');
  // 送っている間の［止める］
  const now = await t.state();
  await t.send('メモを直して', row(note('b', '途中')).concat('\n{"op":"upd'), { hang: true });
  await t.page.waitForFunction(() => window.answers.length === 0);
  await t.press('止める');
  await t.idle();
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(now));
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 待っている間に利用者が直した手順は残し、ほかの手順だけを反映する', async (s) => {
  const t = await open(s);
  await t.send('旧システムを開く手順を消して', row({ op: 'deleteStep', stepId: 'c' }, note('a', 'Claude'), note('b', 'Claude'), DONE));
  await t.card('.cc-approval');
  await t.run(() => { window.__test__.store.commit((st) => { st.checklists[0].sections[0].items[1].text = '利用者が直した'; st.checklists[0].sections[0].items.push({ id: 'e', text: '利用者が足した', done: false, note: '', time: '', body: '', caution: '', images: [] }); }); });
  await t.press('すべて反映する', '.cc-approval');
  assert.match(await t.idle(), /Claude に送った後に編集されたため、反映しませんでした。/);
  assert.deepEqual((await t.items()).map((x) => [x.id, x.text, x.note]), [['a', '申請する', 'Claude'], ['b', '利用者が直した', ''], ['d', '旧システムで印刷する', ''], ['e', '利用者が足した', '']]);
  await t.page.close();
});

browserTest('指示欄と本物の下書き: 保存に失敗した時は、手順書を変えず、もう一度反映できる', async (s) => {
  const t = await open(s);
  const before = await t.state();
  await t.run(() => { const api = window.storageAPI; const real = api.imageSave; let n = 0; api.imageSave = async (...a) => { n += 1; if (n <= 1) return { ok: false, error: '容量がありません。' }; return real(...a); }; });
  await t.send('この手順の画像のボタンに枠を付けて', row(frame(GOOD), DONE), row({ image: 'a#0', ok: true }, { done: true }));
  await t.card('.cc-limit');
  assert.match(await t.run(() => document.querySelector('.cc-limit').textContent), /反映しませんでした/);
  assert.equal(JSON.stringify(await t.state()), JSON.stringify(before));
  await t.press('できた所までを反映する', '.cc-limit');
  await t.idle();
  assert.ok(isRed(await t.color('a', GOOD.x, 55)));
  assert.equal((await t.state()).depth, before.depth + 1);
  await t.page.close();
});
