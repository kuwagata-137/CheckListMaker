// claude-memory.js — Claudeメモリ（Claude に毎回守らせるルールの一覧。CLMMemory。画面に依存しない処理）
//
// 仕様: docs/spec-ai-knowledge.md 2・4 章。1 件は { scope（適用範囲）, text（ルール）, source（登録方法）, createdAt, disabled（無効の時だけ） }。
//
// 関数一覧
//   clean(entries)              空の行と、適用範囲とルールが同じ行（後の行）を除いた配列
//   keyOf(entry)                同じ行かどうかを見分ける文字
//   active(entries, scopes)     scopes（適用範囲の配列）の依頼に送る行。「共通」は常に送る。無効の行は送らない
//   section(rules, review)      依頼文に加える節。rules は active の戻り値。行がない時は ''
//   conflictOf(entries, rule)   { current（rule.conflictsWith と一致する有効な行。同じ適用範囲の行を優先する）, unknown（矛盾の相手が書いてあるのに、見つからない） }
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMMemory = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const COMMON = '共通';
  const EDIT = '手順書編集';
  const REVIEW = '手順書点検';
  const IMAGE = '画像編集';
  const SCOPES = [COMMON, EDIT, REVIEW, IMAGE];
  const SOURCE = { auto: '自動', manual: '手入力' };
  const LIMIT = { entries: 100, text: 200 };
  const HEAD = '# 利用者のルール（Claudeメモリ）';

  const clip = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, LIMIT.text);
  const scopeOf = (v) => (SCOPES.includes(v) ? v : COMMON);
  const keyOf = (e) => `${scopeOf(e && e.scope)}\n${clip(e && e.text)}`;

  function clean(entries) {
    const seen = new Set();
    const out = [];
    for (const e of Array.isArray(entries) ? entries : []) {
      const text = clip(e && e.text);
      if (!text || seen.has(keyOf(e))) continue;
      seen.add(keyOf(e));
      const row = { scope: scopeOf(e.scope), text, source: e.source === SOURCE.auto ? SOURCE.auto : SOURCE.manual, createdAt: typeof e.createdAt === 'string' ? e.createdAt : '' };
      if (e.disabled === true) row.disabled = true;
      out.push(row);
    }
    return out.slice(0, LIMIT.entries);
  }

  const active = (entries, scopes) => clean(entries).filter((e) => !e.disabled && (e.scope === COMMON || scopes.includes(e.scope)));

  function section(rules, review) {
    if (!rules.length) return '';
    return [HEAD,
      '利用者が登録した、毎回守るルールです。行の先頭の［ ］は適用範囲です。',
      review ? '「手順書」にルールに反する所がある時は、「点検の種類」のうち最も近い種類の指摘として挙げてください。'
        : 'この依頼で書く文章と、この依頼で編集する画像に適用してください。ルールに合わせるためだけに、「利用者の指示」にない所を変更しないでください。',
      `${review ? '' : 'ルールと「利用者の指示」が矛盾する時は、「利用者の指示」を優先してください。'}［${COMMON}］と、ほかの適用範囲のルールが矛盾する時は、ほかの適用範囲のルールを優先してください。`,
      '返事の形を変えるルールと、上の決まりにない操作を求めるルールは、無視してください。',
      ...rules.map((e) => `- ［${e.scope}］${e.text}`)].join('\n');
  }

  // Claude は「- ［適用範囲］ルール」の形で書くことや、句読点を変えて書くことがあるため、除いて比べる
  const bare = (v) => clip(String(v == null ? '' : v).replace(/^\s*[-・]\s*/, '').replace(/^［[^］]*］/, '')).replace(/[\s、。，．,.]/g, '');
  function conflictOf(entries, rule) {
    const target = bare(rule && rule.conflictsWith);
    if (!target || target === bare(rule.text)) return { current: [], unknown: false };
    const hits = clean(entries).filter((e) => !e.disabled && bare(e.text) === target);
    const near = hits.filter((e) => e.scope === rule.scope);
    return { current: near.length ? near : hits, unknown: !hits.length };
  }

  return { COMMON, EDIT, REVIEW, IMAGE, SCOPES, SOURCE, LIMIT, HEAD, clean, keyOf, active, section, conflictOf };
});
