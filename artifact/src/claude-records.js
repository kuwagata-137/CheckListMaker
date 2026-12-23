// claude-records.js — 保存する記録を、読み直してから書く共用の処理（CLMRecords。画面に依存しない処理）
//
// 仕様: docs/design-ai-editing.md 10 章、docs/spec-ai-knowledge.md 6 章。
// 登録と変更は、保存先を読み直してから全体を書く。同時に行うと一部の行が失われるため、アプリの中では 1 件ずつ順番に行う。
// 読めない時は、登録済みの行を消さないよう、書かずに例外を投げる。保存先が返事をしない時は、timeoutMs で打ち切り、次の処理へ進む。
//
// 関数一覧
//   createTable({ get(name), save(name, record), now(), timeoutMs, tables })  保存先と、最後に読んだ行
//     tables: { 種類: { record（保存する名前）, clean(entries), limit（件数の上限）, full（上限を超えた時の表示文）, maxBytes（1 つの記録の大きさの上限。省略時は確かめない） } }
//     戻り値: { lists（種類 → 行の配列）, load(), change(種類, edit(rows) → rows), subscribe(fn) }
//   failure(code, text)  表示文（text）を持つエラー
//   bytes(value)         JSON にした時の UTF-8 のバイト数
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMRecords = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const TIMEOUT_MS = 20000;
  const MAX_BYTES = 200000; // 1 つの記録の大きさの上限（データベースの 1 件の上限 256KiB に収める）
  const failure = (code, text) => Object.assign(new Error(code), { code, text });
  const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

  function within(ms, work) {
    let timer = 0;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(failure('timeout', '保存先から返事がありませんでした。通信の状態を確かめて、もう一度押してください。')), ms); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  function createTable({ get, save, now, timeoutMs = TIMEOUT_MS, tables }) {
    const kinds = Object.keys(tables);
    const lists = Object.fromEntries(kinds.map((k) => [k, []]));
    const listeners = new Set();
    let tail = Promise.resolve();
    const notify = () => listeners.forEach((fn) => fn());
    const inOrder = (work) => {
      const task = tail.then(work);
      tail = task.catch(() => {});
      return task;
    };
    const read = async (kind) => { const r = await within(timeoutMs, get(tables[kind].record)); return tables[kind].clean(r && r.entries); };
    return {
      lists,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      load: () => inOrder(async () => {
        const all = await Promise.all(kinds.map(read));
        kinds.forEach((k, i) => { lists[k] = all[i]; });
        notify();
      }),
      change: (kind, edit) => inOrder(async () => {
        const t = tables[kind];
        const rows = edit(await read(kind));
        if (rows.length > t.limit) throw failure('full', t.full);
        const next = t.clean(rows);
        if (t.maxBytes && bytes(next) > t.maxBytes) throw failure('too_large', '記録の合計が大きすぎるため、保存できませんでした。使わない記録を消してください。');
        await within(timeoutMs, save(t.record, { entries: next, updatedAt: now() }));
        lists[kind] = next;
        notify();
      }),
    };
  }

  return { createTable, failure, bytes, TIMEOUT_MS, MAX_BYTES };
});
