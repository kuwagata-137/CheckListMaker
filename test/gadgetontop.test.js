'use strict';
// 録画ガジェット（gadget.html）のチェック「常に手前に表示する」の試験（docs/spec-gadget-always-on-top.md）
//   - 既定はチェックあり。main から届いた onTop を表示し、変えると setOnTop を呼ぶ
//   - main.js の窓の作り方・高さ・自分の窓の判定は Electron がないと動かせないため、ここでは確かめない
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'gadget.html'), 'utf8');

function boot(t) {
  const calls = [];
  let init = null;
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously',
    beforeParse(w) {
      w.recorderAPI = {
        onGadgetInit: (cb) => { init = cb; },
        onGadgetState() {}, onGadgetUpdate() {}, onGadgetWarn() {},
        setMarker: (on) => calls.push(['marker', on]),
        setDrag: (on) => calls.push(['drag', on]),
        setOnTop: (on) => calls.push(['onTop', on]),
      };
    },
  });
  t.after(() => dom.window.close()); // 途中で不合格になっても、画面を閉じる
  return { dom, d: dom.window.document, calls, init: (v) => init(v) };
}

test('gadget.html: 常に手前に表示する は既定でチェックあり。届いた状態を表示し、変えると setOnTop を呼ぶ', (t) => {
  const g = boot(t);
  const box = g.d.getElementById('ontop');
  assert.equal(box.checked, true);
  assert.equal(box.closest('label').textContent.trim(), '常に手前に表示する');
  // 並び: 「ドラッグを記録する」の次
  const labels = [...g.d.querySelectorAll('label.opt')].map((l) => l.textContent.trim());
  assert.deepEqual(labels, ['クリック位置を赤で強調する', 'ドラッグを記録する', '常に手前に表示する']);
  g.init({ mode: 'ready', count: 0, markerOn: true, dragOn: false, onTop: false });
  assert.equal(box.checked, false, '前に外していた時は、外した状態で開く');
  box.checked = true;
  box.dispatchEvent(new g.dom.window.Event('change'));
  assert.deepEqual(g.calls, [['onTop', true]]);
});
