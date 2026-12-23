// data-files.js — 保存したデータが失われないようにする、保存の共用の処理（CLMDataFiles。デスクトップ版と Claude 版の両方で使う）
//
// 仕様: docs/spec-file-storage-migration.md「同時の保存と画像の削除」、docs/spec-claude-edition-mcp.md 6.4。
// デスクトップ版は main プロセス（storage.js・main.js）で require し、Claude 版は artifact-boot.js より前に読み込む。
//
// 守ること
//   - 書く前に、鍵を取って読み直す。同時に 2 か所から書かない
//   - 別の名前のファイルに書いて確かめてから置き換え、読み直して確かめてから、1 つ前の内容を .bak に置く
//   - 壊れた内容で .bak を上書きしない。壊れたファイルは、名前を変えて残す
//   - 画像は、使っていない事を消す直前に確かめられた、24 時間以上前の物だけを消す
//
// 関数一覧
//   createLock({ put(token), list(), drop(token) })  鍵。戻り値の run(name, work(hold)) は、同じ名前の処理を、ほかの窓を含めて 1 つずつ動かす
//   createFiles(fs, sep)      読み書き。fs は Node の fs.promises か、desktop.fs
//     update(path, edit, { rescue, onBroken })  読み直して edit（値 → 新しい値）を行い、書く
//     read(path, { rescue, onBroken })          読む。壊れている時は直す
//     createState(dir)                          checklists.json の load()・save(json, { force })
//     createImages(dir)                         画像の削除（sweep）と、この窓で使っている画像の記録（open・note・close）
//   createWindowList({ write, remove })         この窓で使った画像の名前の記録
//   sweepImages({ images, used, stamp, remove })  使っていない画像を消す
//   rescueState(texts)・rescueKnowledge(texts)  壊れた JSON から、読める行を取り出す
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMDataFiles = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const DAY = 24 * 60 * 60 * 1000;
  const WINDOW_LIFE = 7 * DAY; // これより長く更新のない窓の記録は、閉じた窓の物とみなす
  const WINDOW_BEAT = 6 * 60 * 60 * 1000;
  const LOCK_WAIT = 12000; // 鍵を待つ上限
  const LOCK_STALE = 8000; // 同じ鍵をこの間見続けたら、閉じた窓が残した物とみなす
  const LOCK_OLD = 10000; // ファイルの印の日時の差で、残った物と分かる長さ
  const LOCK_KEEP = 2000; // 鍵を持っている間に、新しい鍵へ替える間隔
  const MAX_NAMES = 5000; // 窓の記録に入れる画像の名前の上限
  const MAX_REMOVE = 50; // 1 回に消す画像の上限
  const CONFLICT_TEXT = 'この画面で読み込んだ後に、ほかのアプリが手順書のデータを保存したため、保存を止めました。';
  const IMG_NAME_RE = /^[0-9a-fA-F-]{36}\.(jpg|png)$/;
  const IMG_REF_SCAN_RE = /img:([0-9a-fA-F-]{36}\.(?:jpg|png))/g;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (code, message) => Object.assign(new Error(message), { code, text: message });
  const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const imageNames = (text) => { const out = new Set(); for (const m of String(text || '').matchAll(IMG_REF_SCAN_RE)) out.add(m[1]); return out; };
  const parse = (text) => { try { const v = JSON.parse(text); return isObject(v) ? v : null; } catch (_) { return null; } };
  const RETRY = new Set(['lock_lost', 'changed']); // 読み直して、もう一度行う失敗
  async function again(work) {
    for (let i = 0; ; i++) {
      try { return await work(); } catch (e) { if (!RETRY.has(e && e.code) || i >= 4) throw e; }
    }
  }

  // ---- 鍵 ------------------------------------------------------------------------
  // 自分の印を置いてから、置いてある印の一覧を読む。自分の印だけなら、鍵を取れた。ほかの印がある時は、自分の印を外して待つ。
  // 印を置いてから読むため、2 つの窓が同時に「自分だけ」と読むことはない（保存先に、排他の作成や取引の機能がなくても成り立つ）。
  // 窓を閉じて残った印は、同じ印を LOCK_STALE の間見続けた時に外す（パソコンごとの時計のずれを受けないよう、時刻では決めない）。
  // list() は、確かめられない時（保存先の返事でない時）に null を返す。
  // older(a, b) は、b が a より何ミリ秒前に置かれたか（ファイルの更新日時の差。渡した時は、LOCK_OLD より前の印をすぐに外す）
  function createLock({ put, list, drop, older = null, wait = LOCK_WAIT, stale = LOCK_STALE, keep = LOCK_KEEP }) {
    const queues = new Map(); // この窓の中の順番
    async function take(name) {
      const until = Date.now() + wait;
      const seen = new Map();
      for (;;) {
        const me = `${name}~${uid()}`; // 毎回替える。待っているだけの窓の印を、残った印と取り違えないため
        let held = false;
        try {
          await put(me);
          const tokens = await list();
          if (tokens) {
            const others = tokens.filter((t) => t !== me && t.startsWith(`${name}~`));
            held = !others.length && tokens.includes(me);
            for (const t of [...seen.keys()]) if (!others.includes(t)) seen.delete(t);
            for (const t of others) {
              if (!seen.has(t)) {
                seen.set(t, Date.now());
                if (older && await older(me, t) > LOCK_OLD) await drop(t);
              } else if (Date.now() - seen.get(t) > stale) await drop(t);
            }
          }
        } finally {
          if (!held) await drop(me).catch(() => {});
        }
        if (held) return me;
        if (Date.now() > until) throw fail('locked', 'ほかの窓が保存しているため、保存できませんでした。少し待ってから、もう一度押してください。');
        await sleep(15 + Math.random() * 90);
      }
    }
    // work(hold) の hold は、書く直前に呼ぶ。鍵を失っていた時は、書かずに失敗する
    function run(name, work) {
      const task = (queues.get(name) || Promise.resolve()).then(async () => {
        let token = await take(name);
        let at = Date.now();
        const hold = async () => {
          const tokens = await list();
          if (!tokens || !tokens.includes(token)) throw fail('lock_lost', 'ほかの窓の保存と重なったため、保存できませんでした。もう一度押してください。');
          if (Date.now() - at < keep) return;
          const old = token;
          const next = `${name}~${uid()}`;
          await put(next);
          token = next;
          at = Date.now();
          await drop(old);
        };
        try { return await work(hold); } finally { await drop(token).catch(() => {}); }
      });
      queues.set(name, task.catch(() => {}));
      return task;
    }
    return { run };
  }

  // ---- 壊れた JSON から、読める行を取り出す ---------------------------------------------
  // text の at（{ の位置）から始まる物の終わりの位置。閉じていない時は -1
  function objectEnd(text, at, budget) {
    let depth = 0;
    let quoted = false;
    for (let i = at; i < text.length; i++) {
      if (--budget.left < 0) return -1;
      const c = text[i];
      if (quoted) { if (c === '\\') i += 1; else if (c === '"') quoted = false; } else if (c === '"') quoted = true;
      else if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') { depth -= 1; if (!depth) return i; }
    }
    return -1;
  }
  // 「[」の次の位置 at から、to までの行のうち、読める物
  function rowsIn(text, at, to, isRow) {
    const rows = [];
    const budget = { left: 60000000 };
    let lost = false;
    let i = at;
    while (i < to && budget.left > 0) {
      const c = text[i];
      if (c === ']' && !lost) break; // 壊れた行の後は、中の「]」と区別できないため、to まで探す
      if (c !== '{') { i += 1; continue; }
      const end = objectEnd(text, i, budget);
      const v = end > 0 ? parse(text.slice(i, end + 1)) : null;
      if (v && isRow(v)) { rows.push(v); i = end + 1; } else { lost = true; i += 1; } // 壊れた行は、中の次の物から探す
    }
    return rows;
  }
  const rowKey = (r) => (typeof r.id === 'string' && r.id ? `id:${r.id}` : JSON.stringify(r));
  // 1 つ前の内容（older）に、新しい方から取り出した行（newer）を重ねる。同じ行は新しい方を使う
  function mergeRows(older, newer) {
    const fresh = new Map(newer.map((r) => [rowKey(r), r]));
    const out = older.map((r) => { const k = rowKey(r); const v = fresh.get(k); fresh.delete(k); return v || r; });
    return out.concat([...fresh.values()]);
  }
  // rescue は、[本体, .bak] の文字（ない時は null）を受け取り、{ value, count } を返す。読める物がない時は value が null
  function rescueState([main, bak]) {
    const isList = (r) => typeof r.id === 'string' && Array.isArray(r.sections);
    const pick = (text) => {
      const v = parse(text);
      if (v) return { rows: Array.isArray(v.checklists) ? v.checklists : [], settings: v.settings };
      const m = /"checklists"\s*:\s*\[/.exec(text || '');
      const s = /"settings"\s*:\s*\{/.exec(text || '');
      const end = s ? objectEnd(text, s.index + s[0].length - 1, { left: 1e7 }) : -1;
      return { rows: m ? rowsIn(text, m.index + m[0].length, text.length, isList) : [], settings: end > 0 ? parse(text.slice(s.index + s[0].length - 1, end + 1)) : null };
    };
    const [a, b] = [pick(main), pick(bak)];
    const checklists = mergeRows(b.rows, a.rows);
    if (!checklists.length) return { value: parse(bak), count: 0 };
    return { value: Object.assign({}, parse(bak), { checklists, settings: a.settings || b.settings || { theme: 'auto' } }), count: checklists.length };
  }
  function rescueKnowledge([main, bak]) {
    const pick = (text) => {
      const v = parse(text);
      if (v) return v;
      const heads = [...String(text || '').matchAll(/"([A-Za-z_]+)"\s*:\s*\{\s*"entries"\s*:\s*\[/g)];
      const out = {};
      heads.forEach((m, i) => {
        const rows = rowsIn(text, m.index + m[0].length, heads[i + 1] ? heads[i + 1].index : text.length, () => true);
        out[m[1]] = { entries: mergeRows((out[m[1]] || { entries: [] }).entries, rows) };
      });
      return out;
    };
    const rowsOf = (r) => (isObject(r) && Array.isArray(r.entries) ? r.entries.filter(isObject) : []);
    const [a, b] = [pick(main), pick(bak)];
    const value = Object.assign({}, b);
    for (const name of Object.keys(a)) value[name] = Object.assign({}, b[name], a[name], { entries: mergeRows(rowsOf(b[name]), rowsOf(a[name])) });
    return { value, count: Object.values(value).reduce((n, r) => n + rowsOf(r).length, 0) };
  }

  // ---- 読み書き --------------------------------------------------------------------
  function createFiles(fs, sep) {
    const join = (...p) => p.join(sep);
    const dirOf = (p) => p.slice(0, p.lastIndexOf(sep));
    const baseOf = (p) => p.slice(p.lastIndexOf(sep) + 1);
    const missing = (e) => (e && e.code === 'ENOENT') || /^ENOENT/.test(String((e && e.message) || e));
    // 使用中のファイル（ウイルス対策のプログラムなど）は、少し待って試し直す
    async function patient(work) {
      for (let i = 1; ; i++) {
        try { return await work(); } catch (e) { if (missing(e) || i >= 6) throw e; await sleep(40 * i); }
      }
    }
    const readText = async (p) => { try { return await patient(() => fs.readFile(p, 'utf8')); } catch (e) { if (missing(e)) return null; throw e; } };
    const mtimeOf = async (p) => { try { return (await fs.stat(p)).mtimeMs; } catch (e) { if (missing(e)) return null; throw e; } };
    const namesIn = async (dir) => { try { return (await fs.readdir(dir)).map((e) => (typeof e === 'string' ? e : e.name)); } catch (e) { if (missing(e)) return []; throw e; } };
    const remove = async (p) => { try { await fs.rm(p); } catch (e) { if (!missing(e)) throw e; } };
    async function replace(p, text) {
      const tmp = `${p}.${uid()}.tmp`; // 窓ごとに違う名前にする。同じ名前だと、2 つの窓の内容が混ざる
      try {
        await patient(() => fs.writeFile(tmp, text, 'utf8'));
        if (await fs.readFile(tmp, 'utf8') !== text) throw fail('write_failed', '書き込んだ内容を確かめられなかったため、保存しませんでした。');
        await patient(() => fs.rename(tmp, p));
      } catch (e) {
        await fs.rm(tmp).catch(() => {});
        throw e;
      }
      if (await readText(p) !== text) throw fail('changed', 'ほかのアプリが同時に保存したため、保存を確かめられませんでした。もう一度押してください。');
    }

    // 鍵の印は、書くファイルと同じフォルダの locks に置く
    const locks = new Map();
    function lockOf(dir) {
      if (!locks.has(dir)) {
        const at = join(dir, 'locks');
        locks.set(dir, createLock({
          put: async (t) => { await fs.mkdir(at, { recursive: true }); await patient(() => fs.writeFile(join(at, t), '', 'utf8')); },
          list: () => namesIn(at),
          drop: (t) => patient(() => remove(join(at, t))),
          older: async (a, b) => { const [x, y] = [await mtimeOf(join(at, a)), await mtimeOf(join(at, b))]; return x !== null && y !== null ? x - y : 0; },
        }));
      }
      return locks.get(dir);
    }
    const locked = (p, work) => lockOf(dirOf(p)).run(baseOf(p).replace(/\.json$/, ''), work);

    // from: 'main'（本体）・'bak'（本体がなく .bak がある）・'none'（どちらもない）・'broken'（本体が壊れているか、残った .bak が壊れている）
    async function look(p) {
      let main = await readText(p);
      if (main === null && await readText(`${p}.bak`) !== null) { // 前の版は、.bak へ名前を変えてから本体を置く。その間かもしれない
        await sleep(60);
        main = await readText(p);
      }
      const value = main === null ? null : parse(main);
      if (value) return { from: 'main', value, text: main };
      const bak = await readText(`${p}.bak`);
      const old = bak === null ? null : parse(bak);
      if (main === null && old) return { from: 'bak', value: old, text: bak };
      if (main === null && bak === null) return { from: 'none', value: null, text: null };
      return { from: 'broken', main, bak, bakOk: !!old };
    }
    // 壊れた物を直す（鍵を取ってから呼ぶ）。壊れたファイルは名前を変えて残す。途中で止まっても、どちらかは読める順に行う
    async function repair(p, hold, { rescue = () => ({ value: null, count: 0 }), onBroken } = {}) {
      let r = await look(p);
      for (let i = 0; r.from === 'broken' && i < 3; i++) { await sleep(80); r = await look(p); } // 前の版が書いている途中かもしれない
      if (r.from !== 'broken') return r;
      const found = rescue([r.main, r.bak]);
      const value = found.value || (r.bakOk ? parse(r.bak) : null);
      const text = value && JSON.stringify(value);
      const d = new Date();
      const two = (n) => String(n).padStart(2, '0');
      const mark = `.broken-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
      const kept = [];
      const keep = async (from) => { const to = `${from}${mark}`; await patient(() => fs.rename(from, to)); kept.push(to); };
      await hold();
      if (r.bak !== null && !r.bakOk) await keep(`${p}.bak`);
      if (text && !r.bakOk) await replace(`${p}.bak`, text);
      if (r.main !== null) await keep(p);
      if (text) await replace(p, text);
      if (onBroken) onBroken({ kept, count: found.count });
      return { from: text ? 'main' : 'none', value, text };
    }
    async function read(p, opts) {
      const r = await look(p);
      return r.from === 'broken' ? again(() => locked(p, (hold) => repair(p, hold, opts))) : r;
    }
    // old は、書く前の本体の文字（壊れていない時だけ）
    async function write(p, text, old) {
      await replace(p, text);
      if (old && old !== text) await replace(`${p}.bak`, old).catch((e) => console.warn('1 つ前の内容を残せませんでした:', e));
    }
    const update = (p, edit, opts) => again(async () => {
      await fs.mkdir(dirOf(p), { recursive: true });
      return locked(p, async (hold) => {
        const r = await repair(p, hold, opts);
        const next = edit(r.value || {}, r.from);
        if (!next) return r.value;
        await hold();
        await write(p, JSON.stringify(next, null, 1), r.from === 'main' ? r.text : null);
        return next;
      });
    });

    // ---- checklists.json ----
    function createState(dir) {
      const file = join(dir, 'checklists.json');
      let known = null; // 読み込んだ時・保存した時の更新日時（なければ null）
      let broken = null;
      const opts = { rescue: rescueState, onBroken: (b) => { broken = b; } };
      return {
        file,
        // 戻り値 { json（ない時は null）, broken（壊れていた時は { kept, count }） }
        async load() {
          broken = null;
          await fs.mkdir(dir, { recursive: true });
          known = await mtimeOf(file);
          const r = await read(file, opts);
          if (broken) known = await mtimeOf(file);
          return { json: r.text, broken };
        },
        save: (json, force) => again(() => locked(file, async (hold) => {
          const now = await mtimeOf(file);
          if (!force && now !== known) return { ok: false, conflict: true, error: CONFLICT_TEXT };
          const old = now === null ? null : await readText(file);
          const good = old !== null && !!parse(old);
          await hold();
          if (old !== null && !good) await patient(() => fs.rename(file, `${file}.broken-${uid()}`));
          try { await write(file, json, good ? old : null); } catch (e) {
            if (e && e.code === 'changed') return { ok: false, conflict: true, error: CONFLICT_TEXT };
            throw e;
          }
          known = await mtimeOf(file);
          return { ok: true };
        })),
      };
    }

    // ---- 画像の削除 ----
    function createImages(dir) {
      const imagesDir = join(dir, 'images');
      const windowsDir = join(dir, 'open-windows');
      const state = join(dir, 'checklists.json');
      const own = createWindowList({
        write: async (id, record) => { await fs.mkdir(windowsDir, { recursive: true }); await patient(() => fs.writeFile(join(windowsDir, `${id}.json`), JSON.stringify(record), 'utf8')); },
        remove: (id) => remove(join(windowsDir, `${id}.json`)),
      });
      // 使っている画像の名前。確かめられない時は null。窓の記録を先に読む（後で読むと、その間に保存して閉じた窓の画像を見落とす）
      async function used() {
        const out = new Set(own.names());
        for (const name of await namesIn(windowsDir)) {
          const p = join(windowsDir, name);
          if (name === `${own.id}.json`) continue;
          const at = await mtimeOf(p);
          if (at === null) continue;
          if (Date.now() - at > WINDOW_LIFE) { await remove(p); continue; }
          const v = parse(await readText(p) || '');
          if (!v || !Array.isArray(v.images)) return null;
          v.images.forEach((n) => out.add(n));
        }
        const main = await readText(state);
        if (main === null || !parse(main)) return null;
        for (const text of [main, await readText(`${state}.bak`), await readText(join(dir, 'claude-knowledge.json'))]) imageNames(text).forEach((n) => out.add(n));
        return out;
      }
      async function sweep() {
        try {
          // 途中で止まった保存が残した、書きかけのファイル
          for (const name of await namesIn(dir)) {
            if (!/^(checklists|claude-knowledge)\.json(\.bak)?\.[a-z0-9-]+\.tmp$/.test(name)) continue;
            const at = await mtimeOf(join(dir, name));
            if (at !== null && Date.now() - at > DAY) await remove(join(dir, name));
          }
          await sweepImages({
            images: async () => {
              const out = [];
              for (const name of (await namesIn(imagesDir)).filter((n) => IMG_NAME_RE.test(n))) out.push({ name, addedAt: () => mtimeOf(join(imagesDir, name)) });
              return out;
            },
            used,
            remove: (x) => remove(join(imagesDir, x.name)),
          });
        } catch (e) {
          console.warn('使っていない画像の削除に失敗しました（次の起動で再試行します）:', e);
        }
      }
      return { open: own.open, note: own.note, close: own.close, sweep };
    }
    return { read, update, createState, createImages };
  }

  // ---- この窓で使った画像の記録 ---------------------------------------------------------
  // 開いてから使った画像の名前をすべて覚える（元に戻す・やり直しで戻る内容、保存していない内容、反映の途中の画像を含む）。
  // ほかの窓は、この記録にある画像を消さない。読み込む前は images を null にし、その間は、ほかの窓は何も消さない
  function createWindowList({ write, remove }) {
    const id = uid();
    const names = new Set();
    let state = 'closed'; // 'opening'（読み込む前）・'open'
    let timer = null;
    let beat = null;
    let chain = Promise.resolve();
    const publish = () => {
      timer = null;
      const work = async () => {
        if (state === 'closed') return;
        await write(id, { at: Date.now(), images: state === 'open' && names.size <= MAX_NAMES ? [...names] : null });
      };
      chain = chain.then(work).catch((e) => console.warn('使っている画像の記録を書けませんでした:', e));
      return chain;
    };
    const quiet = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t; };
    return {
      id,
      names: () => names,
      // 読み込む前に呼び、読み込んだ後に note(json, true) を呼ぶ
      open() {
        state = 'opening';
        if (!beat) beat = quiet(setInterval(publish, WINDOW_BEAT));
        return publish();
      },
      note(text, loaded) {
        const before = names.size;
        imageNames(text).forEach((n) => names.add(n));
        if (loaded) state = 'open';
        if (state !== 'closed' && (loaded || names.size !== before) && !timer) timer = quiet(setTimeout(publish, loaded ? 0 : 300));
      },
      close() {
        if (state === 'closed') return Promise.resolve();
        state = 'closed';
        clearInterval(beat);
        beat = null;
        chain = chain.then(() => (state === 'closed' ? remove(id) : null)).catch(() => {});
        return chain;
      },
    };
  }

  // 使っていない画像を消す。images() は [{ name, addedAt }]（addedAt は加えた時刻か、時刻を返す関数。時刻がない時は null）。
  // used() は、呼ぶたびに読み直した「使っている画像の名前」。確かめられない時は、どちらも null を返す。どこかで失敗した時は、そこで止める
  async function sweepImages({ images, used, stamp, remove }) {
    const all = await images();
    let live = all && all.length ? await used() : null;
    if (!live) return 0;
    const old = [];
    let stamped = 0;
    for (const x of all) {
      if (live.has(x.name)) continue;
      const at = typeof x.addedAt === 'function' ? await x.addedAt() : x.addedAt;
      if (!Number.isFinite(at)) {
        if (stamp && stamped < MAX_REMOVE) { await stamp(x); stamped += 1; } // 初めて見つけた時刻を書き、今回は消さない
      } else if (Date.now() - at >= DAY) old.push(x);
      if (old.length >= MAX_REMOVE) break;
    }
    let removed = 0;
    for (let i = 0; i < old.length; i++) {
      if (i % 10 === 0) live = await used(); // 消す直前に読み直す
      if (!live) return removed;
      if (live.has(old[i].name)) continue;
      await remove(old[i]);
      removed += 1;
    }
    return removed;
  }

  return { createLock, createFiles, createWindowList, sweepImages, rescueState, rescueKnowledge, imageNames, again, fail, uid, CONFLICT_TEXT, DAY, WINDOW_LIFE };
});
