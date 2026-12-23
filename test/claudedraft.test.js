'use strict';
// Claude の下書き（aiBridge.openDraft）の試験（docs/design-ai-editing.md 4 章・14.1・14.2・14.7・14.9）
//   画像を実際に描く処理と、入力中の欄の確定は jsdom で動かないため、test/claudedraft.browser.test.js で確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const { PX_PNG } = require('./harness');
const { fakeClaude, fakeDb, bootArtifact } = require('./artifact-harness');
const { fakeFlow } = require('./fake-flow');
const R = require('./fake-random');

const plain = (v) => JSON.parse(JSON.stringify(v)); // 画面の中で作った値を、比べられる形にする
const PNG2 = PX_PNG.replace('AAC', 'AAD');
// 画像の読み込みと canvas の代わり（aibridge.test.js と同じ）
function stubImages(win) {
  win.Image = class {
    constructor() { this.naturalWidth = 40; this.naturalHeight = 30; }
    set src(v) { this._src = v; setTimeout(() => this.onload && this.onload(), 0); }
    get src() { return this._src; }
  };
  const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
  win.HTMLCanvasElement.prototype.getContext = () => ctx;
  win.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,AAAA';
}
const LISTS = () => [{ id: 'c1', title: '経費精算', type: 'template', createdAt: 1, updatedAt: 1000, sections: [
  { id: 's1', title: '準備', items: [R.step('a', '領収書を集める'), R.step('b', '画面を開く', { note: '社内のみ' }), R.step('c', '番号を控える')] },
  { id: 's2', title: '申請', items: [R.step('d', '金額を入力する'), R.step('e', '申請する')] }] },
{ id: 'c2', title: '別の手順書', type: 'template', createdAt: 1, updatedAt: 1000, sections: [{ id: 't1', title: '', items: [R.step('p', '読む')] }] }];

async function boot(t, lists = LISTS()) {
  const db = fakeDb();
  const app = bootArtifact(fakeClaude({ db }));
  t.after(() => app.close());
  const A = await app.api();
  stubImages(app.window);
  A.store.commit((s) => { s.checklists = JSON.parse(JSON.stringify(lists)); });
  const s = { app, A, db, win: app.window, store: A.store, bridge: app.window.__clmApp.aiBridge };
  s.json = () => JSON.stringify(s.store.state.checklists);
  s.now = () => plain(s.store.state.checklists);
  s.step = (id) => s.store.state.checklists.flatMap((c) => c.sections.flatMap((x) => x.items)).find((it) => it.id === id);
  s.images = async () => { await s.store.flushPending(); return [...db.docs.keys()].filter((k) => k.startsWith('images/')).length; };
  s.open = (opts) => { const d = s.bridge.openDraft(opts || { lists: ['c1'] }); t.after(() => d.dispose()); return d; };
  s.all = (d) => { const p = d.preview(); return { request: p.request, unitIds: s.win.CLMApproval.allUnits(p.request) }; };
  return s;
}
const add = (stepId, data = PX_PNG) => ({ op: 'addImage', stepId, data });
const draftRefs = (v) => JSON.stringify(v).match(/draft:\d+/g) || [];

test('下書き: 適用しても手順書と保存先を変えず、反映は 1 回の履歴で行い、［元に戻す］1 回で戻る', async (t) => {
  const s = await boot(t);
  const before = s.now();
  const n = s.store.undoStack.length;
  const d = s.open();
  assert.equal(d.snapshot(), null);
  const r1 = plain(await d.apply([{ op: 'updateStep', stepId: 'a', body: '<p>箱に<script>x</script>入れる</p>' }, add('b'), { op: 'updateStep', stepId: 'zz', note: 'x' }], { checklistId: 'c1' }));
  assert.deepEqual(r1.changes.map((c) => c.kind), ['updateStep', 'addImage']);
  assert.equal(r1.changes[1].imageId, 'b#0');
  assert.deepEqual([r1.rejected.length, r1.undoId, r1.updatedAt, r1.drawn], [1, null, {}, []]);
  await d.apply([{ op: 'updateStep', stepId: 'a', note: '月末まで' }], { checklistId: 'c1' });
  assert.deepEqual(s.now(), before);
  assert.equal(s.store.undoStack.length, n);
  assert.equal(await s.images(), 0, '画像を保存しない');
  const seen = plain(await d.getMany(['c1']));
  assert.equal(seen.checklists[0].sections[0].steps[0].note, '月末まで');
  assert.equal(seen.others.length, 1);

  const p = d.preview();
  assert.equal(p, d.preview(), '次の適用まで、同じ物を返す');
  assert.equal(p.request.layers.length, 1);
  assert.equal(p.request.units.length, 2);
  assert.deepEqual(plain(p.before), before);
  const ref = p.after[0].sections[0].items[1].images[0];
  assert.match(ref, /^draft:\d+$/);
  assert.equal(d.imageIdOf(ref), 'b#0');
  assert.equal(d.imageIdOf('draft:0'), null);
  assert.match(await s.win.__clmApp.resolveImageAsync(ref), /^data:image\//, '確認の画面で表示できる');

  const waits = [];
  const c = await d.commit({ ...s.all(d), ready: async () => { waits.push(s.step('b').images.length); } });
  assert.equal(c.ok, true);
  assert.deepEqual(waits, [0, 0], '画像を保存する前と、反映の直前に待つ');
  assert.equal(s.store.undoStack.length, n + 1);
  assert.deepEqual([c.changes.length, plain(c.created), plain(c.deleted), plain(c.unapplied)], [2, [], [], []], '同じ手順を続けて直した分は、1 件にまとめる');
  assert.deepEqual(plain(c.images), draftRefs([p.after]), '反映した画像を、下書きの参照で返す');
  assert.deepEqual(draftRefs([{ ...c, images: null }, s.store.state]), []);
  assert.match(s.step('b').images[0], /^img:/);
  assert.ok(!s.step('a').body.includes('script'));
  assert.equal(await s.images(), 2, '縮小した画像と原寸の画像');
  assert.deepEqual(plain(c.record.after), s.now());
  d.dispose();
  d.dispose();
  assert.equal(await s.win.__clmApp.resolveImageAsync(ref), '', '捨てた下書きの画像は、残らない');

  // 今までと同じ形の記録で、［元に戻す］と、変更の一覧の 1 件ずつの取り消しができる
  assert.deepEqual([...s.win.CLMChanges.standing(s.store.state.checklists, c.request).values()], ['after', 'after']);
  const u = s.win.CLMChanges.undo(s.store.state.checklists, c.request, [c.request.units[1].id]);
  assert.deepEqual([plain(u.failed), u.checklists[0].sections[0].items[1].images.length, u.checklists[0].sections[0].items[0].note], [[], 0, '月末まで']);
  s.store.undo();
  assert.deepEqual(s.now(), before);
});

test('下書き: 対象にした手順書と、下書きで作った手順書だけを変更できる', async (t) => {
  const s = await boot(t);
  const d = s.open({ lists: ['c1'] });
  const r = await d.apply([{ op: 'updateStep', stepId: 'p', note: 'x' }, { op: 'createChecklist', title: '新規', sections: [{ title: '一', steps: [{ text: '始める' }] }] }], { checklistId: 'c1' });
  assert.match(r.rejected[0], /手順書「別の手順書」は、この指示の対象ではないため/);
  const [made] = r.created;
  const more = await d.apply([{ op: 'addSection', checklistId: made, title: '二' }], { checklistId: 'c1' });
  assert.deepEqual(plain(more.rejected), [], '次の適用でも変更できる');
  assert.equal((await s.open({ lists: [] }).apply([{ op: 'updateStep', stepId: 'a', note: 'x' }])).rejected.length, 1);
  assert.equal((await s.open({ lists: null }).apply([{ op: 'updateStep', stepId: 'p', note: 'x' }])).rejected.length, 0);
  const c = await d.commit(s.all(d));
  assert.deepEqual(plain(c.created), [made]);
  assert.equal(s.store.state.checklists[0].sections.length, 2);
});

test('下書き: 処理中に利用者が直した手順は、利用者の内容を残し、理由を返す。rebase は今の手順書を元にする', async (t) => {
  const s = await boot(t);
  const d = s.open();
  assert.deepEqual(plain(d.rebase()), { dropped: [] });
  await d.apply([{ op: 'updateStep', stepId: 'a', note: 'Claude' }, { op: 'updateStep', stepId: 'b', note: 'Claude' }, { op: 'updateStep', stepId: 'e', note: 'Claude' }], { checklistId: 'c1' });
  s.store.commit((x) => { x.checklists[0].sections[0].items[0].note = '利用者'; });
  const { dropped } = d.rebase();
  assert.equal(dropped.length, 1);
  assert.match(dropped[0].reason, /編集されたため、反映しませんでした/);
  assert.match(dropped[0].labels[0], /手順 1/);
  assert.equal(d.preview().changes.length, 2);
  assert.equal(d.preview().after[0].sections[0].items[0].note, '利用者', 'Claude には、利用者が直した内容を見せる');
  await d.apply([{ op: 'updateStep', stepId: 'a', text: '領収書をそろえる' }], { checklistId: 'c1' });
  const go = s.all(d);
  s.store.commit((x) => { x.checklists[0].sections[0].items[1].text = '後から直した'; }); // 確認を待つ間の編集
  const c = await d.commit(go);
  assert.equal(c.ok, true);
  assert.equal(c.unapplied.length, 1);
  assert.deepEqual([s.step('a').text, s.step('a').note, s.step('b').text, s.step('b').note, s.step('e').note], ['領収書をそろえる', '利用者', '後から直した', '社内のみ', 'Claude']);
  // 1 件も入れられない時は、履歴も増やさない
  const n = s.store.undoStack.length;
  const none = await d.commit(go);
  assert.deepEqual([none.ok, none.record, plain(none.changes), none.request.units.length, s.store.undoStack.length], [true, null, [], 0, n]);
});

test('下書き: 反映の失敗と中止では、手順書・履歴・画像の件数が変わらず、もう一度反映できる', async (t) => {
  const s = await boot(t);
  s.store.commit((x) => { x.checklists[0].title = '経費'; });
  s.store.undo(); // やり直しの履歴も、失敗の前と同じであることを確かめるため
  const d = s.open();
  await d.apply([add('a'), add('b'), { op: 'updateStep', stepId: 'c', note: 'x' }], { checklistId: 'c1' });
  const [before, undo, redo] = [s.json(), JSON.stringify(s.store.undoStack), JSON.stringify(s.store.redoStack)];
  const unchanged = async (label) => {
    assert.equal(s.json(), before, label);
    assert.equal(JSON.stringify(s.store.undoStack), undo, `${label}: 履歴`);
    assert.equal(JSON.stringify(s.store.redoStack), redo, `${label}: やり直しの履歴`);
    assert.equal(await s.images(), 0, `${label}: 画像`);
  };
  const S = s.win.storageAPI;
  const real = S.imageSave;
  // 画像の保存の失敗（3 枚目）
  let k = 0;
  S.imageSave = async (url) => (++k === 3 ? { ok: false, error: '容量の上限です。' } : real(url));
  const f1 = await d.commit(s.all(d));
  assert.deepEqual([f1.ok, f1.code], [false, 'image_failed']);
  assert.match(f1.message, /容量の上限です/);
  await unchanged('画像の保存の失敗');
  // 画像を保存する間の中止
  const ctrl = new s.win.AbortController();
  k = 0;
  S.imageSave = async (url) => { if (++k === 2) ctrl.abort(); return real(url); };
  await assert.rejects(d.commit({ ...s.all(d), signal: ctrl.signal }), (e) => e.code === 'cancelled' && e.name === 'AbortError' && s.win.CLMJob.isCancel(e));
  await unchanged('保存の途中の中止');
  S.imageSave = real;
  // 待つ間の中止（反映の直前）
  k = 0;
  await assert.rejects(d.commit({ ...s.all(d), ready: async () => { if (++k === 2) throw s.win.CLMJob.cancelError(); } }), (e) => e.code === 'cancelled');
  await unchanged('待つ間の中止');
  // 手順書のデータの保存の失敗
  const save = s.store.adapter.save;
  s.store.adapter.save = function (state) { s.store.adapter.save = save; save.call(this, state); return false; };
  const f2 = await d.commit(s.all(d));
  assert.deepEqual([f2.ok, f2.code], [false, 'save_failed']);
  await unchanged('データの保存の失敗');
  // 画面の描き直しの誤り
  const boom = s.store.subscribe(() => { boom(); throw new Error('描けない'); });
  const f3 = await d.commit(s.all(d));
  assert.deepEqual([f3.ok, f3.code], [false, 'save_failed']);
  await unchanged('描き直しの誤り');
  // 画像を保存する間に、手順書が変わり続けた時。保存済みの画像は使い回すため、毎回、別の手順の画像が要る時だけ起きる
  const many = s.open();
  await many.apply([add('a'), add('b'), add('c')], { checklistId: 'c1' });
  const note = (id, v) => s.store.commit(() => { s.step(id).note = v; });
  const was = { a: '', b: '社内のみ', c: '' };
  note('b', '利用者');
  note('c', '利用者');
  let m = 0;
  const turn = { 2: ['a', 'b'], 4: ['b', 'c'], 6: ['c', 'a'] };
  const f4 = await many.commit({ ...s.all(many), ready: async () => { const x = turn[++m]; if (x) { note(x[0], '利用者'); note(x[1], was[x[1]]); } } });
  assert.deepEqual([f4.ok, f4.code, m], [false, 'busy', 6]);
  assert.match(f4.message, /反映する間に手順書が変更され続けたため、反映しませんでした。もう一度お試しください。/);
  assert.equal(await s.images(), 0);
  assert.equal(s.step('a').images.length, 0);
  many.dispose();
  for (const id of ['a', 'b', 'c']) note(id, was[id]);
  // 1 回だけ変わった時は、やり直して反映する。保存した画像は使い回す
  m = 0;
  let saves = 0;
  S.imageSave = async (url) => { saves++; return real(url); };
  const ok = await d.commit({ ...s.all(d), ready: async () => { if (++m === 2) s.store.commit((x) => { x.checklists[0].sections[0].items[1].note = '利用者'; }); } });
  assert.deepEqual([ok.ok, ok.unapplied.length, saves], [true, 1, 4]);
  assert.deepEqual([s.step('a').images.length, s.step('b').images.length, s.step('b').note, s.step('c').note], [1, 0, '利用者', 'x']);
  assert.equal(await s.images(), 2, '反映しなかった手順の画像は、保存先に残さない');
});

test('下書き: 途中で誤りが出た適用は、下書きを呼ぶ前のまま残す。画像の合計の上限では draft_full を投げる', async (t) => {
  const s = await boot(t);
  const d = s.open({ lists: ['c1'], maxImageBytes: PX_PNG.length * 2 + 60 });
  await d.apply([add('a')], { checklistId: 'c1' });
  const before = JSON.stringify(d.preview().after);
  await assert.rejects(d.apply([{ op: 'updateStep', stepId: 'c', note: 'x' }, add('b'), add('c')], { checklistId: 'c1' }), (e) => e.code === 'draft_full' && e.message === '編集した画像が多く、これ以上続けられません。');
  assert.equal(JSON.stringify(d.preview().after), before);
  assert.equal(d.preview().changes.length, 1);
  // 使わなくなった画像は捨てるため、続けて追加できる
  await d.apply([{ op: 'removeImage', imageId: 'a#0' }], { checklistId: 'c1' });
  assert.equal((await d.apply([add('b'), { op: 'addImage', stepId: 'b', attachment: 2 }], { checklistId: 'c1', attachments: [PNG2] })).changes.length, 1, '1 枚の失敗では止めない');
  // 適用の途中で捨てた時は、中止として終わる
  const late = d.apply([add('c')], { checklistId: 'c1' });
  await Promise.resolve();
  d.dispose();
  await assert.rejects(late, (e) => e.code === 'cancelled');
  await assert.rejects(d.apply([]), (e) => e.code === 'cancelled');
});

test('下書き: 画像の項目がない古い手順は、ほかの手順の編集で変更と数えない', async (t) => {
  const lists = LISTS();
  delete lists[0].sections[0].items[1].images;
  const s = await boot(t, lists);
  const d = s.open();
  await d.apply([{ op: 'updateStep', stepId: 'a', note: 'x' }], { checklistId: 'c1' });
  assert.deepEqual(plain(d.preview().request.units.map((u) => u.stepIds)), [['a']]);
});

test('下書きの進行（fake-flow）: 無作為の操作と、途中の利用者の編集で、利用者の内容を失わず、元に戻すと反映の前に戻る', async (t) => {
  const s = await boot(t);
  let applied = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const pick = R.rng(seed * 911);
    s.store.commit((x) => { x.checklists = R.twoBooks().map((c) => Object.assign(c, { sections: c.sections.map((q) => Object.assign(q, { items: q.items.map((it) => Object.assign(it, { images: [] })) })) })); });
    const n = s.store.undoStack.length;
    const mine = [];
    let edits = 0;
    const batches = Array.from({ length: 1 + pick(3) }, () => R.randomOps(s.now(), pick, 4));
    const r = await fakeFlow(s.bridge, batches, { checklistId: 'c1', lists: null, during: () => { s.store.commit((x) => { mine.push(...R.userEdit(x.checklists, pick)); }); edits++; } });
    const memo = `seed ${seed}: ${JSON.stringify(batches)}`;
    assert.equal(r.ok, true, memo);
    assert.ok(s.store.undoStack.length - Math.min(n, 50) <= edits + 1, memo);
    for (const id of mine) assert.ok(s.step(id), `${id} ${memo}`);
    const ids = R.stepsIn(s.now()).map((it) => it.id);
    assert.equal(new Set(ids).size, ids.length, memo);
    if (!r.record) continue;
    applied++;
    const after = s.now();
    s.store.undo();
    assert.deepEqual(s.now(), plain(r.record.before), memo);
    const u = s.win.CLMChanges.undo(after, r.request, r.request.units.map((x) => x.id));
    assert.deepEqual(plain(u.checklists), plain(r.record.before), memo);
  }
  assert.ok(applied > 20, `反映した数 ${applied}`);
});

test('下書き: back は、mark の時の内容・変更の一覧・新しい手順書・画像に戻す。その間に作った画像は捨て、前の画像は残す。rebase の後は戻さない', async (t) => {
  const s = await boot(t);
  const d = s.open();
  await d.apply([{ op: 'updateStep', stepId: 'a', note: '先の変更' }, add('b')], { checklistId: 'c1' });
  const kept = plain(d.preview().after);
  const [ref] = draftRefs(kept);
  d.mark();
  const r = await d.apply([{ op: 'updateStep', stepId: 'a', note: '' }, { op: 'removeImage', imageId: 'b#0' }, add('c', PNG2), { op: 'createChecklist', title: '新しい', sections: [{ title: '', items: [{ text: '一つ目' }] }] }], { checklistId: 'c1' });
  assert.equal(r.changes.length, 4);
  const [made] = draftRefs(d.preview().after);
  assert.notEqual(made, ref);
  d.back();
  assert.deepEqual(plain(d.preview().after), kept);
  assert.deepEqual(plain(d.preview().changes).map((c) => c.kind), ['updateStep', 'addImage']);
  assert.ok((await d.image('b#0', 100)).data, '前の画像は、読み込める');
  assert.equal(d.imageIdOf(made), null);
  d.back();
  assert.deepEqual(plain(d.preview().after), kept, '控えがない時は、何もしない');
  d.mark();
  await d.apply([{ op: 'updateStep', stepId: 'c', note: '後の変更' }], { checklistId: 'c1' });
  s.store.commit((st) => { st.checklists[0].sections[1].items[0].note = '利用者の編集'; });
  d.rebase();
  d.back();
  const items = d.preview().after[0].sections.flatMap((x) => x.items);
  assert.deepEqual(['a', 'c', 'd'].map((id) => items.find((it) => it.id === id).note), ['先の変更', '後の変更', '利用者の編集']);
  const { request, unitIds } = s.all(d);
  assert.equal((await d.commit({ request, unitIds })).ok, true);
  assert.equal(s.step('a').note, '先の変更');
});
