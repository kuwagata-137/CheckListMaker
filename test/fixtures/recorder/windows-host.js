'use strict';
// 録画のプログラムを、Claude 版と同じ渡し方（recorder-page.js の spawnPowerShell）で起動する、間に立つプログラム。
// 自動チェックの Windows だけで使う（test/recorder-windows.test.js）。このプログラムを終わらせると、「親のプログラムが終わった時」になる。
// 標準入力: { send: 指示 }・{ closeStdin: true }。標準出力: { msg }・{ stderr }・{ exit, error }。どれも 1 行 1 件の JSON
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// node --test が試験のファイルとして読み込んだ時は、何もしない
if (process.argv[2] === 'host') {
  const { spawnPowerShell } = require('../../../artifact/src/recorder/recorder-page');
  const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  let child = null;
  // claude.use('desktop') の形に合わせる（書き込みと終了は Promise を返す）
  const desktop = {
    fs: fs.promises,
    childProcess: {
      spawn(file, args) {
        child = spawn(file, args);
        child.stdin.on('error', () => {});
        const { stdin } = child;
        return { stdout: child.stdout, stderr: child.stderr, on: (...a) => child.on(...a), kill: async () => child.kill(), stdin: { write: async (s) => { stdin.write(s); } } };
      },
    },
  };
  const host = spawnPowerShell({
    desktop, sep: path.sep, workDir: process.argv[3],
    csSource: fs.readFileSync(path.join(__dirname, '..', '..', '..', 'artifact', 'src', 'recorder', 'Recorder.cs'), 'utf8'),
    onMessage: (msg) => say({ msg }),
    onStderr: (t) => say({ stderr: t }),
    onExit: (code, err) => { say({ exit: code, error: err ? String(err.message || err) : '' }); process.stdin.unref(); },
  });
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const o = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (o.send) host.send(o.send);
      if (o.closeStdin && child) child.stdin.end();
    }
  });
  process.stdin.on('end', () => host.kill());
}
