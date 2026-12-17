// zip 形式のファイル（Word・Excel・PowerPoint の新しい形式）の中のファイルを読む（DXTM.attachmentZip）。画面に依存しない処理。v1.4.0。
// 仕様: 共通基盤.md 20 章（添付資料）。v1.2.1 の minutes-docx-text.js の zip の処理を移し、複数のファイルを読めるようにした。
// 外部ライブラリは使わず、ブラウザ標準の DecompressionStream("deflate-raw") で展開する（アプリ起動時の読み込みを増やさないため。v1.2.1 の Claude の判断）。
// v1.4.1: 展開すると極端に大きくなるファイルでタブが止まらないよう、展開後の大きさを 1 件 50 MB、1 ファイルの合計 200 MB までにした（LIMITS）。
//   超えた時は、code が "inflateLimit" のエラーを投げる（attachment-reader.js が「大きすぎるため読み込めません」と表示する）。
//
// 関数一覧
//   listEntries(bytes)        zip の中のファイル一覧 [{ name, method, size（目録に書かれた展開後の大きさ）, data }]。zip ではない時は []
//   findEntry(bytes, name)    zip の中のファイル 1 件 { method, data }。ない時は null
//   readEntry(bytes, name)    zip の中のファイル 1 件を UTF-8 の文字列で返す（Promise）。ない時は null
//   unescapeXml(text)         XML の文字参照（&amp; &#x3042; など）を文字に戻す
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(root);
  else (root.DXTM = root.DXTM || {}).attachmentZip = factory(root);
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const EOCD = 0x06054b50; // zip の末尾の目録の位置を示す記録
  const CENTRAL = 0x02014b50; // 目録の 1 件
  const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };
  const LIMITS = Object.freeze({ entryBytes: 50 * 1024 * 1024, totalBytes: 200 * 1024 * 1024 });
  const used = new WeakMap(); // zip ファイル（ArrayBuffer）ごとの、展開した大きさの合計

  const u16 = (b, i) => b[i] | (b[i + 1] << 8);
  const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  const toBytes = (buffer) => (buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));

  function findEocd(bytes) {
    for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 65557; i -= 1) {
      if (u32(bytes, i) === EOCD) return i;
    }
    return -1;
  }

  function listEntries(buffer) {
    const bytes = toBytes(buffer);
    const end = findEocd(bytes);
    if (end < 0) return [];
    const count = u16(bytes, end + 10);
    const list = [];
    let at = u32(bytes, end + 16);
    for (let n = 0; n < count && at + 46 <= bytes.length && u32(bytes, at) === CENTRAL; n += 1) {
      const nameLen = u16(bytes, at + 28);
      const name = new TextDecoder("utf-8").decode(bytes.subarray(at + 46, at + 46 + nameLen));
      const local = u32(bytes, at + 42);
      const start = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
      list.push({ name, method: u16(bytes, at + 10), size: u32(bytes, at + 24), data: bytes.subarray(start, start + u32(bytes, at + 20)) });
      at += 46 + nameLen + u16(bytes, at + 30) + u16(bytes, at + 32);
    }
    return list;
  }

  function findEntry(buffer, name) {
    const hit = listEntries(buffer).find((e) => e.name === name);
    return hit ? { method: hit.method, size: hit.size, data: hit.data } : null;
  }

  function limitError() {
    const error = new Error("展開後の大きさが上限を超えました");
    error.code = "inflateLimit";
    return error;
  }

  // 展開する前に、残りの合計の枠を求める。目録に書かれた展開後の大きさが上限を超える時は、展開しない
  function allowance(entry) {
    const left = LIMITS.totalBytes - (used.get(entry.data.buffer) || 0);
    const limit = Math.min(LIMITS.entryBytes, left);
    if ((entry.size || 0) > limit) throw limitError();
    return limit;
  }

  // 少しずつ展開し、展開した大きさが limit を超えた時点で止める（目録の大きさは偽れるため）
  async function inflate(data, limit) {
    const reader = new root.Blob([data]).stream().pipeThrough(new root.DecompressionStream("deflate-raw")).getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) { await reader.cancel().catch(() => {}); throw limitError(); }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    chunks.forEach((c) => { out.set(c, at); at += c.length; });
    return out;
  }

  async function entryText(entry) {
    if (entry.method !== 0 && entry.method !== 8) throw new Error("対応していない圧縮方式です");
    const raw = entry.method === 0 ? entry.data : await inflate(entry.data, allowance(entry));
    if (entry.method === 8) used.set(entry.data.buffer, (used.get(entry.data.buffer) || 0) + raw.length);
    return new TextDecoder("utf-8").decode(raw);
  }

  async function readEntry(buffer, name) {
    const entry = findEntry(buffer, name);
    return entry ? entryText(entry) : null;
  }

  const unescapeXml = (s) => s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (all, key) => {
    if (key[0] !== "#") return ENTITIES[key] === undefined ? all : ENTITIES[key];
    return String.fromCodePoint(key[1] === "x" ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10));
  });

  return { LIMITS, listEntries, findEntry, readEntry, entryText, unescapeXml };
});
