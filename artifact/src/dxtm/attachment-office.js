// Word（.docx）・Excel（.xlsx・.xlsm）・PowerPoint（.pptx）の文字を取り出す（DXTM.attachmentOffice）。画面に依存しない処理。v1.4.0。
// 仕様: 共通基盤.md 20 章（添付資料）。Word は v1.2.1 の minutes-docx-text.js の処理を移した（議事録作成.md 3-3）。
// 取り出すのは文字だけで、書式・画像・グラフ・数式の式は取り出さない（数式のセルは、保存されている計算結果を取り出す）。
//
// 関数一覧
//   docxXmlToText(xml)        word/document.xml の本文。段落・表のセル・改行は改行、タブはタブ
//   extractDocx(buffer)       .docx の本文（Promise）。読めない時は例外を投げる
//   extractXlsx(buffer)       .xlsx・.xlsm のシートごとの文字（「【シート名】」の下に、行ごとにセルをタブで区切る）
//   extractPptx(buffer)       .pptx のスライドごとの文字（「【スライド 1】」の下に、段落ごとに改行）
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./attachment-zip.js"));
  else (root.DXTM = root.DXTM || {}).attachmentOffice = factory(root.DXTM.attachmentZip);
})(typeof globalThis !== "undefined" ? globalThis : this, function (zip) {
  "use strict";
  const un = zip.unescapeXml;
  const tidy = (text) => text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const numberIn = (name) => Number((/(\d+)\.xml$/.exec(name) || [0, 0])[1]);

  // 文字（w:t）、タブ（w:tab）、改行（w:br・w:cr）、段落の終わり（/w:p）を、出てきた順に文字列にする
  function docxXmlToText(xml) {
    const token = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>/g;
    let out = "";
    let m = token.exec(xml);
    while (m) {
      if (m[1] !== undefined) out += un(m[1]);
      else if (m[0].startsWith("<w:tab")) out += "\t";
      else out += "\n";
      m = token.exec(xml);
    }
    return tidy(out);
  }

  async function extractDocx(buffer) {
    const xml = await zip.readEntry(buffer, "word/document.xml");
    if (xml === null) throw new Error("word/document.xml がありません");
    return docxXmlToText(xml);
  }

  // 共有文字列。ふりがな（rPh）は取り出さない
  function sharedStrings(xml) {
    if (!xml) return [];
    return (xml.match(/<si>[\s\S]*?<\/si>/g) || []).map((si) => {
      const body = si.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
      return (body.match(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g) || []).map((t) => un(t.replace(/<[^>]+>/g, ""))).join("");
    });
  }

  function cellValue(cell, strings) {
    const type = (/\st="([^"]+)"/.exec(cell) || [])[1];
    if (type === "inlineStr") return (cell.match(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g) || []).map((t) => un(t.replace(/<[^>]+>/g, ""))).join("");
    const v = (/<v>([^<]*)<\/v>/.exec(cell) || [])[1];
    if (v === undefined) return "";
    return type === "s" ? strings[Number(v)] || "" : un(v);
  }

  function sheetText(xml, strings) {
    return (xml.match(/<row\b[\s\S]*?<\/row>/g) || []).map((row) => {
      const cells = row.match(/<c\b[^>]*\/>|<c\b[\s\S]*?<\/c>/g) || [];
      return cells.map((c) => cellValue(c, strings)).join("\t").replace(/\t+$/, "");
    }).filter((line) => line !== "").join("\n");
  }

  // ブックの並び順とシート名。読めない時は worksheets の番号の順
  async function sheetList(buffer, entries) {
    const book = await zip.readEntry(buffer, "xl/workbook.xml");
    const rels = await zip.readEntry(buffer, "xl/_rels/workbook.xml.rels");
    const target = {};
    (rels || "").replace(/<Relationship\b[^>]*>/g, (r) => {
      const id = (/\sId="([^"]+)"/.exec(r) || [])[1];
      const to = (/\sTarget="([^"]+)"/.exec(r) || [])[1];
      if (id && to) target[id] = "xl/" + to.replace(/^\/?xl\//, "").replace(/^\//, "");
      return r;
    });
    const sheets = [];
    (book || "").replace(/<sheet\b[^>]*>/g, (s) => {
      const id = (/\sr:id="([^"]+)"/.exec(s) || [])[1];
      if (id && target[id]) sheets.push({ name: un((/\sname="([^"]*)"/.exec(s) || [])[1] || ""), path: target[id] });
      return s;
    });
    if (sheets.length) return sheets;
    return entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
      .sort((a, b) => numberIn(a.name) - numberIn(b.name)).map((e, i) => ({ name: `Sheet${i + 1}`, path: e.name }));
  }

  async function extractXlsx(buffer) {
    const entries = zip.listEntries(buffer);
    if (!entries.length) throw new Error("zip 形式ではありません");
    const strings = sharedStrings(await zip.readEntry(buffer, "xl/sharedStrings.xml"));
    const parts = [];
    for (const sheet of await sheetList(buffer, entries)) {
      const xml = await zip.readEntry(buffer, sheet.path);
      if (xml !== null) parts.push(`【${sheet.name}】\n${sheetText(xml, strings)}`);
    }
    if (!parts.length) throw new Error("シートがありません");
    return tidy(parts.join("\n\n"));
  }

  function slideText(xml) {
    const token = /<a:t>([^<]*)<\/a:t>|<a:br\b[^>]*\/>|<\/a:p>/g;
    let out = "";
    let m = token.exec(xml);
    while (m) {
      out += m[1] !== undefined ? un(m[1]) : "\n";
      m = token.exec(xml);
    }
    return tidy(out);
  }

  async function extractPptx(buffer) {
    const slides = zip.listEntries(buffer).filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
      .sort((a, b) => numberIn(a.name) - numberIn(b.name));
    if (!slides.length) throw new Error("スライドがありません");
    const parts = [];
    for (const slide of slides) parts.push(`【スライド ${numberIn(slide.name)}】\n${slideText(await zip.entryText(slide))}`);
    return tidy(parts.join("\n\n"));
  }

  return { docxXmlToText, extractDocx, extractXlsx, extractPptx };
});
