// 添付資料の読み込み（DXTM.attachmentReader）。画面に依存しない処理。v1.4.0。
// 仕様: 共通基盤.md 20 章（添付資料）。議事録作成と、［Claudeに指示する］の 3 つの窓で共通に使う。
// 拡張子で種類を決め、文字を取り出す。画像は文字を取り出さず、Claude（sample）が画像を受け付ける時だけ画像として送る。
// 上限（Claude の判断。依頼文が大きすぎて送れない〔prompt_too_large〕ことを避けるため）は LIMITS。
//
// 関数一覧
//   kindOf(file)                 "text"・"html"・"docx"・"xlsx"・"pptx"・"pdf"・"image"・"legacy"（.doc・.xls・.ppt）。読めない種類は null
//   readAttachment(file, ctx)          添付資料 1 件 { name, size, file, kind, text, image, truncated } か { name, size, file, error }（Promise）
//   addFiles(list, files, ctx)   今の一覧に files を加えた { list, errors }（Promise）。ctx = { imageLimits（sample.limits().images か null）, readers }
//   sizeText(bytes)              大きさの表示（1.2 MB・380 KB）
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./attachment-text.js"), require("./attachment-office.js"), require("./attachment-pdf.js"));
  } else {
    const d = root.DXTM;
    d.attachmentReader = factory(d.attachmentText, d.attachmentOffice, d.attachmentPdf);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (textLib, office, pdfLib) {
  "use strict";
  const LIMITS = Object.freeze({ maxFiles: 10, maxBytes: 20 * 1024 * 1024, maxCharsPerFile: 20000, maxCharsTotal: 60000 });
  const EXT = {
    txt: "text", md: "text", markdown: "text", csv: "text", tsv: "text", json: "text", xml: "text", log: "text",
    html: "html", htm: "html", docx: "docx", xlsx: "xlsx", xlsm: "xlsx", pptx: "pptx", pdf: "pdf",
    png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", doc: "legacy", xls: "legacy", ppt: "legacy",
  };
  const ACCEPT = Object.keys(EXT).filter((e) => EXT[e] !== "legacy").map((e) => `.${e}`).join(",");
  const TEXT = Object.freeze({
    type: "この形式は読み込めません。読み込める形式は、テキスト（.txt・.md・.csv など）、html、Word（.docx）、Excel（.xlsx）、PowerPoint（.pptx）、PDF、画像です。",
    legacy: "古い形式（.doc・.xls・.ppt）は読み込めません。Word・Excel・PowerPoint で開き、新しい形式（.docx・.xlsx・.pptx）で保存し直してください。",
    tooLarge: `大きすぎるため読み込めません（1 ファイル ${LIMITS.maxBytes / 1024 / 1024} MB まで）。`,
    inflateLimit: "ファイルの中身が大きすぎるため読み込めません。",
    tooMany: `添付資料は ${LIMITS.maxFiles} ファイルまでです。`,
    same: "同じファイルを添付済みです。",
    noText: "文字を読み取れませんでした（画像だけの PDF などは、文字を読み取れません）。",
    readError: "ファイルを読み込めませんでした。ファイルが壊れていないか、パスワードが設定されていないか確認してください。",
    imageOff: "この画面では画像を送れません。",
    imageType: "この形式の画像は送れません。",
    imageMany: "添付できる画像の上限に達しました。",
  });

  function kindOf(file) {
    const ext = /\.([^.\\/]+)$/.exec(String((file && file.name) || ""));
    return ext ? EXT[ext[1].toLowerCase()] || null : null;
  }

  const sizeText = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

  // 種類ごとの文字の取り出し。readers で差し替えられる（試験用）
  const DEFAULT_READERS = {
    text: async (buf) => textLib.decodeText(buf),
    html: async (buf) => { const t = textLib.decodeText(buf); return t === null ? null : textLib.htmlToText(t); },
    docx: (buf) => office.extractDocx(buf),
    xlsx: (buf) => office.extractXlsx(buf),
    pptx: (buf) => office.extractPptx(buf),
    pdf: (buf) => pdfLib.extractPdf(buf, { maxChars: LIMITS.maxCharsPerFile }),
  };

  function checkImage(file, imageLimits) {
    if (!imageLimits) return TEXT.imageOff;
    if (!imageLimits.mediaTypes.includes(file.type)) return TEXT.imageType;
    if (imageLimits.maxInputBytes && file.size > imageLimits.maxInputBytes) return TEXT.tooLarge;
    return null;
  }

  async function readAttachment(file, ctx) {
    const c = ctx || {};
    // file は、議事録の保存で関連資料に登録する時に使う（議事録作成.md 3-15）
    const base = { name: String(file.name || ""), size: Number(file.size) || 0, file };
    const kind = kindOf(file);
    if (!kind) return { ...base, error: TEXT.type };
    if (kind === "legacy") return { ...base, error: TEXT.legacy };
    if (base.size > LIMITS.maxBytes) return { ...base, error: TEXT.tooLarge };
    if (kind === "image") {
      const error = checkImage(file, c.imageLimits);
      return error ? { ...base, error } : { ...base, kind, image: file };
    }
    let text;
    try {
      text = await (c.readers || DEFAULT_READERS)[kind](await file.arrayBuffer());
    } catch (e) {
      return { ...base, error: e && e.code === "inflateLimit" ? TEXT.inflateLimit : TEXT.readError };
    }
    if (text === null || text === undefined) return { ...base, error: TEXT.readError };
    const body = String(text).trim();
    if (!body) return { ...base, error: TEXT.noText };
    const truncated = body.length > LIMITS.maxCharsPerFile;
    return { ...base, kind, text: truncated ? body.slice(0, LIMITS.maxCharsPerFile) : body, truncated };
  }

  // files を 1 件ずつ読み、上限・重複・画像の枚数を確かめて一覧に加える。読めなかったファイルは errors に「ファイル名: 理由」で入れる
  async function addFiles(list, files, ctx) {
    const next = (list || []).slice();
    const errors = [];
    const c = ctx || {};
    for (const file of Array.prototype.slice.call(files || [])) {
      const name = String(file.name || "");
      if (next.length >= LIMITS.maxFiles) { errors.push(`${name}: ${TEXT.tooMany}`); continue; }
      if (next.some((a) => a.name === name && a.size === file.size)) { errors.push(`${name}: ${TEXT.same}`); continue; }
      const images = next.filter((a) => a.image).length;
      if (kindOf(file) === "image" && c.imageLimits && images >= c.imageLimits.maxCount) { errors.push(`${name}: ${TEXT.imageMany}`); continue; }
      const item = await readAttachment(file, c);
      if (item.error) errors.push(`${name}: ${item.error}`);
      else next.push(item);
    }
    return { list: next, errors };
  }

  return { LIMITS, ACCEPT, TEXT, kindOf, readAttachment, addFiles, sizeText };
});
