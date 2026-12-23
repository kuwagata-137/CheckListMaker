'use strict';
// 組み立てた Claude 版の画面全体で、プログラムの実行・図・合成が動き、手順書と保存データを変えないことを確かめる試験（docs/design-ai-editing.md 12 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');

const browserTest = browserPage(test);

browserTest('Claude 版の画面で、プログラム・図・合成を使える。画面と保存データは変わらない', async ({ page, errors }) => {
  await page.waitForFunction(() => window.__clmApp && window.CLMSandbox && window.CLMFigure && window.CLMCompose);
  const r = await page.evaluate(async () => {
    const { aiBridge, store } = window.__clmApp;
    const made = await aiBridge.apply([{ op: 'createChecklist', title: '試験', sections: [{ title: '準備', steps: [{ text: '開く', time: '7' }, { text: '入力する', time: '10' }] }] }]);
    const saved = async () => JSON.stringify([store.state, { ...localStorage }, (await indexedDB.databases()).map((d) => d.name).sort()]);
    const before = await saved();
    const list = store.state.checklists.find((c) => c.id === made.created[0]);
    const outline = window.CLMOps.outline(list);
    const program = await window.CLMSandbox.run({ data: { checklists: [outline] }, code: `
      return data.checklists[0].sections.flatMap((s) => s.steps).map((s) => ({ op: 'updateStep', stepId: s.id, time: Math.ceil(s.time * 1.2 / 5) * 5 }));` });
    const escape = await window.CLMSandbox.run({ data: {}, code: 'return []; }); try { parent.document.body.remove(); } catch (_) {} try { localStorage.clear(); } catch (_) {} throw new Error("外"); (function () {' });
    const figure = await window.CLMFigure.make('<svg width="300" height="200"><rect x="20" y="20" width="200" height="60" fill="none" stroke="navy"/><text x="40" y="60" font-size="20">申請する</text></svg>');
    const joined = await window.CLMCompose.make({ kind: 'join', images: ['a', 'a'], gap: 0 }, async () => figure.dataUrl);
    const same = (await saved()) === before;
    const dry = window.CLMOps.applyOperations(store.state, program.operations, { checklistId: list.id });
    return { program: program.ok, times: dry.state.checklists.find((c) => c.id === list.id).sections[0].items.map((x) => x.time), rejected: dry.rejected, escape: escape.error.message,
      figure: [figure.ok, figure.problems, figure.imageWidth], joined: [joined.ok, joined.imageWidth], same, frames: document.querySelectorAll('iframe[sandbox]').length };
  });
  assert.deepEqual(r, { program: true, times: ['10', '15'], rejected: [], escape: '外', figure: [true, [], 600], joined: [true, 1200], same: true, frames: 0 });
  assert.deepEqual(errors, []);
});
