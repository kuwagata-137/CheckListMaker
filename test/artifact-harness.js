'use strict';
// Claude 版（Artifact 版）の試験の準備: 偽の Claude（sample）・データベース（db）・ダウンロード（downloads）と、Claude 版の起動
const fs = require('fs');
const path = require('path');
const { TextEncoder } = require('util');
const { ROOT, bootApp } = require('./harness');
const { buildHtml, DXTM, PANEL } = require('../tools/build-artifact');

const SRC = path.join(ROOT, 'artifact', 'src');
const read = (p) => fs.readFileSync(p, 'utf8');
const BOOT = read(path.join(SRC, 'artifact-boot.js'));
const PANEL_SRC = PANEL.map((f) => read(path.join(SRC, f)));
const DXTM_SRC = DXTM.map((f) => read(path.join(SRC, 'dxtm', f)));
const FAKE_BRIDGE = read(path.join(__dirname, 'fake-bridge.js')); // 下書きと承認がまだない時だけ、偽物を入れる（本物がある時は何もしない）
const LIMIT = 256 * 1024;

// 偽のデータベース。1 件の大きさを、JSON にした時の UTF-8 のバイト数で確かめる（Artifact の db と同じ上限）
function fakeDb() {
  const docs = new Map();
  const snap = (id, v) => ({ id, exists: v !== undefined, data: () => v, metadata: { fromCache: false } });
  const db = {
    docs,
    doc(p) {
      return {
        async get() { return snap(p.split('/').pop(), docs.get(p)); },
        async set(v) {
          if (new TextEncoder().encode(JSON.stringify(v)).length > LIMIT) throw Object.assign(new Error('too large'), { code: 'too_large' });
          docs.set(p, JSON.parse(JSON.stringify(v)));
        },
        async delete() { docs.delete(p); },
        onSnapshot(fn) {
          // 先にキャッシュの答え（中身なし）、後でデータベースの答えを返す
          setTimeout(() => { fn({ metadata: { fromCache: true }, exists: false, data: () => undefined }); fn(snap('state', docs.get(p))); }, 5);
          return () => {};
        },
      };
    },
    collection(name) {
      return { limit: () => ({ get: async () => {
        const list = [...docs.keys()].filter((k) => k.startsWith(name + '/')).map((k) => snap(k.slice(name.length + 1), docs.get(k)));
        return { docs: list, size: list.length, metadata: { fromCache: false } };
      } }) };
    },
  };
  return db;
}

// answers の 1 件: Error（失敗）、関数（依頼文を受け取って、下のどれかを返す）、文字（返事の文字そのもの）、{ text, truncated }（そのまま返す）、
// それ以外のオブジェクト（3.2 の形の返事。JSON の文字にして返す）
function fakeClaude({ db = fakeDb(), answers = [], maxPromptBytes = 262144, maxCount = 5 } = {}) {
  const prompts = [];
  const saved = [];
  const next = () => {
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a;
  };
  const sample = async (prompt, opts) => {
    prompts.push({ prompt, opts });
    let a = next();
    if (typeof a === 'function') a = await a(prompt, opts);
    if (typeof a === 'string') return { text: a, truncated: false };
    if (a && typeof a.text === 'string') return a;
    return { text: JSON.stringify(a), truncated: false };
  };
  sample.json = async (prompt, opts) => { prompts.push({ prompt, opts }); return next(); };
  sample.limits = async () => ({ maxPromptBytes, images: { mediaTypes: ['image/jpeg', 'image/png'], maxCount, maxInputBytes: 5000000 } });
  const downloads = {
    async save({ filename, data }) {
      if (filename === 'declined.csv') throw Object.assign(new Error('declined'), { code: 'declined' });
      saved.push({ filename, data });
    },
  };
  return { db, prompts, saved, answers, runtime: { use: async (name) => ({ db, sample, downloads }[name] || null) } };
}

// Artifact 版として起動する（tools/build-artifact.js と同じ順で部品を読み込む）
function bootArtifact(fake) {
  return bootApp({
    html: buildHtml(),
    setup(w) {
      w.TextEncoder = TextEncoder;
      w.claude = fake.runtime;
      w.eval(BOOT);
      for (const src of DXTM_SRC) w.eval(src);
      for (const src of PANEL_SRC) w.eval(src);
      w.eval(FAKE_BRIDGE);
    },
  });
}

const click = (el) => el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true }));
const setValue = (el, v) => { el.value = v; el.dispatchEvent(new el.ownerDocument.defaultView.Event('input', { bubbles: true })); };
// 依頼文の「# 手順書」の JSON（outline）
const outlineOf = (prompt) => JSON.parse(/\n# 手順書\n(?:-----.*-----\n)?(.+)\n/.exec(prompt)[1]);
// 重複の整理の依頼文（12.7.3）の「# 続いて並ぶ、文章が重なる手順の組」の組（1 行 1 組の JSON）
const dedupeGroupsOf = (prompt) => prompt.split('\n# 続いて並ぶ、文章が重なる手順の組\n')[1].split('\n').map((line) => JSON.parse(line));
const ELAPSED = /^処理時間 \d+\.\d 秒$/;
// 開いている手順書の最初のフェーズの手順の ID（窓の中の配列は、試験の側の配列に写して比べる）
const idsOf = (A) => [...A.currentChecklist().sections[0].items].map((x) => x.id);

module.exports = { SRC, LIMIT, fakeDb, fakeClaude, bootArtifact, click, setValue, outlineOf, dedupeGroupsOf, ELAPSED, idsOf };
