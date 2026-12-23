'use strict';
// 入力中の欄の内容が変わっても、続けて打った字が元と同じ字の所へ入ることの試験（docs/spec-v1.3.0.md の「入力中の欄の描き直し」）。Chromium で本物のキーを送る
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./keyboard-harness');
const { wait } = H;

let started = null;
test.after(async () => { const s = started && await started; if (s && s.browser) await s.browser.close(); });
const withApp = (name, options, fn) => test(name, async (t) => {
  started = started || H.launch();
  const { browser, reason } = await started;
  if (!browser) { t.skip(reason); return; }
  const s = await H.openApp(browser, options);
  await s.app.evaluate(() => {
    const A = window.__clmApp;
    const K = window.K = {
      step: (id, st = A.store.state) => st.checklists.flatMap((c) => c.sections.flatMap((x) => x.items)).find((x) => x.id === id),
      field: (id, name) => document.querySelector(`#app .item[data-item="${id}"] ${name === 'body' ? '.rb-body' : `[data-action="edit-${name}"]`}`),
      set(id, name, value) { document.activeElement.blur(); A.store.commit((st) => { K.step(id, st)[name === 'item' ? 'text' : name] = value; }); A.showStep(A.currentChecklist().id, id); },
      // 欄の、mark の字の前（after: 後ろ）にカーソルを置く。to を渡すと、その字の後ろまでを選ぶ
      put(id, name, mark, after, to) {
        const el = K.field(id, name);
        el.focus();
        const find = (ch, end) => {
          if (el.value !== undefined) return [el, el.value.indexOf(ch) + (end ? ch.length : 0)];
          const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let n = w.nextNode(); n; n = w.nextNode()) { const i = n.data.indexOf(ch); if (i >= 0) return [n, i + (end ? ch.length : 0)]; }
          throw new Error(`字がない: ${ch}`);
        };
        const a = find(mark, after);
        const b = to ? find(to, true) : a;
        if (el.value !== undefined) el.setSelectionRange(a[1], b[1]); else getSelection().setBaseAndExtent(...a, ...b);
        window.node = el;
      },
      text(id, name) { const el = K.field(id, name); if (el.value !== undefined) return el.value; const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let t = ''; for (let n = w.nextNode(); n; n = w.nextNode()) t += n.data; return t; },
      kept: (id, name) => K.field(id, name) === window.node && document.activeElement === window.node,
      out: () => { window.blurs = 0; window.node.addEventListener('blur', () => { window.blurs += 1; }); },
    };
  });
  try { await fn(s); } finally { await s.close(); }
});
const K = (s, name, ...a) => s.app.evaluate(([n, x]) => window.K[n](...x), [name, a]);
// 変え方。どれも、変える前に入力中の欄を保存し、手順書を変える
const CHANGES = {
  'AI の編集': (s, id, name, value) => s.app.evaluate(([i, n, v]) => window.__clmApp.aiBridge.apply([{ op: 'updateStep', stepId: i, [n === 'item' ? 'text' : n]: v }], { ready: async () => {} }), [id, name, value]),
  '別の処理の保存': (s, id, name, value) => s.app.evaluate(([i, n, v]) => { window.__clmApp.settleFocus(); window.__clmApp.store.commit((st) => { window.K.step(i, st)[n === 'item' ? 'text' : n] = v; }); }, [id, name, value]),
  '取り込みと、ほかの窓の保存': (s, id, name, value) => s.app.evaluate(([i, n, v]) => { const A = window.__clmApp; A.settleFocus(); const next = JSON.parse(JSON.stringify(A.store.state)); window.K.step(i, next)[n === 'item' ? 'text' : n] = v; A.store.replaceState(next); }, [id, name, value]),
};

withApp('待つ間に置いたカーソルと、選んだ文字が、反映の後も元と同じ字の所にある（本文・注意・メモ・手順の内容）', {}, async (s) => {
  const id = s.ids[0];
  for (const name of ['body', 'caution', 'note', 'item']) {
    const wrap = (t) => (name === 'body' ? `<p>${t}</p>` : t);
    for (const [how, change] of Object.entries(CHANGES)) {
      await K(s, 'set', id, name, wrap('往復で払った合計を入力する'));
      await K(s, 'put', id, name, '合計', true);
      await K(s, 'out');
      await change(s, id, name, wrap('往復で支払った合計を入力する'));
      await s.page.keyboard.type('X');
      assert.equal(await K(s, 'text', id, name), '往復で支払った合計Xを入力する', `${name} ${how}`);
      assert.deepEqual([await K(s, 'kept', id, name), await s.app.evaluate(() => window.blurs)], [true, 0], '欄を作り直さず、入力先も一度も外れない');
      // 元に戻す・やり直し（画面のほかの所から呼ばれた時）
      await s.app.evaluate(() => { window.__clmApp.settleFocus(); window.__clmApp.store.undo(); window.__clmApp.store.undo(); });
      await s.page.keyboard.type('Y');
      assert.equal(await K(s, 'text', id, name), '往復で払った合計Yを入力する', `${name} 元に戻す`);
    }
    await K(s, 'set', id, name, wrap('往復で払った合計を入力する'));
    await K(s, 'put', id, name, '合', false, '計');
    await CHANGES['AI の編集'](s, id, name, wrap('必ず、往復で支払った合計を入力する'));
    await s.page.keyboard.type('Z');
    assert.equal(await K(s, 'text', id, name), '必ず、往復で支払ったZを入力する', `${name} 選択`);
  }
  assert.deepEqual(s.errors, []);
});

const rows = (cells) => `<table><tbody>${[0, 2].map((i) => `<tr><td>${cells[i]}</td><td>${cells[i + 1]}</td></tr>`).join('')}</tbody></table>`;
withApp('無作為の変更: 段落・箇条書き・表・太字のある本文と、行の多いメモで、変わる所の前・中・後にカーソルを置いて打つ', {}, async (s) => {
  const id = s.ids[0];
  let seed = 7;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  let checked = 0;
  for (let i = 0; i < 150; i += 1) {
    let next = 0x4e00 + rnd(5000);
    const word = (n) => Array.from({ length: n }, () => String.fromCharCode(next++)).join('');
    const name = i % 3 ? 'body' : 'note';
    // blocks: 段落・箇条書きの項目・セルの文
    const html = (b) => (name === 'note' ? b.join('\n') : `<p>${b[0].slice(0, 2)}<b>${b[0].slice(2, 4)}</b>${b[0].slice(4)}</p>${rows(b.slice(1, 5))}<ul>${b.slice(5, 7).map((t) => `<li>${t}</li>`).join('')}</ul>${b.slice(7).map((t) => `<p>${t || '<br>'}</p>`).join('')}`);
    const before = Array.from({ length: 9 }, () => word(3 + rnd(7)));
    const after = before.slice();
    for (let k = 1 + rnd(4); k > 0; k -= 1) {
      const at = rnd(after.length);
      const cut = rnd(after[at].length + 1);
      if (at > 7 && rnd(3) === 0) after.splice(at, 1); // 段落の削除
      else if (rnd(4) === 0) after.splice(7 + rnd(after.length - 6), 0, word(4)); // 段落の追加
      else after[at] = after[at].slice(0, cut) + word(rnd(4)) + after[at].slice(cut + rnd(4));
    }
    const flat = before.join('');
    const left = flat[rnd(flat.length)];
    if (!after.join('').includes(left)) continue;
    await K(s, 'set', id, name, html(before));
    await K(s, 'put', id, name, left, true);
    const keys = Object.keys(CHANGES);
    await CHANGES[keys[i % keys.length]](s, id, name, html(after));
    await s.page.keyboard.type('X');
    const want = after.join(name === 'note' ? '\n' : '').replace(left, `${left}X`);
    assert.equal(await K(s, 'text', id, name), want, `${i} ${name} ${left}: ${html(before)} → ${html(after)}`);
    checked += 1;
  }
  assert.ok(checked > 90, String(checked));
  assert.deepEqual(s.errors, []);
});

withApp('日本語の変換を始める直前と、確定した直後に反映されても、変換した字が元と同じ字の所へ 1 回だけ入る', {}, async (s) => {
  const id = s.ids[0];
  const cdp = await (s.page.context && s.page.context().newCDPSession ? s.page.context().newCDPSession(s.page) : s.page.createCDPSession());
  const say = (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  for (const name of ['body', 'note']) {
    const wrap = (t) => (name === 'body' ? `<p>${t}</p>` : t);
    for (let i = 0; i < 12; i += 1) {
      await K(s, 'set', id, name, wrap('往復で払った合計を入力する'));
      await K(s, 'put', id, name, '合計', true);
      // 変更の時機を、変換の始まり・途中・確定の前後へ、少しずつずらす
      const change = wait(i * 12).then(() => s.app.evaluate(([x, n, v]) => window.__clmApp.aiBridge.apply([{ op: 'updateStep', stepId: x, [n]: v }], { ready: () => window.CLMInput.quiet({ ms: 0, giveUp: 8000 }) }).then((r) => r.rejected), [id, name, wrap('往復で支払った合計を入力する')]));
      for (const t of ['に', 'にほ', 'にほん']) { await say(t); await wait(20); }
      await cdp.send('Input.insertText', { text: '日本' });
      await change;
      const got = await K(s, 'text', id, name);
      assert.ok(['往復で支払った合計日本を入力する', '往復で払った合計日本を入力する'].includes(got), `${name} ${i}: ${got}`);
    }
  }
});

withApp('打っている手順がなくなる変更は、打った文字があれば理由を付けて断り、まだ打っていなければその欄を離れるまで待つ', {}, async (s) => {
  const { page, app, ids } = s;
  const note = `#app .item[data-item="${ids[1]}"] [data-action="edit-note"]`;
  const away = `#app .item[data-item="${ids[1]}"] .detail-no`;
  const remove = () => app.evaluate((id) => { window.done = null; window.__clmApp.aiBridge.apply([{ op: 'deleteStep', stepId: id }]).then((r) => { window.done = [r.changes.length, r.rejected.length]; }); }, ids[1]);
  await app.evaluate((id) => window.__clmApp.showStep(window.__clmApp.currentChecklist().id, id), ids[1]);
  await app.click(note);
  await page.keyboard.type('abc');
  await remove();
  await H.until(() => app.evaluate(() => window.done), '断った結果');
  await page.keyboard.type('def');
  assert.deepEqual([await K(s, 'text', ids[1], 'note'), await app.evaluate(() => window.done)], ['abcdef', [0, 1]]);
  await app.click(away);
  await app.click(note);
  await remove();
  await wait(2500);
  assert.equal(await app.evaluate(() => window.done), null, '欄を使っている間は待つ');
  await app.click(away);
  await H.until(() => app.evaluate(() => window.done && window.done[0] === 1), '削除');
});

const OLD = (src, f) => (f === 'index.html' ? src.replace('const to = spots.map((x) => now.place(carryCaret(was.list, now.list, x)));\n      if (to.length && rich)', 'const to = ends.length ? (rich ? spots.map((x) => now.place(x)) : ends) : [];\n      if (to.length && rich)') : src);
withApp('壊した版: カーソルを先頭からの字数で戻すと、違う字の所へ入る', { edit: OLD }, async (s) => {
  const id = s.ids[0];
  for (const name of ['body', 'note']) {
    const wrap = (t) => (name === 'body' ? `<p>${t}</p>` : t);
    await K(s, 'set', id, name, wrap('往復で払った合計を入力する'));
    await K(s, 'put', id, name, '合計', true);
    await CHANGES['AI の編集'](s, id, name, wrap('往復で支払った合計を入力する'));
    await s.page.keyboard.type('X');
    assert.equal(await K(s, 'text', id, name), '往復で支払った合X計を入力する');
  }
});
