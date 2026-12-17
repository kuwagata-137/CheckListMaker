// recorder-entry.js — artifact/dist/recorder.js の入口（tools/build-artifact.js が esbuild でまとめる）。
// Recorder.cs の中身を文字列として埋め込み、window.CLMRecorder.create(opts) を公開する。
import csSource from './Recorder.cs';
import { createRecorder } from './recorder-page.js';

window.CLMRecorder = {
  create: (opts) => createRecorder({ ...opts, csSource }),
};
