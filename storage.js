// storage.js — メインプロセス側のファイル保存基盤（ロードマップ 1-1）
// 役割:
//  - state 全体の読み書き: <userData>/data/checklists.json（置き換えの書き込み＋.bak。壊れた時は読める手順書を戻す）
//  - 画像の個別ファイル保存: <userData>/data/images/<uuid>.jpg|png
//  - 使っていない画像の削除（起動の 3 秒後。24 時間以上前に加えた画像で、どこにも使われていない物だけ）
//  - 読み込んだ後に、ほかのアプリ（Claude 版）が保存していた時は書かない（v1.1.0）
// 読み書きと画像の削除の中身は、Claude 版と共用の data-files.js にある。
//
// 参照形式・ライフサイクル・IPC 仕様は docs/spec-file-storage-migration.md 参照。
// レンダラー側の対になる実装は index.html の FileAdapter / 画像参照レイヤ。
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const fsp = fs.promises;
const crypto = require('crypto');
const { createFiles } = require('./data-files');

const IMG_REF_PREFIX = 'img:';
// 画像ファイル名は UUID + 拡張子のみ許可（パストラバーサル防止）
const IMG_FILE_RE = /^[0-9a-fA-F-]{36}\.(jpg|png)$/;
const GC_DELAY_MS = 3000;
// 窓の記録（open-windows）の持ち主。終える時に外せなかった記録を、同じパソコンで次に開いた時に消すため
const OWNER = { app: 'desktop', host: os.hostname(), pid: process.pid };
function ownerGone(o) {
  if (o.app !== OWNER.app || o.host !== OWNER.host || !Number.isInteger(o.pid)) return false;
  if (o.pid === OWNER.pid) return true; // この窓の記録は、調べる前に除いてある
  try { process.kill(o.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } // 0 は、動いているかを調べるだけ
}

function initStorage(app, ipcMain) {
  const dataDir = () => path.join(app.getPath('userData'), 'data');
  const imagesDir = () => path.join(dataDir(), 'images');
  let parts = null; // userData の場所は、アプリの準備ができてから決まるため、最初に使う時に作る
  function store() {
    if (!parts) {
      const files = createFiles(fsp, path.sep);
      parts = { state: files.createState(dataDir()), images: files.createImages(dataDir(), { owner: OWNER, gone: ownerGone }) };
    }
    return parts;
  }

  async function ensureDirs() {
    await fsp.mkdir(imagesDir(), { recursive: true });
  }

  // 参照文字列 'img:<uuid>.<ext>' → 検証済みファイル名（不正なら null）
  function refToFileName(ref) {
    if (typeof ref !== 'string' || !ref.startsWith(IMG_REF_PREFIX)) return null;
    const name = ref.slice(IMG_REF_PREFIX.length);
    return IMG_FILE_RE.test(name) ? name : null;
  }

  // ── IPC ハンドラ ────────────────────────────────────────────
  // broken: 手順書のデータのファイルが壊れていた時の { kept（名前を変えて残したファイル）, count（戻した手順書の件数） }。index.html が知らせる
  let sweepTimer = null;
  ipcMain.handle('storage:load', async () => {
    try {
      const { state, images } = store();
      await ensureDirs();
      await images.open();
      await images.removeGone().catch((e) => console.warn('前の窓の記録を消せませんでした:', e));
      const { json, broken } = await state.load();
      images.note(json, true);
      if (json != null && !sweepTimer) {
        sweepTimer = setTimeout(() => { sweepTimer = null; images.sweep(); }, GC_DELAY_MS);
        sweepTimer.unref();
      }
      return broken ? { ok: true, json, broken } : { ok: true, json };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  // opts.force: 読み込んだ後に書き換えられていても上書きする（使う人が［この画面の内容で上書きする］を押した時）
  ipcMain.handle('storage:save', async (_e, json, opts) => {
    if (typeof json !== 'string' || !json) {
      return { ok: false, error: '保存データが不正です。' };
    }
    const { state, images } = store();
    images.note(json);
    return state.save(json, !!(opts && opts.force)).catch((err) => ({ ok: false, code: err.code, error: String(err.message || err) }));
  });

  ipcMain.handle('image:save', async (_e, dataUrl) => {
    try {
      const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl || ''));
      if (!m) return { ok: false, error: '対応していない画像形式です。' };
      await ensureDirs();
      const ext = m[1] === 'png' ? 'png' : 'jpg';
      const name = crypto.randomUUID() + '.' + ext;
      await fsp.writeFile(path.join(imagesDir(), name), Buffer.from(m[2], 'base64'));
      store().images.note(IMG_REF_PREFIX + name);
      return { ok: true, ref: IMG_REF_PREFIX + name };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('image:get', async (_e, ref) => {
    try {
      const name = refToFileName(ref);
      if (!name) return { ok: false, error: '画像参照が不正です。' };
      const buf = await fsp.readFile(path.join(imagesDir(), name));
      const mime = name.endsWith('.png') ? 'image/png' : 'image/jpeg';
      return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
    } catch (err) {
      return { ok: false, missing: !!err && err.code === 'ENOENT', error: String(err.message || err) };
    }
  });

  ipcMain.handle('image:delete', async (_e, ref) => {
    try {
      const name = refToFileName(ref);
      if (!name) return { ok: false, error: '画像参照が不正です。' };
      await fsp.unlink(path.join(imagesDir(), name));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  // アプリを終える時に呼ぶ。待たずに終わるため、この窓の記録はここで消し終える（残った時は、次に開いた時に消す）
  function close() {
    if (!parts) return;
    parts.images.close();
    try { fs.rmSync(parts.images.recordFile, { force: true }); } catch (e) { console.warn('窓の記録を消せませんでした:', e); }
  }
  return { sweepImages: () => store().images.sweep(), close }; // 試験では、3 秒を待たずに sweepImages を呼ぶ
}

module.exports = { initStorage };
