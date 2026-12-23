'use strict';
// ファイルの出力の保存先（save-target.js。docs/spec-v1.3.0.md の「時間がたってから動く処理」）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSaveTargets, safeName } = require('../save-target');

function setup(t, answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clm-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  const opened = [];
  const targets = createSaveTargets({ showSaveDialog: async (_w, o) => { asked.push(o); return answer ? answer(dir) : { canceled: false, filePath: path.join(dir, path.basename(o.defaultPath)) }; }, openPath: async (f) => { opened.push(f); return ''; } });
  return { dir, asked, opened, targets, names: () => fs.readdirSync(dir).sort() };
}

test('保存先を選んだ時は、まだファイルを作らない。書き終えた時だけ、開ける', async (t) => {
  const s = setup(t);
  const { ticket, name } = await s.targets.choose(null, { kind: 'docx', title: '月次/締め' });
  assert.equal(name, '月次_締め.docx');
  assert.deepEqual(s.names(), []);
  assert.ok((await s.targets.open(ticket)).error, '書く前は開けない');
  assert.deepEqual(await s.targets.write(ticket, Buffer.from('中身')), { saved: true, name, ticket });
  assert.deepEqual(s.names(), [name]);
  assert.deepEqual(await s.targets.open(ticket), { ok: true });
  assert.deepEqual(s.opened, [path.join(s.dir, name)]);
  assert.ok((await s.targets.write(ticket, 'x')).error, '同じ保存先に 2 回は書かない');
});
test('中身を作る途中で失敗しても、選んだファイルの前の内容を残し、空のファイルや途中のファイルを残さない', async (t) => {
  const s = setup(t);
  for (const bad of [async () => { throw new Error('作れない'); }, '', Buffer.alloc(0), async () => null]) {
    const { ticket, name } = await s.targets.choose(null, { kind: 'pdf', title: '前からある' });
    fs.writeFileSync(path.join(s.dir, name), '前の内容');
    assert.ok((await s.targets.write(ticket, bad)).error);
    assert.equal(fs.readFileSync(path.join(s.dir, name), 'utf8'), '前の内容');
    assert.deepEqual(s.names(), [name]);
    fs.rmSync(path.join(s.dir, name));
    const again = await s.targets.choose(null, { kind: 'pdf', title: '新しい' });
    await s.targets.write(again.ticket, bad);
    assert.deepEqual(s.names(), []);
  }
});
test('キャンセル・知らない形式・取りやめた保存先・知らない番号には、書かない', async (t) => {
  const s = setup(t, () => ({ canceled: true }));
  assert.deepEqual(await s.targets.choose(null, { kind: 'csv', title: 'x' }), { canceled: true });
  assert.ok((await s.targets.choose(null, { kind: 'exe', title: 'x' })).error);
  assert.equal(s.asked.length, 1);
  const u = setup(t);
  const { ticket } = await u.targets.choose(null, { kind: 'csv', title: 'x' });
  u.targets.drop(ticket);
  assert.ok((await u.targets.write(ticket, 'x')).error);
  assert.ok((await u.targets.write('/etc/x', 'x')).error);
  assert.deepEqual(u.names(), []);
});
test('書き込めない時は、理由を日本語で返す', async (t) => {
  const s = setup(t, (dir) => ({ filePath: path.join(dir, 'ない', 'x.csv') }));
  const { ticket } = await s.targets.choose(null, { kind: 'csv', title: 'x' });
  assert.deepEqual(await s.targets.write(ticket, 'x'), { error: '保存先のフォルダが見つかりませんでした。保存先を選び直してください。' });
});
test('ファイル名に使えない文字と、長い題', () => {
  assert.equal(safeName('a\\b:c*?"<>|'), 'a_b_c______');
  assert.equal(safeName(''), 'checklist');
  assert.equal(safeName('あ'.repeat(300)).length, 120);
});
