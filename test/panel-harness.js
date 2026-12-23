'use strict';
// 指示欄の試験の共通部分。Claude 版を起動し、手順書を 1 冊作って開き、指示欄を表示する
const { afterEach } = require('node:test');
const { waitFor, PX_PNG } = require('./harness');
const { fakeClaude, bootArtifact, click, setValue, idsOf } = require('./artifact-harness');

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const buttonOf = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent === text);
// 試験が途中で不合格になっても、開いた画面を閉じる。閉じないと、画面の中の繰り返しの処理が残り、試験の全体が終わらなくなる
const opened = new Set();
afterEach(() => { for (const app of opened) app.close(); opened.clear(); });
// Claude 版を起動し、手順書を 1 冊作って開き、指示欄を表示する
async function start({ claude, steps, title = '月次締め', images = false, show = true } = {}) {
  const fake = fakeClaude(claude);
  const app = bootArtifact(fake);
  opened.add(app);
  await app.api();
  const d = app.document;
  const A = app.window.__clmApp;
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  if (steps) {
    const r = await A.aiBridge.apply([{ op: 'createChecklist', title, sections: [{ title: '準備', steps }] }]);
    if (images) A.store.commit((s) => { s.checklists.find((x) => x.id === r.created[0]).sections[0].items.forEach((it) => { it.images = [PX_PNG]; }); });
    A.goEditor(r.created[0]);
    await waitFor(() => d.querySelector('.item.is-open'), { label: '編集画面' }); // 画面の切り替わりは hashchange の後
  }
  if (show) click(btn);
  const $ = (id) => d.getElementById(id);
  const panel = $('cp-panel');
  const entries = () => [...panel.querySelectorAll('.cp-entry')];
  const send = () => click(panel.querySelector('.btn.primary'));
  const idle = async (n) => { // n 件目の結果が表示されるまで待つ
    await waitFor(() => entries().length === n && !entries()[n - 1].querySelector('.cp-result').hidden, { label: `${n} 件目の結果` });
    return entries()[n - 1];
  };
  // 確認・上限のカードが表示されるまで待ち、ボタンを押す
  const card = (sel = '.cc-card') => waitFor(() => panel.querySelector(`.cp-log ${sel}`), { label: `カード ${sel}` });
  const press = async (sel, label) => click(buttonOf(await card(sel), label));
  const ask = async (text, answer, n) => { if (answer) fake.answers.push(answer); setValue($('cp-instr'), text); send(); return idle(n); };
  const items = () => A.currentChecklist().sections[0].items;
  return { fake, app, w: app.window, d, A, btn, panel, $, entries, send, idle, card, press, ask, items, ids: steps ? idsOf(A) : [] };
}

module.exports = { start, pause, buttonOf };
