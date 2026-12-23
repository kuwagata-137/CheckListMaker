// recorder-entry.js — artifact/dist/recorder.js の入口（tools/build-artifact.js が esbuild でまとめる）。
// Recorder.cs の中身を文字列として埋め込み、window.CLMRecorder.create(opts) を公開する。
// CLM_RECORDER_HASH は、組み立ての時に計算した Recorder.cs のハッシュ（保存したコンパイルの結果が、この中身の物かを調べる。仕様 11.6）
import csSource from './Recorder.cs';
import { createRecorder } from './recorder-page.js';

window.CLMRecorder = {
  create: (opts) => createRecorder({ ...opts, csSource, csHash: CLM_RECORDER_HASH }),
};
