import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withWorld } from './fakes.mjs';
import { planText } from '../src/texts.mjs';

const three = { drives: { E: {}, F: {}, G: {} } };
const T = (name, fn, opts = three) => test(name, () => withWorld(opts, fn));
const codes = (l) => l.map((p) => p.code);

T('8 the reference equals the candidate, is inside it, differs in case, or goes through a junction', async (w) => {
  w.mkdir('E:\\old\\in'); w.mkdir('F:\\x'); w.junction('F:\\x\\j', 'E:\\old');
  const { engine } = w.boot();
  for (const ref of ['E:\\old', 'E:\\old\\in', 'e:\\OLD', '"E:\\old\\"', 'E:/old/in/', 'F:\\x\\j', 'F:\\x\\j\\in']) {
    const p = await engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: [ref] });
    assert.deepEqual([p.ok, codes(p.problems)], [false, ['REF_INSIDE_CAND']], ref);
    assert.throws(() => engine.start(p), { code: 'BAD_PLAN' });
  }
  const p = await engine.makePlan({ mode: 'clean', cand: 'E:\\', refs: ['E:\\old'] });
  assert.deepEqual(codes(p.problems), ['REF_INSIDE_CAND']);
});

T('32 mutual copies: a place that was going to be cleared last time can not be a reference', async (w) => {
  w.write('E:\\A\\f', 'data'); w.write('F:\\B\\f', 'data'); w.write('E:\\A\\solo', 'solo'); w.write('F:\\B\\solo', 'solo');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\A', refs: ['F:\\B'] })).view.verdict, 'CLEAR');
  const back = (refs) => app.check({ cand: 'F:\\B', refs });
  assert.deepEqual((await back(['E:\\A'])).problems, ['REF_PROMISED']);
  const up = await back(['E:\\']);
  assert.ok(codes(up.plan.notices).includes('PROMISED_INSIDE_REF'));
  assert.equal(up.view.counts.only, 2, 'copies that are only in A do not count');
  app.engine.revoke(up.view.id);
  fs.renameSync(w.path('E:\\A'), w.path('E:\\renamed')); w.mkdir('E:\\renamed\\deep');
  assert.deepEqual((await back(['E:\\'])).view.counts.only, 2, 'also skipped while walking after being renamed');
  for (const ref of ['E:\\renamed', 'E:\\renamed\\deep']) assert.deepEqual((await back([ref])).problems, ['REF_PROMISED'], 'still recognised after being renamed');
  const first = app.engine.history().find((h) => h.cand === 'E:\\A');
  assert.equal(first.promised, true);
  app.engine.revoke(first.id);
  const r = await back(['E:\\renamed']);
  assert.equal(r.view.verdict, 'KEEP', 'not clearing all of it does not mean everything called OK to clear stays');
  app.engine.revoke(r.view.id); app.engine.keepMoved(app.engine.summary().moved.map((m) => m.key));
  assert.equal((await back(['E:\\renamed'])).view.verdict, 'CLEAR');
});

T('33 a circle of three places is stopped too, even when the result is KEEP', async (w) => {
  for (const p of ['E:\\A', 'F:\\B', 'G:\\C']) w.write(`${p}\\f`, 'data');
  w.write('E:\\A\\only', 'only in A');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\A', refs: ['F:\\B'] })).view.verdict, 'KEEP');
  assert.equal((await app.check({ cand: 'F:\\B', refs: ['G:\\C'] })).view.verdict, 'CLEAR');
  assert.deepEqual((await app.check({ cand: 'G:\\C', refs: ['E:\\A'] })).problems, ['REF_PROMISED']);
  assert.deepEqual((await app.check({ cand: 'G:\\C', refs: ['E:\\A'], mode: 'backup' })).problems, ['REF_PROMISED']);
  await app.close();
  assert.deepEqual((await w.boot().check({ cand: 'G:\\C', refs: ['E:\\A'] })).problems, ['REF_PROMISED'], 'still remembered after a restart');
});

T('checking a backup does not mark the place as due to be cleared', async (w) => {
  w.write('E:\\A\\f', 'data'); w.write('F:\\B\\f', 'data');
  const app = w.boot();
  assert.equal((await app.check({ cand: 'E:\\A', refs: ['F:\\B'], mode: 'backup' })).view.title, 'Everything is backed up');
  assert.equal((await app.check({ cand: 'F:\\B', refs: ['E:\\A'], mode: 'backup' })).view.verdict, 'CLEAR');
});

T('of nested and repeated references only the outer one is kept', async (w) => {
  w.mkdir('E:\\A'); w.mkdir('F:\\B\\in');
  const { engine } = w.boot();
  const p = await engine.makePlan({ mode: 'clean', cand: 'E:\\A', refs: ['F:\\B\\in', 'F:\\B', 'f:\\b', 'F:\\B\\in'] });
  assert.deepEqual([p.ok, p.refs.map((r) => r.real)], [true, ['F:\\B']]);
  assert.ok(codes(p.notices).includes('NESTED_REF'));
  assert.deepEqual(codes((await engine.makePlan({ mode: 'clean', cand: 'E:\\A', refs: [] })).problems), ['NO_REF']);
});

T('35 unsupported places', async (w) => {
  w.mkdir('E:\\ok'); w.write('E:\\file', 'x'); w.mkdir('E:\\$RECYCLE.BIN\\S-1');
  const { engine } = w.boot();
  const ask = async (cand) => codes((await engine.makePlan({ mode: 'clean', cand, refs: ['E:\\ok'] })).problems.filter((p) => p.where === 'cand'))[0];
  const want = {
    '\\\\server\\x': 'NOT_LOCAL', '\\\\localhost\\C$': 'NOT_LOCAL', 'relative\\x': 'NOT_LOCAL', '': 'NOT_LOCAL', '\\\\?\\E:\\ok': 'NOT_LOCAL',
    'E:\\nope': 'NOT_FOUND', 'E:\\file': 'NOT_FOUND', 'Q:\\': 'NOT_FOUND', 'E:\\$RECYCLE.BIN\\S-1': 'RECYCLE',
    'H:\\': 'NO_REAL_DISK', 'I:\\': 'NO_REAL_DISK', 'J:\\': 'NO_REAL_DISK', 'K:\\': 'NO_REAL_DISK', 'L:\\': 'BAD_FS', 'M:\\': 'NO_REAL_DISK',
  };
  for (const [p, code] of Object.entries(want)) {
    assert.equal(await ask(p), code, p);
    assert.ok(planText(code).length > 5 && !planText(code).includes(code));
  }
}, { drives: { E: {}, H: { diskNo: -1 }, I: { bus: 14 }, J: { bus: 15 }, K: { bus: 16 }, L: { fs: 'ReFS' }, M: { bus: -1 } } });

T('notices: same disk, OneDrive, has to be read again', async (w) => {
  w.mkdir('E:\\OneDrive - Me\\p'); w.mkdir('E:\\k'); w.mkdir('F:\\l');
  const p = await w.boot().engine.makePlan({ mode: 'clean', cand: 'E:\\OneDrive - Me\\p', refs: ['E:\\k', 'F:\\l'] });
  assert.deepEqual(codes(p.notices).sort(), ['ONEDRIVE', 'REREAD', 'SAME_DISK']);
}, { drives: { E: {}, F: { fs: 'exFAT', usn: false } } });
