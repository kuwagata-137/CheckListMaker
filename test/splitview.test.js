'use strict';
// 分割表示・検索・誤操作防止・キーボード操作（v1.2.0）。仕様は docs/spec-split-view.md。
// 見た目（配置・色・幅）は jsdom では確かめられないため、画面に表示しない Electron で確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor, createMainStorage, PX_JPEG } = require('./harness');

const STORAGE_KEY = 'checklistmaker.v1';
const plain = (v) => JSON.parse(JSON.stringify(v));
const item = (id, text, more = {}) => Object.assign({ id, text, done: false, note: '', time: '', body: '', images: [] }, more);
const list = (id, title, type, sections, more = {}) => Object.assign({ id, title, type, createdAt: 1, updatedAt: 1, sections }, more);
const seed = () => [
  list('c1', '交通費を精算する手順', 'template', [
    { id: 's1', title: '申請前の準備', items: [item('i1', '領収書を用意する', { done: true, time: '3', images: [PX_JPEG] }), item('i2', '利用日を確認する', { note: 'ＩＣカードの履歴も見る' })] },
    { id: 's2', title: '申請書の入力', items: [item('i3', '区間と金額を入力する', { time: '5', body: '<p>金額は<b>実際に払った</b>合計</p>' }), item('i4', '')] },
  ]),
  list('c2', '買い物リスト', 'todo', [{ id: 't1', title: '', items: [item('j1', '電池', { done: true }), item('j2', '封筒')] }]),
];

async function boot(t, { lists = seed(), id = 'c1', ...opts } = {}) {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify({ checklists: lists, settings: { theme: 'auto' } }) }, ...opts });
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.document, win = app.window;
  if (id) {
    win.location.hash = '#/c/' + id;
    await waitFor(() => doc.querySelector('#thumbs .tsb-card'), { label: '編集画面' });
  } else await waitFor(() => doc.querySelector('.home'), { label: 'ホーム画面' });
  const $ = (s) => doc.querySelector(s);
  return {
    app, T, doc, win, $,
    open: () => [...doc.querySelectorAll('#app .item.is-open')].map((e) => e.dataset.item),
    row: (i) => $(`#thumbs .tsb-card[data-item="${i}"]`),
    ids: (c = 'c1') => plain(T.store.state.checklists.find((x) => x.id === c).sections.map((s) => s.items.map((x) => x.id))),
    key: (el, key, mods = {}) => el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods })),
    change: (el, value) => { el.value = value; el.dispatchEvent(new win.Event('change', { bubbles: true })); },
    search: (q) => { $('#tb-search').value = q; $('#tb-search').dispatchEvent(new win.Event('input', { bubbles: true })); },
    toast: () => [...doc.querySelectorAll('#toast-host .toast')].pop(),
  };
}

test('手順詳細 — 選んだ 1 件だけを表示し、行を押しても描き直さない', async (t) => {
  const b = await boot(t);
  assert.deepEqual(b.open(), ['i1'], '開いた時は最初の手順');
  const ta = b.$('#app .item[data-item="i3"] .item-text');
  b.row('i3').click();
  assert.deepEqual(b.open(), ['i3']);
  assert.equal(b.$('#app .item[data-item="i3"] .item-text'), ta, '同じ要素のまま');
  assert.ok(b.$('#app .section[data-section="s2"]').classList.contains('is-open'));
  assert.ok(!b.$('#app .section[data-section="s1"]').classList.contains('is-open'));
  assert.ok(b.row('i3').classList.contains('is-current'));

  b.$('#thumbs .tsb-phase-head[data-section="s1"]').click();
  assert.deepEqual(b.open(), [], 'フェーズの詳細では手順を表示しない');
  assert.ok(b.$('#app .section[data-section="s1"]').classList.contains('show-head'));
  b.row('i1').dispatchEvent(new b.win.MouseEvent('click', { bubbles: true, ctrlKey: true }));
  assert.deepEqual(b.open(), [], 'Ctrl を押しながらの時は選択だけを変える');
});

test('手順詳細 — すべてのボタンに名称がある', async (t) => {
  const b = await boot(t);
  const names = [...b.doc.querySelectorAll('#app .item[data-item="i2"] .detail-ops button')].map((x) => x.textContent);
  assert.deepEqual(names, ['↑ 上へ移動', '↓ 下へ移動', 'フェーズへ移動 ▾', '複製', '上の手順と統合', '削除']);
  for (const btn of b.doc.querySelectorAll('#topbar button.icon')) assert.ok(btn.querySelector('.tb-lb').textContent.trim(), btn.dataset.action);
  for (const btn of b.doc.querySelectorAll('#app .item[data-item="i2"] .rb-btn')) assert.ok(btn.querySelector('.rb-lb').textContent.trim());
});

test('手順詳細 — 表示する 1 件の決め方（resolveDetailTarget）', async (t) => {
  const b = await boot(t);
  const c = seed()[0];
  const r = (w) => plain(b.T.resolveDetailTarget(c, w));
  assert.equal(r(undefined).item, 'i1');
  assert.deepEqual(r({ item: 'i3' }), { item: 'i3', section: 's2', sectionIndex: 1, index: 2 });
  assert.equal(r({ item: 'gone', index: 1 }).item, 'i2', '消えた手順と同じ位置');
  assert.equal(r({ item: 'gone', index: 9 }).item, 'i4', '最後が消えたら 1 つ前');
  assert.deepEqual(r({ section: 'gone', sectionIndex: 5 }), { section: 's2', sectionIndex: 1 });
  assert.equal(r({ cover: true }).item, 'i1', '表紙がない時は最初の手順');
  assert.deepEqual(plain(b.T.resolveDetailTarget(Object.assign({}, c, { coverPage: { enabled: true } }), { cover: true })), { cover: true });
  assert.deepEqual(plain(b.T.resolveDetailTarget({ sections: [] }, null)), {});
});

test('手順一覧 — 欄の変更が、行を作り直さずに一覧と件数へ反映される', async (t) => {
  const b = await boot(t);
  const row = b.row('i2');
  b.change(b.$('#app .item[data-item="i2"] .item-text'), '利用日と区間を確認する');
  b.change(b.$('#app .item[data-item="i2"] .step-time-input'), '4');
  assert.equal(b.row('i2'), row, '同じ行のまま（押したクリックが失われない）');
  assert.equal(row.querySelector('.tsb-cap').textContent, '利用日と区間を確認する');
  assert.match(row.querySelector('.tsb-meta').textContent, /4分/);
  assert.match(b.$('.tsb-progress').textContent, /1 \/ 4 完了（25%） ・ 総所要 約12分/);
  assert.match(b.$('.tsb-missing').textContent, /所要時間なし 1件/);
  b.change(b.$('#app .section[data-section="s1"] .section-title'), '準備');
  assert.equal(b.$('#thumbs .tsb-phase-head[data-section="s1"] .nm').textContent, '準備');
  assert.equal(b.$('#app .item[data-item="i2"] .detail-phase').textContent, '準備');
});

test('手順一覧 — チェック・↑↓キー・画像の表示の切り替え', async (t) => {
  const b = await boot(t);
  const check = b.row('i2').querySelector('.tsb-check');
  check.checked = true;
  check.dispatchEvent(new b.win.Event('change', { bubbles: true }));
  assert.equal(b.T.store.state.checklists[0].sections[0].items[1].done, true);
  b.key(b.$('#thumbs'), 'ArrowDown');
  b.key(b.$('#thumbs'), 'ArrowDown');
  assert.deepEqual(b.open(), ['i3'], 'フェーズをまたいで次へ進む');
  b.key(b.$('#thumbs'), 'ArrowUp');
  assert.deepEqual(b.open(), ['i2']);
  const undo = b.T.store.canUndo();
  assert.ok(b.$('#thumbs').classList.contains('with-images'), '既定は画像を表示する（v1.3.1）');
  b.$('[data-action="toggle-thumb-images"]').click();
  assert.ok(!b.$('#thumbs').classList.contains('with-images'));
  assert.equal(b.T.store.state.settings.thumbsImages, false);
  b.$('[data-action="toggle-thumb-images"]').click();
  assert.ok(b.$('#thumbs').classList.contains('with-images'));
  assert.equal(b.T.store.state.settings.thumbsImages, true);
  assert.equal(b.T.store.canUndo(), undo);
  assert.deepEqual(b.open(), ['i2'], '表示中の手順は変わらない');
});

test('未入力件数 — 押すたびに該当手順を順に表示し、最後まで進むと最初に戻る', async (t) => {
  const b = await boot(t);
  assert.deepEqual(plain(b.T.missingSteps(b.T.store.state.checklists[0])), { text: ['i4'], image: ['i2', 'i3', 'i4'], time: ['i2', 'i4'] });
  const press = () => b.$('[data-action="goto-missing"][data-kind="time"]').click();
  press(); assert.deepEqual(b.open(), ['i2']);
  press(); assert.deepEqual(b.open(), ['i4']);
  press(); assert.deepEqual(b.open(), ['i2']);
  const todo = await boot(t, { id: 'c2' });
  assert.equal(todo.$('.tsb-missing').textContent, '', 'ToDo 型には表示しない');
});

test('誤操作防止 — 削除の後の［元に戻す］で戻り、後に別の変更があると押せなくなる', async (t) => {
  const b = await boot(t);
  b.row('i2').click();
  b.$('#app .item[data-item="i2"] [data-action="delete-item"]').click();
  assert.deepEqual(b.ids(), [['i1'], ['i3', 'i4']]);
  assert.deepEqual(b.open(), ['i3'], '同じ位置に来た手順を表示する');
  assert.match(b.toast().textContent, /手順 2「利用日を確認する」を削除しました/);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i3', 'i4']]);
  assert.deepEqual(b.open(), ['i2'], '戻した手順を表示する');

  b.$('#app .section[data-section="s1"] [data-action="delete-section"]').click();
  assert.deepEqual(b.ids(), [['i3', 'i4']]);
  const toast = b.toast();
  assert.match(toast.textContent, /フェーズ「申請前の準備」を削除しました/);
  assert.equal(toast.querySelector('.toast-action').disabled, false);
  b.change(b.$('#app .item[data-item="i3"] .item-text'), '別の変更');
  assert.equal(toast.querySelector('.toast-action').disabled, true, '後の変更が戻るのを防ぐ');
  assert.deepEqual(b.ids(), [['i3', 'i4']]);
});

test('誤操作防止 — ［完了を削除］と手順書の削除にも通知を表示する', async (t) => {
  const b = await boot(t, { id: 'c2' });
  b.$('#topbar [data-action="clear-completed"]').click();
  assert.match(b.toast().textContent, /完了した 1 件の項目を削除しました/);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.ids('c2'), [['j1', 'j2']]);
  b.win.location.hash = '#/';
  await waitFor(() => b.$('.home'), { label: 'ホーム画面' });
  b.$('.card[data-id="c1"] [data-action="delete"]').click();
  assert.match(b.toast().textContent, /「交通費を精算する手順」を削除しました/);
  b.toast().querySelector('.toast-action').click();
  assert.equal(b.T.store.state.checklists.length, 2);
});

test('保存時刻 — 保存に成功した時だけ表示する', async (t) => {
  const st = createMainStorage();
  t.after(() => st.cleanup());
  let fail = false;
  const storage = { ipc: (ch, ...a) => (ch === 'storage:save' && fail ? { ok: false, error: '試験' } : st.ipc(ch, ...a)) };
  const app = bootApp({ storage });
  t.after(() => app.close());
  const T = await app.api();
  const saved = app.document.querySelector('.tb-saved');
  assert.equal(saved.textContent, '', '保存する前は表示しない');
  T.store.commit((s) => T.M.addChecklist(s, seed()[0]));
  await waitFor(() => /^保存済み \d{1,2}:\d{2}$/.test(saved.textContent), { label: '保存時刻' });
  saved.textContent = '';
  fail = true;
  T.store.commit((s) => { s.checklists[0].title = '変更'; });
  await T.store.flushPending();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved.textContent, '保存できていません', '失敗した時は時刻を更新しない');
});

test('キーボード操作 — Ctrl+Enter・Alt+↑↓・Ctrl+F。確認の窓を表示している間は働かない', async (t) => {
  const b = await boot(t);
  const ta = b.$('#app .item[data-item="i3"] .item-text');
  ta.focus();
  ta.value = '入力途中';
  b.key(ta, 'ArrowDown', { altKey: true });
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i4', 'i3']]);
  assert.equal(b.doc.activeElement, b.$('#app .item[data-item="i3"] .item-text'), 'カーソルは同じ欄に残る');
  b.key(b.doc.activeElement, 'ArrowDown', { altKey: true });
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i4', 'i3']], '端では動かない');
  b.key(b.doc.activeElement, 'Enter', { ctrlKey: true });
  assert.equal(b.ids()[1].length, 3);
  assert.equal(b.doc.activeElement.closest('.item').dataset.item, b.ids()[1][2], '追加した手順の欄へ移る');
  b.key(b.doc.body, 'f', { ctrlKey: true });
  assert.equal(b.doc.activeElement, b.$('#tb-search'));
  const ov = b.doc.createElement('div');
  ov.className = 'modal-overlay';
  b.doc.body.appendChild(ov);
  b.key(b.doc.body, 'Enter', { ctrlKey: true });
  assert.equal(b.ids()[1].length, 3);
});

test('検索 — 全角と半角・大文字と小文字を区別せず、語が全部含まれる手順だけを該当とする', async (t) => {
  const b = await boot(t);
  const c = b.T.store.state.checklists[0];
  const hits = (q) => { const r = b.T.searchChecklist(c, b.T.searchTerms(q)); return r ? plain(r.hits).map((h) => h.item || h.section) : null; };
  assert.deepEqual(hits('ic カード'), ['i2'], 'メモの「ＩＣカード」に該当');
  assert.deepEqual(hits('実際に払った'), ['i3'], '本文の書式をまたいで該当');
  assert.deepEqual(hits('申請'), ['s1', 's2'], 'フェーズ名');
  assert.deepEqual(hits('金額 区間'), ['i3']);
  assert.deepEqual(hits('交通費'), [], '題名だけが該当');
  assert.equal(hits('該当なし'), null);
  assert.equal(b.T.searchChecklist(c, []), null);
  const marked = (text, q) => plain(b.T.searchSnippet(text, b.T.searchTerms(q))).map((p) => (p.hit ? `[${p.text}]` : p.text)).join('');
  assert.equal(marked('㈱足利とＡＢＣ', 'abc'), '㈱足利と[ＡＢＣ]');
  assert.equal(marked('㈱足利', '株'), '[㈱]足利', '1 文字が複数文字に広がる時も元の文字を強調する');
  const overlap = plain(b.T.searchSnippet('ababab', ['ab', 'ba']));
  assert.equal(overlap.map((p) => p.text).join(''), 'ababab', '重なる語でも文字が増えない');
  assert.ok(overlap.every((p) => p.hit));
  assert.match(marked('あ'.repeat(80) + '目印' + 'い'.repeat(80), '目印'), /^…あ+\[目印\]い+…$/);
});

test('検索 — ホーム画面で絞り込み、該当した手順を選択して開く', async (t) => {
  const b = await boot(t, { id: null });
  const cards = () => [...b.doc.querySelectorAll('.card')].map((e) => e.dataset.id);
  assert.equal(cards().length, 2);
  b.search('金額');
  assert.deepEqual(cards(), ['c1']);
  const hit = b.$('.card .hit');
  assert.match(hit.textContent, /手順 3/);
  assert.equal(hit.querySelector('mark').textContent, '金額');
  hit.click();
  await waitFor(() => b.$('#app .editor'), { label: '編集画面' });
  assert.deepEqual(b.open(), ['i3']);
  assert.equal(b.$('#tb-search').value, '', '画面を移ると検索欄は空になる');
  b.win.location.hash = '#/';
  await waitFor(() => b.$('.home'), { label: 'ホーム画面' });
  assert.equal(cards().length, 2);
  b.search('<img src=x>');
  assert.match(b.$('.cards').textContent, /該当するチェックリストはありません/);
});

test('検索 — 編集画面では開いている手順書だけを検索し、Enter で最初の該当手順を表示する', async (t) => {
  const b = await boot(t);
  b.search('電池');
  assert.match(b.$('#search-pop').textContent, /該当する箇所はありません/);
  b.search('利用日');
  assert.equal(b.doc.querySelectorAll('#search-pop .hit').length, 1);
  b.key(b.$('#tb-search'), 'Enter');
  assert.deepEqual(b.open(), ['i2']);
  assert.equal(b.$('#search-pop'), null);
});

test('ホーム画面 — 種類の絞り込みと［作業を再開］', async (t) => {
  const b = await boot(t, { id: null });
  assert.deepEqual([...b.doc.querySelectorAll('[data-action="home-type"]')].map((x) => x.textContent.replace(/\s+/g, '')), ['すべて2', 'テンプレート1', 'ToDo1']);
  b.$('.home-type[data-type="todo"]').click();
  assert.deepEqual([...b.doc.querySelectorAll('.card')].map((e) => e.dataset.id), ['c2']);
  b.$('.home-type[data-type=""]').click();
  const btn = b.$('.card[data-id="c1"] [data-action="resume"]');
  assert.equal(btn.textContent, '作業を再開');
  btn.click();
  assert.match(b.$('.player-overlay').textContent, /利用日を確認する/, '未完了の最初の手順から始まる');
});

test('画像 — カーソルがない時の貼り付けは、表示中の手順に追加する', async (t) => {
  const b = await boot(t);
  b.row('i4').click();
  const file = new b.win.File([Buffer.from(PX_JPEG.split(',')[1], 'base64')], 'a.jpg', { type: 'image/jpeg' });
  const ev = new b.win.Event('paste', { bubbles: true, cancelable: true });
  ev.clipboardData = { items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => file }] };
  b.$('#thumbs').dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true, '貼り付け先が決まっている');
});

test('書き出した HTML — 検索欄と手順一覧があり、保存時刻は表示しない', async (t) => {
  const b = await boot(t);
  const html = b.T.buildStandaloneHtml(b.T.store.state.checklists[0]);
  const app = bootApp({ html });
  t.after(() => app.close());
  const T = await app.api();
  await waitFor(() => app.document.querySelector('#thumbs .tsb-card'), { label: '単体 HTML' });
  assert.ok(app.document.querySelector('#tb-search'));
  T.store.commit((s) => { s.checklists[0].title = '変更'; });
  await waitFor(() => app.document.querySelector('.title-input').value === '変更', { label: '題の表示' });
  assert.equal(app.document.querySelector('.tb-saved').textContent, '');
  assert.equal(app.document.querySelector('.title-input').value, '変更');
});

test('統合 — 統合先の手順を表示し、［元に戻す］で元の 2 件に戻る', async (t) => {
  const b = await boot(t);
  b.row('i2').click();
  const btn = b.$('#app .item.is-open [data-action="merge-item-up"]');
  btn.dispatchEvent(new b.win.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
  if (b.ids()[0].length === 2) btn.click();
  assert.deepEqual(b.ids(), [['i1'], ['i3', 'i4']]);
  assert.deepEqual(b.open(), ['i1'], '次の手順ではなく、統合先を表示する');
  assert.ok(b.row('i1').classList.contains('is-selected'));
  assert.ok(b.$('#app .item.is-open [data-action="merge-item-up"]').disabled, '続けて押しても無関係な手順を統合しない');
  assert.match(b.toast().textContent, /統合しました/);
  b.toast().querySelector('.toast-action').click();
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i3', 'i4']]);
  assert.deepEqual(b.open(), ['i2']);
});

test('検索 — Ctrl+Enter では検索結果を開かず、題名だけが該当した時も Enter が働く', async (t) => {
  const b = await boot(t);
  b.search('金額');
  b.key(b.$('#tb-search'), 'Enter', { ctrlKey: true });
  assert.deepEqual(b.ids()[1].slice(0, 1), ['i3']);
  assert.equal(b.ids().flat().length, 5, '手順の追加だけを行う');
  assert.ok(!b.open().includes('i3'));
  b.search('精算');
  assert.match(b.$('#search-pop').textContent, /題名が該当しました。ほかに該当する箇所はありません。/);

  const h = await boot(t, { id: null });
  h.search('買い物');
  h.key(h.$('#tb-search'), 'Enter');
  await waitFor(() => h.win.location.hash === '#/c/c2', { label: '題名が該当した手順書' });
});

test('手順一覧 — 折りたたみと削除のボタンに名称がある', async (t) => {
  const b = await boot(t);
  const fold = () => b.$('#thumbs [data-action="toggle-thumbs"]');
  assert.equal(fold().textContent, '閉じる');
  fold().click();
  assert.equal(fold().textContent, '一覧を開く');
  assert.equal(b.row('i1').querySelector('[data-action="delete-item"]').textContent, '削除');
});

// ---- 監査（2026-12-22）で見つかった操作 ----
test('画像の貼り付け — 入力した直後に貼っても、入力した文字が消えない', async (t) => {
  const b = await boot(t);
  b.row('i2').click();
  const ta = b.$('#app .item[data-item="i2"] .item-text');
  ta.focus();
  ta.value = '入力中の文章';
  ta.dispatchEvent(new b.win.Event('input', { bubbles: true }));
  // jsdom の blur は change を起こさないので、ブラウザと同じ順に起こす
  ta.addEventListener('blur', () => ta.dispatchEvent(new b.win.Event('change', { bubbles: true })), { once: true });
  // jsdom は画像を読み込まず、絵も描けないため、読み込みと縮小を代える
  b.win.Image = class {
    constructor() { this.width = this.naturalWidth = 40; this.height = this.naturalHeight = 30; }
    set src(v) { setTimeout(() => this.onload && this.onload(), 0); }
  };
  b.win.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {}, set: () => true });
  b.win.HTMLCanvasElement.prototype.toDataURL = () => PX_JPEG;
  await b.T.addImageFromDataUrl(b.T.store.state.checklists[0], 's1', 'i2', PX_JPEG);
  const it = b.T.store.state.checklists[0].sections[0].items[1];
  assert.equal(it.text, '入力中の文章');
  assert.equal(it.images.length, 1);
  assert.equal(b.$('#app .item[data-item="i2"] .item-text').value, '入力中の文章');
});

test('元に戻す — 変わった手順を表示する。表示中の手順が変わった時はそのまま', async (t) => {
  const b = await boot(t);
  b.change(b.$('#app .item[data-item="i2"] .item-text'), '変えた');
  b.row('i4').click();
  b.$('#topbar [data-action="undo"]').click();
  assert.deepEqual(b.open(), ['i2']);
  b.row('i3').click();
  b.$('#topbar [data-action="redo"]').click();
  assert.deepEqual(b.open(), ['i2']);
  const f = b.T.changedPlace;
  const c = (items, title = 'a') => ({ sections: [{ id: 's', title, items }] });
  const x = { id: 'x', text: '1' }, y = { id: 'y', text: '1' };
  assert.equal(f(c([x]), c([x])), null);
  assert.deepEqual(plain(f(c([x]), c([x, y]))), { item: 'y' }, '戻った手順');
  assert.deepEqual(plain(f(c([x, y]), c([{ ...x, text: '2' }, { ...y, text: '2' }]), { item: 'y' })), { item: 'y' });
  assert.deepEqual(plain(f(c([x]), c([x], 'b'))), { section: 's' });
});

test('移動 — フェーズの端では隣のフェーズへ移り、文書の端では理由を表示する', async (t) => {
  const b = await boot(t);
  const btn = (a) => b.$(`#app .item.is-open [data-action="${a}"]`);
  b.row('i2').click();
  assert.ok(!btn('move-item-down').disabled);
  assert.equal(btn('move-item-down').title, '次のフェーズの先頭へ移動します');
  b.key(b.doc.body, 'ArrowDown', { altKey: true });
  assert.deepEqual(b.ids(), [['i1'], ['i2', 'i3', 'i4']]);
  b.key(b.doc.body, 'ArrowUp', { altKey: true });
  assert.deepEqual(b.ids(), [['i1', 'i2'], ['i3', 'i4']]);
  b.row('i4').click();
  assert.ok(btn('move-item-down').disabled);
  assert.match(btn('move-item-down').title, /移動できません/);
  const near = b.T.M.nearPlace;
  const secs = { sections: [{ id: 'a', items: [{ id: '1' }] }, { id: 'b', items: [] }] };
  assert.deepEqual(plain(near(secs, '1', 1)), { from: 'a', section: 'b', index: 0, crosses: true }, '手順が 0 件のフェーズへも移せる');
  assert.equal(near(secs, '1', -1), null);
});

test('キーボード — 一覧は Tab 1 回で入り、Space で完了、詳細の Esc で一覧へ戻る。押し続けても手順は増えない', async (t) => {
  const b = await boot(t);
  const list = b.$('#thumbs');
  assert.equal(list.tabIndex, 0);
  assert.ok([...b.doc.querySelectorAll('.tsb-check')].every((e) => e.tabIndex === -1));
  b.row('i3').click();
  b.key(list, ' ');
  assert.equal(b.T.store.state.checklists[0].sections[1].items[0].done, true);
  assert.equal(b.doc.activeElement, list);
  b.key(list, 'Enter');
  assert.ok(b.doc.activeElement.matches('.item-text'));
  b.key(b.doc.activeElement, 'Escape');
  assert.equal(b.doc.activeElement, list);
  b.key(b.doc.body, 'Enter', { ctrlKey: true, repeat: true });
  assert.equal(b.ids().flat().length, 4);
});

test('入力中 — 一覧の文字をすぐに合わせ、保存するまで「入力中」と表示する', async (t) => {
  const b = await boot(t);
  const ta = b.$('#app .item[data-item="i4"] .item-text');
  b.row('i4').click();
  ta.focus();
  ta.value = '途中';
  ta.dispatchEvent(new b.win.Event('input', { bubbles: true }));
  assert.equal(b.row('i4').querySelector('.tsb-cap').textContent, '途中');
  assert.equal(b.$('.tb-saved').textContent, '入力中');
  b.change(ta, '途中');
  await waitFor(() => /^保存済み/.test(b.$('.tb-saved').textContent), { label: '保存済み' });
});

test('未入力件数 — 件数が変わってもボタンを作り直さず、押すと該当の欄にカーソルを置く', async (t) => {
  const b = await boot(t);
  const btn = (k) => b.$(`.tsb-missing [data-kind="${k}"]`);
  const time = btn('time'), text = btn('text');
  assert.equal(text.textContent.trim(), '内容なし 1件');
  time.click();
  assert.ok(b.doc.activeElement.matches('[data-item="i2"] .step-time-input'));
  b.change(b.doc.activeElement, '5');
  assert.equal(btn('time'), time, '同じボタンのまま');
  assert.equal(time.textContent.trim(), '所要時間なし 1件');
  b.change(b.$('#app .item[data-item="i4"] .item-text'), '入力した');
  assert.ok(text.hidden, '0 件のものは表示しない');
});

test('手順一覧を閉じている時 — 前後の手順へ移るボタンと位置を表示する', async (t) => {
  const b = await boot(t);
  const pos = () => b.$('.detail-pos').textContent;
  assert.equal(pos(), '1 / 4');
  b.$('.detail-nav [data-step="1"]').click();
  assert.deepEqual(b.open(), ['i2']);
  assert.equal(pos(), '2 / 4');
  assert.ok(!b.$('.detail-nav [data-step="-1"]').disabled);
});

// v1.3.0: 検索も、置換と同じ表紙の欄を探す（古い部署名などが表紙に残っていることに気付けるようにするため）
test('検索 — 表紙の文字の欄も探し、選ぶと表紙を表示する。改訂履歴と、無効にした表紙は探さない', async (t) => {
  const cover = { enabled: true, preset: 'centered', accent: '#3b6ea5', title: '', subtitle: '<b>総務</b>部の説明', author: '総務部', version: '第1版', docNumber: 'A-1',
    date: '', logo: '', revisions: [{ version: '1', date: '', author: '人事課', note: '' }] };
  const b = await boot(t);
  b.T.store.commit((s) => { s.checklists[0].coverPage = cover; });
  const c = () => b.T.store.state.checklists[0];
  const where = (q) => { const r = b.T.searchChecklist(c(), b.T.searchTerms(q)); return r ? plain(r.hits).map((h) => h.where) : null; };
  assert.deepEqual(where('総務部'), ['表紙 サブタイトル・説明', '表紙 作成者・組織名'], '該当した欄をすべて並べる');
  assert.deepEqual(where('総務 第1版'), ['表紙 サブタイトル・説明'], '語が別々の欄にある時');
  assert.equal(where('人事課'), null, '改訂履歴');

  b.$('#thumbs .tsb-card[data-item="i2"]').click();
  b.search('総務部');
  const hits = b.doc.querySelectorAll('#search-pop .hit');
  assert.equal(hits.length, 2);
  assert.equal(hits[1].querySelector('.hit-where').textContent, '表紙 作成者・組織名');
  assert.equal(hits[1].querySelector('mark').textContent, '総務部');
  b.key(b.$('#tb-search'), 'ArrowDown');
  b.key(b.doc.activeElement, 'ArrowDown');
  assert.equal(b.doc.activeElement, hits[1], '↓ で表紙の結果へ移れる');
  hits[1].click();
  assert.ok(b.$('.cover-card').classList.contains('is-open'));
  assert.deepEqual(b.open(), []);
  assert.equal(b.$('#thumbs .is-selected'), null, '前の手順の選択を残さない');

  b.win.location.hash = '#/';
  await waitFor(() => b.$('.home'));
  b.search('総務部');
  assert.equal(b.doc.querySelectorAll('.home .hit').length, 2);
  b.key(b.$('#tb-search'), 'Enter');
  await waitFor(() => b.$('.cover-card.is-open'), { label: '表紙' });

  b.T.store.commit((s) => { s.checklists[0].coverPage.enabled = false; });
  assert.equal(where('総務部'), null);
});
