'use strict';
// フェーズの折りたたみ・フェーズへ移動・手順の複製（v1.3.0）。仕様は docs/spec-split-view.md 2.1・2.4。
// 見た目（折りたたみのボタンの配置・狭い一覧）は jsdom では確かめられないため、Chromium で撮影して確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor, createMainStorage, PX_JPEG, PX_PNG } = require('./harness');

const STORAGE_KEY = 'checklistmaker.v1';
const plain = (v) => JSON.parse(JSON.stringify(v));
const item = (id, text, more = {}) => Object.assign({ id, text, done: false, note: '', time: '', body: '', images: [] }, more);
const seed = () => [
  { id: 'c1', title: '交通費', type: 'template', createdAt: 1, updatedAt: 1, sections: [
    { id: 's1', title: '準備', items: [item('i1', '領収書', { done: true, time: '3', images: [PX_JPEG] }), item('i2', '利用日', { time: '1' })] },
    { id: 's2', title: '入力', items: [item('i3', '区間', { time: '5' }), item('i4', '金額', { images: [PX_JPEG] }), item('i5', '備考', { images: [PX_JPEG], time: '1' })] },
    { id: 's3', title: '', items: [] },
  ] },
  { id: 'c2', title: '買い物', type: 'todo', createdAt: 1, updatedAt: 1, sections: [{ id: 't1', title: '食品', items: [item('j1', '米'), item('j2', '卵')] }, { id: 't2', title: '日用品', items: [item('j3', '電池')] }] },
];

const ONE = { settings: { theme: 'auto', detailOne: true } }; // 1件表示（v1.3.1。docs/spec-split-view.md 2.7）
async function boot(t, { lists = seed(), settings = { theme: 'auto' }, id = 'c1', ...opts } = {}) {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify({ checklists: lists, settings }) }, ...opts });
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.document, win = app.window;
  const show = async (cid) => { win.location.hash = '#/c/' + cid; await waitFor(() => doc.querySelector(`.editor[data-id="${cid}"]`), { label: '編集画面' }); };
  await show(id);
  win.confirm = () => true;
  const $ = (s) => doc.querySelector(s), $$ = (s) => [...doc.querySelectorAll(s)];
  const b = {
    app, T, doc, win, $, $$, show,
    row: (i) => $(`#thumbs .tsb-card[data-item="${i}"]`),
    phase: (s) => $(`#thumbs .tsb-phase[data-section="${s}"]`),
    fold: (s) => $(`#thumbs .tsb-phase[data-section="${s}"] .tsb-phase-fold`),
    folded: () => $$('#thumbs .tsb-phase.is-folded').map((e) => e.dataset.section),
    saved: () => plain(T.store.state.settings.foldedSections || []),
    open: () => $$('#app .item.is-open').map((e) => e.dataset.item),
    selected: () => $$('#thumbs .tsb-card.is-selected').map((e) => e.dataset.item),
    ids: (c = 'c1') => plain(T.store.state.checklists.find((x) => x.id === c).sections.map((s) => s.items.map((x) => x.id))),
    click: (el, mods = {}) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, ...mods })),
    key: (key, mods = {}, el = $('#thumbs')) => el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods })),
    toast: () => $$('#toast-host .toast').pop(),
  };
  return b;
}
function drag(b, src, target, clientY = 0) {
  const ev = (type) => {
    const e = new b.win.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'dataTransfer', { value: { effectAllowed: '', dropEffect: '', setData() {}, getData() { return ''; }, setDragImage() {}, types: [] } });
    Object.defineProperty(e, 'clientY', { value: clientY });
    return e;
  };
  src.dispatchEvent(new b.win.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  src.dispatchEvent(ev('dragstart'));
  target.dispatchEvent(ev('dragover'));
  target.dispatchEvent(ev('drop'));
}

test('折りたたみ — ボタンで行を隠し、件数を表示する。状態は手順書ごとに保存し、元に戻すの対象にしない', async (t) => {
  const b = await boot(t);
  assert.equal(b.fold('s1').textContent, 'たたむ');
  b.$('#app .item[data-item="i3"] .item-text').value = '区間を確認';
  b.$('#app .item[data-item="i3"] .item-text').dispatchEvent(new b.win.Event('change', { bubbles: true }));
  b.click(b.fold('s1'));
  assert.deepEqual(b.folded(), ['s1']);
  assert.equal(b.fold('s1').textContent, '開く');
  assert.equal(b.fold('s1').getAttribute('aria-expanded'), 'false');
  assert.equal(b.doc.activeElement, b.fold('s1'), 'キー操作を続けられる');
  assert.equal(b.phase('s1').querySelector('.ct').textContent, '1 / 2 完了');
  assert.deepEqual(b.open(), ['i1'], '表示中の手順は変わらない');
  assert.deepEqual(b.saved(), ['s1']);

  b.$('[data-action="undo"]').click();
  assert.equal(b.T.store.state.checklists[0].sections[1].items[0].text, '区間');
  assert.deepEqual(b.saved(), ['s1'], '元に戻しても折りたたみは残る');

  await b.show('c2');
  assert.deepEqual(b.folded(), []);
  b.click(b.fold('t2'));
  await b.show('c1');
  assert.deepEqual(b.saved(), ['s1', 't2']);
  assert.equal(b.$('.toast'), null);
});

test('折りたたみ — フェーズ名を押すと、今までどおりフェーズの詳細を表示する', async (t) => {
  const b = await boot(t, { settings: { theme: 'auto', foldedSections: ['s1'] } });
  assert.deepEqual(b.folded(), ['s1'], '保存した状態で開く');
  b.click(b.phase('s1').querySelector('.tsb-phase-head'));
  assert.ok(b.$('#app .section[data-section="s1"]').classList.contains('show-head'));
  assert.deepEqual(b.folded(), ['s1'], '開かない');
});

test('折りたたみ — すべてたたむ・すべて開く。フェーズが 1 つの時は置かない', async (t) => {
  const b = await boot(t);
  assert.equal(b.$('[data-action="unfold-all"]').disabled, true);
  b.$('[data-action="fold-all"]').click();
  assert.deepEqual(b.folded(), ['s1', 's2', 's3']);
  assert.equal(b.$('[data-action="fold-all"]').disabled, true);
  b.key('ArrowDown');
  assert.deepEqual(b.open(), ['i1'], '見えている行がない時は移らない');
  b.$('[data-action="unfold-all"]').click();
  assert.deepEqual(b.folded(), []);
  assert.deepEqual(b.saved(), []);

  const one = await boot(t, { lists: [Object.assign(seed()[0], { sections: seed()[0].sections.slice(0, 1) })] });
  assert.equal(one.$('.tsb-foldall'), null);
  assert.ok(one.fold('s1'));
});

test('折りたたみ — ↑↓・全選択・範囲選択・まとめて削除は、見えている手順だけを対象にする', async (t) => {
  const b = await boot(t);
  b.click(b.row('i2'));
  b.click(b.row('i3'), { shiftKey: true });
  assert.deepEqual(b.selected(), ['i2', 'i3']);
  b.click(b.fold('s2'));
  assert.deepEqual(b.selected(), ['i2'], '隠した手順は選択から外す');
  b.key('a', { ctrlKey: true });
  assert.deepEqual(b.selected(), ['i1', 'i2']);
  b.key('Delete');
  assert.deepEqual(b.ids(), [[], ['i3', 'i4', 'i5'], []], '見えない手順は削除しない');
  b.toast().querySelector('.toast-action').click();

  b.click(b.fold('s2'));
  b.click(b.row('i4'));
  b.click(b.fold('s2')); // 表示中の i4 を隠す
  b.key('ArrowUp');
  assert.deepEqual(b.open(), ['i2'], '隠れた手順の前にある、見えている手順へ移る');
  assert.deepEqual(b.folded(), ['s2']);
  b.key('ArrowDown');
  assert.deepEqual(b.open(), ['i2'], '後ろに見えている手順はない');
});

test('折りたたみ — 検索結果・未入力件数・［次の手順］・Claude の変更箇所から移ると、そのフェーズを開く', async (t) => {
  const b = await boot(t);
  const foldAll = () => b.$('[data-action="fold-all"]').click();
  const check = (id, sec, label) => {
    assert.deepEqual(b.open(), [id], label);
    assert.deepEqual(b.selected(), [id], label);
    assert.ok(!b.folded().includes(sec), label);
    assert.equal(b.folded().length, 2, `${label}: ほかのフェーズは開かない`);
  };
  foldAll();
  b.$('#tb-search').value = '金額';
  b.$('#tb-search').dispatchEvent(new b.win.Event('input', { bubbles: true }));
  b.click(b.$('#search-pop .hit'));
  check('i4', 's2', '検索結果');
  foldAll();
  b.$('[data-kind="image"]').click(); // i4 の後ろに画像のない手順はないので、最初の i2 へ
  check('i2', 's1', '未入力件数');
  foldAll();
  b.$('[data-action="goto-near"][data-step="1"]').click();
  check('i3', 's2', '次の手順');
  foldAll();
  b.win.__clmApp.showStep('c1', 'i1');
  check('i1', 's1', 'Claude の変更箇所');
  await b.show('c2');
  b.$('[data-action="fold-all"]').click();
  await b.show('c1');
  b.win.__clmApp.showStep('c2', 'j3');
  await waitFor(() => b.$('.editor[data-id="c2"]'));
  assert.deepEqual(b.open(), ['j3']);
  assert.deepEqual(b.folded(), ['t1'], '別の手順書から開いた時');
});

test('折りたたみ — ドロップした手順は末尾に入り、移した先を通知する。↓ で入った時は開く', async (t) => {
  const b = await boot(t, { settings: { theme: 'auto', foldedSections: ['s2'] } });
  drag(b, b.row('i1'), b.phase('s2').querySelector('.tsb-phase-head'));
  assert.deepEqual(b.ids(), [['i2'], ['i3', 'i4', 'i5', 'i1'], []]);
  assert.deepEqual(b.folded(), ['s2'], '続けてドロップできるように、開かない');
  assert.match(b.toast().textContent, /手順 1「領収書」を「入力」の末尾へ移動しました/);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i3', 'i4', 'i5'], []]);

  b.click(b.row('i2'));
  b.$('#app .item[data-item="i2"] [data-action="move-item-down"]').dispatchEvent(new b.win.Event('pointerdown', { bubbles: true, cancelable: true }));
  assert.deepEqual(b.ids(), [['i1'], ['i2', 'i3', 'i4', 'i5'], []]);
  assert.deepEqual(b.folded(), []);
});

test('折りたたみ — 削除したフェーズの id は残さない。削除を元に戻すと、折りたたみも戻る', async (t) => {
  const b = await boot(t);
  b.$('[data-action="fold-all"]').click();
  b.click(b.phase('s2').querySelector('.tsb-phase-head'));
  b.$('#app .section[data-section="s2"] [data-action="delete-section"]').click();
  assert.deepEqual(b.saved(), ['s1', 's3']);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.saved(), ['s1', 's2', 's3']);
  b.T.store.commit((s) => b.T.M.removeChecklist(s, 'c1'));
  assert.deepEqual(b.saved(), []);
  const tidy = (s) => plain(b.T.tidyFolded(s));
  assert.deepEqual(tidy({ checklists: [], settings: { foldedSections: 'x' } }), { checklists: [], settings: {} }, '壊れた値');
  assert.deepEqual(tidy({ checklists: [], settings: { theme: 'dark' } }), { checklists: [], settings: { theme: 'dark' } }, 'v1.2.0 の設定');
});

test('フェーズの並べ替え — 下へドラッグした時も、破線の位置に入る（計画外の修正）', async (t) => {
  const b = await boot(t);
  const secs = () => plain(b.T.store.state.checklists[0].sections.map((s) => s.id));
  const head = (s) => b.phase(s).querySelector('.tsb-phase-head');
  drag(b, head('s1'), head('s2'), 1); // s2 の下半分
  assert.deepEqual(secs(), ['s2', 's1', 's3']);
  const undo = b.T.store.undoStack.length;
  drag(b, head('s2'), head('s1'), 0); // s1 の上半分＝今の位置
  assert.deepEqual(secs(), ['s2', 's1', 's3']);
  assert.equal(b.T.store.undoStack.length, undo, '変わらない時は履歴に積まない');
  drag(b, head('s3'), head('s2'), 0);
  assert.deepEqual(secs(), ['s3', 's2', 's1']);
});

test('フェーズへ移動 — 選択した手順を元の順序のまま末尾へ移し、選択を保って移動先を表示する', async (t) => {
  const b = await boot(t, { settings: { theme: 'auto', foldedSections: ['s3'] } });
  b.click(b.row('i4'));
  b.click(b.row('i1'), { ctrlKey: true });
  b.$('.tsb-selbar [data-action="menu-move-to"]').click();
  const items = b.$$('#tb-menu .tb-menu-item');
  assert.equal(b.$('.tb-menu-head').textContent, '移動先のフェーズ');
  assert.deepEqual(items.map((x) => x.textContent), ['準備（2件）', '入力（3件）', 'フェーズ 3（0件）']);
  assert.ok(items.every((x) => !x.disabled), '2 つのフェーズから選んだ時は、どちらへも移せる');
  items[2].click();
  assert.deepEqual(b.ids(), [['i2'], ['i3', 'i5'], ['i1', 'i4']]);
  assert.deepEqual(b.selected(), ['i1', 'i4']);
  assert.deepEqual(b.open(), ['i4'], '表示中の手順が対象の時は、そのまま表示する');
  assert.deepEqual(b.folded(), [], '移動先を開く');
  assert.match(b.toast().textContent, /2件の手順を「フェーズ 3」の末尾へ移動しました/);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i3', 'i4', 'i5'], []], '1 回で戻る');
});

test('フェーズへ移動 — 1 件は手順詳細のボタンから移せる。フェーズが 1 つの時は押せない', async (t) => {
  const b = await boot(t);
  b.click(b.row('i2'));
  b.$('#app .item.is-open [data-action="menu-move-to"]').click();
  const here = b.$('#tb-menu [data-section="s1"]');
  assert.equal(here.disabled, true);
  assert.equal(here.textContent, '準備（現在のフェーズ）');
  b.key('ArrowDown', {}, b.$('#tb-menu [data-section="s2"]'));
  assert.equal(b.doc.activeElement.dataset.section, 's3', '↑・↓ で項目を移る');
  b.$('#tb-menu [data-section="s2"]').click();
  assert.deepEqual(b.ids(), [['i1'], ['i3', 'i4', 'i5', 'i2'], []]);
  assert.deepEqual(b.open(), ['i2']);
  assert.match(b.toast().textContent, /手順 2「利用日」を「入力」の末尾へ移動しました/);

  await b.show('c2');
  b.click(b.row('j3'));
  assert.equal(b.$('#app .item.is-open [data-action="menu-move-to"]').textContent, 'セクションへ移動 ▾');
  b.T.store.commit((s) => { s.checklists[1].sections.pop(); });
  const btn = b.$('#app .item.is-open [data-action="menu-move-to"]');
  assert.equal(btn.disabled, true);
  assert.match(btn.title, /ほかのセクションがない/);
});

test('複製 — すぐ下に同じ内容の手順を作って表示し、完了は外す。画像の配列は元の手順と分かれている', async (t) => {
  const lists = seed();
  const edit = { v: 1, base: PX_PNG, strokes: '', objects: [{ id: 'o1', type: 'rect', x: 1, y: 1, w: 5, h: 5 }] };
  Object.assign(lists[0].sections[0].items[0], { body: '<p><b>太字</b></p>', note: 'メモ', imageEdits: [edit], imagesFull: [PX_PNG], extra: { a: [1] } });
  const b = await boot(t, { lists });
  const src = () => b.T.store.state.checklists[0].sections[0].items[0];
  const before = plain(src());
  b.$('#app .item.is-open [data-action="duplicate-item"]').click();
  const made = () => b.T.store.state.checklists[0].sections[0].items[1];
  assert.equal(b.ids()[0].length, 3);
  assert.notEqual(made().id, 'i1');
  assert.deepEqual(plain(made()), { ...before, id: made().id, done: false }, 'ほかの項目も含めて同じ');
  assert.deepEqual(b.open(), [made().id]);
  assert.deepEqual(b.selected(), [made().id]);
  assert.ok(b.doc.activeElement.matches('.item.is-open .item-text'), 'すぐ書き換えられる');
  assert.equal(b.doc.activeElement.selectionStart, '領収書'.length, '末尾に続けて書ける');
  assert.match(b.toast().textContent, /手順 1「領収書」を複製しました/);

  // 片方の画像の編集・削除が、もう片方に影響しない
  const { M, store } = b.T;
  store.commit((s) => M.replaceItemImage(s.checklists[0], 's1', made().id, 0, PX_PNG, { v: 1, base: '', strokes: '', objects: [] }, null));
  assert.deepEqual(plain(src()), before);
  store.commit((s) => M.removeItemImage(s.checklists[0], 's1', 'i1', 0));
  assert.equal(made().images.length, 1);
  store.undo(); store.undo(); store.undo();
  assert.deepEqual(b.ids()[0], ['i1', 'i2'], '1 回で戻る');
});

test('複製 — 複数の時は、フェーズごとに、選んだ最後の手順の下に元の順序で入れる', async (t) => {
  const b = await boot(t);
  b.click(b.row('i1'));
  b.click(b.row('i3'), { ctrlKey: true });
  b.click(b.row('i4'), { ctrlKey: true });
  b.$('[data-action="thumbs-duplicate-selected"]').click();
  const text = plain(b.T.store.state.checklists[0].sections.map((s) => s.items.map((x) => x.text)));
  assert.deepEqual(text, [['領収書', '領収書', '利用日'], ['区間', '金額', '区間', '金額', '備考'], []]);
  assert.equal(b.selected().length, 3);
  assert.ok(!b.selected().includes('i1'), '作った手順を選択する');
  assert.match(b.toast().textContent, /3件の手順を複製しました/);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i3', 'i4', 'i5'], []]);
});

test('複製 — 入力中の文字も含める。画像ファイルは、片方の手順を削除して開き直しても残る', async (t) => {
  const b = await boot(t);
  const ta = b.$('#app .item[data-item="i1"] .item-text');
  ta.focus();
  ta.value = '入力した直後';
  ta.addEventListener('blur', () => ta.dispatchEvent(new b.win.Event('change', { bubbles: true })), { once: true }); // jsdom は blur で change を起こさない
  b.$('#app .item.is-open [data-action="duplicate-item"]').click();
  assert.deepEqual(plain(b.T.store.state.checklists[0].sections[0].items.slice(0, 2).map((x) => x.text)), ['入力した直後', '入力した直後']);

  const storage = createMainStorage();
  t.after(() => storage.cleanup());
  const { ref } = await storage.ipc('image:save', PX_JPEG);
  const { M } = b.T;
  const c = seed()[0];
  c.sections[0].items[0].images = [ref];
  const [id] = M.duplicateItems(c, ['i1']);
  M.removeItem(c, 's1', 'i1');
  await storage.ipc('storage:load');
  await storage.ipc('storage:save', JSON.stringify({ checklists: [c], settings: {} }));
  await storage.ipc('storage:load'); // 起動時に、参照のない画像を削除する
  assert.equal(c.sections[0].items[0].id, id);
  assert.equal((await storage.ipc('image:get', ref)).ok, true);
});

test('複数選択 — 押している間は、行のクリックと Space で選択・解除する。もう一度押すか Esc で終わる', async (t) => {
  const b = await boot(t);
  const pick = () => b.$('[data-action="toggle-pick"]');
  const bar = () => b.$('.tsb-selbar');
  const pressed = () => pick().textContent === '複数選択を終了';
  assert.equal(pick().textContent, '複数選択');
  assert.equal(pressed(), false);
  b.click(b.row('i1'));
  pick().click();
  assert.ok(pressed());
  assert.deepEqual(b.selected(), [], '表示中の手順を、意図せず対象に含めない');
  assert.equal(bar().hidden, false);
  assert.equal(bar().querySelector('.cnt').textContent, '手順を押して選択');
  assert.ok([...bar().querySelectorAll('button')].every((x) => x.disabled));

  b.click(b.row('i2'));
  b.click(b.row('i4'));
  b.click(b.row('i5'));
  b.click(b.row('i4'));
  assert.deepEqual(b.selected(), ['i2', 'i5']);
  assert.deepEqual(b.open(), ['i1'], '表示中の手順は変わらない');
  b.key('ArrowDown'); b.key('ArrowDown');
  assert.deepEqual(b.open(), ['i3']);
  assert.deepEqual(b.selected(), ['i2', 'i5'], '↑・↓ で選択は変わらない');
  b.key(' ');
  assert.deepEqual(b.selected(), ['i2', 'i3', 'i5']);
  assert.equal(b.T.store.state.checklists[0].sections[1].items[0].done, false, '完了にしない');
  b.key(' ');
  assert.deepEqual(b.selected(), ['i2', 'i5']);
  b.click(b.phase('s1').querySelector('.tsb-phase-head'));
  assert.deepEqual(b.selected(), ['i2', 'i5'], 'フェーズを表示しても選択は残る');
  assert.ok(pressed());

  bar().querySelector('[data-action="menu-move-to"]').click();
  b.key('Escape', {}, b.$('#tb-menu .tb-menu-item'));
  assert.equal(b.$('#tb-menu'), null);
  assert.ok(pressed(), 'メニューを閉じる Esc では終わらない');
  bar().querySelector('[data-action="menu-move-to"]').click();
  b.$('#tb-menu [data-section="s3"]').click();
  assert.deepEqual(b.ids(), [['i1'], ['i3', 'i4'], ['i2', 'i5']]);
  assert.deepEqual(b.selected(), ['i2', 'i5']);
  assert.ok(pressed(), '続けて選べる');

  b.key('Escape');
  assert.equal(pressed(), false);
  assert.equal(bar().hidden, true);
  assert.deepEqual(b.selected(), b.open(), '表示中の 1 件に戻る');
  pick().click(); b.click(b.row('i1')); pick().click();
  assert.equal(pressed(), false, 'もう一度押すと終わる');
  b.click(b.row('i1'));
  assert.deepEqual(b.open(), ['i1'], '終わった後のクリックは、手順を表示する');
});

test('複数選択 — 先に選んだ手順は残す。手順詳細の入力を始めた時と、検索結果へ移った時は終わる。ToDo 型も同じ', async (t) => {
  const b = await boot(t, { id: 'c2' });
  const pressed = () => b.$('[data-action="toggle-pick"]').textContent === '複数選択を終了';
  b.click(b.row('j1'));
  b.click(b.row('j3'), { ctrlKey: true });
  b.$('[data-action="toggle-pick"]').click();
  assert.deepEqual(b.selected(), ['j1', 'j3']);
  b.click(b.row('j2'));
  assert.deepEqual(b.selected(), ['j1', 'j2', 'j3']);
  b.$('#app .item.is-open .item-text').focus();
  assert.equal(pressed(), false);
  assert.equal(b.selected().length, 1);
  b.$('[data-action="toggle-pick"]').click();
  assert.equal(b.$('.tsb-selbar .cnt').textContent, '項目を押して選択');
  b.win.__clmApp.showStep('c2', 'j3');
  assert.equal(pressed(), false);
  b.$('[data-action="toggle-pick"]').click();
  await b.show('c1');
  assert.equal(pressed(), false, 'ほかの手順書には引き継がない');
});

test('行の説明 — Ctrl・Shift の選び方と、チェック欄の働きを表示する', async (t) => {
  const b = await boot(t);
  assert.match(b.row('i2').title, /Ctrl＋クリックで 1 件ずつ、Shift＋クリックで範囲を選択/);
  assert.equal(b.row('i1').querySelector('.tsb-check').title, '完了を取り消す');
  assert.equal(b.row('i2').querySelector('.tsb-check').title, '完了にする');
  b.row('i2').querySelector('.tsb-check').click();
  assert.equal(b.row('i2').querySelector('.tsb-check').title, '完了を取り消す');
});

test('手順詳細 — ［フェーズへ移動］［複製］［削除］は、選択した手順だけに働く。表示中の手順は、選択していなければ変えない', async (t) => {
  const b = await boot(t, ONE);
  const asked = [];
  let answer = true;
  b.win.confirm = (m) => { asked.push(m); return answer; };
  const op = (a) => b.$(`#app .item.is-open [data-action="${a}"]`);
  const labels = () => ['menu-move-to', 'duplicate-item', 'delete-item'].map((a) => op(a).textContent);
  const undo = () => b.$('[data-action="undo"]').click();
  const start = b.ids();
  const plainLabels = ['フェーズへ移動 ▾', '複製', '削除'];
  b.click(b.row('i1'));
  assert.deepEqual(labels(), plainLabels);
  b.$('[data-action="toggle-pick"]').click();
  assert.deepEqual(labels(), plainLabels, '0 件の間は、表示中の手順が対象');

  // 1 件だけを選び、表示中の手順と違う時
  b.click(b.row('i5'));
  assert.deepEqual(labels(), ['フェーズへ移動（手順 5）▾', '複製（手順 5）', '削除（手順 5）']);
  op('delete-item').click();
  assert.match(asked.pop(), /^手順 5「備考」を削除しますか？/);
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i3', 'i4'], []]);
  assert.deepEqual(b.open(), ['i1']);
  undo();
  assert.deepEqual(b.selected(), ['i5'], '元に戻すと、選択も戻る');
  assert.deepEqual(b.open(), ['i1']);

  // 表示中の手順 i1 を含まない 3 件
  b.click(b.row('i2')); b.click(b.row('i4'));
  assert.deepEqual(labels(), ['フェーズへ移動（3件）▾', '複製（3件）', '削除（3件）']);
  op('menu-move-to').focus(); // マウスで押すと、先にフォーカスが移る
  assert.deepEqual(b.selected(), ['i2', 'i4', 'i5'], 'ボタンを押しても選択は変わらない');
  op('menu-move-to').click();
  b.$('#tb-menu [data-section="s3"]').click();
  assert.deepEqual(b.ids(), [['i1'], ['i3'], ['i2', 'i4', 'i5']]);
  undo();
  assert.deepEqual(b.ids(), start);
  assert.deepEqual(b.selected(), ['i2', 'i4', 'i5']);
  assert.deepEqual(b.open(), ['i1']);

  op('duplicate-item').click();
  assert.equal(b.ids().flat().length, 8);
  b.toast().querySelector('.toast-action').click(); // 通知の［元に戻す］でも同じ
  assert.deepEqual(b.selected(), ['i2', 'i4', 'i5']);

  answer = false;
  op('delete-item').click();
  assert.match(asked.pop(), /選択した 3 件の手順を削除しますか？/);
  assert.deepEqual(b.ids(), start, '確認で取り消した時');
  answer = true;
  op('delete-item').click();
  assert.deepEqual(b.ids(), [['i1'], ['i3'], []]);
  assert.deepEqual(labels(), plainLabels);
  undo();
  assert.deepEqual(b.selected(), ['i2', 'i4', 'i5']);
  b.$('[data-action="redo"]').click();
  undo();
  assert.deepEqual(b.selected(), ['i2', 'i4', 'i5'], 'やり直してから元に戻した時');
  asked.length = 0;
  b.key('Delete');
  assert.match(asked.pop(), /選択した 3 件/, 'Delete キーも同じ対象');
  assert.deepEqual(b.ids(), [['i1'], ['i3'], []]);
  undo();
  b.key('Escape');

  // 表示中の 1 件だけの時は、今までどおり確認なしで削除する
  asked.length = 0;
  assert.deepEqual(labels(), plainLabels);
  op('delete-item').click();
  assert.deepEqual(asked, []);
  assert.deepEqual(b.ids(), [['i2'], ['i3', 'i4', 'i5'], []]);
});

test('手順詳細 — ［複数選択］を使わず Ctrl で表示中の手順を外した時も、選択した手順だけに働く', async (t) => {
  const b = await boot(t, ONE);
  b.click(b.row('i1'));
  b.click(b.row('i4'), { ctrlKey: true });
  b.click(b.row('i1'), { ctrlKey: true });
  assert.deepEqual(b.selected(), ['i4']);
  const dup = b.$('#app .item.is-open [data-action="duplicate-item"]');
  assert.equal(dup.textContent, '複製（手順 4）');
  dup.click();
  assert.deepEqual(b.ids().map((x) => x.length), [2, 4, 0]);
});

test('手順詳細 — 元に戻すなどで別の手順を表示した時は、前の 1 件の選択を残さない', async (t) => {
  const b = await boot(t);
  b.T.store.commit((s) => { s.checklists[0].sections[1].items[0].text = '変更'; });
  b.click(b.row('i1'));
  b.$('[data-action="undo"]').click();
  assert.deepEqual(b.open(), ['i3']);
  assert.deepEqual(b.selected(), ['i3']);
  b.click(b.row('i1'));
  b.T.setDetail({ item: 'i4' });
  assert.deepEqual(b.selected(), ['i4']);
  assert.equal(b.$('#app .item.is-open [data-action="delete-item"]').textContent, '削除');
});

test('手順詳細 — 欄をマウスで押している間は、選択とボタンの件数を変えない（押した所が動かないように）', async (t) => {
  const b = await boot(t);
  b.click(b.row('i1'));
  b.click(b.row('i2'), { ctrlKey: true });
  const ta = b.$('#app .item.is-open .item-text');
  ta.dispatchEvent(new b.win.Event('pointerdown', { bubbles: true }));
  ta.focus();
  assert.deepEqual(b.selected(), ['i1', 'i2']);
  ta.dispatchEvent(new b.win.Event('pointerup', { bubbles: true }));
  await waitFor(() => b.selected().length === 1, { label: '離した後' });
  assert.deepEqual(b.selected(), ['i1']);
});

test('Shift+↑・↓ — 起点からの範囲を広げる・狭める。たたんだフェーズの手順は含めない', async (t) => {
  const b = await boot(t);
  b.click(b.row('i2'));
  b.key('ArrowDown', { shiftKey: true }); b.key('ArrowDown', { shiftKey: true });
  assert.deepEqual(b.selected(), ['i2', 'i3', 'i4']);
  assert.deepEqual(b.open(), ['i2']);
  b.key('ArrowUp', { shiftKey: true });
  assert.deepEqual(b.selected(), ['i2', 'i3']);
  b.key('ArrowUp', { shiftKey: true }); b.key('ArrowUp', { shiftKey: true }); b.key('ArrowUp', { shiftKey: true });
  assert.deepEqual(b.selected(), ['i1', 'i2'], '起点を越えて反対側へ、先頭で止まる');
  b.key('ArrowDown');
  assert.deepEqual(b.selected(), ['i3'], 'Shift を離すと 1 件に戻る');

  b.$('[data-action="toggle-pick"]').click();
  b.click(b.row('i1'));
  b.click(b.row('i4'));
  b.key('ArrowDown', { shiftKey: true });
  assert.deepEqual(b.selected(), ['i1', 'i4', 'i5'], '［複数選択］の間は、先に選んだ手順を残す');
  b.key('ArrowUp', { shiftKey: true });
  assert.deepEqual(b.selected(), ['i1', 'i4']);
  b.key('Escape');
  b.click(b.fold('s1'));
  b.click(b.row('i3'));
  b.key('ArrowUp', { shiftKey: true });
  assert.deepEqual(b.selected(), ['i3']);
});

test('長いフェーズ名 — 一覧・手順詳細・移動先の一覧で全文を表示でき、件数は名前と分けて残す', async (t) => {
  const lists = seed();
  const long = '申請の受付と申請内容の事前確認および総務部への引き継ぎ';
  lists[0].sections[1].title = long;
  const b = await boot(t, { lists });
  assert.ok(b.phase('s2').querySelector('.tsb-phase-head').title.startsWith(long + '\n'));
  b.click(b.row('i3'));
  assert.equal(b.$('#app .item.is-open .detail-phase').title, long);
  b.$('#app .item.is-open [data-action="menu-move-to"]').click();
  const m = b.$('#tb-menu [data-section="s2"]');
  assert.equal(m.title, `${long}（現在のフェーズ）`);
  assert.deepEqual([...m.children].map((x) => x.textContent), [long, '（現在のフェーズ）']);
  b.$('#tb-menu').remove();
  const ti = b.$('#app .section[data-section="s2"] .section-title');
  ti.value = '入力';
  ti.dispatchEvent(new b.win.Event('change', { bubbles: true }));
  assert.ok(b.phase('s2').querySelector('.tsb-phase-head').title.startsWith('入力\n'));
  assert.equal(b.$('#app .item[data-item="i3"] .detail-phase').title, '入力');
});

test('フェーズ名・手順の内容を変えた直後 — 読み上げ名と説明も新しい名前になる', async (t) => {
  const b = await boot(t);
  const change = (sel, v) => { const el = b.$(sel); el.value = v; el.dispatchEvent(new b.win.Event('change', { bubbles: true })); };
  b.click(b.fold('s2'));
  change('#app .section[data-section="s1"] .section-title', '新しい名前');
  change('#app .section[data-section="s2"] .section-title', '別の名前');
  change('#app .item[data-item="i2"] .item-text', '1行目\n2行目');
  assert.equal(b.fold('s1').getAttribute('aria-label'), '新しい名前の手順をたたむ');
  assert.equal(b.fold('s1').title, '新しい名前の手順の行をたたみます');
  assert.equal(b.fold('s2').getAttribute('aria-label'), '別の名前の手順を開く');
  assert.equal(b.row('i2').title, '1行目\n2行目\nドラッグで並べ替え（フェーズ間も可）\nCtrl＋クリックで 1 件ずつ、Shift＋クリックで範囲を選択');
  // 古い名前が、一覧と手順詳細のどの説明にも残らない
  const old = b.$$('#thumbs [title], #thumbs [aria-label], #app [title], #app [aria-label]').filter((e) => /準備|入力の|利用日/.test(`${e.title} ${e.getAttribute('aria-label')}`));
  assert.deepEqual(old.map((e) => e.outerHTML), []);
});

test('たたんだフェーズの手順を表示中の ↑・↓ — 移る先がない時は動かない', async (t) => {
  const b = await boot(t);
  b.click(b.row('i4'));
  b.click(b.fold('s2')); // s3 は手順がないので、下に見えている手順はない
  b.key('ArrowDown');
  assert.deepEqual(b.open(), ['i4']);
  b.key('ArrowDown', { shiftKey: true });
  assert.deepEqual([b.open(), b.selected()], [['i4'], []]);
  b.key('ArrowUp', { shiftKey: true });
  assert.deepEqual([b.open(), b.selected()], [['i4'], ['i2']], 'Shift+↑ は、すぐ上に見えている手順から選ぶ');
  b.key('ArrowUp');
  assert.deepEqual(b.open(), ['i2']);

  b.click(b.fold('s2'));
  b.click(b.row('i1'));
  b.click(b.fold('s1'));
  b.key('ArrowUp');
  assert.deepEqual(b.open(), ['i1']);
  b.key('ArrowUp', { shiftKey: true });
  assert.deepEqual(b.selected(), []);
  b.$('[data-action="toggle-pick"]').click();
  b.key('ArrowUp');
  assert.deepEqual(b.open(), ['i1'], '［複数選択］の間も同じ');
  b.key('ArrowDown');
  assert.deepEqual(b.open(), ['i3']);
});

test('手順一覧を閉じた時 — 選択を表示中の 1 件に戻し、見えない手順を対象にしない', async (t) => {
  const b = await boot(t, ONE);
  b.win.confirm = () => true;
  const del = () => b.$('#app .item.is-open [data-action="delete-item"]');
  b.click(b.row('i1'));
  b.$('[data-action="toggle-pick"]').click();
  b.click(b.row('i3')); b.click(b.row('i4'));
  del().click();
  b.$('[data-action="undo"]').click();
  assert.equal(del().textContent, '削除（2件）');
  b.$('[data-action="redo"]').click();
  b.$('[data-action="toggle-thumbs"]').click();
  b.$('[data-action="undo"]').click();
  assert.equal(b.T.thumbsCollapsed(), true, '元に戻しても一覧は開かない');
  assert.equal(del().textContent, '削除', '閉じている間に元に戻した時');
  b.$('[data-action="toggle-thumbs"]').click();
  b.$('[data-action="toggle-pick"]').click();
  b.click(b.row('i3')); b.click(b.row('i4'));
  b.$('[data-action="toggle-thumbs"]').click();
  assert.equal(del().textContent, '削除');
  const all = b.ids().flat(), [shown] = b.open();
  del().click();
  assert.deepEqual(b.ids().flat(), all.filter((id) => id !== shown), '表示中の 1 件だけを削除する');
});

test('手順詳細のボタン — 説明に対象を書く。1 件の移動・複製・削除の通知は、番号と内容を書く', async (t) => {
  const b = await boot(t, ONE);
  const op = (a) => b.$(`#app .item.is-open [data-action="${a}"]`);
  const titles = () => ['menu-move-to', 'duplicate-item', 'delete-item'].map((a) => op(a).title);
  b.click(b.row('i1'));
  assert.deepEqual(titles(), ['この手順を、一覧から選んだフェーズの末尾へ移動します', 'この手順と同じ内容の手順を、すぐ下に作ります', 'この手順を削除します']);
  b.$('[data-action="toggle-pick"]').click();
  b.click(b.row('i5'));
  assert.deepEqual(titles(), ['手順 5「備考」を、一覧から選んだフェーズの末尾へ移動します', '手順 5「備考」と同じ内容の手順を、すぐ下に作ります', '手順 5「備考」を削除します']);
  op('delete-item').click();
  assert.match(b.toast().textContent, /^手順 5「備考」を削除しました/);
  b.$('[data-action="undo"]').click();
  op('menu-move-to').click();
  b.$('#tb-menu [data-section="s3"]').click();
  assert.match(b.toast().textContent, /^手順 5「備考」を「.+」の末尾へ移動しました/);
  b.$('[data-action="undo"]').click();
  op('duplicate-item').click();
  assert.match(b.toast().textContent, /^手順 5「備考」を複製しました/);
  b.$('[data-action="undo"]').click();
  b.click(b.row('i4'), { ctrlKey: true }); // 1 件の複製の後は、内容の欄に移るため［複数選択］は終わっている
  assert.deepEqual(titles(), ['選んだ2件の手順を、一覧から選んだフェーズの末尾へ移動します', '選んだ2件の手順と同じ内容の手順を、すぐ下に作ります', '選んだ2件の手順を削除します']);
  op('delete-item').click();
  assert.match(b.toast().textContent, /^2件の手順を削除しました/);

  const lists = seed(); lists[0].type = 'todo';
  const d = await boot(t, { lists, ...ONE });
  d.click(d.row('i1'));
  d.$('[data-action="toggle-pick"]').click();
  d.click(d.row('i5'));
  const label = (a) => d.$(`#app .item.is-open [data-action="${a}"]`).textContent;
  assert.deepEqual(['menu-move-to', 'duplicate-item', 'delete-item'].map(label), ['セクションへ移動（項目 5）▾', '複製（項目 5）', '削除（項目 5）']);
});

test('元に戻す — 追加・統合・削除・並べ替えの前に表示していた物へ戻る', async (t) => {
  const b = await boot(t);
  const undo = () => b.$('[data-action="undo"]').click();
  const press = (a) => b.$(`#app .item.is-open [data-action="${a}"]`).dispatchEvent(new b.win.Event('pointerdown', { bubbles: true, cancelable: true }));
  const section = () => (b.$('#app .item.is-open') ? null : b.$('#app .section.is-open').dataset.section);
  const start = b.ids();
  b.click(b.row('i3'));
  b.$('[data-action="add-step-here"]').click();
  assert.notDeepEqual(b.open(), ['i3']);
  undo();
  assert.deepEqual([b.open(), b.selected(), b.ids()], [['i3'], ['i3'], start], '手順の追加');
  b.$('[data-action="redo"]').click();
  b.$('[data-action="redo"]').click();
  undo();
  assert.deepEqual(b.open(), ['i3'], 'やり直した後');

  b.$('[data-action="add-step-here"]').click();
  b.$('[data-action="add-step-here"]').click();
  undo(); undo();
  assert.deepEqual(b.open(), ['i3'], '続けて 2 回');

  b.$('[data-action="add-step-here"]').click();
  b.T.setDetail({ item: 'i1' });
  undo();
  assert.deepEqual(b.open(), ['i3'], '追加の後に別の手順を表示していた時');

  b.$('[data-action="add-section-here"]').click();
  undo();
  assert.deepEqual(b.open(), ['i3'], 'フェーズの追加');

  b.click(b.row('i4'));
  press('merge-item-up');
  assert.deepEqual(b.open(), ['i3']);
  undo();
  assert.deepEqual(b.open(), ['i4'], '統合');
  press('merge-item-up');
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual([b.open(), b.ids()], [['i4'], start], '統合（通知の［元に戻す］）');

  b.click(b.row('i1'));
  press('move-item-down');
  b.T.setDetail({ item: 'i5' });
  undo();
  assert.deepEqual([b.open(), b.ids()], [['i1'], start], '並べ替え');

  b.T.setDetail({ section: 's2' });
  b.$('#app .section.is-open [data-action="add-item-btn"]').click();
  undo();
  assert.equal(section(), 's2', 'フェーズの詳細で手順を追加');
  b.$('#app .section.is-open [data-action="delete-section"]').click();
  undo();
  assert.equal(section(), 's2', 'フェーズの削除');

  // 内容だけが変わった時は、変わった手順を表示する（今までの決まり）
  b.click(b.row('i5'));
  b.T.store.commit((s) => { s.checklists[0].sections[0].items[0].text = '変更'; });
  undo();
  assert.deepEqual(b.open(), ['i1']);
});

test('元に戻す — ホーム画面に移ってから戻した時は、次に開いた時に、操作の前の手順を表示する', async (t) => {
  const b = await boot(t);
  b.click(b.row('i4'));
  b.$('#app .item.is-open [data-action="delete-item"]').click();
  const btn = b.toast().querySelector('.toast-action');
  b.win.location.hash = '#/';
  await waitFor(() => b.$('.home'));
  btn.click();
  await b.show('c1');
  assert.deepEqual(b.open(), ['i4']);
});

// 選んでいない手順が、削除・移動の対象に入るのを防ぐ。［複数選択］を続けている間は、選択が増えないことを操作ごとに確かめる
test('［複数選択］の間 — ほかの操作で、選んでいない手順が選択に入らない', async (t) => {
  const act = (b, a) => b.$(`#app .item.is-open [data-action="${a}"]`);
  const down = (b, a) => act(b, a).dispatchEvent(new b.win.Event('pointerdown', { bubbles: true, cancelable: true }));
  const btn = (b, a) => b.$(`[data-action="${a}"]`).click();
  const edit = (b, fn) => b.T.store.commit((s) => fn(s.checklists[0]));
  const ops = {
    'フェーズをたたんで開く': (b) => { b.click(b.fold('s1')); b.click(b.fold('s1')); },
    'すべてたたむ・すべて開く': (b) => { btn(b, 'fold-all'); btn(b, 'unfold-all'); },
    '画像の表示の切り替え': (b) => { btn(b, 'toggle-thumb-images'); btn(b, 'toggle-thumb-images'); },
    '再描画': (b) => { b.T.updateThumbSidebar(b.T.store.state.checklists[0]); },
    '別の手順の内容の変更と、元に戻す・やり直す': (b) => { edit(b, (c) => { c.sections[1].items[0].text = 'x'; }); btn(b, 'undo'); btn(b, 'redo'); },
    '手順が増える変更と、元に戻す・やり直す': (b) => { edit(b, (c) => { c.sections[0].items.push({ ...c.sections[0].items[0], id: 'n1' }); }); btn(b, 'undo'); btn(b, 'redo'); },
    '表示中の手順がなくなる変更と、元に戻す': (b) => { edit(b, (c) => { c.sections[0].items.shift(); }); btn(b, 'undo'); },
    'フェーズの表示': (b) => { b.click(b.phase('s2').querySelector('.tsb-phase-head')); },
    '別の手順の表示': (b) => { b.T.setDetail({ item: 'i3' }); },
    '↑・↓': (b) => { b.key('ArrowDown'); b.key('ArrowDown'); b.key('ArrowUp'); },
    '下へ移動と、元に戻す': (b) => { down(b, 'move-item-down'); btn(b, 'undo'); },
    'フェーズへ移動と、元に戻す・やり直す': (b) => { act(b, 'menu-move-to').click(); b.$('#tb-menu [data-section="s3"]').click(); btn(b, 'undo'); btn(b, 'redo'); btn(b, 'undo'); },
    '表示中の手順の完了': (b) => { act(b, 'toggle').click(); },
    '検索からの移動': (b) => { const q = b.$('#tb-search'); q.value = '備考'; q.dispatchEvent(new b.win.Event('input', { bubbles: true })); b.key('Enter', {}, q); },
    '未入力件数': (b) => { b.$('.tsb-missing button:not([hidden])').click(); },
    '手順を追加': (b) => btn(b, 'add-step-here'),
    'フェーズを追加': (b) => btn(b, 'add-section-here'),
    '手順一覧を閉じて開く': (b) => { btn(b, 'toggle-thumbs'); btn(b, 'toggle-thumbs'); },
    '手順詳細の複製': (b) => { act(b, 'duplicate-item').click(); },
  };
  const ended = new Set();
  for (const [name, run] of Object.entries(ops)) {
    for (const chosen of [[], ['i5']]) {
      const b = await boot(t);
      b.click(b.row('i1'));
      btn(b, 'toggle-pick');
      chosen.forEach((id) => b.click(b.row(id)));
      run(b);
      if (b.$('[data-action="toggle-pick"]').textContent === '複数選択を終了') {
        // 隠した手順は選択から外れる（2.1）。それ以外は、選んだ手順がそのまま残る
        const made = b.ids().flat().filter((id) => !/^i\d$/.test(id)); // 選んだ手順の複製の後は、作った手順を選択する
        const want = name === 'すべてたたむ・すべて開く' ? [] : name === '手順詳細の複製' && chosen.length ? made : chosen;
        assert.deepEqual(b.selected(), want, `${name}（${chosen}）`);
      } else { // 終わった時は、通常の状態（表示中の 1 件だけの選択）に戻る
        ended.add(name);
        assert.ok(b.selected().length <= 1 && b.selected().every((id) => id === b.open()[0]), `${name}（${chosen}）: ${b.selected()}`);
      }
    }
  }
  assert.deepEqual([...ended], ['検索からの移動', '未入力件数', '手順を追加', '手順一覧を閉じて開く'], '［複数選択］が終わる操作');
});

test('［複数選択］の間 — 始める前の操作を元に戻しても、その時に表示していた手順を選択しない', async (t) => {
  const b = await boot(t);
  b.click(b.row('i2'));
  b.$('#app .item.is-open [data-action="menu-move-to"]').click();
  b.$('#tb-menu [data-section="s3"]').click();
  b.$('[data-action="toggle-pick"]').click();
  b.click(b.row('i5'));
  b.$('[data-action="undo"]').click();
  assert.deepEqual([b.selected(), b.open(), b.ids()[0]], [['i5'], ['i2'], ['i1', 'i2']]);
});

test('元に戻す — 移動の後にフェーズをたたんでも、選択した全件が戻る', async (t) => {
  const b = await boot(t);
  b.click(b.row('i1'));
  b.$('[data-action="toggle-pick"]').click();
  ['i2', 'i3', 'i5'].forEach((id) => b.click(b.row(id)));
  b.$('#app .item.is-open [data-action="menu-move-to"]').click();
  b.$('#tb-menu [data-section="s3"]').click();
  b.$('[data-action="fold-all"]').click();
  b.$('[data-action="undo"]').click();
  assert.deepEqual(b.selected(), ['i2', 'i3', 'i5']);
  assert.ok(!b.folded().includes('s1') && !b.folded().includes('s2'));
});

test('元に戻す — 手順一覧を閉じて複製した時も、操作の前の手順へ戻る', async (t) => {
  const b = await boot(t);
  b.click(b.row('i3'));
  b.$('[data-action="toggle-thumbs"]').click();
  b.$('#app .item.is-open [data-action="duplicate-item"]').click();
  assert.notDeepEqual(b.open(), ['i3']);
  b.$('[data-action="undo"]').click();
  assert.deepEqual(b.open(), ['i3']);
  b.$('#app .item.is-open [data-action="duplicate-item"]').click();
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.open(), ['i3']);
});

test('手順詳細のボタン — 選択した手順が対象の間は、表示中の 1 件用のボタンを隠す', async (t) => {
  const b = await boot(t, ONE);
  b.click(b.row('i2'));
  const shown = () => b.$$('#app .item.is-open .detail-ops .btn').filter((x) => b.win.getComputedStyle(x).display !== 'none').length;
  assert.equal(shown(), 6);
  b.click(b.row('i3'), { ctrlKey: true });
  assert.equal(shown(), 3);
  b.$('[data-action="toggle-pick"]').click();
  b.key('Escape');
  assert.equal(shown(), 6);
});

const texts = (b) => b.$$('#toast-host .toast').map((e) => e.querySelector('.toast-text')?.textContent || e.textContent);

test('通知 — ［元に戻す］付きの通知は、その操作を元に戻した時に消える。ほかの通知は残る', async (t) => {
  const b = await boot(t);
  const undo = () => b.$('[data-action="undo"]').click();
  const move = (id, to) => { b.click(b.row(id)); b.$('#app .item.is-open [data-action="menu-move-to"]').click(); b.$(`#tb-menu [data-section="${to}"]`).click(); };
  move('i1', 's3');
  move('i3', 's3');
  assert.equal(texts(b).length, 2);
  undo();
  assert.equal(texts(b).length, 1);
  assert.match(texts(b)[0], /^手順 1「領収書」を/, '元に戻していない操作の通知は残る');
  b.key('z', { ctrlKey: true });
  assert.deepEqual(texts(b), [], 'Ctrl+Z でも消える');

  move('i1', 's3');
  b.T.store.commit((s) => { s.checklists[0].title = '変更'; });
  undo();
  assert.equal(texts(b).length, 1, '後の別の変更だけを戻した時は残る');
  assert.ok(b.toast().querySelector('.toast-action').disabled);
  undo();
  assert.deepEqual(texts(b), []);
});

test('通知 — 表示していない手順書が元に戻す・やり直すで変わった時に知らせる', async (t) => {
  const b = await boot(t);
  const undo = () => b.$('[data-action="undo"]').click();
  b.T.store.commit((s) => { s.checklists[0].sections[0].items[0].text = 'x'; });
  undo();
  assert.deepEqual(texts(b), [], '表示している手順書の時は出さない');
  b.$('[data-action="redo"]').click();
  await b.show('c2');
  undo();
  assert.deepEqual(texts(b), ['『交通費』の変更を元に戻しました']);
  b.$('[data-action="redo"]').click();
  assert.deepEqual(texts(b)[1], '『交通費』の変更をやり直しました');
  b.win.location.hash = '#/';
  await waitFor(() => b.$('.home'));
  undo();
  assert.deepEqual(texts(b)[2], '『交通費』の変更を元に戻しました', '一覧の画面');
  b.T.store.commit((s) => { s.checklists.forEach((c) => { c.title += '2'; }); });
  undo();
  assert.equal(texts(b).pop(), '2件のチェックリストの変更を元に戻しました');
});

test('元に戻す — 変わった手順がたたんだフェーズにある時は、そのフェーズを開く', async (t) => {
  const undo = (b) => b.$('[data-action="undo"]').click();
  // 別の手順を表示したまま i3 を s1 へドラッグし、s2 をたたむ
  let b = await boot(t);
  b.click(b.row('i1'));
  drag(b, b.row('i3'), b.row('i2'));
  assert.ok(b.ids()[0].includes('i3'));
  b.click(b.fold('s2'));
  undo(b);
  assert.deepEqual([b.folded(), b.open()], [[], ['i1']]);

  // 1 件だけを選んで削除し、たたみ、［複数選択］を押す
  b = await boot(t);
  b.win.confirm = () => true;
  b.click(b.row('i1'));
  b.click(b.row('i4'), { ctrlKey: true });
  b.click(b.row('i1'), { ctrlKey: true });
  b.key('Delete');
  b.click(b.fold('s2'));
  b.$('[data-action="toggle-pick"]').click();
  undo(b);
  assert.deepEqual([b.folded(), b.row('i4') != null], [[], true]);

  // まとめて移動: 対象のフェーズをすべて開く。関係のないフェーズは開かない
  b = await boot(t);
  b.click(b.row('i1'));
  b.click(b.row('i4'), { ctrlKey: true });
  b.$('.tsb-selbar [data-action="menu-move-to"]').click();
  b.$('#tb-menu [data-section="s3"]').click();
  b.$('[data-action="fold-all"]').click();
  undo(b);
  assert.deepEqual(b.folded(), ['s3']);

  // 内容だけが多くの手順で変わった時: 最初の手順のフェーズだけを開く。見えている手順があれば開かない
  b = await boot(t);
  const all = () => b.T.store.commit((s) => { s.checklists[0].sections.forEach((x) => x.items.forEach((i) => { i.note = 'x'; })); });
  b.T.setDetail({ section: 's3' });
  all();
  b.$('[data-action="fold-all"]').click();
  undo(b);
  assert.deepEqual(b.folded(), ['s2', 's3']);

  // フェーズの削除: たたんだ状態も戻る
  b = await boot(t);
  b.click(b.fold('s2'));
  b.click(b.phase('s2').querySelector('.tsb-phase-head'));
  b.$('#app .section.is-open [data-action="delete-section"]').click();
  undo(b);
  assert.deepEqual(b.folded(), ['s2']);
});

test('並べ替えの範囲 — 動かした記録がない時は、並び順が変わった範囲の手順を返す', async (t) => {
  const b = await boot(t);
  const c = (...ids) => ({ sections: ids.map((x, i) => ({ id: 's' + i, items: x.map((id) => ({ id })) })) });
  const f = (x, y) => plain(b.T.reorderedItems(x, y));
  assert.deepEqual(f(c(['a', 'b', 'c', 'd'], ['e']), c(['a', 'c', 'b', 'd'], ['e'])), ['c', 'b']);
  assert.deepEqual(f(c(['a', 'b'], ['c']), c(['a'], ['b', 'c'])), ['b'], 'フェーズだけが変わった時');
  assert.deepEqual(f(c(['a'], ['b']), c(['a'], ['b'])), []);
});

test('フェーズを追加 — 前の手順の選択を外す。［複数選択］の間は、選んだ手順を残す', async (t) => {
  const b = await boot(t);
  const asked = [];
  b.win.confirm = (m) => { asked.push(m); return false; };
  b.click(b.row('i2'));
  b.$('[data-action="add-section-here"]').click();
  assert.deepEqual(b.selected(), []);
  b.key('Escape', {}, b.doc.activeElement);
  b.key('Delete');
  assert.deepEqual(asked, []);
  b.$('[data-action="toggle-pick"]').click();
  b.click(b.row('i3'));
  b.$('[data-action="add-section-here"]').click();
  assert.deepEqual(b.selected(), ['i3']);
});
