// preload.js
// メインプロセスとレンダラー（index.html / gadget.html）の安全な橋渡し。
// contextIsolation:true / nodeIntegration:false の下で、限定した API だけを
// window.recorderAPI として公開する。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('recorderAPI', {
  // この window が Electron 上で動いていることの目印（素のブラウザでは undefined）
  available: true,

  // ── メインアプリ（index.html）用 ──────────────────────────────
  // 録画ガジェットを開く（ready 状態。撮影はまだ始まらない）。
  // name は現在開いているチェックリスト名（ファイル名の接頭辞に使う）。
  startRecording: (name) => ipcRenderer.invoke('rec:start', name),
  // 録画停止（v1.0.10 からガジェットは閉じず、取り込みも開かない。ガジェットの停止と同じ）。
  stopRecording: () => ipcRenderer.invoke('rec:pause'),

  // ── ガジェット窓（gadget.html）用 ────────────────────────────
  // 「録画開始」「録画再開」ボタン。撮影を開始・再開する。戻り値 { ok, startTime, elapsedMs }。
  beginCapture: () => ipcRenderer.invoke('rec:begin'),
  // 「録画停止」ボタン（v1.0.10）。ガジェットは閉じず、録画を再開できる。戻り値 { ok, elapsedMs }。
  pauseRecording: () => ipcRenderer.invoke('rec:pause'),
  // 「1枚撮影」ボタン（v1.0.10）。F9 キーはメインプロセスが直接受ける。
  snap: () => ipcRenderer.invoke('rec:snap'),
  // 「取り込みへ進む」ボタン（v1.0.10）。ガジェットを閉じ、本体で取り込みウィザードを開く。
  finishSession: () => ipcRenderer.invoke('rec:finish'),
  // クリック位置の赤丸（〇マーカー）合成の ON/OFF。
  setMarker: (on) => ipcRenderer.invoke('rec:setMarker', !!on),
  // ドラッグ記録（始点終点2枚・2-R2b ④）の ON/OFF。既定 OFF。
  setDrag: (on) => ipcRenderer.invoke('rec:setDrag', !!on),
  // 録画ガジェットを常に手前に表示するか（docs/spec-gadget-always-on-top.md）。選んだ状態はメイン側が覚える。
  setOnTop: (on) => ipcRenderer.invoke('rec:setOnTop', !!on),
  // スクショ保存フォルダを OS のファイルマネージャで開く（プレビュークリック）。
  // dir（セッションフォルダ）を渡すとそのフォルダを開く（メイン側で検証される）。
  openShotsDir: (dir) => ipcRenderer.invoke('rec:openDir', dir),
  // 録画状態の変化通知 { recording, active（ガジェットが開いている）, count }。ボタン表示の同期に使う。
  onState: (cb) => {
    ipcRenderer.removeAllListeners('rec:state');
    ipcRenderer.on('rec:state', (_e, data) => cb(data));
  },

  // ── 取り込みウィザード（index.html）用（2-R4）─────────────────
  // セッション確定後に届く通知 { dir, shots, import }（0枚は dir:null, shots:0）。
  // import:false は「取り込まずに閉じる」（ウィザードは開かずトーストのみ。v1.0.10）。
  onDone: (cb) => {
    ipcRenderer.removeAllListeners('rec:done');
    ipcRenderer.on('rec:done', (_e, data) => cb(data));
  },
  // ピクチャ配下のセッション一覧（新しい順）。
  listSessions: () => ipcRenderer.invoke('rec:sessions'),
  // セッション1件の読み込み { info, dir, steps } / 不正・失敗は null。
  loadSession: (dir) => ipcRenderer.invoke('rec:session', dir),
  // セッション内の画像1枚を dataURL で取得（失敗は null）。
  readImage: (dir, name) => ipcRenderer.invoke('rec:image', dir, name),
  // 取り込み完了を session.json に記録する。
  markImported: (dir) => ipcRenderer.invoke('rec:markImported', dir),

  // ── ガジェット窓（gadget.html）用 ────────────────────────────
  // 起動時の初期情報（状態・経過時間・枚数・録画名・1枚撮影のキー）。
  onGadgetInit: (cb) => {
    ipcRenderer.removeAllListeners('gadget:init');
    ipcRenderer.on('gadget:init', (_e, data) => cb(data));
  },
  // 状態の変化 { mode: 'ready'|'recording'|'paused', elapsedMs, startTime }（v1.0.10）。
  // 本体のツールバーから停止したときも届く。
  onGadgetState: (cb) => {
    ipcRenderer.removeAllListeners('gadget:state');
    ipcRenderer.on('gadget:state', (_e, data) => cb(data));
  },
  // 撮影ごとの更新（枚数・最新プレビュー・ファイル名）。
  onGadgetUpdate: (cb) => {
    ipcRenderer.removeAllListeners('gadget:update');
    ipcRenderer.on('gadget:update', (_e, data) => cb(data));
  },
  // 失敗・権限拒否などの警告（ガジェットに赤字表示）。
  onGadgetWarn: (cb) => {
    ipcRenderer.removeAllListeners('gadget:warn');
    ipcRenderer.on('gadget:warn', (_e, data) => cb(data));
  },
});

// ガイド小窓（3-R6・仕様は docs/spec-3-R6-guide-overlay.md）。
// 実行モード（3-R5）を常時最前面の小窓で進めるための橋渡し。
// 実行状態は本体（index.html）側にあり、小窓（guide.html）は表示専用。
contextBridge.exposeInMainWorld('guideAPI', {
  available: true,
  // ── 本体（index.html）用 ──────────────────────────────────
  // 小窓を開く／表示中ステップを更新する。payload の形式は仕様書参照。
  open: (payload) => ipcRenderer.invoke('guide:open', payload),
  update: (payload) => ipcRenderer.invoke('guide:update', payload),
  // 小窓を閉じる。{ focusMain:true } で本体ウィンドウを前面に出す（完走時）。
  close: (opts) => ipcRenderer.invoke('guide:close', opts),
  // 小窓からの操作（'complete' | 'skip' | 'prev' | 'image-prev' | 'image-next'）。
  onAction: (cb) => {
    ipcRenderer.removeAllListeners('guide:action');
    ipcRenderer.on('guide:action', (_e, action) => cb(action));
  },
  // 小窓が ✕ や OS 操作で閉じられた通知（プレイヤーは全画面表示に戻る）。
  onClosed: (cb) => {
    ipcRenderer.removeAllListeners('guide:closed');
    ipcRenderer.on('guide:closed', () => cb());
  },
  // ── 小窓（guide.html）用 ─────────────────────────────────
  onStep: (cb) => {
    ipcRenderer.removeAllListeners('guide:step');
    ipcRenderer.on('guide:step', (_e, data) => cb(data));
  },
  sendAction: (action) => ipcRenderer.send('guide:action', action),
  resize: (size) => ipcRenderer.send('guide:resize', size),
});

// ファイル保存基盤（Electron 版のみ・ロードマップ 1-1）。state 本体は
// <userData>/data/checklists.json、画像は images/ に1枚1ファイルで保存する。
// 素のブラウザでは window.storageAPI が undefined → 従来の localStorage 保存。
contextBridge.exposeInMainWorld('storageAPI', {
  available: true,
  // state 全体の読み込み。戻り値 { ok, json:string|null } / { ok:false, error }。
  load: () => ipcRenderer.invoke('storage:load'),
  // state 全体（JSON文字列）のアトミック書き込み。戻り値 { ok } / { ok:false, error } /
  // { ok:false, conflict:true, error }（読み込んだ後にほかのアプリが保存していた。opts.force で上書きする）。
  save: (json, opts) => ipcRenderer.invoke('storage:save', json, opts),
  // 保存のために、ほかの窓の保存が終わるのを待っているか（true・false）の通知。右上の表示に使う。
  onWaiting: (cb) => {
    ipcRenderer.removeAllListeners('storage:waiting');
    ipcRenderer.on('storage:waiting', (_e, on) => cb(on));
  },
  // 画像 dataURL を個別ファイルへ保存し参照 'img:<uuid>.<ext>' を返す。
  imageSave: (dataUrl) => ipcRenderer.invoke('image:save', dataUrl),
  // 参照から dataURL を復元する。戻り値 { ok, dataUrl } / { ok:false, error }。
  imageGet: (ref) => ipcRenderer.invoke('image:get', ref),
  // 参照先ファイルの削除（通常フローでは未使用。GC は起動時にメイン側で実施）。
  imageDelete: (ref) => ipcRenderer.invoke('image:delete', ref),
});

// エラーのローカルログ（Electron 版のみ・ロードマップ 1-3）。レンダラーで捕捉した
// エラーを <userData>/logs/error.log に JSONL で追記する。外部送信はしない。
contextBridge.exposeInMainWorld('appLogAPI', {
  // entry: { kind, message, stack?, extra? }。戻り値 { ok } / { ok:false, error }。
  error: (entry) => ipcRenderer.invoke('log:write', entry),
});

// ファイルの出力（Electron 版のみ。save-target.js）。保存先は、押した時にすぐ選んでもらう（choose）。中身を作った後に、受け取った
// ticket を付けて書く。素のブラウザ・単体 HTML・Claude 版では undefined
contextBridge.exposeInMainWorld('saveAPI', {
  // payload = { kind: 'docx' | 'xlsx' | 'csv' | 'html' | 'json' | 'pdf', title }。戻り値 = { ticket, name } / { canceled }
  choose: (payload) => ipcRenderer.invoke('save:choose', payload),
  // CSV（BOM 込み）・HTML・JSON の文字列を書く。戻り値 = { saved, name, ticket } / { error }
  text: (payload) => ipcRenderer.invoke('save:text', payload),
  // 保存したファイルを、既定のアプリで開く。戻り値 = { ok } / { error }
  open: (ticket) => ipcRenderer.invoke('save:open', ticket),
  // 中身を作れなかった時に、保存先を忘れる（ファイルには触れない）
  drop: (ticket) => ipcRenderer.invoke('save:drop', ticket),
});
// .docx。レンダラーから静的HTMLを受け取り、メインプロセスで .docx に変換して書く。
contextBridge.exposeInMainWorld('docxAPI', {
  available: true,
  // payload = { ticket, html, meta }。戻り値 = { saved, name, ticket } / { error }
  save: (payload) => ipcRenderer.invoke('docx:save', payload),
});
// Excel(.xlsx) / CSV（3-A。仕様: docs/spec-3-A-xlsx-csv.md）。ワークブックはメインプロセス（xlsx-export.js）が作る。
// 素のブラウザ・単体HTMLでは undefined のためボタン自体が出ない。
contextBridge.exposeInMainWorld('xlsxAPI', {
  available: true,
  // payload = { ticket, data }。戻り値 = { saved, name, ticket } / { error }
  save: (payload) => ipcRenderer.invoke('xlsx:save', payload),
});
contextBridge.exposeInMainWorld('csvAPI', {
  available: true,
  // payload = { ticket, text（BOM込みCSV文字列） }
  save: (payload) => ipcRenderer.invoke('save:text', payload),
});

// HTML 保存と、画像を選ぶ窓（Electron 版のみ）。
contextBridge.exposeInMainWorld('fileAPI', {
  available: true,
  // payload = { ticket, html }。戻り値 = { saved, name, ticket } / { error }
  saveHtml: ({ ticket, html }) => ipcRenderer.invoke('save:text', { ticket, text: html }),
  // 画像挿入ボタン用のネイティブ「開く」ダイアログ。既定フォルダは
  // ピクチャ\CheckListMaker（無ければ作成）。戻り値 = { dataUrl } / { canceled } / { error }。
  pickImage: () => ipcRenderer.invoke('image:pickFile'),
  // 画像一括インポート用の複数選択ダイアログ。パス一覧だけを返す。
  // 戻り値 = { files: [{ path, name }] } / { canceled }。
  pickImages: () => ipcRenderer.invoke('image:pickFiles'),
  // pickImages で選んだパスを1枚ずつ dataURL で読む（許可リスト外・失敗は null）。
  readPickedImage: (p) => ipcRenderer.invoke('image:readPicked', p),
});

// PDF 保存（Electron 版のみ）。#print-root に印刷ビューを流し込んだ状態で呼ぶと、
// 現在のページを @media print の見た目で PDF 化して保存する。
contextBridge.exposeInMainWorld('printAPI', {
  available: true,
  // payload = { ticket, scale, pageRanges }。戻り値 = { saved, name, ticket } / { error }
  savePdf: (payload) => ipcRenderer.invoke('print:pdf', payload),
});

// AI 連携（MCP。v1.1.0・docs/spec-claude-edition-mcp.md 4 章）。main.js の mcp-bridge.js が
// MCP サーバーから受けたツールの呼び出しを ai:request で画面（index.html の aiBridge）へ渡し、
// 画面は ai:response で答える。ファイル出力の書き込みは ai:writeExport で main に頼む。
contextBridge.exposeInMainWorld('aiBridgeAPI', {
  available: true,
  // fn({ id, tool, args }) を登録する（1 回だけ）
  onRequest: (fn) => ipcRenderer.on('ai:request', (_e, req) => fn(req)),
  // { id, ok, result } / { id, ok:false, error }
  respond: (r) => ipcRenderer.send('ai:response', r),
  // payload = { format, title, path?, text? | html,meta? | data? }。戻り値 = { saved, filePath } / { saved:false, error }
  writeExport: (payload) => ipcRenderer.invoke('ai:writeExport', payload),
  // 印刷・PDF と同じページの PDF（get_page_image）。戻り値 = { ok, data: Uint8Array } / { ok:false, error }
  printPdf: () => ipcRenderer.invoke('ai:printPdf'),
});
