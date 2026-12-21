// artifact-pdf.js — Claude 版の［PDFに保存］（v1.1.1。docs/spec-claude-edition-mcp.md 7.1）
//
// Claude アプリの印刷（desktop.window.print）は、プリンターによっては手順書の用紙・余白（@page）を使わずに組み直す
// （PDF24 で左に寄り、改ページの位置がずれた。Microsoft Print to PDF では、印刷プレビューどおりになった）。
// そこで、印刷と同じページ（#print-root）を 1 つの HTML にし、パソコンの Microsoft Edge を画面に出さずに起動して
// PDF にする。Edge は Chromium のため、デスクトップ版の printToPDF と同じく @page の用紙・余白を守る。
// 作った PDF は、手順書の名称をファイル名にして、Word・Excel と同じ downloads で保存する。
//
// 使えるのは、アプリとしてインストールし、パソコンのファイルを使う許可をした Windows の画面だけ（6.1 と同じ条件）。
// UMD: ブラウザでは window.CLMArtifactPdf、Node の試験では require で読む。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  // 画面では、Node の module が見える時（Electron の検証の窓など）も window に置く
  if (typeof window !== 'undefined') window.CLMArtifactPdf = api;
  else if (root) root.CLMArtifactPdf = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TEXT = {
    needsWindows: 'Claude 版の PDF に保存は、Windows で使えます。印刷の窓で、PDF に保存するプリンターを選んでください。',
    noEdge: 'PDF を作るための Microsoft Edge が見つかりません。印刷の窓で、プリンターに「Microsoft Print to PDF」を選んで保存してください。',
    noRoot: '印刷のページを組めませんでした。もう一度お試しください。',
    timeout: 'PDF を作る処理が時間内に終わりませんでした。もう一度お試しください。',
    failed: 'PDF を作れませんでした',
  };
  const TIMEOUT_MS = 120000;
  // Edge の置き場所（Windows の既定）。%LOCALAPPDATA% は、ユーザーごとに入れた時の場所
  const EDGE_DIRS = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application', 'C:\\Program Files\\Microsoft\\Edge\\Application'];
  const EDGE_USER_DIR = '\\AppData\\Local\\Microsoft\\Edge\\Application';

  const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const errText = (e) => String((e && (e.message || e.code)) || e);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 印刷のページ（#print-root）と、画面の CSS（@media print と、用紙・向き・倍率の上書きを含む）を 1 つの HTML にする
  function buildPrintHtml(doc, title) {
    const root = doc.getElementById('print-root');
    if (!root || !root.innerHTML) return null;
    const css = Array.from(doc.querySelectorAll('style')).map((s) => s.textContent).join('\n');
    const attrs = Array.from(doc.documentElement.attributes)
      .filter((a) => a.name !== 'style')
      .map((a) => ` ${a.name}="${escapeHtml(a.value)}"`).join('');
    const bodyClass = doc.body && doc.body.className ? ` class="${escapeHtml(doc.body.className)}"` : '';
    return `<!DOCTYPE html>\n<html${attrs}><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<style>${css}</style></head><body${bodyClass}>${root.outerHTML}</body></html>`;
  }

  // Windows のパスを file: の URL にする（ドライブ名は残し、それ以外の区切りの間を符号化する）
  function fileUrl(winPath) {
    const parts = String(winPath).split(/[\\/]+/);
    return 'file:///' + parts.map((p, i) => (i === 0 && /^[A-Za-z]:$/.test(p) ? p : encodeURIComponent(p))).join('/');
  }

  // printToPDF の pageRanges と同じ形（'2-5'・'3-'）を { from, to } にする。形が違えば null（全ページ）
  function parsePageRange(s) {
    const m = /^(\d+)(?:-(\d*))?$/.exec(String(s || ''));
    if (!m) return null;
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : m[2] === '' ? null : Number(m[2]);
    return { from, to };
  }

  function edgeArgs(profileDir, pdfPath, htmlPath) {
    return [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-sync', '--disable-crash-reporter', '--disable-breakpad',
      '--no-pdf-header-footer', `--user-data-dir=${profileDir}`, `--print-to-pdf=${pdfPath}`, fileUrl(htmlPath),
    ];
  }

  async function findEdge(desktop) {
    const dirs = EDGE_DIRS.slice();
    try { dirs.push(String(await desktop.os.homedir()).replace(/[\\/]+$/, '') + EDGE_USER_DIR); } catch (_) { /* 既定の場所だけ探す */ }
    for (const d of dirs) {
      const exe = d + '\\msedge.exe';
      try { if (await desktop.fs.exists(exe)) return exe; } catch (_) { /* 次の場所 */ }
    }
    return null;
  }

  // Edge が終わるのを待つ。時間内に終わらない時は止めて失敗にする
  function runEdge(desktop, exe, args) {
    return new Promise((resolve, reject) => {
      let child;
      let err = '';
      const timer = setTimeout(() => {
        if (child) child.kill('SIGKILL').catch(() => {});
        reject(new Error(TEXT.timeout));
      }, TIMEOUT_MS);
      try {
        child = desktop.childProcess.spawn(exe, args);
      } catch (e) {
        clearTimeout(timer);
        reject(e);
        return;
      }
      if (child.stderr) child.stderr.on('data', (c) => { if (err.length < 2000) err += c; });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('exit', (code) => { clearTimeout(timer); resolve({ code, err }); });
    });
  }

  // 作業用のフォルダ（HTML・PDF・Edge の一時プロファイル）を消す。Edge の子プロセスが残っている間は消せないため、少し待って繰り返す
  async function removeDir(fs, dir) {
    for (let i = 0; i < 10; i++) {
      try {
        await fs.rm(dir, { recursive: true, force: true });
        if (!(await fs.exists(dir))) return true;
      } catch (_) { /* 少し待って繰り返す */ }
      await sleep(500);
    }
    return false;
  }

  // deps: getDesktop()（使えない時は null）・needsApp（使えない時の説明）・download(filename, blob)・fileName(title, ext)・
  //       loadLib()（pdfPages を持つ lib/clm-export.js）・doc（document）
  function create(deps) {
    async function makePdf(desktop, html) {
      if ((await desktop.os.platform()) !== 'win32') throw new Error(TEXT.needsWindows);
      const exe = await findEdge(desktop);
      if (!exe) throw new Error(TEXT.noEdge);
      const tmp = String(await desktop.os.tmpdir()).replace(/[\\/]+$/, '');
      const work = `${tmp}\\clm-pdf-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await desktop.fs.mkdir(work, { recursive: true });
      try {
        const htmlPath = `${work}\\print.html`;
        const pdfPath = `${work}\\print.pdf`;
        await desktop.fs.writeFile(htmlPath, html, 'utf8');
        const r = await runEdge(desktop, exe, edgeArgs(`${work}\\profile`, pdfPath, htmlPath));
        if (!(await desktop.fs.exists(pdfPath))) {
          throw new Error(`${TEXT.failed}（Edge の終了コード ${r.code}）${r.err ? ' ' + r.err.trim().split('\n')[0] : ''}`);
        }
        return await desktop.fs.readFile(pdfPath);
      } finally {
        await removeDir(desktop.fs, work);
      }
    }

    // 戻り値はデスクトップ版の preload（printAPI.savePdf）と同じ形（{ saved } / { canceled } / { error }）
    async function savePdf({ title, pageRanges } = {}) {
      const desktop = deps.getDesktop();
      if (!desktop) return { error: deps.needsApp };
      try {
        const html = buildPrintHtml(deps.doc, title || 'checklist');
        if (!html) return { error: TEXT.noRoot };
        let bytes = await makePdf(desktop, html);
        const range = parsePageRange(pageRanges);
        if (range) bytes = await (await deps.loadLib()).pdfPages(bytes, range.from, range.to);
        return await deps.download(deps.fileName(title, 'pdf'), new Blob([bytes], { type: 'application/pdf' }));
      } catch (e) {
        return { error: errText(e) };
      }
    }
    return { savePdf };
  }

  return { create, buildPrintHtml, fileUrl, parsePageRange, edgeArgs, TEXT };
});
