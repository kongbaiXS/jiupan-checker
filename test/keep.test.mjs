// When the user says “I'll keep it”, only the places written in the notice are let through, and only in that very place. What the third and fourth rounds of fault-finding turned up is all here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gather } from '../src/gather.mjs';
import { movedText, planText, when } from '../src/texts.mjs';
import { withWorld } from './fakes.mjs';

const KINDS = { NTFS: { fs: 'NTFS' }, exFAT: { fs: 'exFAT', usn: false }, FAT32: { fs: 'FAT32', usn: false } };
const E = (name, fn) => { for (const [k, o] of Object.entries(KINDS)) test(`${k}: ${name}`, () => withWorld({ drives: { E: o, F: {}, G: {} } }, (w) => fn(w, w.boot(), k))); };
const mv = (w, a, b) => { w.mkdir(b.slice(0, b.lastIndexOf('\\') + 1)); fs.renameSync(w.path(a), w.path(b)); };
const files = (w, dir, names) => { for (const n of names) { w.write(`${dir}\\${n}`, `内容 ${n}`); } };
const run = async (app, cand, refs) => { const r = await app.check({ cand, refs }); assert.ok(r.view, JSON.stringify(r.problems)); return { ...r, moved: app.engine.summary().moved }; };
/** Withdraws right after checking, so later checks aren't affected */
const peek = async (app, cand, refs) => { const r = await run(app, cand, refs); app.engine.revoke(r.view.id); return r; };

E('a small folder and then the whole drive were checked: keeping the drive does not let through what was moved out of the small folder', async (w, app, k) => {
  files(w, 'E:\\盘\\照片', ['1']); files(w, 'E:\\盘', ['只在这里']); files(w, 'F:\\备份', ['1']);
  assert.equal((await run(app, 'E:\\盘\\照片', ['F:\\备份'])).view.verdict, 'CLEAR');
  const whole = await run(app, 'E:\\盘', ['F:\\备份']);
  assert.equal(whole.view.verdict, 'KEEP');
  app.engine.revoke(whole.view.id);
  if (k === 'NTFS') mv(w, 'E:\\盘\\照片\\1', 'E:\\盘\\待删\\1'); else mv(w, 'E:\\盘\\照片', 'E:\\盘\\待删');
  const r = await peek(app, 'F:\\备份', ['E:\\盘']);
  assert.equal(r.view.verdict, 'KEEP');
  assert.deepEqual([r.moved.length, r.moved[0].path], [1, 'E:\\盘\\待删']);
  app.engine.keepMoved([r.moved[0].key]);
  assert.equal((await peek(app, 'F:\\备份', ['E:\\盘'])).view.verdict, 'CLEAR');
});

E('files from one check are now in several places: one entry per place, and ticking one lets only that one through', async (w, app) => {
  files(w, 'E:\\旧', ['a\\1', 'a\\2', 'b\\3', 'c\\4']); files(w, 'F:\\备份', ['1', '2', '3', '4'].map((n) => n));
  for (const [n, d] of [['1', 'a'], ['2', 'a'], ['3', 'b'], ['4', 'c']]) w.write(`F:\\备份\\${n}`, `内容 ${d}\\${n}`);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).view.verdict, 'CLEAR');
  mv(w, 'E:\\旧\\a', 'E:\\留着\\a'); mv(w, 'E:\\旧\\b', 'E:\\要删的\\b'); mv(w, 'E:\\旧\\c\\4', 'E:\\要删的\\4');
  const r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual(r.moved.map((m) => [m.path, m.count, m.deep, m.names]), [['E:\\留着\\a', 2, false, ['1', '2']], ['E:\\要删的', 1, false, ['4']], ['E:\\要删的\\b', 1, false, ['3']]]);
  const pick = r.moved.find((m) => m.path === 'E:\\留着\\a');
  app.engine.keepMoved([pick.key]);
  const again = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([again.view.counts.verified, again.view.counts.only], [2, 2]);
  assert.deepEqual(again.moved.map((m) => m.path), ['E:\\要删的', 'E:\\要删的\\b']);
  assert.throws(() => app.engine.keepMoved([pick.key]), /NOT_FOUND/, 'once the list has changed, old ticks must not count');
  app.engine.keepMoved([again.moved[0].key]);
  assert.equal((await peek(app, 'F:\\备份', ['E:\\'])).view.counts.only, 1, 'the entry for a parent folder covers only the files directly in it, not subfolders');
});

test('NTFS: a renamed folder is skipped whole and explained, files moved out of it get their own entry, and answering one does not let the other through', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  const app = w.boot();
  files(w, 'E:\\旧', ['1', '2']); files(w, 'F:\\备份', ['1', '2']);
  await run(app, 'E:\\旧', ['F:\\备份']);
  mv(w, 'E:\\旧\\1', 'E:\\珍藏\\1'); mv(w, 'E:\\旧', 'E:\\旧_可删');
  w.write('E:\\旧_可删\\后来放进来的', '后来'); w.write('F:\\备份\\3', '后来'); // Never called OK to clear, but it would be deleted along with the folder
  let r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.view.counts.verified, r.moved.map((m) => m.path), app.engine.summary().skipped.map((s) => [s.path, s.was])], [0, ['E:\\珍藏'], [['E:\\旧_可删', 'E:\\旧']]]);
  assert.match(planText('PROMISED_INSIDE_REF', app.engine.summary().skipped[0]), /E:\\旧_可删, which is in the reference, .*it was at E:\\旧 then.*It is skipped this time/);
  app.engine.revoke(app.engine.summary().skipped[0].runId);
  assert.deepEqual(app.engine.summary().skipped, []);
  r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.view.counts.verified, r.moved.map((m) => m.path)], [1, ['E:\\旧_可删', 'E:\\珍藏']]);
  app.engine.keepMoved([r.moved[1].key]);
  r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.view.counts.verified, r.moved.map((m) => m.path)], [2, ['E:\\旧_可删']]);
}));

test('a renamed folder: when a subfolder of it is picked, the notice names the whole folder', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  const app = w.boot();
  files(w, 'E:\\旧', ['照片\\1', '文档\\2']); files(w, 'F:\\备份', ['照片\\1', '文档\\2']);
  await run(app, 'E:\\旧', ['F:\\备份']);
  mv(w, 'E:\\旧', 'E:\\待删');
  const { problems: [p] } = await app.engine.makePlan({ mode: 'clean', cand: 'F:\\备份\\文档', refs: ['E:\\待删\\文档'] });
  assert.deepEqual([p.code, p.path, p.was], ['REF_PROMISED', 'E:\\待删', 'E:\\旧']);
  assert.match(planText(p.code, p), /If not, use the button below to continue\. Files inside that were called OK to clear will be listed after the check/);
  // Doing what the notice says: say it won't all be cleared, then tick only the part to keep
  app.engine.revoke(p.runId);
  const r = await peek(app, 'F:\\备份\\文档', ['E:\\待删\\文档']);
  assert.equal(r.view.verdict, 'KEEP');
  app.engine.keepMoved(r.moved.map((m) => m.key));
  assert.equal((await peek(app, 'F:\\备份\\文档', ['E:\\待删\\文档'])).view.verdict, 'CLEAR');
  assert.equal((await peek(app, 'F:\\备份\\照片', ['E:\\'])).view.verdict, 'KEEP');
}));

for (const type of ['exFAT', 'FAT32']) {
  test(`${type}: copied with its created time, then the names are swapped: the one to be deleted never becomes a copy`, async () => {
    for (const inner of [false, true]) {
      await withWorld({ drives: { E: KINDS[type], F: {} } }, async (w) => {
        const app = w.boot();
        files(w, 'E:\\照片', ['1', '2']); files(w, 'E:\\照片整理', ['1', '2']);
        w.patchStat = (p, st) => { if (/\\[12]$/.test(p)) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } };
        assert.equal((await run(app, 'E:\\照片', ['E:\\照片整理'])).view.verdict, 'CLEAR');
        if (inner) for (const n of ['1', '2']) { mv(w, `E:\\照片\\${n}`, `E:\\可删\\${n}`); mv(w, `E:\\照片整理\\${n}`, `E:\\照片\\${n}`); } else { mv(w, 'E:\\照片', 'E:\\可删'); mv(w, 'E:\\照片整理', 'E:\\照片'); }
        const r = await run(app, 'E:\\照片', ['E:\\']);
        assert.equal(r.view.verdict, 'KEEP');
        assert.ok(r.moved.some((m) => m.path === 'E:\\可删'));
      });
    }
  });
  test(`${type}: when two files can't be told apart, only the place said to be kept is let through, and giving its name to another folder does not count`, () => withWorld({ drives: { E: KINDS[type], F: {} } }, async (w) => {
    const app = w.boot();
    files(w, 'E:\\旧', ['1']); files(w, 'E:\\整理', ['1']); files(w, 'F:\\备份', ['1']);
    w.patchStat = (p, st) => { if (p.endsWith('\\1')) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } };
    await run(app, 'E:\\旧', ['F:\\备份']);
    mv(w, 'E:\\旧\\1', 'E:\\待删\\1');
    const r = await peek(app, 'F:\\备份', ['E:\\']);
    assert.deepEqual(r.moved.map((m) => m.path), ['E:\\待删', 'E:\\整理']);
    app.engine.keepMoved([r.moved[1].key]);
    assert.equal((await peek(app, 'F:\\备份', ['E:\\'])).view.verdict, 'CLEAR');
    assert.equal((await peek(app, 'E:\\整理', ['E:\\'])).view.verdict, 'KEEP', 'the one to be deleted must not prove that the tidy one can go');
    await new Promise((res) => { setTimeout(res, 20); });
    mv(w, 'E:\\整理', 'E:\\整理_2'); mv(w, 'E:\\待删', 'E:\\整理');
    assert.equal((await peek(app, 'F:\\备份', ['E:\\整理'])).view.verdict, 'KEEP');
  }));
}

test('cloned drive: ticking on the new drive leaves the records of the original alone', () => withWorld({ drives: { C: { serial: 7n }, E: { serial: 7n }, F: {}, G: {} } }, async (w) => {
  files(w, 'E:\\照片', ['1']); files(w, 'G:\\U盘', ['1']); files(w, 'C:\\相册', ['1']);
  const ino = (p) => fs.lstatSync(w.path(p), { bigint: true }).ino;
  const same = new Map([[ino('C:\\相册'), ino('E:\\照片')], [ino('C:\\相册\\1'), ino('E:\\照片\\1')]]);
  w.patchStat = (p, st) => { if (p.startsWith('C:') && same.has(st.ino)) st.ino = same.get(st.ino); };
  const app = w.boot();
  assert.equal((await run(app, 'E:\\照片', ['G:\\'])).view.verdict, 'CLEAR');
  w.drives.get('E').online = false; await app.volumes.tick();
  const r = await peek(app, 'G:\\U盘', ['C:\\']);
  const [m] = r.moved;
  assert.deepEqual([r.view.verdict, m.path], ['KEEP', 'C:\\相册']);
  assert.match(movedText(m), /the same as what was called OK to clear .*no way to tell whether/);
  app.engine.keepMoved([m.key]);
  assert.equal((await peek(app, 'G:\\U盘', ['C:\\'])).view.verdict, 'CLEAR');
  w.drives.get('E').online = true; await app.volumes.refresh();
  assert.equal((await peek(app, 'G:\\U盘', ['E:\\'])).view.verdict, 'KEEP');
}));

test('a renamed folder whose result was “don’t clear it yet” is not said to have been called OK to clear', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  const app = w.boot();
  files(w, 'E:\\旧', ['1', '日记']); files(w, 'F:\\备份', ['1']);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).view.verdict, 'KEEP');
  mv(w, 'E:\\旧', 'E:\\老资料');
  await run(app, 'F:\\备份', ['E:\\']);
  const [s] = app.engine.summary().skipped; const text = planText('PROMISED_INSIDE_REF', s);
  assert.equal(s.path, 'E:\\老资料');
  assert.doesNotMatch(text, /OK to clear/);
  assert.match(text, /with “Clear an old drive” on .* \(it was at E:\\旧 then\)/);
}));

test('many folders are merged into a few entries, and every file is in exactly one', () => {
  const count = (l) => l.reduce((n, x) => n + x.count, 0);
  assert.deepEqual(gather([{ dir: 'E:\\', count: 2 }], 12), [{ path: 'E:\\', deep: false, count: 2 }]);
  assert.deepEqual(gather([{ dir: 'E:\\待删\\a\\b', count: 5 }], 12), [{ path: 'E:\\待删\\a\\b', deep: false, count: 5 }]);
  assert.deepEqual(gather([{ dir: 'E:\\', count: 1 }, { dir: 'E:\\a', count: 2 }, { dir: 'E:\\a\\b', count: 3 }], 12),
    [{ path: 'E:\\', deep: false, count: 1 }, { path: 'E:\\a', deep: false, count: 2 }, { path: 'E:\\a\\b', deep: false, count: 3 }]);
  const many = [{ dir: 'E:\\留着', count: 3 }, ...Array.from({ length: 40 }, (_, i) => ({ dir: `E:\\可删\\d${i}`, count: 1 }))];
  assert.deepEqual(gather(many, 12), [{ path: 'E:\\可删', deep: true, count: 40 }, { path: 'E:\\留着', deep: false, count: 3 }]);
  for (let s = 1; s < 300; s++) { // Random: the total stays the same, no overlaps, never above the limit (unless the outermost level alone has more)
    let a = s; const r = (n) => { a = (a * 48271) % 2147483647; return a % n; };
    const dirs = [...new Set(Array.from({ length: 1 + r(30) }, () => `E:\\${Array.from({ length: r(4) }, () => 'xyz'[r(3)]).join('\\')}`))].map((dir) => ({ dir, count: 1 + r(5) }));
    const out = gather(dirs, 12);
    assert.ok(out.length <= 12);
    assert.equal(count(out), count(dirs));
    for (const { dir, count: n } of dirs) assert.equal(out.filter((o) => (o.deep ? `${dir}\\`.startsWith(o.path.endsWith('\\') ? o.path : `${o.path}\\`) : dir === o.path)).length, 1, `${dir} ${n}`);
  }
});

test('dates from earlier years include the year', () => {
  const y = new Date().getFullYear();
  assert.equal(when(new Date(2009, 11, 20, 10, 11).getTime()), 'Dec 20, 2009, 10:11');
  assert.equal(when(new Date(y, 0, 2, 3, 4).getTime()), 'Jan 2, 03:04');
});
