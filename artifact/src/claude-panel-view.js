// claude-panel-view.js — 指示欄の見た目と、会話の履歴の表示（CLMPanelView）
//
// 仕様: docs/spec-ai-panel.md 2・3・6 章。送信と手順書の変更は claude-panel.js が行い、ここでは表示だけを行う。
//   el(tag, attrs, ...kids)        要素を作る
//   injectCss()                    指示欄の CSS を入れる（書き出した HTML には含まれない）
//   build(attachments)             指示欄の要素を作り、{ root, 名前: 要素 } を返す
//   entryNode(entry, act)          会話の履歴の 1 回分
//   diffNode(entry, unit, act, gone)  変更の 1 件の、変更前と変更後（entry は { request, scope } だけでもよい）。gone にある、消えた手順は書かない
(function () {
  'use strict';
  const CSS = `
  body.cp-side { padding-right: var(--ai-w, 0px); }
  body.cp-side > #topbar, body.cp-side > .app-notice-bar { margin-right: calc(-1 * var(--ai-w, 0px)); }
  body.cp-open #toast-host { right: calc(var(--ai-w, 0px) + 16px); max-width: min(420px, calc(100vw - var(--ai-w, 0px) - 32px)); }
  .cp-panel { position: fixed; right: 0; top: var(--list-top, 0px); bottom: 0; width: var(--ai-w, 400px); z-index: 30; display: flex; flex-direction: column;
    background: var(--surface); color: var(--text); border-left: 1px solid var(--border-strong); font-size: 0.92rem; }
  html.is-covered .cp-panel { right: var(--bar-w, 0px); } /* 裏のスクロールバーを隠した幅だけ、右に余白を残す（index.html の watchCovers） */
  .cp-panel[hidden], .cp-panel [hidden] { display: none; }
  .cp-panel.is-over { box-shadow: var(--shadow-hover); max-width: 100vw; }
  .cp-panel p { margin: 0; }
  .cp-head { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--border); }
  .cp-head h2 { flex: 1; margin: 0; font-size: 1rem; }
  .cp-panel .btn { padding: 5px 11px; font-size: 0.86rem; }
  .cp-panel .btn:disabled, .cp-tools .btn:disabled { opacity: .5; cursor: default; }
  .cp-log { flex: 1; min-height: 90px; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 14px; }
  .cp-empty { color: var(--muted); font-size: 0.84rem; line-height: 1.5; display: grid; gap: 6px; }
  .cp-empty ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 3px; }
  .cp-entry { display: grid; gap: 8px; }
  .cp-entry > *, .cp-result > * { min-width: 0; }
  .cp-ask { justify-self: end; max-width: 92%; background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 11px; display: grid; gap: 4px; }
  .cp-ask-text { white-space: pre-line; overflow-wrap: anywhere; max-height: 9.5em; overflow-y: auto; }
  .cp-result { display: grid; gap: 8px; }
  .cp-note { color: var(--muted); font-size: 0.82rem; overflow-wrap: anywhere; }
  .cp-note.cp-extra { color: inherit; font-size: inherit; } /* 利用者が確かめる事は、本文と同じ色と大きさにする */
  .cp-notice { font-weight: 700; }
  .cp-missed { font-weight: 600; overflow-wrap: anywhere; }
  .cp-summary, .cp-errors { white-space: pre-line; overflow-wrap: anywhere; }
  .cp-errors, .cp-msg.is-error { color: var(--danger); }
  .cp-errors { font-size: 0.85rem; }
  .cp-changes, .cp-findings { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .cp-changes > li, .cp-findings > li { border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; display: grid; gap: 6px; overflow-wrap: anywhere; }
  /* 件数の多い一覧。見えていない行の配置と描画は、見える時まで行わない（見た目は変わらない）。高さの 86px・120px は、まだ配置していない行の見込み */
  .cp-changes.is-long > li { content-visibility: auto; contain-intrinsic-size: auto 86px; }
  .cc-more.is-long > .cc-unit { content-visibility: auto; contain-intrinsic-size: auto 120px; }
  .cp-changes > li.is-undone .cp-label-line { text-decoration: line-through; color: var(--muted); }
  .cp-acts { display: flex; flex-wrap: wrap; gap: 6px; }
  .cp-rejected, .cp-report { margin: 0; padding-left: 1.3em; font-size: 0.86rem; overflow-wrap: anywhere; }
  .cp-rejected { color: var(--danger); }
  .cp-report .r-none { color: var(--danger); }
  .cp-diff { display: grid; gap: 8px; border-top: 1px dashed var(--border-strong); padding-top: 8px; }
  .cp-diff-row { display: grid; gap: 3px; }
  .cp-diff-head { font-weight: 600; font-size: 0.82rem; }
  .cp-side-text { display: grid; grid-template-columns: 4em minmax(0, 1fr); gap: 6px; font-size: 0.86rem; }
  .cp-side-text > span:first-child { color: var(--muted); }
  .cp-text { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 16em; overflow-y: auto; }
  .cp-text del { background: color-mix(in srgb, var(--danger) 18%, transparent); }
  .cp-text ins { background: color-mix(in srgb, #15803d 24%, transparent); text-decoration: none; }
  .cp-pics { display: flex; flex-wrap: wrap; gap: 6px; }
  .cp-pics img { display: block; max-width: 130px; max-height: 96px; border: 1px solid var(--border); border-radius: 4px; }
  .cp-pic { padding: 0; border: 0; border-radius: 4px; background: none; cursor: zoom-in; }
  .cp-pic:hover img, .cp-pic:focus-visible img { border-color: var(--primary); }
  .cp-kind { font-weight: 700; margin-top: 4px; }
  .cp-status { display: flex; align-items: center; gap: 10px; font-size: 0.88rem; padding: 8px 14px 0; }
  .cp-result > .cp-msg { white-space: pre-line; }
  .cp-foot > .cp-msg { padding: 6px 14px 0; font-size: 0.88rem; }
  .cp-status-text { flex: 1; outline: none; }
  .cp-time { color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .cp-spin { flex: none; width: 14px; height: 14px; border: 2px solid var(--border-strong); border-top-color: var(--primary); border-radius: 50%; animation: cp-spin 1s linear infinite; }
  @keyframes cp-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .cp-spin { display: none; } }
  .cp-status.is-waiting .cp-spin, .cp-status.is-waiting .cp-time { display: none; }
  .tb-wait { position: absolute; top: 1px; right: 1px; font-size: 0.68rem; line-height: 1.5; padding: 0 6px; border-radius: 999px; background: var(--danger); color: var(--surface); font-weight: 700; white-space: nowrap; }
  #topbar .tb-claude { position: relative; }
  .cp-foot { border-top: 1px solid var(--border-strong); background: var(--surface-2); display: flex; flex-direction: column; min-height: 0; max-height: 60%; }
  .cp-form { padding: 10px 14px 4px; display: grid; gap: 6px; overflow-y: auto; }
  .cp-form > * { min-width: 0; }
  .cp-row { display: grid; gap: 4px; }
  .cp-target-row { grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 4px 10px; }
  .cp-target-row > .cp-note { grid-column: 2; }
  .cp-label { font-weight: 600; font-size: 0.86rem; }
  .cp-panel select, .cp-panel textarea { width: 100%; font: inherit; padding: 7px 9px; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg); color: var(--text); }
  .cp-panel textarea { min-height: 72px; max-height: 40vh; resize: vertical; }
  .cp-check { display: flex; align-items: center; gap: 8px; font-size: 0.88rem; }
  .cp-dedupe-row { flex-wrap: wrap; row-gap: 0; }
  .cp-dedupe-row:has(:disabled) { color: var(--muted); }
  #cp-dedupe-why { flex: 1 0 100%; padding-left: 26px; }
  .cp-att { display: grid; gap: 6px; }
  .cp-att-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .cp-att-list li { display: flex; align-items: center; gap: 8px; font-size: 0.86rem; }
  .cp-tag { font-size: 0.74rem; border: 1px solid var(--border-strong); border-radius: 999px; padding: 1px 8px; color: var(--muted); flex: none; }
  .cp-att-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .cp-att-state { color: var(--muted); font-size: 0.78rem; flex: none; }
  .cp-x { border: 0; background: none; color: var(--muted); cursor: pointer; white-space: nowrap; font-size: 0.8rem; padding: 2px 6px; }
  .cp-panel.is-drag .cp-foot { outline: 2px dashed var(--primary); outline-offset: -4px; }
  .cp-send { display: flex; justify-content: space-between; gap: 8px; padding: 6px 14px 12px; }
  .cp-send .btn:not(.primary) { background: var(--surface); }
  .cp-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: -4px 0 12px; }
  .cp-tools-label { color: var(--muted); font-size: 0.82rem; margin-right: 2px; }
  .cp-tools .btn { padding: 4px 10px; font-size: 0.84rem; }
  .tsb-changed { font-size: 0.72rem; line-height: 1.5; padding: 0 6px; border-radius: 999px; background: var(--accent); color: var(--primary-text); }
  .ck-bar { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 14px; border-bottom: 1px solid var(--border); }
  .ck-bar .btn { padding: 4px 9px; font-size: 0.8rem; white-space: nowrap; }
  .ck-memory td:nth-child(4) { width: 100%; }
  .ck-names td:nth-child(2), .ck-names td:nth-child(3) { width: 50%; }
  .ck-rules > summary { cursor: pointer; margin-bottom: 8px; }
  .modal.ck-dialog { max-width: 820px; max-height: 88vh; display: flex; flex-direction: column; }
  .ck-dialog h3:focus, .ck-dialog li:focus { outline: none; }
  .ck-dialog li:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
  .modal .ck-saved { color: var(--text); font-weight: 600; margin: 8px 0 0; }
  .ck-dialog .cp-errors { color: var(--danger); margin: 8px 0 0; }
  .ck-scroll { overflow: auto; min-height: 90px; border: 1px solid var(--border); border-radius: 8px; }
  .ck-loading { padding: 12px 14px; display: grid; gap: 8px; justify-items: start; }
  .ck-loading > p { margin: 0; }
  .ck-table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
  .ck-table th { position: sticky; top: 0; z-index: 1; background: var(--surface-2); text-align: left; white-space: nowrap; padding: 7px 9px; }
  .ck-table td { padding: 6px 9px; border-top: 1px solid var(--border); vertical-align: middle; }
  .ck-table input[type=text], .ck-table textarea, .ck-table select { width: 100%; box-sizing: border-box; font: inherit; padding: 6px 8px; border: 1px solid var(--border-strong); border-radius: 6px; background: var(--bg); color: var(--text); }
  .ck-table textarea { resize: vertical; min-width: 200px; }
  .ck-table select { width: auto; }
  .ck-table .btn { white-space: nowrap; }
  .ck-source { white-space: nowrap; color: var(--muted); }
  .ck-space { flex: 1; }
  /* 処理中と回答を待つ間は、処理の状況・［止める］・［指示内容］の欄だけを残す。続けて打った文字を、次の指示の書きかけとして受け取るため、
     欄は隠さず、作り直さない（docs/design-ai-editing.md 15 章の 1） */
  /* 上から、処理の状況・送れない理由・［指示内容］の欄・［止める］と送るボタンの行。［止める］は、処理が終わった後の行で、［添付資料追加］と［Claudeに送る］の
     間の何もない所にあたる位置に置く。終わる瞬間に押しても、代わりに現れたチェックやボタンを押さないようにするため（時間では止めない） */
  .cp-panel.is-busy .cp-foot { display: grid; grid-template-columns: auto 1fr auto auto; align-items: center; column-gap: 10px; flex: none; overflow: visible; }
  .cp-panel.is-busy .cp-status:not([hidden]) { display: contents; }
  .cp-panel.is-busy .cp-status > :not(.btn) { margin-top: 6px; }
  .cp-panel.is-busy .cp-spin { margin-left: 14px; }
  .cp-panel.is-busy .cp-status-text { grid-column: 2 / 4; }
  .cp-panel.is-busy .cp-status.is-waiting .cp-status-text { grid-column: 1 / -1; margin-left: 14px; }
  .cp-panel.is-busy .cp-time { grid-column: 4; justify-self: end; margin-right: 14px; }
  .cp-panel.is-busy .cp-foot > .cp-msg, .cp-panel.is-busy .cp-form { grid-column: 1 / -1; }
  .cp-panel.is-busy .cp-form { padding: 5px 14px 0; overflow: visible; }
  .cp-panel.is-busy .cp-status > .btn { grid-column: 3; grid-row: 4; margin: -6px 26px 0 0; } /* 26px: ［修正を指示する］は［Claudeに送る］より幅が広い */
  .cp-panel.is-busy .cp-send { grid-column: 4; grid-row: 4; padding: 6px 14px 12px 0; }
  .cp-panel.is-busy .cp-foot > .cs-row, .cp-panel.is-busy .cp-form > :not(#cp-instr-row), .cp-panel.is-busy #cp-instr-row > :not(.cp-label):not(#cp-instr), .cp-panel.is-busy .cp-send .btn:not(.primary), .cp-panel.is-busy .cp-gate { display: none; }
  .cp-panel.is-busy #cp-instr-row > .cp-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .cp-panel.is-busy.is-busy #cp-instr { display: block; height: auto !important; min-height: 36px; max-height: 82px; padding-block: 6px; resize: none; field-sizing: content; }
  .cp-gate { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 6px 10px 0; padding: 6px 8px; border: 1px solid var(--border-strong); border-left: 4px solid var(--primary); border-radius: 8px; background: var(--surface); }
  .cp-gate[hidden] { display: none; }
  .cp-gate-text { flex: 1 1 auto; margin: 0; font-size: 0.84rem; font-weight: 600; }
  .cp-gate .btn { padding: 4px 7px; font-size: 0.8rem; }
  .cp-alert { white-space: pre-line; }
  .cp-panel.is-revise .cp-target-row { display: none; }
  .cp-panel.is-range .cp-foot { max-height: none; } /* 範囲の一覧がある時も、［案を比べてから反映する］とボタンが見えるようにする。履歴は 90px 残る */
  .cp-rejected li { white-space: pre-line; }
  /* --cp-h: 指示欄の高さ。一番上の案内が見えている時は、その分だけ低い。低い時は、範囲の一覧（2 行の範囲 1 件が切れない 54px まで）・行の間・指示内容・履歴を少しずつ低くし、チェックとボタンを画面の中に残す */
  .cp-panel.is-range:not(.is-empty) { --cp-h: calc(100vh - var(--list-top, 0px)); }
  .cp-panel.is-range:not(.is-empty) .crv-list { max-height: min(max(96px, calc(100vh - 860px)), max(54px, calc(var(--cp-h) - 540px))); }
  .cp-panel.is-range:not(.is-empty) .crv-box:has(~ .crv-away:not([hidden])) .crv-list { max-height: min(max(96px, calc(100vh - 890px)), max(54px, calc(var(--cp-h) - 564px))); }
  .cp-panel.is-range:not(.is-empty) .cp-form { gap: clamp(4px, calc(var(--cp-h) - 640px), 6px); padding-top: clamp(4px, calc(var(--cp-h) - 640px), 10px); }
  .cp-panel.is-range:not(.is-empty) textarea { min-height: clamp(50px, calc(var(--cp-h) - 590px), 72px); padding-block: clamp(4px, calc(var(--cp-h) - 640px), 7px); }
  .cp-panel.is-range:not(.is-empty) .cp-log { min-height: clamp(80px, calc(var(--cp-h) - 570px), 90px); }
  .cp-panel.is-empty .cp-foot { max-height: none; }
  /* 「登録した指示」の行は、入力の部分の外に置き、下へ送らなくても見えるようにする */
  .cp-foot > .cs-row { flex: none; padding: 5px 14px 0; }
  .cp-panel:not(.is-busy) .cp-foot:has(> .cs-row .is-wide) { max-height: none; }
  .cp-send { flex: none; } /* 入りきらない時は、入力の部分（.cp-form）の中で送り、送るボタンと［添付資料追加］は、いつも見せる */
  .cp-panel.is-empty .cp-log { min-height: 0; }
  /* 指示欄の高さが足りない時（画面の高さ 650px・上に知らせがある 768px など）は、指示内容の欄を隠さないよう、一覧・説明・履歴を先に縮める */
  .cp-panel { container: clm-panel / size; }
  @container clm-panel (max-height: 700px) { .cp-panel.is-range #cp-example-note.is-help, .cp-foot:has(.is-wide) #cp-example-note.is-help { display: none; } } /* 手本の説明は、選択欄の title でも読める */
  @container clm-panel (max-height: 620px) {
    .cp-panel .crv-box .crv-list.crv-list { max-height: 68px; }
    #cp-example-note.is-help { display: none; }
    .cp-panel.is-empty .cp-log { padding-block: 5px; }
    .cp-log { min-height: 48px; }
    .cp-foot:has(.cp-gate:not([hidden])) #cp-sel-note { display: none; }
    .cp-foot:has(.cp-gate:not([hidden])) .crv-box .crv-list.crv-list { max-height: 34px; }
    .cp-log:has(~ .cp-foot .cp-gate:not([hidden])) { min-height: 0; }
    .cp-form #cp-instr { min-height: 56px; }
  }
  @container clm-panel (max-height: 560px) {
    .cp-foot > .cs-row:has(.cs-run) > .cs-head { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); } /* 1 行にする。使う手本は、ボタンの説明（title）で分かる */
    .cp-panel .cp-log:has(~ .cp-foot > .cs-row .is-wide) { min-height: 0; padding-block: 5px; }
    .cp-panel.is-range:not(.is-empty) .cp-log { min-height: 48px; }
    .cp-panel.is-range:not(.is-empty) .cp-log:has(~ .cp-foot .cp-gate:not([hidden])) { min-height: 0; padding-block: 5px; }
  }
  /* 高さ 650px で、一番上の案内も見えている時 */
  @container clm-panel (max-height: 500px) {
    .cp-panel .crv-box .crv-list.crv-list { max-height: 34px; }
    .cp-panel .ck-bar { flex-wrap: nowrap; gap: 3px; padding: 5px 8px; }
    .cp-panel .ck-bar .btn { min-width: 0; padding: 3px 5px; font-size: 0.72rem; overflow: hidden; text-overflow: ellipsis; }
  }
  /* 一番上の案内が 2 つ出て、指示欄がとても低い時: ボタンの行を 1 行にし、履歴を縮め、入力の部分の中で送る。［Claudeに送る］を画面の外に出さない */
  @container clm-panel (max-height: 560px) { .cp-panel.is-range:not(.is-empty):not(.is-busy) .cp-log:not(:has(~ .cp-foot .cs-run)) { min-height: 116px; } } /* 断った時の赤い文 2 行と、その下のボタンが見える高さ。登録した指示がある時は、「指示内容」の欄を先に見せる */
  @container clm-panel (max-height: 400px) {
    .cp-panel .cp-head { padding-block: 6px; }
    .cp-panel .ck-bar { flex-wrap: nowrap; gap: 4px; padding: 5px 10px; }
    .cp-panel .ck-bar .btn { padding: 3px 6px; font-size: 0.75rem; }
    .cp-panel.cp-panel.cp-panel .cp-log { min-height: 44px; padding-block: 6px; }
    .cp-panel.is-empty.is-empty.is-empty .cp-log { min-height: 0; }
    .cp-panel.cp-panel:not(.is-busy) .cp-foot { flex: 0 1 auto; max-height: none; }
    .cp-panel.cp-panel:not(.is-busy) .cp-form { gap: 4px; padding-top: 6px; }
    .cp-panel.cp-panel.cp-panel .cp-target-row > .cp-note { display: none; }
    .cp-panel.cp-panel.cp-panel textarea { min-height: 44px; padding-block: 4px; }
    .cp-panel .cp-send { padding-bottom: 8px; }
    .cp-foot > .cs-row:not(:has(.cs-run)) { display: none; } /* 登録した指示がない間は、［登録・編集…］だけの行を隠し、「指示内容」の欄を見せる */
  }
  .cc-card { border: 1px solid var(--border-strong); border-left: 4px solid var(--primary); border-radius: 9px; padding: 9px 12px; display: grid; gap: 7px; overflow-wrap: anywhere; }
  .cc-card > * { min-width: 0; }
  .cc-card:focus { outline: none; }
  .cc-card.is-delete { border-left-color: var(--danger); }
  .cc-card.cc-cannot, .cc-card.cc-limit { border-left-color: #d97706; }
  .cc-card h3 { margin: 0; font-size: 0.95rem; }
  .cc-text { white-space: pre-line; }
  .cc-option { display: flex; gap: 8px; align-items: flex-start; border: 1px solid var(--border); border-radius: 8px; padding: 5px 9px; cursor: pointer; }
  .cc-option:has(:checked) { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 9%, transparent); }
  .cc-option > span { flex: 1; min-width: 0; }
  .cc-option small { display: block; color: var(--muted); }
  .cc-option input[type=text] { width: 100%; box-sizing: border-box; margin-top: 4px; font: inherit; padding: 5px 7px; border: 1px solid var(--border-strong); border-radius: 6px; background: var(--bg); color: var(--text); }
  .cc-delete { color: var(--danger); font-weight: 700; }
  .cc-loss { font-weight: 700; }
  .cp-acts > .cp-errors { flex: 1 0 100%; margin: 0; }
  .cc-option input[type=text], .cc-card > .cc-rest, .cc-card > div:not(.cp-acts, .cc-more) > .btn { scroll-margin-bottom: 110px; } /* 下端に残すボタンの行に隠れないようにする */
  .cc-list { margin: 0; padding-left: 1.3em; font-size: 0.88rem; display: grid; gap: 3px; }
  .cc-rest { justify-self: start; }
  .cc-more { display: grid; gap: 10px; }
  .cc-more[hidden] { display: none; }
  /* カードが長い時も、答えるボタンを、見えている範囲の下端に残す */
  .cc-card > .cp-acts { position: sticky; bottom: -12px; margin: 0 -12px -9px; padding: 8px 12px 9px; background: var(--surface); border-top: 1px solid var(--border); border-radius: 0 0 9px 0; }
  .cr-scroll { overflow: auto; min-height: 60px; }
  .cr-scroll p { margin: 0; }
  .modal.cr-dialog { max-width: 680px; }
  .cr-confirm { flex: 1; margin: 0; align-self: center; }
  @media (max-width: 600px) { .cp-panel.is-over { width: 100vw; } }
  @media print { .cp-panel, .cp-tools, .tsb-changed { display: none !important; } body.cp-side { padding-right: 0; } }
  `;
  function injectCss() {
    if (document.getElementById('cp-style')) return;
    const st = document.createElement('style');
    st.id = 'cp-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  }
  // AI の窓を開いている間、フォーカスとキーの操作を、窓の中だけにする（窓の字や余白を押した後も、後ろの手順書を編集できないようにする）。
  // home(): 窓の外へ出たフォーカスを戻す要素。onKey(e): 窓のキー操作。窓を消すと、終わる
  function keepInside(overlay, { home, onKey = () => {} }) {
    const dialog = overlay.querySelector('[role="dialog"]');
    dialog.tabIndex = -1; // 窓の字や余白を押した時に、フォーカスを窓の中に残す
    dialog.style.outline = 'none';
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) e.preventDefault(); });
    overlay.addEventListener('keydown', (e) => {
      e.stopPropagation(); // 編集画面のキー操作を働かせない
      if (e.isComposing) return;
      if (e.key !== 'Tab') { onKey(e); return; }
      // ラジオボタンは、選んでいる 1 つだけに止まる。1 つも選んでいない時は、最初の 1 つに止まる
      const radios = [...dialog.querySelectorAll('input[type="radio"]')];
      const stopsAt = (x) => x.type !== 'radio' || x.checked || !radios.some((y) => y.name === x.name && y.checked) && x === (document.activeElement.name === x.name ? document.activeElement : radios.find((y) => y.name === x.name));
      const stops = [...dialog.querySelectorAll('button, select, textarea, input, a[href], [tabindex="0"]')].filter((x) => stopsAt(x) && !x.disabled && !x.closest('[hidden]'));
      const at = stops.indexOf(document.activeElement);
      e.preventDefault();
      if (stops.length) stops[at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
    });
    // 表示し直して、フォーカスのある要素がなくなった時など
    const away = (node) => !overlay.contains(node) && [...document.querySelectorAll('.modal-overlay')].pop() === overlay;
    const watch = (e) => {
      if (!overlay.isConnected) { for (const type of ['focusin', 'keydown']) document.removeEventListener(type, watch, true); return; }
      if (!away(e.type === 'focusin' ? e.target : document.activeElement)) return;
      if (e.type === 'keydown') { e.preventDefault(); e.stopPropagation(); }
      home().focus();
    };
    for (const type of ['focusin', 'keydown']) document.addEventListener(type, watch, true);
  }
  const button = (text, onclick, attrs) => el('button', Object.assign({ class: 'btn', type: 'button', text, onclick }, attrs));

  // ---- 指示欄の骨組み ----------------------------------------------------------------
  // knowledgeBar: ［名寄せ辞書］［Claudeメモリ］の行（CLMKnowledgeView）
  function build(attachments, knowledgeBar) {
    const u = {
      closeBtn: button('閉じる', null, { title: '指示欄を閉じる（Ctrl+Shift+K）' }),
      reviewBtn: button('手順書点検', null, { 'data-title': '手順の不足・表記の不統一・画像と文章の不一致・画像に写った個人情報を検出します。手順書は変更しません' }),
      log: el('div', { class: 'cp-log', role: 'log', 'aria-label': '会話の履歴', tabindex: '0' }),
      target: el('select', { id: 'cp-target' }),
      selNote: el('p', { class: 'cp-note', id: 'cp-sel-note' }),
      instrLabel: el('label', { class: 'cp-label', for: 'cp-instr', text: '指示内容' }),
      instr: el('textarea', { id: 'cp-instr' }),
      revise: el('input', { type: 'checkbox', id: 'cp-revise-mode' }),
      dedupe: el('input', { type: 'checkbox', id: 'cp-dedupe' }),
      dedupeWhy: el('small', { class: 'cp-note', id: 'cp-dedupe-why', hidden: true }), // 整理を使えない理由
      sendBtn: button('Claudeに送る', null, { class: 'btn primary', title: 'Ctrl+Enter でも送れます' }),
      stopBtn: button('止める'),
      spin: el('span', { class: 'cp-spin', 'aria-hidden': 'true' }),
      statusText: el('span', { class: 'cp-status-text', tabindex: '-1', 'aria-live': 'polite' }),
      time: el('span', { class: 'cp-time', title: '経過した時間（回答を待った時間を除く）' }), // 1 秒ごとに変わるため、読み上げの対象にしない
      msg: el('p', { class: 'cp-msg', role: 'status', hidden: true }),
      draftNote: el('p', { class: 'cp-note', id: 'cp-draft-note', role: 'status', hidden: true }), // 書きかけの修正指示が、新しい指示に変わった時の知らせ
      gateText: el('p', { class: 'cp-gate-text', role: 'alert' }),
      gatePick: button('手本を選ぶ'),
      gateGo: button('このまま送る'),
    };
    u.gate = el('div', { class: 'cp-gate', hidden: true }, u.gateText, u.gatePick, u.gateGo); // 手本を使う指示なのに、手本がない時
    u.reviseRow = el('label', { class: 'cp-check cp-revise-row', hidden: true }, u.revise, '前回の結果への修正指示として送る');
    u.reviseNote = el('p', { class: 'cp-note', id: 'cp-revise-note', hidden: true }); // 前回選んだ範囲だけを直す時の知らせ
    u.dedupeRow = el('label', { class: 'cp-check cp-dedupe-row', title: 'チェックを付けている時は、指示内容が空欄でも送れます（重複の整理だけを行います）' }, u.dedupe, '重複した画像と説明を整理する', u.dedupeWhy);
    u.status = el('div', { class: 'cp-status', hidden: true }, u.spin, u.statusText, u.time, u.stopBtn);
    u.form = el('div', { class: 'cp-form' },
      el('div', { class: 'cp-row cp-target-row' }, el('label', { class: 'cp-label', for: 'cp-target', text: '対象' }), u.target, u.selNote),
      el('div', { class: 'cp-row', id: 'cp-instr-row' }, u.instrLabel, u.reviseNote, u.instr, u.draftNote, u.reviseRow, u.dedupeRow),
      attachments.box);
    const foot = el('div', { class: 'cp-foot' }, u.status, u.msg, u.form, u.gate, el('div', { class: 'cp-send' }, attachments.addBtn, u.sendBtn));
    u.root = el('aside', { class: 'cp-panel', id: 'cp-panel', 'aria-labelledby': 'cp-title', hidden: true },
      el('div', { class: 'cp-head' }, el('h2', { id: 'cp-title', text: 'Claudeに指示する' }), u.reviewBtn, u.closeBtn), knowledgeBar, u.log, foot);
    return u;
  }
  // 履歴が空の時の例と説明。例は、画面の名前だけでは気づきにくい働きから並べ、説明より先に置く。needs の働きをすべて使える画面だけに出す（使えるかを確かめ終わるまでは、出さない）
  const EXAMPLES = [
    { text: '手順 3 に、承認までの流れ図を入れてください。', needs: ['figure'] },
    { text: '手順 2 の画像の［申請する］を拡大してください。', needs: ['compose', 'images'] }, // 合成する範囲は、画像を見て決める
    { text: '所要時間を、合計 60 分に割り当ててください。', needs: ['run'] },
    { text: '添付した議事メモの内容を、本文に反映してください。' },
  ];
  const KEEP = 2; // 低い画面でも見せる例の数
  function emptyNote() {
    const items = EXAMPLES.map((x) => el('li', { text: `例: ${x.text}`, hidden: !!x.needs }));
    const note = el('div', { class: 'cp-empty' }, el('ul', null, ...items), el('p', { text: '変更した所は、手順ごとに元に戻せます。削除がある時と、変更が 20 件以上の時は、反映の前に確認します。' }),
      el('p', { text: '文章の一部を選ぶか、画像の［範囲を指示に加える］を押すと、そこだけを直せます。' }));
    // 使える働きの例だけを表示する。高さが足りない時は、後ろの例から減らし、2 つは残す。説明が入りきらない時は、履歴の中で送って読む
    let usable = items.filter((_, i) => !EXAMPLES[i].needs);
    const fit = () => {
      const log = note.parentNode;
      if (!log || !log.clientHeight) return; // 指示欄を閉じている間
      items.forEach((x) => { x.hidden = !usable.includes(x); });
      for (let n = usable.length; n > KEEP && log.scrollHeight > log.clientHeight; n--) usable[n - 1].hidden = true;
    };
    note.show = (caps) => {
      usable = items.filter((_, i) => (EXAMPLES[i].needs || []).every((name) => caps[name] && caps[name].ok));
      items.forEach((x) => { x.hidden = !usable.includes(x); });
      fit();
    };
    note.watch = () => { if (window.ResizeObserver) new ResizeObserver(() => { if (note.isConnected) fit(); }).observe(note.parentNode); };
    return note;
  }

  // ---- 変更箇所 ---------------------------------------------------------------------
  const sideText = (label, parts, tag) => el('div', { class: 'cp-side-text' }, el('span', { text: label }),
    el('div', { class: 'cp-text' }, ...(parts.length ? parts.map((p) => (p.hit ? el(tag, { text: p.text }) : document.createTextNode(p.text))) : [el('span', { class: 'cp-note', text: '（空欄）' })])));
  // 画像を押すと大きく表示する。full は原寸の画像の並び
  function sideImages(label, refs, full, act) {
    const box = el('div', { class: 'cp-pics' });
    if (!refs.length) box.append(el('span', { class: 'cp-note', text: '（画像なし）' }));
    refs.forEach((ref, i) => {
      const img = el('img', { alt: `${label}の画像 ${i + 1}` });
      const open = el('button', { class: 'cp-pic', type: 'button', title: '押すと大きく表示します', 'aria-label': `${label}の画像 ${i + 1} を大きく表示`, onclick: () => act.zoom(full, i, label, open) }, img);
      act.image(ref).then((url) => { if (url) img.src = url; }, () => { img.alt = '画像を読み込めません'; });
      box.append(open);
    });
    return el('div', { class: 'cp-side-text' }, el('span', { text: label }), box);
  }
  function diffNode(entry, unit, act, gone) {
    const rows = window.CLMChangeRows.describe(entry.request, unit.id).filter((r) => !(gone && r.removed && gone.has(r.stepId || r.sectionId)));
    return el('div', { class: 'cp-diff' }, ...rows.map((r) => {
      const row = el('div', { class: 'cp-diff-row' }, el('span', { class: 'cp-diff-head' }, r.list && act.where ? act.where(entry, ((gone || !r.removed) && act.listIdOf(r.stepId)) || r.list) : null, r.field ? `${r.title}の${r.field}` : r.title));
      if (!r.field) return row; // 見出しだけで分かる変更（フェーズの追加・削除）
      if (r.note) row.append(el('p', { class: 'cp-note', text: r.note }));
      else if (r.images) {
        row.append(sideImages('変更前', r.images.before, r.full.before, act), sideImages('変更後', r.images.after, r.full.after, act),
          el('p', { class: 'cp-note', text: '画像を押すと、大きく表示します。' }));
      }
      else {
        const d = window.CLMChangeRows.diffText(r.before, r.after);
        row.append(sideText('変更前', d.before, 'del'), sideText('変更後', d.after, 'ins'));
      }
      return row;
    }), ...(rows.length ? [] : [el('p', { class: 'cp-note', text: '変更前と同じ内容です。' })]));
  }
  // まとめて編集した変更の名前。すべての変更が 1 つのまとまりの時は、結果の文だけで分かるため、行には出さない
  function groupNames(entry, unit) {
    const C = window.CLMChanges;
    const { units } = entry.request;
    return C.programs(units).length > 1 || units.some((u) => u.changes.some((c) => !c.program)) ? C.programs([unit]).map((p) => p.title) : [];
  }
  const LONG = 50; // 行がこの件数を超える変更の一覧は、見えている行だけを配置する
  function changeNode(entry, unit, act) {
    const undone = entry.undone.has(unit.id);
    const open = entry.openUnits.has(unit.id);
    const acts = el('div', { class: 'cp-acts' });
    if (unit.keys.length) acts.append(button(open ? '変更箇所を閉じる' : '変更箇所を表示', () => act.toggleUnit(entry, unit.id), { 'aria-expanded': String(open) }));
    const stepId = unit.stepIds.find((id) => act.hasStep(id));
    if (stepId) acts.append(button('該当手順へ移動', () => act.goStep(stepId)));
    if (unit.keys.length && !undone) acts.append(button('元に戻す', () => act.undo(entry, [unit.id])));
    if (undone) acts.append(el('span', { class: 'cp-note', text: '元に戻しました。' }));
    const failed = entry.unitErrors.get(unit.id);
    // 1 行を 1 件とする。行の数は、一番上の件数と同じ（claude-approval.js の rowsOf）。分けて戻せない変更は、1 つの枠に 2 行以上ある
    const rows = entry.result && entry.result.rows && entry.result.rows.get(unit.id);
    const texts = rows ? rows.map(window.CLMApproval.rowText) : unit.labels;
    return el('li', { class: undone ? 'is-undone' : null }, ...texts.map((t) => el('p', { class: 'cp-label-line', text: t })), ...groupNames(entry, unit).map((t) => el('p', { class: 'cp-note cp-group', text: `「${t}」としてまとめて編集` })), acts,
      failed ? el('p', { class: 'cp-errors', text: failed }) : null, open ? diffNode(entry, unit, act) : null);
  }

  // ---- 手順書点検の指摘 --------------------------------------------------------------
  function findingNode(entry, f, act) {
    const no = act.stepNo(f.stepId);
    const acts = el('div', { class: 'cp-acts' });
    if (no) acts.append(button('該当手順へ移動', () => act.goStep(f.stepId)));
    if (no && !f.asked) acts.append(button('修正を依頼', () => act.fix(entry, [f]), { 'data-claude-send': true, disabled: act.busy() }));
    if (f.asked) acts.append(el('span', { class: 'cp-note', text: '修正を依頼しました。' }));
    return el('li', null, el('p', { class: 'cp-label-line' }, no ? act.where(entry, act.listIdOf(f.stepId)) : null, no ? `手順 ${no}` : '（削除された手順）'), el('p', { text: f.problem }),
      f.fix ? el('p', { class: 'cp-note', text: `修正案: ${f.fix}` }) : null, acts);
  }
  function findingsNodes(entry, act) {
    const kids = [];
    for (const k of window.CLMReview.KINDS) {
      const list = entry.findings.filter((f) => f.kind === k.id);
      if (!list.length) continue;
      kids.push(el('p', { class: 'cp-kind', text: `${k.label}（${list.length} 件）` }), el('ul', { class: 'cp-findings' }, ...list.map((f) => findingNode(entry, f, act))));
    }
    const rest = entry.findings.filter((f) => !f.asked && act.hasStep(f.stepId));
    if (rest.length > 1) kids.push(el('div', { class: 'cp-acts' }, button('すべての修正を依頼', () => act.fix(entry, rest), { 'data-claude-send': true, disabled: act.busy() })));
    return kids;
  }

  // ---- 1 回分 -----------------------------------------------------------------------
  function reportNode(report) {
    const label = window.DXTM.claudeRevise.RESULT_LABEL;
    return el('div', { class: 'cp-revise' }, el('p', { class: 'cp-label', text: '修正指示への対応' }), report.notice ? el('p', { class: 'cp-msg', text: report.notice }) : null,
      el('ul', { class: 'cp-report' }, ...report.items.map((x) => el('li', { class: `r-${x.result}` }, el('strong', { text: `${label[x.result] || x.result}: ` }), `${x.request}${x.detail ? ` — ${x.detail}` : ''}`))));
  }
  function requestNodes(entry, act) {
    const kids = [];
    if (entry.request && entry.request.units.length) kids.push(el('ol', { class: `cp-changes${entry.request.units.length > LONG ? ' is-long' : ''}` }, ...entry.request.units.map((x) => changeNode(entry, x, act))));
    if (entry.rejected.length) kids.push(el('p', { class: 'cp-note', text: '受け付けなかった操作:' }), el('ul', { class: 'cp-rejected' }, ...entry.rejected.map((x) => el('li', { text: x }))));
    if (entry.report) kids.push(reportNode(entry.report));
    const acts = el('div', { class: 'cp-acts cp-result-actions' });
    if (act.canRegister(entry)) acts.append(button('この指示を登録', () => act.register(entry), { title: 'この指示を、指示欄の「登録した指示」のボタンにします' }));
    const rest = entry.request ? entry.request.units.filter((x) => x.keys.length && !entry.undone.has(x.id)) : [];
    if (rest.length) acts.append(button(rest.length > 1 ? 'すべて元に戻す' : '元に戻す', () => act.undo(entry, rest.map((x) => x.id))));
    for (const c of act.lists(entry.created)) acts.append(button(`「${c.title}」を開く`, () => act.open(c.id)));
    if (acts.childNodes.length) kids.push(acts);
    return kids;
  }
  // 結果の補足。利用者が知っておくこと（枠の確認、反映しなかった変更、使えない働き）
  const notesNode = (entry) => entry.notes.map((t) => el('p', { class: 'cp-note cp-extra', text: t }));
  // 対応できなかった要望のカード（結果の下に置く）
  const cannotNodes = (entry, act) => entry.cannot.map((x) => act.targeted(entry, window.CLMCards.cannot(x, { busy: act.busy(), onRequest: () => act.alternative(entry, x), wider: act.wider(entry, x), stop: act.missing(entry) })))
    .concat(entry.cannotNote ? [el('p', { class: 'cp-errors', text: entry.cannotNote })] : []);
  // entry: { title, target, files, example（手本 { id, title, unused（使わなかった理由） }）, state（busy・done）, notice, summary, elapsed, message, isError, request, undone, openUnits, unitErrors, rejected, report, created, findings,
  //   alert（一部だけを反映した理由）, missed（できなかった事と、反映していない事の文）, notes（結果の補足の文）, question（質問と回答）, card（回答を待っているカード）, cannot（対応できなかった要望）, cannotNote（記録できなかった時の文）,
  //   sentNote（選んだ文が変わったため、場所だけを送った時の文）, outside（範囲の外の変更を断った時の { text, places, asked }） } と、CLMKnowledgeView の項目
  function entryNode(entry, act) {
    const ask = el('div', { class: 'cp-ask' }, el('p', { class: 'cp-ask-text', text: entry.title }), el('p', { class: 'cp-note', text: `対象: ${entry.target}` }),
      entry.example ? el('p', { class: 'cp-note cp-example-line', text: `手本: ${entry.example.title}${entry.example.unused || ''}` }) : null,
      entry.files.length ? el('p', { class: 'cp-note', text: `添付資料: ${entry.files.join('、')}` }) : null,
      entry.sentNote ? el('p', { class: 'cp-note', text: entry.sentNote }) : null);
    const result = el('div', { class: 'cp-result', hidden: entry.state === 'busy' });
    const notice = entry.notice ? el('p', { class: 'cp-notice', text: entry.notice }) : '';
    if (!entry.outside) result.append(notice);
    else { // 何も反映しなかった時は、その理由を先頭に書く
      const { text, places, asked, first } = entry.outside;
      const wider = act.wider(entry, entry.outside);
      result.append(first ? '' : notice, el('p', { class: 'cp-msg is-error cp-outside', text }),
        el('div', { class: 'cp-acts' }, asked ? el('span', { class: 'cp-note', text: '対象を変えて依頼しました。' }) : wider && act.missing(entry) ? el('span', { class: 'cp-note', text: act.missing(entry) }) : wider ? button(wider.label, wider.run, { 'data-claude-send': true, disabled: act.busy() }) : null), ...(places ? [el('p', { class: 'cp-note', text: places })] : []), first ? notice : ''); // ボタンは、低い画面でも見えるよう、場所の一覧の前に置く
    }
    if (entry.notice && act.away(entry)) result.append(el('p', { class: 'cp-note cp-target-note', text: `対象: ${entry.target}` })); // 別の手順書を開いている時
    if (entry.message) result.append(el('p', { class: `cp-msg${entry.isError ? ' is-error' : ''}`, text: entry.message }));
    if (entry.alert) result.append(el('p', { class: 'cp-msg is-error cp-alert', text: entry.alert })); // 一覧の下に隠れないよう、結果の上に置く
    result.append(...entry.missed.map((t) => el('p', { class: 'cp-msg is-error cp-missed', text: t }))); // できなかった事は、要約より先に書く
    const rest = act.rest(entry); // 登録した指示を途中まで反映した時
    if (rest) result.append(el('div', { class: 'cp-acts' }, rest.asked ? el('span', { class: 'cp-note', text: '残りの指示を続けました。' }) : button('残りの指示を続ける', rest.run, { 'data-claude-send': true, disabled: act.busy(), title: rest.title })));
    if (entry.summary) result.append(el('p', { class: 'cp-summary', text: entry.summary }));
    result.append(...notesNode(entry));
    const elapsed = entry.elapsed ? el('p', { class: 'cp-note cp-elapsed', text: `処理時間 ${entry.elapsed}` }) : '';
    result.append(elapsed);
    result.append(...(entry.findings ? findingsNodes(entry, act) : requestNodes(entry, act)), ...act.knowledgeNodes(entry));
    return el('div', { class: 'cp-entry' }, ask, entry.question ? el('p', { class: 'cp-note cp-answer', text: window.CLMCards.answerText(entry.question) }) : null, entry.card || null, result, ...cannotNodes(entry, act));
  }

  window.CLMPanelView = { keepInside, el, injectCss, build, emptyNote, entryNode, diffNode };
})();
