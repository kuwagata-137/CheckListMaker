// claude-knowledge.js — 名寄せ辞書と Claudeメモリの読み込み・登録・取り消し（CLMKnowledge。画面に依存しない処理）
//
// 仕様: docs/spec-ai-knowledge.md 2.1・5・6 章。kind は 'memory'（Claudeメモリ）か 'names'（名寄せ辞書）。
// 登録と変更は、保存先を読み直してから全体を書く。同時に行うと一部の行が失われるため、アプリの中では 1 件ずつ順番に行う。
// 読めない時は、登録済みの行を消さないよう、書かずに例外を投げる。
//
// create({ get(name), save(name, record), now() }) の戻り値
//   load()                        両方を読む
//   list(kind)                    最後に読んだ行の配列
//   find(kind, item)              同じ行（無効の行も含む）。ない時は null
//   has(kind, item)               有効な同じ行があるか
//   put(kind, item, old)          登録する。old（置き換える行）か、同じ行・同じ誤表記の行がある時は置き換え、置き換える前の行を返す（ない時は null）
//   drop(kind, item, before)      取り消す。before がある時は、その行に戻す
//   patch(kind, item, fields)     1 行の一部の項目を変える（無効化など）
//   saveEdited(kind, base, rows)  管理画面の［保存］。base（画面を開いた時の行）の後に登録された行は残す
//   learn(picked)                 学習した内容を登録し、結果に表示する行の配列を返す（CLMLearning.pick の戻り値を渡す）
//   subscribe(fn)                 行が変わった時に呼ぶ
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-memory.js'), require('./claude-dictionary.js'));
  else root.CLMKnowledge = factory(root.CLMMemory, root.CLMDictionary);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Memory, Dictionary) {
  'use strict';
  const RECORD = { memory: 'claude_memory', names: 'name_dictionary' };
  const RULES = { memory: Memory, names: Dictionary };
  const full = (kind) => Object.assign(new Error('full'), { code: 'full', text: `登録できる件数の上限（${RULES[kind].LIMIT.entries} 件）に達しているため、登録できませんでした。使わない行を削除してください。` });

  function create({ get, save, now = () => new Date().toISOString() }) {
    const lists = { memory: [], names: [] };
    const listeners = new Set();
    const cancelled = new Set(); // ［取消］を押した名寄せの組。アプリを閉じるまで、自動で登録しない
    let tail = Promise.resolve();
    const notify = () => listeners.forEach((fn) => fn());
    const inOrder = (work) => {
      const task = tail.then(work);
      tail = task.catch(() => {});
      return task;
    };
    const read = async (kind) => { const r = await get(RECORD[kind]); return RULES[kind].clean(r && r.entries); };
    const change = (kind, edit) => inOrder(async () => {
      const next = RULES[kind].clean(edit(await read(kind)));
      await save(RECORD[kind], { entries: next, updatedAt: now() });
      lists[kind] = next;
      notify();
    });
    const load = () => inOrder(async () => {
      const [memory, names] = await Promise.all([read('memory'), read('names')]);
      Object.assign(lists, { memory, names });
      notify();
    });

    const same = (kind, a, b) => RULES[kind].keyOf(a) === RULES[kind].keyOf(b) && (kind === 'memory' || a.right === b.right);
    const find = (kind, item) => lists[kind].find((e) => same(kind, e, item)) || null;
    const has = (kind, item) => { const e = find(kind, item); return !!e && !e.disabled; };

    async function put(kind, item, old) {
      const { keyOf, LIMIT, SOURCE } = RULES[kind];
      const made = Object.assign({ source: SOURCE.auto, createdAt: now() }, item);
      let before = null;
      await change(kind, (rows) => {
        const at = rows.findIndex((e) => keyOf(e) === keyOf(old || made));
        if (at < 0 && rows.length >= LIMIT.entries) throw full(kind);
        before = at < 0 ? null : rows[at];
        const next = rows.filter((e, i) => i === at || keyOf(e) !== keyOf(made));
        if (at < 0) next.push(made); else next[next.indexOf(before)] = made;
        return next;
      });
      return before;
    }
    const drop = (kind, item, before) => change(kind, (rows) => rows.flatMap((e) => (!same(kind, e, item) ? [e] : before ? [before] : [])));
    const patch = (kind, item, fields) => change(kind, (rows) => rows.map((e) => (same(kind, e, item) ? Object.assign({}, e, fields) : e)));
    function saveEdited(kind, base, rows) {
      const { keyOf } = RULES[kind];
      const known = new Set(base.map(keyOf));
      return change(kind, (current) => {
        const next = rows.concat(current.filter((e) => !known.has(keyOf(e))));
        if (next.length > RULES[kind].LIMIT.entries) throw full(kind);
        return next;
      });
    }

    // 結果に表示する 1 行: { kind, item, by（rule・fix・cancel）, current（矛盾する登録済みの行）, before（取り消した時に戻す行）, replaces（採用した時に置き換えた行）, error }
    const rowOf = (kind, item, by, more) => Object.assign({ kind, item, by, current: null, before: null, replaces: null, error: '' }, more);
    async function register(row) {
      try {
        row.before = await put(row.kind, row.item, row.replaces);
        row.error = '';
      } catch (e) { row.error = (e && e.text) || '登録できませんでした。もう一度［登録］を押してください。'; }
      return row;
    }
    async function learnRule(rule) {
      const item = { scope: rule.scope, text: rule.text };
      if (has('memory', item)) return null;
      const current = Memory.conflictOf(lists.memory, rule);
      return current ? rowOf('memory', item, 'rule', { current }) : register(rowOf('memory', item, 'rule'));
    }
    async function learnName(pair) {
      const item = { wrong: pair.from, right: pair.to };
      if (has('names', item)) return null;
      const current = lists.names.find((e) => Dictionary.keyOf(e) === Dictionary.keyOf(item)) || null;
      return current ? rowOf('names', item, 'rule', { current }) : register(rowOf('names', item, 'rule'));
    }
    async function learnFix(pair) {
      const item = { wrong: pair.from, right: pair.to };
      if (has('names', item)) return null;
      const row = rowOf('names', item, 'fix');
      const known = lists.names.some((e) => Dictionary.keyOf(e) === Dictionary.keyOf(item));
      const auto = !known && Dictionary.isRight(lists.names, item.right) && !cancelled.has(pairKey(item));
      return auto ? register(row) : row;
    }
    async function dropFix(pair) {
      const item = { wrong: pair.from, right: pair.to };
      if (!has('names', item)) return null;
      const row = rowOf('names', item, 'cancel');
      try { await cancel(row); } catch (_) { row.error = '名寄せ辞書から削除できませんでした。もう一度［取消］を押してください。'; }
      return row;
    }
    async function learn(picked) {
      const rows = [];
      for (const [items, step] of [[picked.cancels, dropFix], [picked.rules, learnRule], [picked.names, learnName], [picked.fixes, learnFix]]) {
        for (const x of items) {
          const row = await step(x);
          if (row && !rows.some((r) => r.kind === row.kind && same(row.kind, r.item, row.item))) rows.push(row);
        }
      }
      return rows;
    }
    const pairKey = (item) => `${Dictionary.keyOf(item)}\n${item.right}`;
    // 結果の［取消］
    async function cancel(row) {
      await drop(row.kind, row.item, row.before);
      row.before = null;
      if (row.kind === 'names') cancelled.add(pairKey(row.item));
    }
    // 矛盾がある時の［新しい内容を採用］。Claudeメモリで適用範囲が違う時は、登録済みの行を残して追加する
    async function adopt(row) {
      row.replaces = row.kind === 'names' || row.current.scope === row.item.scope ? row.current : null;
      await register(row);
      if (!row.error) row.current = null;
    }

    return { load, list: (kind) => lists[kind], find, has, put, drop, patch, saveEdited, learn, register, cancel, adopt,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  }
  return { create, RECORD };
});
