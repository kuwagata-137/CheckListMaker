// artifact-boot.js — CheckListMaker の Claude 版（Artifact 版）の土台（v1.1.0）
//
// 仕様: docs/spec-claude-edition-mcp.md 6・7 章。
// index.html の本体のスクリプトより前に読み込む（tools/build-artifact.js が入れる）。
// デスクトップ版の preload.js と同じ形の窓口を、Artifact の機能（db・downloads・desktop）で作る:
//   window.storageAPI   … 手順書と画像を Artifact のデータベースに保存する（6 章）
//   window.docxAPI・xlsxAPI・csvAPI・fileAPI.saveHtml … 出力を downloads で保存する（7 章）
//   window.__clmArtifactDownload(filename, data) … JSON・HTML の保存（index.html の exportStateToFile・downloadHtml）
//   window.__clmArtifactPrint() … インストールしたアプリの印刷（使えない時は false）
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
  // meta/state は、データベースが答えた内容（fromCache でない）を待ってから読む。
  // 保存したデータがあるのに「ない」と読んで、空のデータで上書きしないため。
  function readMetaState(d) {
    return new Promise((resolve, reject) => {
      let unsub = null;
      const timer = setTimeout(() => { if (unsub) unsub(); reject(new Error('データベースから返事がありません。通信の状態を確かめて、開き直してください。')); }, 20000);
      unsub = d.doc('meta/state').onSnapshot((snap) => {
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

  const storageAPI = {
    available: true,
    async load() {
      try {
        const d = await getDb();
        const meta = await readMetaState(d);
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
  };
  window.storageAPI = storageAPI;

  // データベースを使えなかった時は、画面の上に知らせる（本体は localStorage で続ける。6 章）
  document.addEventListener('clm:ready', () => {
    if (!loadFailed) return;
    const bar = document.createElement('div');
    bar.className = 'artifact-db-warning';
    bar.setAttribute('role', 'alert');
    bar.textContent = `${DB_UNAVAILABLE}（${loadFailed}）この画面で編集した内容は、このブラウザの中にだけ残ります。`;
    document.body.insertBefore(bar, document.body.firstChild);
  });

  // ---- 出力（7 章） ---------------------------------------------------------------
  const DL_TEXT = {
    unavailable: 'この画面ではファイルを保存できません。claude.ai で、この Artifact を開き直してください。',
    host_unavailable: 'この画面ではファイルを保存できません。パソコンのブラウザで開いてください。',
    rate_limited: '保存の確認を表示中です。少し待ってから、もう一度お試しください。',
    rejected_extension: 'この形式のファイルは保存できません。',
    extension_not_enabled: 'この画面では、この形式のファイルは保存できません。',
  };
  // 戻り値はデスクトップ版の preload と同じ形（{ saved } / { canceled } / { error }）
  async function download(filename, data) {
    const dl = await use('downloads');
    if (!dl) return { error: DL_TEXT.unavailable };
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

  // ---- 印刷（7 章）: インストールしたアプリだけ ------------------------------------
  window.__clmArtifactPrint = async () => {
    const desktop = await use('desktop');
    const w = desktop && desktop.window;
    if (!w || typeof w.print !== 'function') return false;
    await w.print();
    return true;
  };
})();
