// claude-knowledge.js — 名寄せ辞書と Claudeメモリの読み込み・登録・取り消し（CLMKnowledge。画面に依存しない処理）
//
// 仕様: docs/spec-ai-knowledge.md 2.1・5・6 章。kind は 'memory'（Claudeメモリ）か 'names'（名寄せ辞書）。
// 登録と変更は、保存先を読み直してから全体を書く。同時に行うと一部の行が失われるため、アプリの中では 1 件ずつ順番に行う。
// 読めない時は、登録済みの行を消さないよう、書かずに例外を投げる。保存先が返事をしない時は、timeoutMs で打ち切り、次の処理へ進む。
//
// create({ get(name), save(name, record), now(), timeoutMs }) の戻り値
//   load()                        両方を読む
//   list(kind)                    最後に読んだ行の配列
//   find(kind, item)              同じ行（無効の行も含む）。ない時は null
//   has(kind, item)               有効な同じ行があるか
//   put(kind, item, olds)         登録する。olds（置き換える行の配列）と、同じ行・同じ誤表記の行を取り除き、取り消す時のために控える
//   drop(kind, item)              取り消す。登録した時に取り除いた行を戻す
//   patch(kind, item, fields)     1 行の一部の項目を変える（無効化など）
//   saveEdited(kind, base, rows)  管理画面の［保存］。base（画面を開いた時の行）の後に登録された行は残す
//   learn(picked)                 学習した内容を登録し、結果に表示する行の配列を返す（CLMLearning.pick の戻り値を渡す）
//   register(row)・cancel(row)・adopt(row)  結果の［登録］・［取消］・［新しい内容を採用］
//   subscribe(fn)                 行が変わった時に呼ぶ
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./claude-memory.js'), require('./claude-dictionary.js'));
  else root.CLMKnowledge = factory(root.CLMMemory, root.CLMDictionary);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Memory, Dictionary) {
  'use strict';
  const RECORD = { memory: 'claude_memory', names: 'name_dictionary' };
  const RULES = { memory: Memory, names: Dictionary };
  const TIMEOUT_MS = 20000;
  const failure = (code, text) => Object.assign(new Error(code), { code, text });
  const full = (kind) => failure('full', `登録できる件数の上限（${RULES[kind].LIMIT.entries} 件）に達しているため、登録できませんでした。使わない行を削除してください。`);
  const FAILED = '登録内容を保存できませんでした。もう一度押してください。';
  const same = (kind, a, b) => RULES[kind].keyOf(a) === RULES[kind].keyOf(b) && (kind === 'memory' || a.right === b.right);
  const idOf = (kind, item) => `${kind}\n${RULES[kind].keyOf(item)}${kind === 'names' ? `\n${item.right}` : ''}`;

  function within(ms, work) {
    let timer = 0;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(failure('timeout', '保存先から返事がありませんでした。通信の状態を確かめて、もう一度押してください。')), ms); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  // 保存先と、最後に読んだ行
  function createTable({ get, save, now, timeoutMs }) {
    const lists = { memory: [], names: [] };
    const listeners = new Set();
    let tail = Promise.resolve();
    const notify = () => listeners.forEach((fn) => fn());
    const inOrder = (work) => {
      const task = tail.then(work);
      tail = task.catch(() => {});
      return task;
    };
    const read = async (kind) => { const r = await within(timeoutMs, get(RECORD[kind])); return RULES[kind].clean(r && r.entries); };
    return {
      lists,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      load: () => inOrder(async () => {
        const [memory, names] = await Promise.all([read('memory'), read('names')]);
        Object.assign(lists, { memory, names });
        notify();
      }),
      change: (kind, edit) => inOrder(async () => {
        const rows = edit(await read(kind));
        if (rows.length > RULES[kind].LIMIT.entries) throw full(kind);
        const next = RULES[kind].clean(rows);
        await within(timeoutMs, save(RECORD[kind], { entries: next, updatedAt: now() }));
        lists[kind] = next;
        notify();
      }),
    };
  }

  function create({ get, save, now = () => new Date().toISOString(), timeoutMs = TIMEOUT_MS }) {
    const table = createTable({ get, save, now, timeoutMs });
    const { lists, change } = table;
    const displaced = new Map(); // 登録した時に取り除いた行。［取消］で戻す（結果の行ごとに持つと、古い結果の［取消］で失われる）
    const declined = new Set(); // 利用者が取り消した・削除した名寄せの組。アプリを閉じるまで、自動で登録しない
    const find = (kind, item) => lists[kind].find((e) => same(kind, e, item)) || null;
    const has = (kind, item) => { const e = find(kind, item); return !!e && !e.disabled; };

    async function put(kind, item, olds = []) {
      const { keyOf, SOURCE } = RULES[kind];
      const made = Object.assign({ source: SOURCE.auto, createdAt: now() }, item);
      const keys = new Set([item, ...olds].map(keyOf));
      let removed = null;
      await change(kind, (rows) => {
        const present = rows.find((e) => same(kind, e, item) && !e.disabled);
        const out = rows.filter((e) => keys.has(keyOf(e)) && e !== present);
        removed = present && !out.length ? null : out;
        const at = rows.findIndex((e) => keys.has(keyOf(e)));
        const next = rows.map((e, i) => (i === at ? present || made : e)).filter((e, i) => i === at || !keys.has(keyOf(e)));
        return at < 0 ? next.concat(made) : next;
      });
      if (removed) displaced.set(idOf(kind, item), removed);
    }
    async function drop(kind, item) {
      const { keyOf } = RULES[kind];
      const back = displaced.get(idOf(kind, item)) || [];
      await change(kind, (rows) => {
        const rest = new Set(rows.filter((e) => !same(kind, e, item)).map(keyOf));
        return rows.flatMap((e) => (same(kind, e, item) ? back.filter((b) => !rest.has(keyOf(b))) : [e]));
      });
      displaced.delete(idOf(kind, item));
    }
    const patch = (kind, item, fields) => change(kind, (rows) => rows.map((e) => (same(kind, e, item) ? Object.assign({}, e, fields) : e)));
    async function saveEdited(kind, base, rows) {
      const { keyOf } = RULES[kind];
      const known = new Set(base.map(keyOf));
      const mine = new Set(rows.map(keyOf));
      await change(kind, (current) => rows.concat(current.filter((e) => !known.has(keyOf(e)) && !mine.has(keyOf(e)))));
      for (const id of [...displaced.keys()]) if (id.startsWith(`${kind}\n`)) displaced.delete(id); // 管理画面で決めた内容を、［取消］で変えない
      if (kind === 'names') base.filter((e) => !rows.some((r) => same('names', r, e))).forEach((e) => declined.add(idOf('names', e)));
    }

    // 結果の［登録］・［取消］・［新しい内容を採用］（失敗した時は、row.error に表示文を入れる）
    async function attempt(row, work) {
      row.error = '';
      try { await work(); } catch (e) { row.error = (e && e.text) || FAILED; row.down = !!e && e.code === 'timeout'; }
      return row;
    }
    const register = (row) => attempt(row, () => put(row.kind, row.item, row.replaces));
    const cancel = (row) => attempt(row, async () => {
      await drop(row.kind, row.item);
      if (row.kind === 'names') declined.add(idOf('names', row.item));
    });
    // Claudeメモリで適用範囲が違う時は、登録済みの行を残して追加する
    async function adopt(row) {
      row.replaces = row.current.filter((e) => row.kind === 'names' || e.scope === row.item.scope);
      await register(row);
      if (!row.error) row.current = [];
    }

    const learn = createLearner({ lists, find, has, register, cancel, isDeclined: (item) => declined.has(idOf('names', item)) });
    return { load: table.load, list: (kind) => lists[kind], find, has, put, drop, patch, saveEdited, learn, register, cancel, adopt, subscribe: table.subscribe };
  }

  // 学習した内容の登録。結果に表示する 1 行は
  // { kind, item, by（rule・fix・cancel）, current（矛盾する登録済みの行の配列）, replaces（採用した時に置き換える行の配列）, error }
  function createLearner({ lists, find, has, register, cancel, isDeclined }) {
    const rowOf = (kind, item, by, current = []) => ({ kind, item, by, current, replaces: [], error: '' });
    const itemOf = (pair) => ({ wrong: pair.from, right: pair.to });
    // 同じ誤表記の行と、誤表記と正しい表記の向きが食い違う行（両方を登録すると、語が入れ替わる）
    const clashes = (item) => lists.names.filter((e) => Dictionary.keyOf(e) === Dictionary.keyOf(item) || e.right === item.wrong || e.wrong === item.right);
    const rule = (x) => {
      const item = { scope: x.scope, text: x.text };
      if (has('memory', item)) return null;
      const { current, unknown } = Memory.conflictOf(lists.memory, x);
      const row = rowOf('memory', item, 'rule', current);
      return x.auto && !current.length && !unknown ? register(row) : row;
    };
    const name = (x) => {
      const item = itemOf(x);
      if (has('names', item)) return null;
      const row = rowOf('names', item, 'rule', clashes(item));
      return x.auto && !row.current.length ? register(row) : row;
    };
    const fix = (x) => {
      const item = itemOf(x);
      if (has('names', item)) return null;
      const row = rowOf('names', item, 'fix', clashes(item));
      return x.auto && !row.current.length && Dictionary.isRight(lists.names, item.right) && !isDeclined(item) ? register(row) : row;
    };
    const drop = (x) => {
      const item = itemOf(x);
      const now = find('names', item);
      if (!now) return null;
      const row = rowOf('names', item, 'cancel');
      return x.auto && now.source === Dictionary.SOURCE.auto ? cancel(row) : row; // 利用者が入力した行は、［削除］を押すまで残す
    };
    return async function learn(picked) {
      const rows = [];
      let down = false; // 保存先が返事をしない時は、残りを登録せずに表示する
      for (const [items, step] of [[picked.cancels, drop], [picked.rules, rule], [picked.names, name], [picked.fixes, fix]]) {
        for (const x of items) {
          const row = await step(down ? Object.assign({}, x, { auto: false }) : x);
          if (row && row.down) down = true;
          if (row && !rows.some((r) => r.kind === row.kind && same(row.kind, r.item, row.item))) rows.push(row);
        }
      }
      return rows;
    };
  }
  return { create, RECORD };
});
