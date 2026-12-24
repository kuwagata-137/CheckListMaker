'use strict';
// 受け付けなかった理由を、画面の言葉で書く（CLMResultText.rejection）の試験（docs/spec-ai-panel.md 2.3）
//   checklist-ops.js のソースから理由の文をすべて取り出し、どれも 1 回は起こして、画面の文に英語の操作名・ID・項目名がないことを確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./harness');
const { fakeClaude, bootArtifact } = require('./artifact-harness');
const Range = require('../artifact/src/claude-range.js');
const Plans = require('../artifact/src/claude-plans.js');
const Ops = require('../checklist-ops.js');
const Text = require('../artifact/src/claude-result-text.js');
const Changes = require('../artifact/src/claude-changes.js');

// 文字数・操作・画像の追加の上限は、今は「なし」のため、起こせない。文は残っているため、文のまま確かめる
const UNREACHABLE = ['操作が 300 件を超えたため、301 件目以降は適用しませんでした', '1 件目（updateStep）: 手順の内容が 300 字を超えています', '1 件目（createChecklist）: 題が 300 字を超えています',
  '1 件目（createChecklist）: フェーズ名が 300 字を超えています', '1 件目（addImage）: 画像の追加は 1 回の変更で 20 枚までです'];
const PX = 'data:image/png;base64,iVBORw0KGgo=';
const step = (id, more) => Object.assign({ id, text: `手順${id === 'a' ? '甲' : '乙'}`, done: false, note: '', time: '', images: [], body: '', caution: '' }, more);
const edit = { v: 1, objects: [{ id: 'old', type: 'rect', x: 1, y: 1, w: 5, h: 5 }, { id: 'num', type: 'number', x: 1, y: 1, n: 999 }, { id: 'txt', type: 'text', x: 1, y: 1, text: '字' }, { id: 'arr', type: 'arrow', x1: 1, y1: 1, x2: 5, y2: 5 }] };
const lists = () => [
  { id: 'c1', title: '経費', type: 'template', updatedAt: 1, sections: [{ id: 's1', title: '準備', items: [step('a', { caution: '注意', images: ['p1'], imageEdits: [edit], imagesFull: [null] }), step('b')] }, { id: 's2', title: '後', items: [] }] },
  { id: 'c2', title: '買い物', type: 'todo', updatedAt: 1, sections: [{ id: 't1', title: '章', items: [step('p')] }] },
];
const run = (ops, opts) => Ops.applyOperations({ checklists: lists() }, [].concat(ops), Object.assign({ checklistId: 'c1', newId: (() => { let n = 0; return () => `n${++n}`; })(), today: '2026-12-23', now: 2 }, opts)).rejected;
const shape = (more) => ({ op: 'editImage', imageId: 'a#0', add: [more] });
const change = (id, more) => ({ op: 'editImage', imageId: 'a#0', update: [Object.assign({ id }, more)] });
const box = { x: 1, y: 1, w: 5, h: 5 };
const up = (more) => Object.assign({ op: 'updateStep', stepId: 'a' }, more);
const cover = (more) => Object.assign({ op: 'updateCover' }, more);
const make = (more) => Object.assign({ op: 'createChecklist', title: '新' }, more);
const guard = (change2) => { const base = Ops.fingerprint({ checklists: lists() }); const now = lists(); change2(now); return { guard: Ops.editedSince(base, { checklists: now }) }; };
// [操作, applyOperations の opts]
const CASES = [
  [null], [{ op: 'zz' }],
  [up({ stepId: 'zz', note: 'x' })], [up({ time: 'zz' })], [up({ text: 5 })], [up({ done: 'x' })], [up({ body: 5 })], [{ op: 'updateStep', stepId: 'p', caution: '注' }],
  [{ op: 'addStep', sectionId: 'zz', text: 'x' }], [{ op: 'addStep', sectionId: 's1', afterStepId: 'zz', text: 'x' }],
  [{ op: 'deleteStep', stepId: 'zz' }], [{ op: 'moveStep', stepId: 'zz', sectionId: 's1' }], [{ op: 'moveStep', stepId: 'a', sectionId: 'zz' }], [{ op: 'moveStep', stepId: 'a', sectionId: 's1', afterStepId: 'a' }],
  [{ op: 'moveStep', stepId: 'a', sectionId: 't1' }], [{ op: 'moveStep', stepId: 'b', sectionId: 's2', afterStepId: 'zz' }],
  [{ op: 'mergeSteps', stepId: 'zz', intoStepId: 'a' }], [{ op: 'mergeSteps', stepId: 'a', intoStepId: 'a' }], [{ op: 'mergeSteps', stepId: 'a', intoStepId: 'p' }],
  [{ op: 'removeImage', imageId: 'zz' }], [{ op: 'moveImage', imageId: 'zz', toStepId: 'a' }], [{ op: 'copyImage', imageId: 'a#0', toStepId: 'zz' }],
  [{ op: 'editImage', imageId: 'zz' }], [{ op: 'editImage', imageId: 'a#0' }], [[shape(Object.assign({ type: 'rect' }, box)), shape(Object.assign({ type: 'rect' }, box))]],
  [{ op: 'remakeImage', imageId: 'a#0', made: { kind: 'figure' } }],
  [[{ op: 'addImage', stepId: 'b', data: PX }, { op: 'editImage', imageId: 'new#1', clear: true }]],
  [shape(5)], [shape({ type: 'zz' })], [change('num', { w: 5, h: 5, zz: 1 })], [change('arr', {})], [shape({ type: 'rect', x: 1, y: 1, w: 5 })], [shape({ type: 'arrow', x1: 'q', y1: 1, x2: 2, y2: 2 })], [shape({ type: 'rect', x: 1, y: 1, w: 0, h: 5 })],
  [shape({ type: 'polygon', points: [] })], [shape({ type: 'polygon', points: [[1, 1], ['q', 2]] })], [shape({ type: 'text', x: 1, y: 1, text: 5 })], [shape({ type: 'text', x: 1, y: 1, text: ' ' })],
  [shape({ type: 'number', x: 1, y: 1, n: 0 })], [shape({ type: 'text', x: 1, y: 1, text: '字', fontSize: 1 })], [change('txt', { textColor: 'none' })], ...['color', 'fill', 'textColor'].map((k) => [shape({ type: 'text', x: 1, y: 1, text: '字', [k]: '赤' })]),
  [shape({ type: 'number', x: 1, y: 1, color: 'none' })], [change('old', { width: 0 })], [change('old', { opacity: 99 })], [change('arr', { rotation: 9 })], [change('num', { rotation: 9 })], [change('old', { rotation: 9999 })],
  [{ op: 'editImage', imageId: 'a#0', crop: 5 }], [{ op: 'editImage', imageId: 'a#0', crop: { x: 99.9, y: 1, w: 50, h: 5 } }], [{ op: 'editImage', imageId: 'a#0', mosaic: [5] }], [{ op: 'editImage', imageId: 'a#0', mosaic: 5 }],
  [{ op: 'editImage', imageId: 'a#0', remove: 5 }], [{ op: 'editImage', imageId: 'a#0', remove: ['zz'] }], [{ op: 'editImage', imageId: 'a#0', update: 5 }], [change('zz', {})], [{ op: 'editImage', imageId: 'a#0', add: 5 }], [shape({ type: 'number', x: 1, y: 1 })],
  [{ op: 'addImage', stepId: 'zz' }], [{ op: 'addImage', stepId: 'a', path: 'C:\\x.png' }], [{ op: 'addImage', stepId: 'a' }], [{ op: 'addImage', stepId: 'a', data: 'x' }], [{ op: 'addImage', stepId: 'a', attachment: 0 }],
  ...['resetChecks', 'clearCompleted', 'addSection'].map((op) => [{ op, checklistId: 'zz' }]), [{ op: 'addSection', title: 5 }], [{ op: 'addSection', title: 'x', afterSectionId: 'zz' }],
  [{ op: 'renameSection', sectionId: 'zz', title: 'x' }], [{ op: 'renameSection', sectionId: 's1', title: 5 }], [{ op: 'moveSection', sectionId: 'zz' }], [{ op: 'moveSection', sectionId: 's2', afterSectionId: 'zz' }],
  [{ op: 'deleteSection', sectionId: 'zz' }], [{ op: 'deleteSection', sectionId: 's1' }], [[{ op: 'deleteSection', sectionId: 's2' }, { op: 'deleteStep', stepId: 'a' }, { op: 'deleteStep', stepId: 'b' }, { op: 'deleteSection', sectionId: 's1' }]],
  [make({ title: '' })], [make({ category: 5 })], [make({ sections: [{ title: 'x', steps: [{ time: 'zz' }] }] })], [make({ cover: { enabled: 'x' } })],
  [{ op: 'duplicateChecklist', checklistId: 'zz' }], [{ op: 'duplicateChecklist', checklistId: 'c1', title: ' ' }],
  [{ op: 'deleteChecklist' }], [{ op: 'deleteChecklist', checklistId: 'zz' }], [{ op: 'updateChecklist', checklistId: 'zz', title: 'x' }], [{ op: 'updateChecklist' }], [{ op: 'updateChecklist', title: 5 }], [{ op: 'updateChecklist', title: ' ' }],
  [cover({ checklistId: 'zz' })], [cover({ checklistId: 'c2', title: 'x' })], [cover({ title: 5 })], [cover({ enabled: 'x' })], [cover({ includeToc: 'x' })], [cover({ preset: 'zz' })], [cover({ accent: 'red' })], [cover({ date: 'zz' })],
  [{ op: 'addRevision', checklistId: 'zz' }], [{ op: 'addRevision', checklistId: 'c2' }], [{ op: 'addRevision', version: 5 }], [{ op: 'addRevision', date: 'zz' }], [{ op: 'updateRevision', revisionId: 'zz' }],
  [{ op: 'deleteStep', stepId: 'a' }, { only: { steps: ['a'], ops: ['updateStep'] } }], [up({ stepId: 'b', note: 'x' }), { only: { steps: ['a'], ops: ['updateStep'] } }], [up({ note: 'x', text: 'y' }), { only: { ops: ['updateStep'], fields: ['text'] } }],
  [change('old', { color: '#ff0000' }), { only: { ops: ['editImage'], edits: ['update'], own: true } }], [{ op: 'editImage', imageId: 'a#0', clear: true }, { only: { ops: ['editImage'], edits: ['add'] } }],
  [up({ stepId: 'p', note: 'x' }), { lists: ['c1'] }], [{ op: 'copyImage', imageId: 'a#0', toStepId: 'p' }, { lists: ['c2'] }], [{ op: 'duplicateChecklist', checklistId: 'c1' }, { lists: ['c2'] }],
  [up({ note: 'x' }), guard((l) => { l[0].sections[0].items[0].note = '利'; })], [{ op: 'moveStep', stepId: 'a', sectionId: 's2' }, guard((l) => { l[0].sections[1].items.push(l[0].sections[0].items.shift()); })],
  [{ op: 'removeImage', imageId: 'a#0', keepStepId: 'b' }, guard((l) => { l[0].sections[0].items[1].note = '利'; })], [{ op: 'renameSection', sectionId: 's1', title: 'x' }, guard((l) => { l[0].sections[0].title = '利'; })],
  [{ op: 'updateChecklist', title: 'x' }, guard((l) => { l[0].title = '利'; })],
];

// ソースにある理由の文。${…} と、+ でつないだ所は、何でもよい所とする
function literalsIn(line) { // 文字列と `…${…}…`（入れ子も含む）。変わる所は \0 にする
  const out = [];
  const read = (i) => { // line[i] の引用符から始まる文字列を読む
    const q = line[i];
    let text = '';
    for (i++; i < line.length && line[i] !== q; i++) {
      if (line[i] === '\\') { text += line[++i]; continue; }
      if (q !== '`' || line[i] !== '$' || line[i + 1] !== '{') { text += line[i]; continue; }
      text += '\0';
      let depth = 1;
      for (i += 2; i < line.length; i++) {
        if (line[i] === '`' || line[i] === "'") { i = read(i); continue; }
        if (line[i] === '{') depth++;
        if (line[i] === '}' && !--depth) break;
      }
    }
    out.push(text);
    return i;
  };
  for (let i = 0; i < line.length; i++) if (line[i] === "'" || line[i] === '`') i = read(i);
  return out;
}
function reasonsInSource() {
  const src = fs.readFileSync(path.join(ROOT, 'checklist-ops.js'), 'utf8');
  const part = src.slice(src.indexOf('  const NO_TODO_CAUTION'), src.indexOf('  // ---- Claude に送った後の編集の検出'));
  const lines = part.split('\n').filter((l) => !/^\s*\/\/|part は/.test(l) && /reject(?:ed\.push)?\(|error: |NO_TODO_CAUTION = |throw new Error|return [`'[]/.test(l));
  return [...new Set(lines.flatMap(literalsIn).filter((s) => /(?:ません|ください|超えています|でした|空です|すぎます|だけです|までです|だけにあります|操作です|手順です)(?:（[^）]*）?|。?)?$/.test(s)))];
}
const asRegExp = (s) => new RegExp(s.split('\0').map((x) => x.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('[^]*'));
// 画面に出てもよい英字。画像の形式と、製品の名前だけ
const WORDS = /Claude|ToDo|Word|PNG|JPEG|GIF|WebP|BMP/g;
const names = (text) => text.replace(WORDS, '').replace(/所要時間「zz」|日付「zz」/g, '').match(/[A-Za-z_#{}]+/g);

test('受け付けなかった理由: すべての操作のすべての理由を、画面では日本語で書き、英語の操作名・ID・項目名を出さない', () => {
  const raw = CASES.flatMap(([ops, opts]) => { const r = run(Array.isArray(ops) ? ops : [ops], opts); assert.ok(r.length, `断る操作 ${JSON.stringify(ops).slice(0, 200)}`); return r; }).concat(UNREACHABLE);
  const reasons = reasonsInSource();
  assert.ok(reasons.length >= 80, `取り出した理由 ${reasons.length}`);
  assert.deepEqual(reasons.filter((s) => !raw.some((r) => asRegExp(s).test(r))), [], 'この試験で起こしていない理由');
  if (process.env.SHOW) console.log([...new Set(raw)].map((r) => `${r.slice(0, 160)}\n    → ${Text.rejection(r)}`).join('\n'));
  for (const r of raw) {
    const s = Text.rejection(r);
    assert.equal(names(s), null, `${r} → ${s}`);
    assert.doesNotMatch(s, /件目（|undefined|null|編集: .*編集:/, s);
  }
});

test('受け付けなかった理由: すべての操作の名前を日本語で書く。手順の名前にある英字と、画像を描けなかった理由は残す', () => {
  const src = fs.readFileSync(path.join(ROOT, 'checklist-ops.js'), 'utf8');
  const ops = [...src.slice(src.indexOf('function applyOperations')).matchAll(/^ {8}case '(\w+)'/gm)].map((m) => m[1]);
  assert.ok(ops.length >= 24, `操作の数 ${ops.length}`);
  for (const op of ops) assert.doesNotMatch(Text.rejection(`1 件目（${op}）: 題が空です`), /^編集:|[a-z]/, op);
  assert.equal(Text.rejection('3 件目（updateStep）: 手順「zz」が見つかりません'), '手順の変更: 対象の手順が見つかりませんでした');
  assert.equal(Text.rejection('1 件目（constructor）: 「constructor」という操作はありません'), '編集: アプリにない操作です');
  const kept = '手順 2「fontSize は 8 にする」は、Claude に送った後に編集されたため、変更しませんでした';
  assert.equal(Text.rejection(`2 件目（updateStep）: ${kept}`), `手順の変更: ${kept}`);
  assert.equal(Text.rejection('手順 2「x」のメモを変更: Claude に送った後に編集されたため、反映しませんでした。'), '手順 2「x」のメモを変更: Claude に送った後に編集されたため、反映しませんでした。');
  assert.equal(Text.rejection('画像「a#0」を編集できませんでした: 画像を読み込めませんでした'), '画像の編集: 画像を読み込めませんでした');
  assert.equal(Text.rejection('画像を追加できませんでした: Failed to fetch'), '画像の追加: 画像を追加できませんでした');
});

// 図・合成・まとめて編集・案を比べる指示で、画面に出る文（checklist-ops.js の外にある理由）
test('画面の文: 図・合成・まとめて編集・案の比較・範囲の文に、英語の操作名と「プログラム」を出さない', () => {
  const src = (n) => require(path.join(ROOT, 'artifact', 'src', n));
  const Plans = src('claude-plans.js');
  const Make = src('claude-flow-make.js');
  const Protocol = src('claude-protocol.js');
  const Range = src('claude-range.js');
  const said = [];
  const say = (s) => { said.push(s); return s; };
  // 案の中で使えない操作
  const planned = (c) => { const why = Plans.check(c); return why && Text.rejection(`編集案の一部を作れませんでした: plan: ${why}`); };
  const plan = (op) => planned({ place: 'p1', plan: 1, title: '案', operations: [{ op }] });
  assert.equal(say(plan('run')), '編集案の一部を作れませんでした: まとめて編集は、案を比べる指示では使えません');
  for (const op of ['look', 'ask', 'plan', 'cannot']) { assert.ok(plan(op), op); say(plan(op)); }
  for (const c of [{}, { place: 'p' }, { place: 'p', plan: 1 }, { place: 'p', plan: 1, title: 'x' }]) say(planned(c));
  // できなかった事
  for (const kind of ['figure', 'compose', 'run']) for (const why of Object.keys(Make.WHY)) for (const fix of [false, true]) for (const maybe of [false, true]) Make.missedTexts([{ kind, title: '題', fix, why, maybe }]).forEach(say);
  // 使えない働き
  for (const name of ['look', 'editImage', 'run', 'figure', 'compose', 'plan']) for (const more of [{}, { part: true }, { none: true }]) say(Protocol.unavailable(name, { ok: false, reason: 'unsupported' }, more));
  assert.equal(Protocol.unavailable('run', { ok: false, reason: 'range' }), '', '範囲の指示で使えない理由は、できなかった事の文に書く');
  // 選んだ範囲の理由と、操作の名前
  for (const why of Object.values(Range.TEXT).filter((x) => typeof x === 'string')) for (const op of ['figure', 'compose', 'removeImage', 'editImage', 'replaceRange']) say(Text.rejection(`1 件目（${op}）: ${why}`));
  assert.equal(Text.rejection(`1 件目（compose）: ${Range.TEXT.beside}`), '画像の合成: 合成した画像は、選んだ画像のすぐ後ろにだけ追加できます');
  assert.ok(said.length > 100);
  for (const s of said) { assert.equal(names(s), null, s); assert.doesNotMatch(s, /プログラム|\{V\}|undefined/, s); }
});

test('変更の一覧: 図形で使えない項目は、画面の言葉で書く', () => {
  const r = Ops.applyOperations({ checklists: lists() }, [change('num', { n: 3, w: 5, h: 5, zz: 1 })], { checklistId: 'c1', newId: () => 'n', today: '2026-12-23', now: 2 });
  assert.match(r.changes[0].label, /使えない項目は反映していません: 番号の w・h・zz/, 'Claude と MCP連携へ返す文は変えない');
  const say = (o) => Ops.reasonText({ labels: [r.changes[0].parts], tail: '', numbers: { before: [], after: [new Map([['a', 1]])] } }, { say: Changes.sayWith(() => '', o) });
  assert.equal(say(), '手順 1「手順甲」の画像を編集（図形 1 つを変更。使えない項目は反映していません: 番号の幅・高さ・ほかの項目）');
  assert.match(say({ forClaude: true }), /反映していません: 番号の w・h・zz）$/, '修正指示で Claude へ送る文は、英語の名前のまま');
  const name = '使えない項目は反映していません: 矢印の x・foo（updateStep）';
  assert.equal(Text.rejection(`手順 1「${name}」のメモを変更: 反映しませんでした。`), `手順 1「${name}」のメモを変更: 反映しませんでした。`, '利用者が書いた手順の名前は書き換えない');
});

test('知らない名前: constructor・toString・__proto__ などの操作名・図形の種類・項目名・ID でも、誤りで止まらずに断り、ほかの変更は反映する', () => {
  const bad = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', '__defineGetter__'];
  const full = (ops, opts) => Ops.applyOperations({ checklists: lists() }, [].concat(ops), Object.assign({ checklistId: 'c1', newId: () => 'n', today: '2026-12-23', now: 2 }, opts));
  const own = (key, value) => JSON.parse(`{${JSON.stringify(key)}:${JSON.stringify(value)}}`); // __proto__ も、項目として持たせる
  for (const name of bad) {
    const cases = {
      操作名: { op: name, stepId: 'a' },
      図形の種類: shape(Object.assign({ type: name }, box)),
      図形の項目: { op: 'editImage', imageId: 'a#0', update: [Object.assign(own(name, 1), { id: 'old', x: 9 })] },
      手順の項目: Object.assign(own(name, 1), { op: 'updateStep', stepId: 'a' }),
      ID: { op: 'deleteStep', stepId: name },
      フェーズの位置: { op: 'moveSection', sectionId: 's1', afterSectionId: name },
      表紙のデザイン: cover({ preset: name }),
      読めないID: { op: 'deleteStep', stepId: own(name, 1) },
    };
    for (const [what, op] of Object.entries(cases)) for (const opts of [{}, { only: { ops: ['updateStep', 'editImage'], steps: ['a'] } }, guard(() => {})]) {
      const r = full([op, up({ note: '新しいメモ' })], opts);
      assert.equal(r.state.checklists[0].sections[0].items[0].note, '新しいメモ', `${what} ${name}`);
      for (const x of r.rejected) assert.doesNotMatch(Text.rejection(x), /is not a function|undefined|native code/, `${what} ${name}`);
      if (what === '操作名' && !opts.only) assert.deepEqual(r.rejected.map((x) => Text.rejection(x)), ['編集: アプリにない操作です']);
      if (what === '図形の種類' && !opts.only) assert.deepEqual(r.rejected.map((x) => Text.rejection(x)), ['画像の編集: アプリにない種類の図形です']);
    }
    const item = full({ op: 'editImage', imageId: 'a#0', update: [Object.assign(own(name, 1), { id: 'old', x: 9 })] }).changes[0];
    assert.match(item.label, new RegExp(`使えない項目は反映していません: 四角の ${name}`), name);
  }
});

// 選んだ範囲（claude-range.js と、index.html の rangeTools）と、編集案（claude-plans.js）で加えた理由
const between = (file, from, to) => { const src = fs.readFileSync(path.join(ROOT, file), 'utf8'); const [a, b] = [src.indexOf(from), src.indexOf(to)]; assert.ok(a >= 0 && b > a, `${file} の ${from}`); return src.slice(a, b).split('\n').filter((l) => !/^\s*\/\//.test(l)); };
const sayings = (lines, pick) => [...new Set(lines.filter((l) => pick.test(l)).flatMap(literalsIn).filter((s) => /[ぁ-ん]/.test(s) && /(?:ません|ください|超えています|でした|ません。|ください。|外の変更のため、反映しませんでした)$/.test(s.replace(/\0/g, ''))))];
test('受け付けなかった理由: 選んだ範囲の理由も、画面では日本語で書く', async (t) => {
  const fake = fakeClaude();
  const app = bootArtifact(fake);
  t.after(() => app.close());
  await app.api();
  const tools = app.window.__clmApp.rangeTools;
  const boxes = (item, i, op) => Object.fromEntries(['add', 'update', 'remove', 'mosaic'].map((k) => [k, (op[k] || []).map(() => [{ x: 0, y: 0, w: 100, h: 100 }])])); // どの図形も、囲んだ範囲から出る
  const F = '<p>前</p><p>氏名<u>　　</u></p>';
  const TB = '<table class="rb-table"><tbody><tr><td>甲</td><td>乙</td></tr></tbody></table>';
  const BODY = `${F}${TB}`;
  const raw = [];
  const run2 = async (ops, picks, use = boxes, change2 = () => {}, body = BODY) => {
    const all = lists();
    const it = all[0].sections[0].items[0];
    Object.assign(it, { body, note: 'メモの文' });
    const ranges = picks.map((p, i) => {
      if (p === 'image') return { id: `r${i + 1}`, kind: 'image', checklistId: 'c1', stepId: 'a', index: 0, rect: { x: 40, y: 40, w: 5, h: 5 }, src: 'p1', full: null, edit: JSON.stringify(edit), images: ['p1'] };
      const field = p === 'メモ' ? 'note' : 'body';
      const text = field === 'body' ? tools.text(body) : it.note;
      return { id: `r${i + 1}`, kind: 'text', checklistId: 'c1', stepId: 'a', field, start: text.indexOf(p), end: text.indexOf(p) + p.length, quote: p, value: it[field] };
    });
    change2(it);
    const r = await Range.guard(Object.assign({}, tools, { boxes: use })).cut(ops, ranges, all);
    assert.ok(r.rejected.length, JSON.stringify(ops));
    raw.push(...r.rejected);
  };
  const put = (more, range = 'r1') => Object.assign({ op: 'replaceRange', range }, more);
  const image = (more) => Object.assign({ op: 'editImage', imageId: 'a#0' }, more);
  await run2([put({ text: 'x' }, 'r9')], ['前']);
  await run2([put({ text: 'x' })], ['image']);
  await run2([put({})], ['前']);
  await run2([put({ html: 'x' })], ['メモ']);
  await run2([put({ text: '前' })], ['前']);
  await run2([put({ text: '' }), put({ text: '' }, 'r2'), up({ body: '<p>x</p>' })], ['前', '甲']);
  await run2([put({ text: 'x' })], ['前'], boxes, (it) => { it.body = '<p>違う</p>'; });
  await run2([null, { op: 'deleteStep', stepId: 'a' }, up({ body: '' })], ['前']);
  await run2([up({ body: BODY.replace('前', '後') })], ['前', '氏名']);
  await run2([up({ note: 'メモの紙' })], ['メモ', 'メモ']);
  await run2([put({ html: '<br>' })], ['前']);
  await run2([put({ html: '<svg><text>x</text></svg>' }), up({ body: BODY.replace('前', '<img src="x">') })], ['前']);
  assert.equal(Text.rejection(raw.at(-1)), '手順の変更: 画像や図は、本文に入れられません');
  await run2([put({ html: '<p>x</p>' })], ['氏']);
  await run2([put({ html: '<p>x</p>' })], ['前\n氏']);
  await run2([put({ text: 'x' })], ['甲\n乙']);
  await run2([put({ html: TB })], ['甲']);
  await run2([put({ html: '<p>名前</p>' })], ['氏名']);
  await run2([up({ body: BODY.replace('<u>　　</u>', '') })], ['氏名　　'], boxes);
  await run2([put({ text: '' })], ['氏名']);
  await run2([put({ text: '氏名\n前' })], ['前\n氏名'], boxes, undefined, '前<br>氏名<u>　　</u>');
  await run2([image({ clear: true }), image({ crop: box }), image({ add: [box], update: [box], remove: ['x'], mosaic: [box] })], ['image']);
  await run2([image({ add: [box] })], ['image'], () => { throw new Error('Failed to fetch'); });
  raw.push(Range.TEXT.sameField); // 操作を断る時ではなく、範囲の一覧と、反映の直前の確かめで使う
  const src = sayings(between('artifact/src/claude-range.js', '  const TEXT = {', '  const FIELD_LABEL'), /: '/).filter((s) => !/^範囲が見つかりません$/.test(s))
    .concat(sayings(between('artifact/src/claude-range.js', '    function replaceRange(', '  // ---- 反映の直前の確かめ'), /return [`']|why\.|refuse\(|drop = |mosaic: '/), sayings(between('index.html', '    function replaceBodyRange(', '    function sameOutsideRange('), /error: /));
  assert.ok(src.length >= 18, `取り出した理由 ${src.length}`);
  const never = [/^範囲の文字が見つかりません$/]; // 先に別の理由で断るため、起こせない。日本語だけの文
  assert.deepEqual(src.filter((s) => !never.some((n) => n.test(s)) && !raw.some((r) => asRegExp(s.replace(/^図形 # つ|^モザイク # か所/, '')).test(r))), [], 'この試験で起こしていない理由');
  if (process.env.SHOW) console.log([...new Set(raw)].map((r) => `${r.slice(0, 160)}\n    → ${Text.rejection(r)}`).join('\n'));
  for (const r of raw) {
    const s = Text.rejection(r);
    assert.equal(names(s), null, `${r} → ${s}`);
    assert.doesNotMatch(s, /件目（|undefined|null|の編集: 画像の編集:/, s);
  }
});

test('受け付けなかった理由: 編集案の理由も、画面では日本語で書く。Claude の付けた案の題は変えない', () => {
  const plan = (more) => Object.assign({ place: 'p1', plan: 1, title: '案', operations: [{ op: 'updateStep' }] }, more);
  const wrong = [plan({ place: '' }), plan({ plan: 9 }), plan({ title: '' }), plan({ operations: [] }), ...['look', 'ask', 'run', 'plan', 'cannot'].map((op) => plan({ operations: [{ op }] }))].map((c) => `plan: ${Plans.check(c)}`);
  const src = sayings(between('artifact/src/claude-plans.js', '  function check(c) {', '  // ---- 2 つの案を合わせる'), /return/).concat(sayings(between('artifact/src/claude-plans.js', '      async add(', '      places() {'), /const text = /).filter((s) => s.startsWith('場所が')));
  const all = wrong.concat('場所が 8 か所を超えています。手順書の全体を 1 つの place にして、書き直してください');
  assert.deepEqual(src.filter((s) => !all.some((r) => asRegExp(s.replace(/（[^）]*）/, '')).test(r) || asRegExp(s).test(r))), []);
  for (const r of all.flatMap((x) => [x, `編集案の一部を作れませんでした: ${x}`])) {
    const s = Text.rejection(r);
    assert.equal(names(s), null, `${r} → ${s}`);
  }
  assert.equal(Text.rejection('編集案の一部を作れませんでした: 案「short な案」は使えません: 1 件目（updateStep）: 手順「zz」が見つかりません、2 件目（replaceRange）: text（新しい文）がありません'),
    '編集案の一部を作れませんでした: 案「short な案」は使えません: \n・手順の変更: 対象の手順が見つかりませんでした\n・選んだ範囲の書き換え: 新しい文が書かれていません');
  assert.equal(Text.rejection('案「短く」は使えません: 今の内容から変わる所がありません'), '案「短く」は使えません: 今の内容から変わる所がありません');
  assert.equal(Text.rejection('案「図」は使えません: 1 件目（editImage）: 画像「a#0」を編集できませんでした: Failed to fetch'), '案「図」は使えません: 画像の編集: 画像を編集できませんでした');
});
