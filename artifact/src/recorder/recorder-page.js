// recorder-page.js — Claude 版のキャプチャ撮影のページ側（v1.1.0。docs/spec-claude-edition-mcp.md 11 章）
//
// アプリとしてインストールした Windows の Claude 版で、デスクトップ版と同じ window.recorderAPI を作る。
// 検知・撮影・描き込み・PNG の保存は、PowerShell の中で動く C# のプログラム（Recorder.cs）が行う。
// このファイルは、デスクトップ版の main.js と同じ決まりで「何を手順として残すか」を決め、
// session.js と同じ形のセッションフォルダ（session.json・NNN.json）を書く。
//
// main.js との対応（同じ名前の関数は同じことをする）:
//   openGadget / startCapture / pauseRecording / finishSession / confirmCloseGadget / snapShot /
//   onMouseDown / onMouseUp / onKeyDown / finalizeTyping / recordKeyStep /
//   persistShot / persistInput / persistKeyStep / persistDrag / persistSnap / maybeAmendDblClick
// 違い: 画像は「押した瞬間にフックの中で撮った 1 枚」（Recorder.cs）を使う（仕様 11.3）。
'use strict';

const { normalizeUia, stepText, dblClickText, inputText, keyStepText, dragText } = require('../../../steptext');
const { classifyKeydown, keycodeFromScan, SNAP_KEY } = require('../../../keys');
const { planShot } = require('../../../zoomcrop');
const { createFiles } = require('../../../data-files');

// main.js と同じ値（変えるときは両方を直す）
const BTN_LEFT = 1;
const BTN_RIGHT = 2;
const DRAG_THRESHOLD = 5;
const DRAG_MIN_DIST = 24;
const DEBOUNCE_MS = 300;
const DEBOUNCE_DIST = 24;
const MARKER_RADIUS = 20;
const MARKER_LINE_WIDTH = 4;
const MARKER_COLOR = '#ef4444';
const MARKER_CORNER = 6; // drawMarker の角丸半径（scaleFactor 比例前）
const SNAP_GUARD_MS = 400;
const UIA_TIMEOUT_MS = 2000; // uia.js と同じ
// 入力の画像は、最後に打った字が画面に表示されるまで、C# が確定から最大 0.5 秒待って送る（v1.1.0。
// docs/spec-preclick-capture.md の「入力の画像の時機」）。届かない時は、確定の前の 1 枚を使う。
const INPUT_WAIT_TIMEOUT_MS = 1500;
const CALL_TIMEOUT_MS = 20000; // 撮影・保存の返事を待つ上限
const START_TIMEOUT_MS = 60000; // C# のコンパイル（保存した物がない時）を含めて、録画ガジェットが表示されるまでの上限

const SESSION_VERSION = 2;
const SIDECAR_VERSION = 5;
const SESSION_IMAGE_RE = /^\d{3,}[ze]?\.png$/;
const UIA_EMPTY = Object.freeze({
  resolved: false, name: null, controlType: null, rect: null, windowTitle: null, appName: null,
});

// 録画ガジェットと確認の窓の文言（gadget.html・main.js と同じ）。C# のソースに日本語を書かないため、ここから渡す。
const LABELS = {
  mode_ready: '録画準備', mode_recording: '録画中', mode_paused: '録画停止中',
  toggle_ready: '● 録画開始', toggle_recording: '■ 録画停止', toggle_paused: '● 録画再開',
  countUnit: '枚',
  marker: 'クリック位置を赤で強調する',
  drag: 'ドラッグを記録する',
  ontop: '常に手前に表示する',
  title: '録画ガジェット', // 手前に固定しない時に、タスクバーのボタンに表示する名前
  snap: '1枚撮影',
  snapKey: SNAP_KEY.label,
  finish: '取り込みへ進む →',
  tip_close: '閉じる（撮った画像があれば、取り込むかどうかを確認します）',
  tip_openDir: 'クリックで保存フォルダを開く',
  tip_snap: 'マウスのある画面を1枚撮ります。F9 キーでも撮れます（ほかのアプリのメニューを開いたまま撮れます）',
  tip_ontop: 'チェックを外すと、ほかの窓の後ろに隠れます。隠れた時は、タスクバーの「録画ガジェット」で手前に戻せます',
  tip_finish: '撮った画像を手順として取り込みます（ガジェットを閉じて、取り込み画面を開きます）',
};
const WARN_SAVE = 'スクリーンショットを保存できません。保存先を確認してください。';
const WARN_SHOOT = 'スクリーンショットを撮影できません。';
const WARN_HOOK = '入力監視を開始できません。録画ガジェットを閉じて、開き直してください。';
const WARN_HOTKEY = `${SNAP_KEY.label} キーを使えません（ほかのアプリが使っています）。「1枚撮影」ボタンで撮ってください。`;
const WARN_FOLDER = '保存フォルダを作成できません。保存先を確認してください。';
const START_FAILED = 'キャプチャ撮影を始められませんでした。会社の設定で Windows PowerShell が使えないことがあります。';
const ENDED_TEXT = (n) => `録画ガジェットが終了しました。撮った画像（${n}枚）は保存しました。「画像インポート」から取り込めます。`;

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}
function stampFor(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
// main.js の sanitizeName と同じ
function sanitizeName(s) {
  const cleaned = String(s || '')
    .replace(/[\\/:*?"<>| -]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return cleaned || '記録';
}
// 1 行の JSON。ASCII 以外の文字は \uXXXX にする（PowerShell の文字コードに左右されないため）。
function asciiJson(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
function decodeB64Utf8(b64) {
  try {
    const bin = atob(String(b64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  } catch (_) {
    return '';
  }
}
function encodeUtf16B64(text) {
  let bin = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    bin += String.fromCharCode(c & 0xff, c >> 8);
  }
  return btoa(bin);
}

// PowerShell の起動部（-EncodedCommand で渡す）。Recorder.cs のコンパイルの結果（.dll）を dir に保存し、次からはそれを読み込んで動かす。
// スクリプトファイルを実行しないため、実行ポリシーの影響を受けない（仕様 11.2。保存の決まりは 11.6）。
//   保存する名前: recorder-<Recorder.cs のハッシュ>-<.NET の版>-<.dll のハッシュ>.dll。1 つでも違えば使わない
//   保存・読み込みができない時は、これまでどおり Add-Type でコンパイルする。recorder-….skip を置き、7 日の間は保存を試さない（失敗のたびに遅くしないため）
//   コンパイルする時は、先に {"ev":"compile"} の行を送る。ページは、これを受けて Recorder.cs を書き出す
//   New-Object などの Utility のコマンドは、使うと部品の読み込みが増えるため、これまでどおりの道と、失敗した時だけに使う
//   古い物は、録画ガジェットを閉じた後に Recorder.cs の CleanSaved が片付ける
// spawn の渡し方によっては命令の長さに上限（8191 字）があるため、短く書く
function launcherScript(dir, sep, csHash) {
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  return [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `$d = ${q(dir + sep)}; $key = ${q(csHash)}`,
    '$t0 = [Diagnostics.Process]::GetCurrentProcess().StartTime',
    "$log = ''; $file = ''; $from = 'saved'; $t = $null",
    "function Mark($n) { $script:log += ',\"' + $n + '\":' + [int]([DateTime]::Now - $t0).TotalMilliseconds }",
    "function Hash($b) { [BitConverter]::ToString([Security.Cryptography.SHA256CryptoServiceProvider]::new().ComputeHash($b)).Replace('-', '').Substring(0, 16) }",
    'function Say($s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }',
    '$io = [IO.File]',
    "function Load($f) { try { [Reflection.Assembly]::LoadFrom($f).GetType('ClmRecorder.Program', $true) } catch { } }",
    "Mark 'script'",
    '[void][IO.Directory]::CreateDirectory($d)',
    "$name = \"recorder-$key-\" + [Diagnostics.FileVersionInfo]::GetVersionInfo([Object].Assembly.Location).FileVersion.Split(' ')[0]",
    // ない時は 1601 年が返る
    '$new = $save = ([DateTime]::Now - $io::GetLastWriteTime("$d$name.skip")).TotalDays -gt 7',
    'if ($save) { foreach ($f in [IO.Directory]::GetFiles($d, "$name-*.dll")) { try {',
    'if (!$t -and $f -eq "$d$name-$(Hash ($io::ReadAllBytes($f))).dll") { $t = Load $f; if ($t) { $file = $f } elseif ($io::Exists($f)) { $save = $false } }',
    '} catch { } } }',
    'if (!$t) {',
    "$from = 'compiled'; Say '{\"ev\":\"compile\"}'",
    'for ($i = 0; ; $i++) {',
    'try { $b = $io::ReadAllBytes("${d}Recorder.cs"); if ((Hash $b) -eq $key) { break } } catch { }',
    "if ($i -ge 500) { throw 'Recorder.cs を読み込めませんでした' }",
    '[Threading.Thread]::Sleep(20)',
    '}',
    '$src = [Text.Encoding]::UTF8.GetString($b)',
    "Mark 'source'",
    "$names = @('System', 'System.Windows.Forms', 'System.Drawing', 'UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System.Web.Extensions')",
    'if ($save) { try {',
    '$p = [CodeDom.Compiler.CompilerParameters]::new()',
    "$p.OutputAssembly = $f = \"${d}build-$PID.dll\"; $p.CompilerOptions = '/optimize+'",
    // 参照する部品は .NET のフォルダか、その中の WPF フォルダにある。読み込まずに、場所だけを渡す
    '$w = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()',
    'foreach ($n in $names + \'System.Core\') { $r = "$w$n.dll"; if (!$io::Exists($r)) { $r = "${w}WPF\\$n.dll" }; [void]$p.ReferencedAssemblies.Add($r) }',
    '$c = [Microsoft.CSharp.CSharpCodeProvider]::new().CompileAssemblyFromSource($p, $src)',
    "Mark 'compile'",
    'if (!$c.NativeCompilerReturnValue) {',
    'try { $n = "$d$name-$(Hash ($io::ReadAllBytes($f))).dll"; $io::Move($f, $n); $f = $n } catch { }',
    '$t = Load $f; $file = $f',
    '}',
    '} catch { } }',
    'if (!$t) {',
    "$from = 'addtype'; $file = ''",
    'if ($new) { try { $io::WriteAllText("$d$name.skip", \'\') } catch { } }',
    '$refs = @()',
    "foreach ($n in $names) { $a = [Reflection.Assembly]::LoadWithPartialName($n); if ($a) { $refs += $a.Location } }",
    'Add-Type -TypeDefinition $src -Language CSharp -ReferencedAssemblies $refs',
    '$t = [ClmRecorder.Program]',
    '}',
    '}',
    "Mark 'code'",
    '$t::Run("{`"from`":`"$from`"$log}", $d, $name, $file)',
    '} catch {',
    '$m = ($_ | Out-String)',
    "Say ('{\"ev\":\"fatal\",\"b64\":\"' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($m)) + '\"}')",
    'exit 1',
    '}',
  ].join('\n');
}

// 本物の C# のプログラムを起動する（Windows のみ）。返す: { send(obj), kill() }。
// 標準出力は 1 行 1 件の JSON として onMessage に渡す。csHash は csSource の SHA-256 の先頭 16 字（大文字の 16 進）
function spawnPowerShell({ desktop, csSource, csHash, workDir, sep, onMessage, onExit, onStderr }) {
  let proc = null;
  let buf = '';
  let ended = false;
  const queue = [];
  const end = (code, err) => {
    if (ended) return;
    ended = true;
    onExit(code, err);
  };
  // 起動部がコンパイルする時だけ、C# のソースを書き出す（保存した物を使う時は、書き出しを待たない）
  // 起動部が前のファイルを読んでいる瞬間は書けない（EBUSY）ため、少し待って書き直す
  async function writeSource() {
    for (let left = 20; !ended; left--) {
      try {
        await desktop.fs.mkdir(workDir, { recursive: true });
        await desktop.fs.writeFile(workDir + sep + 'Recorder.cs', csSource, 'utf8');
        return;
      } catch (e) {
        if (!left) {
          end(null, e);
          proc.kill().catch(() => {});
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
  function onLine(line) {
    let msg = null;
    try { msg = JSON.parse(line); } catch (_) { /* JSON 以外の行（PowerShell の表示など）は捨てる */ }
    if (!msg || ended) return;
    if (msg.ev === 'compile') writeSource();
    onMessage(msg);
  }
  (async () => {
    try {
      proc = desktop.childProcess.spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden',
        '-EncodedCommand', encodeUtf16B64(launcherScript(workDir, sep, csHash)),
      ]);
    } catch (e) {
      await null; // 呼び出し元が、返した物を受け取ってから知らせる
      end(null, e);
      return;
    }
    proc.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
    proc.stderr.on('data', (chunk) => { if (onStderr) onStderr(String(chunk)); });
    proc.on('error', (e) => end(null, e));
    proc.on('exit', (code) => end(code, null));
    while (queue.length) proc.stdin.write(queue.shift()).catch(() => {});
  })();
  return {
    send(obj) {
      const line = asciiJson(obj) + '\n';
      if (proc) proc.stdin.write(line).catch(() => {});
      else queue.push(line);
    },
    kill() {
      if (proc) proc.kill().catch(() => {});
    },
  };
}

// opts:
//   desktop     … claude.use("desktop") の結果（fs・childProcess・shell・window・os）
//   sep         … パスの区切り（Windows は '\\'）
//   userDataDir … デスクトップ版のユーザーデータ（%APPDATA%\CheckListMaker）。Recorder.cs と、コンパイルの結果を置く
//   homeDir     … ピクチャのフォルダを調べられない時に使う
//   csSource    … Recorder.cs の中身。csHash … その SHA-256 の先頭 16 字（組み立ての時に計算する。tools/build-artifact.js）
//   notify(text)… 画面の上に通知を表示する（起動に失敗した時など）
//   onPreparing(on, shown) … 録画ガジェットの準備を始めた時に true、表示した時・失敗した時に false で呼ぶ。
//                 shown は、前に起動した時に PowerShell の窓が表示されたか
//   onCompiling() … 保存した物がなく、コンパイルから始める時に呼ぶ（数秒かかる）
//   onShownWindow() … 今の起動で、PowerShell の窓が表示された時に呼ぶ（録画ガジェットを表示した後）
//   onAppData(dir) … 本物の %APPDATA% の場所が分かった時に呼ぶ
//   spawnHost   … 試験用。spawnPowerShell と同じ形の関数
//   now         … 試験用の時計
function createRecorder(opts) {
  const desktop = opts.desktop;
  const fs = desktop.fs;
  const sep = opts.sep || '\\';
  const now = opts.now || (() => Date.now());
  const notify = opts.notify || (() => {});
  const spawnHost = opts.spawnHost || spawnPowerShell;
  const join = (...parts) => parts.join(sep);

  let picturesDir = opts.picturesDir || null;
  let host = null;
  let hostReady = false;
  let startTimer = null;
  let gadgetOpen = false;
  let recording = false;
  let everRecorded = false;
  let sessionShots = 0;
  let recordedMs = 0;
  let startTime = 0;
  let lastSnapAt = 0;
  let clickMarkerOn = true;
  let dragRecordOn = false;
  // 録画ガジェットを常に手前に表示するか。デスクトップ版と同じ gadget-settings.json に覚える（docs/spec-gadget-always-on-top.md）
  let gadgetOnTop = true;
  const settingsPath = () => (opts.userDataDir ? join(opts.userDataDir, 'gadget-settings.json') : null);
  async function readGadgetSettings() {
    const p = settingsPath();
    if (!p) return {};
    for (const file of [p, `${p}.bak`]) {
      try {
        const v = JSON.parse(await fs.readFile(file, 'utf8'));
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      } catch (_) { /* ない・読めない時は、1 つ前の内容か既定 */ }
    }
    return {};
  }
  // 変わった項目だけを、ほかの項目を残して書く。デスクトップ版と、ほかの窓も同じファイルに書くため、鍵を取って読み直してから書く（data-files.js）。
  // 読めない時（書いている途中・壊れた時）は、must の時だけ作り直す
  const files = createFiles(fs, sep);
  // 別の名前で書いてから置き換える（書いている途中で止まっても、前の内容が残る）
  async function writeJson(file, value) {
    const text = JSON.stringify(value, null, 2);
    try {
      await fs.writeFile(`${file}.tmp`, text, 'utf8');
      await fs.rename(`${file}.tmp`, file);
    } catch (_) {
      await fs.rm(`${file}.tmp`).catch(() => {});
      await fs.writeFile(file, text, 'utf8');
    }
  }
  let settingsChain = Promise.resolve();
  function updateGadgetSettings(patch, must) {
    const p = settingsPath();
    if (!p) return Promise.resolve();
    settingsChain = settingsChain.then(async () => {
      try {
        if (!must && await fs.exists(p)) {
          try { JSON.parse(await fs.readFile(p, 'utf8')); } catch (_) { return; }
        }
        await files.update(p, (v) => (Object.keys(patch).every((k) => v[k] === patch[k]) ? null : Object.assign(v, patch)));
      } catch (e) {
        console.warn('[recorder] 録画ガジェットの設定を保存できませんでした', e);
      }
    });
    return settingsChain;
  }
  const saveGadgetOnTop = (on) => updateGadgetSettings({ alwaysOnTop: on }, true);
  let recordName = '記録';
  let sess = null; // { dir, name, startedAt(Date), seq, last }
  let sessionPending = false; // セッションフォルダを作っている間
  let persistChain = Promise.resolve();
  let pendingDown = null;
  let pendingCapture = null;
  let lastShot = { x: 0, y: 0, t: 0 };
  let typing = null;
  let lastKeyStep = { combo: '', t: 0 };
  let lastAppName = null;
  let lastCursor = { x: 0, y: 0 };
  let closeAsking = false;
  let reqSeq = 0;
  const waiters = new Map(); // req → { resolve, timer }
  const uiaEarly = new Map(); // 待つ前に届いた UIA の返事
  const frameRefs = new Map(); // frame id → 使っている数
  const stateCbs = [];
  const doneCbs = [];

  // ── ピクチャのフォルダ ─────────────────────────────────────
  // 場所は、録画ガジェットの起動の返事で分かる（onReady）。gadget-settings.json に覚え、次からはそれを使う。
  // PowerShell を別に起動して調べるのは、覚えていない時だけにする。起動の間に PowerShell の窓が手前に出て、
  // 利用者が打っている文字を奪う場合があるため（仕様 11.5）。呼ばれるのは、利用者が［画像インポート］などを押した時だけ
  const winDir = (p) => (/^([A-Za-z]:\\|\\\\)/.test(p || '') ? String(p).replace(/[\\]+$/, '') : '');
  let picturesAsk = null;
  const tellAppData = (p) => { if (winDir(p) && opts.onAppData) opts.onAppData(winDir(p)); };
  // 前に起動した時の窓の有無。準備の間の表示に使うため、先に読んでおく
  let launchWindow = '';
  readGadgetSettings().then((v) => { launchWindow = launchWindow || v.launchWindow || ''; });
  function getPicturesDir() {
    if (picturesDir) return Promise.resolve(picturesDir);
    if (!picturesAsk) picturesAsk = findPicturesDir().finally(() => { picturesAsk = null; });
    return picturesAsk;
  }
  async function findPicturesDir() {
    const known = winDir((await readGadgetSettings()).picturesDir);
    if (known && await fs.exists(known).catch(() => false)) return (picturesDir = picturesDir || known);
    try {
      const cmd = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "[string]::Join(\'|\', @(\'MyPictures\', \'ApplicationData\' | ForEach-Object { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath($_))) }))"';
      const r = await desktop.childProcess.exec(cmd, { timeout: 20000 });
      const [pictures, appData] = String(r.stdout || '').trim().split('|');
      const p = winDir(decodeB64Utf8(pictures));
      tellAppData(decodeB64Utf8(appData || ''));
      if (p) {
        picturesDir = p;
        updateGadgetSettings({ picturesDir: p });
      }
    } catch (_) { /* 下で決める */ }
    if (!picturesDir) picturesDir = join(opts.homeDir || '', 'Pictures');
    return picturesDir;
  }
  async function screenshotDir() {
    return join(await getPicturesDir(), 'CheckListMaker');
  }
  // main.js の resolveSessionDirArg と同じ: ピクチャ\CheckListMaker の直下だけを許す
  async function resolveSessionDirArg(dir) {
    if (typeof dir !== 'string' || !dir) return null;
    const base = (await screenshotDir()).replace(/[\\/]+$/, '');
    const d = dir.replace(/[\\/]+$/, '');
    const i = d.lastIndexOf(sep);
    if (i < 0) return null;
    const parent = d.slice(0, i);
    const name = d.slice(i + 1);
    if (!name || name === '.' || name === '..') return null;
    return parent.toLowerCase() === base.toLowerCase() ? d : null;
  }

  // ── C# とのやりとり ─────────────────────────────────────
  function send(obj) {
    if (host) host.send(obj);
  }
  function call(cmd, args, timeoutMs = CALL_TIMEOUT_MS) {
    const req = ++reqSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(req);
        resolve(null);
      }, timeoutMs);
      waiters.set(req, { resolve, timer });
      if (!host) {
        clearTimeout(timer);
        waiters.delete(req);
        resolve(null);
        return;
      }
      send({ cmd, req, ...args });
    });
  }
  function settle(req, value) {
    const w = waiters.get(req);
    if (!w) return false;
    waiters.delete(req);
    clearTimeout(w.timer);
    w.resolve(value);
    return true;
  }
  // UIA の返事（C# が押した瞬間に問い合わせを始めている）を待つ。届かなければ null。
  function waitUia(req) {
    if (req == null) return Promise.resolve(null);
    if (uiaEarly.has(req)) {
      const v = uiaEarly.get(req);
      uiaEarly.delete(req);
      return Promise.resolve(v);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(req);
        resolve(null);
      }, UIA_TIMEOUT_MS);
      waiters.set(req, { resolve, timer });
    });
  }
  // 入力の画像を待つ（C# が key・down の行に inputWait を付けた時）。届かなければ null。
  function waitInput(req) {
    if (req == null) return null;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(req);
        resolve(null);
      }, INPUT_WAIT_TIMEOUT_MS);
      waiters.set(req, { resolve, timer });
    });
  }
  function resolveFocused() {
    return call('uiaFocus', {}, UIA_TIMEOUT_MS).then((r) => r || null);
  }

  // 撮った 1 枚（frame）は C# が持っている。使い終わったら捨てる（数えて 0 になったら drop）。
  function retain(frame) {
    if (frame && frame.id != null) frameRefs.set(frame.id, (frameRefs.get(frame.id) || 0) + 1);
    return frame;
  }
  function release(frame) {
    if (!frame || frame.id == null) return;
    const n = (frameRefs.get(frame.id) || 0) - 1;
    if (n > 0) {
      frameRefs.set(frame.id, n);
      return;
    }
    frameRefs.delete(frame.id);
    send({ cmd: 'drop', frame: frame.id });
  }
  // その場で 1 枚撮る（x, y を省くとカーソルの画面）。撮れなければ null。
  async function grab(x, y) {
    const args = x == null ? {} : { x: Math.round(x), y: Math.round(y) };
    const r = await call('grab', args);
    if (!r || !r.frame) return null;
    return retain(r.frame);
  }

  function onMessage(msg) {
    switch (msg.ev) {
      case 'ready':
        onReady(msg);
        break;
      case 'compile':
        if (preparing && opts.onCompiling) opts.onCompiling();
        break;
      case 'fatal':
        failStart(decodeB64Utf8(msg.b64));
        break;
      case 'button':
        onButton(msg);
        break;
      case 'down':
        onMouseDown(msg);
        break;
      case 'up':
        onMouseUp(msg);
        break;
      case 'key':
        onKeyDown(msg);
        break;
      case 'uia':
        if (!settle(msg.req, msg)) uiaEarly.set(msg.req, msg);
        if (uiaEarly.size > 50) uiaEarly.delete(uiaEarly.keys().next().value);
        break;
      case 'grabbed':
      case 'saved':
        settle(msg.req, msg);
        break;
      case 'inputFrame':
        // 入力の画像（後から届く 1 枚）。待っていなければ捨てる
        retain(msg.frame || null);
        if (!settle(msg.req, msg.frame || null)) release(msg.frame || null);
        break;
      case 'confirm':
        onConfirmAnswer(msg.answer);
        break;
      case 'hookError':
        warnGadget(msg.kind === 'hotkey' ? WARN_HOTKEY : WARN_HOOK);
        break;
      case 'log':
        console.warn('[recorder]', msg.msg);
        break;
      default:
        break;
    }
  }

  function onHostExit(code, err) {
    const wasReady = hostReady;
    host = null;
    hostReady = false;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    for (const [req] of waiters) settle(req, null);
    frameRefs.clear();
    if (!gadgetOpen) return;
    if (!wasReady) {
      failStart(err ? (typeof window !== 'undefined' && window.clmReason ? window.clmReason(err) : String(err.message || err)) : `終了コード ${code}`);
      return;
    }
    // 想定外の終了（main.js の closed ハンドラと同じ）: セッションを確定して本体を戻す
    finishSession({ importNow: false, unexpected: true });
  }
  // 画面が閉じた時は、録画ガジェットも終える（キーとマウスの監視と F9 キーの登録を残さないため）。終えられなかった時に備えて、
  // 開いている間は 30 秒ごとに合図を送る。合図が 3 分届かないと、録画ガジェットは監視と登録を外す（Recorder.cs の CheckSilence）
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pagehide', () => { if (host) host.kill(); });
  let aliveTimer = null;
  function keepAlive(h) {
    clearInterval(aliveTimer);
    aliveTimer = setInterval(() => { if (host === h) h.send({ cmd: 'alive' }); else clearInterval(aliveTimer); }, 30000);
    if (aliveTimer.unref) aliveTimer.unref();
  }
  // 準備の間に、利用者がこの画面の外（会話欄や、ほかのアプリ）へ移っていないか。移っていたら、窓を隠さない・手前に出さない
  const inFront = () => typeof document === 'undefined' || document.hasFocus();

  function failStart(detail) {
    if (!gadgetOpen) return;
    gadgetOpen = false;
    hostReady = false;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    if (host) { host.kill(); host = null; }
    notifyState();
    const d = String(detail || '').trim().split('\n').slice(0, 6).join(' ').slice(0, 400);
    notify(START_FAILED + (d ? `（詳細: ${d}）` : ''));
  }

  function onReady(msg) {
    hostReady = true;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    picturesDir = winDir(msg.pictures) || picturesDir;
    tellAppData(msg.appData);
    // launchWindow は、PowerShell が窓を作って起動したか（'window'・'hidden'・'none'）。窓が表示された時は、次からの準備の間にも注意を表示する（仕様 11.5）
    launchWindow = msg.window || '';
    updateGadgetSettings(Object.assign({}, winDir(msg.pictures) ? { picturesDir } : null, msg.window ? { launchWindow: msg.window } : null));
    keepAlive(host);
    send({ cmd: 'init', labels: LABELS, name: recordName, markerOn: clickMarkerOn, dragOn: dragRecordOn, onTop: gadgetOnTop, count: sessionShots });
    sendGadgetState();
    // 準備段階から本体を最小化して撮影対象から退ける（main.js の openGadget と同じ）
    if (inFront()) try { desktop.window.hide().catch(() => {}); } catch (_) { /* noop */ }
    notifyState();
    if (launchWindow === 'window' && opts.onShownWindow) opts.onShownWindow();
  }

  function onButton(msg) {
    switch (msg.id) {
      case 'toggle':
        if (recording) pauseRecording(); else startCapture();
        break;
      case 'snap': {
        const r = snapShot();
        if (r.ok) send({ cmd: 'flash' });
        break;
      }
      case 'finish':
        finishSession({ importNow: true });
        break;
      case 'close':
        confirmCloseGadget();
        break;
      case 'marker':
        clickMarkerOn = !!msg.on;
        break;
      case 'drag':
        dragRecordOn = !!msg.on;
        break;
      case 'ontop':
        gadgetOnTop = !!msg.on;
        saveGadgetOnTop(gadgetOnTop);
        break;
      case 'openDir':
        openShotsDir();
        break;
      default:
        break;
    }
  }

  // ── 状態 ─────────────────────────────────────────────
  let preparing = false; // 起動してから、録画ガジェットが表示されるまでの間か
  function notifyState() {
    if (preparing !== (gadgetOpen && !hostReady)) {
      preparing = !preparing;
      if (opts.onPreparing) opts.onPreparing(preparing, launchWindow === 'window');
    }
    const d = { recording, active: gadgetOpen, count: sessionShots };
    for (const cb of stateCbs) {
      try { cb(d); } catch (_) { /* noop */ }
    }
  }
  function sendGadgetState() {
    const mode = recording ? 'recording' : everRecorded ? 'paused' : 'ready';
    send({ cmd: 'state', mode, elapsedMs: recordedMs, sinceStartMs: recording ? now() - startTime : 0, count: sessionShots });
  }
  function warnGadget(message) {
    send({ cmd: 'warn', message });
  }
  function restoreMainWindow() {
    try { desktop.window.show().catch(() => {}); } catch (_) { /* noop */ }
  }

  // ── セッションフォルダ（session.js と同じ形）──────────────────
  function sessionInfo(s, endedAt = null) {
    return {
      version: SESSION_VERSION,
      type: 'checklistmaker-recording',
      name: s.name,
      startedAt: s.startedAt.toISOString(),
      endedAt: endedAt ? endedAt.toISOString() : null,
      shots: s.seq,
      importedAt: null,
    };
  }
  async function writeInfo(s, endedAt = null) {
    await writeJson(join(s.dir, 'session.json'), sessionInfo(s, endedAt));
  }
  async function startSession(name) {
    const parent = await screenshotDir();
    const d = new Date(now());
    const stamp = stampFor(d);
    let dir = join(parent, `${name}_${stamp}`);
    for (let n = 2; await fs.exists(dir); n++) dir = join(parent, `${name}_${stamp}_${n}`);
    await fs.mkdir(dir, { recursive: true });
    const s = { dir, name, startedAt: d, seq: 0, last: null };
    try { await writeInfo(s); } catch (err) { console.error('session.json の書き込みに失敗しました:', err); }
    return s;
  }
  // セッションフォルダ（録画のまとまり）が無ければ作る。最初の録画開始か最初の 1 枚撮影で呼ぶ。
  // 作るのは保存キューの中（作り終える前の撮影が、先に保存へ進まないように）。
  function ensureSession() {
    if (sess || sessionPending) return;
    lastAppName = null;
    sessionPending = true;
    persistChain = persistChain.then(async () => {
      try {
        sess = await startSession(recordName);
      } catch (err) {
        console.error('録画セッションフォルダの作成に失敗しました:', err);
        warnGadget(WARN_FOLDER);
      } finally {
        sessionPending = false;
      }
    });
  }

  // 1 枚を保存する（session.recordShot と同じ）。画像は C# が書き、ここで NNN.json と session.json を書く。
  // meta.frame … 主画像の frame（render で marker を描く）/ meta.zoomRect … 拡大の範囲 / meta.end … ドラッグの終点
  async function recordShot(meta) {
    if (!sess) throw new Error('録画が開始されていません');
    const s = sess;
    s.seq += 1;
    const base = pad(s.seq, 3);
    const fileName = `${base}.png`;
    const markerArg = meta.marker && meta.marker.drawn ? { ...meta.marker, corner: MARKER_CORNER * (meta.frame.scale || 1) } : null;
    const res = await call('save', {
      frame: meta.frame.id,
      path: join(s.dir, fileName),
      marker: markerArg,
      zoom: meta.zoomRect ? { rect: meta.zoomRect.rect, path: join(s.dir, `${base}z.png`) } : null,
      preview: true,
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '保存の返事がありません');
    const zoom = meta.zoomRect && res.zoom
      ? { image: `${base}z.png`, rect: meta.zoomRect.rect, source: meta.zoomRect.source }
      : null;

    let drag = null;
    if (meta.drag) {
      const d = meta.drag;
      let endImage = null;
      if (d.endFrame) {
        const endName = `${base}e.png`;
        const em = d.endMarker && d.endMarker.drawn ? { ...d.endMarker } : null;
        const r2 = await call('save', { frame: d.endFrame.id, path: join(s.dir, endName), marker: em, zoom: null, preview: false });
        if (r2 && r2.ok) endImage = endName;
        else console.error('ドラッグ終点画像の書き込みに失敗しました:', r2 && r2.error);
      }
      drag = {
        from: d.from || null,
        to: d.to || null,
        endImage,
        endImagePoint: d.endImagePoint || null,
        endMarker: d.endMarker || { drawn: false },
        endUia: d.endUia || UIA_EMPTY,
      };
    }

    const t = new Date(now());
    const sidecar = {
      version: SIDECAR_VERSION,
      seq: s.seq,
      kind: meta.kind || 'click',
      image: fileName,
      time: t.toISOString(),
      elapsedMs: Math.max(0, t.getTime() - s.startedAt.getTime()),
      text: meta.text != null ? meta.text : null,
      click: {
        button: meta.button != null ? meta.button : null,
        clicks: meta.clicks != null ? meta.clicks : null,
        x: meta.x != null ? meta.x : null,
        y: meta.y != null ? meta.y : null,
      },
      imagePoint: meta.imagePoint || null,
      display: displayOf(meta.frame),
      marker: meta.marker || { drawn: false },
      zoom,
      capture: meta.capture || null,
      uia: meta.uia || UIA_EMPTY,
      keys: meta.keys || null,
      drag,
      appChange: meta.appChange || null,
    };
    try {
      await fs.writeFile(join(s.dir, `${base}.json`), JSON.stringify(sidecar, null, 2), 'utf8');
      s.last = { base, sidecar };
    } catch (err) {
      console.error('撮影メタデータ(JSON)の書き込みに失敗しました:', err);
    }
    try { await writeInfo(s); } catch (err) { console.error('session.json の更新に失敗しました:', err); }
    sessionShots += 1;
    sendGadgetState();
    notifyState();
    return { fileName, seq: s.seq };
  }
  // デスクトップ版の display（Electron の Display）に当たるもの。id はない。
  function displayOf(frame) {
    const sc = frame.scale || 1;
    return {
      id: null,
      boundsDip: { x: Math.round(frame.ox / sc), y: Math.round(frame.oy / sc), width: Math.round(frame.w / sc), height: Math.round(frame.h / sc) },
      scaleFactor: sc,
    };
  }
  async function amendLastShot(mutate) {
    if (!sess || !sess.last) return false;
    try {
      const next = mutate(sess.last.sidecar) || sess.last.sidecar;
      await writeJson(join(sess.dir, `${sess.last.base}.json`), next);
      sess.last.sidecar = next;
      return true;
    } catch (err) {
      console.error('サイドカーの修正（ダブルクリック昇格）に失敗しました:', err);
      return false;
    }
  }
  async function endSession() {
    if (!sess) return null;
    const s = sess;
    sess = null;
    if (s.seq === 0) {
      try {
        await fs.rm(join(s.dir, 'session.json'), { force: true });
        await fs.rmdir(s.dir);
        return { dir: s.dir, shots: 0, removed: true };
      } catch (err) {
        console.error('空のセッションフォルダを削除できませんでした:', err);
      }
    }
    try { await writeInfo(s, new Date(now())); } catch (err) { console.error('session.json の確定に失敗しました:', err); }
    return { dir: s.dir, shots: s.seq, removed: false };
  }

  // ── 状態遷移（main.js と同じ）────────────────────────────
  function openGadget(rawName) {
    if (gadgetOpen) {
      send({ cmd: 'focus' });
      return { ok: true };
    }
    sessionShots = 0;
    recordedMs = 0;
    startTime = 0;
    everRecorded = false;
    lastSnapAt = 0;
    clickMarkerOn = true;
    dragRecordOn = false;
    recordName = sanitizeName(rawName);
    gadgetOpen = true;
    // 常に手前に表示するかは、前に選んだ状態で開く。録画ガジェットの準備ができた後に読めた時は、命令で伝える
    readGadgetSettings().then((v) => {
      const on = typeof v.alwaysOnTop === 'boolean' ? v.alwaysOnTop : true;
      if (on === gadgetOnTop) return;
      gadgetOnTop = on;
      if (hostReady) send({ cmd: 'onTop', on });
    });
    hostReady = false;
    persistChain = Promise.resolve();
    host = spawnHost({
      desktop,
      csSource: opts.csSource,
      csHash: opts.csHash,
      workDir: join(opts.userDataDir, 'claude-recorder'),
      sep,
      onMessage,
      onExit: onHostExit,
      onStderr: (t) => console.warn('[recorder]', t),
    });
    startTimer = setTimeout(() => failStart('録画ガジェットが表示されませんでした（時間切れ）'), START_TIMEOUT_MS);
    notifyState();
    return { ok: true };
  }

  function startCapture() {
    if (recording) return { ok: true, startTime, elapsedMs: recordedMs };
    if (!gadgetOpen || !hostReady) return { ok: false };
    ensureSession();
    recording = true;
    everRecorded = true;
    pendingDown = null;
    dropPending();
    lastShot = { x: 0, y: 0, t: 0 };
    typing = null;
    lastKeyStep = { combo: '', t: 0 };
    startTime = now();
    send({ cmd: 'record', on: true });
    notifyState();
    sendGadgetState();
    return { ok: true, startTime, elapsedMs: recordedMs };
  }

  function pauseRecording() {
    if (!recording) return { ok: true, elapsedMs: recordedMs };
    recording = false;
    recordedMs += now() - startTime;
    finalizeTyping({});
    pendingDown = null;
    dropPending();
    send({ cmd: 'record', on: false });
    notifyState();
    sendGadgetState();
    return { ok: true, elapsedMs: recordedMs };
  }

  function finishSession({ importNow, unexpected = false }) {
    if (!gadgetOpen) return { ok: false };
    pauseRecording();
    gadgetOpen = false;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    if (!unexpected) restoreMainWindow(); // 録画ガジェットが勝手に終わった時は、ほかの窓で打っている文字を奪わないよう、窓を出さずに通知だけにする
    notifyState();
    const h = host;
    persistChain.then(async () => {
      // 保存が終わってから録画ガジェットを閉じる（閉じると撮った画像を保存できなくなるため）
      if (h) { h.send({ cmd: 'exit' }); }
      if (host === h) { host = null; hostReady = false; }
      const ended = await endSession();
      if (!ended) return;
      const payload = ended.removed
        ? { dir: null, shots: 0, import: importNow }
        : { dir: ended.dir, shots: ended.shots, import: importNow };
      if (unexpected && payload.shots) notify(ENDED_TEXT(payload.shots));
      for (const cb of doneCbs) {
        try { cb(payload); } catch (_) { /* noop */ }
      }
    });
    return { ok: true };
  }

  function confirmCloseGadget() {
    if (closeAsking || !gadgetOpen) return;
    if (sessionShots === 0) {
      finishSession({ importNow: false });
      return;
    }
    closeAsking = true;
    send({
      cmd: 'confirm',
      title: 'CheckListMaker',
      message: `撮った画像が ${sessionShots} 枚あります。取り込みますか？`,
      detail: '「取り込まずに閉じる」を選んでも、画像はピクチャの CheckListMaker フォルダに残ります。' +
        'あとから「画像インポート」ボタンで取り込めます。',
      buttons: ['取り込む', '取り込まずに閉じる', 'やめる'],
    });
  }
  function onConfirmAnswer(answer) {
    closeAsking = false;
    if (answer === 0) finishSession({ importNow: true });
    else if (answer === 1) finishSession({ importNow: false });
  }

  // ── 1 枚撮影 ─────────────────────────────────────────
  function snapShot() {
    if (!gadgetOpen || !hostReady) return { ok: false };
    const t = now();
    if (t - lastSnapAt < SNAP_GUARD_MS) return { ok: false, skipped: true };
    lastSnapAt = t;
    ensureSession();
    if (recording) finalizeTyping({});
    const framePromise = grab();
    persistChain = persistChain
      .then(async () => {
        const frame = await framePromise;
        if (!frame) {
          warnGadget(WARN_SHOOT);
          return;
        }
        try {
          await recordShot({
            frame,
            kind: 'snap',
            text: '',
            capture: { source: 'grab', ageMs: null },
          });
        } finally {
          release(frame);
        }
      })
      .catch((err) => {
        console.error('1枚撮影の保存に失敗しました:', err);
        warnGadget(WARN_SAVE);
      });
    return { ok: true };
  }

  // ── 保存（main.js の persist* と同じ）─────────────────────
  // 撮った時: C# が 0.1 秒ごとに撮り置いた画面から選んだ 1 枚は preclick（age はクリックまでのミリ秒）、
  // その場で撮った 1 枚は grab（age は -1）。デスクトップ版の capture と同じ形。
  function captureOf(frame) {
    if (frame && frame.src === 'input' && Number.isFinite(frame.age)) return { source: 'input', ageMs: frame.age };
    if (frame && Number.isFinite(frame.age) && frame.age >= 0) return { source: 'preclick', ageMs: frame.age };
    return { source: 'grab', ageMs: null };
  }
  function imageOrigin(frame) {
    return { x: frame.ox, y: frame.oy };
  }

  async function persistShot(shot) {
    const { frame, physX, physY, button, clicks, uiaPromise } = shot;
    const origin = imageOrigin(frame);
    const relX = physX - origin.x;
    const relY = physY - origin.y;
    const uiaInfo = normalizeUia(uiaPromise ? await uiaPromise : null);
    const text = stepText(uiaInfo, { button: buttonName(button) });
    const sc = frame.scale || 1;
    const plan = planShot({
      uia: uiaInfo,
      click: { x: relX, y: relY },
      imageSize: { w: frame.w, h: frame.h },
      displayOrigin: origin,
      scale: sc,
    });
    let marker = { drawn: false };
    if (clickMarkerOn) {
      marker = plan.frame
        ? { drawn: true, shape: 'rect', rect: plan.frame, lineWidth: MARKER_LINE_WIDTH * sc, color: MARKER_COLOR }
        : { drawn: true, shape: 'circle', x: relX, y: relY, radius: MARKER_RADIUS * sc, lineWidth: MARKER_LINE_WIDTH * sc, color: MARKER_COLOR };
    }
    await recordShot({
      frame,
      button: buttonName(button),
      clicks,
      text,
      uia: uiaInfo,
      x: physX,
      y: physY,
      imagePoint: { x: relX, y: relY },
      marker,
      zoomRect: plan.zoom,
      capture: captureOf(frame),
      appChange: takeAppChange(uiaInfo),
    });
  }

  // laterPromise: 最後に打った字が表示された後の 1 枚（waitInput）。届けば givenFrame の代わりに使う。
  async function persistInput(uiaPromise, enter, givenFrame, laterPromise) {
    const later = laterPromise ? await laterPromise : null;
    let shotFrame = givenFrame;
    if (later) {
      release(givenFrame);
      shotFrame = later;
    }
    const uiaInfo = normalizeUia(uiaPromise ? await uiaPromise : null);
    const text = inputText(uiaInfo, { enter });
    let px = lastCursor.x;
    let py = lastCursor.y;
    const hasRect = Array.isArray(uiaInfo.rect) && uiaInfo.rect.length === 4;
    if (hasRect) {
      px = Math.round(uiaInfo.rect[0] + uiaInfo.rect[2] / 2);
      py = Math.round(uiaInfo.rect[1] + uiaInfo.rect[3] / 2);
    }
    const frame = shotFrame || (await grab(px, py));
    if (!frame) return;
    try {
      const sc = frame.scale || 1;
      const origin = imageOrigin(frame);
      const relX = px - origin.x;
      const relY = py - origin.y;
      const plan = hasRect
        ? planShot({ uia: uiaInfo, click: { x: relX, y: relY }, imageSize: { w: frame.w, h: frame.h }, displayOrigin: origin, scale: sc })
        : { frame: null, zoom: null };
      let marker = { drawn: false };
      if (clickMarkerOn && plan.frame) {
        marker = { drawn: true, shape: 'rect', rect: plan.frame, lineWidth: MARKER_LINE_WIDTH * sc, color: MARKER_COLOR };
      }
      await recordShot({
        frame,
        kind: 'input',
        keys: { type: 'input', enter: !!enter },
        text,
        uia: uiaInfo,
        imagePoint: plan.frame ? { x: relX, y: relY } : null,
        marker,
        zoomRect: plan.zoom && plan.zoom.source === 'element' ? plan.zoom : null,
        capture: captureOf(shotFrame),
        appChange: takeAppChange(uiaInfo),
      });
    } finally {
      release(frame);
    }
  }

  async function persistKeyStep(combo, uiaPromise, givenFrame) {
    const uiaInfo = normalizeUia(uiaPromise ? await uiaPromise : null);
    const frame = givenFrame || (await grab(lastCursor.x, lastCursor.y));
    if (!frame) return;
    try {
      await recordShot({
        frame,
        kind: 'key',
        keys: { type: 'shortcut', combo },
        text: keyStepText(combo),
        uia: uiaInfo,
        capture: captureOf(givenFrame),
        appChange: takeAppChange(uiaInfo),
      });
    } finally {
      release(frame);
    }
  }

  async function persistDrag(shot, end) {
    const { frame, physX, physY, uiaPromise } = shot;
    const startUia = normalizeUia(uiaPromise ? await uiaPromise : null);
    const endUia = normalizeUia(end.uiaPromise ? await end.uiaPromise : null);
    const endFrame = await end.framePromise;
    const text = dragText(startUia, endUia);
    const circle = (fr, x, y) => ({
      drawn: true, shape: 'circle', x, y,
      radius: MARKER_RADIUS * (fr.scale || 1), lineWidth: MARKER_LINE_WIDTH * (fr.scale || 1), color: MARKER_COLOR,
    });
    try {
      const sRelX = physX - frame.ox;
      const sRelY = physY - frame.oy;
      const marker = clickMarkerOn ? circle(frame, sRelX, sRelY) : { drawn: false };
      let endMarker = { drawn: false };
      let endImagePoint = null;
      if (endFrame) {
        const eRelX = end.x - endFrame.ox;
        const eRelY = end.y - endFrame.oy;
        endImagePoint = { x: eRelX, y: eRelY };
        if (clickMarkerOn) endMarker = circle(endFrame, eRelX, eRelY);
      }
      await recordShot({
        frame,
        kind: 'drag',
        button: 'left',
        text,
        uia: startUia,
        x: physX,
        y: physY,
        imagePoint: { x: sRelX, y: sRelY },
        marker,
        capture: captureOf(frame),
        drag: {
          from: { x: physX, y: physY },
          to: { x: end.x, y: end.y },
          endFrame,
          endImagePoint,
          endMarker,
          endUia,
        },
        appChange: takeAppChange(startUia),
      });
    } finally {
      release(frame);
      release(endFrame);
    }
  }

  function takeAppChange(uiaInfo) {
    const app = uiaInfo && uiaInfo.appName;
    if (!app) return null;
    const prev = lastAppName;
    lastAppName = app;
    return prev && prev !== app ? { from: prev, to: app } : null;
  }

  function buttonName(button) {
    if (button === BTN_LEFT) return 'left';
    if (button === BTN_RIGHT) return 'right';
    return button;
  }
  function isShootableButton(button) {
    return button === BTN_LEFT || button === BTN_RIGHT;
  }

  function enqueuePersist(capPromise, extra) {
    persistChain = persistChain
      .then(async () => {
        const shot = await capPromise;
        if (!shot) return;
        try {
          await persistShot({ ...shot, ...extra });
        } finally {
          release(shot.frame);
        }
      })
      .catch((err) => {
        console.error('スクリーンショットの保存に失敗しました:', err);
        warnGadget(WARN_SAVE);
      });
  }

  // ── キーボード（main.js の onKeyDown と同じ判定）───────────────
  // inputReq: C# が入力の画像を後から送る時の番号（key・down の行の inputWait）。待つのは今すぐ始める。
  function finalizeTyping({ enter = false, frame = null, inputReq = null } = {}) {
    if (!typing) return;
    const t = typing;
    typing = null;
    const f = retain(frame);
    const later = waitInput(inputReq);
    persistChain = persistChain
      .then(() => persistInput(t.uiaPromise, enter, f, later))
      .catch((err) => {
        console.error('入力ステップの保存に失敗しました:', err);
      });
  }

  function recordKeyStep(combo, frame) {
    const t = now();
    if (combo === lastKeyStep.combo && t - lastKeyStep.t <= DEBOUNCE_MS) return;
    lastKeyStep = { combo, t };
    const uiaPromise = resolveFocused();
    const f = retain(frame);
    persistChain = persistChain
      .then(() => persistKeyStep(combo, uiaPromise, f))
      .catch((err) => {
        console.error('キー操作ステップの保存に失敗しました:', err);
      });
  }

  function onKeyDown(e) {
    const frame = retain(e.frame || null); // この関数の中で使う分
    try {
      if (!recording) return;
      if (Number.isFinite(e.x) && Number.isFinite(e.y)) lastCursor = { x: e.x, y: e.y };
      const ke = {
        keycode: keycodeFromScan(e.scan, !!e.ext, e.vk),
        ctrlKey: !!e.ctrl, altKey: !!e.alt, shiftKey: !!e.shift, metaKey: !!e.win,
      };
      const c = classifyKeydown(ke);
      if (c.type === 'modifier' || c.type === 'other') return;
      // 自アプリ（録画ガジェット・Claude のアプリの窓）へのキー入力は記録しない
      if (e.own) return;
      if (c.type === 'typing') {
        if (!typing) typing = { uiaPromise: resolveFocused() };
        return;
      }
      if (c.type === 'edit') return;
      const inputReq = e.inputWait == null ? null : e.inputWait;
      if (c.type === 'tab') { finalizeTyping({ frame, inputReq }); return; }
      if (c.type === 'enter') {
        if (typing) { finalizeTyping({ enter: true, frame, inputReq }); return; }
        recordKeyStep('Enter', frame);
        return;
      }
      if (c.type === 'shortcut') {
        finalizeTyping({ frame, inputReq });
        recordKeyStep(c.combo, frame);
      }
    } finally {
      release(frame);
    }
  }

  // ── マウス（main.js の onMouseDown・onMouseUp と同じ判定）────────────
  function shouldDebounce(physX, physY) {
    const dt = now() - lastShot.t;
    if (dt > DEBOUNCE_MS) return false;
    return Math.hypot(physX - lastShot.x, physY - lastShot.y) <= DEBOUNCE_DIST;
  }

  function maybeAmendDblClick(e) {
    if (e.button !== BTN_LEFT || !(e.clicks >= 2)) return false;
    if (!shouldDebounce(e.x, e.y)) return false;
    const clicks = e.clicks;
    persistChain = persistChain.then(() => amendLastShot((sc) => {
      if (sc.kind !== 'click' || sc.click.button !== 'left') return sc;
      sc.click.clicks = clicks;
      sc.text = dblClickText(sc.uia);
      return sc;
    }));
    return true;
  }

  function dropPending() {
    if (pendingCapture) {
      const p = pendingCapture;
      pendingCapture = null;
      p.then((shot) => { if (shot) release(shot.frame); });
    }
  }

  function onMouseDown(e) {
    const frame = retain(e.frame || null);
    try {
      if (!recording) return;
      lastCursor = { x: e.x, y: e.y };
      // 入力中の文字はクリックで区切る。入力の画像もクリックより前の 1 枚（同じ frame を使う）。
      // 最後に打った字がまだ表示されていない時は、C# が後から送る 1 枚（inputWait）を使う
      finalizeTyping({ frame, inputReq: e.inputWait == null ? null : e.inputWait });
      pendingDown = { button: e.button, x: e.x, y: e.y };
      dropPending();
      if (!isShootableButton(e.button)) return;
      if (e.own) return;
      if (shouldDebounce(e.x, e.y)) return;
      const uiaPromise = waitUia(e.uiaReq);
      if (frame) {
        const f = retain(frame);
        pendingCapture = Promise.resolve({ frame: f, physX: e.x, physY: e.y, button: e.button, uiaPromise, source: 'preclick' });
      } else {
        // フックの中で撮れなかった時は、その場で撮る（デスクトップ版の ondemand に当たる）
        pendingCapture = grab(e.x, e.y).then((f) => {
          if (!f) {
            warnGadget(WARN_SHOOT);
            return null;
          }
          return { frame: f, physX: e.x, physY: e.y, button: e.button, uiaPromise, source: 'grab' };
        });
      }
    } finally {
      release(frame);
    }
  }

  function onMouseUp(e) {
    const upFrame = retain(e.frame || null);
    try {
      if (!recording) return;
      lastCursor = { x: e.x, y: e.y };
      const down = pendingDown;
      const cap = pendingCapture;
      pendingDown = null;
      pendingCapture = null;
      const discard = () => { if (cap) cap.then((shot) => { if (shot) release(shot.frame); }); };
      if (!cap) {
        maybeAmendDblClick(e);
        return;
      }
      if (!down || down.button !== e.button) { discard(); return; }
      if (!isShootableButton(e.button)) { discard(); return; }
      const moved = Math.hypot(e.x - down.x, e.y - down.y);
      if (moved > DRAG_THRESHOLD) {
        if (dragRecordOn && e.button === BTN_LEFT && moved >= DRAG_MIN_DIST && !e.own) {
          const endF = retain(upFrame);
          const end = {
            x: e.x,
            y: e.y,
            uiaPromise: waitUia(e.uiaReq),
            framePromise: endF ? Promise.resolve(endF) : grab(e.x, e.y),
          };
          persistChain = persistChain
            .then(async () => {
              const shot = await cap;
              if (shot) await persistDrag(shot, end);
              else release(await end.framePromise);
            })
            .catch((err) => {
              console.error('ドラッグの保存に失敗しました:', err);
              warnGadget(WARN_SAVE);
            });
          return;
        }
        discard();
        return;
      }
      if (e.own) { discard(); return; }
      if (shouldDebounce(e.x, e.y)) {
        maybeAmendDblClick(e);
        discard();
        return;
      }
      lastShot = { x: e.x, y: e.y, t: now() };
      enqueuePersist(cap, { clicks: e.clicks });
    } finally {
      release(upFrame);
    }
  }

  // ── 取り込みの画面から使う（session.js の読み取り系と同じ）──────────
  async function readInfo(dir) {
    try {
      const info = JSON.parse(await fs.readFile(join(dir, 'session.json'), 'utf8'));
      if (!info || info.type !== 'checklistmaker-recording') return null;
      return info;
    } catch (_) {
      return null;
    }
  }
  async function listSessions() {
    const parent = await screenshotDir();
    let ents;
    try {
      ents = await fs.readdir(parent);
    } catch (_) {
      return [];
    }
    const out = [];
    for (const ent of ents) {
      if (!ent.isDirectory) continue;
      const dir = join(parent, ent.name);
      const info = await readInfo(dir);
      if (!info) continue;
      out.push({
        dir,
        name: info.name != null ? info.name : ent.name,
        startedAt: info.startedAt || null,
        endedAt: info.endedAt || null,
        shots: typeof info.shots === 'number' ? info.shots : 0,
        importedAt: info.importedAt || null,
      });
    }
    out.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
    return out;
  }
  async function readSession(dir) {
    const info = await readInfo(dir);
    if (!info) return null;
    let ents;
    try {
      ents = await fs.readdir(dir);
    } catch (_) {
      return null;
    }
    const names = new Set(ents.map((e) => e.name));
    const steps = [];
    for (const n of names) {
      const m = /^(\d{3,})\.png$/.exec(n);
      if (!m) continue;
      const base = m[1];
      let sc = null;
      try { sc = JSON.parse(await fs.readFile(join(dir, `${base}.json`), 'utf8')); } catch (_) { /* 最小情報のステップ */ }
      const zoomImage = sc && sc.zoom && sc.zoom.image && names.has(sc.zoom.image) ? sc.zoom.image : null;
      let drag = null;
      if (sc && sc.drag) {
        const endImage = sc.drag.endImage && names.has(sc.drag.endImage) ? sc.drag.endImage : null;
        drag = { ...sc.drag, endImage };
      }
      steps.push({
        seq: sc && typeof sc.seq === 'number' ? sc.seq : parseInt(base, 10),
        kind: (sc && sc.kind) || 'click',
        image: n,
        zoomImage,
        zoomSource: (sc && sc.zoom && sc.zoom.source) || null,
        text: (sc && sc.text) || null,
        uia: (sc && sc.uia) || null,
        click: (sc && sc.click) || null,
        time: (sc && sc.time) || null,
        keys: (sc && sc.keys) || null,
        drag,
        appChange: (sc && sc.appChange) || null,
      });
    }
    steps.sort((a, b) => a.seq - b.seq);
    return { info, dir, steps };
  }
  async function markImported(dir) {
    const d = await resolveSessionDirArg(dir);
    if (!d) return false;
    const info = await readInfo(d);
    if (!info) return false;
    info.importedAt = new Date(now()).toISOString();
    if (!info.version || info.version < SESSION_VERSION) info.version = SESSION_VERSION;
    try {
      await writeJson(join(d, 'session.json'), info);
      return true;
    } catch (_) {
      return false;
    }
  }
  async function openShotsDir(dirArg) {
    try {
      const dir = (await resolveSessionDirArg(dirArg)) || (sess && sess.dir) || (await screenshotDir());
      await fs.mkdir(dir, { recursive: true });
      await desktop.shell.openPath(dir);
      return { ok: true };
    } catch (err) {
      console.error('保存フォルダを開けませんでした:', err);
      return { ok: false };
    }
  }

  // デスクトップ版の preload.js の recorderAPI と同じ形
  const api = {
    startRecording: (name) => Promise.resolve(openGadget(name)),
    stopRecording: () => Promise.resolve(pauseRecording()),
    beginCapture: () => Promise.resolve(startCapture()),
    pauseRecording: () => Promise.resolve(pauseRecording()),
    snap: () => Promise.resolve(snapShot()),
    finishSession: () => Promise.resolve(finishSession({ importNow: true })),
    setMarker: (on) => { clickMarkerOn = !!on; return Promise.resolve({ ok: true }); },
    setDrag: (on) => { dragRecordOn = !!on; return Promise.resolve({ ok: true }); },
    openShotsDir: (dir) => openShotsDir(dir),
    onState: (cb) => { stateCbs.length = 0; stateCbs.push(cb); },
    onDone: (cb) => { doneCbs.length = 0; doneCbs.push(cb); },
    listSessions: () => listSessions(),
    loadSession: async (dir) => {
      const d = await resolveSessionDirArg(dir);
      return d ? readSession(d) : null;
    },
    readImage: async (dir, name) => {
      const d = await resolveSessionDirArg(dir);
      if (!d || typeof name !== 'string' || !SESSION_IMAGE_RE.test(name)) return null;
      try {
        return 'data:image/png;base64,' + (await fs.readFile(join(d, name), 'base64'));
      } catch (err) {
        console.error('セッション画像を読み込めませんでした:', err);
        return null;
      }
    },
    markImported: (dir) => markImported(dir),
  };
  // 試験用: 保存の待ち行列が空になるまで待つ
  Object.defineProperty(api, '__idle', { value: () => persistChain.then(() => persistChain).then(() => settingsChain), enumerable: false });
  // 録画ガジェットが開いているか（開いている間は、画面を読み込み直さない。artifact-boot.js）
  Object.defineProperty(api, '__active', { value: () => gadgetOpen, enumerable: false });
  return api;
}

module.exports = { createRecorder, launcherScript, asciiJson, sanitizeName, LABELS, spawnPowerShell };
