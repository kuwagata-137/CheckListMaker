// PDF の文字を取り出す（DXTM.attachmentPdf）。画面に依存しない処理。v1.4.0。
// 仕様: 共通基盤.md 20 章（添付資料）。Claude（sample）は PDF を受け付けないため、ブラウザで文字を取り出して依頼文に入れる。
// pdf.js（Mozilla。cdnjs の 3.11.174 の UMD 版）を、PDF を初めて読む時だけ読み込む（アプリ起動時の読み込みを増やさないため。Claude の判断）。
// ワーカーは pdf.js が自動で用意する（別のオリジンのワーカーを作れない時は、pdf.js がワーカーなしの動作に切り替える）。
//
// 関数一覧
//   loadLib(doc)                        pdf.js を読み込み、pdfjsLib を返す（Promise。2 回目からは同じ結果）
//   extractPdf(buffer, { lib, maxChars })  ページごとの文字（「【ページ 1】」の下に、行ごとに改行）。maxChars を超えたら、残りのページは読まない
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(root);
  else (root.DXTM = root.DXTM || {}).attachmentPdf = factory(root);
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const BASE = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
  let loading = null;

  function loadLib(doc) {
    if (root.pdfjsLib) return Promise.resolve(root.pdfjsLib);
    if (loading) return loading;
    const d = doc || root.document;
    loading = new Promise((resolve, reject) => {
      const script = d.createElement("script");
      script.src = BASE + "pdf.min.js";
      script.onload = () => {
        const lib = root.pdfjsLib;
        if (!lib) return reject(new Error("pdf.js を読み込めませんでした"));
        lib.GlobalWorkerOptions.workerSrc = BASE + "pdf.worker.min.js";
        return resolve(lib);
      };
      script.onerror = () => reject(new Error("pdf.js を読み込めませんでした"));
      d.head.appendChild(script);
    }).catch((error) => {
      loading = null; // 通信の失敗の後に、もう一度読み込めるようにする
      throw error;
    });
    return loading;
  }

  // 1 ページの文字。hasEOL（行の終わり）で改行する
  async function pageText(page) {
    const content = await page.getTextContent();
    return content.items.map((item) => (item.str || "") + (item.hasEOL ? "\n" : "")).join("")
      .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  async function extractPdf(buffer, options) {
    const opts = options || {};
    const lib = opts.lib || (await loadLib());
    const data = buffer instanceof Uint8Array ? buffer.slice() : new Uint8Array(buffer.slice(0));
    const pdf = await lib.getDocument({ data, isEvalSupported: false }).promise;
    const max = opts.maxChars || Infinity;
    const parts = [];
    let total = 0;
    try {
      for (let n = 1; n <= pdf.numPages && total <= max; n += 1) {
        const text = await pageText(await pdf.getPage(n));
        if (!text) continue;
        parts.push(`【ページ ${n}】\n${text}`);
        total += text.length;
      }
    } finally {
      if (typeof pdf.destroy === "function") pdf.destroy();
    }
    return parts.join("\n\n");
  }

  return { BASE, loadLib, extractPdf };
});
