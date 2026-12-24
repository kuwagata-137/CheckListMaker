// claude-copy.js — 手本の文を写したかの判定（CLMCopy。画面に依存しない処理。使うのは claude-examples.js の写しの検査）
//
// 仕様: docs/design-ai-editing.md 10.4。
// 手本と 30 字以上同じ並びを見つけ、元の文（編集する手順書・指示・添付資料）にない部分だけを調べる。
// 元の文にない部分が、文末・送り仮名・記号・区切りの違いだけの時は、写しとしない。手本にしかない内容（名称・数値・操作）が入った時は、写しとする。
//
// 関数一覧
//   create({ example, visible, textOf })   example: 手本の文の並び（伏せた文も含める）。visible: 手本の文を、伏せずに Claude に渡す依頼か。textOf(html): 文字にする関数
//     → source(texts)                      元の文の索引を作る（初めて調べる時に作る）
//     → find(text, sources, { caution })   写した所の文。ない時は空。sources は source の戻り値の並び。caution は、注意の欄の文か
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CLMCopy = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const LIMIT = { copy: 30, part: 6, gap: 12, kept: 0.6 }; // 写しとする長さ、元の文と同じとみなす最短の長さ、元の文にない部分の 1 か所の長さ、元の文と同じ部分の割合
  const URLS = /https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/g;
  const URL_MARK = '\u0001';
  const LINES = /[\p{P}\p{S}ー]{4,}/gu; // 「-----」「＝＝＝＝」「……」などの線
  const TOKENS = /[0-9]+(?:[.,:/-][0-9]+)*|[a-z][a-z0-9_]*|[\p{Script=Katakana}ー]+|[\p{Script=Han}〇々]+/gu;
  const HAN = /[\p{Script=Han}〇々]/u;
  const KANA = /[ぁ-ゖ]/;
  // どの手順書にもある語。これだけでは、手本の内容を写したことにならない
  const COMMON = new Set(['確認', '確', '必', '場合', '時', '後', '前', '次', '事', '行', '方', '下', '願', '致', '上', '同', '以下', '以上']);
  // 文末と、語をつなぐ所に使う漢字の語。元の文の、この語だけがなくなった時は、内容が替わったとしない（「押した後に」→「押してから」）
  const LOOSE = new Set(['後', '時', '際', '事', '方', '上', '下', '致', '願', '場合', '度']);
  // 注意の決まり文句に使う語（画面の操作に共通の語だけ。物・場所・人・部署の名前は入れない）
  const STOCK = new Set([...COMMON, '押', '入力', '内容', '取', '消', '取消', '保存', '元', '戻', '注意', '操作', '画面', 'ボタン', 'キー', 'データ', '絶対', '途中', '開', '閉', '削除', '変更',
    '処理', '中', '終', '終了', '完了', '間違', '誤', '正', '一度', '度', '二度', '再度', '十分', '際', '前回', '最後', '最初', '始', '実行', '選', '選択', '登録', '更新', '続', '作業', '他', '以外', '直', '直前', '直後', '有無']);
  // 文末と、語をつなぐ所に使うひらがな
  const GRAMMAR = ['しませんでした', 'しません', 'しました', 'しましょう', 'します', 'しない', 'しながら', 'した', 'して', 'しろ', 'し', 'する', 'すれば', 'せず', 'せよ', 'され', 'させ', 'できません', 'できます', 'できない', 'できる', 'でき',
    'ませんでした', 'ません', 'ました', 'ましょう', 'ます', 'です', 'でした', 'でしょう', 'である', 'であり', 'だった', 'ください', 'くださ', 'いただき', 'いただく', 'ほしい', 'なさい',
    'から', 'まで', 'より', 'ので', 'のに', 'ため', 'とき', 'こと', 'もの', 'よう', 'うえ', 'あと', 'まま', 'ながら', 'たり', 'だり', 'れば', 'なら', 'だけ', 'ほど', 'など', 'ごと', 'ずつ',
    'ある', 'あり', 'あれば', 'いる', 'いて', 'いた', 'おき', 'おく', 'なる', 'なり', 'なった', 'なく', 'ない', 'また', 'または', 'および', 'そして', 'その', 'この', 'それ', 'これ', 'まず', 'つぎに', 'もう', 'なお', 'ご', 'お',
    'を', 'に', 'は', 'が', 'の', 'で', 'と', 'も', 'や', 'へ', 'か', 'ね', 'よ', 'て', 'た', 'だ', 'る', 'ず'].join('|');
  const PLAIN = new RegExp(`^(?:${GRAMMAR})*$`);
  const AFTER_HAN = new RegExp(`^[ぁ-ゖ]{0,3}(?:${GRAMMAR})*$`); // 漢字の後は、送り仮名を 3 字まで許す
  const NOT = /ない|なく|なかっ|なけれ|ません|ず(?!つ)|禁/;
  const kindOf = (ch) => (/[0-9]/.test(ch || '') ? 'number' : /[a-z]/.test(ch || '') ? 'latin' : '');

  function create({ example = [], visible = false, textOf = String }) {
    // 空白・改行・全角と半角・大文字と小文字の違いを除く。URL は 1 字の印に、記号の線は空に替える（どちらも、手本の文を写した印にならない）
    const fold = (text) => textOf(String(text)).normalize('NFKC').toLowerCase();
    const flat = (text) => fold(text).replace(URLS, URL_MARK).replace(LINES, '').replace(/\s+/g, '');
    const urlsOf = (text) => (fold(text).match(URLS) || []);
    const pieces = new Set(); // 手本の 30 字の並び
    const parts = new Set(); // 手本の 6 字の並び。元の文の索引を、これだけに絞る
    const urls = new Set();
    const seen = new Set();
    for (const t of example) {
      const x = flat(t);
      if (seen.has(x)) continue; // 伏せる所がない文は、伏せた文と同じ
      seen.add(x);
      for (let i = 0; i + LIMIT.copy <= x.length; i++) pieces.add(x.slice(i, i + LIMIT.copy));
      for (let i = 0; i + LIMIT.part <= x.length; i++) parts.add(x.slice(i, i + LIMIT.part));
      if (visible) urlsOf(t).filter((u) => u.length >= LIMIT.copy).forEach((u) => urls.add(u));
    }

    function source(texts) {
      let made = null;
      const make = () => {
        const all = [...new Set(texts.map(flat))].filter(Boolean).join('\n');
        const at = new Map();
        for (let i = 0; i + LIMIT.part <= all.length; i++) {
          const p = all.slice(i, i + LIMIT.part);
          if (parts.has(p)) { const list = at.get(p); if (list) list.push(i); else at.set(p, [i]); }
        }
        return { all, at, urls: new Set(texts.flatMap(urlsOf)) };
      };
      return () => (made = made || make());
    }

    // 元の文と同じ、最も長い並び。{ length, at: [元の文, 位置] の並び, joined }。joined は、before（前の並び）と同じ文の続きか。続きがある時は、長さより優先する
    function longest(t, i, sources, before) {
      let best = { length: 0, at: [], joined: false };
      for (const s of sources) {
        for (const p of s.at.get(t.slice(i, i + LIMIT.part)) || []) {
          const head = kindOf(t[i]);
          if (head && kindOf(s.all[p - 1]) === head && s.all[p - 1] !== t[i - 1]) continue; // 数・英字の途中から同じ
          let n = LIMIT.part;
          while (i + n < t.length && t[i + n] === s.all[p + n]) n += 1;
          const tail = kindOf(t[i + n - 1]);
          if (tail && (kindOf(t[i + n]) === tail || kindOf(s.all[p + n]) === tail)) while (n > 0 && kindOf(t[i + n - 1]) === tail) n -= 1; // 数・英字の途中まで同じ
          if (n < LIMIT.part - 2) continue;
          const joined = before.at.some(([all, q]) => all === s.all && follows(all, q + before.length, p));
          if (joined < best.joined) continue;
          if (joined > best.joined || n > best.length) best = { length: n, at: [[s.all, p]], joined }; else if (n === best.length) best.at.push([s.all, p]);
        }
      }
      return best;
    }
    // 元の文 all の [from, to) が、つなぎの語だけか（続く 2 つの並びの間で、内容の語が落ちていないか）
    const follows = (all, from, to) => to >= from && to - from <= LIMIT.gap && !all.slice(from, to).includes('\n') && (all.slice(from, to).match(TOKENS) || []).every((x) => LOOSE.has(x));
    // 元の文の続きに、[from, to) の語が同じ順にあるか（「確認した後に押印する」→「確認してから押印します」の「押印」）
    const goesOn = (t, from, to, before) => {
      const words = tokensOf(t, from, to).map((x) => x.text).filter((x) => !LOOSE.has(x));
      return before.at.some(([all, p]) => {
        const rest = (/^[^\n。]*/.exec(all.slice(p + before.length, p + before.length + LIMIT.gap * 2))[0].match(TOKENS) || []).filter((x) => !LOOSE.has(x));
        return words.every((x, i) => rest[i] === x);
      });
    };
    // 間に入った [from, to) の句が、文末の送り仮名を除いて、元の文にそのままあるか（短い手順をつないだ時）
    const phrases = (t, from, to, sources) => t.slice(from, to).split(/[^\p{L}\p{N}ー々〇]+/u).map((x) => x.replace(/^[ぁ-ゖ]+|[ぁ-ゖ]+$/g, '')).filter((x) => x && !COMMON.has(x)).every((x) => sources.some(({ all }) => all.includes(x)));
    // 並びの後ろ（前）で、元の文の区切り（句読点・欄の終わり）に着くか
    const closed = (x) => !x.at.length || x.at.some(([all, p]) => /^(?:[ぁ-ゖ]|[後時際事方上下致願])*(?:$|[^ぁ-ゖ\p{Script=Han}\p{Script=Katakana}ーa-z0-9〇「［[])/u.test(all.slice(p + x.length, p + x.length + LIMIT.gap)));
    const opened = (x) => !x.at.length || x.at.some(([all, p]) => /(?:^|[^ぁ-ゖ\p{Script=Han}\p{Script=Katakana}ーa-z0-9〇」］\]])[ぁ-ゖ]{0,4}$/u.test(p > LIMIT.gap ? all.slice(p - LIMIT.gap, p) : `\n${all.slice(0, p)}`));
    const tokensOf = (t, from, to) => [...t.matchAll(TOKENS)].map((m) => ({ text: m[0], from: m.index, to: m.index + m[0].length })).filter((x) => x.from < to && x.to > from);
    // 語が、元の文にあるか。数は後ろの 1 語（単位）も、1 字の漢字は後ろの送り仮名も合わせて調べる
    function known(t, x, sources) {
      const kind = kindOf(x.text[0]);
      const next = t[x.to] || '';
      if (kind === 'number' && !(HAN.test(next) || /[a-z%\p{Script=Katakana}]/u.test(next))) return false;
      const word = kind === 'number' || (x.text.length === 1 && KANA.test(next)) ? x.text + next : x.text;
      return sources.some(({ all }) => {
        for (let p = all.indexOf(word); p >= 0; p = all.indexOf(word, p + 1)) {
          if (kind ? kindOf(all[p - 1]) !== kind && (kind === 'number' ? !/[.,:/-]/.test(all[p - 1] || '') : kindOf(all[p + word.length]) !== kind) : x.text.length > 1 || !HAN.test(all[p - 1] || '')) return true;
        }
        return false;
      });
    }
    // ひらがなが、文末・送り仮名・つなぎの語だけか
    function plainKana(t, from, to) {
      for (const m of t.slice(from, to).matchAll(/[ぁ-ゖ]+/g)) {
        let a = from + m.index;
        let b = a + m[0].length;
        const inside = a === from && KANA.test(t[a - 1] || ''); // ひらがなの並びの途中から始まる
        if ((inside ? AFTER_HAN : HAN.test(t[a - 1] || '') ? AFTER_HAN : PLAIN).test(m[0]) && !inside) continue;
        while (KANA.test(t[a - 1] || '')) a -= 1;
        while (KANA.test(t[b] || '')) b += 1;
        if (!(HAN.test(t[a - 1] || '') ? AFTER_HAN : PLAIN).test(t.slice(a, b)) && !(inside && PLAIN.test(m[0]))) return false;
      }
      return true;
    }
    // 打ち消しが変わっていないか（「押印しない」を「押印します」にした時は、文末の違いとしない）
    const ending = (t, at) => { let to = at; while (to < t.length && to < at + LIMIT.gap && KANA.test(t[to])) to += 1; return t.slice(Math.max(0, at - 3), to); };
    const sameSense = (t, i, before) => !before.at.length || before.at.some(([all, p]) => NOT.test(ending(t, i)) === NOT.test(ending(all, p + before.length)));

    // 手本と同じ並び [from, to) が、元の文に、文末・送り仮名・記号・区切りの違いだけを加えた物か
    function rewritten(t, from, to, sources) {
      let kept = 0;
      let i = from;
      let gap = from;
      const NONE = { length: 0, at: [], joined: false };
      let before = NONE;
      // つなぎ目が正しいか。同じ文の続きか、元の文の区切りでつないだ時だけ許す。間に語がある時は、前後のどちらも区切りの時だけ許す（文の途中の語のすり替えを、文末の違いとしない）
      const joins = (end, next) => next.joined || (tokensOf(t, gap, end).some((x) => x.from >= gap) ? ((closed(before) && phrases(t, gap, end, sources)) || goesOn(t, gap, end, before)) && opened(next) : !before.length || !next.length || closed(before) || opened(next));
      const fits = (end, next = NONE) => (end === gap || (end - gap <= LIMIT.gap && sameSense(t, gap, before) && tokensOf(t, gap, end).every((x) => COMMON.has(x.text) || known(t, x, sources)) && plainKana(t, gap, end))) && joins(end, next);
      while (i < to) {
        const x = longest(t, i, sources, before);
        if (!x.length || !fits(i, x)) { i += 1; if (i - gap > LIMIT.gap) return false; continue; } // つながらない並びは使わず、後ろを探す
        kept += Math.min(to, i + x.length) - i;
        i += x.length;
        gap = i;
        before = x;
      }
      return fits(Math.max(gap, Math.min(i, to))) && kept >= (to - from) * LIMIT.kept;
    }
    // 注意の決まり文句か。画面の操作に共通の語だけで、「」の中の名前は、元の文にある時
    function stock(t, from, to, sources) {
      const names = [...t.matchAll(/「([^「」]+)」/g)].map((m) => ({ text: m[1], from: m.index, to: m.index + m[0].length })).filter((x) => x.from < to && x.to > from);
      if (!names.every((x) => sources.some(({ all }) => all.includes(x.text)))) return false;
      const rest = tokensOf(t, from, to).filter((x) => !names.some((n) => x.from >= n.from && x.to <= n.to));
      return rest.every((x) => STOCK.has(x.text)) && !t.slice(from, to).includes(URL_MARK) && plainKana(t.replace(/「[^「」]+」/g, (s) => '」'.repeat(s.length)), from, to);
    }

    function find(text, sourcesOf, { caution = false } = {}) {
      const t = flat(text);
      let sources = null;
      const ready = () => (sources = sources || sourcesOf.map((s) => s()));
      if (urls.size) for (const u of urlsOf(text)) if (urls.has(u) && !ready().some((s) => s.urls.has(u))) return u;
      for (let i = 0; i + LIMIT.copy <= t.length; i++) {
        if (!pieces.has(t.slice(i, i + LIMIT.copy))) continue;
        let to = i + LIMIT.copy;
        while (to < t.length && pieces.has(t.slice(to + 1 - LIMIT.copy, to + 1))) to += 1;
        if (!rewritten(t, i, to, ready()) && !(caution && stock(t, i, to, ready()))) return t.slice(i, to).replaceAll(URL_MARK, 'URL');
        i = to - LIMIT.copy; // 次の並びは、この並びの外の字を含む
      }
      return '';
    }
    return { source, find };
  }

  return { create, LIMIT };
});
