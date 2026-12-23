'use strict';
// プログラムの実行（claude-sandbox.js）を Chromium で動かす試験。隔離した場所から外へ何もできないことを確かめる（docs/design-ai-editing.md 8 章）
const test = require('node:test');
const assert = require('node:assert/strict');
const { browserPage } = require('./browser-harness');

const browserTest = browserPage(test, ['claude-sandbox.js']);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (page, code, data = {}, timeout = 3000) => page.evaluate(([c, d, ms]) => window.CLMSandbox.run({ code: c, data: d, timeout: ms }), [code, data, timeout]);
const clean = (page) => page.evaluate(() => document.querySelectorAll('iframe').length);

browserTest('計算の結果を、操作の配列で受け取る。渡した内容は変わらない', async ({ page }) => {
  assert.deepEqual(await page.evaluate(() => window.CLMSandbox.available()), { ok: true, reason: '' });
  const r = await page.evaluate(async () => {
    const data = { steps: [{ id: 'a', time: '10' }, { id: 'b', time: '' }, { id: 'c', time: '7' }] };
    const before = JSON.stringify(data);
    const out = await window.CLMSandbox.run({ data, code: `
      const list = data.steps.filter((s) => s.time).map((s) => ({ op: 'updateStep', stepId: s.id, time: Math.ceil(Math.round(s.time * 12) / 10 / 5) * 5 }));
      data.steps.length = 0;
      return list; // 最後の行のコメント` });
    return { out, same: JSON.stringify(data) === before };
  });
  assert.equal(r.out.ok, true);
  assert.deepEqual(r.out.operations, [{ op: 'updateStep', stepId: 'a', time: 15 }, { op: 'updateStep', stepId: 'c', time: 10 }]);
  assert.equal(r.same, true);
  assert.equal((await run(page, 'const d = structuredClone(data); d.id = "b"; return [{ op: "deleteStep", stepId: data.id }];', { id: 'a' })).operations[0].stepId, 'a');
  assert.equal(await clean(page), 0);
});

browserTest('誤り: 種類と、プログラムの中の行を返す', async ({ page }) => {
  for (const [code, kind, line, text] of [
    ['const a = 1;\nconst b = ;\nreturn [];', 'syntax', 2, /Unexpected token/],
    ['\n\nreturn data.x.y;', 'runtime', 3, /undefined/],
    ['return `abc', 'syntax', 1, /./],
    ['return [] /*', 'syntax', 1, /./],
    ['throw null', 'runtime', 0, /null/],
    ['function f() { return f() + 1; } return f();', 'runtime', 1, /call stack/],
    ['return { checklists: [] };', 'format', 0, /配列を return/],
    ['return [{ op: "updateStep", stepId: "a", time: Number("x") }];', 'format', 0, /NaN/],
    ['  ', 'code', 0, /code/],
    ['//' + 'あ'.repeat(7000), 'code', 0, /20KB/],
  ]) {
    const { ok, error } = await run(page, code);
    assert.equal(ok, false, code.slice(0, 40));
    assert.deepEqual([error.kind, error.line, error.fixable], [kind, line, true], code.slice(0, 40));
    assert.match(error.message, text);
  }
});

browserTest('渡す内容が JSON にできない時は例外にせず、時間の指定が正しくない時は既定の時間にする', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const loop = {};
    loop.self = loop;
    const out = [];
    for (const data of [loop, () => 1, { f() {} }, { n: 1n }, { toJSON() { throw new Error('x'); } }]) out.push(await window.CLMSandbox.run({ code: 'return [];', data }));
    const times = [];
    for (const timeout of [null, 0, -1, NaN, undefined, 'x', Infinity]) times.push((await window.CLMSandbox.run({ code: 'return [];', data: {}, timeout })).ok);
    return { out: out.map((x) => [x.ok, x.error && x.error.kind, x.error && x.error.fixable]), times };
  });
  assert.deepEqual(r.out, Array.from({ length: 5 }, () => [false, 'data', false]));
  assert.deepEqual(r.times, Array.from({ length: 7 }, () => true));
});

browserTest('時間と大きさの上限: 止めた後に、iframe と Worker が残らない', async ({ page }) => {
  for (const code of ['while (true);', 'await new Promise(() => {});', 'for (;;) await 0;', 'throw { get message() { while (true); } };', 'return [{ toJSON() { while (true); } }];',
    'const a = []; for (;;) { const b = new Uint8Array(2e7); b.fill(1); a.push(b); }']) {
    const r = await run(page, code, {}, 400);
    assert.equal(r.error && r.error.kind, 'timeout', code);
  }
  for (const code of ['return [{ op: "updateStep", stepId: "a", text: "x".repeat(3e6) }];', 'return Array.from({ length: 5001 }, () => ({ op: "deleteStep", stepId: "a" }));', 'return new Array(4e9);']) {
    const r = await run(page, code);
    assert.equal(r.error && r.error.kind, 'size', code);
  }
  assert.equal(await clean(page), 0);
  for (let i = 0; i < 50 && page.workers().length; i++) await wait(100); // 動き続ける Worker は、2 秒以内にブラウザが止める
  assert.equal(page.workers().length, 0);
});

browserTest('中止: 実行中に止めると、すぐに終わる', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 200);
    const at = Date.now();
    const out = await window.CLMSandbox.run({ code: 'while (true);', data: {}, signal: c.signal });
    const again = await window.CLMSandbox.run({ code: 'return [];', data: {}, signal: c.signal });
    return { kind: out.error.kind, fixable: out.error.fixable, ms: Date.now() - at, again: again.error.kind };
  });
  assert.deepEqual([r.kind, r.fixable, r.again], ['aborted', false, 'aborted']);
  assert.ok(r.ms < 2000, `${r.ms} ms`);
});

browserTest('逃げ道: 通信・別の Worker・保存・eval は、プログラムから使えない', async ({ page, url, hits }) => {
  const names = ['fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'EventSource', 'WebTransport', 'importScripts', 'Worker', 'SharedWorker', 'RTCPeerConnection', 'navigator', 'FontFace', 'fonts',
    'indexedDB', 'caches', 'localStorage', 'BroadcastChannel', 'WebAssembly', 'SharedArrayBuffer', 'URL', 'Blob', 'Image', 'document', 'window', 'parent', 'self', 'postMessage', 'addEventListener', 'setTimeout', 'location'];
  const left = await run(page, `
    const found = ${JSON.stringify(names)}.filter((k) => k in globalThis);
    for (let o = globalThis; o; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (${JSON.stringify(names)}.includes(k)) found.push(k);
    throw new Error('残り:' + found.join());`);
  assert.equal(left.error.message, '残り:');
  const outside = `await import('${url}/leak/import.js')`;
  for (const [code, text] of [
    [outside, /import/],
    ['await import("data:text/javascript,1")', /import/],
    ['return eval("[]")', /Content Security Policy/],
    ['return new Function("return []")()', /Content Security Policy/],
    ['return [].constructor.constructor("return []")()', /Content Security Policy/],
    ['return (async () => {}).constructor("return []")()', /Content Security Policy/],
    ['return structuredClone.constructor("return []")()', /Content Security Policy/],
    ['return structuredClone(globalThis)', /could not be cloned/],
    ['return new globalThis.constructor()', /./],
    ['return fetch("' + url + '/leak/fetch")', /fetch is not defined/],
  ]) {
    const { error } = await run(page, code);
    assert.equal(error && error.kind, 'runtime', code);
    assert.match(error.message, text, code);
  }
  await wait(300);
  assert.deepEqual(hits, []);
});

browserTest('逃げ道: 関数の本体から抜け出しても、Worker の外へ何もできない', async ({ page, url, hits }) => {
  await page.evaluate(() => { localStorage.setItem('keep', '1'); window.seen = []; window.addEventListener('message', (e) => window.seen.push(typeof e.data === 'object' && e.data && e.data.clmSandbox)); });
  const tail = '\n(async function () {';
  const attack = `
    const tried = [];
    for (const f of [() => fetch('${url}/leak/a'), () => new XMLHttpRequest(), () => new WebSocket('${url.replace('http', 'ws')}/leak/b'), () => importScripts('${url}/leak/c'), () => postMessage('{"value":[]}'), () => globalThis.postMessage('{"value":[]}'), () => new Worker('${url}/leak/d')]) {
      try { f(); tried.push('動いた'); } catch (_) { /* 使えない */ }
    }
    import('${url}/leak/e').catch(() => {});
    throw new Error('抜け出した:' + tried.join());`;
  for (const code of [`return []; });${attack}${tail}`, `}); {${attack}}${tail}`]) {
    const { error } = await run(page, code);
    assert.equal(error && error.message, '抜け出した:', code.slice(0, 30));
  }
  // 初めの処理が使う名前を、抜け出した所の関数の宣言で上書きする（宣言は、初めの処理より前に効く）
  for (const over of ['function Set() { return { has: () => true }; }', 'function Object() {}', 'function postMessage() {}', 'var JSON;', 'function String() { return "x"; } function Array() {}', 'function addEventListener() {}', 'let fetch;', 'Array.prototype[Symbol.iterator] = 0;']) {
    const r = await run(page, `${'return []; });'} ${over} try { fetch('${url}/leak/hoist'); } catch (_) {} import('${url}/leak/hoist2').catch(() => {}); ${tail}`, {}, 500);
    assert.ok(r.ok ? r.operations.length === 0 : r.error.kind, over);
  }
  await wait(300);
  assert.deepEqual(hits, []);
  const after = await page.evaluate(() => ({ keep: localStorage.getItem('keep'), n: localStorage.length, seen: window.seen.filter((x) => x !== 'started' && x !== 'result') }));
  assert.deepEqual(after, { keep: '1', n: 1, seen: [] });
});

// Worker の機能を消さずに動かし、iframe の CSP と sandbox だけで止まることを確かめる
const raw = (page, body, ms = 1500) => page.evaluate(([s, t]) => window.CLMSandbox._launch(s, '1', { startMs: 5000, runMs: t }), [`onmessage = async () => { ${body} };`, ms]);

browserTest('逃げ道: Worker の機能を消さなくても、通信と保存データへの書き込みは止まる', async ({ page, url, hits }) => {
  const ws = url.replace('http', 'ws');
  const r = await raw(page, `
    const L = '${url}/leak/', got = {};
    const t = async (k, f) => { try { got[k] = 'NG ' + await f(); } catch (e) { got[k] = '止まった'; } };
    const within = (p) => Promise.race([p, new Promise((_, no) => setTimeout(no, 400))]);
    await t('fetch', () => fetch(L + 'fetch', { mode: 'no-cors' }));
    await t('keepalive', () => fetch(L + 'keepalive', { method: 'POST', body: 'x', keepalive: true, mode: 'no-cors' }));
    await t('xhr', () => { const x = new XMLHttpRequest(); x.open('GET', L + 'xhr', false); x.send(); return x.status; });
    await t('websocket', () => within(new Promise((ok, no) => { const s = new WebSocket('${ws}/leak/ws'); s.onopen = ok; s.onerror = no; })));
    await t('eventsource', () => within(new Promise((ok, no) => { const s = new EventSource(L + 'es'); s.onopen = ok; s.onerror = no; })));
    await t('importScripts', () => importScripts(L + 'is.js'));
    await t('import', () => import(L + 'im.js'));
    await t('beacon', () => navigator.sendBeacon(L + 'beacon'));
    await t('webrtc', () => new RTCPeerConnection());
    await t('webtransport', () => within(new WebTransport(L.replace('http:', 'https:')).ready));
    await t('font', () => new FontFace('x', 'url(' + L + 'font)').load());
    await t('worker', () => within(new Promise((ok, no) => { const w = new Worker(L + 'w.js'); w.onmessage = ok; w.onerror = no; })));
    await t('nested', () => within(new Promise((ok, no) => { const w = new Worker(URL.createObjectURL(new Blob(['fetch("' + L + 'nested",{mode:"no-cors"}).then(()=>postMessage(1),()=>postMessage(0))']))); w.onmessage = (m) => (m.data ? ok : no)(); w.onerror = no; })));
    await t('sharedworker', () => new SharedWorker(L + 'sw.js'));
    await t('indexedDB', () => within(new Promise((ok, no) => { const q = indexedDB.open('x'); q.onsuccess = ok; q.onerror = no; })));
    await t('caches', () => caches.open('x'));
    await t('storage', () => navigator.storage.getDirectory());
    await t('parent', () => parent.document);
    await t('eval', () => eval('1'));
    postMessage(JSON.stringify(got));`, 5000);
  const got = JSON.parse(r.text);
  assert.equal(Object.keys(got).length, 19);
  assert.deepEqual(hits, []);
  await page.evaluate((u) => fetch(u), `${url}/leak/control`); // 届いた時は、必ず記録される
  assert.deepEqual(hits.splice(0), ['/leak/control']);
  for (const [k, v] of Object.entries(got)) assert.equal(v, '止まった', k);
  await wait(300);
  assert.deepEqual(hits, []);
});

browserTest('結果: 偽の形・2 回目からの返事・終わった後の返事・文字でない返事は使わない', async ({ page }) => {
  // 1 件目だけを受け取る
  assert.equal((await raw(page, 'for (let i = 0; i < 1000; i++) postMessage(String(i));')).text, '0');
  // 文字でない物と、大きすぎる文字は受け取らない
  assert.equal((await raw(page, 'postMessage({ clmSandbox: "result", text: "x" });')).big, true);
  assert.equal((await raw(page, 'postMessage("x".repeat(3e6));')).big, true);
  // 時間切れの後の返事は捨てる。続けて実行した別のプログラムの結果にも混ざらない
  const late = raw(page, 'const t = Date.now(); while (Date.now() - t < 600); postMessage("late");', 200);
  assert.deepEqual(await late, { timeout: true });
  const both = await page.evaluate(() => Promise.all(['a', 'b'].map((id) => window.CLMSandbox.run({ data: { id }, code: 'return [{ op: "deleteStep", stepId: data.id }];' }))));
  assert.deepEqual(both.map((r) => r.operations[0].stepId), ['a', 'b']);
  // 画面のほかの所から届いた、同じ形のメッセージは使わない
  const r = await page.evaluate(() => {
    const p = window.CLMSandbox.run({ data: {}, code: 'const t = Date.now(); while (Date.now() - t < 300); return [];' });
    const timer = setInterval(() => window.postMessage({ clmSandbox: 'result', text: '{"value":[{"op":"deleteStep","stepId":"x"}]}' }, '*'), 20);
    return p.finally(() => clearInterval(timer));
  });
  assert.deepEqual(r.operations, []);
});

browserTest('iframe: 画面・保存データに触れられない。結果の中の HTML は、画面に入らない', async ({ page }) => {
  const going = run(page, 'while (true);', {}, 2000);
  let frame = null;
  for (let i = 0; i < 100 && !(frame = page.frames()[1]); i++) await wait(10);
  await frame.waitForLoadState();
  const inside = await frame.evaluate(() => {
    const t = (f) => { try { f(); return '触れた'; } catch (_) { return '止まった'; } };
    return [self.origin, t(() => parent.document.body), t(() => parent.localStorage), t(() => localStorage.length), t(() => parent.CLMSandbox), t(() => document.cookie)];
  });
  assert.deepEqual(inside, ['null', '止まった', '止まった', '止まった', '止まった', '止まった']);
  await going;
  const html = '<img src=x onerror="window.hacked=1"></script><script>window.hacked=1</script>';
  const r = await run(page, 'throw new Error(data);', html);
  assert.equal(r.error.message, html);
  assert.equal(await page.evaluate(() => window.hacked), undefined);
});

browserTest('自己診断: 通信が止まらない画面・隔離できない画面では、プログラムを動かさない', async ({ browser, url }) => {
  for (const [name, spoil] of [
    ['CSP が効かない', () => {
      const d = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
      Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', { ...d, set(v) { d.set.call(this, v.replace(/<meta[^>]*>/, '')); } });
    }],
    ['画面と同じ場所になる', () => { const set = Element.prototype.setAttribute; Element.prototype.setAttribute = function (k, v) { set.call(this, k, k === 'sandbox' ? `${v} allow-same-origin` : v); }; }],
    ['Worker を作れない', () => {
      const d = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
      Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', { ...d, set(v) { d.set.call(this, v.replace('worker-src blob:', "worker-src 'none'")); } });
    }],
  ]) {
    const p = await browser.newPage();
    await p.goto(`${url}/empty`);
    await p.addScriptTag({ path: require('path').join(__dirname, '..', 'artifact', 'src', 'claude-sandbox.js') });
    await p.evaluate(spoil);
    const r = await run(p, 'return [];');
    assert.deepEqual([r.ok, r.error && r.error.kind, r.error && r.error.fixable], [false, 'start', false], name);
    await p.close();
  }
});
