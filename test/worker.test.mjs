import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { copyOne, hashFile, provePair, realEnv } from '../src/worker.mjs';
import { identOf } from '../src/winpath.mjs';
import { createPool } from '../src/pool.mjs';
import { withWorld } from './fakes.mjs';

const F = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const task = (p, o = {}) => {
  const st = fs.lstatSync(p, { bigint: true });
  return { id: 1, path: p, ident: identOf(st, F), idFields: F, size: Number(st.size), blocks: Number(st.blocks), fs: 'NTFS', mtimeMs: Number(st.mtimeMs), gateAt: Date.now(), ...o };
};
const env = { ...realEnv, sleep: () => {} };

test('19 changed while being read: none of the four ways yields a fingerprint', async () => {
  await withWorld({ drives: { E: {} } }, async (w) => {
    const ways = {
      rewrite: (p) => { const fd = fs.openSync(p, 'r+'); fs.writeSync(fd, 'ZZ', 0); fs.closeSync(fd); },
      append: (p) => fs.appendFileSync(p, 'more'),
      truncate: (p) => fs.truncateSync(p, 10),
      replace: (p) => { fs.renameSync(p, `${p}.old`); fs.writeFileSync(p, Buffer.alloc(3 << 20, 1)); },
    };
    for (const [name, change] of Object.entries(ways)) {
      const p = w.write(`E:\\${name}`, Buffer.alloc(3 << 20, 1));
      let n = 0;
      const io = { ...fs, readSync: (...a) => { if (++n === 2) change(p); return fs.readSync(...a); } };
      assert.equal(hashFile(task(p), io, env).r, 'changed', name);
    }
    const p = w.write('E:\\fine', 'fine');
    assert.equal(hashFile(task(p), fs, env).r, 'ok');
    assert.equal(hashFile(task(p, { gateAt: Date.now() - 10_001 }), { ...fs, openSync: () => assert.fail('it should not be opened') }, env).r, 'expired');
    assert.equal(hashFile(task(p, { gateAt: NaN }), fs, env).r, 'expired');
  });
});

test('no open handles are left after verification', async () => {
  await withWorld({ drives: { E: {} } }, async (w) => {
    const a = w.write('E:\\a', 'x'); const b = w.write('E:\\b', 'x'); w.hardlink('E:\\a', 'E:\\h');
    let open = 0;
    const io = { ...fs, openSync: (...x) => { const fd = fs.openSync(...x); open++; return fd; }, closeSync: (fd) => { open--; fs.closeSync(fd); } };
    const c = task(a); const wt = task(b); const h = task(w.path('E:\\h'));
    assert.equal(provePair(c, wt, io, env), 'ok'); assert.equal(open, 0);
    assert.equal(provePair(c, h, io, env), 'same_file'); assert.equal(open, 0);
    const hold = fs.openSync(a, 'r');
    assert.equal(provePair(c, wt, io, env), 'c_busy'); assert.equal(open, 0);
    fs.closeSync(hold);
    assert.equal(provePair({ ...c, ident: 'x' }, wt, io, env), 'c_changed');
    assert.equal(provePair(c, { ...wt, ident: 'x' }, io, env), 'w_changed');
  });
});

test('thread pool: limit on parallel tasks, aborting, errors', async () => {
  await withWorld({ drives: { E: {} } }, async (w) => {
    const pool = createPool({ size: 4 });
    const tasks = Array.from({ length: 30 }, (_, i) => task(w.write(`E:\\${i}`, `n${i}`)));
    const r = await Promise.all(tasks.map((t) => pool.run('hash', t, 'd', 2)));
    assert.ok(r.every((x) => x.r === 'ok' && Buffer.isBuffer(x.sha)));
    assert.equal(new Set(r.map((x) => x.sha.toString('hex'))).size, 30);
    const big = task(w.write('E:\\big', Buffer.alloc(200 << 20)));
    const running = pool.run('hash', big, 'd', 1);
    const queued = pool.run('hash', tasks[0], 'd', 1);
    setTimeout(() => pool.abort(), 60);
    assert.deepEqual([(await running).r, (await queued).r], ['aborted', 'aborted']);
    assert.equal((await pool.run('hash', { ...tasks[1], gateAt: Date.now() }, 'd', 1)).r, 'ok', 'still usable after aborting');
    await assert.rejects(pool.run('nope', {}, 'd', 1));
    await pool.close();
  });
});

test('copying a big file: writing and reading back both report progress, data is flushed along the way, and it does not hang at the end', async () => {
  await withWorld({ drives: { E: {}, F: {} } }, async (w) => {
    const size = 200 << 20;
    const p = w.write('E:\\big', Buffer.alloc(size, 3)); w.mkdir('F:\\to');
    let seen = 0; const flushedAt = [];
    const io = { ...fs, fsyncSync: (fd) => { flushedAt.push(seen); fs.fsyncSync(fd); } };
    const r = copyOne({ src: task(p), destDir: w.path('F:\\to'), name: 'big', mtimeMs: null }, io, { ...env, progress: (n) => { seen += n; } });
    assert.equal(r.r, 'ok');
    assert.equal(seen, 2 * size);
    assert.equal(flushedAt.length, 4, `${flushedAt}`);
    assert.ok(flushedAt.at(-1) <= size);
  });
});
