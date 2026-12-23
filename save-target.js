// save-target.js — ファイルの出力の保存先（デスクトップ版。v1.3.0。docs/spec-v1.3.0.md の「時間がたってから動く処理」）
//
// 保存の窓は、利用者が出力を押した時に、すぐに開く。画像の読み込みやファイルの作成の後に開くと、利用者がほかの欄で打っている途中に、
// OS の窓が入力先を奪うため。画面（index.html）は、choose で保存先を選んでもらってから中身を作り、write で書く。
//
//   choose(win, { kind, title })  保存の窓を開く。戻り値は { ticket, name } か { canceled: true }
//   write(ticket, data)           選んだファイルに書く。data は Buffer・文字列・それを作る関数。戻り値は { saved, name, ticket } か { error }
//   open(ticket)                  保存したファイルを、既定のアプリで開く（終わりの通知の［開く］）
//   drop(ticket)                  中身を作れなかった時に、保存先を忘れる。ファイルには触れない
//
// 画面から渡されたパスには書かない（保存の窓で選んだファイルだけに書く）。書く時は、同じフォルダの別の名前に書き終えてから置き換える。
// 途中で失敗しても、選んだファイルの前の内容は残り、空のファイルも残らない。
'use strict';
const path = require('path');

const KINDS = {
  docx: { label: 'Word (.docx)', ext: 'docx', filter: 'Word 文書' },
  xlsx: { label: 'Excel (.xlsx)', ext: 'xlsx', filter: 'Excel ブック' },
  csv: { label: 'CSV', ext: 'csv', filter: 'CSV ファイル' },
  html: { label: 'HTML', ext: 'html', filter: 'HTML 文書' },
  pdf: { label: 'PDF', ext: 'pdf', filter: 'PDF 文書' },
  json: { label: 'JSON', ext: 'json', filter: 'JSON ファイル' },
};
const safeName = (title) => String(title || 'checklist').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'checklist';
const IN_USE = 'ファイルに書き込めませんでした。同じ名前のファイルをほかのアプリで開いている時は、閉じてからもう一度お試しください。';
const WRITE_ERRORS = { EBUSY: IN_USE, EPERM: IN_USE, EACCES: IN_USE, ENOENT: '保存先のフォルダが見つかりませんでした。保存先を選び直してください。', ENOSPC: 'ディスクの空きが足りないため、書き込めませんでした。' };
const EXPIRED = '保存先を選び直してください。';

function createSaveTargets({ showSaveDialog, openPath, fs = require('fs') }) {
  const targets = new Map(); // ticket → { file, saved }
  let seq = 0;

  async function choose(win, { kind, title } = {}) {
    const k = KINDS[kind];
    if (!k) return { error: `「${kind}」の形式では保存できません。` };
    const { canceled, filePath } = await showSaveDialog(win, {
      title: `${k.label} として保存`,
      defaultPath: `${safeName(title)}.${k.ext}`,
      filters: [{ name: k.filter, extensions: [k.ext] }],
    });
    if (canceled || !filePath) return { canceled: true };
    seq += 1;
    const ticket = `save-${seq}`;
    targets.set(ticket, { file: filePath, saved: false });
    return { ticket, name: path.basename(filePath) };
  }

  async function write(ticket, data) {
    const t = targets.get(ticket);
    if (!t || t.saved) return { error: EXPIRED };
    const part = `${t.file}.${process.pid}-${ticket}.tmp`;
    try {
      const body = typeof data === 'function' ? await data() : data;
      if (body == null || !body.length) throw new Error('出力する内容が空です。');
      await fs.promises.writeFile(part, body);
      await fs.promises.rename(part, t.file);
      t.saved = true;
      return { saved: true, name: path.basename(t.file), ticket };
    } catch (e) {
      targets.delete(ticket);
      await fs.promises.rm(part, { force: true }).catch(() => {});
      if (e && e.code) console.error('ファイルに書き込めませんでした:', t.file, e);
      return { error: (e && WRITE_ERRORS[e.code]) || (e && e.code ? 'ファイルに書き込めませんでした。' : String((e && e.message) || e)) };
    }
  }

  async function open(ticket) {
    const t = targets.get(ticket);
    if (!t || !t.saved) return { error: EXPIRED };
    const err = await openPath(t.file); // 成功なら空文字
    return err ? { error: err } : { ok: true };
  }
  const drop = (ticket) => { targets.delete(ticket); return { ok: true }; };
  return { choose, write, open, drop };
}

module.exports = { createSaveTargets, KINDS, safeName };
