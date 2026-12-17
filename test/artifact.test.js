'use strict';
// Claude 版（Artifact 版）の試験（v1.1.0。docs/spec-claude-edition-mcp.md 5〜8 章）
//   - tools/build-artifact.js が作る index.html の形
//   - artifact-boot.js の保存（Artifact のデータベースに分けて保存し、読み戻す）と出力
//   - claude-panel.js の［Claudeに指示する］（送る → 適用 → 結果の表示 → 元に戻す・修正指示）
// Claude（sample）・データベース（db）・ダウンロード（downloads）は、同じ形の偽の窓口を使う。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { TextEncoder } = require('util');
const { ROOT, bootApp, waitFor } = require('./harness');
const { buildHtml, DXTM } = require('../tools/build-artifact');

const SRC = path.join(ROOT, 'artifact', 'src');
const read = (p) => fs.readFileSync(p, 'utf8');
const BOOT = read(path.join(SRC, 'artifact-boot.js'));
const PANEL = read(path.join(SRC, 'claude-panel.js'));
const DXTM_SRC = DXTM.map((f) => read(path.join(SRC, 'dxtm', f)));
const LIMIT = 256 * 1024;

// 偽のデータベース。1 件の大きさを、JSON にした時の UTF-8 のバイト数で確かめる（Artifact の db と同じ上限）
function fakeDb() {
  const docs = new Map();
  const snap = (id, v) => ({ id, exists: v !== undefined, data: () => v, metadata: { fromCache: false } });
  const db = {
    docs,
    doc(p) {
      return {
        async get() { return snap(p.split('/').pop(), docs.get(p)); },
        async set(v) {
          if (new TextEncoder().encode(JSON.stringify(v)).length > LIMIT) throw Object.assign(new Error('too large'), { code: 'too_large' });
          docs.set(p, JSON.parse(JSON.stringify(v)));
        },
        async delete() { docs.delete(p); },
        onSnapshot(fn) {
          // 先にキャッシュの答え（中身なし）、後でデータベースの答えを返す
          setTimeout(() => { fn({ metadata: { fromCache: true }, exists: false, data: () => undefined }); fn(snap('state', docs.get(p))); }, 5);
          return () => {};
        },
      };
    },
    collection(name) {
      return { limit: () => ({ get: async () => {
        const list = [...docs.keys()].filter((k) => k.startsWith(name + '/')).map((k) => snap(k.slice(name.length + 1), docs.get(k)));
        return { docs: list, size: list.length, metadata: { fromCache: false } };
      } }) };
    },
  };
  return db;
}

function fakeClaude({ db = fakeDb(), answers = [] } = {}) {
  const prompts = [];
  const saved = [];
  const sample = {
    async json(prompt, opts) {
      prompts.push({ prompt, opts });
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    },
    async limits() { return { images: { mediaTypes: ['image/jpeg', 'image/png'], maxCount: 5, maxInputBytes: 5000000 } }; },
  };
  const downloads = {
    async save({ filename, data }) {
      if (filename === 'declined.csv') throw Object.assign(new Error('declined'), { code: 'declined' });
      saved.push({ filename, data });
    },
  };
  return { db, prompts, saved, answers, runtime: { use: async (name) => ({ db, sample, downloads }[name] || null) } };
}

// Artifact 版として起動する（tools/build-artifact.js と同じ順で部品を読み込む）
function bootArtifact(fake) {
  return bootApp({
    html: buildHtml(),
    setup(w) {
      w.TextEncoder = TextEncoder;
      w.claude = fake.runtime;
      w.eval(BOOT);
      for (const src of DXTM_SRC) w.eval(src);
      w.eval(PANEL);
    },
  });
}

test('build-artifact: 題・検索用の説明・部品の読み込み順', () => {
  const html = buildHtml();
  assert.match(html, /<title>CheckListMaker（Claude 版）<\/title>\s*<meta name="claude:search" content="[^"]+" \/>/);
  const boot = html.indexOf('<script src="artifact-boot.js"></script>');
  const ops = html.indexOf('<script src="checklist-ops.js"></script>');
  assert.ok(boot > 0 && boot < ops, 'artifact-boot.js は checklist-ops.js より前');
  const tail = html.slice(html.lastIndexOf('</body>') - 2000);
  let at = -1;
  for (const f of DXTM.map((x) => `dxtm/${x}`).concat('claude-panel.js')) {
    const i = tail.indexOf(`<script src="${f}"></script>`);
    assert.ok(i > at, `${f} の順序`);
    at = i;
  }
});

test('artifact-boot: 大きな手順書を 256KiB 以内に分けて保存し、開き直すと同じ内容で読み戻す', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  const t = await app.api();
  const w = app.window;
  assert.equal(w.__CLM_ARTIFACT__, true);
  // 日本語の長い説明文の手順を 20 個（1 字 3 バイト。合わせて約 110 万バイト）
  const long = '<p>' + '議事メモの内容を手順の説明文に反映する。'.repeat(900) + '</p>';
  const stepsSpec = Array.from({ length: 20 }, (_, i) => ({ text: `手順 ${i + 1}`, body: long }));
  const r = await w.__clmApp.aiBridge.apply([{ op: 'createChecklist', title: '大きな手順書', sections: [{ title: '準備', steps: stepsSpec }] }]);
  assert.deepEqual([...r.rejected], []);
  assert.equal(r.created.length, 1);
  const id = r.created[0];
  await waitFor(() => fake.db.docs.has('meta/state') && fake.db.docs.has(`checklists/${id}`), { timeout: 8000, label: '保存' });
  const head = fake.db.docs.get(`checklists/${id}`);
  assert.ok(head.n >= 6, `分けた件数 ${head.n}`);
  for (const [k, v] of fake.db.docs) assert.ok(new TextEncoder().encode(JSON.stringify(v)).length <= LIMIT, `${k} の大きさ`);
  const bodyLen = w.__clmApp.M.findChecklist(w.__clmApp.store.state, id).sections[0].items[0].body.length;
  app.close();

  // 開き直す（同じデータベース）
  const fake2 = fakeClaude({ db: fake.db });
  const app2 = bootArtifact(fake2);
  await app2.api();
  const c = app2.window.__clmApp.M.findChecklist(app2.window.__clmApp.store.state, id);
  assert.ok(c, '読み戻した手順書');
  assert.equal(c.sections[0].items[0].body.length, bodyLen);
  assert.ok(c.sections[0].items[0].body.includes('議事メモの内容'));
  assert.equal(app2.document.querySelector('.artifact-db-warning'), null);

  // 削除すると、分けた件もデータベースから消える
  app2.window.__clmApp.store.commit((s) => { s.checklists = s.checklists.filter((x) => x.id !== id); });
  await waitFor(() => !fake.db.docs.has(`checklists/${id}`) && ![...fake.db.docs.keys()].some((k) => k.startsWith(`chunks/${id}~`)), { timeout: 8000, label: '削除' });
  app2.close();
});

test('artifact-boot: データベースを使えない時は、画面の上に知らせる', async () => {
  const fake = fakeClaude();
  fake.runtime.use = async (name) => { if (name === 'db') throw new Error('not signed in'); return null; };
  const app = bootArtifact(fake);
  await app.api();
  await waitFor(() => app.document.querySelector('.artifact-db-warning'), { label: '知らせ' });
  assert.match(app.document.querySelector('.artifact-db-warning').textContent, /データを保存できません/);
  // 保存先がない間は、画像も dataURL のまま手順書に入れる（データベースに保存しようとして失敗しない）
  const t = await app.api();
  const { PX_JPEG } = require('./harness');
  assert.equal(await t.storeImage(PX_JPEG), PX_JPEG);
  app.close();
});

test('artifact-boot: CSV・HTML の出力はダウンロードで保存し、保存の確認で断った時は canceled を返す', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const w = app.window;
  assert.deepEqual({ ...(await w.csvAPI.save({ title: "手順:1", text: "a,b" })) }, { saved: true });
  assert.equal(fake.saved[0].filename, '手順_1.csv');
  assert.deepEqual({ ...(await w.fileAPI.saveHtml({ title: "x", html: "<p>x</p>" })) }, { saved: true });
  assert.deepEqual({ ...(await w.csvAPI.save({ title: "declined", text: "" })) }, { saved: false, canceled: true });
  app.close();
});

const click = (el) => el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true }));
const setValue = (el, v) => { el.value = v; el.dispatchEvent(new el.ownerDocument.defaultView.Event('input', { bubbles: true })); };

test('claude-panel: 送る → 確認画面なしで保存 → 結果・変更の一覧 → 修正指示 → 元に戻す', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const w = app.window;
  const d = app.document;
  const A = w.__clmApp;
  const r0 = await A.aiBridge.apply([{ op: 'createChecklist', title: '月次締め', sections: [{ title: '準備', steps: [{ text: '請求書を集める' }, { text: '請求書を集める' }] }] }]);
  const id = r0.created[0];
  A.goEditor(id);
  const steps = A.currentChecklist().sections[0].items.map((x) => x.id);

  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  click(btn);
  const panel = d.querySelector('.cp-panel');
  assert.ok(panel);
  assert.equal(d.getElementById('cp-target').value, 'current');

  // 空の指示は送らない
  click(panel.querySelector('.btn.primary'));
  assert.equal(panel.querySelector('.cp-msg').textContent, 'Claude への指示を入力してください。');
  assert.equal(fake.prompts.length, 0);

  fake.answers.push({ summary: '重複した手順を統合しました。', operations: [
    { op: 'mergeSteps', stepId: steps[1], intoStepId: steps[0] },
    { op: 'updateStep', stepId: steps[0], note: '毎月5日まで' },
    { op: 'unknownOp' },
  ] });
  setValue(d.getElementById('cp-instr'), '重複を整理して、メモに締め日を書いてください。');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-notice'), { label: '結果' });
  assert.equal(fake.prompts[0].opts.modelTier, 'complex');
  assert.match(fake.prompts[0].prompt, /# 重複の候補/);
  assert.match(fake.prompts[0].prompt, /重複を整理して、メモに締め日を書いてください。/);
  assert.equal(panel.querySelector('.cp-notice').textContent, 'Claude が 2 件を変更しました。');
  assert.equal(panel.querySelectorAll('.cp-changes li').length, 2);
  assert.equal(panel.querySelectorAll('.cp-rejected li').length, 1);
  assert.equal(A.currentChecklist().sections[0].items.length, 1);
  assert.equal(A.currentChecklist().sections[0].items[0].note, '毎月5日まで');

  // 修正指示: 前回の変更を戻してから、修正後の案を適用する
  fake.answers.push({ summary: '修正しました。', operations: [
    { op: 'mergeSteps', stepId: steps[1], intoStepId: steps[0] },
    { op: 'updateStep', stepId: steps[0], note: '毎月5日（土日は前日）まで' },
  ], reviseReport: [{ request: '土日の扱いを入れる', result: 'done', detail: 'メモを変更' }] });
  setValue(panel.querySelector('.cp-revise textarea'), 'メモに土日の扱いを入れてください。');
  click(panel.querySelector('.cp-revise .btn'));
  await waitFor(() => panel.querySelector('.cp-report'), { label: '修正指示の結果' });
  assert.match(fake.prompts[1].prompt, /# 修正指示/);
  assert.match(panel.querySelector('.cp-report').textContent, /対応済み/);
  assert.equal(A.currentChecklist().sections[0].items.length, 1);
  assert.equal(A.currentChecklist().sections[0].items[0].note, '毎月5日（土日は前日）まで');

  // 元に戻す
  const undo = [...panel.querySelectorAll('.cp-result-actions .btn')].find((b) => b.textContent === '元に戻す');
  click(undo);
  assert.equal(A.currentChecklist().sections[0].items.length, 2);
  assert.equal(panel.querySelector('.cp-msg').textContent, 'Claude の変更の前に戻しました。');

  // Claude の呼び出しに失敗した時は、理由を表示する
  fake.answers.push(Object.assign(new Error('x'), { code: 'rate_limited' }));
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-msg.is-error'), { label: '失敗の表示' });
  assert.match(panel.querySelector('.cp-msg').textContent, /使用量の上限/);
  app.close();
});

test('claude-panel: 新しい手順書を作る時は重複の整理を表示せず、作った手順書を［開く］で開ける', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const d = app.document;
  const A = app.window.__clmApp;
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  click(btn);
  const panel = d.querySelector('.cp-panel');
  const target = d.getElementById('cp-target');
  assert.deepEqual([...target.options].map((o) => o.value), ['all', 'new'], 'ホーム画面では「この手順書」を選べない');
  target.value = 'new';
  target.dispatchEvent(new app.window.Event('change'));
  assert.equal(panel.querySelector('.cp-check').hidden, true);
  fake.answers.push({ summary: '作成しました。', operations: [{ op: 'createChecklist', title: '新しい手順書', sections: [{ title: '準備', steps: [{ text: '資料を集める' }] }] }] });
  setValue(d.getElementById('cp-instr'), '手順書を作ってください。');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-notice'), { label: '結果' });
  assert.doesNotMatch(fake.prompts[0].prompt, /# 重複の候補/);
  const open = [...panel.querySelectorAll('.cp-result-actions .btn')].find((b) => b.textContent.includes('開く'));
  click(open);
  assert.equal(A.currentChecklist().title, '新しい手順書');
  assert.equal(d.querySelector('.cp-panel'), null, '開いた後は窓を閉じる');
  app.close();
});

test('claude-panel: Claude を使えない画面では、ボタンを表示しない', async () => {
  const fake = fakeClaude();
  const use = fake.runtime.use;
  fake.runtime.use = async (name) => (name === 'sample' ? null : use(name));
  const app = bootArtifact(fake);
  await app.api();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(app.document.getElementById('tb-claude').hidden, true);
  app.close();
});

test('artifact-boot: 画像は images/ に分けて保存し、読み戻し・削除できる', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const S = app.window.storageAPI;
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(600000); // 256KiB を超える画像
  const saved = await S.imageSave(big);
  assert.equal(saved.ok, true);
  assert.match(saved.ref, /^img:[0-9a-f-]{36}\.jpg$/);
  const name = saved.ref.slice(4);
  assert.ok(fake.db.docs.get(`images/${name}`).n >= 3);
  const got = await S.imageGet(saved.ref);
  assert.equal(got.dataUrl, big);
  assert.equal((await S.imageGet('img:../x.jpg')).ok, false, '不正な参照は読まない');
  await S.imageDelete(saved.ref);
  assert.equal([...fake.db.docs.keys()].some((k) => k.includes(name)), false);
  app.close();
});

test('claude-panel: 画像のことを指示した時は、手順書の画像を添付して送る（画像の編集。3.5）', async () => {
  const { PX_PNG } = require('./harness');
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const d = app.document;
  const A = app.window.__clmApp;
  const r0 = await A.aiBridge.apply([{ op: 'createChecklist', title: '画像あり', sections: [{ title: '', steps: [{ text: '申請する' }, { text: '確かめる' }] }] }]);
  A.store.commit((s) => { s.checklists.find((x) => x.id === r0.created[0]).sections[0].items.forEach((it) => { it.images = [PX_PNG]; }); });
  A.goEditor(r0.created[0]);
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  const send = async (text) => {
    click(btn);
    const panel = d.querySelector('.cp-panel');
    panel.querySelector('#cp-dedupe').checked = false;
    setValue(d.getElementById('cp-instr'), text);
    fake.answers.push({ summary: '', operations: [] });
    click(panel.querySelector('.btn.primary'));
    await waitFor(() => panel.querySelector('.cp-notice'), { label: '結果' });
    click([...panel.querySelectorAll('.btn')].find((b) => b.textContent === '閉じる'));
    return fake.prompts[fake.prompts.length - 1];
  };
  const p1 = await send('申請ボタンを赤い枠で囲んでください。');
  assert.equal(p1.opts.images.length, 2);
  assert.match(p1.prompt, /# 添付した画像\n画像の中身を見られるよう、次の画像を、この順に添付しています: .+#0, .+#0/);
  assert.match(p1.prompt, /# 画像の編集（editImage）/);
  const p2 = await send('手順名を丁寧な言い方に直してください。');
  assert.equal((p2.opts.images || []).length, 0, '画像のことを書いていない時は添付しない');
  app.close();
});
