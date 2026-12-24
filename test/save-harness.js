'use strict';
// 同時の保存と画像の削除の試験の準備: 遅れを入れたデータベースとファイル、手順書の形
const path = require('path');
const fs = require('fs');

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// 1 回の読み書きごとに、行う前と後に 0〜ms ミリ秒の遅れを入れる（ほかの窓の処理が間に入るように）
function slowDb(db, ms = 6) {
  const late = (fn) => async (...a) => { await pause(Math.random() * ms); const r = await fn(...a); await pause(Math.random() * ms); return r; };
  return {
    docs: db.docs,
    doc(p) { const x = db.doc(p); return { get: late(x.get), set: late(x.set), delete: late(x.delete), onSnapshot: x.onSnapshot }; },
    collection(name) { const c = db.collection(name); return { limit: (n) => ({ get: late(c.limit(n).get) }) }; },
  };
}
// 1 往復に ms ミリ秒（±30%）かかるデータベース。seen(何をしたか) を、1 往復ごとに呼ぶ
function lateDb(db, ms, seen = () => {}) {
  const half = () => pause((ms / 2) * (0.7 + Math.random() * 0.6));
  const late = (fn, what) => async (...a) => { seen(what); await half(); const r = await fn(...a); await half(); return r; };
  return {
    docs: db.docs,
    doc(p) { const x = db.doc(p); return { get: late(x.get, `get ${p}`), set: late(x.set, `set ${p}`), delete: late(x.delete, `delete ${p}`), onSnapshot: (f, e) => { seen(`get ${p}`); setTimeout(() => x.onSnapshot(f, e), ms); return () => {}; } }; },
    collection(name) { const c = db.collection(name); return { limit: (n) => ({ get: late(c.limit(n).get, `list ${name}`) }) }; },
  };
}
function slowFs(real, ms = 3) {
  const out = {};
  for (const k of ['readFile', 'writeFile', 'readdir', 'stat', 'mkdir', 'rm', 'rename']) {
    out[k] = async (...a) => { await pause(Math.random() * ms); const r = await real[k](...a); await pause(Math.random() * ms); return r; };
  }
  if (real.exists) out.exists = real.exists;
  return out;
}
const checklist = (id, title, images = []) => ({ id, title, type: 'template', createdAt: 1, updatedAt: 1,
  sections: [{ id: `${id}-s`, title: '', items: [{ id: `${id}-i`, text: '手順', done: false, caution: '', note: '', time: '', images, imagesFull: images.map(() => null), imageEdits: images.map(() => null), body: '' }] }] });
const stateOf = (...lists) => JSON.stringify({ checklists: lists, settings: { theme: 'auto' } });
const age = (file, hours) => { const t = new Date(Date.now() - hours * 60 * 60 * 1000); fs.utimesSync(file, t, t); };
const tempDir = (name) => fs.mkdtempSync(path.join(require('os').tmpdir(), name));

module.exports = { pause, slowDb, lateDb, slowFs, checklist, stateOf, age, tempDir };
