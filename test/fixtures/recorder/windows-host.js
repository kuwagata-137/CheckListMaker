'use strict';
// 録画のプログラムなどを、Claude 版と同じ渡し方で起動する、間に立つプログラム（Claude のアプリの代わり）。
// 自動チェックの Windows だけで使う（test/recorder-windows.test.js）。このプログラムを終わらせると、「親のプログラムが終わった時」になる。
//   node windows-host.js host <フォルダ> <hide|show>  … 録画のプログラム（recorder-page.js の spawnPowerShell）
//       標準入力: { send: 指示 }・{ closeStdin: true }。標準出力: { msg }・{ stderr }・{ exit, error }。どれも 1 行 1 件の JSON
//   node windows-host.js <ps|cmd|pdf|places> <フォルダ> <hide|show>  … 1 つだけ起動し、終わったら { exit, error, detail } を返す
//       ps: 何もせずに終わる PowerShell、cmd: echo %APPDATA%、pdf: ［PDFに保存］の処理（artifact-pdf.js。本物の Edge を動かす）、
//       places: ピクチャと %APPDATA% の場所を調べる処理（recorder-page.js の getPicturesDir）
// hide は、起動するプログラムの窓を隠す（windowsHide）。Claude のアプリがどちらかは分からないため、両方を試す（仕様 11.5）
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const [, , mode, dir, show] = process.argv;
const SRC = path.join(__dirname, '..', '..', '..', 'artifact', 'src');
const windowsHide = show !== 'show';
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

let child = null;
// claude.use('desktop') の形に合わせる（fs・os・書き込みと終了は Promise を返す）
const desktop = {
  fs: Object.assign({}, fs.promises, { exists: async (p) => fs.existsSync(p) }),
  os: { platform: async () => process.platform, homedir: async () => os.homedir(), tmpdir: async () => os.tmpdir() },
  childProcess: {
    exec: (cmd, o) => new Promise((yes, no) => { childProcess.exec(cmd, Object.assign({ windowsHide }, o), (e, stdout) => (e ? no(e) : yes({ stdout }))); }),
    spawn(file, args) {
      child = childProcess.spawn(file, args, { windowsHide });
      child.stdin.on('error', () => {});
      const { stdin } = child;
      return { stdout: child.stdout, stderr: child.stderr, on: (...a) => child.on(...a), kill: async (s) => child.kill(s), stdin: { write: async (s) => { stdin.write(s); } } };
    },
  },
};

function host() {
  const { spawnPowerShell } = require(path.join(SRC, 'recorder', 'recorder-page'));
  const { recorderHash } = require('../../../tools/build-artifact');
  const csSource = fs.readFileSync(path.join(SRC, 'recorder', 'Recorder.cs'), 'utf8');
  const begin = performance.now();
  const h = spawnPowerShell({
    desktop, sep: path.sep, workDir: dir, csSource, csHash: recorderHash(csSource),
    onMessage: (msg) => say({ msg: Object.assign(msg, { at: Math.round(performance.now() - begin) }) }), // at: 起動を始めてから、ページに届くまで
    onStderr: (t) => say({ stderr: t }),
    onExit: (code, err) => { say({ exit: code, error: err ? String(err.message || err) : '' }); process.stdin.unref(); },
  });
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const o = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (o.send) h.send(o.send);
      if (o.closeStdin && child) child.stdin.end();
    }
  });
  process.stdin.on('end', () => h.kill());
}

const once = {
  ps: () => new Promise((yes, no) => {
    desktop.childProcess.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'exit']);
    let slow = '';
    const timer = setTimeout(() => { slow = '。標準入力を閉じるまで終わらなかった'; child.stdin.end(); }, 10000);
    child.on('error', no);
    child.on('exit', (code) => { clearTimeout(timer); yes(`終了コード ${code}${slow}`); });
  }),
  cmd: async () => ((await desktop.childProcess.exec('echo %APPDATA%')).stdout.trim() ? '場所が分かった' : '返事がない'),
  async places() {
    let appData = '';
    const { createRecorder } = require(path.join(SRC, 'recorder', 'recorder-page'));
    const data = path.join(dir, 'places');
    const settings = path.join(data, 'gadget-settings.json');
    await createRecorder({ desktop, sep: path.sep, userDataDir: data, homeDir: 'none', csSource: '', onAppData: (p) => { appData = p; } }).listSessions();
    if (!appData || appData.toLowerCase() !== String(process.env.APPDATA).toLowerCase()) throw new Error(`%APPDATA% の場所が違う（返事「${appData}」、本物「${process.env.APPDATA}」）`);
    for (let i = 0; i < 40 && !fs.existsSync(settings); i++) await new Promise((r) => setTimeout(r, 50));
    if (!fs.existsSync(settings)) throw new Error('ピクチャの場所が分からない');
    return appData;
  },
  async pdf() {
    const page = { attributes: [], outerHTML: '<div id="print-root"><section>1</section></div>', innerHTML: '1' };
    let size = 0;
    const r = await require(path.join(SRC, 'artifact-pdf')).create({
      getDesktop: () => desktop,
      doc: { getElementById: () => page, querySelectorAll: () => [{ textContent: '@page { size: A4; }' }], documentElement: page, body: { className: '' } },
      fileName: (t) => `${t}.pdf`,
      download: async (name, blob) => { size = blob.size; return { saved: true }; },
    }).savePdf({ title: 'test' });
    if (!r.saved || size < 500) throw new Error(r.error || `PDF が小さい（${size} バイト）`);
    return `PDF ${size} バイト`;
  },
};

// node --test が試験のファイルとして読み込んだ時は、何もしない
if (mode === 'host') host();
else if (once[mode]) once[mode]().then((detail) => ({ exit: 0, error: '', detail }), (e) => ({ exit: 1, error: String(e.message || e) })).then(say);
