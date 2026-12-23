import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withWorld, EF } from './fakes.mjs';

const T = (name, fn, opts = EF) => test(name, { concurrency: true }, () => withWorld(opts, fn));

T('4 正例：名字和目录都不同，内容相同', async (w) => {
  w.write('E:\\old\\a.txt', 'one'); w.write('E:\\old\\s\\b.txt', 'two'); w.write('E:\\old\\s\\c.txt', 'three');
  w.write('F:\\lib\\x\\1.txt', 'one'); w.write('F:\\lib\\y\\2.doc', 'two'); w.write('F:\\lib\\3', 'three');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.verdict, 'CLEAR');
  assert.equal(r.view.title, '可以清空');
  assert.equal(r.view.tone, 'green');
  assert.deepEqual(new Set(Object.values(r.states)), new Set(['HAS_COPY']));
});

T('5 反例：只差一个字节', async (w) => {
  w.write('E:\\old\\p\\a.txt', 'hello1'); w.write('E:\\old\\q\\b.txt', 'same');
  w.write('F:\\lib\\a.txt', 'hello2'); w.write('F:\\lib\\b.txt', 'same');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\p\\a.txt'], 'ONLY_HERE/NO_SAME_CONTENT');
  assert.deepEqual([r.dirs.old, r.dirs['old\\p'], r.dirs['old\\q']], ['KEEP', 'KEEP', 'CLEAR']);
});

T('6 候选里的两份不能互相当副本', async (w) => {
  w.write('E:\\old\\x', 'dup'); w.write('E:\\old\\y', 'dup'); w.write('F:\\lib\\z', 'zzzz');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(Object.values(r.states), ['ONLY_HERE/NO_SAME_SIZE', 'ONLY_HERE/NO_SAME_SIZE']);
});

T('7 空文件夹和 0 字节文件', async (w) => {
  w.mkdir('E:\\old\\a\\b'); w.mkdir('F:\\lib');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'EMPTY');
  w.write('E:\\old\\zero', '');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\zero'], 'ONLY_HERE/NO_SAME_SIZE');
  w.write('F:\\lib\\empty', '');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\zero'], 'HAS_COPY');
});

T('9 参照包含候选：跳过候选自己；就算没跳过，双锁也拦得住', async (w) => {
  w.write('E:\\lib\\old\\a.txt', 'only one'); w.write('E:\\lib\\b.txt', 'else');
  const r = await w.boot().check({ cand: 'E:\\lib\\old', refs: ['E:\\lib'] });
  assert.ok(r.plan.notices.some((n) => n.code === 'CAND_INSIDE_REF'));
  assert.match(r.states['lib\\old\\a.txt'], /^ONLY_HERE/);
  const r2 = await w.boot({ hooks: { noExclude: true }, dbFile: `${w.root}\\b.db` }).check({ cand: 'E:\\lib\\old', refs: ['E:\\lib'] });
  assert.equal(r2.states['lib\\old\\a.txt'], 'ONLY_HERE/SAME_FILE');
});

T('10 参照里指向候选的 junction 不算副本', async (w) => {
  w.write('E:\\old\\a.txt', 'data'); w.mkdir('F:\\lib'); w.junction('F:\\lib\\j', 'E:\\old');
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.match(r.states['old\\a.txt'], /^ONLY_HERE/);
});

T('12 硬链接不是另一份', async (w) => {
  w.write('E:\\old\\a.txt', 'data'); w.hardlink('E:\\old\\a.txt', 'E:\\lib\\h.txt');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['E:\\lib'] })).states['old\\a.txt'], 'ONLY_HERE/SAME_FILE');
  w.write('E:\\lib\\real.txt', 'data');
  const r = await app.check({ cand: 'E:\\old', refs: ['E:\\lib'] });
  assert.equal(r.states['old\\a.txt'], 'HAS_COPY');
  const f = app.engine.files({ dir: r.view.rootDir, group: 'copied' });
  assert.equal(f.files[0].witness, 'E:\\lib\\real.txt');
  assert.match(r.view.title, /别格式化或丢掉这块硬盘/);
});

T('13 不执行独占规则的盘：不给结论', async (w) => {
  w.write('E:\\old\\a.txt', 'data'); w.write('F:\\lib\\a.txt', 'data');
  const open = w.io.openSync;
  w.io.openSync = (p, f) => open(p, f & ~0x10000000);
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\a.txt'], 'UNPROVEN/WITNESS_FAILED');
  assert.equal(r.view.verdict, 'UNSURE');
});

T('14 被占用', async (w) => {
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

T('15 内容改了但修改时间没变：必须重读', async (w) => {
  const p = w.write('E:\\old\\a.txt', 'AAAA'); w.write('F:\\lib\\a.txt', 'AAAA');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
  const st = fs.statSync(p);
  fs.writeFileSync(p, 'BBBB'); fs.utimesSync(p, st.atime, st.mtime);
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\a.txt'], 'ONLY_HERE/NO_SAME_CONTENT');
});

T('16 身份没变但 USN 变了', async (w) => {
  w.write('E:\\old\\a.txt', 'AAAA'); w.write('F:\\lib\\a.txt', 'AAAA');
  const gate = w.helper.gate;
  let bump = 0n;
  w.helper.gate = async (ps) => (await gate(ps)).map((g) => g && { ...g, usn: String(BigInt(g.usn) + bump) });
  const app = w.boot();
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  w.bytesRead = 0;
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(w.bytesRead, 0, '没变化时不重读');
  bump = 5n;
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
  assert.equal(w.bytesRead, 8, 'USN 变了就重读');
  const app2 = w.boot({ dbFile: `${w.root}\\c.db`, hooks: { afterRead: () => { bump = 9n; } } });
  assert.match((await app2.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).states['old\\a.txt'], /^CHANGED/);
});

T('17 没有 USN 的盘：只有停下后接着做才沿用，有过结论、断开或关过程序都重读', async (w) => {
  w.write('E:\\old\\a.txt', 'AAAA'); w.write('F:\\lib\\a.txt', 'AAAA');
  for (const p of ['E:\\old\\a.txt', 'F:\\lib\\a.txt']) fs.utimesSync(w.path(p), 1e9, 1e9);
  let halt = false;
  const reads = async (a) => { w.bytesRead = 0; const v = (await a.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view; assert.equal(v.verdict, halt ? null : 'CLEAR'); return w.bytesRead; };
  const stopAfterRead = async (a) => { halt = true; await reads(a); halt = false; };
  const app = w.boot({ hooks: { afterRead: () => { if (halt) app.engine.stop(); } } });
  const r = await app.engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.notices.filter((n) => n.code === 'REREAD').length, 2);
  assert.equal(await reads(app), 8);
  assert.equal(await reads(app), 8, '有过结论');
  await stopAfterRead(app);
  assert.equal(await reads(app), 0, '停下后接着做');
  await stopAfterRead(app);
  w.drives.get('E').online = false; await app.volumes.tick(); w.drives.get('E').online = true;
  assert.equal(await reads(app), 4, 'E: 断开过');
  await stopAfterRead(app);
  await app.close();
  assert.equal(await reads(w.boot()), 8);
}, { drives: { E: { fs: 'exFAT', usn: false }, F: { fs: 'exFAT', usn: false } } });

T('18 参照的指纹超过 24 小时要重读；重读失败就不算副本', async (w) => {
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

T('20 复核之后候选里又有变化', async (w) => {
  for (const n of ['p\\edit', 'q\\gone', 'r\\ok']) { w.write(`E:\\old\\${n}`, n); w.write(`F:\\lib\\${n}`, n); }
  const app = w.boot({ hooks: { afterProve: () => { w.write('E:\\old\\p\\edit', 'p\\EDIT'); w.remove('E:\\old\\q\\gone'); w.write('E:\\old\\s\\new', 'n'); w.write('E:\\old\\p\\added', 'n'); } } });
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\p\\edit'], 'CHANGED/EDITED');
  assert.equal(r.states['old\\q\\gone'], 'CHANGED/GONE');
  assert.equal(r.states['old\\s\\new'], 'CHANGED/NEW');
  assert.equal(r.states['old\\p\\added'], 'CHANGED/NEW');
  assert.deepEqual([r.dirs.old, r.dirs['old\\p'], r.dirs['old\\q'], r.dirs['old\\s'], r.dirs['old\\r']], ['UNSURE', 'UNSURE', 'UNSURE', 'UNSURE', 'CLEAR']);
});

T('21 读完之后唯一的副本没了或变了', async (w) => {
  w.write('E:\\old\\a', 'aaaa'); w.write('E:\\old\\b', 'bbbb'); w.write('F:\\lib\\a', 'aaaa'); w.write('F:\\lib\\b', 'bbbb');
  const app = w.boot({ hooks: { afterRead: () => { w.remove('F:\\lib\\a'); w.write('F:\\lib\\b', 'BBBB'); } } });
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(Object.values(r.states), ['UNPROVEN/WITNESS_FAILED', 'UNPROVEN/WITNESS_FAILED']);
});

T('21b 复核通过之后副本才没了或变了', async (w) => {
  for (const n of ['a', 'b', 'c']) { w.write(`E:\\old\\${n}`, n.repeat(4)); w.write(`F:\\lib\\${n}`, n.repeat(4)); }
  const app = w.boot({ hooks: { afterProve: () => { w.remove('F:\\lib\\a'); w.write('F:\\lib\\b', 'BBBB'); } } });
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(r.states, { 'old\\a': 'UNPROVEN/WITNESS_FAILED', 'old\\b': 'UNPROVEN/WITNESS_FAILED', 'old\\c': 'HAS_COPY' });
});

T('24 云端标记、查不到属性：一次都不打开', async (w) => {
  const marks = { a: 0x400000, b: 0x40000, c: 0x1000, d: null };
  for (const [n, m] of Object.entries(marks)) { w.write(`E:\\old\\${n}`, n.repeat(5000)); w.write(`F:\\lib\\${n}`, n.repeat(5000)); w.attr.set(`E:\\old\\${n}`, m); }
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(r.states, { 'old\\a': 'CLOUD_ONLY', 'old\\b': 'CLOUD_ONLY', 'old\\c': 'CLOUD_ONLY', 'old\\d': 'UNREADABLE/NO_ATTR' });
  assert.equal(w.opens.filter((p) => p.startsWith('E:')).length, 0);
});

T('25 打开后发现内容已被释放到云端', async (w) => {
  w.write('E:\\old\\a', 'a'.repeat(9000)); w.write('F:\\lib\\a', 'a'.repeat(9000));
  let opened = false;
  const open = w.io.openSync;
  w.io.openSync = (p, f) => { opened = true; return open(p, f); };
  w.patchStat = (p, st) => { if (opened && p === 'E:\\old\\a') st.blocks = 0n; };
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\a'], 'CLOUD_ONLY');
  assert.equal(w.bytesRead, 9000, '只读了参照那一份');
});

T('26 参照里同样大小的文件仅在云端', async (w) => {
  w.write('E:\\old\\a', 'aaaa'); w.write('F:\\lib\\a', 'aaaa'); w.attr.set('F:\\lib\\a', 0x400000);
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.states['old\\a'], 'UNPROVEN/REF_UNREAD');
});

T('27 真实怪名', async (w) => {
  const long = Array.from({ length: 6 }, (_, i) => String(i).repeat(60)).join('\\');
  const names = [`${long}\\deep.txt`, '名字. ', 'aux.txt', 'doc.txt', 'doc.txt.', 'ｆｕｌｌ 😀.txt'];
  names.forEach((n, i) => { w.write(`E:\\old\\${n}`, `v${i}`); if (n !== 'doc.txt.') w.write(`F:\\lib\\${i}`, `v${i}`); });
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  for (const n of names) assert.equal(r.states[`old\\${n}`], n === 'doc.txt.' ? 'ONLY_HERE/NO_SAME_CONTENT' : 'HAS_COPY', n);
});

T('28 名字不可靠：不打开', async (w) => {
  for (const n of ['bad\uFFFD', 'Same', 'dup', 'ok']) { w.write(`E:\\old\\${n}`, n); w.write(`F:\\lib\\${n}`, n); }
  w.patchNames = (p, l) => (p === 'E:\\old' ? [...l, 'SAME', 'dup'] : l);
  const r = await w.boot().check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(r.states, { 'old\\bad\uFFFD': 'NAME_UNSAFE', 'old\\Same': 'NAME_UNSAFE', 'old\\SAME': 'NAME_UNSAFE', 'old\\dup': 'NAME_UNSAFE', 'old\\ok': 'HAS_COPY' });
  assert.deepEqual([...new Set(w.opens.filter((p) => p.startsWith('E:')))], ['E:\\old\\ok']);
});

T('11/29 进不去的文件夹会挡住所有上级', async (w) => {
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

T('30 盘根目录的系统项', async (w) => {
  w.write('E:\\a', 'aaa'); w.write('E:\\$RECYCLE.BIN\\del', 'deleted'); w.write('E:\\System Volume Information\\t', 't'); w.write('E:\\sub\\pagefile.sys', 'pp');
  w.write('F:\\$Recycle.Bin\\a', 'aaa'); w.write('F:\\k\\p', 'pp');
  const app = w.boot();
  let r = await app.check({ cand: 'E:\\', refs: ['F:\\'] });
  assert.match(r.states.a, /^ONLY_HERE/, '回收站里的不算副本');
  w.write('F:\\k\\a', 'aaa');
  r = await app.check({ cand: 'E:\\', refs: ['F:\\'] });
  assert.equal(r.view.verdict, 'EXCEPT');
  assert.equal(r.view.counts.notes, 2);
  assert.equal(r.states['sub\\pagefile.sys'], 'HAS_COPY');
});

T('31 链接和系统小文件算附注', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('E:\\old\\desktop.ini', 'ini'); w.mkdir('E:\\t'); w.junction('E:\\old\\j', 'E:\\t'); w.write('F:\\lib\\a', 'a');
  w.write('E:\\big\\Thumbs.db', 'x'.repeat(2 << 20)); w.write('E:\\big\\._a.jpg', 'q');
  const app = w.boot();
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.verdict, 'EXCEPT');
  assert.equal(app.engine.files({ dir: r.view.rootDir, group: 'notes' }).files.length, 2);
  assert.equal((await app.check({ cand: 'E:\\big', refs: ['F:\\lib'] })).view.counts.only, 2);
});

T('34 优先用别的硬盘上的副本', async (w) => {
  w.write('E:\\old\\a', 'data'); w.write('E:\\keep\\a', 'data');
  const app = w.boot();
  let r = await app.check({ cand: 'E:\\old', refs: ['E:\\keep'] });
  assert.match(r.view.title, /别格式化/);
  w.write('F:\\lib\\a', 'data');
  r = await app.check({ cand: 'E:\\old', refs: ['E:\\keep', 'F:\\lib'] });
  assert.equal(r.view.title, '可以清空');
  assert.equal(app.engine.files({ dir: r.view.rootDir, group: 'copied' }).files[0].witness, 'F:\\lib\\a');
  r = await app.check({ cand: 'E:\\old', refs: ['E:\\keep'], mode: 'backup' });
  assert.equal(r.view.tone, 'amber');
});

T('36 对账不平就没有结论', async (w) => {
  for (const n of ['a', 's\\b', 's\\t\\c']) { w.write(`E:\\old\\${n}`, n); w.write(`F:\\lib\\${n}`, n); }
  w.mkdir('E:\\old\\empty');
  let q = '';
  const app = w.boot({ hooks: { beforeConclude: () => app.db.exec(q) } });
  for (q of [`DELETE FROM entries WHERE side=0 AND name='b'`, `DELETE FROM dirs WHERE rel='old\\s'`, `DELETE FROM dirs WHERE rel='old\\empty'`, `UPDATE entries SET witness_id=99999 WHERE side=0 AND name='a'`]) {
    const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
    assert.equal(r.view.status, 'failed', q);
    assert.match(r.view.detail, /对不上账/);
    assert.throws(() => app.engine.tree(), { code: 'NO_RESULT' });
  }
});

T('39 过期后不再是绿色', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const app = w.boot({ session: 'one' });
  const green = async () => { const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] }); assert.equal(r.view.tone, 'green'); return r; };
  const gray = (a = app) => { const v = a.engine.view(); assert.equal(v.fresh, false); assert.equal(v.title, '这个结论已经过期'); const t = a.engine.tree(); assert.equal(t.dir.fresh, false); };
  await green(); w.clockSkew = 61 * 60_000; gray(); w.clockSkew = 0;
  await green(); w.drives.get('F').online = false; await app.volumes.tick(); w.drives.get('F').online = true; gray();
  const r = await green(); app.engine.revoke(r.view.id); gray();
  await green(); await app.close(); gray(w.boot({ session: 'two' }));
});

T('停止：没有结论，已读的可以沿用', async (w) => {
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
  assert.ok(w.bytesRead < 2 * 200 * 8, '沿用了一部分');
});
