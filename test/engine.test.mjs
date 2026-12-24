import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withWorld, EF } from './fakes.mjs';

const T = (name, fn, opts = EF) => test(name, { concurrency: true }, () => withWorld(opts, fn));

T('4 a positive case: different names and folders, same contents', async (w) => {
  w.write('E:\\old\\a.txt', 'one'); w.write('E:\\old\\s\\b.txt', 'two'); w.write('E:\\old\\s\\c.txt', 'three');
  w.write('F:\\lib\\x\\1.txt', 'one'); w.write('F:\\lib\\y\\2.doc', 'two'); w.write('F:\\lib\\3', 'three');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.verdict, 'CLEAR');
  assert.equal(r.view.title, 'OK to clear');
  assert.equal(r.view.tone, 'green');
  assert.deepEqual(new Set(Object.values(r.states)), new Set(['HAS_COPY']));
});

T('5 a negative case: one byte differs', async (w) => {
  w.write('E:\\old\\p\\a.txt', 'hello1'); w.write('E:\\old\\q\\b.txt', 'same');
  w.write('F:\\lib\\a.txt', 'hello2'); w.write('F:\\lib\\b.txt', 'same');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\p\\a.txt'], 'ONLY_HERE/NO_SAME_CONTENT');
  assert.deepEqual([r.dirs.old, r.dirs['old\\p'], r.dirs['old\\q']], ['KEEP', 'KEEP', 'CLEAR']);
});

T('6 two files in the candidate never serve as copies of each other', async (w) => {
  w.write('E:\\old\\x', 'dup'); w.write('E:\\old\\y', 'dup'); w.write('F:\\lib\\z', 'zzzz');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(Object.values(r.states), ['ONLY_HERE/NO_SAME_SIZE', 'ONLY_HERE/NO_SAME_SIZE']);
});

T('7 empty folders and 0-byte files', async (w) => {
  w.mkdir('E:\\old\\a\\b'); w.mkdir('F:\\lib');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'EMPTY');
  w.write('E:\\old\\zero', '');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\zero'], 'ONLY_HERE/NO_SAME_SIZE');
  w.write('F:\\lib\\empty', '');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\zero'], 'HAS_COPY');
});

T('9 the reference contains the candidate: the candidate itself is skipped, and even if it were not, the double lock would stop it', async (w) => {
  w.write('E:\\lib\\old\\a.txt', 'only one'); w.write('E:\\lib\\b.txt', 'else');
  const r = await w.boot().check({ cand: 'E:\\lib\\old', refs: ['E:\\lib'] });
  assert.ok(r.plan.notices.some((n) => n.code === 'CAND_INSIDE_REF'));
  assert.match(r.states['lib\\old\\a.txt'], /^ONLY_HERE/);
  const r2 = await w.boot({ hooks: { noExclude: true }, dbFile: `${w.root}\\b.db` }).check({ cand: 'E:\\lib\\old', refs: ['E:\\lib'] });
  assert.equal(r2.states['lib\\old\\a.txt'], 'ONLY_HERE/SAME_FILE');
});

T('10 a junction in the reference that points to the candidate is not a copy', async (w) => {
  w.write('E:\\old\\a.txt', 'data'); w.mkdir('F:\\lib'); w.junction('F:\\lib\\j', 'E:\\old');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.match(r.states['old\\a.txt'], /^ONLY_HERE/);
});

T('12 a hard link is not a second copy', async (w) => {
  w.write('E:\\old\\a.txt', 'data'); w.hardlink('E:\\old\\a.txt', 'E:\\lib\\h.txt');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['E:\\lib'] })).states['old\\a.txt'], 'ONLY_HERE/SAME_FILE');
  w.write('E:\\lib\\real.txt', 'data');
  const r = await app.check({ cand: 'E:\\old', refs: ['E:\\lib'] });
  assert.equal(r.states['old\\a.txt'], 'HAS_COPY');
  const f = app.engine.files({ dir: r.view.rootDir, group: 'copied' });
  assert.equal(f.files[0].witness, 'E:\\lib\\real.txt');
  assert.match(r.view.title, /don’t format or throw away this disk/);
});

T('13 a drive that does not enforce exclusive access: no result', async (w) => {
  w.write('E:\\old\\a.txt', 'data'); w.write('F:\\lib\\a.txt', 'data');
  const open = w.io.openSync;
  w.io.openSync = (p, f) => open(p, f & ~0x10000000);
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\a.txt'], 'UNPROVEN/WITNESS_FAILED');
  assert.equal(r.view.verdict, 'UNSURE');
});

T('14 in use', async (w) => {
  const c = w.write('E:\\old\\a.txt', 'data'); const f1 = w.write('F:\\lib\\1.txt', 'data');
  const app = w.boot();
  const ask = async () => (await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] }));
  let fd = fs.openSync(c, 'r+');
  assert.match((await ask()).states['old\\a.txt'], /^IN_USE/);
  fs.closeSync(fd);
  assert.equal((await ask()).states['old\\a.txt'], 'HAS_COPY');
  fd = fs.openSync(f1, 'r+');
  assert.equal((await ask()).states['old\\a.txt'], 'UNPROVEN/WITNESS_FAILED');
  w.write('F:\\lib\\2.txt', 'data');
  const r = await ask();
  fs.closeSync(fd);
  assert.equal(r.states['old\\a.txt'], 'HAS_COPY');
  assert.equal(app.engine.files({ dir: r.view.rootDir, group: 'copied' }).files[0].witness, 'F:\\lib\\2.txt');
});

T('15 the contents changed but not the modified time: it has to be read again', async (w) => {
  const p = w.write('E:\\old\\a.txt', 'AAAA'); w.write('F:\\lib\\a.txt', 'AAAA');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
  const st = fs.statSync(p);
  fs.writeFileSync(p, 'BBBB'); fs.utimesSync(p, st.atime, st.mtime);
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\a.txt'], 'ONLY_HERE/NO_SAME_CONTENT');
});

T('16 same identity, but the USN changed', async (w) => {
  w.write('E:\\old\\a.txt', 'AAAA'); w.write('F:\\lib\\a.txt', 'AAAA');
  const gate = w.helper.gate;
  let bump = 0n;
  w.helper.gate = async (ps) => (await gate(ps)).map((g) => g && { ...g, usn: String(BigInt(g.usn) + bump) });
  const app = w.boot();
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  w.bytesRead = 0;
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(w.bytesRead, 0, 'nothing changed, so nothing is read again');
  bump = 5n;
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
  assert.equal(w.bytesRead, 8, 'USN changed, so it is read again');
  const app2 = w.boot({ dbFile: `${w.root}\\c.db`, hooks: { afterRead: () => { bump = 9n; } } });
  assert.match((await app2.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\a.txt'], /^CHANGED/);
});

T('17 drives without USN: fingerprints are reused only when carrying on after Stop; after a result, a disconnect or closing the program everything is read again', async (w) => {
  w.write('E:\\old\\a.txt', 'AAAA'); w.write('F:\\lib\\a.txt', 'AAAA');
  for (const p of ['E:\\old\\a.txt', 'F:\\lib\\a.txt']) fs.utimesSync(w.path(p), 1e9, 1e9);
  let halt = false;
  const reads = async (a) => { w.bytesRead = 0; const v = (await a.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view; assert.equal(v.verdict, halt ? null : 'CLEAR'); return w.bytesRead; };
  const stopAfterRead = async (a) => { halt = true; await reads(a); halt = false; };
  const app = w.boot({ hooks: { afterRead: () => { if (halt) app.engine.stop(); } } });
  const r = await app.engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.notices.filter((n) => n.code === 'REREAD').length, 2);
  assert.equal(await reads(app), 8);
  assert.equal(await reads(app), 8, 'after a result');
  await stopAfterRead(app);
  assert.equal(await reads(app), 0, 'carrying on after Stop');
  await stopAfterRead(app);
  w.drives.get('E').online = false; await app.volumes.tick(); w.drives.get('E').online = true;
  assert.equal(await reads(app), 4, 'E: was disconnected');
  await stopAfterRead(app);
  await app.close();
  assert.equal(await reads(w.boot()), 8);
}, { drives: { E: { fs: 'exFAT', usn: false }, F: { fs: 'exFAT', usn: false } } });

T('18 reference fingerprints older than 24 hours are read again; if that fails they are not copies', async (w) => {
  w.write('E:\\old\\a.txt', 'AAAA'); w.write('F:\\lib\\a.txt', 'AAAA');
  const app = w.boot();
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  w.clockSkew = 25 * 3600_000; w.bytesRead = 0;
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
  assert.equal(w.bytesRead, 4);
  w.clockSkew = 51 * 3600_000;
  w.onCall = (op, p) => { if (op === 'read' && p.startsWith('F:')) throw Object.assign(new Error('x'), { code: 'EIO' }); };
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\a.txt'], 'UNPROVEN/REF_UNREAD');
});

T('20 the candidate changes again after verification', async (w) => {
  for (const n of ['p\\edit', 'q\\gone', 'r\\ok']) { w.write(`E:\\old\\${n}`, n); w.write(`F:\\lib\\${n}`, n); }
  const app = w.boot({ hooks: { afterProve: () => { w.write('E:\\old\\p\\edit', 'p\\EDIT'); w.remove('E:\\old\\q\\gone'); w.write('E:\\old\\s\\new', 'n'); w.write('E:\\old\\p\\added', 'n'); } } });
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\p\\edit'], 'CHANGED/EDITED');
  assert.equal(r.states['old\\q\\gone'], 'CHANGED/GONE');
  assert.equal(r.states['old\\s\\new'], 'CHANGED/NEW');
  assert.equal(r.states['old\\p\\added'], 'CHANGED/NEW');
  assert.deepEqual([r.dirs.old, r.dirs['old\\p'], r.dirs['old\\q'], r.dirs['old\\s'], r.dirs['old\\r']], ['UNSURE', 'UNSURE', 'UNSURE', 'UNSURE', 'CLEAR']);
});

T('21 the only copy disappears or changes after being read', async (w) => {
  w.write('E:\\old\\a', 'aaaa'); w.write('E:\\old\\b', 'bbbb'); w.write('F:\\lib\\a', 'aaaa'); w.write('F:\\lib\\b', 'bbbb');
  const app = w.boot({ hooks: { afterRead: () => { w.remove('F:\\lib\\a'); w.write('F:\\lib\\b', 'BBBB'); } } });
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(Object.values(r.states), ['UNPROVEN/WITNESS_FAILED', 'UNPROVEN/WITNESS_FAILED']);
});

T('21b the copy disappears or changes only after verification has passed', async (w) => {
  for (const n of ['a', 'b', 'c']) { w.write(`E:\\old\\${n}`, n.repeat(4)); w.write(`F:\\lib\\${n}`, n.repeat(4)); }
  const app = w.boot({ hooks: { afterProve: () => { w.remove('F:\\lib\\a'); w.write('F:\\lib\\b', 'BBBB'); } } });
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(r.states, { 'old\\a': 'UNPROVEN/WITNESS_FAILED', 'old\\b': 'UNPROVEN/WITNESS_FAILED', 'old\\c': 'HAS_COPY' });
});

T('24 cloud flag set, or attributes unknown: never opened, not once', async (w) => {
  const marks = { a: 0x400000, b: 0x40000, c: 0x1000, d: null };
  for (const [n, m] of Object.entries(marks)) { w.write(`E:\\old\\${n}`, n.repeat(5000)); w.write(`F:\\lib\\${n}`, n.repeat(5000)); w.attr.set(`E:\\old\\${n}`, m); }
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(r.states, { 'old\\a': 'CLOUD_ONLY', 'old\\b': 'CLOUD_ONLY', 'old\\c': 'CLOUD_ONLY', 'old\\d': 'UNREADABLE/NO_ATTR' });
  assert.equal(w.opens.filter((p) => p.startsWith('E:')).length, 0);
});

T('25 after opening, the contents turn out to have been moved to the cloud', async (w) => {
  w.write('E:\\old\\a', 'a'.repeat(9000)); w.write('F:\\lib\\a', 'a'.repeat(9000));
  let opened = false;
  const open = w.io.openSync;
  w.io.openSync = (p, f) => { opened = true; return open(p, f); };
  w.patchStat = (p, st) => { if (opened && p === 'E:\\old\\a') st.blocks = 0n; };
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\a'], 'CLOUD_ONLY');
  assert.equal(w.bytesRead, 9000, 'only the one in the reference was read');
});

T('26 a file of the same size in the reference is online only', async (w) => {
  w.write('E:\\old\\a', 'aaaa'); w.write('F:\\lib\\a', 'aaaa'); w.attr.set('F:\\lib\\a', 0x400000);
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\a'], 'UNPROVEN/REF_UNREAD');
});

T('27 real odd names', async (w) => {
  const long = Array.from({ length: 6 }, (_, i) => String(i).repeat(60)).join('\\');
  const names = [`${long}\\deep.txt`, '名字. ', 'aux.txt', 'doc.txt', 'doc.txt.', 'ｆｕｌｌ 😀.txt'];
  names.forEach((n, i) => { w.write(`E:\\old\\${n}`, `v${i}`); if (n !== 'doc.txt.') w.write(`F:\\lib\\${i}`, `v${i}`); });
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  for (const n of names) assert.equal(r.states[`old\\${n}`], n === 'doc.txt.' ? 'ONLY_HERE/NO_SAME_CONTENT' : 'HAS_COPY', n);
});

T('28 unreliable names: not opened', async (w) => {
  for (const n of ['bad\uFFFD', 'Same', 'dup', 'ok']) { w.write(`E:\\old\\${n}`, n); w.write(`F:\\lib\\${n}`, n); }
  w.patchNames = (p, l) => (p === 'E:\\old' ? [...l, 'SAME', 'dup'] : l);
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(r.states, { 'old\\bad\uFFFD': 'NAME_UNSAFE', 'old\\Same': 'NAME_UNSAFE', 'old\\SAME': 'NAME_UNSAFE', 'old\\dup': 'NAME_UNSAFE', 'old\\ok': 'HAS_COPY' });
  assert.deepEqual([...new Set(w.opens.filter((p) => p.startsWith('E:')))], ['E:\\old\\ok']);
});

T('11/29 a folder that can not be entered blocks every level above it', async (w) => {
  for (const base of ['E:\\old', 'F:\\lib']) { w.write(`${base}\\1\\2\\3\\4\\5\\6\\x`, 'x'); w.write(`${base}\\sib\\y`, 'y'); w.write(`${base}\\c\\in\\z`, 'z'); w.write(`${base}\\d\\in\\z`, 'z'); }
  w.onCall = (op, p) => { if (op === 'readdir' && p === 'E:\\old\\1\\2\\3\\4\\5\\6') throw Object.assign(new Error('x'), { code: 'EPERM' }); };
  w.patchStat = (p, st) => { if (p === 'E:\\old\\c\\in') st.dev = 77n; };
  const real = w.io.promises.realpath;
  w.io.promises.realpath = async (p) => { const r = await real(p); return r === 'E:\\old\\d\\in' ? 'E:\\elsewhere' : r; };
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  let rel = 'old';
  assert.equal(r.dirs[rel], 'UNSURE');
  for (const n of ['1', '2', '3', '4', '5', '6']) { rel += `\\${n}`; assert.equal(r.dirs[rel], 'UNSURE', rel); }
  assert.deepEqual([r.dirs['old\\sib'], r.dirs['old\\c'], r.dirs['old\\d']], ['CLEAR', 'UNSURE', 'UNSURE']);
});

T('30 system items at the root of a drive', async (w) => {
  w.write('E:\\a', 'aaa'); w.write('E:\\$RECYCLE.BIN\\del', 'deleted'); w.write('E:\\System Volume Information\\t', 't'); w.write('E:\\sub\\pagefile.sys', 'pp');
  w.write('F:\\$Recycle.Bin\\a', 'aaa'); w.write('F:\\k\\p', 'pp');
  const app = w.boot();
  let r = await app.check({ cand: 'E:\\', refs: ['F:\\'] });
  assert.match(r.states.a, /^ONLY_HERE/, 'what is in the recycle bin is not a copy');
  w.write('F:\\k\\a', 'aaa');
  r = await app.check({ cand: 'E:\\', refs: ['F:\\'] });
  assert.equal(r.view.verdict, 'EXCEPT');
  assert.equal(r.view.counts.notes, 2);
  assert.equal(r.states['sub\\pagefile.sys'], 'HAS_COPY');
});

T('31 links and small system files count as other items', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('E:\\old\\desktop.ini', 'ini'); w.mkdir('E:\\t'); w.junction('E:\\old\\j', 'E:\\t'); w.write('F:\\lib\\a', 'a');
  w.write('E:\\big\\Thumbs.db', 'x'.repeat(2 << 20)); w.write('E:\\big\\._a.jpg', 'q');
  const app = w.boot();
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.verdict, 'EXCEPT');
  assert.equal(app.engine.files({ dir: r.view.rootDir, group: 'notes' }).files.length, 2);
  assert.equal((await app.check({ cand: 'E:\\big', refs: ['F:\\lib'] })).view.counts.only, 2);
});

T('34 copies on another disk are preferred', async (w) => {
  w.write('E:\\old\\a', 'data'); w.write('E:\\keep\\a', 'data');
  const app = w.boot();
  let r = await app.check({ cand: 'E:\\old', refs: ['E:\\keep'] });
  assert.match(r.view.title, /don’t format/);
  w.write('F:\\lib\\a', 'data');
  r = await app.check({ cand: 'E:\\old', refs: ['E:\\keep', 'F:\\lib'] });
  assert.equal(r.view.title, 'OK to clear');
  assert.equal(app.engine.files({ dir: r.view.rootDir, group: 'copied' }).files[0].witness, 'F:\\lib\\a');
  r = await app.check({ cand: 'E:\\old', refs: ['E:\\keep'], mode: 'backup' });
  assert.equal(r.view.tone, 'amber');
});

T('36 no result when the totals do not add up', async (w) => {
  for (const n of ['a', 's\\b', 's\\t\\c']) { w.write(`E:\\old\\${n}`, n); w.write(`F:\\lib\\${n}`, n); }
  w.mkdir('E:\\old\\empty');
  let q = '';
  const app = w.boot({ hooks: { beforeConclude: () => app.db.exec(q) } });
  for (q of [`DELETE FROM entries WHERE side=0 AND name='b'`, `DELETE FROM dirs WHERE rel='old\\s'`, `DELETE FROM dirs WHERE rel='old\\empty'`, `UPDATE entries SET witness_id=99999 WHERE side=0 AND name='a'`]) {
    const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
    assert.equal(r.view.status, 'failed', q);
    assert.match(r.view.detail, /totals don’t add up/);
    assert.throws(() => app.engine.tree(), { code: 'NO_RESULT' });
  }
});

T('39 no longer green once expired', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const app = w.boot({ session: 'one' });
  const green = async () => { const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] }); assert.equal(r.view.tone, 'green'); return r; };
  const gray = (a = app) => { const v = a.engine.view(); assert.equal(v.fresh, false); assert.equal(v.title, 'This result has expired'); const t = a.engine.tree(); assert.equal(t.dir.fresh, false); };
  await green(); w.clockSkew = 61 * 60_000; gray(); w.clockSkew = 0;
  await green(); w.drives.get('F').online = false; await app.volumes.tick(); w.drives.get('F').online = true; gray();
  const r = await green(); app.engine.revoke(r.view.id); gray();
  await green(); await app.close(); gray(w.boot({ session: 'two' }));
});

T('stopping: no result, but what was read can be reused', async (w) => {
  for (let i = 0; i < 200; i++) { w.write(`E:\\old\\${i}`, `file ${i}`); w.write(`F:\\lib\\${i}`, `file ${i}`); }
  const app = w.boot();
  let reads = 0;
  w.onCall = (op) => { if (op === 'read' && ++reads === 300) app.engine.stop(); };
  let r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.status, 'stopped');
  assert.equal(r.view.tone, 'gray');
  w.onCall = null; w.bytesRead = 0;
  r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.verdict, 'CLEAR');
  assert.ok(w.bytesRead < 2 * 200 * 8, 'part of it was reused');
});
