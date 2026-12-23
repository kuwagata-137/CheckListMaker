'use strict';
// デスクトップ版（main.js）が、ほかのアプリのキー入力に影響しないこと（docs/spec-v1.3.0.md）。main.js は Electron がないと動かないため、書き方を確かめる
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const body = (name) => src.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`))[0];

test('撮影のたびに隠した録画ガジェットは、作業中の窓にせずに戻す', () => {
  assert.match(body('captureShot'), /gadgetWin\.showInactive\(\)/);
  assert.doesNotMatch(body('captureShot'), /\.(show|focus)\(\)/);
});

test('録画ガジェットが想定外に閉じた時・異常終了した時は、キーの監視を止め、本体を作業中の窓にしない', () => {
  const gadget = body('createGadget');
  assert.match(gadget, /on\('closed'[\s\S]*finishSession\(\{ importNow: false, byUser: false \}\)/);
  assert.match(gadget, /on\('render-process-gone'[\s\S]*w\.destroy\(\)/);
  assert.match(body('finishSession'), /^function[^\n]*\n\s*pauseRecording\(\);/);
  assert.match(body('pauseRecording'), /uIOhook\.stop\(\)/);
  assert.match(body('restoreMainWindow'), /if \(!activate\) \{ mainWin\.showInactive\(\); return; \}/);
});

test('キーの監視を始めるのは、録画を始める時だけ', () => {
  assert.equal(src.match(/uIOhook\.start\(\)/g).length, 1);
  assert.match(body('startCapture'), /uIOhook\.start\(\)/);
});
