// artifact-boot.js — CheckListMaker の Claude 版（Artifact 版）の土台（v1.1.0）
//
// 仕様: docs/spec-claude-edition-mcp.md 6・7 章。
// index.html の本体のスクリプトより前、data-files.js（保存の共用の処理）の後に読み込む（tools/build-artifact.js が入れる）。
// デスクトップ版の preload.js と同じ形の窓口を、Artifact の機能（db・downloads・desktop）で作る:
//   window.storageAPI   … 手順書と画像を保存する（6 章）。アプリとしてインストールした画面では、デスクトップ版と同じ
//                         パソコンのフォルダ（desktop.fs）に、それ以外では Artifact のデータベースに保存する
//   window.docxAPI・xlsxAPI・csvAPI・fileAPI.saveHtml … 出力を downloads で保存する（7 章）
//   window.__clmArtifactDownload(filename, data) … JSON・HTML の保存（index.html の downloadText）
//   window.__clmArtifactPrint(title) … インストールしたアプリの印刷（使えない時は false）
//   window.printAPI.savePdf … ［PDFに保存］（7.1。パソコンのファイルを使う画面だけに置く。artifact-pdf.js）
// 本体（index.html）はこれらを見て、デスクトップ版と同じ処理で動く。
(function () {
  'use strict';
  window.__CLM_ARTIFACT__ = true;

  const CHUNK = 200000; // 1 件に入れる文字列の上限（JSON にした時の UTF-8 のバイト数）。1 件 256KiB の上限に、ほかの項目の分を残して収める（6 章）
  const IMG_NAME_RE = /^[0-9a-fA-F-]{36}\.(jpg|png)$/;
  const D = window.CLMDataFiles; // 保存の共用の処理（data-files.js）
  const GC_DELAY_MS = 3000;
  const runtime = () => (window.claude && typeof window.claude.use === 'function' ? window.claude : null);
  const use = (name) => (runtime() ? runtime().use(name) : Promise.resolve(null));
  const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
  const reason = (e) => (window.clmReason ? window.clmReason(e) : errText(e)); // 画面に出す理由（index.html の reasonText）
  const errText = (e) => String((e && (e.message || e.code)) || e);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { CONFLICT_TEXT } = D;

  // ---- データベース（6 章） -------------------------------------------------------
  const DB_UNAVAILABLE = 'データを保存できません。claude.ai にサインインしてから開き直してください。';
  let dbPromise = null;
  async function getDb() {
    if (!dbPromise) dbPromise = withTimeout(use('db'), 30000, DB_UNAVAILABLE).catch(() => null);
    const d = await dbPromise;
    if (!d) throw new Error(DB_UNAVAILABLE);
    return d;
  }
  // 手順書の ID を、データベースの件名に使える文字にする（英数字と _ - . : @ + 以外を含む時は 16 進にする）
  function docId(id) {
    const s = String(id);
    if (/^[A-Za-z0-9_\-.:@+]{1,150}$/.test(s) && s !== '.' && s !== '..') return s;
    return 'x' + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 190);
  }
  // 1 件に入れる文字列を、JSON にした時の UTF-8 のバイト数で分ける（日本語は 1 字 3 バイト、" や \ は 2 字になるため）
  const enc = new TextEncoder();
  const bytesOf = (s) => enc.encode(JSON.stringify(s)).length;
  const split = (text) => {
    const parts = [];
    let i = 0;
    while (i < text.length) {
      let len = Math.min(CHUNK, text.length - i);
      let part = text.slice(i, i + len);
      let b = bytesOf(part);
      while (b > CHUNK && len > 1) {
        len = Math.max(1, Math.floor((len * CHUNK) / b * 0.95));
        part = text.slice(i, i + len);
        b = bytesOf(part);
      }
      parts.push(part);
      i += len;
    }
    return parts.length ? parts : [''];
  };
  // 1 件目 path に { ...extra, n, c0 }、2 件目以降を chunks/<key>~<k> に書く。書き直す時は、key に毎回違う名前を使い、
  // 1 件目を書き終えてから、前の分（old）の 2 件目以降を消す（途中で止まっても、前の内容か新しい内容のどちらかを読めるように）。
  // 途中で止まって残った 2 件目以降を後で片付けられるよう、書く前に writes/<ID> へ名前を書き、終わったら消す（sweepWrites）。
  // set(path, 値) は 1 件目の書き方（手順書は、鍵を確かめてから書く）。retry は、同じ key で書き直す時（記録は、前の回の物を残す）
  async function writeChunked(d, path, key, text, extra, old, { set = (p, v) => d.doc(p).set(v), retry = false, beat = async () => {} } = {}) {
    const parts = split(text);
    const oldN = (old && old.n) || 1;
    const note = !retry && (parts.length > 1 || oldN > 1) ? d.doc(`writes/${key}`) : null;
    if (note) await note.set({ at: Date.now(), path, keys: [{ key, n: parts.length }].concat(oldN > 1 ? [{ key: old.key, n: oldN }] : []) });
    await each(parts.length - 1, async (i) => { if (i % 4 === 0) await beat(); await d.doc(`chunks/${key}~${i + 1}`).set({ c: parts[i + 1] }); });
    await set(path, Object.assign({}, extra || {}, { n: parts.length, c0: parts[0] }));
    if (oldN > 1) await each(oldN - 1, async (i) => { if (old.key !== key || i + 1 >= parts.length) await d.doc(`chunks/${old.key}~${i + 1}`).delete(); });
    if (note) note.delete().catch(() => {});
    return parts.length;
  }
  // work(0)〜work(count - 1) を、4 件ずつ同時に行う
  async function each(count, work) {
    for (let i = 0; i < count; i += 4) await Promise.all(Array.from({ length: Math.min(4, count - i) }, (_, k) => work(i + k)));
  }
  // 書きかけの記録にある 2 件目以降のうち、今の 1 件目が使っていない物を消す
  async function cleanWrite(d, note, { path, keys }) {
    const snap = await d.doc(path).get();
    if (snap.metadata && snap.metadata.fromCache) return;
    const live = snap.exists ? chunkKey(snap.data(), path.split('/').pop()) : null;
    for (const x of keys) if (x.key !== live) await each(x.n - 1, (i) => d.doc(`chunks/${x.key}~${i + 1}`).delete());
    await note.delete();
  }
  // 途中で止まった保存が残した 2 件目以降。24 時間より前の記録だけを調べる（まだ書いている窓があるかもしれないため）
  async function sweepWrites(d) {
    const copies = await d.collection('safe').limit(1000).get(); // 止まっていた窓が戻すための控え（withGuard）
    if (!(copies.metadata && copies.metadata.fromCache)) for (const x of copies.docs) if (Date.now() - (x.data() || {}).at >= D.DAY) await d.doc(`safe/${x.id}`).delete();
    const s = await d.collection('writes').limit(1000).get();
    if (s.metadata && s.metadata.fromCache) return;
    for (const x of s.docs) {
      const v = x.data() || {};
      if (Date.now() - v.at >= D.DAY && Array.isArray(v.keys)) await cleanWrite(d, d.doc(`writes/${x.id}`), v);
    }
  }
  const chunkKey = (v, key) => (v && v.k) || key; // 2 件目以降の名前。k は手順書の件に書く（v1.2.0 までの件にはない）
  async function readParts(d, v, key) {
    let text = String(v.c0 || '');
    for (let k = 1; k < (v.n || 1); k++) {
      const s = await d.doc(`chunks/${chunkKey(v, key)}~${k}`).get();
      if (!s.exists) throw D.fail('damaged', '保存したデータの一部が見つかりません。');
      text += String(s.data().c || '');
    }
    return text;
  }
  // ほかの窓が書いている途中で一部が見つからない時は、読み直す
  async function readChunked(d, path, key) {
    for (let i = 0; ; i++) {
      const snap = await d.doc(path).get();
      if (!snap.exists) return null;
      const v = snap.data();
      try { return { meta: v, text: await readParts(d, v, key) }; } catch (e) {
        if (!e || e.code !== 'damaged' || i >= 3) throw e;
        await sleep(200);
      }
    }
  }
  async function deleteChunked(d, path, key, v, del = (p) => d.doc(p).delete()) {
    const n = (v && v.n) || 1;
    const note = n > 1 ? d.doc(`writes/${D.uid()}`) : null;
    if (note) await note.set({ at: Date.now(), path, keys: [{ key: chunkKey(v, key), n }] });
    await del(path);
    await each(n - 1, (i) => d.doc(`chunks/${chunkKey(v, key)}~${i + 1}`).delete());
    if (note) note.delete().catch(() => {});
  }
  // meta の記録は、データベースが答えた内容（fromCache でない）を待ってから読む。
  // 保存したデータがあるのに「ない」と読んで、空のデータで上書きしないため。
  function readMeta(d, name) {
    return new Promise((resolve, reject) => {
      let unsub = null;
      const timer = setTimeout(() => { if (unsub) unsub(); reject(new Error('データベースから返事がありません。通信の状態を確かめて、開き直してください。')); }, 20000);
      unsub = d.doc(`meta/${name}`).onSnapshot((snap) => {
        if (snap.metadata && snap.metadata.fromCache) return;
        clearTimeout(timer);
        if (unsub) unsub();
        resolve(snap.exists ? snap.data() : null);
      }, (e) => { clearTimeout(timer); reject(new Error(errText(e))); });
    });
  }

  // 前に読み書きした内容。checklists: id → { text, n, key（2 件目以降の名前）, stamp（書いた回の印） }。
  // order・settings は、この画面の並びと設定。gone は、ほかの窓が消した手順書の id。absent は、並びにだけあって、手順書がない id
  const saved = { checklists: new Map(), order: [], settings: {}, gone: new Set(), absent: new Set() };
  // 書いたことを確かめられていない回。id → [{ rev, n, text（最後の回だけ） }]。同じ内容を書き直す時は、同じ印を使い、2 件目以降を増やさない
  const attempts = new Map();
  let loadFailed = null;
  const stampOf = (v) => (v ? [v.rev || '', v.updatedAt || '', v.n || 1].join('|') : '');
  const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // 鍵の印と、窓の記録（data-files.js）を置く場所
  let dbParts = null;
  function dbTools(d) {
    if (!dbParts) {
      dbParts = {
        lock: D.createLock({
          put: (t) => d.doc(`locks/${t}`).set({ at: Date.now() }),
          list: async () => { const s = await d.collection('locks').limit(1000).get(); return s.metadata && s.metadata.fromCache ? null : s.docs.map((x) => x.id); },
          drop: (t) => d.doc(`locks/${t}`).delete(),
          later: true,
        }),
        windows: D.createWindowList({ write: (id, record) => d.doc(`windows/${id}`).set(record), remove: (id) => d.doc(`windows/${id}`).delete() }),
      };
      closeWithPage(dbParts.windows);
    }
    return dbParts;
  }
  // 画面を閉じる時に、窓の記録を外す。外せずに残っても、7 日で閉じた窓の物とみなす
  function closeWithPage(list) {
    window.addEventListener('pagehide', () => { list.close(); });
    window.addEventListener('pageshow', (e) => { if (e.persisted) { list.open(); list.note('', true); } });
  }

  // 使っている画像の名前。確かめられない時は null（何も消さない）。窓の記録を先に読む（data-files.js の used と同じ）
  async function usedInDb(d) {
    const all = async (name) => {
      const s = await d.collection(name).limit(1000).get();
      return (s.metadata && s.metadata.fromCache) || s.size >= 1000 ? null : s.docs;
    };
    const own = dbTools(d).windows;
    const out = new Set(own.names());
    const windows = await all('windows');
    if (!windows) return null;
    for (const x of windows) {
      if (x.id === own.id) continue;
      const v = x.data() || {};
      if (Date.now() - v.at > D.WINDOW_LIFE) { await d.doc(`windows/${x.id}`).delete(); continue; }
      if (!Array.isArray(v.images)) return null;
      v.images.forEach((n) => out.add(n));
    }
    const state = await readMeta(d, 'state');
    if (!state || !Array.isArray(state.order)) return null;
    const lists = await all('checklists'); // 並びにない手順書も含めて、すべて調べる
    if (!lists || state.order.some((id) => !lists.some((x) => x.id === docId(id)))) return null;
    let damagedAt = 0; // 一部が欠けた手順書のうち、一番後に保存した物の時刻
    for (const x of lists) {
      const v = x.data();
      const { text, lack } = await readSome(d, v, x.id);
      D.imageNames(text).forEach((n) => out.add(n));
      if (lack) damagedAt = Math.max(damagedAt, savedAt(v));
    }
    const meta = await all('meta');
    if (!meta) return null;
    for (const x of meta) D.imageNames(JSON.stringify(x.data())).forEach((n) => out.add(n));
    const copies = await all('safe'); // 止まっていた窓が書き換えた時に戻す内容
    if (!copies) return null;
    for (const x of copies) { const { value, path } = x.data() || {}; if (value) D.imageNames((await readSome(d, value, String(path).split('/').pop())).text).forEach((n) => out.add(n)); }
    // 欠けた部分にあった画像の名前は分からない。その手順書を最後に保存した時より前に加えた画像と、加えた時刻が分からない画像は、すべて残す
    return { has: (name, { addedAt, data }) => out.has(name) || (damagedAt > 0 && (!(addedAt > damagedAt + D.DAY) || !!data.found)) };
  }
  // 手順書を保存した時刻。書いた回の印（rev）の先頭に入っている。ない時（v1.2.0 まで）は、手順書を直した時刻
  function savedAt(v) {
    const at = parseInt(String(v.rev || '').split('-')[0], 36);
    return at > 1e12 && at < 1e13 ? at : Number(v.updatedAt) || Date.now();
  }
  // 読める部分だけを読む。lack は、欠けた部分がある時に true。欠けた部分の位置は「\0」にする
  async function readSome(d, v, key) {
    let text = String(v.c0 || '');
    let lack = false;
    for (let k = 1; k < (v.n || 1); k++) {
      const s = await d.doc(`chunks/${chunkKey(v, key)}~${k}`).get();
      if (!s.exists) lack = true;
      text += s.exists ? String(s.data().c || '') : '\0';
    }
    return { text, lack };
  }
  async function sweepDb(d) {
    try {
      await sweepWrites(d);
      await D.sweepImages({
        images: async () => {
          const snap = await d.collection('images').limit(1000).get();
          if (snap.metadata.fromCache || snap.size >= 1000) return null; // 多すぎる時は消さない（6 章）
          return snap.docs.filter((x) => IMG_NAME_RE.test(x.id)).map((x) => ({ name: x.id, addedAt: (x.data() || {}).addedAt, data: x.data() }));
        },
        used: () => usedInDb(d),
        stamp: (x) => d.doc(`images/${x.name}`).set(Object.assign({}, x.data, { addedAt: Date.now(), found: true })), // found: 加えた時刻ではなく、見つけた時刻
        remove: (x) => deleteChunked(d, `images/${x.name}`, x.name, x.data),
      });
    } catch (e) {
      console.warn('使っていない画像の削除に失敗しました（次の起動で再試行します）:', e);
    }
  }

  // この画面の並び（mine）と、保存先の並び（remote）を合わせる。どちらかだけにある手順書は、元の並びで前にある手順書の後に入れる
  function mergeOrder(mine, remote) {
    const put = (out, from, skip) => from.forEach((id, i) => {
      if (out.includes(id) || skip(id)) return;
      out.splice(i ? out.indexOf(from[i - 1]) + 1 || out.length : 0, 0, id);
    });
    const here = mine.filter((id) => !saved.gone.has(id));
    if (!sameJson(mine, saved.order)) { put(here, remote, (id) => saved.checklists.has(id) || saved.absent.has(id)); return here; }
    const out = remote.filter((id) => !saved.absent.has(id) && (!saved.checklists.has(id) || mine.includes(id)));
    put(out, here, () => false);
    return out;
  }
  // 項目ごとに、この画面で変えた物はこの画面の値、変えていない物は保存先の値にする
  function mergeSettings(mine, remote) {
    const out = Object.assign({}, remote);
    for (const k of new Set([...Object.keys(mine), ...Object.keys(saved.settings)])) {
      if (sameJson(mine[k], saved.settings[k])) continue;
      if (mine[k] === undefined) delete out[k]; else out[k] = mine[k];
    }
    return out;
  }

  async function saveToDb(d, json, force) {
    const state = JSON.parse(json);
    const list = Array.isArray(state.checklists) ? state.checklists : [];
    const order = list.map((c) => String(c.id));
    const settings = state.settings || { theme: 'auto' };
    const changed = list.map((c) => ({ id: String(c.id), c, text: JSON.stringify(c) })).filter((x) => { const p = saved.checklists.get(x.id); return !p || p.text !== x.text || attempts.has(x.id); }); // 書けたか分からない回がある時は、元の内容に戻していても書く
    const removed = [...saved.checklists.keys()].filter((id) => !order.includes(id));
    if (!changed.length && !removed.length && sameJson(order, saved.order) && sameJson(settings, saved.settings)) return { ok: true };
    return withGuard(d, 'state', async (g) => {
      const both = [...changed, ...removed.map((x) => ({ id: x, text: null }))];
      const [state0, ...snaps] = await Promise.all([readMeta(d, 'state'), ...both.map((x) => d.doc(`checklists/${docId(x.id)}`).get())]);
      const meta = g.base('meta/state', state0) || {};
      const remote = Array.isArray(meta.order) ? meta.order.map(String) : [];
      // この画面で変えた手順書を、読み込んだ後にほかの窓が変えていた時は、何も書かずに選んでもらう（6.3 と同じ）
      const heads = new Map();
      for (const [i, { id, text }] of both.entries()) {
        const key = docId(id);
        const v = g.base(`checklists/${key}`, snaps[i].exists ? snaps[i].data() : null);
        heads.set(id, v);
        const p = saved.checklists.get(id);
        const known = p ? stampOf(v) === p.stamp : !v || !remote.includes(id);
        if (force || known || (v && (attempts.get(id) || []).some((x) => x.rev === v.rev)) || (!v && text === null)) continue;
        const now = v ? await readParts(d, v, key).catch((e) => { if (e && e.code === 'damaged') return null; throw e; }) : null; // 印が違っても、内容が同じなら、ほかの窓の変更ではない
        if (now === null || (now !== text && now !== (p && p.text))) return { ok: false, conflict: true, error: CONFLICT_TEXT };
      }
      const done = []; // 書いたことを、最後に確かめてから覚える
      for (const { id, c, text } of changed) {
        const key = docId(id);
        const old = heads.get(id);
        const tries = attempts.get(id) || [];
        attempts.set(id, tries);
        const last = tries[tries.length - 1];
        const retry = !!last && last.text === text;
        const rev = retry ? last.rev : D.uid();
        if (retry) last.retry = true;
        else { if (last) last.text = null; tries.push({ rev, text }); }
        const extra = { id, updatedAt: c.updatedAt || Date.now(), rev, k: `${key}~${rev}` };
        const n = await writeChunked(d, `checklists/${key}`, extra.k, text, extra, old && !retry && { n: old.n, key: chunkKey(old, key) }, { set: g.set, retry, beat: g.beat });
        done.push([id, { text, stamp: stampOf(Object.assign(extra, { n })) }]);
      }
      for (const [id] of done) saved.gone.delete(id);
      for (const id of saved.checklists.keys()) if (!remote.includes(id) && !changed.some((x) => x.id === id)) saved.gone.add(id);
      for (const id of saved.absent) if ((await d.doc(`checklists/${docId(id)}`).get()).exists) saved.absent.delete(id); // 開く時に、ほかの窓が書いている途中だった物
      const next = { order: mergeOrder(order, remote), settings: mergeSettings(settings, meta.settings || {}) };
      if (!sameJson(next, { order: remote, settings: meta.settings })) await g.set('meta/state', Object.assign({}, next, { savedAt: Date.now(), rev: D.uid() }));
      for (const id of removed) {
        const key = docId(id);
        if (heads.get(id)) await deleteChunked(d, `checklists/${key}`, key, heads.get(id), g.del);
      }
      await g.check();
      for (const [id, x] of done) {
        saved.checklists.set(id, x);
        const tries = attempts.get(id) || [];
        if (tries.length > 1 || (tries[0] && tries[0].retry)) { // 失敗した回の、使わない 2 件目以降
          for (const t of tries) {
            const note = d.doc(`writes/${docId(id)}~${t.rev}`);
            note.get().then((s) => (s.exists ? cleanWrite(d, note, s.data()) : null)).catch(() => {});
          }
        }
        attempts.delete(id);
      }
      for (const id of removed) { saved.checklists.delete(id); saved.gone.delete(id); }
      saved.order = order;
      saved.settings = settings;
      return { ok: true };
    });
  }

  // 鍵を取って書く。work(g) は、g.set(path, 値〔rev を入れる〕)・g.del(path) で書き、終わりに g.check() を呼ぶ。
  // 直前と終わりに鍵を確かめ、読み直して自分の内容かを確かめる。止まっていた窓の印を外した後は、控え（safe/）も書く。
  // 止まっていた窓が後から書いた物は、次に鍵を取った窓が、work の前に控えから戻す（決まりは data-files.js の「控え」）。
  // 書いた窓は、値の by（鍵の順番の名前）で見分ける
  const overs = new Map(); // 書いた後に鍵を失っていた回の順番。次に鍵を取った時に、後始末をする
  const revOf = (s) => (s.exists ? s.data().rev || '' : null);
  async function withGuard(d, name, work) {
    return dbTools(d).lock.run(name, async (hold) => {
      const g = guardOf(d, hold, hold.taken.length ? await safesIn(d) : []);
      const back = await toRestore(d, hold.taken, g.safes);
      for (const x of back) await (x.gone ? g.del(x.path) : g.set(x.path, x.value));
      if (back.length) await g.check();
      if (overs.has(name)) {
        const known = await hold.forget(overs.get(name));
        overs.delete(name);
        if (!known) throw D.fail('untraced', D.UNTRACED);
      }
      return work(g);
    }).catch((e) => { if (e && e.code === 'overlap') overs.set(name, e.place); throw e; });
  }
  function guardOf(d, hold, safes) {
    const wrote = new Map(); // path → rev（消した時は null）
    const write = async (path, value) => {
      let safe = null;
      if (hold.taken.length) {
        safe = { id: D.uid(), seq: D.nextSeq(safes.filter((x) => x.path === path)), path, place: hold.place, taken: hold.taken, gone: !value, value, at: Date.now() };
        const { id, ...record } = safe;
        await d.doc(`safe/${id}`).set(record);
        safes.push(safe);
      }
      const old = safes.filter((x) => x.path === path && x !== safe);
      try { await hold(); } catch (e) {
        if (safe) { safes.splice(safes.indexOf(safe), 1); await d.doc(`safe/${safe.id}`).delete().catch(() => {}); } // 本体に書いていない
        throw e;
      }
      hold.wrote = true;
      wrote.set(path, value ? value.rev : null);
      if (value) await d.doc(path).set(Object.assign({}, value, { by: hold.place })); else await d.doc(path).delete();
      if (safe) await each(old.length, (i) => d.doc(`safe/${old[i].id}`).delete().then(() => { safes.splice(safes.indexOf(old[i]), 1); }, () => {}));
    };
    return {
      safes,
      beat: hold.beat,
      // 編集の元にする値を確かめる。鍵を取った後の比較と、この読み込みの間に、止まっていた窓が書くことがある。その時は、初めからやり直す
      base(path, v) {
        if (restoreFor(path, v, hold.taken, safes)) throw D.fail('changed', '止まっていた窓が書いた古い内容を読んだため、保存しませんでした。');
        return v;
      },
      set: write,
      del: (path) => write(path, null),
      async check() {
        const [, ...now] = await Promise.all([hold(), ...[...wrote.keys()].map((path) => d.doc(path).get())]);
        if ([...wrote.values()].some((rev, i) => revOf(now[i]) !== rev)) throw D.fail('changed', 'ほかの窓が同時に保存したため、保存を確かめられませんでした。');
      },
    };
  }
  async function safesIn(d) {
    const s = await d.collection('safe').limit(1000).get();
    if (s.metadata && s.metadata.fromCache) throw D.fail('unsure', '保存先の返事を確かめられませんでした。');
    return s.docs.map((x) => Object.assign({}, x.data(), { id: x.id })).filter((x) => x.path && Array.isArray(x.taken));
  }
  // 止まっていた窓に書き換えられたか、消された物の控え
  async function toRestore(d, taken, safes) {
    const paths = [...new Set(safes.map((x) => x.path))];
    const now = await Promise.all(paths.map((path) => d.doc(path).get()));
    return paths.map((path, i) => restoreFor(path, now[i].exists ? now[i].data() : null, taken, safes)).filter(Boolean);
  }
  // 読んだ値 v（ない時は null）が、止まっていた窓の書いた古い物の時に、戻す控え。戻さなくてよい時は null
  function restoreFor(path, v, taken, safes) {
    const own = safes.filter((x) => x.path === path);
    const best = D.bestSafe(own, taken);
    if (!best) return null;
    if (!v) return best.gone ? null : best;
    return taken.includes(v.by) && D.beaten(v.by, own) ? best : null;
  }
  // 鍵を取らずに読む時に、止まっていた窓が書き換えた物を、先に戻す。戻した時は true
  async function settle(d, name) {
    const s = await d.collection('locks').limit(1000).get();
    const taken = D.takenIn(name, s.docs.map((x) => x.id)).filter(D.recent).map((x) => x.place);
    if (!taken.length || !(await toRestore(d, taken, await safesIn(d))).length) return false;
    await D.again(() => withGuard(d, name, async () => {}));
    return true;
  }
  // settle と同時に読み、戻した時だけ読み直す（ふだんの待ちを増やさないため）
  async function readSettled(d, name) {
    const [v, back] = await Promise.all([readMeta(d, name), settle(d, name)]);
    return back ? readMeta(d, name) : v;
  }

  const dbStorage = {
    async load() {
      try {
        const d = await getDb();
        const { windows } = dbTools(d);
        await withTimeout(windows.open(), 10000, 'timeout').catch(() => {});
        const meta = await readSettled(d, 'state');
        if (!meta) { windows.note('', true); return { ok: true, json: null }; }
        const checklists = [];
        const lacking = [];
        const order = (Array.isArray(meta.order) ? meta.order : []).map(String);
        for (const id of order) {
          const key = docId(id);
          try {
            const r = await readChunked(d, `checklists/${key}`, key);
            if (!r) { saved.absent.add(id); continue; }
            checklists.push(JSON.parse(r.text));
            saved.checklists.set(id, { text: r.text, stamp: stampOf(r.meta) });
          } catch (e) {
            if (!(e instanceof SyntaxError) && !(e && e.code === 'damaged')) throw e;
            lacking.push(id); // 並びとデータベースには残す（saved に入れないため、保存の時に消えない）
          }
        }
        if (lacking.length) damaged = await lookDamaged(d, lacking);
        const state = { checklists, settings: meta.settings || { theme: 'auto' } };
        const json = JSON.stringify(state);
        saved.order = checklists.map((c) => String(c.id));
        saved.settings = JSON.parse(JSON.stringify(state.settings));
        windows.note(json, true);
        setTimeout(() => sweepDb(d), GC_DELAY_MS);
        return { ok: true, json };
      } catch (e) {
        loadFailed = errText(e);
        return { ok: false, error: loadFailed };
      }
    },
    async save(json, opts) {
      try {
        const d = await getDb();
        dbTools(d).windows.note(json);
        return await D.again(() => saveToDb(d, json, !!(opts && opts.force)));
      } catch (e) {
        if (e && e.code === 'untraced') return { ok: false, conflict: true, error: CONFLICT_TEXT };
        return { ok: false, code: e && e.code, error: e && e.code === 'quota_exceeded' ? 'データベースの容量の上限に達しました。使っていない手順書や画像を削除してください。' : errText(e) };
      }
    },
    async imageSave(dataUrl) {
      try {
        const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl || ''));
        if (!m) return { ok: false, error: '対応していない画像形式です。' };
        const d = await getDb();
        const name = crypto.randomUUID() + '.' + (m[1] === 'png' ? 'png' : 'jpg');
        dbTools(d).windows.note('img:' + name);
        await writeChunked(d, `images/${name}`, name, m[2], { mime: 'image/' + m[1], addedAt: Date.now() }, null);
        return { ok: true, ref: 'img:' + name };
      } catch (e) {
        return { ok: false, error: errText(e) };
      }
    },
    async imageGet(ref) {
      try {
        const name = String(ref || '').replace(/^img:/, '');
        if (!IMG_NAME_RE.test(name)) return { ok: false, error: '画像参照が不正です。' };
        const d = await getDb();
        const r = await readChunked(d, `images/${name}`, name);
        if (!r) return { ok: false, missing: true, error: '画像が見つかりません。' };
        return { ok: true, dataUrl: `data:${r.meta.mime || 'image/jpeg'};base64,${r.text}` };
      } catch (e) {
        return { ok: false, missing: !!e && e.code === 'damaged', error: errText(e) };
      }
    },
    async imageDelete(ref) {
      try {
        const name = String(ref || '').replace(/^img:/, '');
        if (!IMG_NAME_RE.test(name)) return { ok: false, error: '画像参照が不正です。' };
        const d = await getDb();
        const s = await d.doc(`images/${name}`).get();
        if (s.exists) await deleteChunked(d, `images/${name}`, name, s.data());
        return { ok: true };
      } catch (e) {
        return { ok: false, error: errText(e) };
      }
    },
    // 入力中の文字の控え（index.html の CLMDrafts。localStorage が使えない時だけ使う）。text が null の時は消す
    async draftPut(id, text) {
      const doc = (await getDb()).doc(`drafts/${docId(id)}`);
      if (text === null) { await doc.delete(); return; }
      if (new TextEncoder().encode(JSON.stringify(text)).length > CHUNK) throw new Error('控えが 1 件の上限を超えました');
      await doc.set({ at: Date.now(), text });
    },
    async draftList() {
      const s = await (await getDb()).collection('drafts').limit(100).get();
      return s.docs.map((x) => ({ id: x.id, text: (x.data() || {}).text }));
    },
    // 名寄せ辞書・Claudeメモリなどの記録（docs/spec-ai-knowledge.md 2.1）。読めない時・書けない時は例外を投げる。
    // 書く時は、鍵を取って読み直し、ほかの窓が登録した行に、この窓の変更を合わせる（CLMRecords.mergeOf）
    async knowledgeGet(name) { return readSettled(await getDb(), name); },
    async knowledgeSave(name, record) {
      const d = await getDb();
      const merge = mergeOf(record);
      await D.pressAgain(D.again(() => withGuard(d, name, async (g) => {
        const next = merge ? merge(g.base(`meta/${name}`, await readMeta(d, name))) : record;
        await g.set(`meta/${name}`, Object.assign({}, next, { rev: D.uid() }));
        await g.check();
      })));
    },
  };
  // 一部が欠けた手順書 { lists: [{ id, title, stamp, rescued }] }。［このまま残す］を押した物（meta/kept_damaged）は、もう一度は知らせない
  async function lookDamaged(d, ids) {
    try {
      const kept = ((await d.doc('meta/kept_damaged').get()).data() || {}).lists || {};
      const lists = [];
      for (const id of ids) {
        const key = docId(id);
        const snap = await d.doc(`checklists/${key}`).get();
        if (!snap.exists || kept[key] === stampOf(snap.data())) continue;
        const rescued = D.rescueChecklist((await readSome(d, snap.data(), key)).text);
        lists.push({ id: key, title: rescued.title, stamp: stampOf(snap.data()), rescued });
      }
      return lists.length ? { lists, kept } : null;
    } catch (e) {
      return { lists: ids.map((id) => ({ id: docId(id), title: '', stamp: '', rescued: null })), kept: {} };
    }
  }
  const mergeOf = (record) => (window.CLMRecords && window.CLMRecords.mergeOf ? window.CLMRecords.mergeOf(record) : null);
  let damaged = null; // 壊れていたデータ（clm:ready の後に知らせる）

  // ---- パソコンのファイル（6.1）: アプリとしてインストールした時 ---------------------------
  // デスクトップ版（storage.js）と同じフォルダの checklists.json と images/ を、同じ形で読み書きする。
  // 読み込んだ後にほかのアプリが保存していた時は書かずに { conflict: true } を返す（6.3。index.html の FileAdapter が受ける）。
  const trimDir = (p) => String(p || '').trim().replace(/[\\/]+$/, '');
  const isWinDir = (p) => typeof p === 'string' && /^([A-Za-z]:\\|\\\\)/.test(p);
  const sameDir = (a, b) => trimDir(a).toLowerCase() === trimDir(b).toLowerCase();
  const hasData = async (fs, dir) => { try { return await fs.exists(dir + '\\checklists.json'); } catch (_) { return false; } };
  // 利用者が［デスクトップ版のデータを開く］で選んだ場所を覚えるファイル（6.1）。%APPDATA% が別の場所でも読めるよう、いつもホームの下に置く
  const placeFile = (home) => home + '\\AppData\\Roaming\\CheckListMaker\\claude-data-location.json';
  async function readPlace(fs, home) {
    for (const file of [placeFile(home), placeFile(home) + '.bak']) {
      try {
        const v = JSON.parse(await fs.readFile(file, 'utf8'));
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      } catch (_) { /* ない・読めない時は、1 つ前の内容か既定 */ }
    }
    return {};
  }

  // デスクトップ版（Electron の userData）のデータのフォルダ。lost は、覚えた場所にデータがなく、別の場所を開く時の、覚えた場所
  async function desktopDataDir(desktop) {
    const platform = await desktop.os.platform();
    const home = trimDir(await desktop.os.homedir());
    if (platform !== 'win32') return { dir: home + (platform === 'darwin' ? '/Library/Application Support' : '/.config') + '/CheckListMaker/data', sep: '/' };
    const chosen = trimDir((await readPlace(desktop.fs, home)).dataDir);
    if (isWinDir(chosen) && await hasData(desktop.fs, chosen)) return { dir: chosen, sep: '\\' };
    const dir = await usualDataDir(desktop, home);
    return { dir, sep: '\\', lost: isWinDir(chosen) && !sameDir(chosen, dir) ? chosen : null };
  }
  // 決まった場所にデータがあれば、そこを使う。%APPDATA% を調べるための cmd.exe は、画面を開くたびには起動しない
  // （起動の間に窓が手前に出て、利用者が打っている文字を奪う場合があるため。11.5）。本物の場所との違いは、checkDataPlace で見つける
  async function usualDataDir(desktop, home) {
    const usual = home + '\\AppData\\Roaming';
    const usualDir = usual + '\\CheckListMaker\\data';
    if (await hasData(desktop.fs, usualDir)) return usualDir;
    let base = '';
    try {
      const r = await desktop.childProcess.exec('echo %APPDATA%', { timeout: 5000 });
      base = trimDir(r && r.stdout);
    } catch (_) { /* 下の既定の場所を使う */ }
    if (!isWinDir(base) || base.includes('%')) base = usual;
    return base + '\\CheckListMaker\\data';
  }

  // 読み書きと画像の削除の中身は、デスクトップ版（storage.js）と共用の data-files.js にある
  function makeFileStorage(fs, dir, sep) {
    const join = (...p) => p.join(sep);
    const imagesDir = join(dir, 'images');
    const imageName = (ref) => {
      const name = String(ref || '').replace(/^img:/, '');
      return IMG_NAME_RE.test(name) ? name : null;
    };
    const files = D.createFiles(fs, sep);
    const state = files.createState(dir);
    const images = files.createImages(dir);
    const knowledgeFile = join(dir, 'claude-knowledge.json');
    const knowledgeOpts = { rescue: D.rescueKnowledge, onBroken: (b) => showDamaged(Object.assign({ records: true }, b)) };
    closeWithPage(images);

    return {
      dir,
      async load() {
        try {
          await fs.mkdir(imagesDir, { recursive: true });
          await images.open();
          const { json, broken } = await state.load();
          images.note(json, true);
          if (json != null) setTimeout(() => images.sweep(), GC_DELAY_MS);
          return broken ? { ok: true, json, broken } : { ok: true, json };
        } catch (e) {
          return { ok: false, error: errText(e) };
        }
      },
      async save(json, opts) {
        if (typeof json !== 'string' || !json) return { ok: false, error: '保存データが不正です。' };
        images.note(json);
        return state.save(json, !!(opts && opts.force)).catch((e) => ({ ok: false, code: e && e.code, error: errText(e) }));
      },
      async imageSave(dataUrl) {
        try {
          const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl || ''));
          if (!m) return { ok: false, error: '対応していない画像形式です。' };
          await fs.mkdir(imagesDir, { recursive: true });
          const name = crypto.randomUUID() + '.' + (m[1] === 'png' ? 'png' : 'jpg');
          images.note('img:' + name);
          await fs.writeFile(join(imagesDir, name), m[2], 'base64');
          return { ok: true, ref: 'img:' + name };
        } catch (e) {
          return { ok: false, error: errText(e) };
        }
      },
      async imageGet(ref) {
        try {
          const name = imageName(ref);
          if (!name) return { ok: false, error: '画像参照が不正です。' };
          const b64 = await fs.readFile(join(imagesDir, name), 'base64');
          return { ok: true, dataUrl: `data:${name.endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,${b64}` };
        } catch (e) {
          return { ok: false, missing: /^ENOENT/.test(errText(e)), error: errText(e) };
        }
      },
      async imageDelete(ref) {
        try {
          const name = imageName(ref);
          if (!name) return { ok: false, error: '画像参照が不正です。' };
          await fs.rm(join(imagesDir, name));
          return { ok: true };
        } catch (e) {
          return { ok: false, error: errText(e) };
        }
      },
      async draftPut(id, text) {
        const file = join(dir, 'drafts', `${id}.json`);
        if (text === null) { await fs.rm(file).catch((e) => { if (!/^ENOENT/.test(errText(e))) throw e; }); return; }
        await fs.mkdir(join(dir, 'drafts'), { recursive: true });
        await fs.writeFile(file, text, 'utf8');
      },
      async draftList() {
        const names = await fs.readdir(join(dir, 'drafts')).catch(() => []);
        const list = names.map((x) => String((x && x.name) || x)).filter((n) => /^\w+\.json$/.test(n));
        return Promise.all(list.map(async (n) => ({ id: n.slice(0, -5), text: await fs.readFile(join(dir, 'drafts', n), 'utf8') })));
      },
      // 本体が壊れている時だけ .bak を使う。使用中などで読めない時は、直前の登録が失われるため、.bak を使わずに例外を投げる（data-files.js の read）
      async knowledgeGet(name) { return ((await files.read(knowledgeFile, knowledgeOpts)).value || {})[name] || null; },
      async knowledgeSave(name, record) {
        const merge = mergeOf(record);
        await D.pressAgain(files.update(knowledgeFile, (all) => Object.assign(all, { [name]: merge ? merge(all[name] || null) : record }), knowledgeOpts));
      },
    };
  }

  // 許可を求める窓の見た目（本体の .btn を使う）
  const ACCESS_CSS = `
  .artifact-access-overlay { position: fixed; inset: 0; z-index: 10000; display: flex; align-items: center; justify-content: center;
    background: rgba(0, 0, 0, 0.35); padding: 16px; }
  .artifact-access-box { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 10px;
    box-shadow: var(--shadow); max-width: 520px; padding: 20px 22px; display: grid; gap: 12px; line-height: 1.6; }
  .artifact-access-box h2 { margin: 0; font-size: 1.1rem; }
  .artifact-access-box p { margin: 0; }
  .artifact-access-box .artifact-access-error { color: var(--danger); }
  .artifact-access-box .artifact-access-error:empty { display: none; }
  .artifact-access-buttons { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
  `;
  function addAccessCss() {
    if (document.getElementById('artifact-access-css')) return;
    const st = document.createElement('style');
    st.id = 'artifact-access-css';
    st.textContent = ACCESS_CSS;
    document.head.appendChild(st);
  }

  // ---- 保存先を選ぶ（6 章） -----------------------------------------------------------
  // アプリとしてインストールした画面で、パソコンのファイルを使う許可がある時はパソコンのファイル（6.1）、
  // それ以外はデータベース（6.2）。データベースにした時は、理由と次にできることを画面の上に表示する。
  let desktopPromise = null;
  // Claude のデスクトップアプリの中では、閉じる前のブラウザの確認を出さない。確認の窓が出ず、理由を示さないまま閉じられなくなることがあるため
  let inBrowser = !/Electron/.test(navigator.userAgent);
  const getDesktop = () => {
    if (!desktopPromise) desktopPromise = withTimeout(use('desktop'), 20000, 'timeout').catch(() => null).then((x) => { if (x) inBrowser = false; return x; });
    return desktopPromise;
  };
  // 'unavailable' は、アプリがサインイン中などで、まだ分からない時にも返るため、少し待って確かめ直す
  async function fullAccessState(desktop) {
    let st = 'unavailable';
    for (let i = 0; i < 10; i++) {
      try { st = await desktop.permissions.state('full-access'); } catch (_) { st = 'unavailable'; }
      if (st !== 'unavailable') return st;
      await sleep(500);
    }
    return st;
  }
  // 許可を求める前に、何に使うかを示し、使う人がボタンを押してから Claude の確認の窓を開く
  function askFullAccess(desktop) {
    addAccessCss();
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'artifact-access-overlay';
      const box = document.createElement('div');
      box.className = 'artifact-access-box';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      const h = document.createElement('h2');
      h.textContent = 'パソコンのファイルを使う許可';
      const p = document.createElement('p');
      p.textContent = 'デスクトップ版の CheckListMaker と同じデータ（手順書と画像）を、このパソコンのフォルダから読み書きします。［許可する］を押すと、Claude が許可を確かめる窓を開きます。';
      const err = document.createElement('p');
      err.className = 'artifact-access-error';
      const row = document.createElement('div');
      row.className = 'artifact-access-buttons';
      const ok = document.createElement('button');
      ok.className = 'btn primary';
      ok.textContent = '許可する';
      const skip = document.createElement('button');
      skip.className = 'btn';
      skip.textContent = '許可しないで開く';
      // 入力先は、窓の中に置く。Tab は窓の中で回す
      box.tabIndex = -1;
      box.style.outline = 'none';
      const inside = (e) => {
        if (!wrap.isConnected) { window.removeEventListener('keydown', inside, true); return; }
        const list = [ok, skip].filter((b) => !b.disabled);
        const at = list.indexOf(document.activeElement);
        if (e.key === 'Tab') { e.preventDefault(); (list[(at + (e.shiftKey ? list.length - (at < 0 ? 0 : 1) : 1)) % list.length] || box).focus(); }
        else if (!wrap.contains(document.activeElement)) { e.preventDefault(); box.focus(); }
      };
      window.addEventListener('keydown', inside, true);
      const done = (st) => { wrap.remove(); resolve(st); };
      ok.addEventListener('click', async () => {
        box.focus(); // 押せなくなるボタンに、入力先を残さない
        ok.disabled = skip.disabled = true;
        ok.setAttribute('aria-busy', 'true'); // 処理中のボタンは薄くしない（index.html の .btn[aria-busy]）
        try {
          const map = await desktop.permissions.request(['full-access']);
          const st = map && map['full-access'];
          if (st === 'granted' || st === 'denied' || st === 'unavailable') return done(st);
          err.textContent = '許可を確かめられませんでした。もう一度、［許可する］を押してください。';
        } catch (e) {
          err.textContent = `許可を確かめられませんでした（${reason(e)}）。もう一度、［許可する］を押してください。`;
        }
        ok.disabled = skip.disabled = false;
        ok.removeAttribute('aria-busy');
      });
      skip.addEventListener('click', () => done('prompt'));
      row.append(ok, skip);
      box.append(h, p, err, row);
      wrap.append(box);
      document.body.appendChild(wrap);
      ok.focus();
    });
  }

  let notice = null; // データベースにした理由（clm:ready の後に画面の上に表示する）
  async function chooseStorage() {
    const desktop = await getDesktop();
    if (!desktop || !desktop.fs || !desktop.permissions) {
      notice = { kind: 'install', desktop };
      return dbStorage;
    }
    setAppIcon(desktop);
    let st = await fullAccessState(desktop);
    if (st === 'prompt') st = await askFullAccess(desktop);
    if (st !== 'granted') {
      notice = { kind: st, desktop };
      return dbStorage;
    }
    try {
      const { dir, sep, lost } = await desktopDataDir(desktop);
      if (lost) notice = { kind: 'lost', lost, dir, desktop };
      recorderPlan = { desktop, dir, sep };
      filesDesktop = desktop;
      return makeFileStorage(desktop.fs, dir, sep);
    } catch (e) {
      notice = { kind: 'error', detail: errText(e), desktop };
      return dbStorage;
    }
  }

  let filesDesktop = null; // パソコンのファイルを使う許可がある時の desktop（PDF に保存で Edge を動かす。7.1）

  // ---- キャプチャ撮影（11 章）: パソコンのフォルダに保存する Windows の画面だけ ----------------
  // window.recorderAPI（デスクトップ版の preload と同じ形）を作る。index.html はこれがある時だけ［キャプチャ撮影］を押せる。
  const RECORDER_NEEDS_FILES = 'キャプチャ撮影は、アプリとしてインストールし、パソコンのファイルを使う許可をした時に使えます。';
  const RECORDER_NEEDS_WINDOWS = 'Claude 版のキャプチャ撮影は Windows で使えます。';
  window.recorderUnavailableReason = RECORDER_NEEDS_FILES;
  let recorderPlan = null;
  let preparingBar = null; // 録画ガジェットの準備の間の通知
  let windowBar = null; // 準備の間に別の窓が出たことの通知
  const PREPARING = '録画ガジェットを準備しています。';
  const PREPARING_LONG = `${PREPARING}表示されるまで、数秒かかります。`; // 保存した物がなく、コンパイルから始める時（11.6）
  const PREPARING_WINDOW = '録画ガジェットを準備しているため、表示されるまで、文字を打たないでください（別の窓が一瞬手前に出ることがあります）。';
  const WINDOW_NOTE = '録画ガジェットの準備中に、別の窓が手前に出ました。その間に打った文字は、入っていないことがあります。';
  const WINDOW_NOTE_SECONDS = 10; // 画面が見えている間だけ数える（録画ガジェットを開くと、この画面を最小化するため）

  // ---- デスクトップ版のデータが、別の場所にある時（6.1） ----------------------------------------
  // 画面を開く時は、窓が手前に出るのを避けるため、本物の %APPDATA% を調べない。録画ガジェットなどの返事で場所が分かった時に比べる。
  // 自動では切り替えない。今開いているデータは、消さず、書き換えない
  let placeChecked = false;
  // 画面を読み込み直す前に、入力中の文字と変更をすべて保存する。保存できない時は例外を投げる
  async function saveAll() {
    await window.clmFlushBeforeUnload();
    const { adapter } = window.__clmApp.store;
    if (adapter && (adapter.conflict || adapter.lastError)) throw new Error('今開いているデータに、保存できていない変更があります');
  }
  async function checkDataPlace(appData) {
    if (placeChecked || !recorderPlan) return;
    placeChecked = true;
    const { desktop, dir } = recorderPlan;
    const real = trimDir(appData) + '\\CheckListMaker\\data';
    if (sameDir(real, dir) || !(await hasData(desktop.fs, real)) || await isSameFolder(desktop.fs, dir, real)) return;
    const text = (s) => `${s}\n今開いているデータ: ${dir}\nデスクトップ版のデータ: ${real}`;
    const n = noticeBar(text('デスクトップ版のデータは、別の場所にあります。開いても、今のデータは消えません。'), { warn: true, cls: 'artifact-place-notice' });
    n.add('デスクトップ版のデータを開く', async (b) => {
      const rec = window.recorderAPI;
      if (rec && rec.__active && rec.__active()) { n.say(text('録画ガジェットを閉じてから、もう一度押してください。')); return; }
      b.disabled = true;
      try {
        await saveAll(); // 今開いているデータの、入力中の文字を先に保存する
        if (rec && rec.__idle) await rec.__idle();
        const home = trimDir(await desktop.os.homedir());
        const file = placeFile(home);
        await D.createFiles(desktop.fs, '\\').update(file, (v) => Object.assign(v, { dataDir: real }));
      } catch (e) {
        b.disabled = false;
        n.say(text(`切り替えられませんでした（${reason(e)}）。`));
        return;
      }
      reloadWhenIdle((why) => { b.disabled = false; n.say(text(`画面を読み込み直していません（${why}）。`)); });
    });
  }
  // 画面を読み込み直す。利用者がほかの欄で打っている時は、通知の［読み込み直す］を押した時に行う。待つ間に打った字も、すべて保存できてから
  // 読み込み直す。保存できない時は、読み込み直さずに refuse(理由) を呼ぶ
  async function reloadWhenIdle(refuse) {
    if (!(await window.__clmApp.whenAsked('設定を変えました。画面を読み込み直すと、使えます。', '読み込み直す'))) return;
    try { await saveAll(); } catch (e) { refuse(errText(e)); return; }
    window.clmReload();
  }
  // 2 つの場所が、同じフォルダを指しているか（会社の設定で、フォルダがつながっている時）。片方に置いた空のファイルが、もう片方に見えるかで調べる
  async function isSameFolder(fs, a, b) {
    const name = `\\claude-same-${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
      await fs.writeFile(a + name, '', 'utf8');
      return await fs.exists(b + name);
    } catch (_) {
      return false;
    } finally {
      await fs.rm(a + name).catch(() => {});
    }
  }
  async function setupRecorder() {
    if (!recorderPlan) return;
    const { desktop, dir, sep } = recorderPlan;
    try {
      if ((await desktop.os.platform()) !== 'win32') {
        window.recorderUnavailableReason = RECORDER_NEEDS_WINDOWS;
        return;
      }
      if (!window.CLMRecorder) return;
      let homeDir = '';
      try { homeDir = String(await desktop.os.homedir()).replace(/[\\/]+$/, ''); } catch (_) { /* 空のまま */ }
      window.recorderAPI = window.CLMRecorder.create({
        desktop,
        sep,
        userDataDir: dir.slice(0, dir.lastIndexOf(sep)), // ...\CheckListMaker\data の 1 つ上
        homeDir,
        notify: (text) => noticeBar(text, { warn: true, urgent: true }),
        onPreparing: (on, shown) => {
          for (const x of [preparingBar, windowBar]) if (x) window.CLMNotice.drop(x.bar);
          windowBar = null;
          preparingBar = on ? noticeBar(shown ? PREPARING_WINDOW : PREPARING, { closable: false, urgent: true, cls: 'artifact-recorder-preparing' }) : null;
        },
        onCompiling: () => { if (preparingBar && preparingBar.msg.textContent === PREPARING) preparingBar.say(PREPARING_LONG); },
        onShownWindow: () => {
          const { bar } = windowBar = noticeBar(WINDOW_NOTE, { urgent: true, cls: 'artifact-recorder-window' });
          let left = WINDOW_NOTE_SECONDS;
          const timer = setInterval(() => {
            if (document.hidden && bar.isConnected) return;
            left -= 1;
            if (left > 0 && bar.isConnected) return;
            clearInterval(timer);
            window.CLMNotice.drop(bar);
          }, 1000);
        },
        onAppData: (p) => { checkDataPlace(p).catch((e) => console.warn('デスクトップ版のデータの場所を確かめられませんでした:', e)); },
      });
    } catch (e) {
      console.error('キャプチャ撮影を準備できませんでした:', e);
    }
  }

  let backend = dbStorage;
  const storageAPI = {
    available: true,
    async load() {
      backend = await chooseStorage();
      if (backend !== dbStorage) {
        const r = await backend.load();
        if (r.ok) {
          await setupRecorder();
          setupPdf();
          return r;
        }
        notice = { kind: 'error', detail: r.error };
        backend = dbStorage;
      }
      return dbStorage.load();
    },
    save: (json, opts) => backend.save(json, opts),
    imageSave: (dataUrl) => backend.imageSave(dataUrl),
    imageGet: (ref) => backend.imageGet(ref),
    imageDelete: (ref) => backend.imageDelete(ref),
    knowledgeGet: (name) => backend.knowledgeGet(name),
    knowledgeSave: (name, record) => { const work = Promise.resolve(backend.knowledgeSave(name, record)); return window.__clmApp ? window.__clmApp.showSaving(work) : work; },
    draftPut: (id, text) => backend.draftPut(id, text),
    draftList: () => backend.draftList(),
    onWaiting: (fn) => D.onWait(fn),
    // 保存できていない変更がある時に、閉じる前のブラウザの確認を出すか（index.html の beforeunload）
    confirmClose: () => inBrowser,
    // 今の保存先（試験と画面の表示用）: 'files' か 'db'
    get kind() { return backend === dbStorage ? 'db' : 'files'; },
    get dir() { return backend.dir || ''; },
  };
  window.storageAPI = storageAPI;

  // ---- 画面の上に表示する通知（6 章） -----------------------------------------------------
  const DB_NOTE = '今は、デスクトップ版とは別に、Claude のデータベースに保存しています。';
  function noticeBar(text, { warn = false, closable = true, urgent = false, cls = 'artifact-storage-notice' } = {}) {
    const rank = urgent ? 'urgent' : ['artifact-storage-notice', 'artifact-place-notice'].includes(cls) ? 'place' : 'normal'; // 保存先とデータの場所の知らせは、保存の問題が終わってから出す
    const bar = document.createElement('div');
    bar.className = 'app-notice-bar ' + cls + (warn ? ' warn' : '');
    bar.setAttribute('role', warn ? 'alert' : 'status');
    const msg = document.createElement('span');
    msg.className = 'app-notice-text';
    window.CLMNotice.text(msg, text);
    bar.append(msg);
    if (closable) {
      const x = document.createElement('button');
      x.className = 'btn';
      x.textContent = '閉じる';
      x.addEventListener('click', () => window.CLMNotice.drop(bar));
      bar.append(x);
    }
    window.CLMNotice.show(bar, { rank }); // 利用者が打っている欄を動かさない（index.html）
    return { bar, msg, say: (s) => window.CLMNotice.when(msg, () => window.CLMNotice.text(msg, s)), add(label, fn) {
      const b = document.createElement('button');
      b.className = 'btn';
      b.textContent = label;
      b.addEventListener('click', () => fn(b));
      bar.insertBefore(b, msg.nextSibling);
      return b;
    } };
  }
  async function showInstallNotice(desktop) {
    const install = desktop && desktop.install;
    let st = 'unavailable';
    try { if (install) st = await install.state(); } catch (_) { /* 'unavailable' のまま */ }
    if (st === 'installed' && install.open) {
      const n = noticeBar('デスクトップ版と同じデータ（手順書と画像）は、インストールしたアプリで開くと使えます。' + DB_NOTE);
      n.add('アプリを開く', (b) => install.open().catch(() => { b.disabled = true; }));
    } else if (st === 'available') {
      const n = noticeBar('デスクトップ版と同じデータ（手順書と画像）を使うには、この画面をアプリとしてインストールしてください。' + DB_NOTE);
      n.add('アプリとしてインストール', async (b) => {
        const r = await install.request().catch(() => 'failed');
        if (r === 'installed') {
          n.say('インストールしました。インストールしたアプリで開くと、デスクトップ版と同じデータを使えます。');
          b.remove();
        } else if (r === 'failed' || r === 'unavailable') {
          n.say('インストールできませんでした。Claude のデスクトップアプリで、この画面のメニューの「アプリとしてインストール」を選んでください。' + DB_NOTE);
        }
      });
    } else {
      noticeBar('デスクトップ版と同じデータ（手順書と画像）を使うには、Claude のデスクトップアプリでこの画面を開き、アプリとしてインストールしてください。' + DB_NOTE);
    }
  }
  // 壊れていたデータの知らせ（6.4）。手順書のファイル（checklists.json）の分は、デスクトップ版と同じく index.html が知らせる
  function showDamaged({ lists, kept, records, count }) {
    if (lists) return showLacking(lists, kept);
    if (records) {
      const found = count ? `読めた ${count} 件を戻しました。足りない物は、もう一度登録してください。` : '読める登録がありませんでした。もう一度登録してください。';
      noticeBar(`Claude の登録内容（名寄せ辞書・Claudeメモリなど）のファイルが壊れていたため、${found}\n壊れたファイルは、名前を変えて残しています。消すまでは、その中の画像も残します。不要になったら消してください: ${kept.join('、')}`, { warn: true, urgent: true, cls: 'artifact-damaged-notice' });
    }
  }
  // 一部が欠けた手順書。読める部分を JSON に出力するか、このまま残すかを選んでもらう。どちらでも、データベースからは消さない
  function showLacking(lists, kept) {
    const steps = (x) => (x.rescued ? x.rescued.count : 0);
    const names = lists.map((x) => (x.title ? `「${x.title}」` : '（手順書名は読めません）') + (steps(x) ? `: 読める手順 ${steps(x)} 件` : ': 読める手順はありません')).join('\n');
    const n = noticeBar(`手順書 ${lists.length} 件は、保存したデータの一部が欠けているため、読み込めませんでした。データベースからは消していません。\n${names}\n［このまま残す］を押すと、次からは知らせません。`, { warn: true, closable: false, urgent: true, cls: 'artifact-damaged-notice' });
    const text = n.msg.textContent;
    n.add('このまま残す', async (b) => { // 次に開いた時は、知らせない
      b.disabled = true;
      try {
        const d = await getDb();
        const all = Object.assign({}, kept);
        for (const x of lists) if (x.stamp) all[x.id] = x.stamp;
        await d.doc('meta/kept_damaged').set({ lists: all });
        window.CLMNotice.drop(n.bar);
      } catch (e) {
        b.disabled = false;
        n.say(`${text}\n選んだことを保存できませんでした（${reason(e)}）。もう一度押してください。`);
      }
    });
    const found = lists.filter((x) => steps(x));
    if (!found.length) return;
    n.add('読める部分を出力する', async (b) => {
      b.disabled = true;
      const checklists = found.map((x) => x.rescued.checklist);
      for (const it of checklists.flatMap((c) => c.sections).flatMap((x) => x.items)) { // 画像も入れる。読めない物は、参照のまま書く
        for (const key of ['images', 'imagesFull']) {
          for (let i = 0; Array.isArray(it[key]) && i < it[key].length; i++) {
            const r = /^img:/.test(it[key][i] || '') ? await dbStorage.imageGet(it[key][i]) : null;
            if (r && r.ok) it[key][i] = r.dataUrl;
          }
        }
      }
      const r = await download('読める部分.json', JSON.stringify({ checklists, settings: { theme: 'auto' } }, null, 2));
      b.disabled = false;
      if (r.canceled) return;
      n.say(`${text}\n${r.error ? `出力できませんでした（${reason(r.error)}）。` : '読める部分を出力しました。［インポート］で読み込むと、別の手順書として追加できます。'}`);
    });
  }
  document.addEventListener('clm:ready', () => {
    if (damaged) showDamaged(damaged);
    // データベースも使えなかった時（本体は localStorage で続ける。6.2）
    if (loadFailed) {
      noticeBar(`${DB_UNAVAILABLE}（${reason(loadFailed)}）この画面で編集した内容は、このブラウザの中にだけ残ります。`, { warn: true, closable: false, urgent: true, cls: 'artifact-db-warning' });
    }
    if (!notice) return;
    const { kind, desktop } = notice;
    const reloadIfGranted = (n, st) => (st === 'granted' ? reloadWhenIdle((why) => n.say(`許可を確かめましたが、画面を読み込み直していません（${why}）。保存できてから、画面を開き直してください。`)) : undefined);
    if (kind === 'lost') {
      noticeBar(`前に選んだデスクトップ版のデータが見つかりません。\n今開いているデータ: ${notice.dir}\n見つからないデータ: ${notice.lost}`, { warn: true, cls: 'artifact-place-notice' });
    } else if (kind === 'install') {
      showInstallNotice(desktop);
    } else if (kind === 'prompt') {
      const n = noticeBar('パソコンのファイルを使う許可がないため、デスクトップ版のデータを読めません。' + DB_NOTE, { warn: true });
      n.add('許可する', () => desktop.permissions.request(['full-access']).then((m) => reloadIfGranted(n, m && m['full-access'])).catch(() => {}));
    } else if (kind === 'denied') {
      const n = noticeBar('パソコンのファイルを使う許可がないため、デスクトップ版のデータを読めません。' + DB_NOTE, { warn: true });
      n.add('許可を変更する', () => desktop.permissions.manage().then(() => desktop.permissions.state('full-access')).then((st) => reloadIfGranted(n, st)).catch(() => {}));
    } else if (kind === 'unavailable') {
      noticeBar('この画面では、パソコンのファイルを使う許可を設定できません（組織の設定などによる）。デスクトップ版のデータを読めません。' + DB_NOTE, { warn: true });
    } else if (kind === 'error') {
      noticeBar(`デスクトップ版のデータのフォルダを読み書きできませんでした（${reason(notice.detail)}）。` + DB_NOTE, { warn: true });
    }
  });

  // インストールしたアプリのアイコン（チェックの印）
  function setAppIcon(desktop) {
    try {
      const dock = desktop.app && desktop.app.dock;
      if (!dock || typeof dock.setIcon !== 'function') return;
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      const g = c.getContext('2d');
      if (!g) return;
      g.fillStyle = '#2f6feb';
      g.beginPath();
      if (g.roundRect) g.roundRect(16, 16, 224, 224, 48); else g.rect(16, 16, 224, 224);
      g.fill();
      g.strokeStyle = '#ffffff';
      g.lineWidth = 30;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.beginPath();
      g.moveTo(70, 132);
      g.lineTo(112, 174);
      g.lineTo(190, 88);
      g.stroke();
      dock.setIcon(c.toDataURL('image/png')).catch(() => {});
    } catch (_) { /* アイコンは付かなくても動く */ }
  }

  // ---- 出力（7 章） ---------------------------------------------------------------
  const DL_TEXT = {
    unavailable: 'この画面ではファイルを保存できません。claude.ai で、この Artifact を開き直してください。',
    host_unavailable: 'この画面ではファイルを保存できません。パソコンのブラウザで開いてください。',
    rate_limited: '保存の確認を表示中です。少し待ってから、もう一度お試しください。',
    rejected_extension: 'この形式のファイルは保存できません。',
    extension_not_enabled: 'この画面では、この形式のファイルは保存できません。',
  };
  // 戻り値はデスクトップ版の preload と同じ形（{ saved } / { canceled } / { error }）
  // claude.ai の保存の確認は、出来上がったファイルを渡さないと出せないため、保存先を先に選んでもらうことはできない。作っている間に
  // 利用者が打ち始めた時（枠の外の会話欄を含む）は、確認を出さず、通知の［保存する］を押した時に出す（docs/spec-v1.3.0.md の「時間がたってから動く処理」）
  async function download(filename, data) {
    const dl = await use('downloads');
    if (!dl) return { error: DL_TEXT.unavailable };
    const { whenAsked } = window.__clmApp || {};
    if (whenAsked && !(await whenAsked(`「${filename}」ができました。`, '保存する'))) return { saved: false, canceled: true };
    try {
      await dl.save({ filename, data });
      return { saved: true };
    } catch (e) {
      if (e && e.code === 'declined') return { saved: false, canceled: true };
      return { error: DL_TEXT[e && e.code] || errText(e) };
    }
  }
  window.__clmArtifactDownload = async (filename, data) => {
    const r = await download(filename, data);
    if (r.error) {
      const app = window.__clmApp;
      if (app && app.showToast) app.showToast(`保存できませんでした: ${reason(r.error)}`, { type: 'error' });
    }
    return r;
  };
  const fileName = (title, ext) => `${String(title || 'checklist').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'checklist'}.${ext}`;

  // Word・Excel を作るライブラリ（lib/clm-export.js）は、最初に出力する時だけ読み込む
  let libPromise = null;
  function loadExportLib() {
    if (window.CLMExport) return Promise.resolve(window.CLMExport);
    if (!libPromise) {
      libPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'lib/clm-export.js';
        s.onload = () => (window.CLMExport ? resolve(window.CLMExport) : reject(new Error('出力の部品を読み込めませんでした。')));
        s.onerror = () => { libPromise = null; reject(new Error('出力の部品を読み込めませんでした。')); };
        document.head.appendChild(s);
      });
    }
    return libPromise;
  }
  window.docxAPI = {
    available: true,
    async save({ title, html, meta }) {
      try {
        const lib = await loadExportLib();
        const blob = await lib.docx(html, meta || {});
        return download(fileName(title, 'docx'), blob);
      } catch (e) {
        return { error: errText(e) };
      }
    },
  };
  window.xlsxAPI = {
    available: true,
    async save({ title, data }) {
      try {
        const lib = await loadExportLib();
        const buf = await lib.xlsx(data);
        return download(fileName(title, 'xlsx'), new Blob([buf]));
      } catch (e) {
        return { error: errText(e) };
      }
    },
  };
  window.csvAPI = { available: true, save: ({ title, text }) => download(fileName(title, 'csv'), text) };
  window.fileAPI = { available: true, saveHtml: ({ title, html }) => download(fileName(title, 'html'), html) };

  // ---- PDF に保存（7.1）: パソコンのファイルを使う画面だけ ------------------------------
  // window.printAPI がある時だけ、本体は印刷プレビューと［ファイルで出力］に［PDFに保存］を置く
  const PDF_NEEDS_APP = 'PDF に保存は、Claude のデスクトップアプリでこの画面をアプリとしてインストールし、パソコンのファイルを使う許可をした時に使えます。';
  function setupPdf() {
    if (!window.CLMArtifactPdf || !filesDesktop) return;
    const saver = window.CLMArtifactPdf.create({
      getDesktop: () => filesDesktop,
      needsApp: PDF_NEEDS_APP,
      download,
      fileName,
      loadLib: loadExportLib,
      doc: document,
    });
    window.printAPI = { savePdf: (opts) => saver.savePdf(opts) };
  }

  // ---- 印刷（7 章）: インストールしたアプリだけ ------------------------------------
  // 印刷の窓で PDF のプリンターを選んだ時に、手順書の名称がファイル名に入るよう、印刷の間だけ題を手順書の名称にする
  window.__clmArtifactPrint = async (title) => {
    const desktop = await use('desktop');
    const w = desktop && desktop.window;
    if (!w || typeof w.print !== 'function') return false;
    const before = document.title;
    if (title) document.title = String(title);
    try {
      await w.print();
    } finally {
      document.title = before;
    }
    return true;
  };
})();
