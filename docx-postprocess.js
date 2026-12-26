// docx-postprocess — Word(.docx)出力をモダンな手順書デザインに整える後処理。
//
// html-to-docx が生成した docx(zip Buffer) を受け取り、以下を書き換えて返す:
//   (a) styles.xml  : Heading2/Heading4 を「アクセント色の見出し＋細ハイライン」に差し替え。
//                     docDefaults の本文フォント(eastAsia)も游ゴシックに固定。
//   (b) document.xml: レンダラーのマーカー段落を「表題」「目次(TOCフィールド)」の OOXML に置換。
//                     所要時間の右詰め用マーカー @@DXTAB@@ を右タブ(w:tab)に変換。
//                     見出し段落に直接付く行間指定も除去。
//                     注意（@@DXCAUTION@@ で始まる段落）に枠と地の色を付け、見出し「⚠ 注意」を入れる。
//   (c) footer1.xml : 「ページ / 本文ページ数」(PAGE / SECTIONPAGES) の細罫線付き中央フッターに差し替え。
//                     表紙・目次はセクション1（フッター無し＝番号なし）、本文はセクション2で1から採番。
//   (d) settings.xml: 開いたときに目次等のフィールド更新を促す updateFields を挿入。
//
// 配色は表紙(カバー)の差し色に連動する（meta.accent）。表紙が無い場合も既定色でモダン様式にする。
// Electron に依存しない素の Node モジュール（検証スクリプトからも同じ実装を require できる）。
'use strict';

const EA = '游ゴシック'; // 和文フォント（本文・見出し共通）
const RIGHT_TAB = 9070; // twips ≒ 本文幅160mm。所要時間を行末に右詰めするタブ位置

// 差し色を 6桁HEX（#なし・大文字）に正規化。3桁は展開、8桁(alpha付き)は先頭6桁。
function normalizeHex(v, fallback) {
  let s = String(v || '').replace('#', '').trim();
  if (/^[0-9a-fA-F]{3}$/.test(s)) s = s.split('').map((c) => c + c).join('');
  if (/^[0-9a-fA-F]{6,8}$/.test(s)) return s.slice(0, 6).toUpperCase();
  return fallback;
}
// 差し色を白と混ぜて薄くする（tint=白の割合 0..1）。細罫線などに使う。
function lighten(hex, tint) {
  const n = parseInt(hex, 16);
  const mix = (c) => Math.round(c + (255 - c) * tint);
  return [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map((c) => c.toString(16).padStart(2, '0')).join('').toUpperCase();
}

// ── 注入する OOXML 断片（accent 依存のため関数）─────────────────
// 注意: pPr の子要素は OOXML スキーマ順（keepNext → pBdr → shd → tabs → spacing →
// ind → jc → outlineLvl → rPr）を厳守すること。順序が崩れると Word が「修復」を要求する。

// 見出し1 → セクション見出し（h2 / Heading2）。
// アクセント色・太字13pt・下側にアクセント色の細ライン。右タブで所要時間を右詰め。
const STYLE_HEADING2 = (accent) =>
`<w:style w:type="paragraph" w:styleId="Heading2">
  <w:name w:val="heading 2" />
  <w:basedOn w:val="Normal" />
  <w:next w:val="Normal" />
  <w:uiPriority w:val="9" />
  <w:unhideWhenUsed />
  <w:qFormat />
  <w:pPr>
    <w:keepNext />
    <w:pBdr>
      <w:bottom w:val="single" w:sz="12" w:space="6" w:color="${accent}" />
    </w:pBdr>
    <w:tabs><w:tab w:val="right" w:pos="${RIGHT_TAB}" /></w:tabs>
    <w:spacing w:before="360" w:after="140" w:line="240" w:lineRule="auto" />
    <w:outlineLvl w:val="0" />
  </w:pPr>
  <w:rPr>
    <w:rFonts w:eastAsia="${EA}" />
    <w:b />
    <w:color w:val="${accent}" />
    <w:sz w:val="26" />
    <w:szCs w:val="26" />
  </w:rPr>
</w:style>`;

// 見出し4 → 手順名（h4 / Heading4）。アプリの編集画面の「手順カード」に寄せる:
// 薄い塗り(F3F6FA)＋左のアクセント太帯＋周囲の細罫のカード。太字11pt、右タブで所要時間を右詰め。
// 行頭の番号は @@DXNUM@@N@@DXNE@@ マーカーを後処理でアクセント色のバッジ run に変換する。
// pPr の子要素は OOXML スキーマ順（keepNext → pBdr → shd → tabs → spacing → ind → outlineLvl → rPr）。
const STYLE_HEADING4 = (accent) =>
`<w:style w:type="paragraph" w:styleId="Heading4">
  <w:name w:val="heading 4" />
  <w:basedOn w:val="Normal" />
  <w:next w:val="Normal" />
  <w:uiPriority w:val="9" />
  <w:unhideWhenUsed />
  <w:qFormat />
  <w:pPr>
    <w:keepNext />
    <w:pBdr>
      <w:top w:val="single" w:sz="4" w:space="6" w:color="E2E8F1" />
      <w:left w:val="single" w:sz="18" w:space="8" w:color="${accent}" />
      <w:bottom w:val="single" w:sz="4" w:space="6" w:color="E2E8F1" />
      <w:right w:val="single" w:sz="4" w:space="6" w:color="E2E8F1" />
    </w:pBdr>
    <w:shd w:val="clear" w:color="auto" w:fill="F3F6FA" />
    <w:tabs><w:tab w:val="right" w:pos="${RIGHT_TAB}" /></w:tabs>
    <w:spacing w:before="180" w:after="60" w:line="264" w:lineRule="auto" />
    <w:outlineLvl w:val="3" />
  </w:pPr>
  <w:rPr>
    <w:rFonts w:eastAsia="${EA}" />
    <w:b />
    <w:sz w:val="22" />
    <w:szCs w:val="22" />
  </w:rPr>
</w:style>`;

// 手順カード行頭の番号バッジ。@@DXNUM@@N@@DXNE@@ をアクセント色地・白抜き太字の run（数字）
// ＋区切りの小スペース run に変換する。直前の run の <w:t> を閉じ、末尾で手順名用の
// <w:t> を開いたままにして、続く手順名テキスト（＋@@DXTAB@@）が同段落に流れるようにする。
const numBadgeReplacement = (accent) =>
  `</w:t></w:r>` +
  `<w:r><w:rPr><w:rFonts w:eastAsia="${EA}" /><w:b /><w:color w:val="FFFFFF" />` +
  `<w:sz w:val="22" /><w:szCs w:val="22" />` +
  `<w:shd w:val="clear" w:color="auto" w:fill="${accent}" /></w:rPr>` +
  `<w:t xml:space="preserve"> $1 </w:t></w:r>` +
  `<w:r><w:rPr><w:rFonts w:eastAsia="${EA}" /><w:b /><w:sz w:val="22" /><w:szCs w:val="22" /></w:rPr>` +
  `<w:t xml:space="preserve">  </w:t></w:r>` +
  `<w:r><w:rPr><w:rFonts w:eastAsia="${EA}" /><w:b /><w:sz w:val="22" /><w:szCs w:val="22" /></w:rPr>` +
  `<w:t xml:space="preserve">`;

// 表題段落（表紙が無効なときのみ document.xml に出る）。箱・灰色地は廃し、
// 大きめ20pt・中央・下にアクセント色の細ライン。titleXml はXMLエスケープ済みで渡すこと。
const titleParagraphXml = (accent, titleXml) =>
`<w:p>
  <w:pPr>
    <w:pBdr>
      <w:bottom w:val="single" w:sz="12" w:space="10" w:color="${accent}" />
    </w:pBdr>
    <w:spacing w:before="360" w:after="360" w:line="520" w:lineRule="auto" />
    <w:jc w:val="center" />
    <w:rPr><w:rFonts w:eastAsia="${EA}" /><w:b /><w:sz w:val="40" /><w:szCs w:val="40" /></w:rPr>
  </w:pPr>
  <w:r>
    <w:rPr><w:rFonts w:eastAsia="${EA}" /><w:b /><w:sz w:val="40" /><w:szCs w:val="40" /></w:rPr>
    <w:t xml:space="preserve">${titleXml}</w:t>
  </w:r>
</w:p>`;

// 手順の「注意」（v1.3.0。docs/spec-category-caution.md）。レンダラーは「@@DXCAUTION@@ ＋改行＋文章」の段落で渡す。
// 白黒の印刷でも分かるように、色のほかに枠と「⚠ 注意」の文字を付ける。前の手順名と同じページに置く。
// ⚠ は游ゴシックにないため、文字の形があるフォントを指定する
const CAUTION_PPR =
  `<w:pPr><w:keepLines /><w:pBdr>` +
  `<w:top w:val="single" w:sz="8" w:space="4" w:color="B45309" /><w:left w:val="single" w:sz="48" w:space="8" w:color="B45309" />` +
  `<w:bottom w:val="single" w:sz="8" w:space="4" w:color="B45309" /><w:right w:val="single" w:sz="8" w:space="4" w:color="B45309" /></w:pBdr>` +
  `<w:shd w:val="clear" w:color="auto" w:fill="FFF7E6" /><w:spacing w:before="140" w:after="140" w:line="264" w:lineRule="auto" />` +
  `<w:ind w:left="340" w:right="170" /></w:pPr>`;
const cautionRpr = (color, size, font) => {
  const f = font ? ` w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"` : '';
  return `<w:rPr><w:rFonts${f} w:eastAsia="${font || EA}" /><w:b /><w:color w:val="${color}" /><w:sz w:val="${size}" /><w:szCs w:val="${size}" /></w:rPr>`;
};
const CAUTION_MARK = `<w:r>${cautionRpr('8A3F04', 19, 'Segoe UI Symbol')}<w:t>\u26A0</w:t></w:r>` +
  `<w:r>${cautionRpr('8A3F04', 19)}<w:t xml:space="preserve"> 注意</w:t></w:r>`;
function styleCautions(doc) {
  return doc.replace(
    /<w:p>\s*<w:pPr>(?:(?!<\/w:p>)[\s\S])*?<\/w:pPr>\s*<w:r>\s*<w:rPr\s*\/>\s*<w:t[^>]*>@@DXCAUTION@@<\/w:t>\s*<\/w:r>([\s\S]*?)<\/w:p>/g,
    (_, runs) => `<w:p>${CAUTION_PPR}${CAUTION_MARK}${runs.replace(/<w:rPr\s*\/>/g, () => cautionRpr('4A2A04', 21))}</w:p>`
  );
}

// 「目次」ラベル（アクセント色＋細ライン）＋TOC複合フィールド。w:dirty と settings.xml の
// updateFields の二段構えで、Word で開いたときにフィールド更新（ページ番号付き目次）を促す。
const TOC_XML = (accent) =>
`<w:p>
  <w:pPr>
    <w:pBdr><w:bottom w:val="single" w:sz="8" w:space="6" w:color="${accent}" /></w:pBdr>
    <w:spacing w:before="120" w:after="160" />
    <w:rPr><w:rFonts w:eastAsia="${EA}" /><w:b /><w:color w:val="${accent}" /><w:sz w:val="26" /><w:szCs w:val="26" /></w:rPr>
  </w:pPr>
  <w:r>
    <w:rPr><w:rFonts w:eastAsia="${EA}" /><w:b /><w:color w:val="${accent}" /><w:sz w:val="26" /><w:szCs w:val="26" /></w:rPr>
    <w:t>目次</w:t>
  </w:r>
</w:p>
<w:p>
  <w:r><w:fldChar w:fldCharType="begin" w:dirty="true" /></w:r>
  <w:r><w:instrText xml:space="preserve"> TOC \\o "1-4" \\h \\z \\u </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate" /></w:r>
  <w:r><w:t>（目次はここに表示されます。Word で開き、フィールドの更新を許可するか F9 で生成されます）</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="end" /></w:r>
</w:p>`;

// フッター全体（「ページ / 総ページ」中央寄せ・9pt灰色・上にアクセント淡色の細罫）。
// html-to-docx の footer1.xml は変則的な名前空間かつ PAGE のみのため丸ごと置換する。
const FOOTER_XML = (accent) => {
  const rpr = `<w:rPr><w:rFonts w:eastAsia="${EA}" /><w:color w:val="808080" /><w:sz w:val="18" /><w:szCs w:val="18" /></w:rPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:p>
    <w:pPr>
      <w:pBdr><w:top w:val="single" w:sz="4" w:space="6" w:color="${lighten(accent, 0.55)}" /></w:pBdr>
      <w:jc w:val="center" />
      ${rpr}
    </w:pPr>
    <w:r>${rpr}<w:fldChar w:fldCharType="begin" /></w:r>
    <w:r>${rpr}<w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
    <w:r>${rpr}<w:fldChar w:fldCharType="end" /></w:r>
    <w:r>${rpr}<w:t xml:space="preserve"> / </w:t></w:r>
    <w:r>${rpr}<w:fldChar w:fldCharType="begin" /></w:r>
    <w:r>${rpr}<w:instrText xml:space="preserve"> SECTIONPAGES </w:instrText></w:r>
    <w:r>${rpr}<w:fldChar w:fldCharType="end" /></w:r>
  </w:p>
</w:ftr>`;
};

// docDefaults（本文既定）の和文フォントを游ゴシックに固定する。html-to-docx は font 指定を
// ascii/hAnsi 中心に置くため、CJK 用の eastAsia を明示して文書全体を游ゴシックに統一する。
function setDocDefaultEastAsia(styles, font) {
  const re = /(<w:docDefaults>[\s\S]*?<w:rPrDefault>\s*<w:rPr>[\s\S]*?)<w:rFonts([^>]*?)\/>/;
  if (re.test(styles)) {
    return styles.replace(re, (all, pre, attrs) => {
      const a = attrs.replace(/\s*w:eastAsia="[^"]*"/g, '');
      return pre + '<w:rFonts' + a + ' w:eastAsia="' + font + '"/>';
    });
  }
  // rPrDefault に rFonts が無い場合は差し込む
  return styles.replace(
    /(<w:rPrDefault>\s*<w:rPr>)/,
    '$1<w:rFonts w:eastAsia="' + font + '"/>'
  );
}

// ── 後処理本体 ───────────────────────────────────────────────
// meta = { isTemplate, markerTitle, markerToc, accent }（レンダラー renderDocxView が生成。
// マーカーは「@@DX…@@」形式の英数字トークンで、正規表現エスケープ不要な文字種に限る）。
// meta 無し（旧レンダラー等）でも styles/footer/settings の共通処理だけは行う。
async function postProcessDocx(buffer, meta) {
  const JSZip = require('jszip');
  const m = meta || {};
  const accent = normalizeHex(m.accent, '3B6EA5');
  const zip = await JSZip.loadAsync(buffer);

  // (a) styles.xml: 見出しをモダン様式に、本文フォントを游ゴシックに
  let styles = await zip.file('word/styles.xml').async('string');
  const replaceStyle = (xml, styleId, replacement) => {
    const re = new RegExp('<w:style w:type="paragraph" w:styleId="' + styleId + '">[\\s\\S]*?</w:style>');
    if (!re.test(xml)) throw new Error('docx後処理: スタイル定義が見つかりません: ' + styleId);
    return xml.replace(re, replacement);
  };
  styles = replaceStyle(styles, 'Heading2', STYLE_HEADING2(accent));
  styles = replaceStyle(styles, 'Heading4', STYLE_HEADING4(accent));
  styles = setDocDefaultEastAsia(styles, EA);
  zip.file('word/styles.xml', styles);

  // (b) document.xml
  let doc = await zip.file('word/document.xml').async('string');
  // html-to-docx は見出し段落の pPr に <w:spacing w:lineRule="auto"/> を直接付けるため、
  // スタイル側の行間・段前後が効くようこれを除去する。
  doc = doc.replace(
    /(<w:pStyle w:val="Heading[1-6]"\s*\/>)\s*<w:spacing w:lineRule="auto"\s*\/>/g,
    '$1'
  );
  // マーカー段落 → OOXML 置換。見つからない場合はトークン文字列だけ除去（フェイルソフト）。
  const paragraphWithMarker = (marker) =>
    new RegExp('<w:p>(?:(?!<w:p>)[\\s\\S])*?' + marker + '[\\s\\S]*?</w:p>');
  if (m.markerTitle) {
    const pM = doc.match(paragraphWithMarker(m.markerTitle));
    if (pM) {
      const tM = pM[0].match(new RegExp('<w:t[^>]*>' + m.markerTitle + '([\\s\\S]*?)</w:t>'));
      doc = doc.replace(pM[0], titleParagraphXml(accent, tM ? tM[1] : ''));
    } else {
      doc = doc.split(m.markerTitle).join('');
    }
  }
  if (m.markerToc) {
    const pM = doc.match(paragraphWithMarker(m.markerToc));
    if (pM) doc = doc.replace(pM[0], TOC_XML(accent));
    else doc = doc.split(m.markerToc).join('');
  }
  // セクション分け: 表紙・目次（セクション1・フッター無し＝ページ番号なし）と
  // 本文（セクション2・pgNumType で 1 ページ目から採番）に分ける。フッターは
  // PAGE / SECTIONPAGES（本文のみの通し番号）。表紙が無い場合はマーカーが出ないので
  // 単一セクションのまま（SECTIONPAGES は総ページ＝従来と同じ）。
  //   html-to-docx は body-level sectPr を <w:body> の「先頭」に置く（非標準）。標準形
  //   （区切りは段落内 sectPr、本文 sectPr は body 末尾）へ組み替える。
  if (m.markerSecBrk) {
    const origSect = (doc.match(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/) || [])[0];
    const secBrkP = doc.match(paragraphWithMarker(m.markerSecBrk));
    if (origSect && secBrkP) {
      const pgSz = (origSect.match(/<w:pgSz\b[^>]*\/>/) || [''])[0];
      const pgMar = (origSect.match(/<w:pgMar\b[^>]*\/>/) || [''])[0];
      const ftrRef = (origSect.match(/<w:footerReference\b[^>]*\/>/) || [''])[0];
      // セクション1（表紙・目次）: 次ページ開始・寸法は本文と同じ・footer 無し＝番号なし。
      const sect1 = `<w:sectPr><w:type w:val="nextPage"/>${pgSz}${pgMar}</w:sectPr>`;
      // 本文（最終セクション）: 元の footer 参照を保持＋1 ページ目から採番。
      const bodySect = `<w:sectPr>${ftrRef}${pgSz}${pgMar}<w:pgNumType w:start="1"/></w:sectPr>`;
      doc = doc.replace(origSect, ''); // 先頭の元 sectPr を撤去（本文用として末尾へ移す）
      doc = doc.replace(secBrkP[0], `<w:p><w:pPr>${sect1}</w:pPr></w:p>`); // 区切り → セクション1
      doc = doc.replace('</w:body>', bodySect + '</w:body>'); // 本文 sectPr を末尾へ
    } else {
      doc = doc.split(m.markerSecBrk).join(''); // フェイルソフト（マーカーだけ除去）
    }
  }
  doc = styleCautions(doc);
  // 手順番号のバッジ化: @@DXNUM@@N@@DXNE@@ をアクセント色のバッジ run に変換（@@DXTAB@@ より先）。
  doc = doc.replace(/@@DXNUM@@(\d+)@@DXNE@@/g, numBadgeReplacement(accent));
  // 所要時間の右詰め: @@DXTAB@@ を右タブに変換。見出し run を閉じ、灰色の別 run で
  // タブ＋時間を出す（時間は見出しの太字を継がず、控えめな灰色にしてモダンに見せる）。
  const timeRunPr = `<w:rPr><w:rFonts w:eastAsia="${EA}" /><w:color w:val="808080" /></w:rPr>`;
  doc = doc.split('@@DXTAB@@').join(`</w:t></w:r><w:r>${timeRunPr}<w:tab/><w:t xml:space="preserve">`);
  zip.file('word/document.xml', doc);

  // (c) footer1.xml
  if (zip.file('word/footer1.xml')) zip.file('word/footer1.xml', FOOTER_XML(accent));

  // (d) settings.xml: 開時のフィールド更新（目次生成）を促す
  let settings = await zip.file('word/settings.xml').async('string');
  if (!settings.includes('w:updateFields')) {
    settings = settings.replace(
      '<w:zoom w:percent="100"/>',
      '<w:zoom w:percent="100"/><w:updateFields w:val="true"/>'
    );
  }
  zip.file('word/settings.xml', settings);

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ── 変換の前の点検（v1.3.2。docs/spec-v1.3.2.md 3 章）。デスクトップ版（main.js）と Claude 版（export-entry.js）で使う ──
// XML で使えない文字。1 字でもあると、Word で開けないファイルになる
const BAD_CHARS = /[\u0000-\u0008\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// 画像の大きさ [幅, 高さ]。PNG・JPEG でない物と、大きさを読めない物は null。
// html-to-docx に内蔵された処理は、細工した画像（ICNS など）で終わらなくなるため、渡す前に確かめる
function imageSizeOf(base64) {
  let bin;
  try { bin = atob(base64); } catch (_) { return null; }
  const at = (i) => bin.charCodeAt(i);
  const u16 = (i) => at(i) * 256 + at(i + 1);
  const found = (w, h) => (w > 0 && h > 0 ? [w, h] : null);
  if (bin.startsWith('\x89PNG\r\n\x1a\n')) return bin.slice(12, 16) === 'IHDR' ? found(u16(16) * 65536 + u16(18), u16(20) * 65536 + u16(22)) : null;
  if (!bin.startsWith('\xff\xd8\xff')) return null;
  for (let i = 2; i + 9 <= bin.length;) {
    if (at(i) !== 0xff) return null;
    const mark = at(i + 1);
    if (mark === 0xff) { i += 1; continue; } // 詰め物
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) return found(u16(i + 7), u16(i + 5));
    const size = u16(i + 2);
    if (mark === 0xda || !(size >= 2)) return null;
    i += 2 + size;
  }
  return null;
}
function cleanDocxInput(html, meta) {
  const usable = (tag) => {
    const m = /\ssrc\s*=\s*(["'])\s*data:([^"']*)\1/i.exec(tag);
    if (!m) return true;
    const comma = m[2].indexOf(',');
    return /;base64$/i.test(m[2].slice(0, comma)) && !!imageSizeOf(m[2].slice(comma + 1).trim());
  };
  const cleanHtml = String(html == null ? '' : html).replace(BAD_CHARS, '')
    .replace(/<[^>]*>|[\v\f]/g, (t) => {
      if (t.length === 1) return '<br />';
      const tag = t.replace(/[\v\f]/g, ' ');
      return /^<img\s/i.test(tag) && !usable(tag) ? '（表示できない画像）' : tag;
    });
  const walk = (v) => {
    if (typeof v === 'string') return v.replace(BAD_CHARS, '').replace(/[\v\f]/g, ' ');
    if (Array.isArray(v)) return v.map(walk);
    if (v && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { html: cleanHtml, meta: walk(meta || {}) };
}

module.exports = { postProcessDocx, cleanDocxInput, imageSizeOf };
