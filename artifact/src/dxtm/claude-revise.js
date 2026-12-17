// 修正指示（AI が作成した案に、Claude 経由で修正を指示する。DXTM.claudeRevise）。v1.5.0。画面に依存しない処理。
// 仕様: 共通基盤.md 23 章。前回の依頼文、前回の案（Claude の返事の JSON か、利用者が直した後の案）、修正指示文を Claude に送り、
// 同じ形の JSON で修正後の案の全体を返させる。修正指示文は、名寄せ辞書で置き換えてから渡す（呼ぶ側で DXTM.nameDictionary.applyText）。
// v1.6.0（共通基盤.md 23-4）: 返事の項目 reviseReport で、修正指示への対応結果（対応済み・一部対応・対応不可と理由）を返させる。
// 返事に対応結果がない時、案に変更がない時、エラーの時も、対応結果を必ず作り、区画「修正指示」に表示する（共通\revise-box.js の props.report）。
//
// 関数一覧
//   checkInstruction(text)                 修正指示文の誤り（空）の表示文。誤りがない時は ""
//   revisePrompt(basePrompt, previous, instruction, rejected)  修正の依頼文。rejected は、前回アプリが受け付けなかった項目と理由（文字の配列。省略可）
//   sameContent(a, b)                      2 つの案の内容が同じか（reviseReport と nameFixes は比べない。キーの順番は関係しない）
//   reportOf({ instruction, answer, changed, error, rejected })  画面に表示する対応結果 { instruction, items: [{ request, result, detail }], notice, rejected }
//     answer は Claude の返事（ない時は省略）、changed は案が変わったか（分からない時は省略）、error は処理を止めた理由の表示文（ない時は省略）、
//     rejected は、今回アプリが受け付けなかった項目と理由（文字の配列）。error がある時は、Claude が対応済みと答えた項目も対応不可にする
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else (root.DXTM = root.DXTM || {}).claudeRevise = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  // CheckListMaker の転記では、修正指示の字数と対応結果の件数・字数の上限をなくした（CheckListMaker の仕様 12.8）
  const MAX = Infinity;
  const LIMIT = Object.freeze({ items: Infinity, request: Infinity, detail: Infinity });
  const RESULT_LABEL = Object.freeze({ done: "対応済み", partial: "一部対応", none: "対応不可", unknown: "内容確認" });
  const TEXT = Object.freeze({
    empty: "修正指示を入力してください。",
    noPlan: "修正する案がありません。",
    noChange: "案の内容に変更はありませんでした。",
    noReason: "Claude の返事に変更がなく、理由の説明もありませんでした。直す箇所と直した後の内容を具体的に書いて、もう一度指示してください。",
    noReport: "案を変更しました。Claude の返事に対応内容の説明がないため、変更後の内容を確認してください。",
  });
  const REPORT_RULE = [
    "返事の JSON には、上の依頼の形に加えて、項目 reviseReport を必ず入れてください。修正指示に含まれる指示を 1 件ずつ分け、対応結果を書く配列です。",
    '"reviseReport":[{"request":"指示の要約","result":"done","detail":"どの項目をどう変更したか"}]',
    "result は、指示どおりに変更した時は done、一部だけ変更した時は partial、変更できなかった時は none にしてください。partial と none の時は、detail に理由を書いてください。"
      + "上の依頼の決まりや返事の形では表せない指示は、変更したことにせず none にして、理由を書いてください。",
  ];

  function checkInstruction(text) {
    const t = String(text || "").trim();
    if (!t) return TEXT.empty;
    return "";
  }

  const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const without = (v, keys) => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !keys.includes(k))) : v);

  function revisePrompt(basePrompt, previous, instruction, rejected) {
    const plan = without(previous == null ? null : previous, ["reviseReport"]);
    const past = (rejected || []).length
      ? ["前回の案のうち、アプリが受け付けなかった項目と理由:", ...rejected.map((r) => `- ${r}`)] : [];
    return [String(basePrompt || ""), "", "# 修正指示",
      "上の依頼で、あなたは次の「前回の案」を返しました（利用者が直した箇所を含むことがあります）。利用者は、この案に修正を指示しました。",
      "前回の案を修正指示どおりに直し、上の依頼と同じ形の JSON で、修正後の案の全体を返してください。修正指示にない箇所は変更しないでください。",
      "修正指示と上の依頼の決まりが矛盾する時は、返事の形の範囲で、修正指示を優先してください。",
      ...REPORT_RULE,
      "前回の案:", JSON.stringify(plan, null, 1), ...past,
      "修正指示:", String(instruction || "").trim()].join("\n");
  }

  const sorted = (v) => (Array.isArray(v) ? v.map(sorted)
    : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  const plain = (v) => JSON.stringify(sorted(without(v == null ? null : v, ["reviseReport", "nameFixes"])));
  const sameContent = (a, b) => plain(a) === plain(b);

  const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

  function itemsOf(answer) {
    const list = isObject(answer) && Array.isArray(answer.reviseReport) ? answer.reviseReport : [];
    return list.map((x) => ({ request: str(x && x.request, LIMIT.request), result: ["done", "partial", "none"].includes(x && x.result) ? x.result : "unknown",
      detail: str(x && x.detail, LIMIT.detail) })).filter((x) => x.request || x.detail).slice(0, LIMIT.items);
  }

  function reportOf({ instruction, answer, changed, error, rejected }) {
    const text = String(instruction || "").trim();
    const items = itemsOf(answer);
    const report = { instruction: text, items, notice: "", rejected: rejected || [] };
    const only = (result, detail) => [{ request: text.slice(0, LIMIT.request), result, detail }];
    if (error) {
      const failed = items.map((x) => (x.result === "done" || x.result === "unknown" ? Object.assign({}, x, { result: "none" }) : x));
      return Object.assign(report, { notice: error, items: failed.length ? failed : only("none", error) });
    }
    if (changed === false) return Object.assign(report, items.length ? { notice: TEXT.noChange } : { items: only("none", TEXT.noReason) });
    return items.length ? report : Object.assign(report, { items: only("unknown", TEXT.noReport) });
  }

  return { MAX, TEXT, RESULT_LABEL, checkInstruction, revisePrompt, sameContent, reportOf };
});
