// Holes found during fault-finding, one test each, so that they never come back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { createCopier } from '../src/copyout.mjs';
import { openDb } from '../src/db.mjs';
import { startHelper } from '../src/helper.mjs';
import { fileState } from '../src/rules.mjs';
import { JOBS, realEnv } from '../src/worker.mjs';
import { withWorld, EF } from './fakes.mjs';

const T = (name, fn, opts = EF) => test(name, () => withWorld(opts, fn));
const err = (code) => Object.assign(new Error(code), { code });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const codes = (l) => l.map((x) => x.code);
const NOUSN = { drives: { E: { fs: 'exFAT', usn: false }, F: { fs: 'exFAT', usn: false } } };

/** A thread pool where each task can be controlled. before runs before a task starts */
function slowPool(w, before) {
  let gen = 0;
  const lanes = new Map();
  return {
    run(kind, task, lane, cap, onProgress) {
      const g = gen;
      const job = async () => {
        if (g !== gen) return { r: 'aborted' };
        const over = await before(kind, task);
        if (over) return over;
        if (g !== gen) return { r: 'aborted' };
        return JOBS[kind](task, w.io, { ...realEnv, now: w.now, sleep: (ms) => { w.clockSkew += ms; }, aborted: () => g !== gen, progress: onProgress ?? (() => {}) });
      };
      const p = (lanes.get(lane) ?? Promise.resolve()).then(job);
      lanes.set(lane, p.catch(() => {}));
      return p;
    },
    abort() { gen++; }, close: async () => {},
  };
}

T('when reading fails on one side the other stops at once and never leaks into the next check', async (w) => {
  for (let i = 0; i < 40; i++) { w.write(`E:\\bad\\${i}`, `bad ${100 + i}`); w.write(`E:\\next\\${i}`, `new ${100 + i}`); w.write(`F:\\lib\\${i}`, `lib ${100 + i}`); }
  let refReads = 0;
  const app = w.boot({ pool: slowPool(w, async (kind, t) => {
    if (kind !== 'hash') return;
    if (t.path.includes('fake-E')) { if (t.path.includes('\\bad\\')) throw new Error('boom'); return; }
    refReads++;
    await wait(5);
  }) });
  assert.equal((await app.check({ cand: 'E:\\bad', refs: ['F:\\lib'] })).view.status, 'failed');
  const n = refReads;
  await wait(60);
  assert.equal(refReads, n, 'still reading in the background after a failure');
  const ids = app.db.sql('SELECT max(id) m FROM entries').get().m;
  const r = await app.check({ cand: 'E:\\next', refs: ['F:\\lib'] });
  assert.equal(r.view.counts.only, 40);
  assert.ok(app.db.sql('SELECT min(id) m FROM entries').get().m > ids, 'row numbers must never be reused');
}, NOUSN);

T('drives without USN: after a result, the next check reads from the start', async (w) => {
  w.write('E:\\old\\box.hc', 'AAAA'); w.write('F:\\lib\\box.hc', 'AAAA');
  w.patchStat = (p, st) => { if (p === 'E:\\old\\box.hc') { st.mtimeNs = 1n; st.ctimeNs = 1n; } }; // An encrypted container: the contents change, the times don't
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
  fs.writeFileSync(w.path('E:\\old\\box.hc'), 'BBBB');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'KEEP');
}, NOUSN);

for (const type of ['exFAT', 'FAT32']) {
  T(`${type} drive: a folder due to be cleared is renamed, and its files still are not copies`, async (w) => {
    w.write('E:\\旧照片\\1.jpg', 'one'); w.write('E:\\其他\\x', 'x'); w.write('F:\\备份\\1.jpg', 'one');
    const app = w.boot();
    const first = await app.check({ cand: 'E:\\旧照片', refs: ['F:\\备份'] });
    assert.equal(first.view.verdict, 'CLEAR');
    fs.renameSync(w.path('E:\\旧照片'), w.path('E:\\可删'));
    const back = async (ref) => { const r = await app.check({ cand: 'F:\\备份', refs: [ref] }); app.engine.revoke(r.view.id); return r.view.verdict; };
    for (const ref of ['E:\\', 'E:\\可删']) assert.equal(await back(ref), 'KEEP', ref);
    w.mkdir('E:\\旧照片'); // A new folder took the old name
    assert.equal(await back('E:\\'), 'KEEP');
    const [m] = app.engine.summary().moved;
    assert.deepEqual([m.path, m.was, m.count], ['E:\\可删', 'E:\\旧照片', 1]);
    app.engine.keepMoved([m.key]);
    assert.equal((await app.check({ cand: 'F:\\备份', refs: ['E:\\'] })).view.verdict, 'CLEAR');
  }, { drives: { E: { fs: type, usn: false }, F: {} } });
}

T('a memory card in another reader, with a new volume GUID and letter, is still recognised', async (w) => {
  w.write('E:\\DCIM\\1.jpg', 'one'); w.write('F:\\照片\\1.jpg', 'one');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\DCIM', refs: ['F:\\照片'] })).view.verdict, 'CLEAR');
  w.reletter('E', 'H', 'Volume{another-reader}');
  for (const ref of ['H:\\DCIM', 'H:\\']) assert.equal((await app.check({ cand: 'F:\\照片', refs: [ref] })).view.verdict, 'KEEP');
  assert.equal(app.engine.summary().moved[0].path, 'H:\\DCIM');
}, { drives: { E: { fs: 'exFAT', usn: false }, F: {} } });

T('cloned drives share a serial number, but are not mixed up when both are plugged in', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\old\\a', 'a');
  const app = w.boot();
  for (let i = 0; i < 2; i++) assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\old'] })).view.verdict, 'CLEAR');
}, { drives: { E: { serial: 7n }, F: { serial: 7n } } });

T('the same drive gets another letter, without restarting the program', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const app = w.boot();
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  w.drives.get('E').online = false; await app.volumes.tick(); w.drives.get('E').online = true;
  w.reletter('E', 'G');
  assert.equal((await app.check({ cand: 'G:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
});

T('the recycle bins of old Windows, macOS and Linux, and old system folders on the system drive, are not copies', async (w) => {
  w.write('E:\\old\\a', 'data'); w.write('F:\\x', 'x'); w.write('C:\\x', 'x');
  const app = w.boot();
  for (const p of ['F:\\RECYCLER\\S-1', 'F:\\Recycled', 'F:\\.Trashes\\501', 'F:\\.Trash-1000\\files', 'C:\\Windows.old\\Users', 'C:\\Windows.old.000', 'C:\\$WINDOWS.~BT']) {
    w.write(`${p}\\a`, 'data');
    assert.equal((await app.check({ cand: 'E:\\old', refs: [p.slice(0, 3)] })).view.verdict, 'KEEP', p);
    assert.ok(['PASSING', 'RECYCLE'].includes((await app.check({ cand: 'E:\\old', refs: [p] })).problems?.[0]), p);
    w.remove(p);
  }
  w.write('F:\\资料\\Windows.old\\a', 'data');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\'] })).view.verdict, 'CLEAR', 'only the root of the drive matters');
}, { drives: { C: {}, E: {}, F: {} } });

T('a path copied from the Properties window starts with an invisible character', async (w) => {
  w.mkdir('E:\\old'); w.mkdir('F:\\lib');
  for (const p of ['\u202aE:\\old', '"\u202aE:\\old"', ' \u202aE:\\old']) assert.equal((await w.boot({ dbFile: ':memory:' }).engine.makePlan({ mode: 'clean', cand: p, refs: ['F:\\lib'] })).ok, true);
});

T('when the disk stops responding, green goes at once without waiting for the check to return', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.fresh, true);
  w.clockSkew += 31_000;
  assert.equal(app.engine.view().fresh, false);
});

T('bad files that take 12 seconds each still get finished, even 25 of them', async (w) => {
  for (let i = 0; i < 60; i++) { w.write(`E:\\old\\${i}`, `x${100 + i}`); w.write(`F:\\lib\\${i}`, `x${100 + i}`); }
  let keys = [];
  const app = w.boot({ pool: slowPool(w, async (kind, t) => {
    if (kind !== 'hash' || !t.path.includes('fake-E') || !(w.now() - t.gateAt <= 10_000) || Number(t.path.split('\\').at(-1)) >= 25) return;
    w.clockSkew += 12_000;
    for (const k of keys) await app.volumes.isOnline(k); // In 12 real seconds there are several heartbeats. A timer would fall behind on a busy PC
    return { r: 'unreadable', code: 'EIO' };
  }) });
  const plan = await app.engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] });
  keys = [plan.cand.vol.key, plan.refs[0].vol.key];
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.status, 'concluded', r.view.detail);
  assert.deepEqual([r.view.verdict, r.view.counts.verified], ['UNSURE', 35]);
});

T('when the first few copies are in use, a free one further down is used', async (w) => {
  w.write('E:\\old\\a', 'same'); w.write('E:\\old\\b', 'same');
  for (const d of [1, 2, 3, 4]) w.write(`F:\\lib\\${d}\\a`, 'same');
  const fds = [1, 2, 3].map((d) => fs.openSync(w.path(`F:\\lib\\${d}\\a`), 'r'));
  const app = w.boot({ pool: slowPool(w, () => {}) });
  const beat = setInterval(() => app.volumes.tick(), 1);
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  clearInterval(beat);
  fds.forEach((fd) => fs.closeSync(fd));
  assert.equal(r.view.verdict, 'CLEAR', r.view.detail);
});

T('the data folder of the program itself inside the candidate: counts as another item and does not get in the way', async (w) => {
  w.write('E:\\me\\a', 'a'); w.write('F:\\lib\\a', 'a'); w.write('E:\\me\\.jiupan-checker\\data.db', 'busy');
  const r = await w.boot({ own: 'E:\\me\\.jiupan-checker' }).check({ cand: 'E:\\me', refs: ['F:\\lib'] });
  assert.deepEqual([r.view.verdict, r.view.counts.notes], ['EXCEPT', 1]);
});

T('files without permission are not counted as disk errors', async (w) => {
  for (let i = 0; i < 12; i++) { w.write(`E:\\old\\${i}`, `${10 + i}`); w.write(`F:\\lib\\${i}`, `${10 + i}`); }
  let seen = null;
  w.onCall = (op, p) => { if (op === 'open' && p.startsWith('E:')) throw err(Number(p.split('\\').at(-1)) < 9 ? 'EPERM' : 'EIO'); };
  await w.boot({ hooks: { afterRead: (ctx) => { seen = [ctx.p.readErrors, ctx.p.refErrors]; } } }).check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(seen, [3, 0]);
});

test('for a folder with a broken name the advice is to rename it, not that the disk is failing', () => {
  assert.equal(fileState({ kind: 'odd', name: 'x\uFFFD', size: 0, nameUnsafe: true, seen: 2 }).state, 'NAME_UNSAFE');
});

test('a damaged data file is reported until the user clicks “Got it”', () => withWorld(EF, (w) => {
  const file = `${w.root}\\x.db`;
  fs.writeFileSync(file, 'garbage '.repeat(2000));
  let db = openDb(file, { session: 'a' });
  assert.ok(db.lostAt() > 0); db.close();
  db = openDb(file, { session: 'b' });
  assert.ok(db.lostAt() > 0, 'still there after a restart'); db.forgetLost(); assert.equal(db.lostAt(), null); db.close();
}));

test('after the helper restarts, sleep is blocked again', async () => {
  const got = [];
  const kids = [];
  const spawnFn = () => {
    const c = Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), kill() {} });
    const me = kids.push(c);
    got.push([]);
    c.stdin.write = (line) => { const [id, k, v] = line.trim().split(' '); got[me - 1].push(k === 'K' ? `K${v}` : k); setImmediate(() => c.stdout.emit('data', `${id} ${k === 'K' ? 'ok' : '20,5'}\n`)); };
    return c;
  };
  const h = startHelper({ spawnFn });
  await h.keepAwake(true); await h.gate(['a']);
  kids[0].emit('exit');
  assert.equal((await h.gate(['a']))[0].usn, '5');
  await h.keepAwake(false);
  h.stop();
  assert.deepEqual(got, [['K1', 'G'], ['K1', 'G', 'K0']]);
});

// ---------- Copying ----------

const C = (name, fn, opts = { drives: { E: {}, F: {}, G: { fs: 'FAT32', usn: false } } }) => T(`copy: ${name}`, async (w) => {
  const app = w.boot();
  const copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io });
  await fn(w, app, copier);
}, opts);

C('while copying, a plan from another page can not push it aside', async (w, app, copier) => {
  for (let i = 0; i < 20; i++) w.write(`E:\\old\\${i}`, `${i}`); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const a = await copier.plan({ dest: 'F:\\lib' });
  const real = w.helper.volumes;
  let go; const gate = new Promise((r) => { go = r; });
  w.helper.volumes = async () => { await gate; return real(); };
  const slow = copier.plan({ dest: 'F:\\' });
  const ask = w.helper.gate;
  let release; const hold = new Promise((r) => { release = r; });
  w.helper.gate = async (x) => { await hold; return ask(x); }; // Makes the copy stop halfway
  copier.start(a.copyId);
  go();
  await assert.rejects(slow, { code: 'COPYING' });
  assert.throws(() => copier.start(a.copyId), { code: 'COPYING' });
  assert.equal(copier.running, true);
  release();
  await copier.idle();
  assert.equal(copier.view().done, 20);
  await copier.plan({ dest: 'F:\\' });
  assert.equal(copier.view().done, 20, 'only looking at other places keeps the last result');
});

C('Stop works at once even while waiting for flags, and a list is still left', async (w, app, copier) => {
  w.write('E:\\old\\a', 'a'); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const gate = w.helper.gate;
  const p = await copier.plan({ dest: 'F:\\lib' });
  w.helper.gate = async (x) => { copier.stop(); return gate(x); };
  copier.start(p.copyId); await copier.idle();
  const v = copier.view();
  assert.deepEqual([v.status, v.done], ['stopped', 0]);
  assert.deepEqual(fs.readdirSync(w.path(v.destPath)), ['Copy list.csv']);
  assert.match(String(w.read(`${v.destPath}\\Copy list.csv`)), /Copying stopped partway, so it doesn’t count/);
});

C('FAT32 can not hold big files: both the result and the list say so', async (w, app, copier) => {
  w.write('E:\\old\\big', 'x'); w.write('E:\\old\\small', 'yy'); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  app.db.exec(`UPDATE entries SET size=5000000000 WHERE name='big'`);
  const p = await copier.plan({ dest: 'G:\\' });
  assert.deepEqual([p.ok, codes(p.notices)], [true, ['TOO_BIG']]);
  copier.start(p.copyId); await copier.idle();
  const v = copier.view();
  assert.equal(v.title, '1 file copied, contents verified. 1 more is 4 GB or larger and wasn’t copied');
  assert.match(String(w.read(`${v.destPath}\\Copy list.csv`)), /old\\big".*FAT32 can’t hold/);
  app.db.exec(`DELETE FROM entries WHERE name='small'`);
  assert.deepEqual(codes((await copier.plan({ dest: 'G:\\' })).problems), ['TOO_BIG']);
});

C('names that use all 255 characters, and very old dates', async (w, app, copier) => {
  const long = `${'长'.repeat(249)}😀.txt`;
  w.write(`E:\\${'夹'.repeat(240)}\\${long}`, 'data'); w.mkdir('F:\\lib');
  await app.check({ cand: `E:\\${'夹'.repeat(240)}`, refs: ['F:\\lib'] });
  w.patchStat = (p, st) => { if (p.startsWith('E:')) st.mtimeMs = 4155517696000n; }; // 1965 as Node sees it
  const p = await copier.plan({ dest: 'F:\\lib' });
  copier.start(p.copyId); await copier.idle();
  const v = copier.view();
  assert.deepEqual([v.status, v.done], ['done', 1], v.failures[0]?.text);
  const st = fs.statSync(w.path(`${v.destPath}\\${long}`));
  assert.ok(Math.abs(st.mtimeMs - Date.now()) < 60_000);
});
