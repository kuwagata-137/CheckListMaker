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

// 窓（.modal-overlay）が覆っていて利用者には押せない所を、試験が click() で押した時は、誤りにする
const COVERED = `{
  const click = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function () {
    const over = [...document.querySelectorAll('.modal-overlay')].pop();
    if (over && !over.contains(this) && this.matches('button, input:not([type=file]), summary, select')) {
      const r = this.getBoundingClientRect();
      if (over.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))) throw new Error('窓が覆っているため、押せません: ' + (this.textContent || this.id));
    }
    return click.call(this);
  };
}`;
function guard(browser) {
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...a) => {
    const page = await newPage(...a);
    await (page.addInitScript || page.evaluateOnNewDocument).call(page, COVERED);
    return page;
  };
  return browser;
}

async function launch({ scrollbars = false } = {}) {
  const tried = [];
  const bars = scrollbars ? { ignoreDefaultArgs: ['--hide-scrollbars'] } : {}; // 画面に表示しない時も、スクロールバーを出す
  for (const name of ['puppeteer', 'playwright', '/opt/node22/lib/node_modules/playwright']) {
    let lib;
    try { lib = require(name); } catch (_) { tried.push(`${name} がない`); continue; }
    try {
      return { browser: guard(name === 'puppeteer' ? await lib.launch({ headless: true, args: ['--no-sandbox'], ...bars }) : await lib.chromium.launch(bars)) };
    } catch (e) { tried.push(`${name} の Chromium を起動できない（${String(e.message).split('\n')[0]}）`); }
  }
  return { reason: `Chromium が見つからないため省略: ${tried.join('、')}` };
}

function serve() {
  const hits = [];
  const files = new Map([['/', () => buildHtml()], ['/empty', () => '<!DOCTYPE html><body></body>'], ...['checklist-ops.js', 'data-files.js'].map((f) => [`/${f}`, () => fs.readFileSync(path.join(ROOT, f))])]);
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
function browserPage(test, files, options) {
  let ready = null;
  const start = async () => {
    const b = await launch(options);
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

// find(arg) が返す要素を、実際のマウスの位置で押す。ほかの物が覆っている時は、誤りにする。times: 続けて押した回数
async function realClick(page, find, arg, times = 1) {
  const node = await page.evaluateHandle(find, arg);
  const at = await page.evaluate((el) => {
    if (!el) return { error: '押す所がありません' };
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    return top && el.contains(top) ? { x, y } : { error: `「${el.textContent || el.id}」を、${top ? `<${top.tagName.toLowerCase()} class="${top.className}">` : '画面の外'} が覆っています` };
  }, node);
  if (at.error) throw new Error(at.error);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down({ clickCount: times });
  await page.mouse.up({ clickCount: times });
}

// 画面の処理が使った CPU の時間を測る。ほかの処理が CPU を使っていて待たされた時間は含まない（時計の時間で測ると、パソコンの混み具合で結果が変わるため）
// 戻り値の関数は、名前（RecalcStyleDuration など。ThreadTime は全部の処理）の時間をミリ秒で返す
async function cpuClock(page) {
  const cdp = await (page.context && page.context().newCDPSession ? page.context().newCDPSession(page) : page.createCDPSession());
  await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
  return async (name = 'ThreadTime') => (await cdp.send('Performance.getMetrics')).metrics.find((x) => x.name === name).value * 1000;
}

module.exports = { browserPage, launch, realClick, cpuClock };
