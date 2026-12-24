// Problems found in the fifth round of fault-finding. Each test walks through the steps as they happened.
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

T('FAT32 drive converted to NTFS: folders checked before are still skipped', async (w, app) => {
  // Windows gives the same folder unrelated IDs before and after converting
  w.patchStat = (p, st) => { if (/^E:\\./.test(p) && w.drives.get('E').fs === 'FAT32') st.ino %= 1000003n; };
  files(w, 'E:\\照片', ['1']); files(w, 'F:\\备份', ['1']);
  assert.equal((await run(app, 'E:\\照片', ['F:\\备份'])).verdict, 'CLEAR');
  Object.assign(w.drives.get('E'), { fs: 'NTFS', usn: true });
  assert.equal((await run(app, 'F:\\备份', ['E:\\'])).verdict, 'KEEP');
  assert.deepEqual((await app.check({ cand: 'F:\\备份', refs: ['E:\\照片'] })).problems, ['REF_PROMISED']);
}, { E: { fs: 'FAT32', usn: false } });

test('an old disk cloned to a new one: ticking once on the new one is enough, and checking the old one again never asks', () => withWorld({ drives: { C: { serial: 7n }, E: { serial: 7n } } }, async (w) => {
  files(w, 'E:\\照片', ['1', '2']); files(w, 'C:\\照片', ['1', '2']);
  const ino = (p) => fs.lstatSync(w.path(p), { bigint: true }).ino;
  const same = new Map(['照片', '照片\\1', '照片\\2'].map((p) => [ino(`C:\\${p}`), ino(`E:\\${p}`)]));
  w.patchStat = (p, st) => { if (p.startsWith('C:') && same.has(st.ino)) st.ino = same.get(st.ino); };
  const app = w.boot();
  assert.equal((await run(app, 'E:\\照片', ['C:\\照片'])).verdict, 'CLEAR');
  const r = await run(app, 'E:\\照片', ['C:\\照片']);
  assert.equal(r.verdict, 'KEEP');
  tick(app, r);
  for (let i = 0; i < 3; i++) assert.equal((await run(app, 'E:\\照片', ['C:\\照片'])).verdict, 'CLEAR', `time ${i + 1}`);
}));

for (const type of ['NTFS', 'exFAT', 'FAT32']) {
  T(`${type}: a ticked folder is renamed, a check calls it OK to clear, and it gets its old name back: the old tick must not come back to life`, async (w, app) => {
    const gap = () => new Promise((r) => { setTimeout(r, 40); }); // FAT32 created times are only accurate to 10 milliseconds, so the two folders need a gap
    for (const d of ['E:\\旧', 'E:\\整理', 'F:\\电脑']) { files(w, d, ['1']); await gap(); }
    if (type !== 'NTFS') w.patchStat = (p, st) => { if (p.endsWith('\\1')) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } }; // robocopy: the created time is the same as well
    await peek(app, 'E:\\旧', ['F:\\电脑']);
    const keep = async (cand, ref) => { let r = await peek(app, cand, [ref]); if (r.moved.length) { tick(app, r); r = await peek(app, cand, [ref]); } assert.equal(r.verdict, 'CLEAR', `${cand} against ${ref}`); };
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

T('the user moved the system temporary folder to another drive: its files are not copies either, and the skipped place is shown', async (w, app) => {
  files(w, 'E:\\U盘', ['合同', '照片']); files(w, 'F:\\Temp\\Rar$DIa', ['合同']); files(w, 'F:\\资料', ['照片']);
  const r = await run(app, 'E:\\U盘', ['F:\\']);
  assert.deepEqual([r.verdict, r.counts.verified, r.counts.only, r.passed], ['KEEP', 1, 1, ['F:\\Temp']]);
}, {}, { temps: ['F:\\Temp', 'F:\\Temp', 'Q:\\没有', undefined] });

T('Temp and Windows.old copied from an old PC to another drive are ordinary folders: they count as copies and can be picked directly', async (w, app) => {
  const old = ['Users\\me\\AppData\\Local\\Temp\\a', 'Windows\\Temp\\b', 'Windows.old\\Users\\me\\c'];
  files(w, 'E:', old); files(w, 'G:', old);
  const r = await peek(app, 'E:\\', ['G:\\']);
  assert.deepEqual([r.counts.verified, r.counts.only], [3, 0]);
  w.write('F:\\U盘\\1', '内容 Windows.old\\Users\\me\\c');
  assert.equal((await run(app, 'F:\\U盘', ['G:\\Windows.old\\Users'])).verdict, 'CLEAR');
});

T('leftovers of a stopped copy in the place to check (old and new names): says that copying them out is no use, and does not suggest it', async (w, app) => {
  files(w, 'E:\\A', ['1', '婚礼.mp4.未完成']); files(w, 'F:\\B', ['1', '婚礼.mp4.未完成']);
  let r = await peek(app, 'E:\\A', ['F:\\B']);
  assert.equal(r.states['A\\婚礼.mp4.未完成'], 'ONLY_HERE/LEFTOVER');
  assert.equal(r.title, 'Don’t clear it yet: 1 partly copied file is only here');
  assert.match(r.detail, /Copying it out still won’t count as a copy\. Delete it if you don’t need it; to keep it, rename it first/);
  files(w, 'E:\\A', ['新的']);
  r = await peek(app, 'E:\\A', ['F:\\B']);
  assert.match(r.title, /2 files are only here/); assert.match(r.lines.join(), /1 of them was left behind by a copy that stopped partway/);
  w.write('F:\\B\\婚礼.mp4', '内容 婚礼.mp4.未完成'); // With a complete one, it counts as having a copy
  assert.equal((await peek(app, 'E:\\A', ['F:\\B'])).states['A\\婚礼.mp4.未完成'], 'HAS_COPY');
  assert.match(stateText('ONLY_HERE', 'LEFTOVER').reason, /\.unfinished-copy.*\.未完成/);
});

test('a data file from an older version: saved aside, a new one made, everything works, and the user is told the earlier records are gone', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  files(w, 'E:\\旧', ['1']); files(w, 'F:\\备份', ['1']);
  const dbFile = `${w.path('E:\\').replace(/^\\\\\?\\/, '').replace(/\\+$/, '')}-data.db`;
  const old = new DatabaseSync(dbFile); old.exec('CREATE TABLE runs(id INTEGER PRIMARY KEY, revoked INTEGER); INSERT INTO runs VALUES(1, 0)'); old.close();
  let app = w.boot({ dbFile });
  assert.ok(app.db.sql(`SELECT value FROM meta WHERE key='lost_at'`).get().value > 0);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  await app.close();
  app = w.boot({ dbFile });
  assert.equal(app.engine.history().length, 1, 'data from the same version is used as it is');
  await app.close();
}));

for (const [name, extra] of [['the default personal temporary folder', {}], ['a new one in the system temporary folder', { LOCALAPPDATA: 'C:\\Users\\\u{20BB7}野\\AppData\\Local' }]]) {
  test(`when the path of the temporary folder has characters that can not be written, the helper is compiled elsewhere and still starts: ${name}`, async () => {
    const bad = `${process.env.TEMP}\\jpc-\u{20BB7}-${process.pid}`; // Characters that no system code page can write
    fs.mkdirSync(bad, { recursive: true });
    const env = { ...process.env, TEMP: bad, TMP: bad, ...extra };
    const seen = [];
    const h = startHelper({ spawnFn: (retry) => { seen.push(retry); return spawnHelper(retry, env); } });
    try {
      assert.ok((await h.volumes()).length > 0);
      assert.deepEqual(seen, [false, true], 'tries as it is first, and moves only if that fails');
      assert.match(plainTemp(env).TEMP, extra.LOCALAPPDATA ? /\\Temp\\jiupan-checker-\w+$/ : /^[ -~]+\\Temp$/);
    } finally {
      h.stop(); fs.rmSync(bad, { recursive: true, force: true });
      if (extra.LOCALAPPDATA) setTimeout(() => fs.rmSync(plainTemp(env).TEMP, { recursive: true, force: true }), 200);
    }
  });
}

test('power lost while creating the data file: the next start carries on without a false report of damage', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  files(w, 'E:\\旧', ['1']); files(w, 'F:\\备份', ['1']);
  const dbFile = `${w.path('E:\\').replace(/^\\\\\?\\/, '').replace(/\\+$/, '')}-half.db`;
  const half = new DatabaseSync(dbFile); half.exec('PRAGMA user_version=2; CREATE TABLE runs_x(id INTEGER)'); half.close();
  const app = w.boot({ dbFile });
  assert.equal(app.db.sql(`SELECT value FROM meta WHERE key='lost_at'`).get(), undefined);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  await app.close();
}));

// Seen with a real USB stick: the drive was there but couldn't be read, and Windows took over a minute to answer
T('one drive does not respond: other drives work as usual, picking it says there is no response, and it works again once it recovers', async (w, app) => {
  files(w, 'E:\\旧', ['1']); files(w, 'F:\\备份', ['1']); files(w, 'G:\\坏', ['1']);
  const real = w.io.promises.lstat; let calls = 0; let free; const stuck = new Promise((r) => { free = r; });
  w.io.promises.lstat = async (p, o) => { if (String(p).includes(w.drives.get('G').guid)) { calls++; await stuck; } return real(p, o); };
  const t = Date.now();
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).verdict, 'CLEAR');
  assert.deepEqual((await app.check({ cand: 'E:\\旧', refs: ['G:\\坏'] })).problems, ['NO_ANSWER']);
  assert.deepEqual((await app.check({ cand: 'G:\\坏', refs: ['F:\\备份'] })).problems, ['NO_ANSWER']);
  assert.ok(Date.now() - t < 5000); assert.equal(calls, 1, 'asked once without an answer, so no more questions pile up');
  free(); await new Promise((r) => { setTimeout(r, 20); });
  assert.equal((await run(app, 'G:\\坏', ['F:\\备份'])).verdict, 'CLEAR');
  const list = w.helper.volumes; w.helper.volumes = async () => (await list()).map((v) => (v.letter === 'G' ? { letter: 'G', guid: '', fs: 'SLOW', label: '', size: -1, free: -1, diskNo: -1, bus: -1 } : v));
  assert.deepEqual((await app.check({ cand: 'G:\\坏', refs: ['F:\\备份'] })).problems, ['NO_ANSWER'], 'the helper gets no answer either');
}, {}, { slowMs: 400 });
