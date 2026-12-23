// 第五轮找茬找到的问题。每条都照着当时的步骤走一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { plainTemp, spawnHelper, startHelper } from '../src/helper.mjs';
import { stateText } from '../src/texts.mjs';
import { withWorld } from './fakes.mjs';

const T = (name, fn, drives = {}, boot = {}) => test(name, () => withWorld({ drives: { E: {}, F: {}, G: {}, ...drives } }, (w) => fn(w, w.boot(boot))));
const mv = (w, a, b) => { w.mkdir(b.slice(0, b.lastIndexOf('\\') + 1)); fs.renameSync(w.path(a), w.path(b)); };
const files = (w, dir, names) => { for (const n of names) w.write(`${dir}\\${n}`, `内容 ${n}`); };
const run = async (app, cand, refs, mode) => { const r = await app.check({ cand, refs, mode }); assert.ok(r.view, JSON.stringify(r.problems)); return { ...r.view, ...app.engine.summary(), states: r.states }; };
const peek = async (app, cand, refs) => { const r = await run(app, cand, refs); app.engine.revoke(r.id); return r; };
const tick = (app, r) => app.engine.keepMoved(r.moved.map((m) => m.key));

T('FAT32 的盘转成 NTFS 之后，核对过的文件夹仍然跳过', async (w, app) => {
  // 转换前后，Windows 给同一个文件夹的编号没有关系
  w.patchStat = (p, st) => { if (/^E:\\./.test(p) && w.drives.get('E').fs === 'FAT32') st.ino %= 1000003n; };
  files(w, 'E:\\照片', ['1']); files(w, 'F:\\备份', ['1']);
  assert.equal((await run(app, 'E:\\照片', ['F:\\备份'])).verdict, 'CLEAR');
  Object.assign(w.drives.get('E'), { fs: 'NTFS', usn: true });
  assert.equal((await run(app, 'F:\\备份', ['E:\\'])).verdict, 'KEEP');
  assert.deepEqual((await app.check({ cand: 'F:\\备份', refs: ['E:\\照片'] })).problems, ['REF_PROMISED']);
}, { E: { fs: 'FAT32', usn: false } });

test('旧硬盘克隆到新硬盘：在新盘上勾选一次就够了，反复核对旧盘不再问', () => withWorld({ drives: { C: { serial: 7n }, E: { serial: 7n } } }, async (w) => {
  files(w, 'E:\\照片', ['1', '2']); files(w, 'C:\\照片', ['1', '2']);
  const ino = (p) => fs.lstatSync(w.path(p), { bigint: true }).ino;
  const same = new Map(['照片', '照片\\1', '照片\\2'].map((p) => [ino(`C:\\${p}`), ino(`E:\\${p}`)]));
  w.patchStat = (p, st) => { if (p.startsWith('C:') && same.has(st.ino)) st.ino = same.get(st.ino); };
  const app = w.boot();
  assert.equal((await run(app, 'E:\\照片', ['C:\\照片'])).verdict, 'CLEAR');
  const r = await run(app, 'E:\\照片', ['C:\\照片']);
  assert.equal(r.verdict, 'KEEP');
  tick(app, r);
  for (let i = 0; i < 3; i++) assert.equal((await run(app, 'E:\\照片', ['C:\\照片'])).verdict, 'CLEAR', `第 ${i + 1} 次`);
}));

for (const type of ['NTFS', 'exFAT', 'FAT32']) {
  T(`${type}：勾选过的文件夹改了名，又核对出可以清空，再改回原名：旧的勾选不能复活`, async (w, app) => {
    const gap = () => new Promise((r) => { setTimeout(r, 40); }); // FAT32 的创建时间只精确到 10 毫秒，两个文件夹要隔开
    for (const d of ['E:\\旧', 'E:\\整理', 'F:\\电脑']) { files(w, d, ['1']); await gap(); }
    if (type !== 'NTFS') w.patchStat = (p, st) => { if (p.endsWith('\\1')) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } }; // robocopy：创建时间也一样
    await peek(app, 'E:\\旧', ['F:\\电脑']);
    const keep = async (cand, ref) => { let r = await peek(app, cand, [ref]); if (r.moved.length) { tick(app, r); r = await peek(app, cand, [ref]); } assert.equal(r.verdict, 'CLEAR', `${cand} 对 ${ref}`); };
    files(w, 'G:\\U盘', ['1']);
    await keep('G:\\U盘', 'E:\\整理');
    mv(w, 'E:\\整理', 'E:\\整理_1'); mv(w, 'E:\\旧', 'E:\\整理');
    await keep('G:\\U盘', 'E:\\整理');
    await keep('E:\\整理_1', 'E:\\整理');
    mv(w, 'E:\\整理', 'E:\\整理_2'); mv(w, 'E:\\整理_1', 'E:\\整理');
    const r = await run(app, 'E:\\整理_2', ['E:\\整理']);
    assert.deepEqual([r.verdict, r.moved.map((m) => m.path)], ['KEEP', ['E:\\整理']]);
  }, { E: type === 'NTFS' ? {} : { fs: type, usn: false } });
}

T('用户把系统临时文件夹改到了别的盘：里面的文件同样不算副本，并说明跳过了哪里', async (w, app) => {
  files(w, 'E:\\U盘', ['合同', '照片']); files(w, 'F:\\Temp\\Rar$DIa', ['合同']); files(w, 'F:\\资料', ['照片']);
  const r = await run(app, 'E:\\U盘', ['F:\\']);
  assert.deepEqual([r.verdict, r.counts.verified, r.counts.only, r.passed], ['KEEP', 1, 1, ['F:\\Temp']]);
}, {}, { temps: ['F:\\Temp', 'F:\\Temp', 'Q:\\没有', undefined] });

T('从旧电脑拷到别的盘上的 Temp 和 Windows.old 是普通文件夹，照常算副本，也能直接选', async (w, app) => {
  const old = ['Users\\me\\AppData\\Local\\Temp\\a', 'Windows\\Temp\\b', 'Windows.old\\Users\\me\\c'];
  files(w, 'E:', old); files(w, 'G:', old);
  const r = await peek(app, 'E:\\', ['G:\\']);
  assert.deepEqual([r.counts.verified, r.counts.only], [3, 0]);
  w.write('F:\\U盘\\1', '内容 Windows.old\\Users\\me\\c');
  assert.equal((await run(app, 'F:\\U盘', ['G:\\Windows.old\\Users'])).verdict, 'CLEAR');
});

T('要检查的位置里有“.未完成”文件：说清楚复制出来没有用，不叫人去复制', async (w, app) => {
  files(w, 'E:\\A', ['1', '婚礼.mp4.未完成']); files(w, 'F:\\B', ['1', '婚礼.mp4.未完成']);
  let r = await peek(app, 'E:\\A', ['F:\\B']);
  assert.equal(r.states['A\\婚礼.mp4.未完成'], 'ONLY_HERE/LEFTOVER');
  assert.equal(r.title, '先别清空：有 1 个没复制完的文件只在这里');
  assert.match(r.detail, /复制出来也不会算作副本。不要就删掉；要留就先改个名字/);
  files(w, 'E:\\A', ['新的']);
  r = await peek(app, 'E:\\A', ['F:\\B']);
  assert.match(r.title, /有 2 个文件只在这里/); assert.match(r.lines.join(), /其中 1 个名字以“.未完成”结尾/);
  w.write('F:\\B\\婚礼.mp4', '内容 婚礼.mp4.未完成'); // 有一份完整的，就算有副本
  assert.equal((await peek(app, 'E:\\A', ['F:\\B'])).states['A\\婚礼.mp4.未完成'], 'HAS_COPY');
  assert.match(stateText('ONLY_HERE', 'LEFTOVER').reason, /未完成/);
});

test('旧版本的数据文件：另存一份，重新建，照常能用，并提醒以前的记录没了', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  files(w, 'E:\\旧', ['1']); files(w, 'F:\\备份', ['1']);
  const dbFile = `${w.path('E:\\').replace(/^\\\\\?\\/, '').replace(/\\+$/, '')}-data.db`;
  const old = new DatabaseSync(dbFile); old.exec('CREATE TABLE runs(id INTEGER PRIMARY KEY, revoked INTEGER); INSERT INTO runs VALUES(1, 0)'); old.close();
  let app = w.boot({ dbFile });
  assert.ok(app.db.sql(`SELECT value FROM meta WHERE key='lost_at'`).get().value > 0);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  await app.close();
  app = w.boot({ dbFile });
  assert.equal(app.engine.history().length, 1, '同一版本的数据接着用');
  await app.close();
}));

for (const [name, extra] of [['默认的个人临时文件夹', {}], ['系统临时文件夹里新建的', { LOCALAPPDATA: 'C:\\Users\\\u{20BB7}野\\AppData\\Local' }]]) {
  test(`临时文件夹的路径里有写不出的字时，检查组件换个位置编译，照样能启动：${name}`, async () => {
    const bad = `${process.env.TEMP}\\jpc-\u{20BB7}-${process.pid}`; // 任何系统编码都写不出的字
    fs.mkdirSync(bad, { recursive: true });
    const env = { ...process.env, TEMP: bad, TMP: bad, ...extra };
    const seen = [];
    const h = startHelper({ spawnFn: (retry) => { seen.push(retry); return spawnHelper(retry, env); } });
    try {
      assert.ok((await h.volumes()).length > 0);
      assert.deepEqual(seen, [false, true], '先照原样试，不行才换');
      assert.match(plainTemp(env).TEMP, extra.LOCALAPPDATA ? /\\Temp\\jiupan-checker-\w+$/ : /^[ -~]+\\Temp$/);
    } finally {
      h.stop(); fs.rmSync(bad, { recursive: true, force: true });
      if (extra.LOCALAPPDATA) setTimeout(() => fs.rmSync(plainTemp(env).TEMP, { recursive: true, force: true }), 200);
    }
  });
}

test('建数据文件建到一半断电：下次接着建，不会误报记录损坏', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  files(w, 'E:\\旧', ['1']); files(w, 'F:\\备份', ['1']);
  const dbFile = `${w.path('E:\\').replace(/^\\\\\?\\/, '').replace(/\\+$/, '')}-half.db`;
  const half = new DatabaseSync(dbFile); half.exec('PRAGMA user_version=2; CREATE TABLE runs_x(id INTEGER)'); half.close();
  const app = w.boot({ dbFile });
  assert.equal(app.db.sql(`SELECT value FROM meta WHERE key='lost_at'`).get(), undefined);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  await app.close();
}));

// 真 U 盘上遇到的：盘还在，但读不动，Windows 一分多钟才回话
T('一块盘不回应：选别的盘照常；选它就说明没有回应；恢复后又能用', async (w, app) => {
  files(w, 'E:\\旧', ['1']); files(w, 'F:\\备份', ['1']); files(w, 'G:\\坏', ['1']);
  const real = w.io.promises.lstat; let calls = 0; let free; const stuck = new Promise((r) => { free = r; });
  w.io.promises.lstat = async (p, o) => { if (String(p).includes(w.drives.get('G').guid)) { calls++; await stuck; } return real(p, o); };
  const t = Date.now();
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  assert.deepEqual((await app.check({ cand: 'E:\\旧', refs: ['G:\\坏'] })).problems, ['NO_ANSWER']);
  assert.deepEqual((await app.check({ cand: 'G:\\坏', refs: ['F:\\备份'] })).problems, ['NO_ANSWER']);
  assert.ok(Date.now() - t < 5000); assert.equal(calls, 1, '问过一次还没回话，就不再叠加');
  free(); await new Promise((r) => { setTimeout(r, 20); });
  assert.equal((await run(app, 'G:\\坏', ['F:\\备份'])).verdict, 'CLEAR');
  const list = w.helper.volumes; w.helper.volumes = async () => (await list()).map((v) => (v.letter === 'G' ? { letter: 'G', guid: '', fs: 'SLOW', label: '', size: -1, free: -1, diskNo: -1, bus: -1 } : v));
  assert.deepEqual((await app.check({ cand: 'G:\\坏', refs: ['F:\\备份'] })).problems, ['NO_ANSWER'], '助手也问不出来');
}, {}, { slowMs: 400 });
