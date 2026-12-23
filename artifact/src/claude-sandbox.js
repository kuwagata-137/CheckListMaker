// claude-sandbox.js — Claude が書いたプログラムを、隔離した場所で実行する（CLMSandbox）
//
// 仕様: docs/design-ai-editing.md 8 章
//   available()                          この画面でプログラムを使えるか { ok, reason }（結果は、画面を閉じるまで覚える）
//   run({ code, data, timeout, signal }) code は関数の本体（引数 data）。戻り値は { ok:true, operations, ms } か { ok:false, error }
//   checkOperations(value)               結果が「編集」の操作の配列か { ok:true, operations } か { ok:false, message }（画面に依存しない処理）
//   errorText(error)                     Claude に渡す誤りの文（2,000 字まで）
// error は { kind, message, name, line, fixable }。fixable は、Claude に直させる誤りの時に true
//
// 画面 → iframe（別の場所として扱われる。通信は CSP で止める）→ Worker（プログラムはここだけで動く）。
// 通信と保存データへの書き込みを止めるのは、iframe の sandbox と CSP である。Worker の機能を消すのは、その前の備えである。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMSandbox = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const LIMITS = Object.freeze({
    code: 20 * 1024, // プログラムの大きさ（UTF-8 のバイト数）
    result: 2000000, // 結果の JSON の字数
    operations: 5000,
    runMs: 3000,
    startMs: 5000, // iframe と Worker の用意、自己診断
    errorText: 2000,
  });
  const CSP = "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'";
  // Worker に残す機能（JavaScript の標準の計算・文字・日付・正規表現）。ほかはすべて、プログラムの前に消す
  const KEEP = ['Object', 'Function', 'Array', 'Number', 'String', 'Boolean', 'Symbol', 'BigInt', 'Math', 'Date', 'RegExp', 'JSON', 'Intl',
    'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Promise', 'Proxy', 'Reflect', 'Iterator', 'ArrayBuffer', 'DataView',
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
    'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent', 'escape', 'unescape', 'eval',
    'Infinity', 'NaN', 'undefined', 'globalThis', 'console'];

  // ---- 実行（画面が要る） ----------------------------------------------------
  // iframe の中の決まった処理。最初の 1 件の結果だけを、文字として親へ渡し、Worker を止める
  function frameMain(max) {
    onmessage = (e) => {
      if (e.source !== parent) return;
      onmessage = null;
      let w = null;
      const end = (m) => {
        if (!end.done) {
          end.done = true;
          if (w) w.terminate();
          parent.postMessage(Object.assign({ clmSandbox: 'result' }, m), '*');
        }
      };
      try {
        w = new Worker(URL.createObjectURL(new Blob([e.data.source], { type: 'text/javascript' })));
        w.onmessage = (m) => end(typeof m.data === 'string' && m.data.length <= max ? { text: m.data } : { big: true });
        w.onerror = (m) => { m.preventDefault(); end({ fault: String(m.message || '').slice(0, 1500), line: m.lineno || 0 }); };
        parent.postMessage({ clmSandbox: 'started' }, '*');
        w.postMessage(e.data.input);
      } catch (x) { end({ fault: '' }); }
    };
  }
  // Worker の初めの処理。残す機能のほかを消してから、プログラムを受け取る。消せない時は例外になり、プログラムは動かない
  function workerMain(g, keep, max, maxOps) {
    const post = g.postMessage.bind(g);
    const { stringify, parse } = JSON;
    const { isArray } = Array;
    const listen = g.addEventListener.bind(g);
    const text = String;
    // 値を複製するだけの機能なので、残す
    const copy = g.structuredClone.bind(g);
    const kept = new Set(keep);
    for (let o = g; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const k of Object.getOwnPropertyNames(o)) if (k !== 'constructor' && !(o === g && kept.has(k))) try { delete o[k]; } catch (_) { /* 下で確かめる */ }
    }
    for (const k of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts', 'Worker', 'indexedDB', 'caches', 'BroadcastChannel', 'WebAssembly', 'SharedArrayBuffer', 'navigator', 'postMessage']) {
      if (k in g) throw new Error(k);
    }
    g.structuredClone = copy;
    const lineOf = (x) => { const m = /blob:[^\s)]*?:(\d+):\d+/.exec(text(x.stack)); return m ? m[1] - 1 : 0; };
    return (program) => {
      let begun = false;
      listen('message', async (e) => {
        if (begun) return;
        begun = true;
        let out;
        try {
          const r = await program(parse(e.data));
          const s = isArray(r) ? (r.length > maxOps ? null : stringify(r)) : '{}';
          out = s === null || s.length > max - 100 ? '{"big":true}' : '{"value":' + s + '}';
        } catch (x) {
          try {
            const isError = x !== null && typeof x === 'object';
            out = stringify({ name: isError ? text(x.name).slice(0, 100) : '', message: text(isError ? x.message : x).slice(0, 1500), line: isError ? lineOf(x) : 0 });
          } catch (_) { out = '{"name":"","message":"","line":0}'; }
        }
        post(out);
      });
    };
  }
  // プログラムの 1 行目が、Worker の 2 行目になる形にする（誤りの行を求めるため）。workerMain の // のコメントは、行の初めにだけ書ける
  const oneLine = (fn) => String(fn).replace(/^\s*\/\/.*$/gm, '').replace(/\s*\n\s*/g, ' ');
  const programSource = (code) => `(${oneLine(workerMain)})(this,${JSON.stringify(KEEP)},${LIMITS.result},${LIMITS.operations})(async function (data) {\n${code}\n});`;
  // 自己診断。機能を消さずに、通信が CSP で止まることと、画面とは別の場所であることを確かめる。
  // data: の読み込みは、CSP が効いていれば失敗し、効いていなくても外へは何も送らない
  const CHECK = `onmessage = async (e) => {
    let net = 'open';
    try { await fetch('data:text/plain,1'); } catch (_) { net = 'blocked'; }
    postMessage(JSON.stringify({ value: [{ sum: JSON.parse(e.data).a * 7, net, origin: self.origin }] }));
  };`;

  // 1 回の実行。戻り値: iframe から受け取った内容か、{ timeout } { aborted } { unusable }
  function launch(source, input, { startMs, runMs, signal }) {
    return new Promise((resolve) => {
      if (typeof Worker !== 'function' || typeof document === 'undefined' || !document.body) { resolve({ unusable: true }); return; }
      if (signal && signal.aborted) { resolve({ aborted: true }); return; }
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.tabIndex = -1;
      frame.style.display = 'none';
      frame.srcdoc = `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${CSP}"><script>(${frameMain})(${LIMITS.result})</` + 'script>';
      let timer = 0;
      const finish = (r) => {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        if (signal) signal.removeEventListener('abort', onAbort);
        frame.remove(); // Worker も止まる
        resolve(r);
      };
      const onAbort = () => finish({ aborted: true });
      const onMessage = (e) => {
        if (e.source !== frame.contentWindow || !e.data) return;
        if (e.data.clmSandbox === 'started') {
          clearTimeout(timer);
          timer = setTimeout(() => finish({ timeout: true }), runMs);
        } else if (e.data.clmSandbox === 'result') finish(e.data);
      };
      window.addEventListener('message', onMessage);
      if (signal) signal.addEventListener('abort', onAbort);
      timer = setTimeout(() => finish({ unusable: true, slow: true }), startMs);
      frame.addEventListener('load', () => { if (frame.contentWindow) frame.contentWindow.postMessage({ source, input }, '*'); }, { once: true });
      document.body.appendChild(frame);
    });
  }
  const parseText = (r) => {
    if (typeof r.text !== 'string' || r.text.length > LIMITS.result) return null;
    try { return JSON.parse(r.text); } catch (_) { return null; }
  };

  const UNUSABLE = 'この画面では、プログラムを隔離して実行できません。';
  let checking = null;
  function available() {
    if (!checking) {
      checking = launch(CHECK, '{"a":6}', { startMs: LIMITS.startMs, runMs: LIMITS.startMs }).then((r) => {
        const v = parseText(r);
        const c = v && Array.isArray(v.value) && v.value[0];
        if (c && c.sum === 42 && c.net === 'blocked' && c.origin === 'null') return { ok: true, reason: '' };
        if (r.slow || r.timeout) checking = null; // パソコンが混んでいた時は、次に使う時にもう一度確かめる
        return { ok: false, reason: c ? 'プログラムを隔離できないため、使いません。' : UNUSABLE };
      });
    }
    return checking;
  }

  const fail = (kind, message, more) => ({ ok: false, error: Object.assign({ kind, message, name: '', line: 0, fixable: !['start', 'aborted', 'data'].includes(kind) }, more) });
  async function run({ code, data, timeout, signal } = {}) {
    const runMs = timeout > 0 ? Math.min(timeout, LIMITS.runMs) : LIMITS.runMs;
    if (typeof code !== 'string' || !code.trim()) return fail('code', 'code がありません。関数の本体を文字で書いてください。');
    if (new TextEncoder().encode(code).length > LIMITS.code) return fail('code', `プログラムが ${LIMITS.code / 1024}KB を超えています。短くしてください。`);
    let input;
    try { // 複製だけを渡す
      input = JSON.stringify(data === undefined ? null : data, (_, v) => { if (typeof v === 'function' || typeof v === 'symbol') throw new TypeError(typeof v); return v; });
    } catch (_) { return fail('data', 'プログラムに渡す手順書を、JSON にできませんでした。'); }
    const usable = await available();
    if (signal && signal.aborted) return fail('aborted', '中止しました。');
    if (!usable.ok) return fail('start', usable.reason);
    const at = Date.now();
    const r = await launch(programSource(code), input, { startMs: LIMITS.startMs, runMs, signal });
    if (r.aborted) return fail('aborted', '中止しました。');
    if (r.unusable) return fail('start', UNUSABLE);
    if (r.timeout) return fail('timeout', `${runMs / 1000} 秒で終わらなかったため、止めました。終わらない繰り返しがないかを確かめてください。`);
    if (typeof r.fault === 'string') { // プログラムを読み込めない（書き方の誤り、関数の外に書かれた文の誤り）
      const m = /^(?:Uncaught )?(?:([A-Za-z]*Error): )?([\s\S]*)$/.exec(r.fault);
      const lines = code.split('\n').length;
      const line = Math.max(0, Math.min(lines, (Number(r.line) || 0) - 1));
      return r.fault ? fail(m[1] === 'SyntaxError' ? 'syntax' : 'runtime', m[2], { name: m[1] || '', line }) : fail('start', UNUSABLE);
    }
    const v = r.big ? r : parseText(r);
    if (v && v.big) return fail('size', `結果が大きすぎます。操作は ${LIMITS.operations.toLocaleString('en-US')} 件、JSON の字数は ${LIMITS.result.toLocaleString('en-US')} 字までにし、変わる手順の操作だけを返してください。`);
    if (v && typeof v.message === 'string') return fail('runtime', v.message.slice(0, 1500), { name: String(v.name || '').slice(0, 100), line: Number(v.line) > 0 ? Number(v.line) : 0 });
    const c = checkOperations(v && v.value);
    return c.ok ? { ok: true, operations: c.operations, ms: Date.now() - at } : fail('format', c.message);
  }

  // ---- 結果の検証（画面に依存しない処理） ------------------------------------
  // 項目の型: id（空でない文字）・text・bool・int・time（数か文字）・list・object・place（id か、先頭を表す空・null）。先頭の * は必須
  const STEP = { text: 'text', caution: 'text', note: 'text', time: 'time', body: 'text' };
  const COVER = { enabled: 'bool', includeToc: 'bool', preset: 'text', accent: 'text', title: 'text', subtitle: 'text', author: 'text', date: 'text', version: 'text', docNumber: 'text' };
  const REVISION = { version: 'text', date: 'text', author: 'text', note: 'text' };
  const NEW_STEP = Object.assign({ ref: 'text', done: 'bool' }, STEP);
  const NEW_SECTION = { title: 'text', ref: 'text', steps: [NEW_STEP] };
  const OPS = {
    updateStep: Object.assign({ stepId: '*id', done: 'bool' }, STEP),
    replaceRange: { range: '*id', text: 'text', html: 'text', dropBlank: 'bool' }, // 選んだ範囲の文の書き換え。範囲がない指示では、下書きに入れる時に断る
    addStep: Object.assign({ sectionId: '*id', afterStepId: 'place' }, NEW_STEP),
    deleteStep: { stepId: '*id' },
    moveStep: { stepId: '*id', sectionId: '*id', afterStepId: 'place' },
    mergeSteps: { stepId: '*id', intoStepId: '*id' },
    removeImage: { imageId: '*id' },
    moveImage: { imageId: '*id', toStepId: '*id', index: 'int' },
    copyImage: { imageId: '*id', toStepId: '*id', index: 'int' },
    editImage: { imageId: '*id', add: 'list', update: 'list', remove: 'list', clear: 'bool', mosaic: 'list', crop: 'object', redo: 'bool' },
    resetChecks: { checklistId: 'id' },
    clearCompleted: { checklistId: 'id' },
    addSection: { checklistId: 'id', title: '*text', afterSectionId: 'place', ref: 'text' },
    renameSection: { sectionId: '*id', title: '*text' },
    moveSection: { sectionId: '*id', afterSectionId: 'place' },
    deleteSection: { sectionId: '*id' },
    createChecklist: { title: '*text', type: 'text', category: 'text', ref: 'text', sections: [NEW_SECTION], cover: COVER },
    duplicateChecklist: { checklistId: 'id', title: 'text', ref: 'text' },
    deleteChecklist: { checklistId: '*id' },
    updateChecklist: { checklistId: 'id', title: 'text', category: 'text' },
    updateCover: Object.assign({ checklistId: 'id' }, COVER),
    addRevision: Object.assign({ checklistId: 'id' }, REVISION),
    updateRevision: Object.assign({ checklistId: 'id', revisionId: '*id' }, REVISION),
    removeRevision: { checklistId: 'id', revisionId: '*id' },
  };
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const TYPES = {
    id: [(v) => typeof v === 'string' && v !== '', '空でない文字'],
    text: [(v) => typeof v === 'string', '文字'],
    bool: [(v) => typeof v === 'boolean', 'true か false'],
    int: [(v) => Number.isInteger(v), '整数'],
    time: [(v) => typeof v === 'string' || Number.isFinite(v), '数か文字（計算の結果が NaN でないか確かめる）'],
    list: [Array.isArray, '配列'],
    object: [isObj, 'オブジェクト'],
    place: [(v) => v === null || typeof v === 'string', 'ID の文字'],
  };
  const name = (v) => JSON.stringify(String(v).slice(0, 40));
  // 形の誤り（ない時は空）。知らない項目も誤りにする（書き間違えた項目が、黙って捨てられないように）
  function problem(value, shape) {
    if (!isObj(value)) return 'オブジェクトではありません';
    for (const k of Object.keys(value)) if (k !== 'op' && !has(shape, k)) return `${name(k)} という項目は使えません（使える項目: ${Object.keys(shape).join('・')}）`;
    for (const [k, t] of Object.entries(shape)) {
      const need = typeof t === 'string' && t[0] === '*';
      if (!has(value, k)) { if (need) return `${k} がありません`; continue; }
      if (typeof t === 'string') {
        const [ok, label] = TYPES[need ? t.slice(1) : t];
        if (!ok(value[k])) return `${k} は、${label}で書いてください`;
      } else if (Array.isArray(t)) {
        if (!Array.isArray(value[k])) return `${k} は、配列で書いてください`;
        for (const x of value[k]) { const p = problem(x, t[0]); if (p) return `${k} の中: ${p}`; }
      } else { const p = problem(value[k], t); if (p) return `${k} の中: ${p}`; }
    }
    return '';
  }
  function checkOperations(value) {
    const no = (message) => ({ ok: false, message });
    if (!Array.isArray(value)) return no('変更の操作の配列を return してください。変更がない時は [] を返してください。');
    if (value.length > LIMITS.operations) return no(`操作は ${LIMITS.operations.toLocaleString('en-US')} 件までです。`);
    const bad = [];
    for (let i = 0; i < value.length && bad.length < 5; i++) {
      const op = value[i];
      let p;
      if (!isObj(op) || typeof op.op !== 'string') p = 'op のある操作ではありません';
      else if (!has(OPS, op.op)) p = `${name(op.op)} は、プログラムの結果では使えません`;
      else p = problem(op, OPS[op.op]);
      if (p) bad.push(`${i + 1} 件目: ${p}`);
    }
    return bad.length ? no(bad.join('\n')) : { ok: true, operations: value };
  }

  const KIND = { data: '渡す内容の誤り', code: 'プログラムを受け付けられません', syntax: 'プログラムの書き方の誤り', runtime: '実行中の誤り', timeout: '時間切れ', size: '結果が大きすぎる', format: '結果の形の誤り', start: '実行できない画面', aborted: '中止' };
  function errorText(error) {
    const e = error || {};
    const line = e.line ? `（${e.line} 行目）` : '';
    return `${(has(KIND, e.kind) && KIND[e.kind]) || '誤り'}${line} — ${e.name ? `${e.name}: ` : ''}${e.message || '内容は分かりません'}`.slice(0, LIMITS.errorText);
  }

  return { LIMITS, available, run, checkOperations, errorText, _launch: launch }; // _launch は試験用（機能を消さない Worker で、CSP だけの効き目を確かめる）
});
