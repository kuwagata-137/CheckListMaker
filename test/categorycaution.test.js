'use strict';
// 手順書の分類と、手順の注意（v1.3.0）。仕様は docs/spec-category-caution.md。
// 見た目（色・幅・冊数）は jsdom では確かめられないため、画面に表示しない Chromium・Electron で確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const JSZip = require('jszip');
const HTMLtoDOCX = require('html-to-docx');
const ExcelJS = require('exceljs');
const { bootApp, waitFor, ROOT } = require('./harness');
const Ops = require('../checklist-ops.js');
const { postProcessDocx } = require('../docx-postprocess');
const { buildXlsxWorkbook } = require('../xlsx-export');
const Rows = require('../artifact/src/claude-change-rows.js');
const Changes = require('../artifact/src/claude-changes.js');

const STORAGE_KEY = 'checklistmaker.v1';
const plain = (v) => JSON.parse(JSON.stringify(v));
const item = (id, text, more = {}) => ({ id, text, done: false, note: '', time: '', images: [], body: '', ...more });
const list = (id, title, type, items, more = {}) => ({ id, title, type, createdAt: 1, updatedAt: 1, sections: [{ id: id + '-s', title: '準備', items }], ...more });
const CAUTION = '申請した後は、金額を直せません。\n<b>領収書</b>と比べてください。';
const seed = () => [
  list('c1', '交通費の精算', 'template', [item('a', '金額を入力する', { caution: CAUTION, note: 'メモ', body: '<p>本文</p>' }), item('b', '申請する', { caution: ' \n ' }), item('c', '番号を控える')], { category: '経理' }),
  list('c2', '宿日直の引き継ぎ', 'template', [item('d', '日誌を読む')], { category: '保安' }),
  list('c3', '会議の準備', 'todo', [item('e', '会議室を予約する', { caution: 'ToDo の注意' })], { category: '経理' }),
  list('c4', '防災訓練', 'template', [item('f', '日程を決める')]), // 以前のデータ。分類と注意の項目がない
];

async function boot(t, { lists = seed(), id = null } = {}) {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify({ checklists: lists, settings: { theme: 'auto' } }) } });
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.document, win = app.window;
  if (id) win.location.hash = '#/c/' + id;
  await waitFor(() => doc.querySelector(id ? '#thumbs .tsb-card' : '.home'), { label: '画面' });
  const $ = (s) => doc.querySelector(s);
  const texts = (s) => [...doc.querySelectorAll(s)].map((e) => e.textContent.replace(/\s+/g, ''));
  return {
    app, T, M: T.M, doc, win, $, texts,
    get: (x) => T.store.state.checklists.find((c) => c.id === x),
    cards: () => [...doc.querySelectorAll('.card')].map((e) => e.dataset.id).sort(),
    filter: (kind, value) => [...doc.querySelectorAll(`[data-action="home-${kind}"]`)].find((e) => e.querySelector('.nm').textContent === value).click(),
    tick: () => new Promise((r) => setTimeout(r, 20)),
  };
}

test('分類の名前 — 空白をまとめ、「分類なし」は空欄にし、表記だけが違う分類を見つける', async (t) => {
  const { T } = await boot(t);
  assert.equal(T.cleanCategory(' 総務 \n 部　'), '総務 部');
  assert.equal(T.cleanCategory('分類なし'), '');
  assert.equal(T.cleanCategory(undefined), '');
  assert.deepEqual(plain(T.categoriesInUse(T.store.state.checklists)), ['経理', '保安'].sort((a, b) => a.localeCompare(b, 'ja')));
  assert.equal(T.similarCategory('ｉｔ 担当', ['IT担当']), 'IT担当');
  assert.equal(T.similarCategory('IT担当', ['IT担当', 'ｉｔ担当']), '', '同じ名前がある時は、確かめない');
  assert.equal(T.similarCategory('総務', ['経理']), '');
});

test('一覧 — 種類と分類を組み合わせて絞り込む。件数は、押した時に表示する冊数と同じ', async (t) => {
  const b = await boot(t);
  assert.deepEqual(b.texts('[data-action="home-type"]'), ['すべて4', 'テンプレート3', 'ToDo1']);
  const cats = b.texts('[data-action="home-category"]');
  assert.equal(cats[0], 'すべて4');
  assert.equal(cats.at(-1), '分類なし1', '分類なしは最後');
  assert.deepEqual(b.texts('.card[data-id="c1"] .badge'), ['テンプレート', '経理']);
  b.filter('category', '経理');
  assert.deepEqual(b.cards(), ['c1', 'c3']);
  assert.deepEqual(b.texts('[data-action="home-type"]'), ['すべて2', 'テンプレート1', 'ToDo1']);
  b.filter('type', 'ToDo');
  assert.deepEqual(b.cards(), ['c3']);
  assert.equal(b.doc.activeElement.textContent.replace(/\s+/g, ''), 'ToDo1', '押したボタンにフォーカスが残る');
  b.filter('category', '分類なし');
  assert.deepEqual(b.cards(), []);
  b.$('[data-action="home-show-all"]').click();
  assert.equal(b.cards().length, 4);
  // 検索とも組み合わせる
  b.filter('category', '経理');
  b.$('#tb-search').value = '会議';
  b.$('#tb-search').dispatchEvent(new b.win.Event('input', { bubbles: true }));
  await waitFor(() => b.cards().length === 1, { label: '検索' });
  assert.deepEqual(b.cards(), ['c3']);
  assert.deepEqual(b.texts('[data-action="home-category"]')[0], 'すべて1');
});

test('一覧の［分類］— 変更・［元に戻す］・最終更新日・なくなった分類の絞り込み・似た名前の確認', async (t) => {
  const b = await boot(t);
  const change = async (id, name) => {
    b.$(`.card[data-id="${id}"] [data-action="category"]`).click();
    await waitFor(() => b.$('.cat-name'), { label: '分類の窓' });
    b.$('.cat-name').value = name;
    b.$('.modal-overlay [data-ok]').click();
    await b.tick();
  };
  b.filter('category', '保安');
  await change('c2', ' 供給 ');
  assert.equal(b.get('c2').category, '供給');
  assert.equal(b.get('c2').updatedAt, 1, '分類だけの変更では、最終更新日を変えない');
  assert.equal(b.cards().length, 4, 'その分類の手順書がなくなったら「すべて」に戻す');
  b.T.store.undo();
  assert.equal(b.get('c2').category, '保安');
  await change('c1', '');
  assert.equal(b.get('c1').category, '');
  await change('c4', '保 安');
  assert.equal(b.get('c4').category, undefined, '似た分類がある時は、選ぶまで変えない');
  const pick = [...b.doc.querySelectorAll('.modal-overlay button')].find((x) => /「保安」を使う/.test(x.textContent));
  assert.ok(pick);
  pick.click();
  await waitFor(() => b.get('c4').category === '保安', { label: '分類' });
});

test('［分類］の窓 — 同じ分類のほかの手順書も、まとめて変える。［元に戻す］1 回で戻る', async (t) => {
  const b = await boot(t);
  const cats = () => ['c1', 'c2', 'c3', 'c4'].map((id) => b.get(id).category || '');
  const open = async (id) => {
    b.$(`.card[data-id="${id}"] [data-action="category"]`).click();
    await waitFor(() => b.$('.cat-name'), { label: '分類の窓' });
  };
  const ok = async (name) => { b.$('.cat-name').value = name; b.$('.modal-overlay [data-ok]').click(); await b.tick(); };
  const before = cats();
  await open('c2');
  assert.equal(b.$('.cat-all'), null, '同じ分類の手順書がほかにない時は、表示しない');
  b.$('.modal-overlay [data-close]').click();
  await open('c4');
  assert.equal(b.$('.cat-all'), null, '「分類なし」の時は、表示しない');
  b.$('.modal-overlay [data-close]').click();
  await open('c1');
  assert.equal(b.$('.cat-all').textContent.trim(), '同じ分類「経理」の、ほかの 1 冊も変更する');
  assert.equal(b.$('.cat-all input').checked, false);
  await ok('財務');
  assert.deepEqual(cats(), ['財務', '保安', '経理', ''], 'チェックを付けない時は、1 冊だけ');
  b.T.store.undo();
  await open('c1');
  b.$('.cat-all input').checked = true;
  await ok('経 理'); // 変える相手の今の名前と表記だけが違っても、似た名前の確認は出さない
  assert.deepEqual(cats(), ['経 理', '保安', '経 理', '']);
  assert.deepEqual(['c1', 'c3'].map((id) => b.get(id).updatedAt), [1, 1]);
  b.T.store.undo();
  assert.deepEqual(cats(), before);
});

test('検索 — 分類の名前も対象にする。置換の対象にはしない', async (t) => {
  const b = await boot(t);
  const hit = (id, q) => plain(b.T.searchChecklist(b.get(id), b.T.searchTerms(q)));
  assert.deepEqual(hit('c2', '保安'), { title: false, category: true, hits: [] });
  assert.equal(hit('c1', '保安'), null);
  assert.deepEqual(hit('c1', '経理 精算'), { title: true, category: true, hits: [] }, '題名と分類に、語が 1 つずつある');
  assert.equal(hit('c4', '分類なし'), null);
  assert.ok(!JSON.stringify(plain(b.T.replaceTargets(b.get('c1')))).includes('経理'));
  b.win.location.hash = '#/c/c2';
  await waitFor(() => b.$('.detail-texts'), { label: '編集画面' });
  b.$('#tb-search').value = '保安';
  b.$('#tb-search').dispatchEvent(new b.win.Event('input', { bubbles: true }));
  assert.equal(b.$('#search-pop').textContent, '分類が該当しました。ほかに該当する箇所はありません。');
});

test('注意の欄 — 入力例と説明を表示し、空白と改行だけの時は、欄を離れた時に空にする', async (t) => {
  const b = await boot(t);
  b.win.location.hash = '#/c/c1';
  const el = await waitFor(() => b.$('.step-caution-input'), { label: '注意の欄' });
  assert.equal(el.placeholder, '例: 申請した後は、金額を直せません');
  assert.match(b.$('.step-note-input').closest('label').textContent, /補足や、知っておくと便利なこと/);
  const id = el.dataset.item;
  for (const field of ['caution', 'note']) {
    const x = b.$(`.step-${field}-input[data-item="${id}"]`);
    x.value = ' \n　';
    x.dispatchEvent(new b.win.Event('change', { bubbles: true }));
    assert.deepEqual([x.value, b.get('c1').sections[0].items.find((i) => i.id === id)[field]], ['', ''], field);
    const n = b.T.store.undoStack.length;
    x.value = '  ';
    x.dispatchEvent(new b.win.Event('change', { bubbles: true }));
    assert.deepEqual([x.value, b.T.store.undoStack.length], ['', n], `${field}: 値が変わらない時は、元に戻すの履歴を増やさない`);
  }
});

test('画像の拡大 — 注意を上の帯の下に表示する。注意がない時は表示しない', async (t) => {
  const b = await boot(t);
  const zoom = b.T.openImageZoom({ images: ['data:image/png;base64,AA=='], caution: '<b>控えを\n捨てない' });
  assert.match(b.$('.iz-caution').textContent, /注意.*<b>控えを\n捨てない/);
  zoom.close();
  b.T.openImageZoom({ images: ['data:image/png;base64,AA=='] }).close();
  assert.equal(b.$('.iz-caution'), null);
});

test('データ — 以前の手順書をそのまま開き、分類の項目がないファイルで更新しても分類を残す', async (t) => {
  const b = await boot(t);
  assert.equal(b.T.categoryOf(b.get('c4')), '');
  assert.equal(b.T.cautionOf(b.get('c4'), b.get('c4').sections[0].items[0]), '');
  const file = (more) => ({ checklists: [{ ...list('c1', '新しい版', 'template', [item('a', '金額を入力する')]), ...more }] });
  b.T.store.commit((s) => { b.M.mergeChecklistsInto(s, file({})); });
  assert.deepEqual([b.get('c1').title, b.get('c1').category], ['新しい版', '経理']);
  b.T.store.commit((s) => { b.M.mergeChecklistsInto(s, file({ category: '' })); });
  assert.equal(b.get('c1').category, '', '空の分類が書いてある時は、分類なしにする');
  // 注意も、項目がない時は同じ手順の今の注意を残し、空の時は空にする。フェーズを移した手順も同じ
  const items = () => b.get('c1').sections.flatMap((s) => s.items);
  assert.equal(items().find((x) => x.id === 'a').caution, CAUTION);
  b.T.store.commit((s) => { b.M.mergeChecklistsInto(s, { checklists: [{ ...list('c1', '別の版', 'template', []), sections: [{ id: 'new', title: '', items: [item('z', '追加'), item('a', '入力')] }] }] }); });
  assert.deepEqual(items().map((x) => x.caution), [undefined, CAUTION]);
  b.T.store.commit((s) => { b.M.mergeChecklistsInto(s, { checklists: [list('c1', '別の版', 'template', [item('a', '入力', { caution: '' })])] }); });
  assert.equal(items()[0].caution, '');
  const bad = b.T.tidyChecklist(list('x', 'x', 'template', [item('y', 'y', { caution: { a: 1 } })], { category: 5 }));
  const c = bad || {};
  if (c.sections) assert.deepEqual([c.category, 'caution' in c.sections[0].items[0]], ['', false]);
});

test('データ — HTML の保存と取り込み、手順書の複製、手順の複製で、分類と注意を失わない', async (t) => {
  const b = await boot(t);
  const got = b.T.parseChecklistFromHtml(b.T.buildStandaloneHtml(b.get('c1')));
  const back = Array.isArray(got) ? got[0] : got.checklists ? got.checklists[0] : got;
  assert.deepEqual([back.category, back.sections[0].items[0].caution], ['経理', CAUTION]);
  b.T.store.commit((s) => { b.M.duplicateChecklist(s, 'c1'); });
  const copy = b.T.store.state.checklists.find((c) => c.id !== 'c1' && c.title.startsWith('交通費の精算'));
  assert.deepEqual([copy.category, copy.sections[0].items[0].caution], ['経理', CAUTION]);
});

test('手順詳細 — 注意は手順の内容と本文の間にあり、入力・［元に戻す］ができる。ToDo 型にはない', async (t) => {
  const b = await boot(t, { id: 'c1' });
  const ta = b.$('#app .item.is-open .step-caution-input');
  const before = (x, y) => !!(x.compareDocumentPosition(y) & 4);
  assert.ok(before(b.$('#app .item.is-open .item-text'), ta) && before(ta, b.$('#app .item.is-open .rb-body')));
  assert.equal(ta.value, CAUTION);
  ta.value = '取り消せません。';
  ta.dispatchEvent(new b.win.Event('change', { bubbles: true }));
  assert.equal(b.get('c1').sections[0].items[0].caution, '取り消せません。');
  b.T.store.undo();
  assert.equal(b.get('c1').sections[0].items[0].caution, CAUTION);
  b.win.location.hash = '#/c/c3';
  await waitFor(() => b.$('#app .item-text') && b.$('#app .item-text').value === '会議室を予約する', { label: 'ToDo' });
  assert.equal(b.$('.step-caution-input'), null);
});

test('手順の統合 — 注意を改行でつなぎ、同じ文は重ねない', async (t) => {
  const b = await boot(t);
  const c = b.T.M.createChecklist('template', 'x');
  c.sections[0].items = [item('1', 'A', { caution: '注意1' }), item('2', 'B', { caution: '注意2' }), item('3', 'C', { caution: '注意1' }), item('4', 'D', { caution: ' ' })];
  for (const id of ['2', '3', '4']) b.M.mergeItemUp(c, c.sections[0].id, id);
  assert.equal(c.sections[0].items[0].caution, '注意1\n注意2');
  const join = (x, y) => b.M.mergeItemInto({ caution: x }, { caution: y }).caution;
  assert.equal(join('管理者の承認なしに削除しない', '削除しない'), '管理者の承認なしに削除しない\n削除しない', '一部だけが同じ注意は残す');
  assert.equal(join('A\nB', 'B \nC\n\nA'), 'A\nB\nC');
  assert.deepEqual([join('', 'A'), join('A', ' '), join('A', 'A')], ['A', 'A', 'A']);
});

test('検索と置換 — 注意も対象にする。ToDo 型に残っている注意は対象にしない', async (t) => {
  const b = await boot(t);
  const hits = (id, q) => JSON.stringify(b.T.searchChecklist(b.get(id), b.T.searchTerms(q)));
  assert.match(hits('c1', '直せません'), /注意/);
  assert.doesNotMatch(hits('c3', 'ToDo の注意'), /"注意"/);
  const names = (id) => plain(b.T.replaceTargets(b.get(id))).map((x) => JSON.stringify(x)).join();
  assert.match(names('c1'), /直せません/);
  assert.doesNotMatch(names('c3'), /ToDo の注意/);
});

test('作業中の画面・小窓・印刷 — 注意を「注意」の文字と一緒に表示する。空の時と ToDo 型では何も表示しない', async (t) => {
  const b = await boot(t);
  const p = b.T.openPlayer('c1');
  const box = () => p.querySelector('.pl-caution');
  assert.match(box().textContent, /注意申請した後は/);
  assert.equal(box().querySelectorAll('b').length, 1, '書いた記号は、文字のまま表示する');
  p.querySelector('[data-pl="complete"]').click();
  assert.equal(box(), null, '空白だけの注意');
  const pay = (id, i) => b.T.guideStepPayload(b.get(id), b.T.playerSteps(b.get(id)), i, []).caution;
  assert.deepEqual([pay('c1', 0), pay('c1', 1), pay('c1', 2), pay('c3', 0)], [CAUTION, '', '', '']);
  const print = (it, isTemplate) => b.T.printItemHtml({ it, no: 1 }, isTemplate, '');
  assert.match(print(b.get('c1').sections[0].items[0], true), /print-caution"><b>[^<]*注意<\/b>申請した後は、金額を直せません。\n&lt;b&gt;/);
  assert.doesNotMatch(print(b.get('c1').sections[0].items[1], true), /print-caution/);
  assert.doesNotMatch(print(b.get('c3').sections[0].items[0], false), /注意/);
});

test('小窓（guide.html）— たたんだ時の印と注意の欄を、注意がある時だけ表示する', () => {
  const html = fs.readFileSync(path.join(ROOT, 'guide.html'), 'utf8');
  assert.match(html, /id="mark" hidden>⚠&#xFE0E; 注意/);
  assert.match(html, /\$\('caution'\)\.hidden = \$\('mark'\)\.hidden = !cur\.caution/);
  assert.match(html, /\$\('cautionText'\)\.textContent = cur\.caution/);
});

test('Word — 注意の段落に枠と地の色が付き、目印の文字が残らない', async (t) => {
  const b = await boot(t);
  const view = b.T.renderDocxView(b.get('c1'));
  const buffer = await HTMLtoDOCX(`<!DOCTYPE html><html><head></head><body>${view.html}</body></html>`, null, { footer: true, pageNumber: true });
  const out = await postProcessDocx(buffer, view.meta);
  const xml = await (await JSZip.loadAsync(out)).file('word/document.xml').async('string');
  assert.doesNotMatch(xml, /@@DX/);
  const p = xml.split('</w:p>').find((x) => x.includes('直せません'));
  assert.match(p, /<w:pBdr>/);
  assert.match(p, /<w:shd /);
  assert.match(p.slice(p.lastIndexOf('<w:p>')).replace(/<[^>]+>|\s/g, ''), /^⚠注意申請した後は/);
  assert.equal(xml.split('⚠').length - 1, 1, '空白だけの注意は出さない');
});

test('Excel・CSV — 注意の列。CSV は末尾、Excel は手順の内容の次。長い注意が切れない高さにする', async (t) => {
  const b = await boot(t);
  const rows = b.T.buildCsvText(b.get('c1')).replace(/^\uFEFF/, '').split('\r\n');
  assert.match(rows[0], /,"?本文"?,"?注意"?$/);
  assert.match(b.T.buildCsvText(b.get('c1')), /申請した後は、金額を直せません。/);
  assert.doesNotMatch(b.T.buildCsvText(b.get('c3')), /ToDo の注意/);
  const c = plain(b.get('c1'));
  c.sections[0].items[0].caution = 'あ'.repeat(100);
  const wb = buildXlsxWorkbook(ExcelJS, plain(b.T.buildXlsxSheetData(c)));
  const ws = wb.worksheets.at(-1);
  let head = 0, row = 0;
  ws.eachRow((r, n) => { if (r.getCell(3).value === '注意') head = n; if (String(r.getCell(3).value).startsWith('ああ')) row = n; });
  assert.equal(ws.getRow(head).getCell(2).value, '手順の内容');
  assert.ok(ws.getRow(row).height >= 14 * 7, `高さ ${ws.getRow(row).height}`);
  assert.match(JSON.stringify(ws.getRow(2).values), /分類 経理/);
});

// ---- Claude（指示欄と MCP連携） ----
const state = () => ({ checklists: plain(seed()), settings: {} });
const apply = (st, ops, more = {}) => { let n = 0; return Ops.applyOperations(st, ops, { newId: () => 'n' + ++n, now: 1000, today: '2026-12-23', checklistId: 'c1', sanitizeBody: (h) => h, ...more }); };
const find = (st, id) => st.checklists.find((c) => c.id === id);
const reasons = (r) => JSON.stringify(r.rejected || r.errors || r);

test('Claude — 分類と注意を読み取る。ToDo 型の注意は渡さない', () => {
  const o = Ops.outlineState(state(), { checklistIds: ['c1', 'c3'] });
  assert.deepEqual([o.checklists[0].category, o.checklists[0].sections[0].steps[0].caution], ['経理', CAUTION]);
  assert.equal('caution' in o.checklists[1].sections[0].steps[0], false);
  assert.equal(o.others.find((x) => x.id === 'c2').category, '保安');
});

test('Claude — 注意の変更・追加・手順の統合での引き継ぎ', () => {
  const r = apply(state(), [{ op: 'updateStep', stepId: 'c', caution: '控えを捨てない' }, { op: 'addStep', sectionId: 'c1-s', text: '片付ける', caution: '電源を切らない' }]);
  const items = find(r.state, 'c1').sections[0].items;
  assert.equal(items.find((x) => x.id === 'c').caution, '控えを捨てない');
  assert.equal(items.find((x) => x.text === '片付ける').caution, '電源を切らない');
  assert.match(r.changes[0].label, /注意/);
  const todo = apply(state(), [{ op: 'updateStep', stepId: 'e', caution: '注意' }], { checklistId: 'c3' });
  assert.equal(todo.changes.length, 0);
  assert.match(reasons(todo), /手順書型だけ/);
  const m = apply(state(), [{ op: 'mergeSteps', stepId: 'a', intoStepId: 'c' }]);
  assert.equal(m.changes.length, 1, reasons(m));
  assert.equal(find(m.state, 'c1').sections[0].items.find((x) => x.id === 'c').caution, CAUTION);
  assert.match(m.changes[0].label, /注意を移動/);
  // 一部だけが同じ注意も移し、まったく同じ行だけを省く
  const s = state();
  const at = (id) => s.checklists[0].sections[0].items.find((x) => x.id === id);
  at('a').caution = '削除しない\n控えを取る';
  at('c').caution = '管理者の承認なしに削除しない\n控えを取る';
  const p = apply(s, [{ op: 'mergeSteps', stepId: 'a', intoStepId: 'c' }]);
  assert.equal(find(p.state, 'c1').sections[0].items.find((x) => x.id === 'c').caution, '管理者の承認なしに削除しない\n控えを取る\n削除しない');
  assert.match(p.changes[0].label, /注意を移動/);
  // ToDo どうしの統合は断らない。データに残っている注意は消さず、一覧には書かない
  const todo2 = state();
  todo2.checklists.find((x) => x.id === 'c3').sections[0].items.push(item('e2', '資料を配る'));
  const q = apply(todo2, [{ op: 'mergeSteps', stepId: 'e', intoStepId: 'e2' }]);
  assert.equal(q.changes.length, 1, reasons(q));
  assert.doesNotMatch(q.changes[0].label, /注意/);
  assert.deepEqual(find(q.state, 'c3').sections[0].items.map((x) => [x.id, x.caution]), [['e2', 'ToDo の注意']]);
  // 注意の欄がない ToDo 型へは、手順書型の注意のある手順を統合も移動もしない
  for (const op of [{ op: 'mergeSteps', stepId: 'a', intoStepId: 'e' }, { op: 'moveStep', stepId: 'a', sectionId: 'c3-s' }]) assert.match(reasons(apply(state(), [op])), /手順書型だけ/, op.op);
});

test('Claude — 分類の変更。最終更新日は変えず、表記だけが違う分類は知らせる', () => {
  const r = apply(state(), [{ op: 'updateChecklist', checklistId: 'c1', category: ' 総務 ' }]);
  assert.deepEqual([find(r.state, 'c1').category, find(r.state, 'c1').title, find(r.state, 'c1').updatedAt], ['総務', '交通費の精算', 1]);
  assert.ok(r.touched.includes('c1'), '保存の対象になる');
  assert.equal(find(apply(state(), [{ op: 'updateChecklist', checklistId: 'c1', category: '' }]).state, 'c1').category, '');
  assert.match(apply(state(), [{ op: 'updateChecklist', checklistId: 'c1', category: '保 安' }]).changes[0].label, /「保安」とは別の分類/);
  assert.equal(apply(state(), [{ op: 'updateChecklist', checklistId: 'c1' }]).changes.length, 0);
  for (const op of [{ op: 'createChecklist', title: 'x', category: 5 }, { op: 'updateChecklist', checklistId: 'c1', category: 5 }]) assert.match(reasons(apply(state(), [op])), /分類が文字ではありません/, op.op);
  const n = apply(state(), [{ op: 'createChecklist', title: '新しい手順書', category: '保安', sections: [{ title: 'A', steps: [{ text: 'B', caution: 'C' }] }] }]);
  const made = n.state.checklists.find((c) => c.title === '新しい手順書');
  assert.deepEqual([made.category, made.sections[0].items[0].caution], ['保安', 'C']);
});

test('Claude — 依頼文と MCP の説明に、注意と分類の書き方がある', () => {
  const mcp = fs.readFileSync(path.join(ROOT, 'mcp-server.js'), 'utf8');
  assert.match(mcp, /updateStep\{stepId,text\?,caution\?/);
  assert.match(mcp, /category\?/);
  const src = fs.readFileSync(path.join(ROOT, 'checklist-ops.js'), 'utf8');
  assert.match(src, /'- caution（注意）は/);
  assert.match(src, /'- category（分類）は/);
});

test('Claude の変更内容の画面 — 注意と分類の変更を表示し、元に戻せる', () => {
  const before = state().checklists;
  const r = apply({ checklists: plain(before) }, [{ op: 'updateStep', stepId: 'c', caution: '控えを捨てない' }, { op: 'updateChecklist', category: '総務' }]);
  const req = Changes.build([{ before: plain(before), after: plain(r.state.checklists), changes: r.changes }]);
  const rows = req.units.flatMap((u) => Rows.describe(req, u.id));
  assert.deepEqual(rows.map((x) => [x.field, x.after]).sort(), [['分類', '総務'], ['注意', '控えを捨てない']].sort());
  const m = apply({ checklists: plain(before) }, [{ op: 'mergeSteps', stepId: 'a', intoStepId: 'c' }]);
  const merged = Changes.build([{ before: plain(before), after: plain(m.state.checklists), changes: m.changes }]);
  assert.ok(merged.units.flatMap((x) => Rows.describe(merged, x.id)).some((x) => x.field === '注意' && x.after === CAUTION), '統合で移した注意も、変更の内容に表示する');
  const u = Changes.undo(plain(r.state.checklists), req, req.units.map((x) => x.id), { now: 3000 });
  assert.deepEqual([u.failed, u.checklists], [[], before]);
});

test('同梱スキル — 検証は型の誤りを見つけ、HTML は注意と分類を表示する', () => {
  const skill = path.join(ROOT, 'plugins/checklist-maker/skills/checklist-maker/scripts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-cat-'));
  try {
    const file = path.join(dir, 'x.json');
    const run = (script, data) => {
      fs.writeFileSync(file, JSON.stringify(data));
      try { return [0, execFileSync(process.execPath, [path.join(skill, script), file], { encoding: 'utf8', stdio: 'pipe' })]; } catch (e) { return [e.status, e.stdout + e.stderr]; }
    };
    const bad = state();
    bad.checklists[0].category = 5;
    bad.checklists[0].sections[0].items[0].caution = ['x'];
    const [code, out] = run('validate-checklist.mjs', bad);
    assert.equal(code, 1);
    assert.match(out, /category/);
    assert.match(out, /caution/);
    assert.equal(run('validate-checklist.mjs', state())[0], 0);
    assert.equal(run('json-to-html.mjs', state())[0], 0);
    const html = fs.readFileSync(path.join(dir, 'x.html'), 'utf8');
    assert.match(html, /<div class="caution"><b>⚠ 注意<\/b>申請した後は、金額を直せません。\n&lt;b&gt;/);
    assert.match(html, /分類 経理/);
    assert.equal(html.split('<div class="caution">').length - 1, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
