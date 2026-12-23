// artifact-boot.js — CheckListMaker の Claude 版（Artifact 版）の土台（v1.1.0）
//
// 仕様: docs/spec-claude-edition-mcp.md 6・7 章。
// index.html の本体のスクリプトより前に読み込む（tools/build-artifact.js が入れる）。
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
  const IMG_REF_SCAN_RE = /img:([0-9a-fA-F-]{36}\.(?:jpg|png))/g;
  const runtime = () => (window.claude && typeof window.claude.use === 'function' ? window.claude : null);
  const use = (name) => (runtime() ? runtime().use(name) : Promise.resolve(null));
  const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
  const errText = (e) => String((e && (e.message || e.code)) || e);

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
  // 1 件目 path に { ...extra, n, c0 }、2 件目以降を chunks/<key>~<k> に書く。前より減った分は消す
  async function writeChunked(d, path, key, text, extra, prevN) {
    const parts = split(text);
    for (let k = 1; k < parts.length; k++) await d.doc(`chunks/${key}~${k}`).set({ c: parts[k] });
    await d.doc(path).set(Object.assign({}, extra || {}, { n: parts.length, c0: parts[0] }));
    for (let k = parts.length; k < (prevN || 0); k++) await d.doc(`chunks/${key}~${k}`).delete();
    return parts.length;
  }
  async function readChunked(d, path, key) {
    const snap = await d.doc(path).get();
    if (!snap.exists) return null;
    const v = snap.data();
    let text = String(v.c0 || '');
    for (let k = 1; k < (v.n || 1); k++) {
      const s = await d.doc(`chunks/${key}~${k}`).get();
      if (!s.exists) throw new Error('保存したデータの一部が見つかりません。');
      text += String(s.data().c || '');
    }
    return { meta: v, text };
  }
  async function deleteChunked(d, path, key, n) {
    await d.doc(path).delete();
    for (let k = 1; k < (n || 1); k++) await d.doc(`chunks/${key}~${k}`).delete();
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

  const saved = { checklists: new Map(), meta: '' }; // 前回保存した内容（id → { text, n }）
  let loadFailed = null;

  async function gcImages(d, stateJson) {
    try {
      const referenced = new Set();
      for (const m of stateJson.matchAll(IMG_REF_SCAN_RE)) referenced.add(m[1]);
      const snap = await d.collection('images').limit(1000).get();
      if (snap.metadata.fromCache || snap.size >= 1000) return; // 多すぎる時は消さない（6 章）
      for (const doc of snap.docs) {
        if (IMG_NAME_RE.test(doc.id) && !referenced.has(doc.id)) await deleteChunked(d, `images/${doc.id}`, doc.id, doc.data().n);
      }
    } catch (e) {
      console.warn('使っていない画像の削除に失敗しました（次の起動で再試行します）:', e);
    }
  }

  const dbStorage = {
    async load() {
      try {
        const d = await getDb();
        const meta = await readMeta(d, 'state');
        if (!meta) return { ok: true, json: null };
        const checklists = [];
        for (const id of Array.isArray(meta.order) ? meta.order : []) {
          const key = docId(id);
          const r = await readChunked(d, `checklists/${key}`, key);
          if (!r) continue;
          checklists.push(JSON.parse(r.text));
          saved.checklists.set(String(id), { text: r.text, n: r.meta.n || 1 });
        }
        const state = { checklists, settings: meta.settings || { theme: 'auto' } };
        const json = JSON.stringify(state);
        saved.meta = JSON.stringify({ order: meta.order || [], settings: state.settings });
        setTimeout(() => gcImages(d, json), 3000);
        return { ok: true, json };
      } catch (e) {
        loadFailed = errText(e);
        return { ok: false, error: loadFailed };
      }
    },
    async save(json) {
      try {
        const d = await getDb();
        const state = JSON.parse(json);
        const list = Array.isArray(state.checklists) ? state.checklists : [];
        const ids = new Set();
        for (const c of list) {
          const id = String(c.id);
          ids.add(id);
          const text = JSON.stringify(c);
          const prev = saved.checklists.get(id);
          if (prev && prev.text === text) continue;
          const key = docId(id);
          const n = await writeChunked(d, `checklists/${key}`, key, text, { id, updatedAt: c.updatedAt || Date.now() }, prev && prev.n);
          saved.checklists.set(id, { text, n });
        }
        const meta = JSON.stringify({ order: list.map((c) => String(c.id)), settings: state.settings || { theme: 'auto' } });
        if (meta !== saved.meta) {
          await d.doc('meta/state').set(Object.assign(JSON.parse(meta), { savedAt: Date.now() }));
          saved.meta = meta;
        }
        for (const [id, v] of [...saved.checklists]) {
          if (ids.has(id)) continue;
          const key = docId(id);
          await deleteChunked(d, `checklists/${key}`, key, v.n);
          saved.checklists.delete(id);
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e && e.code === 'quota_exceeded' ? 'データベースの容量の上限に達しました。使っていない手順書や画像を削除してください。' : errText(e) };
      }
    },
    async imageSave(dataUrl) {
      try {
        const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl || ''));
        if (!m) return { ok: false, error: '対応していない画像形式です。' };
        const d = await getDb();
        const name = crypto.randomUUID() + '.' + (m[1] === 'png' ? 'png' : 'jpg');
        await writeChunked(d, `images/${name}`, name, m[2], { mime: 'image/' + m[1] }, 0);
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
        if (!r) return { ok: false, error: '画像が見つかりません。' };
        return { ok: true, dataUrl: `data:${r.meta.mime || 'image/jpeg'};base64,${r.text}` };
      } catch (e) {
        return { ok: false, error: errText(e) };
      }
    },
    async imageDelete(ref) {
      try {
        const name = String(ref || '').replace(/^img:/, '');
        if (!IMG_NAME_RE.test(name)) return { ok: false, error: '画像参照が不正です。' };
        const d = await getDb();
        const s = await d.doc(`images/${name}`).get();
        if (s.exists) await deleteChunked(d, `images/${name}`, name, s.data().n);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: errText(e) };
      }
    },
    // 名寄せ辞書と Claudeメモリ（docs/spec-ai-knowledge.md 2.1）。読めない時・書けない時は例外を投げる
    async knowledgeGet(name) { return readMeta(await getDb(), name); },
    async knowledgeSave(name, record) { await (await getDb()).doc(`meta/${name}`).set(record); },
  };
  // ---- パソコンのファイル（6.1）: アプリとしてインストールした時 ---------------------------
  // デスクトップ版（storage.js）と同じフォルダの checklists.json と images/ を、同じ形で読み書きする。
  // 読み込んだ後にほかのアプリが保存していた時は書かずに { conflict: true } を返す（6.3。index.html の FileAdapter が受ける）。
  const CONFLICT_TEXT = 'この画面で読み込んだ後に、ほかのアプリが手順書のデータを保存したため、保存を止めました。';
  const GC_MIN_AGE = 24 * 60 * 60 * 1000; // これより新しい画像は、参照されていなくても消さない（デスクトップ版が保存した直後の画像を消さないため）

  const trimDir = (p) => String(p || '').trim().replace(/[\\/]+$/, '');
  const isWinDir = (p) => typeof p === 'string' && /^([A-Za-z]:\\|\\\\)/.test(p);
  const sameDir = (a, b) => trimDir(a).toLowerCase() === trimDir(b).toLowerCase();
  const hasData = async (fs, dir) => { try { return await fs.exists(dir + '\\checklists.json'); } catch (_) { return false; } };
  // 利用者が［デスクトップ版のデータを開く］で選んだ場所を覚えるファイル（6.1）。%APPDATA% が別の場所でも読めるよう、いつもホームの下に置く
  const placeFile = (home) => home + '\\AppData\\Roaming\\CheckListMaker\\claude-data-location.json';
  async function readPlace(fs, home) {
    try {
      const v = JSON.parse(await fs.readFile(placeFile(home), 'utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch (_) { return {}; }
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

  function makeFileStorage(fs, dir, sep) {
    const join = (...p) => p.join(sep);
    const imagesDir = join(dir, 'images');
    const stateFile = join(dir, 'checklists.json');
    const missing = (e) => /^ENOENT/.test(errText(e));
    const mtimeOf = async (p) => {
      try { return (await fs.stat(p)).mtimeMs; } catch (e) { if (missing(e)) return null; throw e; }
    };
    const imageName = (ref) => {
      const name = String(ref || '').replace(/^img:/, '');
      return IMG_NAME_RE.test(name) ? name : null;
    };
    const knowledgeFile = join(dir, 'claude-knowledge.json');
    let known = null; // 読み込んだ時・保存した時の checklists.json の更新日時（なければ null）
    let chain = Promise.resolve();

    async function readStateJson() {
      for (const file of [stateFile, stateFile + '.bak']) {
        try {
          const text = await fs.readFile(file, 'utf8');
          JSON.parse(text); // 壊れた JSON なら次の候補へ
          return text;
        } catch (_) { /* ない・壊れている */ }
      }
      return null;
    }
    // 名寄せ辞書と Claudeメモリの記録。どちらのファイルもない時は {}。
    // .bak を使うのは、ファイルがない時と内容が壊れている時だけにする。使用中などで読めない時に .bak を使うと、直前の登録が失われるため、例外を投げる
    async function readKnowledge() {
      let broken = null;
      for (const file of [knowledgeFile, knowledgeFile + '.bak']) {
        let text = null;
        try { text = await fs.readFile(file, 'utf8'); } catch (e) { if (!missing(e)) throw e; }
        if (text === null) continue;
        try { return JSON.parse(text) || {}; } catch (e) { broken = e; }
      }
      if (broken) throw broken;
      return {};
    }
    async function writeKnowledge(all) {
      await fs.mkdir(dir, { recursive: true });
      const tmp = knowledgeFile + '.tmp';
      await fs.writeFile(tmp, JSON.stringify(all, null, 1), 'utf8');
      if (await mtimeOf(knowledgeFile) !== null) await fs.rename(knowledgeFile, knowledgeFile + '.bak');
      await fs.rename(tmp, knowledgeFile);
    }
    async function gcImages(stateJson) {
      try {
        const referenced = new Set();
        for (const m of stateJson.matchAll(IMG_REF_SCAN_RE)) referenced.add(m[1]);
        for (const e of await fs.readdir(imagesDir)) {
          if (!e.isFile || !IMG_NAME_RE.test(e.name) || referenced.has(e.name)) continue;
          const p = join(imagesDir, e.name);
          const st = await fs.stat(p);
          if (Date.now() - st.mtimeMs < GC_MIN_AGE) continue;
          await fs.rm(p);
        }
      } catch (e) {
        console.warn('使っていない画像の削除に失敗しました（次の起動で再試行します）:', e);
      }
    }

    return {
      dir,
      async load() {
        try {
          await fs.mkdir(imagesDir, { recursive: true });
          known = await mtimeOf(stateFile);
          const json = await readStateJson();
          if (json != null) setTimeout(() => gcImages(json), 3000);
          return { ok: true, json };
        } catch (e) {
          return { ok: false, error: errText(e) };
        }
      },
      save(json, opts) {
        if (typeof json !== 'string' || !json) return Promise.resolve({ ok: false, error: '保存データが不正です。' });
        const task = chain.then(async () => {
          const now = await mtimeOf(stateFile);
          if (now !== known && !(opts && opts.force)) return { ok: false, conflict: true, error: CONFLICT_TEXT };
          await fs.mkdir(dir, { recursive: true });
          const tmp = stateFile + '.tmp';
          await fs.writeFile(tmp, json, 'utf8');
          if (now !== null) {
            try { await fs.rename(stateFile, stateFile + '.bak'); } catch (_) { /* 下の rename で置き換える */ }
          }
          await fs.rename(tmp, stateFile);
          known = await mtimeOf(stateFile);
          return { ok: true };
        });
        chain = task.catch(() => {});
        return task.catch((e) => ({ ok: false, error: errText(e) }));
      },
      async imageSave(dataUrl) {
        try {
          const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl || ''));
          if (!m) return { ok: false, error: '対応していない画像形式です。' };
          await fs.mkdir(imagesDir, { recursive: true });
          const name = crypto.randomUUID() + '.' + (m[1] === 'png' ? 'png' : 'jpg');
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
          return { ok: false, error: errText(e) };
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
      async knowledgeGet(name) { return (await readKnowledge())[name] || null; },
      async knowledgeSave(name, record) { await writeKnowledge(Object.assign(await readKnowledge(), { [name]: record })); },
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
  const getDesktop = () => {
    if (!desktopPromise) desktopPromise = withTimeout(use('desktop'), 20000, 'timeout').catch(() => null);
    return desktopPromise;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
          err.textContent = `許可を確かめられませんでした（${errText(e)}）。もう一度、［許可する］を押してください。`;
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
  const WINDOW_NOTE = '録画ガジェットの準備中に、別の窓が一瞬手前に出ることがあります。表示されるまで、文字を打たないでください。';

  // ---- デスクトップ版のデータが、別の場所にある時（6.1） ----------------------------------------
  // 画面を開く時は、窓が手前に出るのを避けるため、本物の %APPDATA% を調べない。録画ガジェットなどの返事で場所が分かった時に比べる。
  // 自動では切り替えない。今開いているデータは、消さず、書き換えない
  let placeChecked = false;
  async function checkDataPlace(appData) {
    if (placeChecked || !recorderPlan) return;
    placeChecked = true;
    const { desktop, dir } = recorderPlan;
    const real = trimDir(appData) + '\\CheckListMaker\\data';
    if (sameDir(real, dir) || !(await hasData(desktop.fs, real)) || await isSameFolder(desktop.fs, dir, real)) return;
    const text = (s) => `${s}\n今開いているデータ: ${dir}\nデスクトップ版のデータ: ${real}`;
    const n = noticeBar(text('デスクトップ版のデータは、別の場所にあります。'), { warn: true, cls: 'artifact-place-notice' });
    n.add('デスクトップ版のデータを開く', async (b) => {
      const rec = window.recorderAPI;
      if (rec && rec.__active && rec.__active()) { n.msg.textContent = text('録画ガジェットを閉じてから、もう一度押してください。'); return; }
      b.disabled = true;
      try {
        await window.clmFlushBeforeUnload(); // 今開いているデータの、入力中の文字を先に保存する
        const { adapter } = window.__clmApp.store;
        if (adapter && (adapter.conflict || adapter.lastError)) throw new Error('今開いているデータに、保存できていない変更があります');
        if (rec && rec.__idle) await rec.__idle();
        const home = trimDir(await desktop.os.homedir());
        const file = placeFile(home);
        const v = await readPlace(desktop.fs, home);
        await desktop.fs.mkdir(file.slice(0, file.lastIndexOf('\\')), { recursive: true });
        await desktop.fs.writeFile(file, JSON.stringify(Object.assign(v, { dataDir: real }), null, 2), 'utf8');
      } catch (e) {
        b.disabled = false;
        n.msg.textContent = text(`切り替えられませんでした（${errText(e)}）。`);
        return;
      }
      reloadWhenIdle();
    });
  }
  // 画面を読み込み直す。利用者がほかの欄で打っている時は、通知の［読み込み直す］を押した時に行う
  async function reloadWhenIdle() {
    if (await window.__clmApp.whenAsked('設定を変えました。画面を読み込み直すと、使えます。', '読み込み直す')) {
      if (window.clmFlushBeforeUnload) await window.clmFlushBeforeUnload(); // 待つ間に打った字も保存する
      location.reload();
    }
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
        notify: (text) => noticeBar(text, { warn: true }),
        onPreparing: (on, shown) => {
          for (const x of [preparingBar, windowBar]) if (x) x.bar.remove();
          windowBar = null;
          preparingBar = on ? noticeBar(shown ? `録画ガジェットを準備しています。${WINDOW_NOTE}` : '録画ガジェットを準備しています。表示されるまで、数秒かかります。', { closable: false, cls: 'artifact-recorder-preparing' }) : null;
        },
        onShownWindow: () => { windowBar = noticeBar(WINDOW_NOTE, { cls: 'artifact-recorder-window' }); },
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
    knowledgeSave: (name, record) => backend.knowledgeSave(name, record),
    // 今の保存先（試験と画面の表示用）: 'files' か 'db'
    get kind() { return backend === dbStorage ? 'db' : 'files'; },
    get dir() { return backend.dir || ''; },
  };
  window.storageAPI = storageAPI;

  // ---- 画面の上に表示する通知（6 章） -----------------------------------------------------
  const DB_NOTE = '今は、デスクトップ版とは別に、Claude のデータベースに保存しています。';
  function noticeBar(text, { warn = false, closable = true, cls = 'artifact-storage-notice' } = {}) {
    const bar = document.createElement('div');
    bar.className = 'app-notice-bar ' + cls + (warn ? ' warn' : '');
    bar.setAttribute('role', warn ? 'alert' : 'status');
    const msg = document.createElement('span');
    msg.className = 'app-notice-text';
    msg.textContent = text;
    bar.append(msg);
    if (closable) {
      const x = document.createElement('button');
      x.className = 'btn';
      x.textContent = '閉じる';
      x.addEventListener('click', () => bar.remove());
      bar.append(x);
    }
    document.body.insertBefore(bar, document.body.firstChild);
    return { bar, msg, add(label, fn) {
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
          n.msg.textContent = 'インストールしました。インストールしたアプリで開くと、デスクトップ版と同じデータを使えます。';
          b.remove();
        } else if (r === 'failed' || r === 'unavailable') {
          n.msg.textContent = 'インストールできませんでした。Claude のデスクトップアプリで、この画面のメニューの「アプリとしてインストール」を選んでください。' + DB_NOTE;
        }
      });
    } else {
      noticeBar('デスクトップ版と同じデータ（手順書と画像）を使うには、Claude のデスクトップアプリでこの画面を開き、アプリとしてインストールしてください。' + DB_NOTE);
    }
  }
  document.addEventListener('clm:ready', () => {
    // データベースも使えなかった時（本体は localStorage で続ける。6.2）
    if (loadFailed) {
      noticeBar(`${DB_UNAVAILABLE}（${loadFailed}）この画面で編集した内容は、このブラウザの中にだけ残ります。`, { warn: true, closable: false, cls: 'artifact-db-warning' });
    }
    if (!notice) return;
    const { kind, desktop } = notice;
    const reloadIfGranted = (st) => { if (st === 'granted') reloadWhenIdle(); };
    if (kind === 'lost') {
      noticeBar(`前に選んだデスクトップ版のデータが見つかりません。\n今開いているデータ: ${notice.dir}\n見つからないデータ: ${notice.lost}`, { warn: true, cls: 'artifact-place-notice' });
    } else if (kind === 'install') {
      showInstallNotice(desktop);
    } else if (kind === 'prompt') {
      const n = noticeBar('パソコンのファイルを使う許可がないため、デスクトップ版のデータを読めません。' + DB_NOTE, { warn: true });
      n.add('許可する', () => desktop.permissions.request(['full-access']).then((m) => reloadIfGranted(m && m['full-access'])).catch(() => {}));
    } else if (kind === 'denied') {
      const n = noticeBar('パソコンのファイルを使う許可がないため、デスクトップ版のデータを読めません。' + DB_NOTE, { warn: true });
      n.add('許可を変更する', () => desktop.permissions.manage().then(() => desktop.permissions.state('full-access')).then(reloadIfGranted).catch(() => {}));
    } else if (kind === 'unavailable') {
      noticeBar('この画面では、パソコンのファイルを使う許可を設定できません（組織の設定などによる）。デスクトップ版のデータを読めません。' + DB_NOTE, { warn: true });
    } else if (kind === 'error') {
      noticeBar(`デスクトップ版のデータのフォルダを読み書きできませんでした（${notice.detail}）。` + DB_NOTE, { warn: true });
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
      if (app && app.showToast) app.showToast('保存できませんでした: ' + r.error, { type: 'error' });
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
