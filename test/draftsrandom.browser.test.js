'use strict';
// 入力中の文字の控えの、無作為の試験（docs/spec-file-storage-migration.md「入力中の文字の控え」）。窓 1〜3 で、打つ・離れる・元に戻す・
// 保存の遅れと失敗・Claude の変更・手順の削除・窓を閉じる・画面が消える・開き直す を混ぜ、打った印（[番号]）が、
//   1. 欄・データベース・控えのどれにも残らず消えていないか  2. 別の欄に入るか、二重に入っていないか
//   3. 元に戻した字や、書き換えた後の古い字が、勝手に戻っていないか  4. 通知に書いた内容が、実際と合っているか を、操作のたびに確かめる
//   件数と種: CLM_RUNS=1000 CLM_SEED=1 node test/draftsrandom.browser.test.js（CLM_LANES は同時に動かす数）
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require(process.env.CLM_HARNESS || './keyboard-harness');
const { rng } = require('./fake-random');
const { wait, until } = H;

const RUNS = Number(process.env.CLM_RUNS) || 12;
const SEED = Number(process.env.CLM_SEED) || 1;
const LANES = Number(process.env.CLM_LANES) || 2;
const LATE = 400; // 開いている窓かを見分けるまで待つ時間（製品は 3 秒）

// 窓の間で同じ中身になるデータベースと、保存の遅れ・失敗。画面のプログラムより先に動く
const shared = (blocked) => `const db = fakeDb(); { const real = window.localStorage; const m = db.docs; const P = Map.prototype; const KEY = 'TESTDB:';
  // 文書ごとに分けて置く（1 つにまとめると、2 つの窓が同時に書いた時に、片方の文書が消える）
  const sync = () => { P.clear.call(m); for (let i = 0; i < real.length; i += 1) { const k = real.key(i); const v = k && k.startsWith(KEY) && real.getItem(k); if (v) P.set.call(m, k.slice(KEY.length), JSON.parse(v)); } };
  for (const n of ['get', 'has', 'keys', 'entries', 'values']) m[n] = (...a) => { sync(); return P[n].apply(m, a); };
  m.set = (k, v) => { real.setItem(KEY + k, JSON.stringify(v)); return m; };
  m.delete = (k) => { real.removeItem(KEY + k); return true; };
  window.__real = real; for (const n of ['compositionstart', 'compositionend']) window.addEventListener(n, () => { window.__composing = n === 'compositionstart'; }, true);
  const mode = () => window.__mode || real.getItem('MODE') || 'すぐ'; const nap = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__save = async (...a) => { while (mode() === '止まる') await nap(20); if (mode() === '失敗') return { ok: false, error: 'EBUSY' }; if (mode() === '遅い') await nap(250);
    const r = await window.storageAPI.save(...a); while (mode() === '返事だけ来ない') await nap(20); return r; };
  const put = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (window.__full && k.startsWith('clm.draft.')) throw new DOMException('試験', 'QuotaExceededError'); return put.call(this, k, v); };
  if (${blocked}) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('試験', 'SecurityError'); } }); }`;
const edit = (blocked) => (x, f) => {
  if (f !== 'index.html') return x;
  const out = x.replace('const db = fakeDb();', () => shared(blocked)).replace(/window\.storageAPI\.save\(json/g, 'window.__save(json').replace(/takeLocal\(old, 3000\)/, `takeLocal(old, ${LATE})`);
  assert.ok(out.includes('window.__save(json') && out.includes(`takeLocal(old, ${LATE})`), '書き換える所がない');
  return out;
};

// 手順書の欄と、内容（手順 list の欄は、名前だけ）
const fieldsOf = (lists, list) => {
  const text = (h) => { const d = document.createElement('div'); d.innerHTML = h || ''; return d.textContent; };
  const out = {};
  for (const c of lists) {
    const own = c.id === list ? '' : `${c.id}/`;
    out[`${own}title`] = c.title || '';
    for (const s of c.sections) { out[`${own}${s.id}|section`] = s.title || ''; for (const i of s.items) for (const f of ['text', 'note', 'caution', 'body', 'time']) out[`${own}${i.id}|${f}`] = f === 'body' ? text(i.body) : i[f] || ''; }
  }
  return out;
};
// 画面の今の様子
const peek = ([list, fn]) => {
  const A = window.__clmApp;
  const state = (0, eval)(`(${fn})`)(A.store.state.checklists, list);
  const a = document.activeElement;
  let focus = null;
  if (a && a.matches('.title-input')) focus = ['title', a.value];
  else if (a && a.matches('.rb-body[data-item]')) focus = [`${a.dataset.item}|body`, a.textContent];
  else if (a && a.dataset && /^edit-(note|caution|item|section|time)$/.test(a.dataset.action || '')) focus = [`${a.dataset.item || a.dataset.section}|${{ 'edit-item': 'text', 'edit-section': 'section' }[a.dataset.action] || a.dataset.action.slice(5)}`, a.value];
  const instr = document.getElementById('cp-instr');
  const drafts = [];
  for (let i = 0; i < window.__real.length; i += 1) { const k = window.__real.key(i); if (k.startsWith('clm.draft.') && k !== 'clm.draft.probe') drafts.push([k, window.__real.getItem(k)]); }
  for (let i = 0; i < window.__real.length; i += 1) { const k = window.__real.key(i); if (k.startsWith('TESTDB:drafts/')) drafts.push([k, JSON.parse(window.__real.getItem(k)).text]); }
  return {
    state, focus, instr: instr ? instr.value : '', drafts, unsaved: !!window.clmUnsaved(),
    bars: [...document.querySelectorAll('.draft-bar')].filter((b) => b.style.visibility !== 'hidden').map((b) => ({ text: b.querySelector('.app-notice-text').textContent, buttons: [...b.querySelectorAll('button')].map((x) => x.textContent) })),
    conflict: !!document.querySelector('.save-conflict-bar'),
    toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent).filter((x) => /保存できていなかった文字を、/.test(x)),
  };
};
const tokensIn = (t) => String(t).match(/\[\d+\]/g) || [];
// 画面に見えている内容（入力先の欄は、打っている途中の字）
const viewOf = (p) => { const v = { ...p.state, instr: p.instr }; if (p.focus) v[p.focus[0]] = p.focus[1]; return v; };
const tokensOf = (v) => new Set(Object.values(v).flatMap(tokensIn));

async function run(browser, seed) {
  const pick = rng(seed);
  const one = (list) => list[pick(list.length)];
  const blocked = pick(4) === 0;
  const ctx = await (browser.newContext ? browser.newContext() : browser.createBrowserContext());
  const s = await H.openApp(ctx, { edit: edit(blocked) });
  const log = [blocked ? 'localStorage なし' : 'localStorage あり'];
  const errors = s.errors;
  const [a, b] = s.ids;
  const wins = []; // { page, name }
  const tokens = new Map(); // 印 → { key（打った欄）, gone（なくなってよい） }
  const closed = new Map(); // 欄 → 閉じた窓で最後に見えていた内容
  let names = 0;
  let count = 0;
  let list = null;
  let reader = null;
  const live = (w) => until(() => w.page.evaluate(() => !!window.__clmApp && !!document.getElementById('tb-claude') && !document.getElementById('tb-claude').hidden && !!window.__clmApp.currentChecklist()).catch(() => false), '開いた画面');
  const look = (w) => w.page.evaluate(peek, [list, fieldsOf.toString()]);
  const add = (page) => { const w = { page, name: `窓${names += 1}` }; page.on('dialog', (d) => d.accept().catch(() => {})); page.on('pageerror', (e) => errors.push(String(e.message))); wins.push(w); return w; };
  // データベースに今ある手順書の内容。画面のプログラムで読むと、ほかの窓の保存を見分ける印が変わるため、文書をそのまま読む
  const stored = () => reader.evaluate(([fn, l]) => {
    const docs = Object.keys(window.localStorage).filter((k) => k.startsWith('TESTDB:checklists/')).map((k) => [k, JSON.parse(window.localStorage.getItem(k))]);
    if (docs.some(([, v]) => v.n > 1)) throw new Error('手順書が 1 件の文書に入っていない');
    return (0, eval)(`(${fn})`)(docs.map(([, v]) => JSON.parse(v.c0)), l);
  }, [fieldsOf.toString(), list]);
  const at = { [`${a}|note`]: [a, '[data-action="edit-note"]'], [`${a}|body`]: [a, '.rb-body'], [`${b}|text`]: [b, '[data-action="edit-item"]'], [`${b}|note`]: [b, '[data-action="edit-note"]'], title: [null, '.title-input'], instr: [null, '#cp-instr'] };
  const keys = Object.keys(at);

  async function check(when) {
    const looks = await Promise.all(wins.map(look));
    if (!looks.length) return looks;
    const db = await stored();
    const all = new Set([...tokensOf(db), ...looks.flatMap((p) => [...tokensOf(viewOf(p))]), ...looks[0].drafts.flatMap(([, t]) => tokensIn(t))]);
    for (const [t, x] of tokens) assert.ok(x.gone || all.has(t), `消えた: ${t}（${x.key}） ${when}`);
    looks.forEach((p, i) => {
      for (const v of [p.state, viewOf(p)]) {
        for (const [k, text] of Object.entries(v)) {
          const list2 = tokensIn(text);
          for (const t of list2) assert.equal(tokens.get(t) && tokens.get(t).key, k, `別の欄に入った: ${t} が ${k} に ${wins[i].name} ${when}`);
          assert.equal(new Set(list2).size, list2.length, `二重に入った: ${k}「${text}」 ${wins[i].name} ${when}`);
        }
      }
    });
    return looks;
  }
  const lineOf = (bar, head) => (bar.text.split('\n').find((l) => l.startsWith(head)) || '').slice(head.length);
  const short = (t) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > 80 ? `${x.slice(0, 80)}…` : x; };
  // 通知の「今の内容」が、今の内容と合っているか。描き直しは、入力先が欄を離れた後
  async function honest(w, when) {
    let bad = null;
    for (let i = 0; i < 12; i += 1) {
      const p = await look(w);
      bad = null;
      if (p.focus || (await w.page.evaluate(() => document.activeElement && document.activeElement.id === 'cp-instr'))) return;
      for (const bar of p.bars) {
        const texts = new Map([...Object.entries(p.state), ['instr', p.instr]].map(([k, v]) => [k, short(v) || '（なし）']));
        const key = (tokens.get(tokensIn(lineOf(bar, '文字: '))[0]) || {}).key;
        if (!key) continue;
        const now = lineOf(bar, '今の内容: ');
        if (texts.has(key) ? now !== texts.get(key) : !/この欄は、今の手順書にありません|欄がなくなった/.test(bar.text)) bad = `${bar.text} / 実際「${texts.get(key)}」`;
      }
      if (!bad) return;
      await wait(100);
    }
    assert.fail(`通知の内容が実際と違う: ${bad} ${w.name} ${when}`);
  }
  // 新しく開いた画面で、自動で戻った内容が、閉じた窓で最後に見えていた内容か。通知の数が、戻った欄の数と同じか
  async function opened(w, before, when) {
    const p = await look(w);
    let n = 0;
    const changed = [];
    for (const [k, v] of Object.entries(p.state)) {
      const old = before[k];
      if (old === undefined || old === v) continue;
      n += 1;
      changed.push(`${k}「${old}」→「${v}」`);
      assert.ok((closed.get(k) || []).some((x) => x === null || x.trim() === v.trim()), `閉じた時と違う内容が戻った: ${k}「${v}」（前は「${old}」。閉じた時は ${JSON.stringify(closed.get(k))}） ${when}`);
    }
    const said = p.toasts.reduce((x, t) => x + 1 + Number((/ ほか (\d+) か所/.exec(t) || [0, 0])[1]), 0);
    assert.equal(said, n, `戻した数の通知が違う: ${p.toasts.join(' / ')} ${when} ${changed.join('、')}`);
    if (p.instr) assert.ok((closed.get('instr') || []).includes(p.instr), `閉じた時と違う指示内容が戻った:「${p.instr}」 ${when}`);
  }
  const free = (before, after, keep = new Set()) => { for (const t of before) if (!after.has(t) && !keep.has(t) && tokens.has(t)) tokens.get(t).gone = true; };
  const back = (before, after) => { for (const t of after) if (!before.has(t) && tokens.has(t)) tokens.get(t).gone = false; };
  const blur = (w) => w.page.evaluate(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); });

  const OPS = {
    async 打つ(w, { ime = false } = {}) {
      const key = one(keys);
      const [item, q] = at[key];
      const p = await look(w);
      if (item && !(`${item}|note` in p.state)) return '欄がない';
      if (w.cdp && await w.page.evaluate(() => window.__composing) && (p.focus ? p.focus[0] : 'instr') === w.field && viewOf(p)[w.field].includes(w.text)) await w.cdp.send('Input.insertText', { text: w.text }); // 前の変換を確定してから打つ
      const t = `[${count += 1}]`;
      if (item) await w.page.evaluate(([c, i]) => window.__clmApp.showStep(c, i), [list, item]);
      if (key === 'instr') await w.page.evaluate(() => window.__clmClaudePanel.setOpen(true));
      const css = item ? `#app .item[data-item="${item}"] ${q}` : q;
      await w.page.evaluate((x) => document.querySelector(x).scrollIntoView({ block: 'center' }), css); // 右下の通知に隠れにくい、左上の角を押す
      await w.page.click(css, { timeout: 5000, position: { x: 12, y: 12 } });
      await w.page.keyboard.press('Control+End');
      tokens.set(t, { key, gone: false });
      if (ime && w.page.context) {
        w.cdp = w.cdp || await w.page.context().newCDPSession(w.page);
        w.text = `に${t}`;
        w.field = key;
        await w.cdp.send('Input.imeSetComposition', { text: w.text, selectionStart: t.length + 1, selectionEnd: t.length + 1 });
        if (pick(2)) await w.cdp.send('Input.insertText', { text: `日${t}` });
      } else await w.page.keyboard.type(t);
      return `${key} ${t}`;
    },
    async 変換して打つ(w) { return OPS.打つ(w, { ime: true }); },
    async 離れる(w) { await blur(w); },
    async 隠す(w) { await w.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); delete document.visibilityState; }); },
    async 元に戻す(w) {
      const redo = pick(3) === 0;
      const inside = pick(4) === 0;
      if (!inside) await blur(w);
      const was = viewOf(await look(w));
      const x = tokensOf(was);
      await w.page.keyboard.press(redo ? 'Control+y' : 'Control+z');
      const now = viewOf(await look(w));
      const y = tokensOf(now);
      free(x, y);
      // 手順ごと戻った時は、手順の追加と同じで、保存の前に画面が消えると、手順ごとなくなる
      back(x, tokensOf(Object.fromEntries(Object.entries(now).filter(([k]) => k in was))));
      return `${redo ? 'やり直す' : '元に戻す'}${inside ? '（欄の中）' : ''}`;
    },
    async 保存の様子(w) { const m = one(['すぐ', 'すぐ', '遅い', '止まる', '失敗', '返事だけ来ない']); await w.page.evaluate((x) => { window.__mode = x; window.__real.setItem('MODE', x); window.__clmApp.store.adapter.flush(); }, m); return m; },
    async 書けない(w) { const on = pick(2) === 0; await w.page.evaluate((x) => { window.__full = x; }, on); return on ? '控えの容量がない' : '控えを書ける'; },
    async Claudeが変える(w) {
      const key = one(keys.filter((k) => k.includes('|')));
      const [item, field] = key.split('|');
      const p = await look(w);
      if (!(key in p.state)) return '欄がない';
      const kill = pick(4) === 0;
      const typing = p.focus ? new Set(tokensIn(p.focus[1]).filter((t) => !tokensIn(p.state[p.focus[0]]).includes(t))) : new Set();
      const n = count += 1;
      const r = await w.page.evaluate(([c, i, f, k, v]) => window.__clmApp.aiBridge.apply([k ? { op: 'deleteStep', checklistId: c, stepId: i } : { op: 'updateStep', checklistId: c, stepId: i, [f]: f === 'body' ? `<p>${v}</p>` : v }]).then(() => 'ok', (e) => e.message), [list, item, field, kill, `Claude${n}`]);
      free(tokensOf(viewOf(p)), tokensOf(viewOf(await look(w))), typing);
      return `${kill ? '手順を消す' : key} ${r}`;
    },
    async 手順を消す(w) {
      const item = one([a, b]);
      await blur(w);
      const p = await look(w);
      if (!(`${item}|note` in p.state)) return '手順がない';
      await w.page.evaluate(([c, i]) => { const A = window.__clmApp; A.store.commit((st) => { for (const x of A.M.findChecklist(st, c).sections) x.items = x.items.filter((y) => y.id !== i); }); }, [list, item]);
      free(tokensOf(viewOf(p)), tokensOf(viewOf(await look(w))));
      return item === a ? '1 つ目' : '2 つ目';
    },
    async 通知で選ぶ(w) {
      await wait(250);
      const p = await look(w);
      if (!p.bars.length) return '通知がない';
      const label = one(p.bars[0].buttons.filter((x) => x !== '文字をコピーする'));
      const x = tokensOf(viewOf(p));
      const shown = tokensIn(lineOf(p.bars[0], '文字: '));
      await w.page.evaluate((l) => { [...document.querySelectorAll('.draft-bar button')].find((q) => q.textContent === l).click(); }, label);
      if (label === '消す') {
        for (const t of shown) tokens.get(t).gone = true;
        if (pick(2)) { await w.page.evaluate(() => { [...document.querySelectorAll('.toast button')].filter((q) => q.textContent === '元に戻す').pop().click(); }); for (const t of shown) tokens.get(t).gone = false; await wait(60); return '消す → 元に戻す'; }
        return label;
      }
      const q = await look(w);
      const y = tokensOf(viewOf(q));
      const key = shown.length && tokens.get(shown[0]).key;
      if (key) assert.deepEqual(shown.filter((t) => !tokensIn(q.state[key]).includes(t)), [], '替えたのに、入っていない');
      free(x, y);
      back(x, y);
      return label;
    },
    async 競合を選ぶ(w) {
      const p = await look(w);
      if (!p.conflict) return '競合していない';
      const db = tokensOf(await stored());
      const mine = tokensOf(viewOf(p));
      if (pick(2)) {
        for (const t of mine) if (!db.has(t)) tokens.get(t).gone = true;
        await reload(w, () => w.page.evaluate(() => { [...document.querySelectorAll('.save-conflict-bar button')].find((q) => q.textContent === '読み込み直す').click(); }).catch(() => {}));
        return '読み込み直す';
      }
      for (const t of db) if (!mine.has(t)) tokens.get(t).gone = true;
      await w.page.evaluate(() => { [...document.querySelectorAll('.save-conflict-bar button')].find((q) => q.textContent === 'この画面の内容で上書きする').click(); });
      return '上書きする';
    },
    async 閉じる(w) { if (wins.length < 2 && pick(3)) return '最後の窓'; await kill(w); return w.name; },
    async 読み込み直す(w) { await last(w); await reload(w, () => w.page.reload({ waitUntil: 'commit' })); return ''; },
    async 開く() { if (wins.length > 2) return '3 つまで'; return (await open(pick(2) === 0)).name; },
    async 待つ() { const ms = one([30, 150, 500]); await wait(ms); return ms; },
  };
  // 画面が消える直前の内容を覚える。データベースへ書く控えは、書き終わるまで待つ（この間に消える字があることは、仕様に書いてある）
  async function last(w) {
    if (await w.page.evaluate(() => !!window.__full) || blocked) await wait(450);
    const v = viewOf(await look(w));
    for (const [k, text] of Object.entries(v)) closed.set(k, (closed.get(k) || []).concat(text));
    for (const k of keys) if (!(k in v)) closed.set(k, (closed.get(k) || []).concat(null)); // 手順を消した後。消す前に打った字は、手順が残っている時だけ戻る
  }
  async function kill(w) { await last(w); wins.splice(wins.indexOf(w), 1); await w.page.close(); }
  async function reload(w, act) {
    await w.page.evaluate(() => { window.__before = true; });
    await act();
    await until(() => w.page.evaluate(() => !window.__before).catch(() => false), '読み込み直した画面');
    await live(w);
  }
  async function open(calm) {
    const quiet = !wins.length || !(await Promise.all(wins.map(look))).some((p) => p.unsaved); // 先に調べる（保存の途中の窓があると、開く間に内容が変わる）
    let before = await stored();
    for (let was = null; calm && was !== JSON.stringify(before);) { was = JSON.stringify(before); await wait(150); before = await stored(); } // 閉じた窓が最後に書いた内容は、別の画面に少し遅れて届く
    const w = add(await ctx.newPage());
    await w.page.goto(s.url);
    await live(w);
    if (calm) { await wait(LATE + 350); if (quiet) await opened(w, before, `${w.name}を開いた時`); }
    return w;
  }

  try {
    list = await s.app.evaluate(() => window.__clmApp.currentChecklist().id);
    s.url = s.page.url();
    await s.app.evaluate(() => { window.__clmApp.store.undoStack.length = 0; }); // 手順書を作った所までは戻さない
    reader = await ctx.newPage(); // データベースだけを読む画面（同じ場所の、何もないページ）
    await reader.goto(new URL('/none', s.url).href);
    add(s.page);
    await until(() => s.page.evaluate(() => !window.clmUnsaved()), '初めの保存');
    const names2 = Object.keys(OPS);
    const weight = names2.flatMap((n) => Array({ 打つ: 8, 変換して打つ: 2, 離れる: 3, 元に戻す: 3, 保存の様子: 3, 開く: 2, 読み込み直す: 3, 閉じる: 2, 通知で選ぶ: 3 }[n] || 1).fill(n));
    for (let i = 12 + pick(12); i > 0; i -= 1) {
      if (!wins.length) { const w = await open(false); log.push(`開き直す ${w.name}`); }
      const w = one(wins);
      const op = one(weight);
      log.push(`${w.name} ${op}`);
      log[log.length - 1] += ` ${await OPS[op](w) || ''}`;
      await check(log[log.length - 1]);
      if (wins.includes(w)) await honest(w, log[log.length - 1]);
    }
    // 終わりに、すべての窓を消して、開き直す。残りの控えは、すべて通知から取り出せる
    while (wins.length) await kill(wins[0]);
    log.push('すべて閉じて、開き直す');
    const w = await open(true);
    await check('終わり');
    for (let i = 0; ; i += 1) {
      assert.ok(i < 60, '通知が終わらない');
      const p = await look(w);
      if (!p.bars.length) break;
      await honest(w, '終わり');
      const shown = tokensIn(lineOf(p.bars[0], '文字: '));
      const label = p.bars[0].buttons.includes('この文字に替える') && pick(2) ? 'この文字に替える' : '消す';
      const x = tokensOf(viewOf(p));
      await w.page.evaluate((l) => { [...document.querySelectorAll('.draft-bar button')].find((q) => q.textContent === l).click(); }, label);
      if (label === '消す') shown.forEach((t) => { tokens.get(t).gone = true; }); else free(x, tokensOf(viewOf(await look(w))));
      await wait(260);
    }
    await w.page.evaluate(() => { window.__mode = 'すぐ'; window.__clmApp.store.adapter.flush(); });
    const p = await look(w);
    const seen = tokensOf(viewOf(p));
    for (const [t, x] of tokens) assert.ok(x.gone || seen.has(t), `終わりに、画面にも通知にも出ない: ${t}（${x.key}）`);
    if (!p.conflict) {
      await until(() => w.page.evaluate(() => !window.clmUnsaved() || !!document.querySelector('.save-conflict-bar')), '終わりの保存');
      await blur(w);
      await wait(300);
      const q = await look(w);
      const rest = q.drafts.filter(([, t]) => !/"instr"/.test(t || ''));
      if (!q.conflict) assert.deepEqual(rest, [], '保存が終わった後に、控えが残る');
    }
    assert.deepEqual(errors, []);
  } catch (e) {
    e.message = `種 ${seed}: ${e.message.split('Call log:')[0]}\n  ${log.join('\n  ')}`;
    throw e;
  } finally {
    await ctx.close().catch(() => {});
    await s.close().catch(() => {});
  }
}

async function all(browser, runs, seed, lanes, tell) {
  const bad = [];
  let next = 0;
  let done = 0;
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < runs) {
      const n = seed + next++;
      try { await run(browser, n); } catch (e) { bad.push(e.message); if (tell) tell(`\n${e.message}`); }
      done += 1;
      if (tell && done % 50 === 0) tell(`${done} 通り、不合格 ${bad.length}`);
    }
  }));
  return bad;
}

if (process.env.CLM_RUNS) {
  (async () => {
    const { browser } = await H.launch();
    const bad = await all(browser, RUNS, SEED, LANES, (x) => console.log(x));
    console.log(`\n合計 ${RUNS} 通り（種 ${SEED}〜${SEED + RUNS - 1}）、不合格 ${bad.length}`);
    await browser.close();
    process.exit(bad.length ? 1 : 0);
  })();
} else {
  test(`控えの無作為の試験: 窓 1〜3 で ${RUNS} 通り。打った字が消えない・別の欄に入らない・二重に入らない・通知が実際と合う`, async (t) => {
    const { browser, reason } = await H.launch();
    if (!browser) { t.skip(reason); return; }
    try { assert.deepEqual(await all(browser, RUNS, SEED, LANES), []); } finally { await browser.close(); }
  });
}
