// A file once called OK to clear can never serve as another file's copy again, wherever it is moved, whatever it is renamed to and however drive letters change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { movedText, planText } from '../src/texts.mjs';
import { withWorld } from './fakes.mjs';

const KINDS = { NTFS: { fs: 'NTFS' }, exFAT: { fs: 'exFAT', usn: false }, FAT32: { fs: 'FAT32', usn: false } };
const mv = (w, a, b) => fs.renameSync(w.path(a), w.path(b));
const E = (name, fn) => { for (const [k, o] of Object.entries(KINDS)) test(`${k}: ${name}`, () => withWorld({ drives: { E: o, F: {}, G: {} } }, (w) => fn(w, w.boot(), k))); };
/** Answers “I'll keep it” to every question */
const agree = (app) => { const s = app.engine.summary(); for (const x of s.skipped) app.engine.revoke(x.runId); if (s.moved.length) app.engine.keepMoved(s.moved.map((m) => m.key)); };
const verdict = async (app, cand, refs) => { const r = await app.check({ cand, refs }); assert.ok(r.view, JSON.stringify(r.problems)); app.engine.revoke(r.view.id); return r.view.verdict; };

E('a green subfolder is first dragged into a “to delete” folder', async (w, app) => {
  w.write('E:\\旧\\照片\\1', 'one'); w.write('E:\\旧\\合同', 'only'); w.write('F:\\备份\\1', 'one');
  assert.equal((await app.check({ cand: 'E:\\旧', refs: ['F:\\备份'] })).view.verdict, 'KEEP');
  w.mkdir('E:\\待删'); mv(w, 'E:\\旧\\照片', 'E:\\待删\\照片');
  for (const ref of ['E:\\', 'E:\\待删', 'E:\\待删\\照片']) assert.equal(await verdict(app, 'F:\\备份', [ref]), 'KEEP', ref);
  const [m] = app.engine.summary().moved;
  assert.deepEqual([m.path, m.names, m.was, m.count], ['E:\\待删\\照片', ['1'], 'E:\\旧', 1]);
  assert.match(movedText(m), /[Cc]alled OK to clear when you checked E:\\旧 on/);
  app.engine.keepMoved([m.key]);
  assert.equal(await verdict(app, 'F:\\备份', ['E:\\']), 'CLEAR');
  assert.deepEqual((await app.check({ cand: 'F:\\备份', refs: ['E:\\旧'] })).problems, ['REF_PROMISED'], 'only those files are let through, not the whole folder');
});

E('all the files inside are dragged away, or renamed midway', async (w, app) => {
  w.write('E:\\旧\\1', 'one'); w.write('E:\\旧\\2', 'two'); w.write('F:\\备份\\1', 'one'); w.write('F:\\备份\\2', 'two');
  assert.equal((await app.check({ cand: 'E:\\旧', refs: ['F:\\备份'] })).view.verdict, 'CLEAR');
  w.mkdir('E:\\待删'); mv(w, 'E:\\旧\\1', 'E:\\待删\\换了名字');
  assert.equal((await app.check({ cand: 'F:\\备份', refs: ['E:\\'] })).view.counts.only, 2);
  const run = await (async () => {
    const plan = await app.engine.makePlan({ mode: 'clean', cand: 'F:\\备份', refs: ['E:\\'] });
    let done = false;
    w.onCall = (op, p) => { if (!done && p.startsWith('F:')) { done = true; mv(w, 'E:\\旧', 'E:\\旧（可删）'); } };
    app.engine.start(plan); await app.engine.idle(); w.onCall = null;
    return app.engine.view();
  })();
  assert.notEqual(run.verdict, 'CLEAR');
  assert.equal(run.counts.verified, 0);
});

E('two folders swap names', async (w, app) => {
  w.write('E:\\照片\\1', 'one'); await new Promise((r) => { setTimeout(r, 20); }); w.write('E:\\整理\\1', 'one');
  assert.equal((await app.check({ cand: 'E:\\照片', refs: ['E:\\整理'] })).view.verdict, 'CLEAR');
  mv(w, 'E:\\照片', 'E:\\照片_旧'); mv(w, 'E:\\整理', 'E:\\照片');
  assert.equal((await app.check({ cand: 'E:\\照片', refs: ['E:\\'] })).view.verdict, 'KEEP');
});

E('renamed, and the old name goes to a new folder: the new folder is not asked about, and keeping it does not affect the old one', async (w, app, k) => {
  w.write('E:\\照片\\1', 'one'); w.write('F:\\备份\\1', 'one');
  await app.check({ cand: 'E:\\照片', refs: ['F:\\备份'] });
  mv(w, 'E:\\照片', 'E:\\照片_可删'); await new Promise((r) => { setTimeout(r, 20); }); w.write('E:\\照片\\2026', 'new');
  const r = await app.check({ cand: 'F:\\备份', refs: ['E:\\照片', 'G:\\'] });
  assert.deepEqual([r.view.verdict, r.plan.notices.filter((n) => n.runId)], ['KEEP', []]);
  app.engine.revoke(r.view.id);
  assert.equal(await verdict(app, 'F:\\备份', ['E:\\']), 'KEEP');
  const { skipped, moved } = app.engine.summary();
  assert.deepEqual([...skipped, ...moved].map((m) => m.path), ['E:\\照片_可删']);
  if (k === 'NTFS') { // With file IDs the whole folder is recognised; picking it directly also names where it is now
    assert.equal(skipped[0].was, 'E:\\照片');
    const p = (await app.engine.makePlan({ mode: 'clean', cand: 'F:\\备份', refs: ['E:\\照片_可删'] })).problems[0];
    assert.deepEqual([p.path, p.was], ['E:\\照片_可删', 'E:\\照片']);
    assert.match(planText(p.code, p), /it was at E:\\照片 then/);
  }
  agree(app);
  if (k === 'NTFS') { // Not clearing all of it doesn't mean everything inside stays: the files are asked about once more
    assert.equal(await verdict(app, 'F:\\备份', ['E:\\']), 'KEEP');
    assert.deepEqual([app.engine.summary().skipped.length, app.engine.summary().moved.map((m) => m.path)], [0, ['E:\\照片_可删']]);
    agree(app);
  }
  assert.equal(await verdict(app, 'F:\\备份', ['E:\\']), 'CLEAR');
});

E('the drive letter changed, so the notice shows the current one; after several checks of one folder, one click settles the whole folder', async (w, app) => {
  w.write('E:\\照片\\1', 'one'); w.write('F:\\备份\\1', 'one');
  let last;
  for (let i = 0; i < 3; i++) last = await app.check({ cand: 'E:\\照片', refs: ['F:\\备份'] });
  w.drives.get('E').online = false; await app.volumes.tick(); w.drives.get('E').online = true;
  w.reletter('E', 'H');
  const plan = await app.engine.makePlan({ mode: 'clean', cand: 'F:\\备份', refs: ['H:\\'] });
  const [n, ...more] = plan.notices.filter((x) => x.runId);
  assert.deepEqual([n.code, n.path, n.was, more.length], ['PROMISED_INSIDE_REF', 'H:\\照片', 'E:\\照片', 0]);
  app.engine.revoke(last.view.id);
  assert.equal((await app.engine.makePlan({ mode: 'clean', cand: 'F:\\备份', refs: ['H:\\照片'] })).ok, true);
  assert.equal(await verdict(app, 'F:\\备份', ['H:\\']), 'KEEP');
  assert.equal(app.engine.summary().moved[0].path, 'H:\\照片');
  agree(app);
  assert.equal(await verdict(app, 'F:\\备份', ['H:\\']), 'CLEAR');
});

E('after saying it will not all be cleared, files inside that were called OK to clear still have to be ticked place by place', async (w, app) => {
  w.write('E:\\旧\\1', 'one'); w.write('E:\\旧\\2', 'two'); w.write('F:\\备份\\1', 'one'); w.write('F:\\备份\\2', 'two');
  const first = await app.check({ cand: 'E:\\旧', refs: ['F:\\备份'] });
  w.mkdir('E:\\待删'); mv(w, 'E:\\旧\\1', 'E:\\待删\\1');
  app.engine.revoke(first.view.id);
  const r = await app.check({ cand: 'F:\\备份', refs: ['E:\\'] });
  assert.deepEqual([r.view.counts.verified, r.view.counts.only], [0, 2]);
  const { moved } = app.engine.summary();
  assert.deepEqual(moved.map((m) => m.path).sort(), ['E:\\待删', 'E:\\旧'].sort());
  app.engine.revoke(r.view.id); app.engine.keepMoved([moved.find((m) => m.path === 'E:\\旧').key]);
  const c = (await app.check({ cand: 'F:\\备份', refs: ['E:\\'] })).view.counts;
  assert.deepEqual([c.verified, c.only], [1, 1]);
});

test('cloned drive: can not be told from the original, so it is asked about too; a tick counts only for that drive', () => withWorld({ drives: { E: { ...KINDS.exFAT, serial: 7n }, F: {}, G: { ...KINDS.exFAT, serial: 7n } } }, async (w) => {
  w.write('E:\\照片\\1', 'one'); w.write('F:\\备份\\1', 'one');
  fs.cpSync(w.path('E:\\照片').slice(4), w.path('G:\\照片').slice(4), { recursive: true });
  w.patchStat = (p, st) => { if (/^[EG]:\\照片/.test(p)) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } }; // A clone even has the same created time
  w.drives.get('G').online = false;
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\照片', refs: ['F:\\备份'] })).view.verdict, 'CLEAR');
  w.drives.get('G').online = true; await app.volumes.refresh();
  assert.equal(await verdict(app, 'F:\\备份', ['G:\\']), 'KEEP', 'asked even with the original plugged in, since volume numbers swap when the reader slots do');
  w.drives.get('E').online = false; await app.volumes.tick();
  assert.equal(await verdict(app, 'F:\\备份', ['G:\\照片']), 'KEEP');
  assert.match(movedText(app.engine.summary().moved[0]), /no way to tell whether/);
  agree(app);
  assert.equal(await verdict(app, 'F:\\备份', ['G:\\照片']), 'CLEAR');
  w.drives.get('E').online = true; await app.volumes.refresh();
  assert.equal(await verdict(app, 'F:\\备份', ['E:\\']), 'KEEP', 'the original drive is not affected');
}));

test('copied on the same exFAT drive with its created time: can not be told apart, so it is asked about once; after saying it stays, never again', () => withWorld({ drives: { E: KINDS.exFAT, F: {} } }, async (w) => {
  w.write('E:\\旧\\1', 'one'); w.write('E:\\新\\1', 'one');
  w.patchStat = (p, st) => { if (p.endsWith('\\1')) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } };
  const app = w.boot();
  const go = async () => (await app.check({ cand: 'E:\\旧', refs: ['E:\\新'] })).view.verdict;
  assert.equal(await go(), 'CLEAR');
  assert.equal(await go(), 'KEEP');
  const [m] = app.engine.summary().moved;
  assert.match(movedText(m), /no way to tell whether/);
  app.engine.keepMoved([m.key]);
  for (let i = 0; i < 2; i++) assert.equal(await go(), 'CLEAR');
}));

test('after a failure, fingerprints without a change journal are not reused; a full disk is explained clearly and the program keeps working afterwards', () => withWorld({ drives: { E: KINDS.exFAT, F: {} } }, async (w) => {
  w.write('E:\\old\\box', 'AAAA'); w.write('F:\\lib\\box', 'AAAA');
  w.patchStat = (p, st) => { if (p === 'E:\\old\\box') { st.mtimeNs = 1n; st.ctimeNs = 1n; } };
  let trip = true;
  const app = w.boot({ hooks: { afterRead: async () => { if (trip) { w.drives.get('F').online = false; await app.volumes.tick(); w.drives.get('F').online = true; } } } });
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.status, 'failed');
  trip = false;
  fs.writeFileSync(w.path('E:\\old\\box'), 'BBBB');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'KEEP');

  for (let i = 0; i < 400; i++) w.write(`E:\\many\\${'长名字'.repeat(20)}${i}`, `${i}`);
  const pages = app.db.sql('PRAGMA page_count').get().page_count;
  app.db.exec(`PRAGMA max_page_count=${pages}`);
  const full = await app.check({ cand: 'E:\\many', refs: ['F:\\lib'] });
  assert.equal(full.view.status, 'failed');
  assert.match(full.view.detail, /is full/);
  app.db.exec('PRAGMA max_page_count=1000000');
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.verdict, 'KEEP');
}));

test('verification took over an hour, and the result is still fresh when it comes out', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  w.write('E:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const app = w.boot({ hooks: { afterProve: async (ctx) => { for (let i = 0; i < 400; i++) { w.clockSkew += 10_000; for (const [k] of ctx.epochs) await app.volumes.isOnline(k); } } } });
  assert.equal((await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] })).view.fresh, true);
  w.clockSkew += 61 * 60_000;
  assert.equal(app.engine.view().fresh, false);
}));
