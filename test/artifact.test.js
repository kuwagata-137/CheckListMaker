'use strict';
// Claude 版（Artifact 版）の試験（v1.1.0。docs/spec-claude-edition-mcp.md 5〜8 章）
//   - tools/build-artifact.js が作る index.html の形
//   - artifact-boot.js の保存（Artifact のデータベースに分けて保存し、読み戻す）と出力
//   - claude-panel.js の［Claudeに指示する］（送る → 重複の整理（12.7）→ 指示の処理・適用 → 結果の表示 → 元に戻す・修正指示）
// Claude（sample）・データベース（db）・ダウンロード（downloads）は、同じ形の偽の窓口を使う。
// 偽の Claude は呼ばれた順に答える。重複の整理で Claude に聞く時（説明文の組がある時）は、その呼び出しが指示の処理より先に来る。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { TextEncoder } = require('util');
const { ROOT, bootApp, waitFor } = require('./harness');
const { buildHtml, DXTM, TITLE } = require('../tools/build-artifact');

const SRC = path.join(ROOT, 'artifact', 'src');
const read = (p) => fs.readFileSync(p, 'utf8');
const BOOT = read(path.join(SRC, 'artifact-boot.js'));
const JOB = read(path.join(SRC, 'claude-job.js'));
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

// answers の 1 件: Error（失敗）、関数（依頼文を受け取って、下のどれかを返す）、文字（返事の文字そのもの）、{ text, truncated }（そのまま返す）、
// それ以外のオブジェクト（3.2 の形の返事。JSON の文字にして返す）
function fakeClaude({ db = fakeDb(), answers = [], maxPromptBytes = 262144, maxCount = 5 } = {}) {
  const prompts = [];
  const saved = [];
  const next = () => {
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a;
  };
  const sample = async (prompt, opts) => {
    prompts.push({ prompt, opts });
    let a = next();
    if (typeof a === 'function') a = await a(prompt, opts);
    if (typeof a === 'string') return { text: a, truncated: false };
    if (a && typeof a.text === 'string') return a;
    return { text: JSON.stringify(a), truncated: false };
  };
  sample.json = async (prompt, opts) => { prompts.push({ prompt, opts }); return next(); };
  sample.limits = async () => ({ maxPromptBytes, images: { mediaTypes: ['image/jpeg', 'image/png'], maxCount, maxInputBytes: 5000000 } });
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
      w.eval(JOB);
      w.eval(PANEL);
    },
  });
}

test('build-artifact: 題・検索用の説明・部品の読み込み順', () => {
  const html = buildHtml();
  // 題には、package.json の版を付ける
  const version = require('../package.json').version;
  assert.equal(TITLE, `CheckListMaker（Claude 版）v${version}`);
  assert.ok(html.includes(`<title>${TITLE}</title>`));
  assert.match(html, /<title>CheckListMaker（Claude 版）v\d+\.\d+\.\d+<\/title>\s*<meta name="claude:search" content="[^"]+" \/>/);
  // パソコンのファイルを使う許可の宣言（6.1）
  const m = /<script type="application\/json" id="claude-artifacts-manifest">([^<]+)<\/script>/.exec(html);
  assert.ok(m, '許可の宣言');
  assert.deepEqual(JSON.parse(m[1]), { permissions: ['full-access'] });
  const boot = html.indexOf('<script src="artifact-boot.js"></script>');
  const ops = html.indexOf('<script src="checklist-ops.js"></script>');
  assert.ok(boot > 0 && boot < ops, 'artifact-boot.js は checklist-ops.js より前');
  const tail = html.slice(html.lastIndexOf('</body>') - 2000);
  let at = -1;
  for (const f of DXTM.map((x) => `dxtm/${x}`).concat('claude-job.js', 'claude-panel.js')) {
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
  await waitFor(() => app.document.querySelector('.artifact-db-warning'), { label: '通知' });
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
// 依頼文の「# 手順書」の JSON（outline）
const outlineOf = (prompt) => JSON.parse(/\n# 手順書\n(.+)\n/.exec(prompt)[1]);
// 重複の整理の依頼文（12.7.3）の「# 続いて並ぶ、文章が重なる手順の組」の組（1 行 1 組の JSON）
const dedupeGroupsOf = (prompt) => prompt.split('\n# 続いて並ぶ、文章が重なる手順の組\n')[1].split('\n').map((line) => JSON.parse(line));
const ELAPSED = /^処理時間 \d+\.\d 秒$/;
// 開いている手順書の最初のフェーズの手順の ID（窓の中の配列は、試験の側の配列に写して比べる）
const idsOf = (A) => [...A.currentChecklist().sections[0].items].map((x) => x.id);

test('claude-panel: 送る → 重複の整理 → 指示の処理 → 確認画面なしで保存 → 結果・変更の一覧 → 修正指示 → 元に戻す', async () => {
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

  // 空の指示は、重複の整理にチェックがない時は送らない
  const dedupeBox = panel.querySelector('#cp-dedupe');
  dedupeBox.checked = false;
  click(panel.querySelector('.btn.primary'));
  assert.match(panel.querySelector('.cp-msg').textContent, /^Claude への指示を入力してください。重複した画像と説明の整理だけを頼む時は/);
  assert.equal(fake.prompts.length, 0);
  dedupeBox.checked = true;

  // 偽の Claude は呼ばれた順に答える。1 回目は重複の整理（説明文の組の判断）、2 回目は指示の処理
  fake.answers.push(
    '{"g":1,"same":true}\n{"done":true}',
    { summary: 'メモに締め日を書きました。', operations: [
      { op: 'updateStep', stepId: steps[0], note: '毎月5日まで' },
      { op: 'unknownOp' },
    ] });
  setValue(d.getElementById('cp-instr'), 'メモに締め日を書いてください。');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-notice'), { label: '結果' });
  assert.equal(fake.prompts.length, 2);
  // 重複の整理: 続いて並び、文章が重なる手順の組だけを、標準のモデルで聞く。画像は添付せず、手順書全体も送らない
  const dd = fake.prompts[0];
  assert.equal(dd.opts.modelTier, 'default');
  assert.equal(dd.opts.cache, false);
  assert.equal(dd.opts.images, undefined, '重複の整理では画像を添付しない');
  assert.doesNotMatch(dd.prompt, /# 手順書/);
  assert.doesNotMatch(dd.prompt, /メモに締め日を書いてください。/, '利用者の指示は入れない');
  assert.deepEqual(dedupeGroupsOf(dd.prompt).map((g) => [g.g, g.steps.map((s) => s.id)]), [[1, [steps[0], steps[1]]]]);
  // 指示の処理: 重複の整理を適用した後の手順書を、これまでどおりのモデルで送る。重複の候補は入れない
  const ins = fake.prompts[1];
  assert.equal(ins.opts.modelTier, 'complex');
  assert.doesNotMatch(ins.prompt, /# 重複の候補/);
  assert.doesNotMatch(ins.prompt, /# 重複の整理/);
  assert.match(ins.prompt, /# 利用者の指示\nメモに締め日を書いてください。/);
  assert.deepEqual(outlineOf(ins.prompt).checklists[0].sections[0].steps.map((s) => s.id), [steps[0]], '統合した後の手順書を送る');
  // 結果: 重複の整理と指示の処理の変更を合わせて表示する
  assert.equal(panel.querySelector('.cp-notice').textContent, 'Claude が 2 件を変更しました。');
  assert.equal(panel.querySelector('.cp-summary').textContent,
    '重複の整理: 候補 1 組を確かめ、画像を 0 枚削除し、手順を 1 件統合しました。\nメモに締め日を書きました。');
  assert.match(panel.querySelector('.cp-elapsed').textContent, ELAPSED);
  assert.equal(panel.querySelectorAll('.cp-changes li').length, 2);
  assert.equal(panel.querySelectorAll('.cp-rejected li').length, 1);
  assert.equal(A.currentChecklist().sections[0].items.length, 1);
  assert.equal(A.currentChecklist().sections[0].items[0].note, '毎月5日まで');
  // 結果を表示したら、指示内容の欄を空にし、同じ欄を修正指示に使う（v1.1.1。5.2）
  const instr = d.getElementById('cp-instr');
  const reviseMode = d.getElementById('cp-revise-mode');
  assert.equal(instr.value, '', '指示内容の欄を空にする');
  assert.equal(panel.querySelector('.cp-revise-row').hidden, false);
  assert.equal(reviseMode.checked, true, '既定は修正指示として送る');
  assert.equal(panel.querySelector('label[for="cp-instr"]').textContent, '修正指示');
  assert.equal(panel.querySelector('.btn.primary').textContent, '修正を指示する');
  assert.equal(d.getElementById('cp-target').disabled, true, '修正指示は前回と同じ対象に送る');
  assert.equal(panel.querySelector('.cp-result textarea'), null, '結果の欄に修正指示の入力欄は置かない');
  reviseMode.checked = false;
  reviseMode.dispatchEvent(new app.window.Event('change'));
  assert.equal(panel.querySelector('.btn.primary').textContent, 'Claudeに送る');
  assert.equal(panel.querySelector('label[for="cp-instr"]').textContent, '指示内容');
  reviseMode.checked = true;
  reviseMode.dispatchEvent(new app.window.Event('change'));

  // 修正指示（12.5）: 前回の変更を適用した後の手順書に、修正指示を新しい依頼として送る（重複の整理はしない）
  fake.answers.push({ summary: '修正しました。', operations: [
    { op: 'updateStep', stepId: steps[0], note: '毎月5日（土日は前日）まで' },
  ], reviseReport: [{ request: '土日の扱いを入れる', result: 'done', detail: 'メモを変更' }] });
  setValue(instr, 'メモに土日の扱いを入れてください。');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-report'), { label: '修正指示の結果' });
  assert.equal(fake.prompts.length, 3);
  assert.equal(fake.prompts[2].opts.modelTier, 'complex');
  assert.match(fake.prompts[2].prompt, /# 前回の依頼\n[^]*メモに締め日を書いてください。/);
  assert.match(fake.prompts[2].prompt, /# 利用者の指示\nメモに土日の扱いを入れてください。/);
  assert.match(fake.prompts[2].prompt, /reviseReport/);
  assert.doesNotMatch(fake.prompts[2].prompt, /# 重複の候補/);
  assert.match(panel.querySelector('.cp-report').textContent, /対応済み/);
  assert.match(panel.querySelector('.cp-elapsed').textContent, ELAPSED, '修正指示の結果にも処理時間を表示する');
  assert.equal(A.currentChecklist().sections[0].items.length, 1);
  assert.equal(A.currentChecklist().sections[0].items[0].note, '毎月5日（土日は前日）まで');
  assert.equal(instr.value, '', '修正指示の後も、欄を空にする');
  assert.equal(reviseMode.checked, true, '続けて修正指示を送れる');

  // 修正指示が Claude を呼ぶ前に失敗した時も、結果の欄に理由と処理時間を表示する
  const getMany = A.aiBridge.getMany;
  A.aiBridge.getMany = async () => { throw new Error('読めない'); };
  setValue(instr, 'もう一度直してください。');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => /うまくいきませんでした/.test((panel.querySelector('.cp-report') || {}).textContent || ''), { label: '修正指示の失敗' });
  assert.match(panel.querySelector('.cp-elapsed').textContent, ELAPSED, '失敗した時も処理時間を表示する');
  assert.equal(fake.prompts.length, 3, 'Claude は呼ばない');
  A.aiBridge.getMany = getMany;

  // 元に戻す: 重複の整理・前回の依頼・修正指示の変更を、まとめて戻す
  const undo = [...panel.querySelectorAll('.cp-result-actions .btn')].find((b) => b.textContent === '元に戻す');
  click(undo);
  assert.equal(A.currentChecklist().sections[0].items.length, 2);
  assert.deepEqual(idsOf(A), [...steps]);
  assert.equal(A.currentChecklist().sections[0].items[0].note, '');
  assert.equal(panel.querySelector('.cp-msg').textContent, 'Claude の変更の前に戻しました。');
  assert.equal(panel.querySelector('.cp-revise-row').hidden, true, '元に戻したら、修正指示として送る欄を隠す');
  assert.equal(panel.querySelector('.btn.primary').textContent, 'Claudeに送る');
  setValue(instr, 'メモに締め日を書いてください。');

  // Claude の呼び出しに失敗した時は、理由を表示する（ここでは最初の呼び出し＝重複の整理で失敗し、指示は送らない）
  fake.answers.push(Object.assign(new Error('x'), { code: 'rate_limited' }));
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-msg.is-error'), { label: '失敗の表示' });
  assert.match(panel.querySelector('.cp-msg').textContent, /使用量の上限/);
  assert.equal(fake.prompts.length, 4);
  assert.equal(fake.prompts[3].opts.modelTier, 'default');
  assert.equal(A.currentChecklist().sections[0].items.length, 2, '手順書は変更しない');
  app.close();
});

test('claude-panel: 重複の整理にチェックがあれば、指示内容が空欄でも重複の整理だけを行う', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const d = app.document;
  const A = app.window.__clmApp;
  const r0 = await A.aiBridge.apply([{ op: 'createChecklist', title: '月次締め', sections: [{ title: '準備', steps: [{ text: '請求書を集める' }, { text: '請求書を集める' }, { text: '金額を確かめる' }] }] }]);
  A.goEditor(r0.created[0]);
  const steps = A.currentChecklist().sections[0].items.map((x) => x.id);
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  click(btn);
  const panel = d.querySelector('.cp-panel');
  assert.equal(panel.querySelector('#cp-dedupe').checked, true);
  assert.equal(d.getElementById('cp-instr').value, '');

  // 説明文の組の判断（同じ）どおりに、後ろの手順を前の手順へ統合する
  fake.answers.push('{"g":1,"same":true}\n{"done":true}');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-notice'), { label: '結果' });
  assert.equal(fake.prompts.length, 1, '重複の整理の 1 回だけ（指示は送らない）');
  const p = fake.prompts[0];
  assert.equal(p.opts.modelTier, 'default');
  assert.equal(p.opts.images, undefined, '画像は添付しない');
  assert.doesNotMatch(p.prompt, /# 手順書/);
  assert.doesNotMatch(p.prompt, /# 重複の候補/);
  assert.doesNotMatch(p.prompt, /# 利用者の指示/);
  const groups = dedupeGroupsOf(p.prompt);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].g, 1);
  assert.deepEqual(groups[0].steps.map((s) => [s.id, s.step]), [[steps[0], '1. 請求書を集める'], [steps[1], '2. 請求書を集める']]);
  assert.deepEqual([groups[0].before, groups[0].after], ['', '3. 金額を確かめる'], '組の前後の手順も見せる');
  assert.deepEqual(idsOf(A), [steps[0], steps[2]]);
  assert.equal(panel.querySelector('.cp-notice').textContent, '重複の整理で 1 件を変更しました。');
  assert.equal(panel.querySelector('.cp-summary').textContent, '重複の整理: 候補 1 組を確かめ、画像を 0 枚削除し、手順を 1 件統合しました。');
  assert.match(panel.querySelector('.cp-elapsed').textContent, ELAPSED);
  assert.equal(panel.querySelectorAll('.cp-changes li').length, 1);

  // 重複の整理の変更も［元に戻す］で戻せる
  click([...panel.querySelectorAll('.cp-result-actions .btn')].find((b) => b.textContent === '元に戻す'));
  assert.deepEqual(idsOf(A), [...steps]);
  assert.equal(panel.querySelector('.cp-msg').textContent, 'Claude の変更の前に戻しました。');

  // Claude が別の手順と答えた時は、統合しない
  fake.answers.push('{"g":1,"same":false}\n{"done":true}');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => !panel.querySelector('.cp-result').hidden, { label: '2 回目の結果' });
  assert.equal(fake.prompts.length, 2);
  assert.equal(panel.querySelector('.cp-notice').textContent, '重複の整理で変更したものはありませんでした。');
  assert.equal(A.currentChecklist().sections[0].items.length, 3);

  // 重複の候補がない時は、Claude に送らずに通知する
  A.store.commit((s) => { s.checklists.find((c) => c.id === r0.created[0]).sections[0].items[1].text = '書類を棚に戻す'; });
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => /重複の候補は見つかりませんでした/.test(panel.querySelector('.cp-msg').textContent), { label: '候補なし' });
  assert.equal(panel.querySelector('.cp-msg').textContent, '重複の候補は見つかりませんでした。手順書は変更していません。');
  assert.equal(fake.prompts.length, 2);
  app.close();
});

test('claude-panel: 重複の整理で画像を読み込めない時は、Claude に聞かず、画像を削除せずに残す', async () => {
  const { PX_PNG } = require('./harness');
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const d = app.document;
  const A = app.window.__clmApp;
  const r0 = await A.aiBridge.apply([{ op: 'createChecklist', title: '画像あり', sections: [{ title: '', steps: [{ text: '申請する' }, { text: '確かめる' }] }] }]);
  A.store.commit((s) => { s.checklists.find((x) => x.id === r0.created[0]).sections[0].items.forEach((it) => { it.images = [PX_PNG]; }); });
  A.goEditor(r0.created[0]);
  // jsdom には canvas がない。画素を読む処理（loadPixels）は canvas を先に確かめて打ち切り、画像は読み込めない画像として残す
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  click(btn);
  const panel = d.querySelector('.cp-panel');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-notice'), { label: '結果' });
  assert.equal(fake.prompts.length, 0, '画像の重複は Claude に聞かない');
  assert.equal(panel.querySelector('.cp-notice').textContent, '重複の整理で変更したものはありませんでした。');
  assert.equal(panel.querySelector('.cp-summary').textContent,
    '重複の整理: 候補 1 組を確かめ、画像を 0 枚削除し、手順を 0 件統合しました。画像 2 枚は読み込めなかったため、残しています。');
  assert.match(panel.querySelector('.cp-elapsed').textContent, ELAPSED);
  assert.deepEqual([...A.currentChecklist().sections[0].items].map((x) => x.images.length), [1, 1]);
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

test('claude-panel: 長い手順書は分けて送り、途中で止めても適用した変更は［元に戻す］で戻せる（12 章）', async () => {
  const fake = fakeClaude({ maxPromptBytes: 40000 });
  const app = bootArtifact(fake);
  await app.api();
  const d = app.document;
  const A = app.window.__clmApp;
  const steps = Array.from({ length: 60 }, (_, i) => ({ text: `手順${i + 1}`, body: '説明'.repeat(100) }));
  const r0 = await A.aiBridge.apply([{ op: 'createChecklist', title: '長い手順書', sections: [{ title: '準備', steps }] }]);
  A.goEditor(r0.created[0]);
  const before = JSON.stringify(A.currentChecklist().sections);
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  click(btn);
  const panel = d.querySelector('.cp-panel');
  panel.querySelector('#cp-dedupe').checked = false;
  assert.equal(d.getElementById('cp-instr').hasAttribute('maxlength'), false, '指示内容の字数の上限はない');
  const firstStep = (prompt) => JSON.parse(/\n# 手順書\n(.+)\n/.exec(prompt)[1]).checklists[0].sections[0].steps[0].id;
  let status = '';
  // 1 回目: 返事が途中で切れる → 2 回目: 続き → 3 回目: 止める
  fake.answers.push(
    (p) => ({ text: `{"op":"updateStep","stepId":"${firstStep(p)}","note":"1回目"}\n{"op":"upd`, truncated: true }),
    (p) => { status = panel.querySelector('.cp-status').textContent; return { text: `{"op":"updateStep","stepId":"${firstStep(p)}","time":"5"}\n{"done":true,"summary":"1 つ目の区切りを直しました。"}` }; },
    Object.assign(new Error('stop'), { code: 'cancelled' }));
  setValue(d.getElementById('cp-instr'), '説明文を見直してください。'.repeat(200)); // 2,000 字を超える指示
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-notice'), { label: '結果' });
  assert.equal(fake.prompts.length, 3);
  assert.match(fake.prompts[0].prompt, /# 分けて送っていること\n手順書が長いため、依頼を \d+ 回に分けて送っています。これは 1 回目です。/);
  assert.match(fake.prompts[1].prompt, /# 前の返事で適用した変更/);
  assert.match(fake.prompts[2].prompt, /これは 2 回目です。/);
  assert.match(status, /Claude が手順書を編集しています…（1\/\d+ 回目。ここまでに 1 件を変更）/);
  assert.equal(fake.prompts[0].opts.modelTier, 'complex');
  assert.equal(fake.prompts[0].opts.cache, false);
  assert.equal(panel.querySelector('.cp-notice').textContent, 'Claude が 2 件を変更しました。');
  assert.equal(panel.querySelector('.cp-summary').textContent, '1 つ目の区切りを直しました。');
  assert.equal(panel.querySelector('.cp-msg').textContent, '止めました。ここまでに適用した変更は、［元に戻す］で戻せます。');
  assert.equal(A.currentChecklist().sections[0].items[0].note, '1回目');
  const undo = [...panel.querySelectorAll('.cp-result-actions .btn')].find((b) => b.textContent === '元に戻す');
  click(undo);
  assert.equal(JSON.stringify(A.currentChecklist().sections), before, '2 回分の変更を、まとめて戻す');
  app.close();
});

test('claude-panel: 1 件も適用せずに止めた時は、手順書を変更していないことを表示する', async () => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  await app.api();
  const d = app.document;
  const btn = await waitFor(() => { const b = d.getElementById('tb-claude'); return b && !b.hidden && b; }, { label: 'ボタン' });
  click(btn);
  const panel = d.querySelector('.cp-panel');
  fake.answers.push({ text: '{"op":"upd', truncated: true });
  setValue(d.getElementById('cp-instr'), '手順書を作ってください。');
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-msg.is-error'), { label: '表示' });
  assert.equal(panel.querySelector('.cp-msg').textContent, 'Claude の返事が途中で切れ、続きを受け取れませんでした。');
  assert.equal(panel.querySelector('.cp-result').hidden, true);
  fake.answers.push(Object.assign(new Error('stop'), { code: 'cancelled' }));
  click(panel.querySelector('.btn.primary'));
  await waitFor(() => panel.querySelector('.cp-msg').textContent.startsWith('止めました'), { label: '止めた表示' });
  assert.equal(panel.querySelector('.cp-msg').textContent, '止めました。手順書は変更していません。');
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

// ---- パソコンのファイル（6.1・6.3） ---------------------------------------------------
// 偽の desktop。fs は Node の fs に渡す。win32 の時は C:\Users\u\AppData\Roaming 以下を root の下に読み替える
const WIN_APPDATA = 'C:\\Users\\u\\AppData\\Roaming';
function fakeDesktop({ root, platform = 'linux', state = 'granted', answer = 'granted', installState = 'installed' }) {
  const fsp = require('fs').promises;
  const calls = { request: 0, exec: [] };
  const map = (p) => {
    p = String(p);
    if (platform !== 'win32') return p;
    if (!p.startsWith(WIN_APPDATA)) throw new Error('EPERM: 想定外の場所 ' + p);
    return path.join(root, p.slice(WIN_APPDATA.length).split('\\').join('/'));
  };
  const wrap = (fn) => async (...a) => {
    try { return await fn(...a); } catch (e) { throw new Error(`${e.code || 'EIO'}: ${e.message}`); }
  };
  const perms = { state };
  const desktop = {
    calls,
    perms,
    install: { state: async () => installState, request: async () => 'installed', open: async () => 'opened' },
    permissions: {
      state: async () => perms.state,
      request: async () => { calls.request++; perms.state = answer; return { 'full-access': answer }; },
      manage: async () => {},
    },
    app: { dock: { setIcon: async () => ({ written: true }) } },
    os: {
      platform: async () => platform,
      homedir: async () => (platform === 'win32' ? 'C:\\Users\\u' : root),
    },
    childProcess: {
      exec: async (cmd) => { calls.exec.push(cmd); return { stdout: WIN_APPDATA + '\r\n', stderr: '', code: 0 }; },
    },
    fs: {
      readFile: wrap((p, enc) => fsp.readFile(map(p), enc)),
      writeFile: wrap((p, data, enc) => fsp.writeFile(map(p), data, enc)),
      readdir: wrap(async (p) => (await fsp.readdir(map(p), { withFileTypes: true }))
        .map((d) => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory(), isSymbolicLink: false }))),
      stat: wrap(async (p) => { const s = await fsp.stat(map(p)); return { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() }; }),
      exists: async (p) => { try { await fsp.stat(map(p)); return true; } catch (_) { return false; } },
      mkdir: wrap((p, o) => fsp.mkdir(map(p), o)),
      rm: wrap((p, o) => fsp.rm(map(p), o)),
      rename: wrap((a, b) => fsp.rename(map(a), map(b))),
    },
  };
  return desktop;
}
function withDesktop(fake, desktop) {
  const use = fake.runtime.use;
  fake.runtime.use = async (name) => (name === 'desktop' ? desktop : use(name));
  return fake;
}
// デスクトップ版の保存（storage.js）で、画像つきの手順書を 1 冊作る
async function desktopData(st) {
  const { PX_PNG } = require('./harness');
  await st.ipc('storage:load');
  const img = await st.ipc('image:save', PX_PNG);
  const state = { checklists: [{ id: 'd1', title: 'デスクトップ版の手順書', mode: 'template', sections: [{ id: 's1', title: '', items: [{ id: 'i1', text: '画面を開く', done: false, note: '', time: '', images: [img.ref], body: '' }] }] }], settings: { theme: 'auto' } };
  await st.ipc('storage:save', JSON.stringify(state));
  return { ref: img.ref, PX_PNG };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('artifact-boot: アプリとしてインストールした画面では、デスクトップ版と同じフォルダの手順書と画像を読み書きする（6.1）', async () => {
  // <home>/.config/CheckListMaker/data（Linux のデスクトップ版のフォルダ）に、デスクトップ版の保存（storage.js）で作る
  const { initStorage } = require(path.join(ROOT, 'storage.js'));
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-home-'));
  const desktopDir = path.join(home, '.config', 'CheckListMaker', 'data');
  const handlers = {};
  initStorage({ getPath: () => path.join(home, '.config', 'CheckListMaker') }, { handle: (ch, fn) => { handlers[ch] = fn; } });
  const desk = { ipc: (ch, ...a) => handlers[ch](null, ...a) };
  const { ref, PX_PNG } = await desktopData(desk);

  const fake = withDesktop(fakeClaude(), fakeDesktop({ root: home }));
  const app = bootArtifact(fake);
  const t = await app.api();
  const w = app.window;
  assert.equal(w.storageAPI.kind, 'files');
  assert.equal(w.storageAPI.dir, desktopDir);
  const c = w.__clmApp.M.findChecklist(w.__clmApp.store.state, 'd1');
  assert.ok(c, 'デスクトップ版の手順書を読む');
  assert.equal(c.sections[0].items[0].images[0], ref);
  assert.equal((await t.materializeChecklist(c)).sections[0].items[0].images[0], PX_PNG, 'デスクトップ版の画像を読む');
  assert.equal(fake.db.docs.size, 0, 'データベースには書かない');
  assert.equal(app.document.querySelector('.artifact-storage-notice'), null, '通知は表示しない');

  // Claude 版で画像を足して保存すると、デスクトップ版のフォルダに入り、デスクトップ版が読める
  const ref2 = await t.storeImage(PX_PNG);
  assert.ok(fs.existsSync(path.join(desktopDir, 'images', ref2.slice(4))));
  w.__clmApp.store.commit((s) => { s.checklists[0].title = 'Claude 版で直した'; s.checklists[0].sections[0].items[0].images.push(ref2); });
  await w.__clmApp.store.flushPending();
  const back = JSON.parse((await desk.ipc('storage:load')).json);
  assert.equal(back.checklists[0].title, 'Claude 版で直した');
  assert.equal((await desk.ipc('image:get', ref2)).dataUrl, PX_PNG);
  assert.ok(fs.existsSync(path.join(desktopDir, 'checklists.json.bak')), '直前の内容を .bak に残す');
  app.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('artifact-boot: 読み込んだ後にデスクトップ版が保存していた時は、保存を止めて選んでもらう（6.3）', async () => {
  const { initStorage } = require(path.join(ROOT, 'storage.js'));
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-home-'));
  const handlers = {};
  initStorage({ getPath: () => path.join(home, '.config', 'CheckListMaker') }, { handle: (ch, fn) => { handlers[ch] = fn; } });
  const desk = { ipc: (ch, ...a) => handlers[ch](null, ...a) };
  await desktopData(desk);
  const file = path.join(home, '.config', 'CheckListMaker', 'data', 'checklists.json');

  const fake = withDesktop(fakeClaude(), fakeDesktop({ root: home }));
  const app = bootArtifact(fake);
  await app.api();
  const w = app.window;
  const d = app.document;
  // デスクトップ版で保存する（デスクトップ版は Claude 版より前に読み込んでいるので、そのまま保存できる）
  await pause(20);
  const deskState = JSON.parse(fs.readFileSync(file, 'utf8'));
  deskState.checklists[0].title = 'デスクトップ版で直した';
  assert.equal((await desk.ipc('storage:save', JSON.stringify(deskState))).ok, true);
  // Claude 版で保存しようとすると止まり、通知を表示する
  w.__clmApp.store.commit((s) => { s.checklists[0].title = 'Claude 版で直した'; });
  await w.__clmApp.store.flushPending();
  const bar = await waitFor(() => d.querySelector('.save-conflict-bar'), { label: '保存を止めた通知' });
  assert.match(bar.textContent, /保存を止めました/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'デスクトップ版で直した', 'デスクトップ版の内容を消さない');
  // 止めている間の変更も書かない
  w.__clmApp.store.commit((s) => { s.checklists[0].title = 'Claude 版でもう一度直した'; });
  await w.__clmApp.store.flushPending();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'デスクトップ版で直した');
  // ［この画面の内容で上書きする］で、最新の内容を書く
  click([...bar.querySelectorAll('button')].find((b) => b.textContent === 'この画面の内容で上書きする'));
  await waitFor(() => !d.querySelector('.save-conflict-bar'), { label: '上書き' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, 'Claude 版でもう一度直した');
  // 上書きした後は、ふつうに保存する
  w.__clmApp.store.commit((s) => { s.checklists[0].title = '続けて直した'; });
  await w.__clmApp.store.flushPending();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).checklists[0].title, '続けて直した');
  // 今度はデスクトップ版が止まる（Claude 版が保存したため）
  const r = await desk.ipc('storage:save', JSON.stringify(deskState));
  assert.equal(r.conflict, true);
  app.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('artifact-boot: Windows では %APPDATA%\\CheckListMaker\\data を使う', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-win-'));
  const desktop = fakeDesktop({ root, platform: 'win32' });
  const fake = withDesktop(fakeClaude(), desktop);
  const app = bootArtifact(fake);
  const t = await app.api();
  assert.equal(app.window.storageAPI.dir, WIN_APPDATA + '\\CheckListMaker\\data');
  assert.deepEqual(desktop.calls.exec, ['echo %APPDATA%']);
  const ref = await t.storeImage(require('./harness').PX_JPEG);
  assert.ok(fs.existsSync(path.join(root, 'CheckListMaker', 'data', 'images', ref.slice(4))));
  app.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('artifact-boot: 許可がまだない時は、何に使うかを示してから許可を求める。許可しない時はデータベースに保存する', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clm-perm-'));
  // 許可する
  const d1 = fakeDesktop({ root, state: 'prompt', answer: 'granted' });
  const app = bootArtifact(withDesktop(fakeClaude(), d1));
  const box = await waitFor(() => app.document.querySelector('.artifact-access-box'), { label: '許可を求める窓' });
  assert.equal(d1.calls.request, 0, 'ボタンを押すまで求めない');
  assert.match(box.textContent, /デスクトップ版の CheckListMaker と同じデータ/);
  click([...box.querySelectorAll('button')].find((b) => b.textContent === '許可する'));
  await app.api();
  assert.equal(d1.calls.request, 1);
  assert.equal(app.window.storageAPI.kind, 'files');
  assert.equal(app.document.querySelector('.artifact-access-overlay'), null);
  app.close();
  // 許可しないで開く
  const d2 = fakeDesktop({ root, state: 'prompt' });
  const fake2 = withDesktop(fakeClaude(), d2);
  const app2 = bootArtifact(fake2);
  const box2 = await waitFor(() => app2.document.querySelector('.artifact-access-box'), { label: '許可を求める窓' });
  click([...box2.querySelectorAll('button')].find((b) => b.textContent === '許可しないで開く'));
  await app2.api();
  assert.equal(app2.window.storageAPI.kind, 'db');
  const n = await waitFor(() => app2.document.querySelector('.artifact-storage-notice'), { label: '通知' });
  assert.match(n.textContent, /Claude のデータベースに保存しています/);
  assert.ok([...n.querySelectorAll('button')].some((b) => b.textContent === '許可する'));
  app2.close();
  // 断った後（denied）は、許可を変更するボタン
  const app3 = bootArtifact(withDesktop(fakeClaude(), fakeDesktop({ root, state: 'denied' })));
  await app3.api();
  const n3 = await waitFor(() => app3.document.querySelector('.artifact-storage-notice'), { label: '通知' });
  assert.ok([...n3.querySelectorAll('button')].some((b) => b.textContent === '許可を変更する'));
  app3.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('artifact-boot: インストールしていない画面では、データベースに保存し、インストールのボタンを表示する', async () => {
  const fake = fakeClaude();
  const use = fake.runtime.use;
  fake.runtime.use = async (name) => (name === 'desktop' ? { install: { state: async () => 'available', request: async () => 'installed' } } : use(name));
  const app = bootArtifact(fake);
  await app.api();
  assert.equal(app.window.storageAPI.kind, 'db');
  const n = await waitFor(() => app.document.querySelector('.artifact-storage-notice'), { label: '通知' });
  assert.match(n.textContent, /アプリとしてインストールしてください/);
  const b = [...n.querySelectorAll('button')].find((x) => x.textContent === 'アプリとしてインストール');
  click(b);
  await waitFor(() => /インストールしました/.test(n.textContent), { label: 'インストール後の表示' });
  app.close();
});
