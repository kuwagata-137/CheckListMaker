// main.js — Electron メインプロセス
// 役割:
//  - メインウィンドウ（index.html）の生成
//  - 「録画」開始/停止の制御
//  - 録画中はグローバルなマウスクリックを監視し、左/右クリックの度に
//    「クリックしたモニタ」をキャプチャして、ユーザーの「ピクチャ」内の
//    「CheckListMaker」配下のセッションフォルダへ、クリック情報の JSON と
//    併記で保存（形式は session.js / docs/spec-2-R1-session-format.md）
//  - クリック箇所のハイライト合成（UIA 要素枠。取れなければ赤い中抜きリング）と
//    拡大画像（NNNz.png）の自動生成（zoomcrop.js / 2-R3）
//  - スクリーンショットに写らないオーバーレイ「ガジェット」窓の表示
//  - 失敗（権限拒否・フック開始失敗・キャプチャ失敗）はガジェットへ警告通知
//  - 上記とレンダラー間の IPC 仲介
//
// 確定仕様の詳細は docs/録画機能-仕様.md「実装前に確定した詳細仕様」を参照。
'use strict';

const { app, BrowserWindow, Menu, ipcMain, screen, nativeImage, shell, dialog, globalShortcut } = require('electron');
const path = require('path');

// アプリケーション名（メニュー/Dock/通知などに表示される）。
// package.json の productName と一致させ、「CheckListMaker」一本に統一する。
app.setName('CheckListMaker');
const fs = require('fs');
const screenshot = require('screenshot-desktop');
const { uIOhook } = require('uiohook-napi');
const windowStateKeeper = require('electron-window-state');
const { initStorage } = require('./storage');
const { createFiles } = require('./data-files');
const { guardCloseUntilSaved, reloadAfterSave } = require('./save-before-close');
const { initErrorLog } = require('./errorlog');
const session = require('./session');
const uia = require('./uia');
const capture = require('./capture'); // クリック直前キャプチャの撮影プロセス（v1.0.8。docs/spec-preclick-capture.md）
const { tickDiff } = require('./preclick-frames');
const { normalizeUia, stepText, dblClickText, inputText, keyStepText, dragText } = require('./steptext');
const { classifyKeydown, isSnapKey, SNAP_KEY } = require('./keys');
const { planShot } = require('./zoomcrop');
const { manualDir, prepareManual } = require('./manualfile');
const mcpBridge = require('./mcp-bridge'); // MCP サーバーとの窓口（v1.1.0。docs/spec-claude-edition-mcp.md 4 章）
let storageHandle = null;
let mcpHandle = null;

let mainWin = null;
let gadgetWin = null;
let guideWin = null; // ガイド小窓（3-R6）
let guidePlaced = null; // 小窓の大きさを変えた後の位置と、その基準にした右上の位置

// ── プラットフォーム ─────────────────────────────────────────
// Linux/X11 では setContentProtection が効かないことがあるため、
// 撮影直前にガジェットを隠す方式へ倒す（docs の決定事項参照）。
const IS_LINUX = process.platform === 'linux';

// ── マウスボタン定数（libuiohook 準拠）──────────────────────
// MOUSE_BUTTON1=左, 2=右, 3=中, 4/5=サイド。撮影は左/右のみ。
// ※ 実機でボタン番号が想定どおりか要確認（docs の検証手順）。
const BTN_LEFT = 1;
const BTN_RIGHT = 2;
function isShootableButton(button) {
  return button === BTN_LEFT || button === BTN_RIGHT;
}

// ── 撮影パラメータ（初期値・実機で微調整可）──────────────────
const DRAG_THRESHOLD = 5; // down→up がこの物理px超で動いたらドラッグ＝撮影しない
const DRAG_MIN_DIST = 24; // ドラッグ記録ON時、これ以上動いたらドラッグとして記録（2-R2b ④）
const DEBOUNCE_MS = 300; // 直近撮影からこの時間内＋近接なら1枚に集約
const DEBOUNCE_DIST = 24; // デバウンス対象とみなす物理pxの近接距離
const MARKER_RADIUS = 20; // 中抜きリング半径(px, scaleFactor 比例前)
const MARKER_LINE_WIDTH = 4; // リングの線幅(px, 同上)
const MARKER_COLOR = '#ef4444';

// ── 録画状態 ────────────────────────────────────────────────
let recording = false;
let sessionShots = 0; // この録画セッションでの撮影枚数（ガジェット表示用。クリック撮影＋1枚撮影）
let recordName = ''; // ファイル名の接頭辞（チェックリスト名をサニタイズしたもの）
let startTime = 0; // 今回の録画開始（再開）時刻(ms)
// 停止・再開（v1.0.10・docs/spec-capture-snap-and-import.md）。経過時間は録画中だけ進める。
let recordedMs = 0; // 停止するまでに録画した時間の累計(ms)
let everRecorded = false; // このガジェットで一度でも録画したか（録画準備／録画停止中の区別）
let quitting = false; // アプリ終了中（ガジェットの ✕ の確認を出さない）
let closeAsking = false; // ✕ の確認の窓を出している最中
const SNAP_GUARD_MS = 400; // 1枚撮影の連射（F9 の押しっぱなし）をこの間隔で間引く
let lastSnapAt = 0;
let clickMarkerOn = true; // クリック位置の赤丸を合成するか（ガジェットのトグル。セッション単位）
let dragRecordOn = false; // ドラッグを記録するか（ガジェットのトグル。既定OFF・セッション単位。2-R2b ④）
// 録画ガジェットを常に手前に表示するか（既定 ON。窓の置き方の好みなので、<userData>/gadget-settings.json に覚える。
// Claude 版も同じファイルを使う。docs/spec-gadget-always-on-top.md）
let gadgetOnTop = true;

// ── 事前キャプチャ（クリック「直前」のフレームバッファ） ─────────
// mousedown を合図に撮影を始めても、ディスプレイ列挙＋撮影プロセス起動のぶん
// 実際のピクセル取得は遅れ、「クリックで消えるウインドウ」が写らないことがある。
// そこで録画中はカーソルのあるディスプレイをバックグラウンドで定期撮影して
// 最新フレームを保持し、mousedown 時は「その直前のフレーム」を保存する。
// ★ PRECAPTURE_INTERVAL_MS = 0 にするとポーリングは完全に無効化され、
//   従来どおり mousedown 時のオンデマンド撮影のみになる（CPU負荷が過大な
//   環境での退避先。挙動はこの定数1つで切り替わる）。
const PRECAPTURE_INTERVAL_MS = 500;
const PRECAPTURE_MAX_AGE_MS = 1500; // これより古いバッファは使わない
const DISPLAY_LIST_TTL_MS = 10000; // screenshot.listDisplays() キャッシュの寿命

let lastCursor = { x: 0, y: 0 }; // uiohook mousemove の物理px座標
let preFrame = null; // { raw, disp, ts } 最新の事前キャプチャ1枚
let preTimer = null;
let captureBusy = false; // ポーリングとクリック撮影の多重実行を抑止
let displayListCache = null; // { list, ts }

// マウス押下情報（ドラッグ判定用）と直近撮影（デバウンス用）。
let pendingDown = null; // { button, x, y }
// 「クリック反応の直前」を捉えるため、押下(mousedown)の瞬間に撮影を開始し、
// 離上(mouseup)で保存可否を確定する。pendingCapture はその撮影 Promise。
let pendingCapture = null; // Promise<{raw,disp,physX,physY}|null> | null
// 保存処理を直列化するためのチェーン（nextSequence 採番と書き込みの競合を防ぐ）。
let persistChain = Promise.resolve();
let lastShot = { x: 0, y: 0, t: 0 };

// ── キーボード監視の状態（2-R2b ②③）─────────────────────────
// 入力内容（押された文字）は一切保持・記録しない。押下中キー集合はリピート抑止用。
const pressedKeys = new Set(); // 押下中のキーコード（keydown/keyup で増減）
let typing = null; // タイピングバースト { uiaPromise } | null（入力中の対象要素の解決）
let lastKeyStep = { combo: '', t: 0 }; // 同一ショートカット連打の集約用
let lastAppName = null; // 直近保存ステップのアプリ名（アプリ切替検出 2-R2b ⑤）

// ── パス・名前ユーティリティ ─────────────────────────────────
// フォールバック用のベースディレクトリ = 「アプリのあるディレクトリ」。
//  - 配布(パッケージ)時: 実行ファイルのあるフォルダ
//  - 開発時: このプロジェクトのフォルダ
function baseDir() {
  return app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
}
// 保存先はユーザーの「ピクチャ」直下の「CheckListMaker」フォルダ。
// （Windows なら %USERPROFILE%\Pictures\CheckListMaker）
function screenshotDir() {
  try {
    return path.join(app.getPath('pictures'), 'CheckListMaker');
  } catch (_) {
    // ピクチャを取得できない環境では、アプリのあるディレクトリ直下へフォールバック。
    return path.join(baseDir(), 'CheckListMaker');
  }
}
// レンダラーから受け取るセッションフォルダ引数の検証（2-R4）。
// 「ピクチャ配下 CheckListMaker」の直下に解決されるパスだけを許可する
// （レンダラー侵害時に任意のフォルダ・ファイルへ触らせないため）。不正は null。
function resolveSessionDirArg(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  const resolved = path.resolve(dir);
  return path.dirname(resolved) === path.resolve(screenshotDir()) ? resolved : null;
}
// セッション内の画像ファイル名（001.png / 001z.png / 001e.png 形式）だけを許可する。
// z = 拡大（2-R3）・e = ドラッグ終点（2-R2b）。
const SESSION_IMAGE_RE = /^\d{3,}[ze]?\.png$/;

// Windows/macOS/Linux で使えないファイル名文字を除去する。
function sanitizeName(s) {
  const cleaned = String(s || '')
    .replace(/[\\/:*?"<>| -]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return cleaned || '記録';
}
// ── アプリケーションメニュー（左上のメニューバー。すべて日本語）─────────
// Electron 既定メニューは英語（File/Edit/View…）のため、標準ロールに日本語ラベルを
// 当てたメニューを組んで差し替える。ロールがネイティブの挙動（コピー/貼り付け/拡大…）を担う。
function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    // macOS はアプリ名メニュー（一番左）を先頭に置くのが慣習。
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: 'about', label: `${app.name} について` },
            { type: 'separator' },
            { role: 'hide', label: `${app.name} を隠す` },
            { role: 'hideOthers', label: 'ほかを隠す' },
            { role: 'unhide', label: 'すべて表示' },
            { type: 'separator' },
            { role: 'quit', label: `${app.name} を終了` },
          ],
        }]
      : []),
    {
      label: 'ファイル',
      submenu: [isMac ? { role: 'close', label: 'ウィンドウを閉じる' } : { role: 'quit', label: '終了' }],
    },
    {
      label: '編集',
      submenu: [
        { role: 'undo', label: '元に戻す' },
        { role: 'redo', label: 'やり直す' },
        { type: 'separator' },
        { role: 'cut', label: '切り取り' },
        { role: 'copy', label: 'コピー' },
        { role: 'paste', label: '貼り付け' },
        { role: 'delete', label: '削除' },
        { role: 'selectAll', label: 'すべて選択' },
      ],
    },
    {
      label: '表示',
      submenu: [
        // 編集中の欄を確定して保存を終えてから読み直す（v1.0.14・計画外。save-before-close.js）
        { label: '再読み込み', accelerator: 'CmdOrCtrl+R', click: (_item, win) => reloadAfterSave(win, false) },
        { label: '強制的に再読み込み', accelerator: 'CmdOrCtrl+Shift+R', click: (_item, win) => reloadAfterSave(win, true) },
        { type: 'separator' },
        { role: 'resetZoom', label: '実際のサイズ' },
        { role: 'zoomIn', label: '拡大' },
        { role: 'zoomOut', label: '縮小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全画面表示' },
      ],
    },
    {
      label: 'ウィンドウ',
      submenu: [
        { role: 'minimize', label: '最小化' },
        ...(isMac
          ? [{ role: 'zoom', label: 'ズーム' }, { type: 'separator' }, { role: 'front', label: 'すべてを手前に移動' }]
          : [{ role: 'close', label: '閉じる' }]),
      ],
    },
    {
      label: 'ヘルプ',
      submenu: [
        { label: '操作マニュアル', click: () => openManual() },
        { label: 'MCP連携設定…', click: () => showMcpSettings() },
        { type: 'separator' },
        { label: 'バージョン情報', click: () => showVersion() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── ヘルプ ──────────────────────────────────────────────
// 操作マニュアル（Word）を OS の既定のアプリで開く（docs/spec-manual.md・manualfile.js）。
async function openManual() {
  const win = BrowserWindow.getFocusedWindow() || mainWin || undefined;
  const fail = (detail) => dialog.showMessageBox(win, {
    type: 'warning', title: '操作マニュアル', message: '操作マニュアルを開けませんでした。', detail, buttons: ['OK'],
  });
  let file = null;
  try {
    const dir = manualDir({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appDir: __dirname });
    file = prepareManual({ dir, version: app.getVersion(), tmpDir: app.getPath('temp') });
  } catch (err) {
    console.error('操作マニュアルの準備に失敗しました:', err);
    return fail('マニュアルのファイルを用意できませんでした。');
  }
  if (!file) return fail('マニュアルのファイルが見つかりません。アプリを入れ直してください。');
  const err = await shell.openPath(file); // 成功なら空文字
  if (err) {
    console.error('操作マニュアルを開けませんでした:', err);
    return fail('Word など、.docx のファイルを開けるアプリが必要です。');
  }
}
function showVersion() {
  const win = BrowserWindow.getFocusedWindow() || mainWin || undefined;
  dialog.showMessageBox(win, {
    type: 'info', title: 'バージョン情報', message: `${app.name} v${app.getVersion()}`,
    detail: '操作マニュアルは「ヘルプ」→「操作マニュアル」で開けます。', buttons: ['OK'],
  });
}

// Claude Desktop・Claude Code に登録する内容を、この PC のパスを入れて表示する（仕様 4.3）。
// 設定ファイルはアプリが書き換えない。［コピー］でクリップボードに写す。
async function showMcpSettings() {
  const { clipboard } = require('electron');
  const win = BrowserWindow.getFocusedWindow() || mainWin || undefined;
  const scriptPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'mcp-server.js')
    : path.join(__dirname, 'mcp-server.js');
  const cfg = mcpBridge.clientConfig({ execPath: process.execPath, scriptPath, userData: app.getPath('userData') });
  const { response } = await dialog.showMessageBox(win, {
    type: 'info',
    title: 'MCP連携設定',
    message: 'Claude Desktop・Claude Code から CheckListMaker の手順書を読み書きできます（CheckListMaker の起動中だけ）。',
    detail:
      '■ Claude Desktop: 設定 → 開発者 → 設定を編集 で開く claude_desktop_config.json の "mcpServers" に、次の "checklistmaker" を加えて、Claude Desktop を起動し直してください。\n\n' +
      cfg.desktop + '\n\n' +
      '■ Claude Code: 次のコマンドを実行してください。\n\n' + cfg.code,
    buttons: ['Claude Desktop の設定をコピー', 'Claude Code のコマンドをコピー', '閉じる'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  if (response === 0) clipboard.writeText(cfg.desktop);
  if (response === 1) clipboard.writeText(cfg.code);
}

// ── ウィンドウ生成 ──────────────────────────────────────────
// 初めて開く時の窓の大きさ。画像を右に並べる編集画面と、作業中の手順一覧が、窓を広げなくても表示される広さにし、
// 画面の作業領域（タスクバーを除いた範囲）に収める（v1.3.0）
function firstWindowSize(area) {
  return { defaultWidth: Math.min(1440, area.width), defaultHeight: Math.min(900, area.height) };
}

function createMainWindow() {
  // 前回のウインドウの位置・大きさ・最大化を <userData>/window-state.json に覚えて復元する
  //（ユーザー要望 2026-09-11。毎回同じ大きさに戻るのを止める）。画面外に出た保存値は
  // ライブラリが既定値に戻す。ガジェット窓・ガイド窓は固定サイズなので対象外。
  const winState = windowStateKeeper(firstWindowSize(screen.getPrimaryDisplay().workArea));
  mainWin = new BrowserWindow({
    x: winState.x,
    y: winState.y,
    width: winState.width,
    height: winState.height,
    minWidth: 640,
    minHeight: 480,
    title: 'CheckListMaker',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 録画中はメイン窓を最小化する（撮影対象から退ける）。最小化＝非表示中でも
      // マーカー合成用の executeJavaScript が滞らないよう、レンダラーの
      // バックグラウンドスロットリングを止めておく。
      backgroundThrottling: false,
    },
  });
  winState.manage(mainWin); // resize / move / close で保存し、最大化状態も復元する
  // 閉じる前に、編集中の欄（手順名・メモ・本文など）を確定して保存を終える（v1.0.14・計画外）
  guardCloseUntilSaved(mainWin);
  mainWin.loadFile('index.html');
  mainWin.on('closed', () => {
    mainWin = null;
  });
}

// スクリーンショットに写らない録画ガジェット窓。
// 高さは「1枚撮影」「取り込みへ進む」の1行ぶん拡張済み（v1.0.10）。赤字の警告が出たら
// GADGET_WARN_H だけ伸ばす（カードは 100vh なので一緒に伸びる。warnGadget）。
const GADGET_W = 320;
// v1.1.0: チェック「常に手前に表示する」の 1 行（27px。Chromium で行の追加の前後を測った差）を加えた
const GADGET_H = 389; // 中身の下端 372px（Electron 31 実測の 345px＋27px）＋カードの下の余白
const GADGET_WARN_H = 60; // 警告2〜3行ぶん（2行で 54px）
function createGadget() {
  const display = screen.getPrimaryDisplay();
  const { width } = display.workAreaSize;
  gadgetWin = new BrowserWindow({
    width: GADGET_W,
    height: GADGET_H,
    x: width - 340,
    y: 24,
    frame: false,
    transparent: true,
    alwaysOnTop: gadgetOnTop,
    skipTaskbar: gadgetOnTop, // 手前に固定しない時は、隠れても戻せるようタスクバーに表示する
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Windows10(2004+)/macOS では画面キャプチャから除外できる。
  // Linux/X11 では効かないことがあるため、その場合は撮影直前に隠す方式
  // （captureAndSave 内）で確実に除外する。
  if (!IS_LINUX) gadgetWin.setContentProtection(true);
  applyGadgetOnTop(gadgetWin);
  gadgetWin.loadFile('gadget.html');
  gadgetWin.webContents.on('did-finish-load', () => {
    if (gadgetWin && !gadgetWin.isDestroyed()) {
      gadgetWin.webContents.send('gadget:init', {
        ...gadgetStatePayload(),
        count: sessionShots,
        name: recordName,
        markerOn: clickMarkerOn,
        dragOn: dragRecordOn,
        onTop: gadgetOnTop,
        snapKey: SNAP_KEY.label,
      });
      registerSnapKey(); // 失敗の警告をガジェットに出せるよう、読み込み後に登録する
    }
  });
  const w = gadgetWin;
  // ✕・OS の閉じる操作。1枚以上撮っていれば確認の窓を出す（取り込む／取り込まずに閉じる／やめる）。
  // 「取り込みへ進む」などプログラムから閉じるときは destroy() を使うので、ここは通らない。
  w.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    confirmCloseGadget();
  });
  w.on('closed', () => {
    unregisterSnapKey();
    // finishSession を通らずに閉じた（想定外）ときも、セッションを確定して本体を戻す。
    if (gadgetWin === w) {
      gadgetWin = null;
      if (!quitting) finishSession({ importNow: false, byUser: false });
    }
  });
  // ガジェットの画面が異常終了した時は、録画を止めるボタンが使えない。キーとマウスの監視を残さないよう、ガジェットを閉じて録画を終える
  w.webContents.on('render-process-gone', (_e, d) => {
    console.error('録画ガジェットの画面が異常終了しました:', d && d.reason);
    if (!quitting && !w.isDestroyed()) w.destroy(); // closed の処理が、監視を止めて本体へ知らせる
  });
}

// ── 常に手前に表示する（docs/spec-gadget-always-on-top.md）──────────────
function gadgetSettingsPath() {
  return path.join(app.getPath('userData'), 'gadget-settings.json');
}
function readGadgetSettings() {
  for (const file of [gadgetSettingsPath(), `${gadgetSettingsPath()}.bak`]) {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch (_) { /* ない・読めない時は、1 つ前の内容か既定 */ }
  }
  return {};
}
function loadGadgetOnTop() {
  const v = readGadgetSettings();
  return typeof v.alwaysOnTop === 'boolean' ? v.alwaysOnTop : true;
}
// 同じファイルに Claude 版も書くため、鍵を取って読み直し、この項目だけを変える（data-files.js）
function saveGadgetOnTop(on) {
  return createFiles(fs.promises, path.sep).update(gadgetSettingsPath(), (v) => Object.assign(v, { alwaysOnTop: on }))
    .catch((err) => console.error('録画ガジェットの設定を保存できませんでした:', err));
}
function applyGadgetOnTop(win) {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(gadgetOnTop, 'screen-saver');
  win.setSkipTaskbar(gadgetOnTop);
}
function setGadgetOnTop(on) {
  gadgetOnTop = !!on;
  applyGadgetOnTop(gadgetWin);
  saveGadgetOnTop(gadgetOnTop);
  return { ok: true };
}

// ── 1枚撮影のキー（F9）────────────────────────────────────────
// ガジェットが開いている間だけ登録する（この間、ほかのアプリには F9 が届かない）。
function registerSnapKey() {
  const acc = SNAP_KEY.accelerator;
  let ok = false;
  try {
    ok = globalShortcut.isRegistered(acc) || globalShortcut.register(acc, () => snapShot());
  } catch (err) {
    console.error('1枚撮影のキーを登録できませんでした:', err);
  }
  if (!ok) warnGadget(`${SNAP_KEY.label} キーを使えません（ほかのアプリが使っています）。「1枚撮影」ボタンで撮ってください。`);
}
function unregisterSnapKey() {
  try {
    globalShortcut.unregister(SNAP_KEY.accelerator);
  } catch (_) { /* noop */ }
}

// ── 録画制御 ────────────────────────────────────────────────
// 状態遷移（v1.0.10・docs/spec-capture-snap-and-import.md）:
//   idle → openGadget（ready: ガジェット表示・フック停止）
//        → startCapture（recording: フック開始・撮影有効）⇄ pauseRecording（paused: 録画停止中）
//        → finishSession（idle へ。「取り込みへ進む」か ✕ の確認の窓から）
//   1枚撮影（snapShot）は ready / recording / paused のどれでも撮れる。
//   セッションフォルダは最初の録画開始か最初の1枚撮影で作り、finishSession まで続く。

// 【ready】ガジェットを開くだけ。撮影は「録画開始」ボタン（rec:begin）か1枚撮影まで始めない。
function openGadget(rawName) {
  if (gadgetWin && !gadgetWin.isDestroyed()) {
    gadgetWin.focus(); // 既に開いていれば前面へ出すだけ
    return { ok: true };
  }
  sessionShots = 0;
  recordedMs = 0;
  startTime = 0;
  everRecorded = false;
  lastSnapAt = 0;
  clickMarkerOn = true; // セッションごとに既定の ON へ戻す
  dragRecordOn = false; // ドラッグ記録はセッションごとに既定の OFF へ戻す（2-R2b）
  gadgetOnTop = loadGadgetOnTop(); // 常に手前に表示するかは、前に選んだ状態で開く
  recordName = sanitizeName(rawName);
  try {
    fs.mkdirSync(screenshotDir(), { recursive: true });
  } catch (err) {
    console.error('保存フォルダの作成に失敗しました:', err);
  }
  createGadget();
  // 準備段階からアプリ本体を最小化して撮影対象から退ける。最小化中は
  // mainWin.isVisible()===false となり、isOnOwnWindow のメイン窓分岐が
  // 自然に無効化されるため、本体に重なる他アプリのクリックも撮影できる。
  if (mainWin && !mainWin.isDestroyed()) {
    try { mainWin.minimize(); } catch (_) { /* noop */ }
  }
  notifyState(); // 本体の「画像インポート」をガジェットが開いている間は押せなくする
  return { ok: true };
}

// セッションフォルダ（録画のまとまり）が無ければ作る。最初の録画開始か最初の1枚撮影で呼ぶ。
// 作成に失敗しても撮影は続け、各撮影の保存失敗として既存の警告経路に乗せる。
function ensureSession() {
  if (session.isActive()) return true;
  lastAppName = null; // アプリ切り替えの検出はセッション単位（停止・再開ではリセットしない）
  try {
    session.startSession(recordName, screenshotDir(), { now: Date.now() });
    return true;
  } catch (err) {
    console.error('録画セッションフォルダの作成に失敗しました:', err);
    warnGadget('保存フォルダを作成できません。保存先を確認してください。');
    return false;
  }
}

// 【recording】ガジェットの「録画開始」「録画再開」で呼ばれる。ここでフックを起こす。
// 再開のときは同じセッションフォルダに続き番号で撮る（v1.0.10）。
function startCapture() {
  if (recording) return { ok: true, startTime, elapsedMs: recordedMs };
  if (!gadgetWin || gadgetWin.isDestroyed()) return { ok: false };
  ensureSession();
  recording = true;
  everRecorded = true;
  pendingDown = null;
  pendingCapture = null;
  lastShot = { x: 0, y: 0, t: 0 };
  pressedKeys.clear();
  typing = null;
  lastKeyStep = { combo: '', t: 0 };
  startTime = Date.now();
  // UIA 要素解決の子プロセスを起動（Windows のみ・失敗してもフォールバック文で録画継続）。
  uia.start();
  // クリック直前キャプチャの撮影プロセスを起動（Windows のみ・失敗しても従来の撮影で録画継続）。
  capture.start();
  try {
    uIOhook.start();
  } catch (err) {
    console.error('グローバルマウスフックの開始に失敗しました:', err);
    // macOS の「アクセシビリティ」未許可などで失敗し得る。ユーザーに気づかせる。
    warnGadget('入力監視を開始できません。OSの許可（アクセシビリティ）を確認してください。');
  }
  startPrecapture(); // クリック「直前」フレームの定期取得を開始
  notifyState();
  sendGadgetState();
  return { ok: true, startTime, elapsedMs: recordedMs };
}

// 【paused】録画を止める（v1.0.10）。ガジェットは閉じず、本体は最小化のまま、セッションは続く
// （「録画再開」で続きを撮れる）。取り込みは「取り込みへ進む」（finishSession）で行う。
function pauseRecording() {
  if (!recording) return { ok: true, elapsedMs: recordedMs };
  recording = false;
  recordedMs += Date.now() - startTime;
  // 入力中のタイピングバーストがあれば確定する（2-R2b ②。撮影プロセスが
  // 生きているうちに保存キューへ積む）。
  finalizeTyping({});
  stopPrecapture();
  pendingDown = null;
  pendingCapture = null;
  pressedKeys.clear();
  try {
    uIOhook.stop();
  } catch (err) {
    console.error('グローバルマウスフックの停止に失敗しました:', err);
  }
  // 撮影プロセスは CPU を使うので止めるが、停止直前のクリックがまだ保存キュー（persistChain）に
  // 残っていることがあるため、キューの完了を待ってから止める。その間に再開されたら止めない。
  persistChain.then(() => {
    if (!recording) capture.stop();
  });
  notifyState();
  sendGadgetState();
  return { ok: true, elapsedMs: recordedMs };
}

// セッションを終える（v1.0.10。以前の stopRecording の後半）。ガジェットを閉じて本体を前面へ戻し、
// 保存キューの完了を待ってセッションを確定してから rec:done を送る。
//   importNow: true  … 取り込みウィザードを開かせる（「取り込みへ進む」・確認の窓の「取り込む」）
//   importNow: false … 開かせず、本体はトーストで知らせるだけ（確認の窓の「取り込まずに閉じる」）
// 0枚のセッションはフォルダごと削除されるため shots:0 で通知し、本体はトースト表示のみ行う。
// セッションを作らないまま閉じた（何も撮っていない）ときは通知しない。
//   byUser: false … 利用者が閉じたのではない時。ほかの窓で打っている文字を奪わないよう、本体を手前へ出しても入力先は移さない
function finishSession({ importNow, byUser = true }) {
  pauseRecording();
  if (gadgetWin && !gadgetWin.isDestroyed()) {
    const w = gadgetWin;
    gadgetWin = null; // closed ハンドラから再帰しないよう先に外す
    w.destroy(); // close() だと close ハンドラの確認の窓が出るため destroy で閉じる
  }
  restoreMainWindow({ activate: byUser }); // 開いたときに最小化した本体を元に戻して前面へ
  notifyState();
  // recording=false・ガジェットなし以降は新規の enqueue が無いため、この時点のチェーンが最終形。
  persistChain.then(() => {
    uia.stop();
    capture.stop();
    const ended = session.endSession();
    if (!ended) return;
    const payload = ended.removed
      ? { dir: null, shots: 0, import: importNow }
      : { dir: ended.dir, shots: ended.shots, import: importNow };
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('rec:done', payload);
    } else if (payload.dir && importNow) {
      // 本体が閉じられている等でウィザードを出せないときは、素材が行方不明に
      // ならないよう従来どおりフォルダを開いておく。
      try {
        shell.openPath(payload.dir);
      } catch (err) {
        console.error('保存フォルダを開けませんでした:', err);
      }
    }
  });
  return { ok: true };
}

// ✕・OS の閉じる操作（v1.0.10）。1枚以上撮っていれば確認の窓を出す。0枚なら黙って閉じる。
async function confirmCloseGadget() {
  if (closeAsking || !gadgetWin || gadgetWin.isDestroyed()) return;
  if (sessionShots === 0) {
    finishSession({ importNow: false });
    return;
  }
  closeAsking = true;
  let res;
  try {
    res = await dialog.showMessageBox(gadgetWin, {
      type: 'question',
      title: 'CheckListMaker',
      message: `撮った画像が ${sessionShots} 枚あります。取り込みますか？`,
      detail: '「取り込まずに閉じる」を選んでも、画像はピクチャの CheckListMaker フォルダに残ります。' +
        'あとから「画像インポート」ボタンで取り込めます。',
      buttons: ['取り込む', '取り込まずに閉じる', 'やめる'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
  } catch (err) {
    console.error('確認の窓を出せませんでした:', err);
    res = { response: 2 };
  } finally {
    closeAsking = false;
  }
  if (res.response === 0) finishSession({ importNow: true });
  else if (res.response === 1) finishSession({ importNow: false });
}

// ── 1枚撮影（v1.0.10）────────────────────────────────────────
// ガジェットのボタンか F9 で、マウスカーソルのあるモニタ全体を1枚撮る。録画していなくても撮れる。
// クリック位置の枠・拡大画像は付けず、手順文は空（取り込みウィザードで書く）。
function snapShot() {
  if (!gadgetWin || gadgetWin.isDestroyed()) return { ok: false };
  const now = Date.now();
  if (now - lastSnapAt < SNAP_GUARD_MS) return { ok: false, skipped: true }; // 押しっぱなしの連射
  lastSnapAt = now;
  ensureSession();
  // 入力中の文字があれば先に入力の手順として確定する（手順の順番を保つ）。
  if (recording) finalizeTyping({});
  const pt = cursorPhysPoint();
  const capPromise = grabSnap(pt.x, pt.y);
  persistChain = persistChain
    .then(async () => {
      const shot = await capPromise;
      if (shot) persistSnap(shot);
    })
    .catch((err) => {
      console.error('1枚撮影の保存に失敗しました:', err);
      warnGadget('スクリーンショットを保存できません。画面収録の許可や保存先を確認してください。');
    });
  return { ok: true };
}

// マウスカーソルの位置（物理 px）。uiohook は録画中しか動かないので Electron から取る。
function cursorPhysPoint() {
  const dip = screen.getCursorScreenPoint();
  try {
    return screen.dipToScreenPoint(dip); // Windows / Linux
  } catch (_) {
    return dip; // 変換非対応プラットフォーム（macOS）は DIP のまま
  }
}

// その場で1枚撮る。撮影プロセスがあればそれで（source: 'grab'）、無ければ従来の撮影（'ondemand'）。
async function grabSnap(physX, physY) {
  captureBusy = true; // 事前キャプチャのポーリングと衝突させない
  try {
    const shot = await grabNow(physX, physY);
    return { ...shot, source: shot.origin ? 'grab' : 'ondemand' };
  } catch (err) {
    console.error('1枚撮影に失敗しました:', err);
    warnGadget('スクリーンショットを撮影できません。画面収録の許可や保存先を確認してください。');
    return null;
  } finally {
    captureBusy = false;
  }
}

// 【保存】1枚撮影（kind:"snap"・サイドカー v5）。マーカー・拡大なし・文は空。
function persistSnap(shot) {
  const { raw, disp } = shot;
  const { fileName } = session.recordShot(raw, {
    kind: 'snap',
    text: '',
    display: { id: disp.id, boundsDip: disp.bounds, scaleFactor: disp.scaleFactor },
    capture: { source: shot.source, ageMs: null },
  });
  notifyShotSaved(raw, fileName);
}

function restoreMainWindow({ activate = true } = {}) {
  if (mainWin && !mainWin.isDestroyed()) {
    try {
      if (!activate) { mainWin.showInactive(); return; }
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    } catch (_) { /* noop */ }
  }
}

// ── ガイド小窓（3-R6・仕様は docs/spec-3-R6-guide-overlay.md）────────
// 実行モード（3-R5）の再生用オーバーレイ。録画ガジェットと同じ
// 「常時最前面・撮影に写らない」小窓で、表示専用（実行状態は本体レンダラー側）。
const GUIDE_SIZE = { width: 320, height: 560 }; // 通常の大きさ（guide.html の SIZES.normal と同じ）
// 小窓の大きさと位置。右上の位置（anchor）を変えずに大きさを変え、作業領域からはみ出す時は収める
function guideBounds(anchor, size, area) {
  const width = Math.max(220, Math.min(900, area.width, Math.round(size.width) || GUIDE_SIZE.width));
  const height = Math.max(48, Math.min(720, area.height, Math.round(size.height) || GUIDE_SIZE.height));
  const fit = (v, from, room) => Math.max(from, Math.min(v, from + room));
  return { x: fit(anchor.right - width, area.x, area.width - width), y: fit(anchor.top, area.y, area.height - height), width, height };
}
let guideStep = null; // 小窓に表示する最新の内容
function createGuideWindow(payload) {
  if (guideWin && !guideWin.isDestroyed()) {
    guideWin.show();
    sendGuideStep(payload);
    return;
  }
  const area = screen.getPrimaryDisplay().workArea;
  const anchor = { right: area.x + area.width - 24, top: area.y + 24 };
  guideWin = new BrowserWindow({
    ...guideBounds(anchor, GUIDE_SIZE, area),
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  guidePlaced = { ...guideWin.getBounds(), anchor };
  // 画面キャプチャから除外（決定3）。Linux/X11 で効かない既知事項は
  // 録画ガジェットと同じ（再生用は撮影と無関係のため隠す代替はしない）。
  if (!IS_LINUX) guideWin.setContentProtection(true);
  guideWin.setAlwaysOnTop(true, 'screen-saver');
  // 小窓の画面を、別のページへ移さない（本文の中のリンク・ファイルのドロップ）
  guideWin.webContents.on('will-navigate', (e) => e.preventDefault());
  guideWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  guideStep = payload;
  guideWin.loadFile('guide.html');
  guideWin.webContents.on('did-finish-load', () => sendGuideStep(guideStep)); // 読み込みの間に手順が変わっても、最新の内容を表示する
  guideWin.on('closed', () => {
    guideWin = null;
    // ✕・OS 操作で閉じられたら本体へ通知（プレイヤーは全画面表示へ戻る）
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('guide:closed');
  });
}
function sendGuideStep(payload) {
  if (payload) guideStep = payload;
  if (guideWin && !guideWin.isDestroyed() && payload) {
    guideWin.webContents.send('guide:step', payload);
  }
}
ipcMain.handle('guide:open', (_e, payload) => {
  createGuideWindow(payload);
  return { ok: true };
});
ipcMain.handle('guide:update', (_e, payload) => {
  sendGuideStep(payload);
  return { ok: true };
});
ipcMain.handle('guide:close', (_e, opts) => {
  if (guideWin && !guideWin.isDestroyed()) {
    const w = guideWin;
    guideWin = null; // 意図した終了では closed ハンドラの guide:closed を送らない
    w.removeAllListeners('closed');
    w.close();
  }
  if (opts && opts.focusMain) restoreMainWindow(); // 完走時は本体を前面に（決定2）
  return { ok: true };
});
// 小窓 → 本体: 操作（complete / skip / prev / image-prev / image-next）を中継する
ipcMain.on('guide:action', (_e, action) => {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('guide:action', action);
});
// 折りたたみ／展開／画像の一時拡大に合わせた小窓のサイズ変更
ipcMain.on('guide:resize', (_e, size) => {
  if (!guideWin || guideWin.isDestroyed() || !size) return;
  // 右上の位置を変えずに大きさを変える（ボタンの位置が動かない）。画面からはみ出す時は作業領域に収め、
  // 次に大きさを変える時は、ユーザーが窓を動かしていなければ、収める前の位置を基準にする
  try {
    const b = guideWin.getBounds();
    const moved = !guidePlaced || guidePlaced.x !== b.x || guidePlaced.y !== b.y || guidePlaced.width !== b.width;
    const anchor = moved ? { right: b.x + b.width, top: b.y } : guidePlaced.anchor;
    const area = screen.getDisplayMatching(b).workArea;
    guideWin.setBounds(guideBounds(anchor, size, area));
    guidePlaced = { ...guideWin.getBounds(), anchor };
  } catch (_) { /* noop */ }
});

// 本体へ録画状態を送る。active = ガジェットが開いている（録画準備・録画中・録画停止中）。
function notifyState() {
  if (mainWin && !mainWin.isDestroyed()) {
    const active = !!(gadgetWin && !gadgetWin.isDestroyed());
    mainWin.webContents.send('rec:state', { recording, active, count: sessionShots });
  }
}

// ガジェットの表示状態（v1.0.10）: ready（録画準備）/ recording（録画中）/ paused（録画停止中）。
// elapsedMs は停止までの録画時間の累計、startTime は今回の録画開始時刻（録画中だけ意味を持つ）。
function gadgetStatePayload() {
  const mode = recording ? 'recording' : everRecorded ? 'paused' : 'ready';
  return { mode, elapsedMs: recordedMs, startTime };
}
// 本体の「録画停止」など、ガジェットの外で状態が変わったときもガジェットの表示をそろえる。
function sendGadgetState() {
  if (gadgetWin && !gadgetWin.isDestroyed()) {
    gadgetWin.webContents.send('gadget:state', gadgetStatePayload());
  }
}

// ガジェットへ警告（赤字表示）を送る。撮影したのに0枚、を防ぐための導線。
function warnGadget(message) {
  if (gadgetWin && !gadgetWin.isDestroyed()) {
    gadgetWin.webContents.send('gadget:warn', { message });
    // 警告の行が窓の下からはみ出さないよう、一度だけ窓を伸ばす（v1.0.10）。
    try {
      const [w, h] = gadgetWin.getSize();
      if (h < GADGET_H + GADGET_WARN_H) gadgetWin.setSize(w, GADGET_H + GADGET_WARN_H);
    } catch (_) { /* noop */ }
  }
}

// ── 座標・ディスプレイ ──────────────────────────────────────
// uiohook は物理ピクセル座標。getBounds/各 display.bounds は DIP。HiDPI のため変換する。
function toDip(physX, physY) {
  try {
    return screen.screenToDipPoint({ x: physX, y: physY });
  } catch (_) {
    return { x: physX, y: physY }; // 変換非対応プラットフォームは物理のまま
  }
}

// クリック座標（物理px）が自アプリ窓（メイン窓・ガジェット窓）の上かどうか。
// 自アプリの操作（録画ボタン・停止ボタン含む）は撮影対象から外す。
function isOnOwnWindow(physX, physY) {
  const pt = toDip(physX, physY);
  const inBounds = (win) => {
    if (!win || win.isDestroyed() || !win.isVisible()) return false;
    const b = win.getBounds();
    return pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height;
  };
  // ガジェットを常に手前に表示している時は、座標が重なれば必ず自アプリ扱い。
  // 手前に固定していない時は、ほかの窓の後ろに隠れていることがあるため、ガジェットが前面（フォーカスあり）の時だけ
  // 自アプリ扱いにする。隠れていたガジェットを初めてクリックした時は、押した時点ではまだ前面でないが、
  // 離した時点（onMouseUp）では前面になっているので、そこで撮影を取り消す（docs/spec-gadget-always-on-top.md 決定 7）。
  if (inBounds(gadgetWin) && (gadgetOnTop || gadgetWin.isFocused())) return true;
  // ガイド小窓（3-R6）も同様に常に最前面。録画と同時利用したとき、小窓の
  // 「完了して次へ」等のクリックが録画に混入しないよう除外する（仕様の決定6）。
  if (inBounds(guideWin)) return true;
  // メイン窓は「実際に前面（フォーカス）にあるとき」だけ除外する。
  // Electron の isVisible() は他アプリの背後に隠れていても true を返すため、
  // 座標だけで判定すると、Excel 等を最大化して録画したときにメイン窓と座標が
  // 重なるクリックが誤って除外され「他アプリのクリックが撮れない」原因になる。
  // フォーカス条件を加えることで、背後に隠れているメイン窓は除外しない。
  if (mainWin && !mainWin.isDestroyed() && mainWin.isFocused() && inBounds(mainWin)) return true;
  return false;
}

// クリックした物理座標から、撮影対象のディスプレイ情報を求める。
// 返り値: { disp(Electron Display), shotId(screenshot-desktop の screen 指定/該当なしは null) }
// screenshot.listDisplays() は毎回プロセス起動を伴い遅いので TTL キャッシュする。
// ディスプレイ構成変更イベントで無効化（whenReady で配線）。
async function getShotDisplayList() {
  if (displayListCache && Date.now() - displayListCache.ts < DISPLAY_LIST_TTL_MS) {
    return displayListCache.list;
  }
  const list = await screenshot.listDisplays();
  displayListCache = { list, ts: Date.now() };
  return list;
}

async function resolveTargetDisplay(physX, physY) {
  const dip = toDip(physX, physY);
  const disp = screen.getDisplayNearestPoint(dip);
  let shotId = null;
  try {
    // ※ screenshot-desktop の列挙順/ID と Electron display.id は一致保証がない。
    //   ここでは getAllDisplays の並び順 index で対応付ける。実機で要検証（docs 参照）。
    const list = await getShotDisplayList();
    const all = screen.getAllDisplays();
    const idx = all.findIndex((d) => d.id === disp.id);
    if (idx >= 0 && list[idx]) shotId = list[idx].id;
  } catch (_) {
    /* 列挙失敗時はフル/プライマリ撮影へフォールバック */
  }
  return { disp, shotId };
}

// ── 事前キャプチャの制御 ─────────────────────────────────────
function startPrecapture() {
  if (PRECAPTURE_INTERVAL_MS <= 0) return; // 無効化スイッチ（従来方式のみ）
  stopPrecapture();
  preTimer = setInterval(pollPreFrame, PRECAPTURE_INTERVAL_MS);
}
function stopPrecapture() {
  if (preTimer) { clearInterval(preTimer); preTimer = null; }
  preFrame = null; // バッファ解放
}
async function pollPreFrame() {
  if (!recording || captureBusy) return; // クリック撮影中はスキップ（直列化）
  // 撮影プロセス（v1.0.8）が動いている間は、そちらが 100ms ごとに撮っているので休む。
  // 撮影プロセスが落ちたら、この従来の裏撮りが自然に再開する。
  if (capture.isActive()) return;
  captureBusy = true;
  try {
    const shot = await captureShot(lastCursor.x, lastCursor.y);
    preFrame = { raw: shot.raw, disp: shot.disp, ts: Date.now() };
  } catch (_) {
    /* 失敗は無視。クリック時のオンデマンド撮影へ自然フォールバック */
  } finally {
    captureBusy = false;
  }
}
// 使える事前キャプチャがあれば参照する（消費しない）。古い・別ディスプレイの
// フレームは null。キーボード系ステップ（2-R2b）は消費せずこのフレームを共有する
//（直後の mousedown が同じフレームをクリック撮影に使えるように）。
function peekFreshPreFrame(physX, physY) {
  if (!preFrame) return null;
  if (Date.now() - preFrame.ts > PRECAPTURE_MAX_AGE_MS) return null;
  const disp = screen.getDisplayNearestPoint(toDip(physX, physY));
  if (disp.id !== preFrame.disp.id) return null;
  return preFrame;
}
// mousedown 時に使える事前キャプチャがあれば取り出す（消費したら破棄）。
function takeFreshPreFrame(physX, physY) {
  const f = peekFreshPreFrame(physX, physY);
  if (f) preFrame = null; // 同じフレームを連続クリックで使い回さない
  return f;
}

// 撮影画像（物理px）にハイライトを合成する（2-R3）。
//   marker.shape === 'rect'  : 要素を囲む角丸の枠（rect = [x,y,w,h] 画像座標・PAD込み）
//   marker.shape === 'circle': 従来どおりクリック位置の赤い中抜きリング
// 新規依存を避け、メイン窓 renderer の canvas を executeJavaScript 経由で利用。
// 失敗時は素の画像（pngBuffer）をそのまま返す。
async function drawMarker(pngBuffer, marker, scaleFactor) {
  if (!mainWin || mainWin.isDestroyed()) return pngBuffer;
  const lineWidth = marker.lineWidth;
  let shape;
  if (marker.shape === 'rect') {
    const [rx, ry, rw, rh] = marker.rect;
    const corner = 6 * scaleFactor; // 枠の角丸半径
    shape = `ctx.roundRect(${rx}, ${ry}, ${rw}, ${rh}, ${corner});`;
  } else {
    shape = `ctx.arc(${marker.x}, ${marker.y}, ${marker.radius}, 0, Math.PI * 2);`;
  }
  const b64 = pngBuffer.toString('base64');
  // 録画中はメイン窓が最小化（document が hidden）されている。hidden 状態では
  // img.decode() の Promise が解決されず executeJavaScript がハングし、保存・枚数
  // カウント・プレビュー更新が全て止まる（＝直列キューごと詰まる）。そのため
  // 可視状態に依存しない onload 待ち＋同期 drawImage で合成する。
  const script = `(async () => {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('image load failed'));
      img.src = 'data:image/png;base64,${b64}';
    });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    ctx.beginPath();
    ${shape}
    ctx.lineWidth = ${lineWidth};
    ctx.strokeStyle = ${JSON.stringify(MARKER_COLOR)};
    ctx.stroke();
    return c.toDataURL('image/png');
  })()`;
  try {
    // 万一レンダラーが応答しなくても保存処理（枚数カウント・プレビュー更新）を
    // 止めないよう、合成にはタイムアウトを設ける。時間切れ時は素の画像で続行する。
    const exec = mainWin.webContents.executeJavaScript(script, true);
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('drawMarker timeout')), 4000)
    );
    const dataUrl = await Promise.race([exec, timeout]);
    const base64 = String(dataUrl).split(',')[1];
    if (base64) return Buffer.from(base64, 'base64');
  } catch (err) {
    console.error('マーカー合成に失敗しました（素の画像を保存します）:', err);
  }
  return pngBuffer;
}

// 【撮影】押下(mousedown)の瞬間に呼ぶ。クリック反応が起きる直前の画面を撮り、
// 生バッファ・対象ディスプレイ・押下座標を返す（保存はまだしない）。
// これにより「クリックすると消えるメニュー等」も消える前に写る。
async function captureShot(physX, physY) {
  const { disp, shotId } = await resolveTargetDisplay(physX, physY);

  // Linux で setContentProtection が効かない前提のため、撮影中はガジェットを隠す。
  const hideForShot = IS_LINUX && gadgetWin && !gadgetWin.isDestroyed() && gadgetWin.isVisible();
  try {
    if (hideForShot) gadgetWin.hide();
    const opts = { format: 'png' };
    if (shotId != null) opts.screen = shotId;
    const raw = await screenshot(opts);
    return { raw, disp, physX, physY };
  } finally {
    if (hideForShot && gadgetWin && !gadgetWin.isDestroyed()) gadgetWin.showInactive(); // 撮るたびに、打っている窓から入力先を奪わないように
  }
}

// 撮影プロセスから受け取った1枚（BGRA）を、保存処理が使う形（PNG・ディスプレイ・画像の原点）にする。
// origin は撮ったモニタの左上（物理 px）。画像内の座標はこれを引いて求める（v1.0.8）。
function frameToShot(f, physX, physY) {
  const data = Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength);
  const raw = nativeImage.createFromBitmap(data, { width: f.width, height: f.height }).toPNG();
  const disp = screen.getDisplayNearestPoint(toDip(physX, physY));
  return { raw, disp, origin: { x: f.rect.x, y: f.rect.y } };
}

// 【撮影 v1.0.8】イベント時刻 tick（uiohook の time）より前に撮り終えた1枚（source: 'preclick'）。
// 無ければ撮影プロセスでその場の1枚（'grab'）。撮影プロセスが使えなければ null（呼び出し側が従来の方法で撮る）。
// 撮影プロセスのリングは約 0.5 秒ぶんしか持たないので、保存キューの順番を待たずイベントの瞬間に呼ぶ。
async function frameBefore(tick, physX, physY) {
  if (!capture.isActive()) return null;
  try {
    if (Number.isFinite(tick)) {
      const f = await capture.pickBefore(tick, physX, physY);
      if (f) return { ...frameToShot(f, physX, physY), source: 'preclick', ageMs: tickDiff(tick, f.end) };
    }
    const g = await capture.grab(physX, physY);
    return g ? { ...frameToShot(g, physX, physY), source: 'grab', ageMs: null } : null;
  } catch (err) {
    // 受け取った1枚を PNG にできない等。呼び出し側が従来の撮影へ倒せるよう null を返す。
    console.error('撮影プロセスの画像を使えませんでした（従来の撮影で続行します）:', err);
    return null;
  }
}

// 【撮影 v1.1.0】入力の確定（tick = 確定のきっかけの time）の画像。最後に打った字がまだ画面に表示されて
// いない時は、表示された後の1枚（source: 'input'。ageMs は確定の何 ms 後に撮り始めたかを負の数で）。
// それ以外は今までどおり確定より前に撮り終えた1枚。撮影プロセスが返せなければ frameBefore に任せる。
// 仕様は docs/spec-preclick-capture.md の「入力の画像の時機」。
async function inputFrameAt(tick, physX, physY) {
  if (!capture.isActive()) return null;
  if (!Number.isFinite(tick)) {
    capture.endTyping();
    return frameBefore(tick, physX, physY);
  }
  try {
    const f = await capture.inputFrame(tick, physX, physY);
    if (f && f.source === 'input') return { ...frameToShot(f, physX, physY), source: 'input', ageMs: tickDiff(tick, f.start) };
    if (f) return { ...frameToShot(f, physX, physY), source: 'preclick', ageMs: tickDiff(tick, f.end) };
  } catch (err) {
    console.error('撮影プロセスの入力の画像を使えませんでした（今までどおりの1枚で続行します）:', err);
  }
  return frameBefore(tick, physX, physY);
}

// 撮影プロセスでその場の1枚（ドラッグの終点など）。使えなければ従来の screenshot-desktop。
async function grabNow(physX, physY) {
  const g = await capture.grab(physX, physY);
  if (g) return frameToShot(g, physX, physY);
  const shot = await captureShot(physX, physY);
  return { raw: shot.raw, disp: shot.disp };
}

// 画像の左上（物理 px）。撮影プロセスの1枚はモニタの矩形、従来の撮影は Electron の Display から求める。
function shotOrigin(shot) {
  if (shot && shot.origin) return shot.origin;
  const d = shot.disp;
  return { x: d.bounds.x * d.scaleFactor, y: d.bounds.y * d.scaleFactor };
}

// uiohook のボタン番号 → サイドカー用の名前（想定外の番号はそのまま数値で記録）。
function buttonName(button) {
  if (button === BTN_LEFT) return 'left';
  if (button === BTN_RIGHT) return 'right';
  return button;
}

// 【保存】離上(mouseup)で保存確定と判定したら呼ぶ。撮影済みバッファにクリック位置の
// マーカーを合成し、セッションフォルダへ画像＋メタデータ JSON を併記で書き出して
// （session.js / 2-R1）、ガジェットを更新する。
async function persistShot(shot) {
  const { raw, disp, physX, physY, button, clicks, source, ageMs, uiaPromise } = shot;
  // クリックの物理相対座標（撮影したモニタの左上原点）。
  const origin = shotOrigin(shot);
  const relX = physX - origin.x;
  const relY = physY - origin.y;

  // mousedown で並行キックした UIA 解決と合流し、手順文を生成する（2-R2）。
  // uia.resolve はタイムアウト込みで必ず解決するため、ここで詰まることはない。
  const uiaInfo = normalizeUia(uiaPromise ? await uiaPromise : null);
  const text = stepText(uiaInfo, { button: buttonName(button) });

  // ハイライト（要素枠 or 赤丸）と拡大画像の切り出し範囲を決める（2-R3）。
  let imageSize = null;
  try {
    const s = nativeImage.createFromBuffer(raw).getSize();
    if (s.width > 0 && s.height > 0) imageSize = { w: s.width, h: s.height };
  } catch (_) {
    /* サイズ不明なら拡大なし・赤丸フォールバックで続行 */
  }
  const plan = planShot({
    uia: uiaInfo,
    click: { x: relX, y: relY },
    imageSize,
    displayOrigin: origin,
    scale: disp.scaleFactor,
  });

  // 全景にハイライトを合成（トグル OFF なら素のまま）。
  let marker = { drawn: false };
  if (clickMarkerOn) {
    marker = plan.frame
      ? {
          drawn: true,
          shape: 'rect',
          rect: plan.frame,
          lineWidth: MARKER_LINE_WIDTH * disp.scaleFactor,
          color: MARKER_COLOR,
        }
      : {
          drawn: true,
          shape: 'circle',
          x: relX,
          y: relY,
          radius: MARKER_RADIUS * disp.scaleFactor,
          lineWidth: MARKER_LINE_WIDTH * disp.scaleFactor,
          color: MARKER_COLOR,
        };
  }
  const buf = marker.drawn ? await drawMarker(raw, marker, disp.scaleFactor) : raw;

  // 拡大画像 = ハイライト合成後の全景から切り出し（全景と見た目が必ず一致する）。
  // 生成失敗は撮影を止めない（サイドカーの zoom が null になるだけ）。
  let zoom = null;
  if (plan.zoom) {
    try {
      const [zx, zy, zw, zh] = plan.zoom.rect;
      const png = nativeImage
        .createFromBuffer(buf)
        .crop({ x: zx, y: zy, width: zw, height: zh })
        .toPNG();
      if (png && png.length > 0) zoom = { png, rect: plan.zoom.rect, source: plan.zoom.source };
    } catch (err) {
      console.error('拡大画像の生成に失敗しました（全景のみ保存します）:', err);
    }
  }

  const { fileName } = session.recordShot(buf, {
    button: buttonName(button),
    clicks,
    text,
    uia: uiaInfo,
    x: physX,
    y: physY,
    imagePoint: { x: relX, y: relY },
    display: { id: disp.id, boundsDip: disp.bounds, scaleFactor: disp.scaleFactor },
    marker,
    zoom,
    capture: { source, ageMs: ageMs == null ? null : ageMs },
    appChange: takeAppChange(uiaInfo),
  });
  notifyShotSaved(buf, fileName);
}

// 撮影枚数のカウントアップとガジェットのプレビュー更新（保存系の共通後処理）。
function notifyShotSaved(buf, fileName) {
  sessionShots += 1;
  let preview = '';
  try {
    preview = nativeImage.createFromBuffer(buf).resize({ width: 220 }).toDataURL();
  } catch (_) {
    /* サムネイル生成失敗は無視 */
  }
  if (gadgetWin && !gadgetWin.isDestroyed()) {
    gadgetWin.webContents.send('gadget:update', {
      count: sessionShots,
      preview,
      file: fileName,
    });
  }
}

// 直前保存ステップからの前面アプリ切り替えを検出する（2-R2b ⑤）。
// UIA が解決できたステップだけを比較対象にする（null は据え置き）。
// persistChain 内（直列）でのみ呼ぶこと。
function takeAppChange(uiaInfo) {
  const app = uiaInfo && uiaInfo.appName;
  if (!app) return null;
  const prev = lastAppName;
  lastAppName = app;
  return prev && prev !== app ? { from: prev, to: app } : null;
}

// 撮影済み Promise を直列キューに積む。セッション内の採番と書き込みが重ならないよう
// persistChain で1件ずつ順に保存する（撮影自体は押下時に並行で走ってよい）。
// extra には mouseup 時点でしか分からない情報（連続クリック数）を渡す。
function enqueuePersist(capPromise, extra) {
  persistChain = persistChain
    .then(async () => {
      const shot = await capPromise;
      if (shot) await persistShot({ ...shot, ...extra });
    })
    .catch((err) => {
      console.error('スクリーンショットの保存に失敗しました:', err);
      warnGadget('スクリーンショットを保存できません。画面収録の許可や保存先を確認してください。');
    });
}

// ── キーボード系ステップの保存（2-R2b ②③）──────────────────
// 撮影: イベントの瞬間に頼んだ撮影プロセスの1枚（framePromise。v1.0.8）優先。
// 無ければ従来どおり事前キャプチャ（peek・消費しない）、それも無ければその場で撮影。
// 失敗はステップごと諦める（録画は続行。console.error のみ）。
async function obtainKeyFrame(physX, physY, framePromise) {
  const fr = framePromise ? await framePromise : null;
  if (fr) return fr;
  const pre = peekFreshPreFrame(physX, physY);
  if (pre) return { raw: pre.raw, disp: pre.disp, source: 'precapture' };
  captureBusy = true;
  try {
    const shot = await captureShot(physX, physY);
    return { raw: shot.raw, disp: shot.disp, source: 'ondemand' };
  } catch (err) {
    console.error('キーボード操作の撮影に失敗しました:', err);
    return null;
  } finally {
    captureBusy = false;
  }
}

// 【保存】タイピングバーストの確定（②）。フォーカス要素の解決と合流し、確定時点の
// 画面を保存する。要素矩形が採用できればクリックと同じ枠ハイライト＋拡大を付ける。
async function persistInput(uiaPromise, enter, framePromise) {
  const uiaInfo = normalizeUia(uiaPromise ? await uiaPromise : null);
  const text = inputText(uiaInfo, { enter });

  // 撮影対象: フォーカス要素矩形の中心（無ければカーソル位置のディスプレイ）。
  let px = lastCursor.x;
  let py = lastCursor.y;
  const hasRect = Array.isArray(uiaInfo.rect) && uiaInfo.rect.length === 4;
  if (hasRect) {
    px = Math.round(uiaInfo.rect[0] + uiaInfo.rect[2] / 2);
    py = Math.round(uiaInfo.rect[1] + uiaInfo.rect[3] / 2);
  }
  const frame = await obtainKeyFrame(px, py, framePromise);
  if (!frame) return;
  const { raw, disp } = frame;
  const origin = shotOrigin(frame);
  const relX = px - origin.x;
  const relY = py - origin.y;

  let imageSize = null;
  try {
    const s = nativeImage.createFromBuffer(raw).getSize();
    if (s.width > 0 && s.height > 0) imageSize = { w: s.width, h: s.height };
  } catch (_) { /* サイズ不明なら枠・拡大なしで続行 */ }
  // 要素矩形が採用できたときだけ枠＋拡大を付ける。クリック中心フォールバックは
  // 使わない（キーボード操作に「クリック点」は無く、矩形中心の赤丸は誤解を招くため）。
  const plan = hasRect && imageSize
    ? planShot({
        uia: uiaInfo,
        click: { x: relX, y: relY },
        imageSize,
        displayOrigin: origin,
        scale: disp.scaleFactor,
      })
    : { frame: null, zoom: null };
  let marker = { drawn: false };
  let buf = raw;
  if (clickMarkerOn && plan.frame) {
    marker = {
      drawn: true,
      shape: 'rect',
      rect: plan.frame,
      lineWidth: MARKER_LINE_WIDTH * disp.scaleFactor,
      color: MARKER_COLOR,
    };
    buf = await drawMarker(raw, marker, disp.scaleFactor);
  }
  let zoom = null;
  if (plan.zoom && plan.zoom.source === 'element') {
    try {
      const [zx, zy, zw, zh] = plan.zoom.rect;
      const png = nativeImage.createFromBuffer(buf).crop({ x: zx, y: zy, width: zw, height: zh }).toPNG();
      if (png && png.length > 0) zoom = { png, rect: plan.zoom.rect, source: plan.zoom.source };
    } catch (err) {
      console.error('拡大画像の生成に失敗しました（全景のみ保存します）:', err);
    }
  }

  const { fileName } = session.recordShot(buf, {
    kind: 'input',
    keys: { type: 'input', enter: !!enter },
    text,
    uia: uiaInfo,
    imagePoint: plan.frame ? { x: relX, y: relY } : null,
    display: { id: disp.id, boundsDip: disp.bounds, scaleFactor: disp.scaleFactor },
    marker,
    zoom,
    capture: { source: frame.source, ageMs: frame.ageMs == null ? null : frame.ageMs },
    appChange: takeAppChange(uiaInfo),
  });
  notifyShotSaved(buf, fileName);
}

// 【保存】キー操作ステップ（③: Enter 単独・ショートカット）。押下時点の画面
//（＝効果が出る前）を保存する。マーカー・拡大なし。uia はアプリ切替検出と
// デバッグ用にフォーカス要素を記録するだけで、文はコンボから決まる。
async function persistKeyStep(combo, uiaPromise, framePromise) {
  const uiaInfo = normalizeUia(uiaPromise ? await uiaPromise : null);
  const frame = await obtainKeyFrame(lastCursor.x, lastCursor.y, framePromise);
  if (!frame) return;
  const { raw, disp } = frame;
  const { fileName } = session.recordShot(raw, {
    kind: 'key',
    keys: { type: 'shortcut', combo },
    text: keyStepText(combo),
    uia: uiaInfo,
    display: { id: disp.id, boundsDip: disp.bounds, scaleFactor: disp.scaleFactor },
    capture: { source: frame.source, ageMs: frame.ageMs == null ? null : frame.ageMs },
    appChange: takeAppChange(uiaInfo),
  });
  notifyShotSaved(raw, fileName);
}

// 【保存】ドラッグステップ（④）。始点画像は mousedown 時の撮影（クリックと同じ経路）、
// 終点画像は mouseup 時の撮影。両端に赤丸を焼き込み、文は両端の要素名から生成する。
async function persistDrag(shot, end) {
  const { raw, disp, physX, physY, source, ageMs, uiaPromise } = shot;
  const startUia = normalizeUia(uiaPromise ? await uiaPromise : null);
  const endUia = normalizeUia(end.uiaPromise ? await end.uiaPromise : null);
  const endShot = await end.capPromise; // { raw, disp } | null（撮影失敗）
  const text = dragText(startUia, endUia);

  const circleMarker = (d, relX, relY) => ({
    drawn: true,
    shape: 'circle',
    x: relX,
    y: relY,
    radius: MARKER_RADIUS * d.scaleFactor,
    lineWidth: MARKER_LINE_WIDTH * d.scaleFactor,
    color: MARKER_COLOR,
  });

  // 始点（主画像）
  const sOrigin = shotOrigin(shot);
  const sRelX = physX - sOrigin.x;
  const sRelY = physY - sOrigin.y;
  let marker = { drawn: false };
  let buf = raw;
  if (clickMarkerOn) {
    marker = circleMarker(disp, sRelX, sRelY);
    buf = await drawMarker(raw, marker, disp.scaleFactor);
  }

  // 終点（NNNe.png）。撮影失敗時は終点なし（始点と文だけでも保存する）。
  let endPng = null;
  let endMarker = { drawn: false };
  let endImagePoint = null;
  if (endShot) {
    const d2 = endShot.disp;
    const eOrigin = shotOrigin(endShot);
    const eRelX = end.x - eOrigin.x;
    const eRelY = end.y - eOrigin.y;
    endImagePoint = { x: eRelX, y: eRelY };
    endPng = endShot.raw;
    if (clickMarkerOn) {
      endMarker = circleMarker(d2, eRelX, eRelY);
      endPng = await drawMarker(endShot.raw, endMarker, d2.scaleFactor);
    }
  }

  const { fileName } = session.recordShot(buf, {
    kind: 'drag',
    button: 'left',
    text,
    uia: startUia,
    x: physX,
    y: physY,
    imagePoint: { x: sRelX, y: sRelY },
    display: { id: disp.id, boundsDip: disp.bounds, scaleFactor: disp.scaleFactor },
    marker,
    capture: { source, ageMs: ageMs == null ? null : ageMs },
    drag: {
      from: { x: physX, y: physY },
      to: { x: end.x, y: end.y },
      endPng,
      endImagePoint,
      endMarker,
      endUia: endUia,
    },
    appChange: takeAppChange(startUia),
  });
  notifyShotSaved(buf, fileName);
}

// タイピングバーストを確定し、入力ステップとして保存キューへ積む（②）。
// バーストが無ければ何もしない。enter = Enter キーでの確定か。tick = 確定のきっかけ
//（クリック・Tab・Enter・ショートカット）のイベント時刻。その前に撮り終えた1枚を今すぐ頼む（v1.0.8）。
// 最後に打った字がまだ画面に表示されていない時は、表示された後の1枚になる（v1.1.0。inputFrameAt）。
function finalizeTyping({ enter = false, tick } = {}) {
  if (!typing) return;
  const t = typing;
  typing = null;
  const framePromise = inputFrameAt(tick, lastCursor.x, lastCursor.y).catch(() => null);
  persistChain = persistChain
    .then(() => persistInput(t.uiaPromise, enter, framePromise))
    .catch((err) => {
      console.error('入力の手順の保存に失敗しました:', err);
    });
}

// キー操作ステップを保存キューへ積む（③）。同一コンボの連打は集約する。
function recordKeyStep(combo, tick) {
  const now = Date.now();
  if (combo === lastKeyStep.combo && now - lastKeyStep.t <= DEBOUNCE_MS) return;
  lastKeyStep = { combo, t: now };
  const uiaPromise = uia.resolveFocused();
  // 押した瞬間より前に撮り終えた1枚を今すぐ頼む（保存キューの順番を待つとリングから消えるため）
  const framePromise = frameBefore(tick, lastCursor.x, lastCursor.y).catch(() => null);
  persistChain = persistChain
    .then(() => persistKeyStep(combo, uiaPromise, framePromise))
    .catch((err) => {
      console.error('キー操作の手順の保存に失敗しました:', err);
    });
}

// ── キーボード監視ハンドラ（2-R2b ②③）──────────────────────
function onKeyDown(e) {
  if (!recording) return;
  if (pressedKeys.has(e.keycode)) return; // キーリピート（押しっぱなし）は無視
  pressedKeys.add(e.keycode);
  // 1枚撮影のキー（F9）は globalShortcut が撮影する。キー操作の手順としては記録しない（v1.0.10）。
  if (isSnapKey(e)) return;
  const c = classifyKeydown(e);
  if (c.type === 'modifier' || c.type === 'other') return;
  // 自アプリ（ガジェット・本体）へのキー入力は記録しない（クリックの
  // isOnOwnWindow と同じ趣旨。フォーカスが自アプリにあるかで判定する）。
  if (BrowserWindow.getFocusedWindow()) return;
  if (c.type === 'typing') {
    // バースト開始時に一度だけフォーカス要素（＝入力先）を解決する。
    // 撮影プロセスへは、印字キーの時刻を知らせる（入力の画像の時機 v1.1.0）。
    const first = !typing;
    if (first) typing = { uiaPromise: uia.resolveFocused() };
    capture.typed(e.time, first);
    return;
  }
  if (c.type === 'edit') { // バースト中の編集はそのまま継続（開始はしない）
    if (typing) capture.typed(e.time, false);
    return;
  }
  // 画像はキーを押した瞬間（e.time）より前に撮り終えた1枚を使う（v1.0.8）
  if (c.type === 'tab') { finalizeTyping({ tick: e.time }); return; } // フォーカス移動＝入力の区切り
  if (c.type === 'enter') {
    if (typing) { finalizeTyping({ enter: true, tick: e.time }); return; }
    recordKeyStep('Enter', e.time);
    return;
  }
  if (c.type === 'shortcut') {
    finalizeTyping({ tick: e.time }); // 入力中なら先に入力ステップを確定（順序: 入力 → キー操作）
    recordKeyStep(c.combo, e.time);
  }
}

function onKeyUp(e) {
  pressedKeys.delete(e.keycode);
}

// 直近撮影からの時間＋近接でデバウンス（ダブルクリック/連打を1枚に集約）。
function shouldDebounce(physX, physY) {
  const dt = Date.now() - lastShot.t;
  if (dt > DEBOUNCE_MS) return false;
  const dist = Math.hypot(physX - lastShot.x, physY - lastShot.y);
  return dist <= DEBOUNCE_DIST;
}

// デバウンスで集約されたダブルクリック（e.clicks >= 2）なら、直前に保存した
// クリックステップを「ダブルクリック」へ昇格する（2-R2b ①）。昇格したら true。
// 保存キューに積むことで、直前ステップの書き込み完了後に修正されることを保証する。
function maybeAmendDblClick(e) {
  if (e.button !== BTN_LEFT || !(e.clicks >= 2)) return false;
  if (!shouldDebounce(e.x, e.y)) return false; // 直前の撮影と別操作なら触らない
  const clicks = e.clicks;
  persistChain = persistChain.then(() => {
    session.amendLastShot((sc) => {
      if (sc.kind !== 'click' || sc.click.button !== 'left') return sc; // 対象外は触らない
      sc.click.clicks = clicks;
      sc.text = dblClickText(sc.uia);
      return sc;
    });
  });
  return true;
}

// ── マウス監視ハンドラ ──────────────────────────────────────
// 押下位置を覚えておき、離した位置との移動量でドラッグ/クリックを判別する。
// 撮影は押下(mousedown)の瞬間に開始し、離上(mouseup)で保存可否を確定する。
function onMouseDown(e) {
  if (!recording) return;
  // 入力中のタイピングバーストはクリックで区切る（2-R2b ②）。入力の画像もクリックより前に
  // 撮り終えた1枚にする（v1.0.8。撮影プロセスの1枚は使い切らないので、クリックと共有できる）。
  finalizeTyping({ tick: e.time });
  pendingDown = { button: e.button, x: e.x, y: e.y };
  pendingCapture = null; // 直前に未消費の撮影があれば破棄（連続 down 等）
  // 撮影対象になり得るクリックだけ、押下の瞬間に「寸前の画面」を確保する。
  if (!isShootableButton(e.button)) return; // 左/右以外は撮らない
  if (isOnOwnWindow(e.x, e.y)) { console.log('[rec] skip(down): own-window'); return; }
  if (shouldDebounce(e.x, e.y)) { console.log('[rec] skip(down): debounce'); return; }
  // 事前キャプチャがあればそれを使う（＝クリックより前の画面。クリックで
  // 消えるウインドウも写っている）。無ければ従来どおりこの場で撮影開始。
  // UIA 要素解決を撮影と並行して非同期キックする（2-R2）。クリックで消える
  // メニュー等も、押下の瞬間に依頼することで消える前に解決できる。
  // 決して reject せず、失敗・タイムアウト・非対応環境は null（フォールバック文）。
  const uiaPromise = uia.resolve(e.x, e.y);
  // 撮影プロセス（v1.0.8）が動いていれば、押下のイベント時刻より前に撮り終えた1枚を使う。
  // 受け取れなければ従来のその場撮影（screenshot-desktop）へ倒す。
  if (capture.isActive()) {
    pendingCapture = frameBefore(e.time, e.x, e.y)
      .then((fr) => fr || captureShot(e.x, e.y).then((shot) => ({ ...shot, source: 'ondemand', ageMs: null })))
      .then((fr) => ({ ...fr, physX: e.x, physY: e.y, button: e.button, uiaPromise }))
      .catch((err) => {
        console.error('スクリーンショットの撮影に失敗しました:', err);
        warnGadget('スクリーンショットを撮影できません。画面収録の許可や保存先を確認してください。');
        return null;
      });
    return;
  }
  const pre = takeFreshPreFrame(e.x, e.y);
  if (pre) {
    pendingCapture = Promise.resolve({
      raw: pre.raw, disp: pre.disp, physX: e.x, physY: e.y,
      button: e.button, source: 'precapture', uiaPromise,
    });
    return;
  }
  captureBusy = true; // ポーリングと衝突させない
  pendingCapture = captureShot(e.x, e.y)
    .then((shot) => ({ ...shot, button: e.button, source: 'ondemand', uiaPromise }))
    .catch((err) => {
      console.error('スクリーンショットの撮影に失敗しました:', err);
      warnGadget('スクリーンショットを撮影できません。画面収録の許可や保存先を確認してください。');
      return null;
    })
    .finally(() => { captureBusy = false; });
}

function onMouseUp(e) {
  if (!recording) return;
  const down = pendingDown;
  const cap = pendingCapture;
  pendingDown = null;
  pendingCapture = null;
  if (!cap) {
    // 押下時に撮影対象外だった（＝撮っていない）。デバウンスで集約された
    // ダブルクリック（押下時点で skip 済み）はここに来るため、昇格だけ行う。
    maybeAmendDblClick(e);
    return;
  }
  // 撮影済みバッファを保存するか、破棄するかを判定する。破棄時は cap を捨てるだけ。
  if (!down || down.button !== e.button) { console.log('[rec] skip(up): button-mismatch'); return; }
  if (!isShootableButton(e.button)) { console.log('[rec] skip(up): not-shootable'); return; }
  // 押下→離上が動いた＝ドラッグ。記録トグル ON（2-R2b ④）かつ十分な移動量の
  // 左ボタンなら1ステップとして記録し、それ以外は従来どおり撮らない。
  const moved = Math.hypot(e.x - down.x, e.y - down.y);
  if (moved > DRAG_THRESHOLD) {
    if (dragRecordOn && e.button === BTN_LEFT && moved >= DRAG_MIN_DIST && !isOnOwnWindow(e.x, e.y)) {
      // 終点の要素解決と撮影は mouseup のこの瞬間に開始する（保存キューで合流）。
      const end = {
        x: e.x,
        y: e.y,
        uiaPromise: uia.resolve(e.x, e.y),
        capPromise: (async () => {
          captureBusy = true;
          try {
            // 撮影プロセスがあればその場の1枚（速い）、無ければ従来の screenshot-desktop
            return capture.isActive() ? await grabNow(e.x, e.y) : await captureShot(e.x, e.y);
          } catch (err) {
            console.error('ドラッグ終点の撮影に失敗しました:', err);
            return null;
          } finally {
            captureBusy = false;
          }
        })(),
      };
      persistChain = persistChain
        .then(async () => {
          const shot = await cap;
          if (shot) await persistDrag(shot, end);
        })
        .catch((err) => {
          console.error('ドラッグの保存に失敗しました:', err);
          warnGadget('スクリーンショットを保存できません。画面収録の許可や保存先を確認してください。');
        });
      return;
    }
    console.log('[rec] skip(up): drag');
    return;
  }
  if (isOnOwnWindow(e.x, e.y)) { console.log('[rec] skip(up): own-window'); return; }
  if (shouldDebounce(e.x, e.y)) {
    if (!maybeAmendDblClick(e)) console.log('[rec] skip(up): debounce');
    return;
  }

  lastShot = { x: e.x, y: e.y, t: Date.now() };
  // clicks（連続クリック数）は mouseup 時点の値。デバウンスにより2回目の撮影は
  // 集約され、ダブルクリックは上の昇格（amendLastShot）で認識する（2-R2b ①）。
  enqueuePersist(cap, { clicks: e.clicks });
}

// ── .docx 出力 ──────────────────────────────────────────────
// レンダラー(index.html)から受け取った静的HTMLを .docx に変換し、
// ネイティブ保存ダイアログで書き出す。html-to-docx はネイティブ依存なしの純JS。
// .docx の中身を作る（保存先は決めない）。saveDocx と MCP の export_checklist（mcp-bridge.js）で使う。
// 失敗した時は例外（壊れた docx を作らない）。
async function buildDocxBuffer(html, meta) {
  let HTMLtoDOCX;
  try {
    HTMLtoDOCX = require('html-to-docx');
  } catch (e) {
    throw new Error('html-to-docx が見つかりません。プロジェクトで npm install を実行してください。');
  }
  // ページ設定は Word の手順書テンプレートに合わせて明示する
  // （html-to-docx の既定は US レター・余白 上下1440/左右1800 twip）。
  // 単位は TWIP（1mm ≈ 56.69twip）: A4 = 210×297mm、余白は上下 15mm・左右 25mm。
  // 上下を 15mm に詰めているのは、1工程が1ページに収まりやすくするため（印刷/PDF も同じ）。
  const MM = 56.6929; // twip / mm
  const buffer = await HTMLtoDOCX(html, null, {
    orientation: 'portrait',
    pageSize: { width: Math.round(210 * MM), height: Math.round(297 * MM) },
    margins: {
      top: Math.round(15 * MM),
      right: Math.round(25 * MM),
      bottom: Math.round(15 * MM),
      left: Math.round(25 * MM),
      header: 720,
      footer: 720,
      gutter: 0,
    },
    table: { row: { cantSplit: true } },
    // フッター（中身は後処理で「PAGE / NUMPAGES」に差し替え）と
    // 既定フォント（和文=游ゴシック・10.5pt・日本語）。docDefaults の eastAsia も後処理で游ゴシックに固定する。
    footer: true,
    pageNumber: true,
    font: '游ゴシック',
    fontSize: 21,
    complexScriptFontSize: 21,
    lang: 'ja-JP',
  });
  // 様式デザインへの後処理（見出しスタイル差し替え・表題/目次の注入・フッター等）。
  const { postProcessDocx } = require('./docx-postprocess');
  return postProcessDocx(buffer, meta || {});
}

async function saveDocx(event, payload) {
  const { title, html, meta } = payload || {};
  if (!html) return { error: 'HTML が空です。' };
  try {
    require.resolve('html-to-docx');
  } catch (e) {
    return { error: 'html-to-docx が見つかりません。プロジェクトで npm install を実行してください。' };
  }
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const safe =
    String(title || 'checklist')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 120) || 'checklist';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Word (.docx) として保存',
    defaultPath: safe + '.docx',
    filters: [{ name: 'Word 文書', extensions: ['docx'] }],
  });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try {
    // 失敗したらファイルを書かずにエラーを返す（壊れた docx を残さない）。
    const processed = await buildDocxBuffer(html, meta);
    fs.writeFileSync(filePath, processed);
    return { saved: true, filePath };
  } catch (e) {
    return { error: e.message };
  }
}

// ── HTML 保存 ───────────────────────────────────────────────
// レンダラーから受け取った単体HTML文書をネイティブ保存ダイアログで書き出す。
// （レンダラーの window.prompt() は Electron 非サポートのため、ファイル名の
//   入力はネイティブダイアログに任せる。）
async function saveHtmlFile(event, payload) {
  const { title, html } = payload || {};
  if (!html) return { error: 'HTML が空です。' };
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const safe =
    String(title || 'checklist')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 120) || 'checklist';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'HTML として保存',
    defaultPath: safe + '.html',
    filters: [{ name: 'HTML 文書', extensions: ['html'] }],
  });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try {
    fs.writeFileSync(filePath, html, 'utf8');
    return { saved: true, filePath };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Excel(.xlsx) / CSV 保存（3-A） ─────────────────────────────
// レンダラー(index.html)が組んだ宣言的な出力仕様（行の配列＋画像）から
// xlsx-export.js がワークブックを構築する。CSV はレンダラーが完成文字列
//（BOM 込み）まで作るため、ここではダイアログ＋書き込みだけ行う。
// 仕様は docs/spec-3-A-xlsx-csv.md 参照。
// .xlsx の中身を作る（保存先は決めない）。saveXlsx と MCP の export_checklist で使う。
async function buildXlsxBuffer(data) {
  let ExcelJS;
  try {
    ExcelJS = require('exceljs');
  } catch (e) {
    throw new Error('exceljs が見つかりません。プロジェクトで npm install を実行してください。');
  }
  const { buildXlsxWorkbook } = require('./xlsx-export');
  const wb = buildXlsxWorkbook(ExcelJS, data);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function saveXlsx(event, payload) {
  const { title, data } = payload || {};
  if (!data || !Array.isArray(data.rows)) return { error: '出力データが空です。' };
  try {
    require.resolve('exceljs');
  } catch (e) {
    return { error: 'exceljs が見つかりません。プロジェクトで npm install を実行してください。' };
  }
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const safe =
    String(title || 'checklist')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 120) || 'checklist';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Excel (.xlsx) として保存',
    defaultPath: safe + '.xlsx',
    filters: [{ name: 'Excel ブック', extensions: ['xlsx'] }],
  });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try {
    // 失敗したらファイルを書かない（壊れた xlsx を残さない）
    fs.writeFileSync(filePath, await buildXlsxBuffer(data));
    return { saved: true, filePath };
  } catch (e) {
    return { error: e.message };
  }
}

async function saveCsv(event, payload) {
  const { title, text } = payload || {};
  if (!text) return { error: 'CSV が空です。' };
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const safe =
    String(title || 'checklist')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 120) || 'checklist';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'CSV として保存',
    defaultPath: safe + '.csv',
    filters: [{ name: 'CSV ファイル', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try {
    fs.writeFileSync(filePath, text, 'utf8');
    return { saved: true, filePath };
  } catch (e) {
    return { error: e.message };
  }
}

// ── PDF 保存（印刷プレビューの「PDFに保存」） ─────────────────
// レンダラー側で #print-root に印刷ビューを流し込んだ状態で呼ばれる。
// printToPDF は @media print の CSS で描画されるため、画面と同じ見た目で
// 印刷ビューだけが出力される。
async function savePdfFile(event, payload) {
  const { title, scale, pageRanges } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const safe =
    String(title || 'checklist')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 120) || 'checklist';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'PDF として保存',
    defaultPath: safe + '.pdf',
    filters: [{ name: 'PDF 文書', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try {
    // preferCSSPageSize で CSS の @page（本文=A4/余白 上下15mm・左右25mm、表紙=A4/余白0）を尊重する。
    // これを付けないと printToPDF は既定余白を全ページに強制し、@page coverpage の
    // 余白0が効かず、A4 と等寸(794x1123px)の表紙が余白分だけはみ出してしまう。
    // scale: 出力倍率（1=100%）。UI 側で 30〜200% に制限しているが、Chromium の
    // 対応範囲（0.1〜2.0）に収まるようここでも防御的にクランプする。
    const n = Number(scale);
    const pdfScale = Number.isFinite(n) ? Math.max(0.3, Math.min(2, n)) : 1;
    // pageRanges: 1 始まりの範囲文字列（'2-5' / '3-'）。形が合わなければ無視して全ページ。
    const opts = { printBackground: true, preferCSSPageSize: true, scale: pdfScale };
    if (typeof pageRanges === 'string' && /^\d+(-\d*)?$/.test(pageRanges)) opts.pageRanges = pageRanges;
    const buf = await event.sender.printToPDF(opts);
    fs.writeFileSync(filePath, buf);
    // 出力結果をすぐ確認できるよう、既定のPDFビューアで開く。
    shell.openPath(filePath);
    return { saved: true, filePath };
  } catch (e) {
    return { error: e.message };
  }
}

// 画像ファイルの拡張子 → MIME。単一選択（pickImageFile）と複数選択の読み込み
// （readPickedImage）で共用する。
const IMAGE_PICK_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'];
function imageMimeFromExt(ext) {
  return ({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp',
  })[ext] || 'application/octet-stream';
}

// 画像挿入ボタン用のネイティブ「開く」ダイアログ。既定フォルダはユーザーの
// ピクチャ配下 CheckListMaker（スクショ保存先と同じ）。無ければ作成してから開く。
// 選択ファイルを dataURL にして返す（レンダラーの追加フローに載せる）。
async function pickImageFile(event) {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const dir = screenshotDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '画像を選択',
    defaultPath: dir,
    properties: ['openFile'],
    filters: [{ name: '画像', extensions: IMAGE_PICK_EXTENSIONS }],
  });
  if (canceled || !filePaths || !filePaths[0]) return { canceled: true };
  try {
    const p = filePaths[0];
    const buf = fs.readFileSync(p);
    const ext = path.extname(p).toLowerCase().replace('.', '');
    return { dataUrl: `data:${imageMimeFromExt(ext)};base64,${buf.toString('base64')}` };
  } catch (e) {
    return { error: e.message || '画像の読み込みに失敗しました' };
  }
}

// 画像一括インポート（フォルダから選択）用の複数選択ダイアログ。
// base64 を一括で返すとメモリが重いため、ここでは選択パスの一覧だけを返し、
// 実際の読み込みは image:readPicked で1枚ずつ行う（rec:image と同じ遅延読みの流儀）。
// セキュリティ: ダイアログで実際に選ばれたパスだけを許可リスト（Set）に登録し、
// readPickedImage はそこに含まれるパスしか読まない（レンダラー侵害時に任意
// ファイルを読ませないため。仕様は docs/spec-image-batch-import.md 2章）。
const pickedImagePaths = new Set();
async function pickImageFiles(event) {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const dir = screenshotDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '画像を選択（複数可）',
    defaultPath: dir,
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '画像', extensions: IMAGE_PICK_EXTENSIONS }],
  });
  if (canceled || !filePaths || !filePaths.length) return { canceled: true };
  const files = filePaths.map((p) => {
    const resolved = path.resolve(p);
    pickedImagePaths.add(resolved);
    return { path: resolved, name: path.basename(resolved) };
  });
  return { files };
}

// 許可リスト内のパスだけ dataURL で返す。不許可・読込失敗は null（rec:image と同じ）。
function readPickedImage(_event, filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const resolved = path.resolve(filePath);
  if (!pickedImagePaths.has(resolved)) return null;
  try {
    const buf = fs.readFileSync(resolved);
    const ext = path.extname(resolved).toLowerCase().replace('.', '');
    return `data:${imageMimeFromExt(ext)};base64,${buf.toString('base64')}`;
  } catch (e) {
    console.error('選択画像を読み込めませんでした:', resolved, e.message);
    return null;
  }
}

// ── アプリ起動 ──────────────────────────────────────────────
app.whenReady().then(() => {
  // ハンドラは一度だけ登録し、内部の recording フラグで制御する。
  uIOhook.on('mousedown', onMouseDown);
  uIOhook.on('mouseup', onMouseUp);
  // キーボード監視（2-R2b ②③）。フック自体は録画中しか動かない（uIOhook.start/stop）。
  uIOhook.on('keydown', onKeyDown);
  uIOhook.on('keyup', onKeyUp);
  // 事前キャプチャが「カーソルのあるディスプレイ」を撮れるよう追跡する
  //（フック自体は録画中しか動かないので待機中のコストは無い）。
  uIOhook.on('mousemove', (e) => { lastCursor.x = e.x; lastCursor.y = e.y; });
  // ディスプレイ構成が変わったら列挙キャッシュを捨てる。
  ['display-added', 'display-removed', 'display-metrics-changed'].forEach((ev) => {
    screen.on(ev, () => { displayListCache = null; });
  });

  ipcMain.handle('rec:start', (_e, name) => openGadget(name));
  ipcMain.handle('rec:begin', () => startCapture()); // 録画開始・再開
  ipcMain.handle('rec:pause', () => pauseRecording()); // 録画停止（ガジェットは閉じない・v1.0.10）
  ipcMain.handle('rec:snap', () => snapShot()); // 1枚撮影（v1.0.10）
  ipcMain.handle('rec:finish', () => finishSession({ importNow: true })); // 取り込みへ進む（v1.0.10）
  ipcMain.handle('rec:setMarker', (_e, on) => { clickMarkerOn = !!on; return { ok: true }; });
  ipcMain.handle('rec:setDrag', (_e, on) => { dragRecordOn = !!on; return { ok: true }; });
  ipcMain.handle('rec:setOnTop', (_e, on) => setGadgetOnTop(on));
  ipcMain.handle('rec:openDir', (_e, dirArg) => {
    // ガジェットのプレビュークリックから、スクショ保存フォルダを OS の
    // ファイルマネージャ（エクスプローラー）で開く。録画中は今撮っている
    // セッションのフォルダを開く。取り込みウィザードからはセッションフォルダを
    // 引数で指定できる（検証を通ったものだけ）。
    try {
      const dir = resolveSessionDirArg(dirArg) || session.sessionDir() || screenshotDir();
      fs.mkdirSync(dir, { recursive: true });
      shell.openPath(dir);
      return { ok: true };
    } catch (err) {
      console.error('保存フォルダを開けませんでした:', err);
      return { ok: false };
    }
  });
  // ── 取り込みウィザード用（2-R4）。dir は必ず resolveSessionDirArg の検証を通す ──
  ipcMain.handle('rec:sessions', () => session.listSessions(screenshotDir()));
  ipcMain.handle('rec:session', (_e, dir) => {
    const d = resolveSessionDirArg(dir);
    return d ? session.readSession(d) : null;
  });
  ipcMain.handle('rec:image', (_e, dir, name) => {
    const d = resolveSessionDirArg(dir);
    if (!d || typeof name !== 'string' || !SESSION_IMAGE_RE.test(name)) return null;
    try {
      const buf = fs.readFileSync(path.join(d, name));
      return 'data:image/png;base64,' + buf.toString('base64');
    } catch (err) {
      console.error('セッション画像を読み込めませんでした:', err);
      return null;
    }
  });
  ipcMain.handle('rec:markImported', (_e, dir) => {
    const d = resolveSessionDirArg(dir);
    const ok = d ? session.markImported(d) : false;
    if (!ok) console.error('取り込み済みマーク(importedAt)を記録できませんでした:', String(dir));
    return { ok };
  });
  ipcMain.handle('docx:save', (e, payload) => saveDocx(e, payload));
  ipcMain.handle('file:saveHtml', (e, payload) => saveHtmlFile(e, payload));
  ipcMain.handle('image:pickFile', (e) => pickImageFile(e));
  ipcMain.handle('image:pickFiles', (e) => pickImageFiles(e));
  ipcMain.handle('image:readPicked', (e, p) => readPickedImage(e, p));
  ipcMain.handle('xlsx:save', (e, payload) => saveXlsx(e, payload));
  ipcMain.handle('csv:save', (e, payload) => saveCsv(e, payload));
  ipcMain.handle('print:pdf', (e, payload) => savePdfFile(e, payload));
  // MCP の窓口（v1.1.0）。export_checklist の Word・Excel・PDF は、画面の出力と同じ処理で作る
  mcpHandle = mcpBridge.initMcpBridge({
    app, ipcMain, getWindow: () => mainWin,
    builders: {
      docx: (html, meta) => buildDocxBuffer(html, meta),
      xlsx: (data) => buildXlsxBuffer(data),
      pdf: (sender) => sender.printToPDF({ printBackground: true, preferCSSPageSize: true, scale: 1 }),
    },
  });
  // ファイル保存基盤（storage:* / image:*）。実装は storage.js（1-1）。
  storageHandle = initStorage(app, ipcMain);
  // エラーのローカルログ（log:write）。実装は errorlog.js（1-3）。
  initErrorLog(app, ipcMain);

  buildAppMenu();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// この窓で使っている画像の記録を外す（storage.js）。before-quit は、閉じるのをやめた時にも届くため、窓が閉じた後に行う
app.on('will-quit', () => { if (storageHandle) storageHandle.close(); });

// 終了時はフックを確実に止め、録画中ならセッションを確定する
// （通常は finishSession 経由で確定済み。ここは二重呼び出しでも無害）。
app.on('before-quit', () => {
  quitting = true; // ガジェットの ✕ の確認を出さずに閉じさせる
  if (mcpHandle) mcpHandle.close(); // mcp-endpoint.json を消す
  try {
    globalShortcut.unregisterAll();
  } catch (_) {
    /* noop */
  }
  try {
    uIOhook.stop();
  } catch (_) {
    /* noop */
  }
  uia.stop();
  capture.stop();
  try {
    session.endSession();
  } catch (_) {
    /* noop */
  }
});
