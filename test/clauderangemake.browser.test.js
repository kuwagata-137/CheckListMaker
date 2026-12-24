'use strict';
// 範囲を選んだ指示で、図・合成・まとめて編集が断られるか作れなかった時の扱い（docs/design-ai-editing.md 6 章・9 章）。
// 偽の Claude の返事を、本物の隔離・図・合成の部品と、本物の下書きで処理する。SHOT_DIR=フォルダ を付けると、画面を保存する
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');
const { row, DONE } = require('./panel-browser');
const { start } = require('./range-browser');
const { rng } = require('./fake-random');

const browserTest = browserPage(test, []);
const put = (text) => ({ op: 'replaceRange', range: 'r1', text });
const caution = { op: 'updateStep', stepId: 'a', caution: '移した文' };
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="400" height="200"><rect x="20" y="40" width="360" height="120" fill="#ffffff" stroke="#333333"/><text x="200" y="110" font-size="32" text-anchor="middle" fill="#111111">申請</text></svg>';
const figure = (more) => Object.assign({ op: 'figure', title: '流れ', svg: SVG }, more);
const compose = (more) => Object.assign({ op: 'compose', kind: 'pad', image: 'a#0', right: 20 }, more);
const run = (title, code) => ({ op: 'run', title, code });
const erase = { op: 'replaceRange', range: 'r1', text: '' };
const SENTENCE = '金額は片道ではなく、払った合計を入れる。';
const REST = '<p>往復の時はチェックを付ける。</p>';
const CIRCLE = { x: 40, y: 40, w: 40, h: 40 };
const NEEDS = '範囲の外の変更が必要な指示です。「対象」を「この手順書」に変えて送ってください。';
const ONLY = 'この変更だけを反映する';
const sentence = (t) => t.pick('.rb-body', '金額は', '入れる。');
const wait = (t, n) => t.page.waitForFunction((k) => document.querySelectorAll('.cp-entry').length === k && document.querySelector('.cp-status').hidden, n);
const shot = (t, name) => (process.env.SHOT_DIR ? t.page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }) : null);
const cardText = (t) => t.run(() => [...document.querySelectorAll('.cc-approval p')].map((p) => p.textContent));
const buttons = (t, root) => t.run((q) => [...[...document.querySelectorAll(q)].pop().querySelectorAll('button')].map((b) => b.textContent), root);
async function begin(s, { image = true } = {}) {
  const t = await start(s);
  const before = (await t.state()).json;
  await sentence(t);
  if (image) await t.circle('a', 0, CIRCLE);
  return { t, before };
}

browserTest('図・合成・まとめて編集の断り: 途中で切れた前の返事の変更と、作った画像・まとめて編集の結果も取り消し、書き直させる', async (s) => {
  const { t, before } = await begin(s);
  await t.order('この文を図にして', row(erase, compose()), row(run('言い換え', 'return [{ op: "replaceRange", range: "r1", text: "合計を書く。" }];')), row(figure({ stepId: 'a' }), DONE), row({ done: true, summary: '' }));
  await wait(t, 1);
  const text = await t.last();
  assert.ok(text.includes(NEEDS) && text.includes('反映していない、範囲の外の変更: 手順 1「申請する」の図の作成'), text);
  assert.equal((await t.state()).json, before);
  const { prompt } = (await t.sent())[3];
  assert.match(prompt, /まだ何も適用していません/);
  assert.doesNotMatch(prompt, /# 実行したプログラム|前の返事で、次の変更を適用しました/, '取り消した変更を、入っていると書かない');
  assert.ok(prompt.includes('払った合計'));
  await t.page.close();
  assert.deepEqual(s.errors, []);
});

browserTest('まとめて編集の断り: 書いた操作と同じに、1 回だけ書き直させ、断った場所を終わりまで残す', async (s) => {
  const out = run('移す', 'return [{ op: "replaceRange", range: "r1", text: "" }, { op: "updateStep", stepId: "a", caution: "移した文" }];');
  for (const [name, second, end] of [['もう一度含む', row(out, DONE), 'none'], ['消すだけ', row(erase, DONE), 'ask'], ['新しい文', row(put('合計を書く。'), DONE), 'apply']]) {
    const { t, before } = await begin(s);
    await t.order('この文を、注意の欄に移して', row(out, DONE), second);
    if (end === 'ask') {
      await t.card('.cc-approval');
      assert.deepEqual((await cardText(t)).slice(0, 2), [`選んだ文「${SENTENCE}」が消えます。`, '反映しない変更: 手順 1「申請する」の注意（選んだ範囲の外）'], name);
      assert.ok((await buttons(t, '.cc-approval')).includes('対象を「この手順書」に変えて依頼'));
      await shot(t, 'run-loss-card');
      await t.press('反映しない', '.cc-approval');
    }
    await wait(t, 1);
    const text = await t.last();
    if (end !== 'apply') assert.equal((await t.state()).json, before, name);
    if (end !== 'ask') assert.ok(text.includes('反映していない、範囲の外の変更: 手順 1「申請する」の注意'), `${name}: ${text}`);
    if (end === 'none') assert.ok(text.includes(NEEDS));
    if (end === 'apply') assert.equal((await t.step('a')).body, `${REST}<p>合計を書く。</p>`);
    assert.equal((await t.sent()).length, 2, name);
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

browserTest('作れなかった図・合成・まとめて編集があり、選んだ文が消えるだけの時は、反映の前に確かめる', async (s) => {
  const bad = [['図', figure({ imageId: 'a#0' }), '手順 1「申請する」の図の変更「流れ」（指定した画像は Claude が作った図ではないため、指示で直せません）'],
    ['合成', compose({ right: 0 }), '手順 1「申請する」の画像の合成（並べ方か、拡大する範囲の指定に誤りがあるため、作れませんでした）'], ['まとめて編集', run('計算', 'return nai;'), 'まとめて編集「計算」（計算に誤りがありました）'],
    ['変更のないまとめて編集', run('計算', 'return [];'), 'まとめて編集「計算」（変更する所が見つかりませんでした）']];
  for (const [name, op, why] of bad) {
    const { t, before } = await begin(s);
    await t.order('この文を消して、画像に入れて', ...Array(3).fill(row(op, DONE)).map((x, i) => (i ? x : row(erase, op, DONE))));
    await t.card('.cc-approval');
    assert.deepEqual((await cardText(t)).slice(0, 2), [`選んだ文「${SENTENCE}」が消えます。`, `反映しない変更: ${why}`], name);
    assert.deepEqual((await buttons(t, '.cc-approval')).filter((x) => !/変更を表示/.test(x)), [ONLY, '反映しない'], name);
    assert.equal((await t.state()).json, before);
    await t.press(ONLY, '.cc-approval');
    await wait(t, 1);
    assert.equal((await t.step('a')).body, REST);
    if (!name.includes('ない')) assert.match(await t.last(), /直していません|追加していません|まとめて編集できませんでした/, name);
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

browserTest('作れなかった物を後の返事で作り直した時は、確かめずに反映する', async (s) => {
  const good = run('計算', 'return [{ op: "replaceRange", range: "r1", text: "" }];');
  const oks = row({ image: 'a#1', ok: true }, { done: true });
  for (const [name, replies, body, images] of [
    ['合成の誤りを直す', [row(erase, compose({ right: 0 })), row(compose(), DONE), oks], REST, 2],
    ['合成の場所を直す', [row(compose({ stepId: 'b' }), DONE), row(erase, compose(), DONE), oks], REST, 2],
    ['まとめて編集の誤りを直す', [row(run('計算', 'return nai;')), row(good), row(DONE)], REST, 1],
    ['同じまとめて編集を、上限まで繰り返す', Array(5).fill(row(good, good, DONE)), REST, 1],
  ]) {
    const { t } = await begin(s);
    await t.order('この文を消して、画像の右を広げて', ...replies);
    await wait(t, 1);
    assert.equal((await t.step('a')).body, body, name);
    assert.equal((await t.step('a')).images.length, images, name);
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

// 画像を作る関数が例外を投げた時と、中身のない画像を返した時（canvas が大きすぎる時など）
const BREAKS = {
  例外: () => { HTMLCanvasElement.prototype.toDataURL = () => { throw new Error('描画の失敗'); }; HTMLCanvasElement.prototype.toBlob = (f) => f(null); },
  空の画像: () => { HTMLCanvasElement.prototype.toDataURL = () => 'data:,'; HTMLCanvasElement.prototype.toBlob = (f) => f(null); },
  中身のない画像: () => { HTMLCanvasElement.prototype.toDataURL = (type) => `data:${type};base64,`; HTMLCanvasElement.prototype.toBlob = (f) => f(null); },
  '縮める時だけ空の画像': () => { const real = HTMLCanvasElement.prototype.toDataURL; let n = 0; HTMLCanvasElement.prototype.toDataURL = function (...a) { n += 1; return n === 1 ? real.apply(this, a) : 'data:,'; }; },
};
browserTest('画像を描けないか、空の画像になった時は、反映していない操作として確かめ、手順の画像を空にしない。待たせたままにしない', async (s) => {
  for (const [how, breaking] of Object.entries(BREAKS)) {
    for (const [kind, op, missed] of [['編集', { op: 'editImage', imageId: 'a#0', add: [{ type: 'text', x: 50, y: 50, text: '合計' }] }, '手順 1「申請する」の画像の編集'], ['合成', compose(), '画像の合成'], ['図', figure({ imageId: 'a#0' }), '図の変更']]) {
      const { t, before } = await begin(s);
      await t.run(breaking);
      await t.order('この文を、画像に書いて消して', ...Array(4).fill(row(erase, op, DONE)));
      await t.card('.cc-approval');
      const text = (await cardText(t)).join('\n');
      assert.ok(text.includes(`選んだ文「${SENTENCE}」が消えます。`) && text.includes('反映しない変更: ') && text.includes(missed), `${how} ${kind}: ${text}`);
      assert.equal((await t.state()).json, before, `${how} ${kind}`);
      await t.press(ONLY, '.cc-approval');
      await wait(t, 1);
      const a = await t.step('a');
      assert.equal(a.body, REST);
      assert.deepEqual([a.images, a.imagesFull], [JSON.parse(before)[0].sections[0].items[0].images, JSON.parse(before)[0].sections[0].items[0].imagesFull], `${how} ${kind}: 画像は元のまま`);
      assert.ok(await t.run(() => document.querySelector('.cp-status').hidden));
      await t.page.close();
    }
  }
  // 画像を取り込む・縮める関数も、失敗として終える
  const { t } = await begin(s, { image: false });
  const got = await t.run(async () => {
    const A = window.__test__;
    const url = Object.assign(document.createElement('canvas'), { width: 3000, height: 20 }).toDataURL('image/png');
    const real = HTMLCanvasElement.prototype.toDataURL;
    const out = [];
    for (const f of [() => { throw new Error('描画の失敗'); }, () => 'data:,', () => '']) {
      HTMLCanvasElement.prototype.toDataURL = f;
      out.push(await Promise.race([A.storeImagePair(url).then(() => '保存した', () => '失敗'), new Promise((r) => setTimeout(() => r('終わらない'), 2000))]));
    }
    HTMLCanvasElement.prototype.toDataURL = real;
    out.push(await A.storeImagePair('data:,').then(() => '保存した', () => '失敗'));
    return out;
  });
  assert.deepEqual(got, ['失敗', '失敗', '失敗', '失敗']);
  await t.page.close();
  assert.deepEqual(s.errors, []);
});

// 返事の並びを無作為に作る。断られるか作れない物があるのに、知らせずに選んだ文が消える並びと、画像が消える並びがないことを確かめる
const PARTS = {
  消: erase, 直: put('電車とバスの金額を書く。'), 外: caution, 不可: { op: 'cannot', request: '移す', reason: '書けないため', alternative: '', outside: true },
  図外: figure({ stepId: 'a' }), 図誤: figure({ imageId: 'a#0' }), 図他: figure({ imageId: 'b#0' }),
  合: compose(), 合外: compose({ stepId: 'b' }), 合誤: compose({ right: 0 }),
  計消: run('消す', 'return [{ op: "replaceRange", range: "r1", text: "" }];'), 計直: run('直す', 'return [{ op: "replaceRange", range: "r1", text: "合計を書く。" }];'),
  計外: run('外へ書く', 'return [{ op: "replaceRange", range: "r1", text: "" }, { op: "updateStep", stepId: "b", note: "移した文" }];'), 計誤: run('誤り', 'return nai;'), 計図: run('画像を消す', 'return [{ op: "removeImage", imageId: "a#0" }];'),
  画消: { op: 'removeImage', imageId: 'a#0' }, 作消: { op: 'removeImage', imageId: 'a#1' }, 完: DONE,
};
const KINDS = ['消 図外 完', '消 合外 完', '計外 完', '消 計誤', '消 図誤 完', '消 合誤 完', '消 合 完', '計消', '計直', '消', '消 完', '直 完', '図外 完', '図他 完', '合外', '計誤', '合', '合 作消 完', '画消 完', '計図', '消 画消 完', '消 外 計消', '不可 完', '消 不可 完', '合 計外 完', '図外 計消 完', '完', '読'].map((x) => x.split(' '));
const SIGNS = ['外', '不可', '図外', '図誤', '図他', '計外', '計誤', '計図', '画消'];
const RUNS = 240;
const LOTS = 4;
for (let part = 0; part < LOTS; part++) {
  const [from, to] = [part * RUNS / LOTS + 1, (part + 1) * RUNS / LOTS];
  browserTest(`図・合成・まとめて編集: 無作為な並び ${from}〜${to}。知らせずに、選んだ文と画像を消さない`, async (s) => {
    let cards = 0;
    let erased = 0;
    for (let seed = from; seed <= to; seed++) {
      const pick = rng(seed * 211 + 17);
      const kinds = Array.from({ length: 4 }, () => KINDS[pick(KINDS.length)]);
      const all = kinds.concat(Array.from({ length: 20 }, () => kinds[3]));
      const image = seed % 3 > 0; // 3 回に 1 回は、文章だけの範囲
      const { t, before } = await begin(s, { image });
      const others = async () => JSON.stringify([await t.step('b'), await t.step('c'), await t.step('d')]);
      const [was, rest] = [await t.step('a'), await others()];
      await t.order('この文を図にして', ...all.map((k) => (k[0] === '読' ? '読めない返事' : row(...k.map((x) => PARTS[x])))));
      const asked = await t.page.evaluate(async () => {
        let n = 0;
        for (let i = 0; i < 1500 && !document.querySelector('.cp-status').hidden; i++) {
          const no = [...document.querySelectorAll('.cc-approval button')].find((b) => b.textContent === '反映しない');
          if (no) n += 1;
          const b = no || [...document.querySelectorAll('.cc-card button, .cc-limit button')].find((x) => /できた所までを反映する/.test(x.textContent));
          if (b) b.click();
          await new Promise((done) => setTimeout(done, 20));
        }
        return n;
      });
      cards += asked ? 1 : 0;
      const name = `種 ${seed}${image ? '' : '（文章だけ）'}（${kinds.map((k) => k.join('')).join(' → ')}）`;
      assert.ok(await t.run(() => document.querySelector('.cp-status').hidden), `${name}: 終わらない`);
      const used = (await t.sent()).map((x, i) => (/# 選んだ範囲/.test(x.prompt) ? all[i] : [])).flat(); // 結果の確認への返事は、編集に使わない
      const a = await t.step('a');
      const lacking = used.some((x) => SIGNS.includes(x)) || ['合誤', '合外'].some((x) => used.lastIndexOf(x) > used.lastIndexOf('合')) || (!image && used.some((x) => /^[図合計]/.test(x)));
      if (a.body === REST) { erased += 1; assert.ok(!lacking, `${name}: 知らせずに文が消えた`); }
      if (asked) assert.equal((await t.state()).json, before, name);
      assert.ok(a.images.length >= was.images.length && a.images[0] === was.images[0], `${name}: 画像が消えたか変わった`);
      assert.equal(await others(), rest, `${name}: 範囲の外が変わった`);
      assert.equal(a.caution, was.caution, `${name}: 範囲の外が変わった`);
      await t.page.close();
    }
    assert.ok(cards > 0 && erased > 0, `確認のカードが出る並び（${cards}）と、頼まれて消す並び（${erased}）も含む`);
    assert.deepEqual(s.errors, []);
  });
}

// ---- 断った物と、直した物の対応 ----
const rect = (imageId, x, y = 50) => ({ op: 'editImage', imageId, add: [{ type: 'rect', x, y, w: 10, h: 10 }] });
const OUT = '反映していない、範囲の外の変更: 手順 1「申請する」の';
// 手順 a の画像を 2 枚にする
const twoImages = (t) => t.run(() => window.__test__.store.commit((x) => { const [a, b] = x.checklists[0].sections[0].items; for (const k of ['images', 'imagesFull', 'imageEdits']) a[k] = a[k].concat(b[k]); }));
const AREA = { x: 40, y: 40, w: 30, h: 30 };
// 確かめる依頼には、見せた画像がすべて合っていると答える
const oks = (...ids) => row(...ids.map((image) => ({ image, ok: true })), { done: true });

browserTest('同じ手順の画像 2 枚で、1 枚だけを範囲の中に描き直した時は、もう 1 枚を断ったことを、画像の番号を付けて残す', async (s) => {
  for (const [name, second, checked, left] of [['1 枚目だけ', [rect('a#0', 50)], ['a#0'], '画像 2 の編集'], ['2 枚目だけ', [rect('a#1', 50)], ['a#1'], '画像 1 の編集'], ['両方', [rect('a#0', 50), rect('a#1', 50)], ['a#0', 'a#1'], '']]) {
    const t = await start(s);
    await twoImages(t);
    await t.circle('a', 0, AREA);
    await t.circle('a', 1, AREA);
    await t.order('枠を付けて', row(rect('a#0', 5), rect('a#1', 5), DONE), row(...second, DONE), oks(...checked));
    await wait(t, 1);
    const text = await t.last();
    assert.match(text, /Claude が 1 件を変更しました。/, name);
    if (left) assert.ok(text.includes(`${OUT}${left}直しました。`), `${name}: ${text}`); else assert.doesNotMatch(text, /範囲の外/, name);
    if (name === '1 枚目だけ') await shot(t, 'two-images');
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});

browserTest('同じ画像の 2 か所の範囲で、1 か所だけを描き直した時は、もう 1 か所を断ったことを残す', async (s) => {
  const t = await start(s);
  await t.circle('a', 0, { x: 5, y: 40, w: 25, h: 25 });
  await t.circle('a', 0, { x: 65, y: 40, w: 25, h: 25 });
  await t.order('枠を付けて', row(rect('a#0', 10, 80), rect('a#0', 70, 80), DONE), row(rect('a#0', 10, 45), DONE), oks('a#0'));
  await wait(t, 1);
  const text = await t.last();
  assert.ok(text.includes(`${OUT}画像 1 で囲んだ範囲 2 の編集直しました。`), text);
  assert.deepEqual(s.errors, []);
});

const TABLE = '<table><tbody><tr><td>氏名</td><td>山田</td></tr><tr><td>金額</td><td>百円</td></tr></tbody></table>';
const CELL = '「選んだ範囲の書き換え: 範囲が表の複数のセルにまたがっているため、セルに分けられない文は入れられません」';
const code = (text) => `return [{ op: "replaceRange", range: "r1", text: ${JSON.stringify(text)} }];`;
browserTest('まとめて編集: 受け付けなかった理由を、書いた操作の時と同じ文で表示する。同じ題で 2 回実行した時は、何回目が失敗したかを書き、同じプログラムの繰り返しは失敗と書かない', async (s) => {
  const good = run('一括', code('お名前\n山田\n料金\n百円'));
  const bad = run('一括', code('名前だけ'));
  const other = run('別の処理', code('名前だけ'));
  const END = row({ done: true, summary: '直しました。' });
  for (const [name, replies, want, not] of [
    ['直接', [row(put('名前だけ'), DONE), row(DONE)], CELL.slice(1, -1), /まとめて編集/],
    ['失敗だけ', [row(bad), row(bad), row(bad), END], `「一括」は、まとめて編集できませんでした。受け付けなかった操作の理由は、${CELL}です。条件を具体的に書いて、もう一度指示してください。`, /回目|まとめて編集しました/],
    ['成功の後に失敗', [row(good), row(bad), END], `「一括」は、1 回目の変更だけを反映しました。2 回目は、まとめて編集できませんでした。受け付けなかった操作の理由は、${CELL}です。`, /「一括」は、まとめて編集できませんでした/],
    ['失敗の後に成功', [row(bad), row(good), END], '1 件をまとめて編集しました（一括）。', /できませんでした/],
    ['同じプログラムの繰り返し', [row(good), row(good), END], '1 件をまとめて編集しました（一括）。', /できませんでした|回目/],
    ['題の違う処理が失敗', [row(good), row(other), END], '「別の処理」は、まとめて編集できませんでした。', /回目/],
  ]) {
    const t = await start(s);
    await t.set('a', { body: TABLE });
    await t.show('b');
    await t.show('a');
    await t.pick('.rb-body', '氏名', '百円');
    await t.circle('a', 0, CIRCLE);
    await t.order('表を直して', ...replies);
    await wait(t, 1);
    const text = await t.last();
    assert.ok(text.includes(want), `${name}: ${text}`);
    assert.doesNotMatch(text, not, `${name}: ${text}`);
    if (name === '成功の後に失敗') await shot(t, 'run-twice');
    await t.page.close();
  }
  assert.deepEqual(s.errors, []);
});
