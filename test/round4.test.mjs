// Problems found in the fourth round of fault-finding. Each test walks through the steps as they happened.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCopier } from '../src/copyout.mjs';
import { withWorld } from './fakes.mjs';

const KINDS = { NTFS: { fs: 'NTFS' }, exFAT: { fs: 'exFAT', usn: false }, FAT32: { fs: 'FAT32', usn: false } };
const T = (name, fn, opts = {}) => test(name, () => withWorld({ drives: { E: {}, F: {}, G: {}, ...opts } }, (w) => fn(w, w.boot())));
const E = (name, fn) => { for (const [k, o] of Object.entries(KINDS)) T(`${k}: ${name}`, fn, { E: o }); };
const mv = (w, a, b) => { w.mkdir(b.slice(0, b.lastIndexOf('\\') + 1)); fs.renameSync(w.path(a), w.path(b)); };
const files = (w, dir, names) => { for (const n of names) w.write(`${dir}\\${n}`, `内容 ${n}`); };
const run = async (app, cand, refs, mode) => { const r = await app.check({ cand, refs, mode }); assert.ok(r.view, JSON.stringify(r.problems)); return { ...r.view, ...app.engine.summary(), states: r.states }; };
/** Says “I won't clear all of it” right after a check, so later checks aren't held back */
const peek = async (app, cand, refs) => { const r = await run(app, cand, refs); app.engine.revoke(r.id); return r; };

E('reading the list, tidying first, then ticking: files taken out are not let through with the rest', async (w, app) => {
  files(w, 'E:\\旧', ['1', '2', '3']); files(w, 'F:\\备份', ['1', '2', '3']);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  for (const n of ['1', '2', '3']) mv(w, `E:\\旧\\${n}`, `E:\\整理\\${n}`);
  const { moved: [m] } = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([m.path, m.count], ['E:\\整理', 3]);
  mv(w, 'E:\\整理\\3', 'E:\\待删\\3');
  app.engine.keepMoved([m.key]);
  const r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.verdict, r.counts.verified, r.moved.map((x) => x.path)], ['KEEP', 2, ['E:\\待删']]);
  mv(w, 'E:\\整理\\1', 'E:\\待删\\1'); // A ticked one was moved away: ask again
  const again = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([again.counts.verified, again.moved.map((x) => [x.path, x.count])], [1, [['E:\\待删', 2]]]);
});

E('saying that only this folder will not all be cleared does not turn its green subfolders into copies', async (w, app) => {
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

E('after saying it will not all be cleared, files moved out and put back are still asked about', async (w, app) => {
  files(w, 'E:\\旧\\照片', ['1']); files(w, 'E:\\旧', ['只在这里']); files(w, 'F:\\备份', ['1']);
  const first = await run(app, 'E:\\旧', ['F:\\备份']);
  mv(w, 'E:\\旧\\照片', 'E:\\待删\\照片');
  app.engine.revoke(first.id);
  mv(w, 'E:\\待删', 'E:\\旧\\待删');
  const r = await run(app, 'F:\\备份', ['E:\\旧']);
  assert.deepEqual([r.verdict, r.moved.map((m) => m.path)], ['KEEP', ['E:\\旧\\待删\\照片']]);
});

E('ticked as kept, later checked and OK to clear, then moved back: the later one wins', async (w, app) => {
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

T('after checking a whole drive, removing duplicates on it works without having to lie', async (w, app) => {
  files(w, 'E:\\相册', ['1']); files(w, 'E:\\重复', ['1']); w.mkdir('F:\\备份');
  const whole = await run(app, 'E:\\', ['F:\\备份']);
  assert.equal(whole.verdict, 'KEEP');
  const { problems: [p] } = await app.engine.makePlan({ mode: 'clean', cand: 'E:\\重复', refs: ['E:\\相册'] });
  assert.deepEqual([p.code, p.path], ['REF_PROMISED', 'E:\\']);
  app.engine.revoke(p.runId);
  assert.equal((await run(app, 'E:\\重复', ['E:\\相册'])).verdict, 'CLEAR');
});

test('two cloned cards in two reader slots: after swapping slots, what was called OK to clear is still recognised', () => withWorld({ drives: { D: {}, E: { ...KINDS.exFAT, serial: 7n }, G: { ...KINDS.exFAT, serial: 7n } } }, async (w) => {
  for (const p of ['D:\\相册\\1', 'E:\\DCIM\\1', 'G:\\DCIM\\1']) w.write(p, 'one');
  w.write('D:\\相册\\2', 'two'); w.write('E:\\DCIM\\2', 'two'); // Taken after cloning
  w.patchStat = (p, st) => { if (/^[EG]:\\DCIM\\/.test(p)) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } };
  const app = w.boot();
  assert.equal((await run(app, 'E:\\DCIM', ['D:\\相册'])).verdict, 'CLEAR');
  const [a, b] = [w.drives.get('E'), w.drives.get('G')]; // The two cards swap slots: the volume number stays with the slot, the contents go with the card
  [a.dir, b.dir] = [b.dir, a.dir];
  for (const d of [a, b]) { d.online = false; } await app.volumes.tick(); for (const d of [a, b]) d.online = true;
  const r = await run(app, 'D:\\相册', ['G:\\']);
  assert.deepEqual([r.verdict, r.moved.map((m) => [m.path, m.count])], ['KEEP', [['G:\\DCIM', 2]]]);
}));

T('temporary folders in the reference that the system cleans up are not copies; picking a folder inside one directly works as usual', async (w, app) => {
  files(w, 'E:\\旧', ['1', '2', '3', '4']);
  files(w, 'C:\\Users\\me\\AppData\\Local\\Temp\\解压', ['1']); files(w, 'C:\\Windows\\Temp', ['2']);
  files(w, 'C:\\users\\me\\appdata\\local\\Microsoft\\Windows\\INetCache\\x', ['3']); files(w, 'C:\\Users\\me\\Pictures\\Temp', ['4']);
  const r = await peek(app, 'E:\\旧', ['C:\\']);
  assert.deepEqual([r.counts.verified, r.counts.only], [1, 3]);
  assert.equal((await run(app, 'E:\\旧', ['C:\\Users\\me\\AppData\\Local\\Temp\\解压'])).counts.verified, 1);
  files(w, 'F:\\别处', ['2']);
  assert.equal((await run(app, 'C:\\Windows', ['F:\\别处'])).counts.verified, 1, 'on the side being checked nothing is left out');
}, { C: {} });

T('files left by a copy that stopped partway are not copies', async (w, app) => {
  files(w, 'E:\\旧', ['婚礼.mp4']); files(w, 'F:\\新', ['婚礼.mp4.unfinished-copy']); fs.renameSync(w.path('F:\\新\\婚礼.mp4.unfinished-copy'), w.path('F:\\新\\婚礼.mp4.unfinished-copy2'));
  w.write('F:\\新\\婚礼.mp4.unfinished-copy', '内容 婚礼.mp4'); w.write('F:\\新\\婚礼.mp4.unfinished-copy2', '内容 婚礼.mp4');
  assert.equal((await run(app, 'E:\\旧', ['F:\\新'])).counts.only, 1);
});

T('the history shows the results at the time, so you can tell which folders all had copies', async (w, app) => {
  files(w, 'E:\\照片', ['1']); files(w, 'E:\\半', ['1', '2']); w.mkdir('E:\\空'); files(w, 'F:\\备份', ['1']);
  for (const d of ['照片', '空', '半']) await run(app, `E:\\${d}`, ['F:\\备份']);
  assert.deepEqual(app.engine.history().map((h) => [h.cand, h.title]), [['E:\\半', 'Don’t clear it yet: 1 file is only here'], ['E:\\空', 'No files'], ['E:\\照片', 'Had copies back then']]);
});
