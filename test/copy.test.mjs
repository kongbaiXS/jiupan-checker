import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCopier } from '../src/copyout.mjs';
import { withWorld } from './fakes.mjs';

const EFG = { drives: { E: {}, F: {}, G: { fs: 'FAT32', usn: false } } };
const T = (name, fn) => test(`42 ${name}`, () => withWorld(EFG, async (w) => {
  const app = w.boot();
  const copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io });
  const copy = async (dest, o = {}) => {
    const p = await copier.plan({ dest, ...o });
    if (!p.ok) return { p, codes: p.problems.map((x) => x.code) };
    copier.start(p.copyId); await copier.idle();
    return { p, v: copier.view() };
  };
  await fn(w, app, copy, copier);
}));

T('keeps the folder structure and modified times, copes with a file already named like a leftover, and turns green only after another check', async (w, app, copy) => {
  w.write('E:\\old\\x', 'content x'); w.write('E:\\old\\x.unfinished-copy', 'content of partial'); w.write('E:\\old\\深\\层\\y.txt', 'yy'); w.write('E:\\old\\has', 'has');
  w.write('F:\\lib\\has', 'has'); w.write('F:\\keep\\old.txt', 'untouched');
  fs.utimesSync(w.path('E:\\old\\深\\层\\y.txt'), 1.5e9, 1.5e9);
  let r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.counts.only, 3);
  const { v } = await copy('F:\\keep');
  assert.equal(v.status, 'done', v.title); assert.deepEqual([v.done, v.failed], [3, 0]);
  assert.match(v.destPath, /^F:\\keep\\Copied from old \d{4}-\d\d-\d\d \d{6}$/);
  const d = v.destPath;
  assert.equal(String(w.read(`${d}\\x`)), 'content x'); assert.equal(String(w.read(`${d}\\x.unfinished-copy`)), 'content of partial');
  assert.equal(String(w.read(`${d}\\深\\层\\y.txt`)), 'yy'); assert.equal(fs.statSync(w.path(`${d}\\深\\层\\y.txt`)).mtimeMs, 1.5e12);
  assert.equal(w.exists(`${d}\\has`), false); assert.equal(String(w.read('F:\\keep\\old.txt')), 'untouched');
  const list = String(w.read(`${d}\\Copy list.csv`)); assert.ok(list.startsWith('\uFEFF')); assert.equal(list.trim().split('\r\n').length, 4);
  assert.equal(app.engine.view().verdict, 'KEEP', 'copying alone leaves the result as it is'); assert.equal(v.covered, false);
  r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib', d] });
  assert.equal(r.view.counts.only, 1, 'names ending in .unfinished-copy never count as copies');
  w.remove('E:\\old\\x.unfinished-copy');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib', d] })).view.verdict, 'CLEAR');
});

T('the destination may not be in the candidate or in a place due to be cleared', async (w, app, copy) => {
  w.write('E:\\old\\a', 'a'); w.write('E:\\two\\b', 'b'); w.mkdir('F:\\lib'); w.mkdir('E:\\old\\sub');
  await app.check({ cand: 'E:\\two', refs: ['F:\\lib'] });
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  for (const [d, code] of [['E:\\old', 'DEST_INSIDE'], ['E:\\old\\sub', 'DEST_INSIDE'], ['E:\\two', 'DEST_PROMISED']]) assert.deepEqual((await copy(d)).codes, [code], d);
  assert.deepEqual((await copy('F:\\nope')).codes, ['NOT_FOUND']);
  w.drives.get('F').free = 1000;
  assert.deepEqual((await copy('F:\\lib')).codes, ['NO_SPACE']);
});

T('bad writes, a full drive, a lost disk, and a source file changing midway', async (w, app, copy) => {
  for (const n of ['a', 'b', 'c']) w.write(`E:\\old\\${n}`, n.repeat(100)); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const err = (code) => Object.assign(new Error(code), { code });
  w.onCall = (op, p) => { if (op === 'open' && p.endsWith('b.unfinished-copy') && w.exists(p)) fs.writeFileSync(w.path(p), 'z'.repeat(100)); };
  let { v } = await copy('F:\\lib');
  assert.deepEqual([v.status, v.done, v.failed], ['done', 2, 1]); assert.match(v.failures[0].text, /don’t match/);
  assert.equal(w.exists(`${v.destPath}\\b`), false); assert.equal(w.exists(`${v.destPath}\\b.unfinished-copy`), true);
  let n = 0;
  w.onCall = (op) => { if (op === 'write' && ++n === 2) throw err('ENOSPC'); };
  ({ v } = await copy('F:\\lib')); assert.deepEqual([v.status, v.done], ['failed', 1]); assert.match(v.title, /destination drive is full/);
  n = 0;
  w.onCall = (op) => { if (op === 'write' && ++n === 2) w.drives.get('F').online = false; };
  ({ v } = await copy('F:\\lib')); w.drives.get('F').online = true; assert.equal(v.status, 'failed');
  w.onCall = (op, p) => { if (op === 'write' && p.endsWith('c.unfinished-copy')) fs.appendFileSync(w.path('E:\\old\\c'), '!'); };
  ({ v } = await copy('F:\\lib')); assert.equal(v.failed, 1); assert.match(v.failures[0].path, /old\\c$/);
});

T('online-only files are never touched; unconfirmed ones are tried only when ticked', async (w, app, copy) => {
  w.write('E:\\old\\cloud', 'c'.repeat(9000)); w.write('E:\\old\\busy', 'bbbb'); w.write('E:\\old\\only', 'o'); w.write('F:\\lib\\busy', 'bbbb'); w.attr.set('E:\\old\\cloud', 0x400000);
  w.patchStat = (p, st) => { if (p === 'E:\\old\\cloud') st.blocks = 0n; };
  const fd = fs.openSync(w.path('E:\\old\\busy'), 'r+');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  fs.closeSync(fd);
  w.opens.length = 0;
  assert.equal((await copy('F:\\lib')).v.done, 1);
  const { v } = await copy('F:\\lib', { includeUnsure: true });
  assert.deepEqual([v.done, v.failed], [2, 0]);
  assert.ok(!w.opens.some((p) => p.endsWith('cloud')));
});

T('FAT32 can not hold files of 4 GB', async (w, app, copy, copier) => {
  w.write('E:\\old\\big', 'x'); w.write('E:\\old\\small', 'yy'); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  app.db.exec(`UPDATE entries SET size=4294967295 WHERE name='big'`);
  const p = await copier.plan({ dest: 'G:\\' });
  assert.deepEqual([p.ok, p.count, p.tooBig], [true, 1, ['E:\\old\\big']]);
});
