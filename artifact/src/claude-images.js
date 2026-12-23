// claude-images.js — Claude に見せる画像を用意する（CLMImages）
//
// 仕様: docs/spec-claude-edition-mcp.md 5.2・12.7.2
//   create({ bridge(), limits })  limits は sample.limits() の images（送れない画面では null）
//     prepare(list, room, maxEdge)  縮小した画像 { blobs, ids, items: [{ id, area }] }。読めない画像は含めない。list は、画像の ID か { id, area, grid }
//                                  （area は切り出す範囲、grid は位置の目盛り。docs/design-ai-editing.md 14.7）
//     pixels(id)                   重複の画像を比べるための原寸の画素。読めない時は null
//     on(other)                    画像を other（下書きなど）から読む、同じ形の物
//     encodeSheet(img)             違う所を切り出した画像を、送れる形式のファイルにする。送れない時は null
(function () {
  'use strict';
  function dataUrlToBlob(url) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(url);
    if (!m) return null;
    const bin = atob(m[2]);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return new Blob([buf], { type: m[1] });
  }
  function create({ bridge, limits }) {
    const sendable = (blob) => !!blob && limits.mediaTypes.includes(blob.type) && (!limits.maxInputBytes || blob.size <= limits.maxInputBytes);
    async function prepare(list, room, maxEdge) {
      const out = { blobs: [], ids: [], items: [] };
      if (!limits || room <= 0) return out;
      for (const entry of list) {
        const { id, area = null, grid = false } = typeof entry === 'string' ? { id: entry } : entry;
        if (out.blobs.length >= room) break;
        try {
          const r = await (area || grid ? bridge().image(id, maxEdge, { area, grid }) : bridge().image(id, maxEdge));
          const blob = dataUrlToBlob(`data:${r.mimeType};base64,${r.data}`);
          if (!sendable(blob)) continue;
          out.blobs.push(blob);
          out.ids.push(id);
          out.items.push({ id, area: r.area || null });
        } catch (_) { /* 読めない画像は送らない */ }
      }
      return out;
    }
    async function pixels(id) {
      const px = await bridge().pixels(id); // 1 枚の読み込みは 10 秒で打ち切る（index.html の loadImageEl）
      return px && px.data ? px : null;
    }
    async function encodeSheet(img) {
      if (!limits) return null;
      try {
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        if (!ctx) return null;
        ctx.putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
        const toBlob = (type, q) => new Promise((done) => c.toBlob((b) => done(b), type, q));
        for (const [type, q] of [['image/png'], ['image/jpeg', 0.9]]) {
          if (!limits.mediaTypes.includes(type)) continue;
          const b = await toBlob(type, q);
          if (b && b.type === type && sendable(b)) return b;
        }
      } catch (_) { /* canvas を使えない画面では、画像を作らない（その組は残す） */ }
      return null;
    }
    return { prepare, pixels, encodeSheet, on: (other) => create({ bridge: () => other, limits }) };
  }
  window.CLMImages = { create };
})();
