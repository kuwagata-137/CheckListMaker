'use strict';
// 指示欄を Chromium で動かす試験の共通部分。Claude 版の画面を開き、偽の Claude とデータベースをつなぐ
const { LIMIT, fakeDb } = require('./artifact-harness');
const { realClick } = require('./browser-harness');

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
    // 返事: 文字、{ code }（失敗）、{ hang: true }（返事をしない）。window.slow は、返事までのミリ秒。図形の ID は __SHAPE__ と書く
    const sample = async (prompt, o) => {
      window.sent.push({ prompt, images: (o.images || []).length });
      const a = window.answers.shift();
      if (!a) throw new Error('返事を用意していない送信');
      if (window.slow) await new Promise((r) => setTimeout(r, window.slow));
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
    press: (label, root = '.cp-panel') => realClick(page, ([l, r]) => [...document.querySelectorAll(`${r} button`)].filter((b) => b.textContent === l && !b.disabled).pop(), [label, root]),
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
    // 「編集案を比べる」の窓を開く。自動では開かないため、会話の履歴のカードのボタンを、マウスで押す
    window: async () => {
      await t.card('.cc-offer');
      if (await run(() => !!document.querySelector('.cmp-dialog'))) throw new Error('窓が自動で開いた');
      await t.press('編集案を比べる');
      return page.waitForSelector('.cmp-dialog');
    },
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

module.exports = { open, row, DONE, GOOD, note };
