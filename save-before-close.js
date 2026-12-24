// save-before-close.js — 窓を閉じる前と再読み込みの前に、編集中の欄を確定して保存を終える（v1.0.14・計画外）
//
// 手順名・メモ・本文などの欄は、欄を離れた時（change・focusout）に保存する作り。フォーカスを置いたまま
// 窓を閉じる・再読み込みすると、最後の編集が保存されずに消えていた（質問 Q5 の回答 2026-11-17 で直す）。
// 閉じる操作をいったん止め、ページ側の window.clmFlushBeforeUnload()（フォーカスを外して確定し、
// ファイルへの書き込みが終わるのを待つ）を呼んでから閉じる。ページ側が応答しない時は、待ち時間で打ち切る。
// 保存の途中と答えた時は、もう少し待つ。
// 保存できない時は、閉じずに確認の窓を出し、［もう一度保存する］［JSON で出力する］［保存せずに閉じる］から選んでもらう（v1.3.0）。
// 保存を止めている時（ほかのアプリが先に保存した時）は、もう一度書いても同じため、［もう一度保存する］の代わりに［画面に戻って選ぶ］を出す。
// 確認の窓を出している間に、自動の保存し直しで保存できた時は、窓を閉じて進む。画面が応答しない時の［保存せずに閉じる］は、画面を待たずに窓を消す。
// OS の終了の時は、確認の窓を出さず、終了を止めない。
// 仕様は docs/spec-file-storage-migration.md「閉じる前と再読み込みの前の保存」。
'use strict';

const FLUSH_SCRIPT = "typeof window.clmFlushBeforeUnload === 'function' ? window.clmFlushBeforeUnload() : true";
const FLUSH_TIMEOUT_MS = 3000;
// ページ側が「保存の途中」と答える時に待つ上限（Claude 版の保存が終わるのを待つ時など。v1.3.0）
const SAVING_SCRIPT = "typeof window.clmSaving === 'function' && window.clmSaving()";
const SAVING_TIMEOUT_MS = 20000;

// 閉じる操作の直後の、2 回目の✕（続けて押しただけの時）では、確認の窓を出さない
const PRESS_AGAIN_MS = 1000;
// 確認の窓を出している間に、保存できたかを調べる間隔
const LOOK_MS = 1000;
// ［保存せずに閉じる］の後、画面がこの間 1 度も答えない時だけ、応答しない画面とみなす
const HUNG_MS = 3000;
const UNSAVED_SCRIPT = "typeof window.clmUnsaved === 'function' ? window.clmUnsaved() : null";
const EXPORT_SCRIPT = "typeof window.clmExportAll === 'function' ? window.clmExportAll() : false";
const WORDS = { close: '閉じる', reload: '再読み込みする' };
// 打っている途中の欄の文字が控えに残っている時に、確認の窓の補足に書く
const KEPT = { close: '打っている途中の欄の文字は、次に開いた時に戻せます。', reload: '打っている途中の欄の文字は、再読み込みの後に戻せます。' };
const STAY = { close: '閉じるのをやめる', reload: '再読み込みをやめる' };

// ms の間に終わらない時は null
function within(work, ms) {
  let timer = null;
  return Promise.race([work, new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(timer));
}
const askPage = (win, script) => Promise.resolve().then(() => win.webContents.executeJavaScript(script, true));

// ページ側の確定を呼び、終わるまで待つ。保存できた時は true、保存できない・窓が無い・例外・待ち時間切れは false。
function flushRenderer(win, timeoutMs = FLUSH_TIMEOUT_MS, savingMs = SAVING_TIMEOUT_MS) {
  if (!win || win.isDestroyed()) return Promise.resolve(false);
  const run = askPage(win, FLUSH_SCRIPT).then((v) => v !== false, () => false);
  return within(run, timeoutMs).then(async (done) => {
    if (done !== null) return done;
    const saving = !win.isDestroyed() && await within(askPage(win, SAVING_SCRIPT).catch(() => false), Math.min(1000, timeoutMs));
    return saving === true ? !!(await within(run, savingMs)) : false;
  });
}

// 保存を終えてから進む。戻り値は、進んでよい時（閉じる・再読み込みする）に true、画面に残る時に false。画面が応答しないまま進む時は 'hung'。
//   ask(options)  確認の窓を出す（dialog.showMessageBox）。戻り値は { response }
//   pressed()     待つ間に、もう一度✕が押された時に終わる約束
//   ending        OS の終了の合図（AbortSignal）。確認の窓を閉じて、すぐに進む
async function saveOrAsk(win, { kind = 'close', ask = null, pressed = () => new Promise(() => {}), ending = null, timeoutMs, savingMs, lookMs = LOOK_MS, hungMs = HUNG_MS }) {
  const go = WORDS[kind];
  const over = () => win.isDestroyed() || !!(ending && ending.aborted) || !!(win.webContents.isCrashed && win.webContents.isCrashed());
  const ended = new Promise((resolve) => { if (ending) ending.addEventListener('abort', () => resolve('end'), { once: true }); });
  let done = null; // 保存の結果。途中の時は null
  let flushing = null;
  let stop = null; // 確認の窓を閉じる（待つ間に保存できた時）
  const flush = () => {
    done = null;
    flushing = flushRenderer(win, timeoutMs, savingMs).then((ok) => { done = ok; if (ok && stop) stop.abort(); return ok; });
  };
  flush();
  for (let note = ''; ;) {
    if (await Promise.race([flushing, pressed(), ended]) === true || over()) return true;
    if (!ask) return true;
    for (;;) {
      if (done === true || over()) return true;
      const left = await within(askPage(win, UNSAVED_SCRIPT).catch(() => undefined), 1000);
      const conflict = !!(left && left.conflict);
      const why = done === null ? 'まだ保存の途中です。' : conflict
        ? 'ほかのアプリが先に保存したため、保存を止めています。［画面に戻って選ぶ］を押した後に、画面の上の［読み込み直す］か［この画面の内容で上書きする］を選んでください。'
        : (left && left.why) || '';
      if (done === true || over()) return true;
      stop = new AbortController();
      const end = () => stop.abort();
      const looking = watchSaved(win, () => done === false, flush, lookMs); // 失敗した保存は、画面が自動でやり直している
      if (ending) ending.addEventListener('abort', end, { once: true });
      const { response } = await ask({
        type: 'warning',
        title: 'CheckListMaker',
        message: `保存できていません。${go}と、最後に保存した後の変更は消えます。`,
        detail: [note, why, left && left.kept ? KEPT[kind] : '', conflict ? '' : `${STAY[kind]}時は、Esc キーを押してください。`].filter(Boolean).join('\n'),
        buttons: [conflict ? '画面に戻って選ぶ' : 'もう一度保存する', 'JSON で出力する', `保存せずに${go}`],
        defaultId: 0,
        cancelId: 3, // Esc・窓の✕は、進まずに画面に戻る
        noLink: true,
        signal: stop.signal,
      });
      looking.stop();
      if (ending) ending.removeEventListener('abort', end);
      stop = null;
      note = '';
      if (done === true || over()) return true;
      if (response === 2) return await within(askPage(win, 'true').catch(() => true), hungMs) === null && !over() ? 'hung' : true;
      if (response === 0) {
        if (conflict) return false;
        if (done !== null) flush();
        break;
      }
      if (response !== 1) return false;
      const alive = left !== null && await within(askPage(win, 'true').catch(() => false), 1000);
      note = alive && await askPage(win, EXPORT_SCRIPT).catch(() => false) ? 'JSON で出力しました。' : 'JSON で出力していません。';
    }
  }
}

// 保存に失敗した後（failed が true の間）、画面のやり直しで保存できたかを調べる。できた時は、確定からもう一度行う（again）
function watchSaved(win, failed, again, ms) {
  let on = true;
  let timer = null;
  const look = async () => {
    const left = failed() && !win.isDestroyed() ? await within(askPage(win, UNSAVED_SCRIPT).then((v) => [v], () => null), ms) : null;
    if (!on) return;
    if (left && !left[0] && failed()) again();
    timer = setTimeout(look, ms);
  };
  timer = setTimeout(look, ms);
  return { stop() { on = false; clearTimeout(timer); } };
}

// 窓を閉じる操作（✕・メニューの「終了」・Alt+F4）を一度止め、保存が終わってから閉じ直す。
// onStay は、閉じるのをやめて画面に戻った時に呼ぶ。end() は、OS の終了の時に呼ぶ
const closing = new WeakSet();   // 閉じる前の保存を待っている窓
const reloading = new WeakMap(); // 再読み込みの前の保存を待っている窓 → やめる合図。確認の窓を 2 つ重ねないため、閉じる方を優先する
function guardCloseUntilSaved(win, { ask = null, onStay = null, timeoutMs = FLUSH_TIMEOUT_MS, savingMs = SAVING_TIMEOUT_MS, againMs = PRESS_AGAIN_MS, lookMs, hungMs } = {}) {
  let ready = false;   // 保存が終わり、閉じてよい
  let from = 0;        // 閉じる操作を受けた時刻（保存を待つ間だけ）
  let press = null;    // もう一度押された事を知らせる
  const ending = new AbortController();
  win.on('close', (e) => {
    if (ready) return;
    e.preventDefault();
    if (from) { // 待つ間に、もう一度押した
      const p = press;
      setTimeout(() => { if (p) p.go(); }, Math.max(0, againMs - (Date.now() - from)));
      return;
    }
    from = Date.now();
    closing.add(win);
    if (reloading.has(win)) reloading.get(win).abort();
    const pressed = () => { press = {}; const p = new Promise((resolve) => { press.go = () => resolve('pressed'); }); return p; };
    saveOrAsk(win, { ask, pressed, ending: ending.signal, timeoutMs, savingMs, lookMs, hungMs }).catch((err) => { console.error('閉じる前の保存に失敗しました:', err); return true; }).then((go) => {
      from = 0;
      press = null;
      closing.delete(win);
      if (win.isDestroyed()) return;
      if (!go) { if (onStay) onStay(); return; }
      ready = true;
      if (go === 'hung') win.destroy(); else win.close(); // 応答しない画面は、close では、画面の返事を待って閉じない
    });
  });
  return {
    ready: () => ready,
    end() {
      ending.abort();
      if (!ready && !win.isDestroyed()) flushRenderer(win, timeoutMs, 0); // 編集中の欄を、できる所まで保存する
    },
  };
}

// メニューの「再読み込み」「強制的に再読み込み」。保存が終わってから読み直す。
async function reloadAfterSave(win, ignoreCache, { ask = null, timeoutMs, hungMs } = {}) {
  if (!win || win.isDestroyed() || reloading.has(win) || closing.has(win)) return;
  const stop = new AbortController();
  reloading.set(win, stop);
  try {
    const go = await saveOrAsk(win, { kind: 'reload', ask, ending: stop.signal, timeoutMs, hungMs });
    if (!go || stop.signal.aborted || win.isDestroyed()) return;
    if (go === 'hung') win.webContents.forcefullyCrashRenderer(); // 応答しない画面は、読み直しの指示も受け取らない
    if (ignoreCache) win.webContents.reloadIgnoringCache();
    else win.webContents.reload();
  } finally { reloading.delete(win); }
}

module.exports = { FLUSH_TIMEOUT_MS, flushRenderer, guardCloseUntilSaved, reloadAfterSave };
