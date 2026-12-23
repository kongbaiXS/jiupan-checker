// 第四轮找茬找到的问题。每条都照着当时的步骤走一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCopier } from '../src/copyout.mjs';
import { withWorld } from './fakes.mjs';

const KINDS = { NTFS: { fs: 'NTFS' }, exFAT: { fs: 'exFAT', usn: false }, FAT32: { fs: 'FAT32', usn: false } };
const T = (name, fn, opts = {}) => test(name, () => withWorld({ drives: { E: {}, F: {}, G: {}, ...opts } }, (w) => fn(w, w.boot())));
const E = (name, fn) => { for (const [k, o] of Object.entries(KINDS)) T(`${k}：${name}`, fn, { E: o }); };
const mv = (w, a, b) => { w.mkdir(b.slice(0, b.lastIndexOf('\\') + 1)); fs.renameSync(w.path(a), w.path(b)); };
const files = (w, dir, names) => { for (const n of names) w.write(`${dir}\\${n}`, `内容 ${n}`); };
const run = async (app, cand, refs, mode) => { const r = await app.check({ cand, refs, mode }); assert.ok(r.view, JSON.stringify(r.problems)); return { ...r.view, ...app.engine.summary(), states: r.states }; };
/** 核对完就说「不会整个清空它」，免得拦住后面的核对 */
const peek = async (app, cand, refs) => { const r = await run(app, cand, refs); app.engine.revoke(r.id); return r; };

E('看完清单先去整理，再回来勾选：挑走的文件不会跟着放行', async (w, app) => {
  files(w, 'E:\\旧', ['1', '2', '3']); files(w, 'F:\\备份', ['1', '2', '3']);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  for (const n of ['1', '2', '3']) mv(w, `E:\\旧\\${n}`, `E:\\整理\\${n}`);
  const { moved: [m] } = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([m.path, m.count], ['E:\\整理', 3]);
  mv(w, 'E:\\整理\\3', 'E:\\待删\\3');
  app.engine.keepMoved([m.key]);
  const r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.verdict, r.counts.verified, r.moved.map((x) => x.path)], ['KEEP', 2, ['E:\\待删']]);
  mv(w, 'E:\\整理\\1', 'E:\\待删\\1'); // 勾选过的又挪走：再问
  const again = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([again.counts.verified, again.moved.map((x) => [x.path, x.count])], [1, [['E:\\待删', 2]]]);
});

E('只说这个文件夹不会整个清空，里面标绿的子文件夹不会变成副本', async (w, app) => {
  files(w, 'E:\\资料\\照片', ['1']); files(w, 'E:\\资料', ['只在这里']); files(w, 'F:\\备份', ['1']); files(w, 'G:\\U盘', ['新的']);
  await run(app, 'E:\\资料', ['F:\\备份']);
  await run(app, 'G:\\U盘', ['F:\\备份']);
  const copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io });
  const { problems: [p] } = await copier.plan({ dest: 'E:\\资料' });
  assert.equal(p.code, 'DEST_PROMISED');
  app.engine.revoke(p.runId);
  assert.equal((await copier.plan({ dest: 'E:\\资料' })).ok, true);
  assert.equal((await run(app, 'F:\\备份', ['E:\\资料'])).verdict, 'KEEP');
});

E('说了不会整个清空之后，挪出去的又放回来：仍然要问', async (w, app) => {
  files(w, 'E:\\旧\\照片', ['1']); files(w, 'E:\\旧', ['只在这里']); files(w, 'F:\\备份', ['1']);
  const first = await run(app, 'E:\\旧', ['F:\\备份']);
  mv(w, 'E:\\旧\\照片', 'E:\\待删\\照片');
  app.engine.revoke(first.id);
  mv(w, 'E:\\待删', 'E:\\旧\\待删');
  const r = await run(app, 'F:\\备份', ['E:\\旧']);
  assert.deepEqual([r.verdict, r.moved.map((m) => m.path)], ['KEEP', ['E:\\旧\\待删\\照片']]);
});

E('勾选过会保留，后来又核对出可以清空，再挪回原处：以后一次为准', async (w, app) => {
  files(w, 'E:\\旧\\照片', ['1']); files(w, 'F:\\备份', ['1']); files(w, 'G:\\U盘', ['1']);
  await peek(app, 'E:\\旧\\照片', ['F:\\备份']);
  mv(w, 'E:\\旧\\照片', 'E:\\照片');
  const { moved } = await peek(app, 'G:\\U盘', ['E:\\照片']);
  app.engine.keepMoved(moved.map((m) => m.key));
  assert.equal((await peek(app, 'G:\\U盘', ['E:\\照片'])).verdict, 'CLEAR');
  mv(w, 'E:\\照片', 'E:\\待清理\\照片');
  assert.equal((await run(app, 'E:\\待清理', ['F:\\备份'])).verdict, 'CLEAR');
  mv(w, 'E:\\待清理\\照片', 'E:\\照片');
  assert.equal((await run(app, 'F:\\备份', ['E:\\照片'])).verdict, 'KEEP');
});

T('核对过整个盘，再在这块盘里去重：不用说假话也能继续', async (w, app) => {
  files(w, 'E:\\相册', ['1']); files(w, 'E:\\重复', ['1']); w.mkdir('F:\\备份');
  const whole = await run(app, 'E:\\', ['F:\\备份']);
  assert.equal(whole.verdict, 'KEEP');
  const { problems: [p] } = await app.engine.makePlan({ mode: 'clean', cand: 'E:\\重复', refs: ['E:\\相册'] });
  assert.deepEqual([p.code, p.path], ['REF_PROMISED', 'E:\\']);
  app.engine.revoke(p.runId);
  assert.equal((await run(app, 'E:\\重复', ['E:\\相册'])).verdict, 'CLEAR');
});

test('两张克隆卡、两个读卡器槽：换了槽位，说过可以清空的仍然认得出', () => withWorld({ drives: { D: {}, E: { ...KINDS.exFAT, serial: 7n }, G: { ...KINDS.exFAT, serial: 7n } } }, async (w) => {
  for (const p of ['D:\\相册\\1', 'E:\\DCIM\\1', 'G:\\DCIM\\1']) w.write(p, 'one');
  w.write('D:\\相册\\2', 'two'); w.write('E:\\DCIM\\2', 'two'); // 克隆之后才拍的
  w.patchStat = (p, st) => { if (/^[EG]:\\DCIM\\/.test(p)) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } };
  const app = w.boot();
  assert.equal((await run(app, 'E:\\DCIM', ['D:\\相册'])).verdict, 'CLEAR');
  const [a, b] = [w.drives.get('E'), w.drives.get('G')]; // 两张卡对调槽位：卷编号跟着槽位走，内容跟着卡走
  [a.dir, b.dir] = [b.dir, a.dir];
  for (const d of [a, b]) { d.online = false; } await app.volumes.tick(); for (const d of [a, b]) d.online = true;
  const r = await run(app, 'D:\\相册', ['G:\\']);
  assert.deepEqual([r.verdict, r.moved.map((m) => [m.path, m.count])], ['KEEP', [['G:\\DCIM', 2]]]);
}));

T('参照里系统会自动清理的临时文件夹不算副本；直接选它里面的文件夹时照常', async (w, app) => {
  files(w, 'E:\\旧', ['1', '2', '3', '4']);
  files(w, 'C:\\Users\\me\\AppData\\Local\\Temp\\解压', ['1']); files(w, 'C:\\Windows\\Temp', ['2']);
  files(w, 'C:\\users\\me\\appdata\\local\\Microsoft\\Windows\\INetCache\\x', ['3']); files(w, 'C:\\Users\\me\\Pictures\\Temp', ['4']);
  const r = await peek(app, 'E:\\旧', ['C:\\']);
  assert.deepEqual([r.counts.verified, r.counts.only], [1, 3]);
  assert.equal((await run(app, 'E:\\旧', ['C:\\Users\\me\\AppData\\Local\\Temp\\解压'])).counts.verified, 1);
  files(w, 'F:\\别处', ['2']);
  assert.equal((await run(app, 'C:\\Windows', ['F:\\别处'])).counts.verified, 1, '检查的那边照样一个不漏');
}, { C: {} });

T('复制到一半停下留下的文件不算副本，清单里说清楚', async (w, app) => {
  files(w, 'E:\\旧', ['婚礼.mp4']); files(w, 'F:\\新', ['婚礼.mp4.未完成']); fs.renameSync(w.path('F:\\新\\婚礼.mp4.未完成'), w.path('F:\\新\\婚礼.mp4.未完成2'));
  w.write('F:\\新\\婚礼.mp4.未完成', '内容 婚礼.mp4'); w.write('F:\\新\\婚礼.mp4.未完成2', '内容 婚礼.mp4');
  assert.equal((await run(app, 'E:\\旧', ['F:\\新'])).counts.only, 1);
});

T('历史表写当时的结果，看得出哪些文件夹当时都有副本', async (w, app) => {
  files(w, 'E:\\照片', ['1']); files(w, 'E:\\半', ['1', '2']); w.mkdir('E:\\空'); files(w, 'F:\\备份', ['1']);
  for (const d of ['照片', '空', '半']) await run(app, `E:\\${d}`, ['F:\\备份']);
  assert.deepEqual(app.engine.history().map((h) => [h.cand, h.title]), [['E:\\半', '先别清空：有 1 个文件只在这里'], ['E:\\空', '没有文件'], ['E:\\照片', '当时都有副本']]);
});
