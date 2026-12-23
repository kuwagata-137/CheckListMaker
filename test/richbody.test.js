'use strict';
// 手順の本文（リッチ編集）の不具合の直し（v1.0.14・計画外）の試験。
//  - 暗い表示で、本文に入れた表の見出し行の文字が読めなかった（背景が明るい色のままだった）
//  - 本文で選んだ文字をドラッグすると、手順を並べ替える処理が文字のノードで closest を呼び、TypeError になっていた

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { bootApp, waitFor, ROOT } = require('./harness');

const STORAGE_KEY = 'checklistmaker.v1';
const seedState = () => ({
  checklists: [{
    id: 't1', title: '本文の確認', type: 'template', createdAt: 1, updatedAt: 1,
    sections: [{ id: 's1', title: '準備', items: [{ id: 'j1', text: '手順1', done: false, note: '', time: '', body: '<p>領収書の写真を添付する</p>', images: [] }] }],
  }],
  settings: { theme: 'auto' },
});

// 相対輝度とコントラスト比（WCAG 2.x の式）
function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('暗い配色では、本文を表示する所を白い面にし、文字・見出し行・表の操作ボタンと十分な差を付ける（v1.3.0）', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const m = /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme\]\) :is\(([^{]*)\) \{([^}]*)\}([\s\S]*?)\n  \}/.exec(html);
  assert.ok(m, '暗い配色の時の、本文の面の規則がある');
  for (const sel of ['.pl-bodyview', '.rb-body:not(.is-blank)', '.rb:focus-within .rb-body']) assert.ok(m[1].includes(sel), sel);
  assert.match(m[2], /background: #fff; color: var\(--text\)/);
  const text = /--text: (#[0-9a-f]{6})/.exec(m[2])[1];
  const head = /\.rb-body thead th \{ background: (#[0-9a-f]{6})/.exec(html)[1];
  assert.doesNotMatch(html, /:root:not\(\[data-theme\]\) \.rb-body thead th/, '見出し行も、明るい配色と同じ色にする');
  const ctl = /#rb-tctl \{ --primary: (#[0-9a-f]{6}); --muted: (#[0-9a-f]{6})/.exec(m[3]);
  for (const [fg, bg] of [[text, '#ffffff'], [text, head], [ctl[1], '#ffffff'], [ctl[2], '#ffffff']]) {
    assert.ok(contrast(fg, bg) >= 4.5, `${fg} と ${bg} のコントラスト比が 4.5 以上`);
  }
});

test('印刷プレビューと表紙のプレビューの文字に、窓の文字色（.modal の指定）を使わない（v1.3.0）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const doc = app.document;
  const c = T.M.createChecklist('template', '題');
  const it = T.M.createItem('手順');
  it.body = '<p>段落の<b>文章</b></p><ul><li>箇条</li></ul><table><tbody><tr><td><p>表の段落</p></td></tr></tbody></table>';
  it.note = 'メモ';
  c.sections[0].items.push(it);
  c.coverPage = Object.assign(T.M.createCoverPage(), { subtitle: '<p>説明</p>', author: '<p>総務部</p>' });
  T.store.commit((s) => { s.checklists.push(c); });
  // color を決める規則を、書いた順に並べる（@media の中は、配色や印刷で変わるため除く）
  const rules = [...doc.styleSheets].flatMap((s) => [...s.cssRules]).filter((r) => r.selectorText && r.style.color);
  const check = (root) => {
    const all = [...root.querySelectorAll('*')];
    let paragraphs = 0;
    for (const el of all) {
      const hit = rules.filter((r) => { try { return el.matches(r.selectorText); } catch (_) { return false; } });
      const at = hit.findIndex((r) => /^\.modal [a-z0-9]+$/.test(r.selectorText));
      if (at < 0) continue;
      paragraphs += 1;
      assert.ok(at < hit.length - 1, `${el.outerHTML.slice(0, 60)} に「${hit[at].selectorText}」の文字色が付く`);
    }
    return paragraphs;
  };
  await T.openPrintPreview(c);
  const sheets = await waitFor(() => doc.querySelector('.pp-sheet .print-body') && doc.querySelector('.pp-sheets'), { label: '印刷プレビュー' });
  assert.ok(check(sheets) >= 4, '本文と表紙の段落を確かめた');
  doc.querySelector('.print-preview [data-close]').click();
  app.window.location.hash = `#/c/${c.id}`;
  (await waitFor(() => doc.querySelector('[data-action="cover"]'), { label: '編集画面' })).click();
  assert.ok(check(doc.querySelector('.ce-preview')) >= 2, '表紙の段落を確かめた');
});

test('中身が空の本文には印（is-blank）を付け、入力して欄を離れると外す（v1.3.0）', async (t) => {
  const app = bootApp();
  t.after(() => app.close());
  const T = await app.api();
  const c = T.M.createChecklist('template', '空');
  for (const body of ['', '<p><br></p>', '<p>\u00a0</p>', '<p>文字</p>', '<table><tbody><tr><td></td></tr></tbody></table>']) {
    const it = T.M.createItem('x');
    it.body = body;
    c.sections[0].items.push(it);
  }
  c.coverPage = T.M.createCoverPage();
  c.coverPage.author = '総務部';
  T.store.commit((s) => { s.checklists.push(c); });
  app.window.location.hash = `#/c/${c.id}`;
  const all = await waitFor(() => { const l = [...app.document.querySelectorAll('#app [data-rb-edit]')]; return l.length === 5 && l; }, { label: '手順の本文' });
  const blank = (el) => el.classList.contains('is-blank');
  assert.deepEqual(all.map(blank), [true, true, true, false, false]);
  const leave = (el) => el.dispatchEvent(new app.window.FocusEvent('focusout', { bubbles: true }));
  all[0].innerHTML = '入力した文字';
  leave(all[0]);
  assert.equal(blank(all[0]), false);
  all[0].innerHTML = '<br>';
  leave(all[0]);
  assert.equal(blank(all[0]), true);
  app.document.querySelector('[data-action="cover"]').click();
  const field = (f) => app.document.querySelector(`[data-rb-cover="${f}"]`);
  assert.deepEqual([blank(field('author')), blank(field('version'))], [false, true]);
});

test('本文で選んだ文字をドラッグしても（文字のノードで dragstart が起きても）、エラーにならない', async (t) => {
  const app = bootApp({ localStorage: { [STORAGE_KEY]: JSON.stringify(seedState()) } });
  t.after(() => app.close());
  await app.api();
  app.window.location.hash = '#/c/t1';
  const editor = await waitFor(() => app.document.querySelector('#app [data-rb-edit]'), { label: '手順の本文' });
  const errors = [];
  app.window.addEventListener('error', (e) => errors.push(String(e.message || e.error)));
  const text = editor.querySelector('p').firstChild;
  const ev = new app.window.Event('dragstart', { bubbles: true, cancelable: true });
  text.dispatchEvent(ev);
  assert.deepEqual(errors, []);
  assert.equal(ev.defaultPrevented, false, '文字のドラッグそのものは止めない');
});
