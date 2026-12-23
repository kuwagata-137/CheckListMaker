// claude-step-edit.js — 手順別AI編集のボタンと、定型の指示文（CLMStepEdit）
//
// 仕様: docs/spec-ai-panel.md 5 章。手順詳細に表示中の 1 件だけを変更する。送信と結果の表示は claude-panel.js が行う。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMStepEdit = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  // only: アプリの側で守る範囲（checklist-ops.js の opts.only）。依頼文に従わなかった返事でも、ほかの項目を変えない
  // images: Claude に画像を見せる。needs: ボタンを使える条件（text は文章、image は画像がある時）
  const TOOLS = [
    { id: 'proof', label: '文章校正', only: { ops: ['updateStep'], fields: ['text', 'caution', 'note', 'body'] }, images: false, needs: 'text', tip: '誤字脱字と読みにくい文を直します（意味・数値・名称は変えません）',
      instruction: 'この手順の内容（text）・注意・メモ・本文の、誤字脱字と読みにくい文を直してください。意味・数値・日付・名称・ボタン名は変えず、情報の追加と削除もしないでください。本文の表・箇条書き・太字などの書式は残してください。直す所がない時は変更しないでください。' },
    { id: 'describe', label: '本文作成', only: { ops: ['updateStep'], fields: ['body'] }, images: true, needs: '', templateOnly: true, tip: '手順の内容・注意・メモ・画像から、本文を作成します',
      instruction: 'この手順の本文（body）を、手順の内容・注意・メモ・画像に写った画面をもとに作成してください。初めて操作する人が、どこを押して何を入力するかが分かるように書いてください。すでに本文がある時は、正しい内容を残して書き足してください。画像と文章から分からないことは書かず、変えるのは本文だけにし、手順の内容・注意・メモ・所要時間は変えないでください。' },
    { id: 'mark', label: '枠・矢印追加', only: { ops: ['editImage'], edits: ['add', 'update', 'remove'], own: true }, images: true, needs: 'image', tip: '操作する場所に、枠か矢印を描きます',
      instruction: 'この手順の画像で、手順の文章に書かれた操作の対象（押すボタン、入力する欄など）を四角で囲むか、矢印で指してください。すでに枠や矢印で示している対象には、重ねて描かないでください。対象が画像に見つからない時は描かず、理由を summary に書いてください。' },
    { id: 'mosaic', label: 'モザイク追加', only: { ops: ['editImage'], edits: ['mosaic'] }, images: true, needs: 'image', tip: '画像に写った氏名・メールアドレス・電話番号などに、モザイクをかけます',
      instruction: 'この手順の画像に写っている、氏名・メールアドレス・電話番号・住所・社員番号・パスワードなどの個人情報に、モザイク（mosaic）をかけてください。操作に必要なボタン名や項目名は隠さないでください。個人情報が写っていない時は変更せず、そのことを summary に書いてください。summary には、個人情報そのものを書かないでください。' },
  ];
  const toolOf = (id) => TOOLS.find((t) => t.id === id) || null;
  const hasImage = (item) => Array.isArray(item.images) && item.images.length > 0;
  const plainText = (html) => String(html || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
  const hasText = (item) => !!(String(item.text || '').trim() || String(item.caution || '').trim() || String(item.note || '').trim() || plainText(item.body));
  // 使えない理由（使える時は空）
  function unusable(tool, item) {
    if (tool.needs === 'image' && !hasImage(item)) return 'この手順には画像がありません。';
    if (tool.needs === 'text' && !hasText(item)) return 'この手順には文章がありません。';
    return '';
  }
  const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  // 手順詳細に入れる HTML（index.html の renderDetailItem から呼ぶ）。文章は入力中に変わるため、画像がない時だけ押せなくする
  // busy は、Claude の処理中に押せない理由（押せる時は空）
  function html(item, isTemplate, busy) {
    const buttons = TOOLS.filter((t) => isTemplate || !t.templateOnly).map((t) => {
      const why = t.needs === 'image' ? unusable(t, item) : '';
      return `<button type="button" class="btn cp-tool" data-claude-tool="${t.id}"${why ? ' data-off' : ''}${why || busy ? ' disabled' : ''} data-title="${escapeAttr(why || t.tip)}" title="${escapeAttr(busy || why || t.tip)}">${t.label}</button>`;
    }).join('');
    return `<div class="cp-tools" role="group" aria-label="Claudeで編集"><span class="cp-tools-label">Claudeで編集</span>${buttons}</div>`;
  }
  return { TOOLS, toolOf, unusable, html };
});
