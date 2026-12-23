'use strict';
// 作業中の画面の手順一覧（v1.3.0 の 4-3・4-4）の試験。仕様は docs/spec-3-R5-player.md「手順一覧」。
// 位置・色・自動のスクロールは、Electron と Chromium で確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor, PX_JPEG, PX_PNG } = require('./harness');

test('player — 手順一覧（v1.3.0 4-3・4-4）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const { M, store } = T;
  const doc = app.document;
  const key = (k, over = {}) => { // ブラウザは、止められていない Enter・Space の後に click を送る
    const el = doc.activeElement || doc.body;
    const e = new app.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over });
    el.dispatchEvent(e);
    if (!e.defaultPrevented && (k === 'Enter' || k === ' ') && el.matches('button')) el.click();
  };
  const make = (type, phases) => {
    const c = M.createChecklist(type, 'A');
    phases.forEach(([title, ...texts], i) => {
      if (i) M.addSection(c, title); else c.sections[0].title = title;
      c.sections[i].title = title;
      for (const x of texts) c.sections[i].items.push(M.createItem(x));
    });
    store.commit((s) => M.addChecklist(s, c));
    return c.id;
  };
  const items = (id) => [...M.findChecklist(store.state, id).sections.flatMap((x) => x.items)];
  const $ = (sel) => doc.querySelector(`.player-overlay ${sel}`);
  const $$ = (sel) => [...doc.querySelectorAll(`.player-overlay ${sel}`)];
  const rows = () => $$('.pl-step').map((b) => `${b.querySelector('.mk').textContent}${b.querySelector('.no').textContent} ${b.querySelector('.tx').textContent}`);
  const heads = () => $$('.pl-steps h3').map((x) => x.textContent);
  const counter = () => $('.pl-counter').textContent;
  const resize = (w) => {
    Object.defineProperty(app.window, 'innerWidth', { value: w, configurable: true });
    app.window.dispatchEvent(new app.window.Event('resize'));
  };
  resize(1366);

  await t.test('フェーズ名・番号と内容・完了の印を表示し、押した手順へ移る。移るだけでは、完了にもスキップにもしない', () => {
    const id = make('template', [['準備', 'a', ''], ['', 'c'], ['申請', 'd']]);
    store.commit(() => { items(id)[0].done = true; });
    T.openPlayer(id);
    assert.equal($('.pl-steps h2').textContent, '手順一覧');
    assert.deepEqual(heads(), ['準備', 'フェーズ 2', '申請'], '名前のないフェーズは、編集画面の手順一覧と同じ名前');
    assert.deepEqual(rows(), ['✓1 a', '2 （無題の手順）', '3 c', '4 d']);
    assert.equal($('.pl-step.is-current').getAttribute('aria-current'), 'step');
    $$('.pl-step')[3].click();
    assert.match(counter(), /手順 4 \/ 4/);
    assert.equal($('.pl-step.is-current').dataset.i, '3');
    assert.deepEqual(items(id).map((x) => x.done), [true, false, false, false]);
    $('[data-pl="complete"]').click();
    const result = $$('.pl-table tbody tr').map((tr) => tr.children[2].textContent.trim());
    assert.deepEqual(result, ['完了', '未実施', '未実施', '完了'], '移っただけの手順は、未実施のまま');
    key('Escape');
  });

  await t.test('実測の時間は、表示している手順に加算する', async () => {
    T.openPlayer(make('template', [['', 'a', 'b', 'c']]));
    const elapsed = () => $('[data-pl-elapsed]').textContent;
    $$('.pl-step')[2].click();
    assert.equal(elapsed(), '0:00');
    await waitFor(() => elapsed() === '0:01', { label: '実測' });
    $$('.pl-step')[0].click();
    assert.equal(elapsed(), '0:00');
    $$('.pl-step')[2].click();
    assert.equal(elapsed(), '0:01', '戻ると、前の時間の続きから');
    key('Escape');
  });

  await t.test('フェーズが 1 つで名前がない時は、見出しを表示しない。ToDo 型は「項目一覧」', () => {
    T.openPlayer(make('todo', [['', 'a']]));
    assert.equal(heads().length, 0);
    assert.equal($('.pl-steps').getAttribute('aria-label'), '項目一覧');
    assert.equal($('[data-pl="list"]').textContent, '項目一覧を隠す');
    key('Escape');
  });

  await t.test('［手順一覧を隠す］の状態を保存する。幅が 1000px より狭い時は初めは隠し、保存した状態は変えない', () => {
    const id = make('template', [['', 'a', 'b']]);
    const saved = () => !!store.state.settings.playerListHidden;
    const toggle = () => $('[data-pl="list"]').click();
    T.openPlayer(id);
    toggle();
    assert.deepEqual([$('.pl-steps'), $('[data-pl="list"]').textContent, saved()], [null, '手順一覧を表示', true]);
    key('Escape');
    T.openPlayer(id);
    assert.equal($('.pl-steps'), null, '次の作業でも隠す');
    assert.ok(store.undoStack.every((s) => s.settings.playerListHidden), '元に戻しても、表示の設定は変わらない');
    toggle();
    assert.ok($('.pl-steps'));
    resize(900);
    assert.equal($('.pl-steps'), null, '狭くした時は隠す');
    toggle();
    assert.ok($('.pl-steps'));
    toggle();
    assert.deepEqual([$('.pl-steps'), saved()], [null, false], '狭い時の切り替えは、保存しない');
    resize(1366);
    assert.ok($('.pl-steps'));
    key('Escape');
  });

  await t.test('Tab では一覧の 1 件だけに止まり、↑・↓ で選んで Enter で移る', () => {
    const id = make('template', [['', ...Array.from({ length: 60 }, (_, i) => `手順の内容${i + 1}`)]]);
    T.openPlayer(id);
    const at = () => doc.activeElement.dataset.pl + (doc.activeElement.dataset.i || '');
    const seen = [];
    for (let i = 0; i < 6; i++) { key('Tab'); seen.push(at()); }
    assert.deepEqual(seen, ['list', 'exit', 'goto0', 'complete', 'skip', 'list'], '手順が多くても、［完了して次へ］まで 4 回で移る');
    key('Tab');
    key('Tab');
    for (const k of ['ArrowDown', 'ArrowDown', 'PageDown']) key(k);
    assert.equal(at(), 'goto12');
    assert.match(counter(), /手順 1 \/ 60/, '選んだだけでは移らない');
    key('Tab', { shiftKey: true });
    key('Tab');
    assert.equal(at(), 'goto12', '選んだ所へ戻る');
    key('Enter');
    assert.match(counter(), /手順 13 \/ 60/);
    assert.equal(at(), 'goto12', '移った後も、一覧にフォーカスを残す');
    key('End');
    key(' ');
    assert.match(counter(), /手順 60 \/ 60/);
    key('ArrowLeft');
    assert.match(counter(), /手順 59 \/ 60/, '← → の働きは変えない');
    assert.ok(items(id).every((x) => !x.done));
    // マウスで一覧を押した後の Space は、完了にする
    doc.dispatchEvent(new app.window.Event('pointerdown', { bubbles: true }));
    $$('.pl-step')[4].click();
    key(' ');
    assert.equal(items(id)[4].done, true);
    assert.match(counter(), /手順 6 \/ 60/);
    key('Escape');
  });

  await t.test('一覧のスクロールの位置は、関係のない再表示では変えない', () => {
    const id = make('template', [['', 'a', 'b', 'c']]);
    items(id)[0].images = [PX_JPEG, PX_PNG];
    T.openPlayer(id);
    $('.pl-steps').scrollTop = 500;
    app.window.dispatchEvent(new app.window.Event('resize'));
    $('.pl-thumbs img:nth-child(2)').click();
    $$('.pl-step')[0].click(); // 表示中の手順
    assert.equal($('.pl-steps').scrollTop, 500);
    assert.equal($('.pl-thumbs .active').dataset.plImg, '1', '表示中の手順を押しても、表示を初めに戻さない');
    key('Escape');
  });

  await t.test('作業中に手順書が外から変わっても、一覧の並びと番号は変わらず、内容と完了は今の物になる', () => {
    const id = make('template', [['1', 'a', 'b'], ['2', 'c']]);
    T.openPlayer(id);
    store.commit((s) => {
      const c = M.findChecklist(s, id);
      const [a, b] = c.sections[0].items;
      b.text = 'b2';
      b.done = true;
      c.sections[0].title = '名前';
      c.sections[1].items = [M.createItem('d'), a];
      c.sections[0].items = [b];
    });
    key('ArrowRight');
    assert.deepEqual([rows(), heads()], [['1 a', '✓2 b2', '3 c'], ['名前', '2']]);
    $$('.pl-step')[2].click();
    $('[data-pl="complete"]').click(); // 消された手順
    assert.equal($$('.pl-table tbody tr')[2].children[2].textContent.trim(), '完了');
    assert.equal(items(id).filter((x) => x.done).length, 1, '手順書は変わらない');
    key('Escape');
  });

  await t.test('単体の HTML でも、手順一覧を表示する', async (t2) => {
    const c = M.findChecklist(store.state, make('template', [['準備', 'a', 'b']]));
    const solo = bootApp({ html: T.buildStandaloneHtml(c) });
    t2.after(() => solo.close());
    await solo.api();
    Object.defineProperty(solo.window, 'innerWidth', { value: 1366, configurable: true });
    solo.document.querySelector('[data-action="play"]').click();
    solo.document.querySelectorAll('.pl-step')[1].click();
    assert.match(solo.document.querySelector('.pl-counter').textContent, /2 \/ 2/);
  });
});
