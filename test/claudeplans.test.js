'use strict';
// 編集案の集め方・検証・まとめ方の試験（docs/design-ai-editing.md 7 章）。画像の描画と窓は claudecompare.browser.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT } = require('./harness');
const { fakeDraft } = require('./fake-draft');
const P = require(path.join(ROOT, 'artifact', 'src', 'claude-plans.js'));

const step = (id, text, more) => Object.assign({ id, text, done: false, caution: '', note: '', time: '', images: [], body: '' }, more);
const BODY = '<ul><li>往復のときはチェックを付ける</li><li>金額は合計を入れる</li></ul>';
function world() {
  const store = { state: { checklists: [{ id: 'c1', title: '精算', type: 'template', createdAt: 1, updatedAt: 1, sections: [
    { id: 's1', title: '準備', items: [step('a', 'ログインする'), step('b', '金額を入力する', { body: BODY, note: 'メモ' })] },
    { id: 's2', title: '申請', items: [step('c', '申請する'), step('d', '印刷する', { body: '<p>2 部</p>' })] }] }] } };
  let opened = 0;
  const make = fakeDraft(store);
  const open = () => { opened += 1; const d = make(); const end = d.dispose; let live = true; d.dispose = () => { if (live) opened -= 1; live = false; end(); }; return d; };
  // 範囲の置き換えは、開発役 A の部品がつながるまで、文字の置き換えで代える
  const ranges = [{ id: 'r1', kind: 'text', stepId: 'b', field: 'body', quote: '往復のときはチェックを付ける' }, { id: 'r2', kind: 'text', stepId: 'b', field: 'body', quote: '金額は合計を入れる' }];
  const apply = (d, ops) => d.apply(ops.map((o) => (o.op === 'replaceRange' ? { op: 'updateStep', stepId: 'b', body: BODY.replace(ranges.find((r) => r.id === o.range).quote, o.text) } : o)), { checklistId: 'c1' });
  return { store, open, apply, ranges, live: () => opened, items: () => store.state.checklists[0].sections.flatMap((s) => s.items) };
}
const plan = (place, no, title, ...operations) => ({ op: 'plan', place, plan: no, title, operations });
const text = (stepId, v, k = 'text') => ({ op: 'updateStep', stepId, [k]: v });
const setOf = (w, more) => P.create({ open: w.open, apply: w.apply, here: 'c1', ...more });

test('命令 plan の検証と、依頼文の説明', () => {
  assert.equal(P.check(plan('p1', 1, '短く', text('a', 'x'))), '');
  assert.match(P.check(plan('', 1, '短く', text('a', 'x'))), /place/);
  assert.match(P.check(plan('p1', 4, '短く', text('a', 'x'))), /1〜3/);
  assert.match(P.check(plan('p1', 1, ' ', text('a', 'x'))), /title/);
  assert.match(P.check(plan('p1', 1, '短く')), /operations/);
  for (const op of ['look', 'ask', 'run', 'plan', 'cannot']) assert.match(P.check(plan('p1', 1, '短く', { op })), new RegExp(`${op}（`));
  assert.equal(P.check(plan('p1', 1, '図', { op: 'figure', stepId: 'a' })), '');
  assert.match(P.rule({ ranges: true }), /範囲ごと/);
  assert.match(P.rule(), /手順ごと/);
});

test('文章の案: 場所の名前と、比べる内容。使えない案と同じ案は表示しない', async () => {
  const w = world();
  const s = setOf(w);
  const r = await s.add([plan('p1', 1, '短く', text('b', '<p>短い</p>', 'body')), plan('p1', 2, '例を付ける', text('b', '<p>長い例</p>', 'body')), plan('p1', 3, '同じ', text('b', '<p>短い</p>', 'body')),
    plan('p2', 1, 'ない手順', text('zz', 'x')), plan('p3', 1, '題', text('c', '送る'), text('c', '注意する', 'caution')), plan('p3', 2, '変わらない', text('c', '申請する')), { op: 'plan', place: 'p4' }]);
  assert.equal(r.places, 2);
  assert.equal(r.errors.length, 4, r.errors.join('\n'));
  assert.match(r.errors.join(), /「同じ」は使えません: ほかの案と同じ内容です/);
  assert.deepEqual(s.places().map((p) => [p.name, p.plans.map((x) => [x.no, x.title])]), [['手順 2 の本文', [[1, '短く'], [2, '例を付ける']]], ['手順 3 の内容・注意', [[1, '題']]]]);
  const v = s.view(s.places()[0].id);
  assert.deepEqual([v.rows[0].now, ...v.plans.map((p) => p.cells[v.rows[0].id])], [{ html: BODY }, { html: '<p>短い</p>' }, { html: '<p>長い例</p>' }]);
  assert.deepEqual(s.view(s.places()[1].id).rows.map((x) => [x.label, x.now]), [['手順 3 の内容', { text: '申請する' }], ['手順 3 の注意', { note: '（なし）' }]]);
  // 待つ間に別の手順書を開いた時は、手順書の題を書く（here を関数で渡した時）
  let open = 'c1';
  const moved = setOf(w, { here: () => open });
  await moved.add([plan('p1', 1, '短く', text('b', '<p>短い</p>', 'body'))]);
  const nameNow = () => moved.places()[0].name;
  assert.equal(nameNow(), '手順 2 の本文');
  open = 'c2';
  assert.equal(nameNow(), '「精算」の手順 2 の本文');
  moved.dispose();
  assert.equal(JSON.stringify(w.items().map((x) => x.text)), JSON.stringify(['ログインする', '金額を入力する', '申請する', '印刷する']), '案を作っても、手順書は変わらない');
  s.dispose();
  assert.equal(w.live(), 0, '開いた下書きは、すべて捨てる');
});

test('場所の名前と行: 追加・削除・複数の手順・フェーズ・題', async () => {
  const w = world();
  const s = setOf(w);
  await s.add([plan('1', 1, '追加', { op: 'addStep', sectionId: 's1', afterStepId: 'a', text: '新しい手順' }), plan('1', 2, '別の追加', { op: 'addStep', sectionId: 's1', afterStepId: 'a', text: '別の手順' }),
    plan('2', 1, '削除', { op: 'deleteStep', stepId: 'd' }), plan('3', 1, '題', { op: 'updateChecklist', checklistId: 'c1', title: '交通費の精算' })]);
  assert.deepEqual(s.places().map((p) => p.name), ['手順 1 の次に入れる新しい手順', '手順 4 の削除', '手順書の題と表紙']);
  const [add, gone] = s.places().map((p) => s.view(p.id));
  assert.equal(add.rows.length, 1, '案ごとに ID が違っても、同じ行に並べる');
  assert.deepEqual(add.plans.map((p) => p.cells[add.rows[0].id]), [{ text: '新しい手順' }, { text: '別の手順' }]);
  assert.deepEqual([gone.rows[0].now, gone.plans[0].cells[gone.rows[0].id]], [{ text: '印刷する' }, { note: 'この手順を削除' }]);
  s.dispose();
  // フェーズの追加と削除は、手順の追加と削除と同じ形で見せる
  const f = setOf(w);
  await f.add([plan('1', 1, 'まとめる', { op: 'moveStep', stepId: 'c', sectionId: 's1' }, { op: 'moveStep', stepId: 'd', sectionId: 's1' }, { op: 'deleteSection', sectionId: 's2' }), plan('2', 1, '分ける', { op: 'addSection', checklistId: 'c1', title: '確認' })]);
  const [cut, made] = f.places().map((p) => f.view(p.id));
  const row = (v, label) => { const r = v.rows.find((x) => x.label === label); assert.ok(r, `${label}: ${JSON.stringify(v.rows)}`); return [r.now, v.plans[0].cells[r.id]]; };
  assert.match(cut.name, /フェーズ「申請」の削除/);
  assert.deepEqual(row(cut, 'フェーズ「申請」'), [{ text: '申請' }, { note: 'このフェーズを削除' }]);
  assert.equal(made.name, '新しいフェーズ「確認」');
  assert.deepEqual(row(made, '新しいフェーズ「確認」'), [{ note: '（なし）' }, { note: 'このフェーズを追加' }]);
  f.dispose();
  const t = setOf(w);
  await t.add([plan('1', 1, '全体', ...['a', 'b', 'c', 'd'].map((x) => text(x, `${x} を直す`)))]);
  assert.equal(t.places()[0].name, '手順 1・2・3・4');
  t.dispose();
});

test('選んだ範囲: 選んだ文字だけを比べ、同じ本文の別の範囲は、別の場所として一緒に反映する', async () => {
  const w = world();
  const s = setOf(w, { ranges: w.ranges });
  const put = (range, v) => ({ op: 'replaceRange', range, text: v });
  await s.add([plan('p1', 1, '短く', put('r1', '往復はチェック')), plan('p1', 2, '丁寧', put('r1', '往復の時は、チェックを付けます')), plan('p2', 1, '例', put('r2', '例: 2,640')), plan('p3', 1, 'メモ', text('b', '新しいメモ', 'note'))]);
  const list = s.places();
  assert.deepEqual(list.map((p) => p.name), ['手順 2 の本文「往復のときはチェックを付ける」', '手順 2 の本文「金額は合計を入れる」', '手順 2 のメモ']);
  const v = s.view(list[0].id);
  assert.deepEqual([v.rows.length, v.rows[0].now, v.plans[1].cells[v.rows[0].id]], [1, { text: '往復のときはチェックを付ける' }, { text: '往復の時は、チェックを付けます' }]);
  const d = s.choose({ [list[0].id]: 2, [list[1].id]: 1, [list[2].id]: 1 });
  assert.deepEqual(d.rebase().dropped, []);
  const b = d.preview().after[0].sections[0].items[1];
  assert.deepEqual([b.body, b.note], ['<ul><li>往復の時は、チェックを付けます</li><li>例: 2,640</li></ul>', '新しいメモ']);
  assert.equal(d.preview().request.units.length, 1);
  assert.equal(s.choose({ [list[0].id]: null }), null);
  s.dispose();
});

test('一緒に反映できない場所は、1 か所にまとめる', async () => {
  const w = world();
  const s = setOf(w);
  await s.add([plan('p1', 1, '甲', text('b', 'A')), plan('p1', 2, '乙', text('b', 'B')), plan('p2', 1, '丙', text('b', 'C'), text('c', 'D')), plan('p3', 1, '丁', { op: 'deleteStep', stepId: 'c' }), plan('p4', 1, '戊', text('a', 'E'))]);
  const list = s.places();
  assert.equal(list.length, 2, list.map((p) => p.name).join());
  assert.deepEqual(list[0].plans.map((p) => p.title), ['甲・丁', '乙', '丙'], '同じ所を変える案は、それぞれ 1 つの案にする');
  assert.equal(list[1].name, '手順 1 の内容');
  s.dispose();
  assert.equal(w.live(), 0);
});

test('途中で利用者が直した手順の案は反映せず、ほかは反映する', async () => {
  const w = world();
  const s = setOf(w);
  await s.add([plan('p1', 1, '本文', text('b', '<p>新</p>', 'body')), plan('p2', 1, 'メモ', text('b', '新メモ', 'note')), plan('p3', 1, '申請', text('c', '送る'))]);
  const d = s.choose(Object.fromEntries(s.places().map((p) => [p.id, 1])));
  assert.deepEqual(d.rebase().dropped, []);
  w.items()[1].body = '<p>利用者が直した</p>';
  const { dropped } = d.rebase();
  assert.deepEqual(dropped.map((x) => x.reason), Array(2).fill('Claude に送った後に編集されたため、反映しませんでした。'));
  const items = d.preview().after[0].sections.flatMap((x) => x.items);
  assert.deepEqual([items[1].body, items[1].note, items[2].text], ['<p>利用者が直した</p>', 'メモ', '送る']);
  s.dispose();
});

test('別の案: 前の案を依頼文に入れ、成功した時だけ入れ替える', async () => {
  const w = world();
  const s = setOf(w);
  await s.add([plan('p1', 1, '短く', text('a', '入る')), plan('p2', 1, '申請', text('c', '送る'))]);
  const [{ id }] = s.places();
  const titles = () => s.places()[0].plans.map((p) => p.title);
  assert.match(s.moreText(id), /手順 1 の内容[\s\S]*"now":"ログインする"[\s\S]*"title":"短く","text":"入る"/);
  assert.match((await s.replace(id, [])).reason, /案が返りません/);
  assert.match((await s.replace(id, [plan('p1', 1, 'だめ', text('zz', 'x'))])).reason, /使えません/);
  assert.match((await s.replace(id, [plan('p1', 1, '重なる', text('c', '出す'))])).reason, /この場所ではない所/);
  assert.equal((await s.replace(id, [plan('p1', 1, '止めた', text('a', 'x'))], { signal: { aborted: true } })).ok, false);
  assert.deepEqual(titles(), ['短く']);
  assert.equal((await s.replace(id, [plan('p1', 1, '例', text('a', '例えば')), plan('p1', 2, '丁寧', text('a', '入ります'))])).ok, true);
  assert.deepEqual([s.places()[0].id, titles()], [id, ['例', '丁寧']]);
  assert.match(s.moreText(id), /"短く"[\s\S]*"例"[\s\S]*"丁寧"/);
  s.dispose();
  assert.equal(w.live(), 0);
});

test('続きの返事の案は、同じ場所に加える。別の区切りの同じ番号は別の場所。10 か所を超えた時と、途中の誤り', async () => {
  const w = world();
  const s = setOf(w);
  await s.add([plan('p1', 1, '甲', text('a', 'A'))]);
  await s.add([plan('p1', 2, '乙', text('a', 'B'))]);
  assert.deepEqual(s.places().map((p) => p.plans.map((x) => x.title)), [['甲', '乙']]);
  await s.add([plan('p1', 1, '丙', text('c', 'C'))], { round: 1 });
  assert.equal(s.places().length, 2);
  const r = await s.add(Array.from({ length: 9 }, (_, i) => plan(`q${i}`, 1, '多い', text('d', `${i}`))));
  assert.match(r.errors.join(), /10 か所/);
  assert.equal(s.places().length, 2);
  s.dispose();
  const bad = P.create({ open: w.open, apply: async () => { throw Object.assign(new Error('満杯'), { code: 'draft_full' }); } });
  await assert.rejects(bad.add([plan('p1', 1, '甲', text('a', 'A'))]), { code: 'draft_full' });
  assert.equal(w.live(), 0);
});

test('2 つの直しを合わせる: 文字列・画像ごと・重なりの検出', () => {
  assert.equal(P.mergeText('あいうえお', 'アいうえお', 'あいうえオ'), 'アいうえオ');
  assert.equal(P.mergeText('あいう', 'あxいう', 'あいyう'), 'あxいyう');
  assert.equal(P.mergeText('あいう', 'あxいう', 'あyいう'), null);
  assert.equal(P.mergeText('あいう', 'え', 'あいお'), null);
  const base = { id: 'x', images: ['1', '2'], imagesFull: ['1f', '2f'], imageEdits: [null, null], note: 'n' };
  const a = { ...base, images: ['1a', '2'], imagesFull: ['1af', '2f'], imageEdits: [{ v: 1 }, null] };
  const b = { ...base, images: ['1', '2b'], imagesFull: ['1f', '2bf'], imageEdits: [null, { v: 1 }], note: 'm' };
  assert.deepEqual(P.mergeStep(base, a, b), { id: 'x', images: ['1a', '2b'], imagesFull: ['1af', '2bf'], imageEdits: [{ v: 1 }, { v: 1 }], note: 'm' });
  assert.equal(P.mergeStep(base, a, { ...a, images: ['1c', '2'] }), null);
  assert.equal(P.mergeStep(base, a, { ...base, images: ['1'] }), null);
});

test('拡大する所: 囲んだ範囲と描いた所がすべて入り、画像の外に出ない。広い時は全体', () => {
  assert.deepEqual(P.areaAround([{ x: 70, y: 70, w: 10, h: 6 }]), { x: 57, y: 55, w: 36, h: 36 });
  const a = P.areaAround([{ x: 90, y: 0, w: 10, h: 5 }, { x: 60, y: 0, w: 10, h: 10 }]);
  assert.ok(a.x + a.w <= 100.01 && a.x <= 60 && a.y === 0, JSON.stringify(a));
  assert.equal(P.areaAround([{ x: 0, y: 0, w: 80, h: 10 }]), null);
  assert.equal(P.areaAround([null, { x: 0, y: 0, w: 8, h: 1 }]), null);
});
