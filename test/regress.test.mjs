// 找茬时发现过的漏洞，每个留一条测试，防止再犯。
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

/** 可以控制每个任务怎么跑的线程池。before 在任务开始前执行 */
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

T('一路读取失败时，另一路马上停，不会混进下一次核对', async (w) => {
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
  assert.equal(refReads, n, '失败后还在后台读');
  const ids = app.db.sql('SELECT max(id) m FROM entries').get().m;
  const r = await app.check({ cand: 'E:\\next', refs: ['F:\\lib'] });
  assert.equal(r.view.counts.only, 40);
  assert.ok(app.db.sql('SELECT min(id) m FROM entries').get().m > ids, '行号不能重复使用');
}, NOUSN);

T('没有 USN 的盘：有了结论后，下一次从头读', async (w) => {
  w.write('E:\\old\\box.hc', 'AAAA'); w.write('F:\\lib\\box.hc', 'AAAA');
  w.patchStat = (p, st) => { if (p === 'E:\\old\\box.hc') { st.mtimeNs = 1n; st.ctimeNs = 1n; } }; // 加密容器：改了内容，时间不变
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
  fs.writeFileSync(w.path('E:\\old\\box.hc'), 'BBBB');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'KEEP');
}, NOUSN);

for (const type of ['exFAT', 'FAT32']) {
  T(`${type} 上打算清理的文件夹改了名，里面的文件仍不算副本`, async (w) => {
    w.write('E:\\旧照片\\1.jpg', 'one'); w.write('E:\\其他\\x', 'x'); w.write('F:\\备份\\1.jpg', 'one');
    const app = w.boot();
    const first = await app.check({ cand: 'E:\\旧照片', refs: ['F:\\备份'] });
    assert.equal(first.view.verdict, 'CLEAR');
    fs.renameSync(w.path('E:\\旧照片'), w.path('E:\\可删'));
    const back = async (ref) => { const r = await app.check({ cand: 'F:\\备份', refs: [ref] }); app.engine.revoke(r.view.id); return r.view.verdict; };
    for (const ref of ['E:\\', 'E:\\可删']) assert.equal(await back(ref), 'KEEP', ref);
    w.mkdir('E:\\旧照片'); // 原来的名字被一个新文件夹占了
    assert.equal(await back('E:\\'), 'KEEP');
    const [m] = app.engine.summary().moved;
    assert.deepEqual([m.path, m.was, m.count], ['E:\\可删', 'E:\\旧照片', 1]);
    app.engine.keepMoved([m.key]);
    assert.equal((await app.check({ cand: 'F:\\备份', refs: ['E:\\'] })).view.verdict, 'CLEAR');
  }, { drives: { E: { fs: type, usn: false }, F: {} } });
}

T('存储卡换了读卡器，卷 GUID 和盘符都变了，仍认得出', async (w) => {
  w.write('E:\\DCIM\\1.jpg', 'one'); w.write('F:\\照片\\1.jpg', 'one');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\DCIM', refs: ['F:\\照片'] })).view.verdict, 'CLEAR');
  w.reletter('E', 'H', 'Volume{another-reader}');
  for (const ref of ['H:\\DCIM', 'H:\\']) assert.equal((await app.check({ cand: 'F:\\照片', refs: [ref] })).view.verdict, 'KEEP');
  assert.equal(app.engine.summary().moved[0].path, 'H:\\DCIM');
}, { drives: { E: { fs: 'exFAT', usn: false }, F: {} } });

T('克隆盘的序列号相同，但两块都插着时不会认错', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\old\\a', 'a');
  const app = w.boot();
  for (let i = 0; i < 2; i++) assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\old'] })).view.verdict, 'CLEAR');
}, { drives: { E: { serial: 7n }, F: { serial: 7n } } });

T('同一块盘换了盘符，不用重启程序', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const app = w.boot();
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  w.drives.get('E').online = false; await app.volumes.tick(); w.drives.get('E').online = true;
  w.reletter('E', 'G');
  assert.equal((await app.check({ cand: 'G:\\old', refs: ['F:\\lib'] })).view.verdict, 'CLEAR');
});

T('老系统、Mac、Linux 的回收站和系统盘上的旧系统文件夹不算副本', async (w) => {
  w.write('E:\\old\\a', 'data'); w.write('F:\\x', 'x'); w.write('C:\\x', 'x');
  const app = w.boot();
  for (const p of ['F:\\RECYCLER\\S-1', 'F:\\Recycled', 'F:\\.Trashes\\501', 'F:\\.Trash-1000\\files', 'C:\\Windows.old\\Users', 'C:\\Windows.old.000', 'C:\\$WINDOWS.~BT']) {
    w.write(`${p}\\a`, 'data');
    assert.equal((await app.check({ cand: 'E:\\old', refs: [p.slice(0, 3)] })).view.verdict, 'KEEP', p);
    assert.ok(['PASSING', 'RECYCLE'].includes((await app.check({ cand: 'E:\\old', refs: [p] })).problems?.[0]), p);
    w.remove(p);
  }
  w.write('F:\\资料\\Windows.old\\a', 'data');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\'] })).view.verdict, 'CLEAR', '只看盘的根目录');
}, { drives: { C: {}, E: {}, F: {} } });

T('从「属性」窗口复制的路径，开头有看不见的字符', async (w) => {
  w.mkdir('E:\\old'); w.mkdir('F:\\lib');
  for (const p of ['\u202aE:\\old', '"\u202aE:\\old"', ' \u202aE:\\old']) assert.equal((await w.boot({ dbFile: ':memory:' }).engine.makePlan({ mode: 'clean', cand: p, refs: ['F:\\lib'] })).ok, true);
});

T('硬盘不回应时，绿色马上失效，不等检查返回', async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.fresh, true);
  w.clockSkew += 31_000;
  assert.equal(app.engine.view().fresh, false);
});

T('每个坏文件要读 12 秒，25 个也能走完', async (w) => {
  for (let i = 0; i < 60; i++) { w.write(`E:\\old\\${i}`, `x${100 + i}`); w.write(`F:\\lib\\${i}`, `x${100 + i}`); }
  let keys = [];
  const app = w.boot({ pool: slowPool(w, async (kind, t) => {
    if (kind !== 'hash' || !t.path.includes('fake-E') || !(w.now() - t.gateAt <= 10_000) || Number(t.path.split('\\').at(-1)) >= 25) return;
    w.clockSkew += 12_000;
    for (const k of keys) await app.volumes.isOnline(k); // 真实的 12 秒里会有好几次心跳。靠定时器补，电脑一忙就赶不上
    return { r: 'unreadable', code: 'EIO' };
  }) });
  const plan = await app.engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] });
  keys = [plan.cand.vol.key, plan.refs[0].vol.key];
  const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.equal(r.view.status, 'concluded', r.view.detail);
  assert.deepEqual([r.view.verdict, r.view.counts.verified], ['UNSURE', 35]);
});

T('前面几份副本正被占用时，用后面空闲的那份', async (w) => {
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

T('程序自己的记录文件夹在候选里：算附注，不挡路', async (w) => {
  w.write('E:\\me\\a', 'a'); w.write('F:\\lib\\a', 'a'); w.write('E:\\me\\.jiupan-checker\\data.db', 'busy');
  const r = await w.boot({ own: 'E:\\me\\.jiupan-checker' }).check({ cand: 'E:\\me', refs: ['F:\\lib'] });
  assert.deepEqual([r.view.verdict, r.view.counts.notes], ['EXCEPT', 1]);
});

T('没有权限的文件不算磁盘出错', async (w) => {
  for (let i = 0; i < 12; i++) { w.write(`E:\\old\\${i}`, `${10 + i}`); w.write(`F:\\lib\\${i}`, `${10 + i}`); }
  let seen = null;
  w.onCall = (op, p) => { if (op === 'open' && p.startsWith('E:')) throw err(Number(p.split('\\').at(-1)) < 9 ? 'EPERM' : 'EIO'); };
  await w.boot({ hooks: { afterRead: (ctx) => { seen = [ctx.p.readErrors, ctx.p.refErrors]; } } }).check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  assert.deepEqual(seen, [3, 0]);
});

test('名字坏掉的文件夹，说的是改名字，不是磁盘坏了', () => {
  assert.equal(fileState({ kind: 'odd', name: 'x\uFFFD', size: 0, nameUnsafe: true, seen: 2 }).state, 'NAME_UNSAFE');
});

test('数据文件坏了会提醒，用户点过「知道了」才消失', () => withWorld(EF, (w) => {
  const file = `${w.root}\\x.db`;
  fs.writeFileSync(file, 'garbage '.repeat(2000));
  let db = openDb(file, { session: 'a' });
  assert.ok(db.lostAt() > 0); db.close();
  db = openDb(file, { session: 'b' });
  assert.ok(db.lostAt() > 0, '重启后还在'); db.forgetLost(); assert.equal(db.lostAt(), null); db.close();
}));

test('助手重启后会重新阻止睡眠', async () => {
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

// ---------- 复制 ----------

const C = (name, fn, opts = { drives: { E: {}, F: {}, G: { fs: 'FAT32', usn: false } } }) => T(`复制：${name}`, async (w) => {
  const app = w.boot();
  const copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io });
  await fn(w, app, copier);
}, opts);

C('正在复制时，另一个页面的计划顶不掉它', async (w, app, copier) => {
  for (let i = 0; i < 20; i++) w.write(`E:\\old\\${i}`, `${i}`); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const a = await copier.plan({ dest: 'F:\\lib' });
  const real = w.helper.volumes;
  let go; const gate = new Promise((r) => { go = r; });
  w.helper.volumes = async () => { await gate; return real(); };
  const slow = copier.plan({ dest: 'F:\\' });
  const ask = w.helper.gate;
  let release; const hold = new Promise((r) => { release = r; });
  w.helper.gate = async (x) => { await hold; return ask(x); }; // 让复制停在半路
  copier.start(a.copyId);
  go();
  await assert.rejects(slow, { code: 'COPYING' });
  assert.throws(() => copier.start(a.copyId), { code: 'COPYING' });
  assert.equal(copier.running, true);
  release();
  await copier.idle();
  assert.equal(copier.view().done, 20);
  await copier.plan({ dest: 'F:\\' });
  assert.equal(copier.view().done, 20, '只是看看别的位置，刚才的结果还在');
});

C('等标记时点停止，也马上停，并留下清单', async (w, app, copier) => {
  w.write('E:\\old\\a', 'a'); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const gate = w.helper.gate;
  const p = await copier.plan({ dest: 'F:\\lib' });
  w.helper.gate = async (x) => { copier.stop(); return gate(x); };
  copier.start(p.copyId); await copier.idle();
  const v = copier.view();
  assert.deepEqual([v.status, v.done], ['stopped', 0]);
  assert.deepEqual(fs.readdirSync(w.path(v.destPath)), ['复制清单.csv']);
  assert.match(String(w.read(`${v.destPath}\\复制清单.csv`)), /复制到一半停了，不算数/);
});

C('FAT32 放不下的大文件，结果和清单里都说清楚', async (w, app, copier) => {
  w.write('E:\\old\\big', 'x'); w.write('E:\\old\\small', 'yy'); w.mkdir('F:\\lib');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  app.db.exec(`UPDATE entries SET size=5000000000 WHERE name='big'`);
  const p = await copier.plan({ dest: 'G:\\' });
  assert.deepEqual([p.ok, codes(p.notices)], [true, ['TOO_BIG']]);
  copier.start(p.copyId); await copier.idle();
  const v = copier.view();
  assert.equal(v.title, '1 个文件复制好了，内容核对一致，另有 1 个达到 4 GB，没有复制');
  assert.match(String(w.read(`${v.destPath}\\复制清单.csv`)), /old\\big".*FAT32 放不下/);
  app.db.exec(`DELETE FROM entries WHERE name='small'`);
  assert.deepEqual(codes((await copier.plan({ dest: 'G:\\' })).problems), ['TOO_BIG']);
});

C('名字用满 255 个字，和很老的日期', async (w, app, copier) => {
  const long = `${'长'.repeat(249)}😀.txt`;
  w.write(`E:\\${'夹'.repeat(240)}\\${long}`, 'data'); w.mkdir('F:\\lib');
  await app.check({ cand: `E:\\${'夹'.repeat(240)}`, refs: ['F:\\lib'] });
  w.patchStat = (p, st) => { if (p.startsWith('E:')) st.mtimeMs = 4155517696000n; }; // Node 眼里的 1965 年
  const p = await copier.plan({ dest: 'F:\\lib' });
  copier.start(p.copyId); await copier.idle();
  const v = copier.view();
  assert.deepEqual([v.status, v.done], ['done', 1], v.failures[0]?.text);
  const st = fs.statSync(w.path(`${v.destPath}\\${long}`));
  assert.ok(Math.abs(st.mtimeMs - Date.now()) < 60_000);
});
