'use strict';
// jsdom で動かない処理（iframe・Worker・canvas・SVG）を、Chromium で動かす試験の準備（docs/design-ai-editing.md 12 章「試験」）
//   - ブラウザの探し方は マニュアル/作成ツール/capture.js と同じ（puppeteer、なければ playwright の Chromium）。見つからない時は省略する
//   - Claude 版の画面を、この試験の中だけのサーバー（127.0.0.1）から開く。サーバーに届いた通信は hits に入る（外への通信がないことを確かめるため）
const fs = require('fs');
const http = require('http');
const path = require('path');
const { buildHtml, DXTM, PANEL } = require('../tools/build-artifact');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'artifact', 'src');

async function launch() {
  const tried = [];
  for (const name of ['puppeteer', 'playwright', '/opt/node22/lib/node_modules/playwright']) {
    let lib;
    try { lib = require(name); } catch (_) { tried.push(`${name} がない`); continue; }
    try {
      return { browser: name === 'puppeteer' ? await lib.launch({ headless: true, args: ['--no-sandbox'] }) : await lib.chromium.launch() };
    } catch (e) { tried.push(`${name} の Chromium を起動できない（${String(e.message).split('\n')[0]}）`); }
  }
  return { reason: `Chromium が見つからないため省略: ${tried.join('、')}` };
}

function serve() {
  const hits = [];
  const files = new Map([['/', () => buildHtml()], ['/empty', () => '<!DOCTYPE html><body></body>'], ['/checklist-ops.js', () => fs.readFileSync(path.join(ROOT, 'checklist-ops.js'))]]);
  for (const f of ['artifact-boot.js', 'artifact-pdf.js', ...PANEL, ...DXTM.map((x) => `dxtm/${x}`)]) files.set(`/${f}`, () => fs.readFileSync(path.join(SRC, f)));
  const server = http.createServer((req, res) => {
    const at = req.url.split('?')[0];
    if (at.startsWith('/leak')) hits.push(req.url);
    const file = files.get(at);
    res.writeHead(file ? 200 : 404, { 'content-type': at.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end(file ? file() : '');
  });
  server.on('upgrade', (req, socket) => { hits.push(req.url); socket.destroy(); });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, hits, url: `http://127.0.0.1:${server.address().port}` })));
}

// 1 つの試験ファイルで、ブラウザとサーバーを 1 回だけ用意する。files を渡すと、その部品だけの空の画面にする（省くと Claude 版の画面全体）
function browserPage(test, files) {
  let ready = null;
  const start = async () => {
    const b = await launch();
    if (!b.browser) return b;
    const site = await serve();
    const page = await b.browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e)));
    await page.goto(site.url + (files ? '/empty' : '/'));
    for (const f of files || []) await page.addScriptTag({ path: path.join(SRC, f) });
    return { ...b, ...site, page, errors };
  };
  test.after(async () => {
    const s = ready && await ready;
    if (s && s.browser) { await s.browser.close(); s.server.closeAllConnections(); s.server.close(); }
  });
  return (name, fn) => test(name, async (t) => {
    ready = ready || start();
    const s = await ready;
    if (!s.browser) { t.skip(s.reason); return; }
    await fn(s, t);
  });
}

module.exports = { browserPage };
