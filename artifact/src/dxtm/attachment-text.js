// テキスト系のファイルと html の文字を取り出す（DXTM.attachmentText）。画面に依存しない処理。v1.4.0。
// 仕様: 共通基盤.md 20 章（添付資料）。文字コードの判定は、v1.2.1 の minutes-file-read.js の decodeText を移した（議事録作成.md 3-3）。
// html は、画面に表示される文字だけを取り出す（script・style・head の中身とタグは除き、段落・行・見出しは改行、表のセルはタブにする）。
// ブラウザと Node の試験で同じ結果にするため、DOMParser は使わない（Claude の判断）。
//
// 関数一覧
//   decodeText(buffer)   UTF-8（BOM あり・なし）か Shift_JIS で読んだ文字列。どちらでも読めない時は null
//   htmlToText(html)     html の文字列から、画面に表示される文字を取り出す
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else (root.DXTM = root.DXTM || {}).attachmentText = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const NAMED = { nbsp: " ", lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'", copy: "©", reg: "®", yen: "¥", hellip: "…", mdash: "—", ndash: "–", times: "×" };

  function decodeText(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const body = bom ? bytes.subarray(3) : bytes;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch (e) {
      // UTF-8 として読めない時は Shift_JIS で読む（Windows のメモ帳の ANSI や Excel で保存したファイル）
    }
    try {
      return new TextDecoder("shift_jis", { fatal: true }).decode(body);
    } catch (e) {
      return null;
    }
  }

  const unescapeHtml = (s) => s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (all, key) => {
    if (key[0] !== "#") return NAMED[key] === undefined ? all : NAMED[key];
    const code = key[1] === "x" || key[1] === "X" ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

  function htmlToText(html) {
    const body = String(html || "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style|head|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<br\b[^>]*>/gi, "\n")
      .replace(/<\/(td|th)\s*>/gi, "\t")
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre|dt|dd|table|ul|ol)\s*>/gi, "\n")
      .replace(/<[^>]+>/g, "");
    return unescapeHtml(body)
      .replace(/\r\n?/g, "\n")
      .split("\n").map((line) => line.replace(/[ \t ]+$/g, "").replace(/^[  ]+/g, "").replace(/ {2,}/g, " "))
      .join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  return { decodeText, htmlToText };
});
