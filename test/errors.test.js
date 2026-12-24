'use strict';
// エラー可視化（1-3）のレンダラー統合テスト。
// グローバルエラーの捕捉 → ログAPI、保存失敗 → トースト通知を確認する。

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootApp, waitFor } = require('./harness');

test('errors — グローバルエラーがローカルログへ届く', async (t) => {
  const logs = [];
  const app = bootApp({ logs });
  t.after(() => app.close());
  await app.api();
  const before = logs.length; // 起動中のログが混ざっても差分で数える

  const w = app.window;
  w.dispatchEvent(new w.ErrorEvent('error', {
    message: 'boom', filename: 'app.js', lineno: 12, colno: 3, error: new w.Error('boom'),
  }));
  await waitFor(() => logs.length > before, { label: 'error イベントの記録' });
  const rec = logs[logs.length - 1];
  assert.equal(rec.kind, 'error');
  assert.equal(rec.message, 'boom');
  assert.equal(rec.extra, 'app.js:12:3');

  const ev = new w.Event('unhandledrejection');
  ev.reason = new w.Error('rejected');
  w.dispatchEvent(ev);
  await waitFor(() => logs.length > before + 1, { label: 'unhandledrejection の記録' });
  assert.equal(logs[logs.length - 1].kind, 'unhandledrejection');
  assert.equal(logs[logs.length - 1].message, 'rejected');
});

test('errors — ログは1セッション最大50件で打ち切る', async (t) => {
  const logs = [];
  const app = bootApp({ logs });
  t.after(() => app.close());
  await app.api();

  const w = app.window;
  for (let i = 0; i < 80; i++) {
    w.dispatchEvent(new w.ErrorEvent('error', { message: 'e' + i }));
  }
  assert.ok(logs.length <= 50, `記録は50件以下（実際: ${logs.length}）`);
});

test('errors — ファイル保存に失敗した時は、画面の上に理由を表示する。通知のトーストは、同じ物を続けて出さない', async (t) => {
  // storage:save だけ失敗する Electron モードのスタブ
  const seed = JSON.stringify({ checklists: [], settings: { theme: 'auto' } });
  const failingStorage = {
    ipc: (ch) => {
      if (ch === 'storage:load') return Promise.resolve({ ok: true, json: seed });
      if (ch === 'storage:save') return Promise.resolve({ ok: false, error: 'ディスク書き込み拒否' });
      return Promise.resolve({ ok: false, error: 'unexpected: ' + ch });
    },
  };
  const app = bootApp({ storage: failingStorage });
  t.after(() => app.close());
  const api = await app.api();

  api.store.commit((s) => { s.settings.theme = 'dark'; });
  const bar = await waitFor(() => app.document.querySelector('.save-retry-bar'), { label: '保存できていない事の表示' });
  assert.match(bar.textContent, /保存できていません。もう一度保存しています。\n理由: ディスク書き込み拒否/);
  api.store.commit((s) => { s.settings.theme = 'auto'; });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(app.document.querySelectorAll('.save-retry-bar').length, 1, '表示を増やさない');
  api.notifySaveError('失敗 1');
  const toast = app.document.querySelector('.toast.error');

  // 30秒スロットル: 続けて失敗してもトーストは増えない
  api.notifySaveError('失敗 2');
  assert.equal(app.document.querySelectorAll('.toast.error').length, 1, '連打されない');

  // force は必ず表示される
  api.notifySaveError('強制表示テスト', { force: true });
  assert.equal(app.document.querySelectorAll('.toast.error').length, 2);

  // トーストはクリックで閉じる
  toast.dispatchEvent(new app.window.Event('click'));
  assert.equal(app.document.querySelectorAll('.toast.error').length, 1);
});

test('errors — localStorage 保存失敗（容量上限相当）でもトーストが出る', async (t) => {
  const app = bootApp(); // ブラウザモード
  t.after(() => app.close());
  const api = await app.api();

  // setItem を容量超過相当で失敗させる
  const proto = Object.getPrototypeOf(app.window.localStorage);
  const orig = proto.setItem;
  proto.setItem = () => { throw new app.window.Error('QuotaExceededError'); };
  try {
    api.store.commit((s) => { s.settings.theme = 'dark'; });
    assert.equal(api.store.lastSaveOk, false, 'persist が false を返す');
    const toast = await waitFor(
      () => app.document.querySelector('.toast.error'),
      { label: '容量上限トースト' }
    );
    assert.match(toast.textContent, /保存に失敗/);
  } finally {
    proto.setItem = orig;
  }
});

test('errors — 画面に出す失敗の理由: よく起きる物は日本語、日本語の文はそのまま、ほかの英語は符号だけを括弧に入れる', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  await app.api();
  const { clmReason: reason, Error: E } = app.window;
  const coded = (code, text) => Object.assign(new E(text), { code });
  for (const [e, want] of [
    [coded('ENOSPC', 'ENOSPC: no space left on device, write'), 'ディスクの空き容量が足りません'],
    ['EDQUOT: disk quota exceeded', 'ディスクの空き容量が足りません'],
    [coded('EPERM', 'EPERM: operation not permitted'), 'ファイルかフォルダのアクセス権がありません'],
    ['EBUSY: resource busy or locked', 'ほかのプログラムが使用中です'],
    ['ENOENT: no such file or directory', 'ファイルかフォルダがありません'],
    ['EISDIR: illegal operation on a directory, read', '分かりませんでした（EISDIR）'],
    [coded('unavailable', 'The service is currently unavailable.'), '分かりませんでした（unavailable）'],
    [new app.window.TypeError("Cannot read properties of undefined (reading 'a')"), '分かりませんでした（TypeError）'],
    ['Something went wrong', '分かりませんでした'],
    [undefined, '分かりませんでした'],
    ['画像を読み込めませんでした', '画像を読み込めませんでした'],
  ]) assert.equal(reason(e), want);
});
