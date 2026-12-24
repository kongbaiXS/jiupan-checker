// Runs web/app.js unchanged against the real interface. It guards against the page showing, or a click doing, something other than what the user sees.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCopier } from '../src/copyout.mjs';
import { startServer } from '../src/server.mjs';
import { openTab, until, wait } from './dom.mjs';
import { withWorld } from './fakes.mjs';

const token = 'a'.repeat(64);
const T = (name, fn, boot = {}) => test(`page: ${name}`, () => withWorld({ drives: { E: {}, F: {}, G: { fs: 'FAT32', usn: false } } }, async (w) => {
  const app = w.boot(boot);
  const copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io });
  const s = await startServer({ db: app.db, engine: app.engine, copier, volumes: app.volumes, token, session: app.session, now: w.now, io: w.io });
  let tab = null;
  try {
    await fn({ w, app, copier, open: async () => { tab = await openTab({ base: `http://127.0.0.1:${s.port}`, token }); return tab; } });
  } finally { tab?.close(); await s.close(); }
}));
const type = (el, v) => { el.value = v; el.fire('input'); };
const inputs = (box) => box.all((e) => e.tag === 'input' && e.type === 'text');
const banner = (tab) => tab.main.all((e) => /^verdict/.test(e.className))[0];

T('after the path changes, a late plan for the old path can not enable “Start checking”', async ({ w, app, open }) => {
  w.write('E:\\旧照片\\a', 'a'); w.write('E:\\旧照片2\\b', 'b'); w.write('F:\\lib\\a', 'a');
  const tab = await open();
  await until(() => tab.main.button('Start checking'));
  const [cand, ref] = inputs(tab.main);
  let hold = true;
  tab.delay = async (p) => { while (p === '/api/plan' && hold) await wait(5); };
  type(ref, 'F:\\lib'); type(cand, 'E:\\旧照片');
  await until(() => tab.log.some((l) => l.includes('/api/plan')));
  type(cand, 'E:\\旧照片2');
  hold = false;
  await wait(200);
  assert.equal(tab.main.button('Start checking').disabled, true);
  await until(() => !tab.main.button('Start checking').disabled);
  tab.main.button('Start checking').click();
  await until(() => app.engine.latest()?.status === 'concluded');
  assert.equal(app.engine.view().cand.path, 'E:\\旧照片2');
  await until(() => banner(tab));
  assert.match(tab.main.textContent, /Don’t clear it yet: 1 file is only here/);
});

T('after the destination changes nothing is copied to the old one; after cancelling, the last result is still there', async ({ w, app, copier, open }) => {
  w.write('E:\\old\\a', 'a'); w.mkdir('F:\\lib'); w.mkdir('F:\\备份');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.button('Copy out the files that are only here'));
  tab.main.button('Copy out the files that are only here').click();
  const [dest] = inputs(tab.dialog);
  type(dest, 'F:\\');
  await until(() => !tab.dialog.button('Start copying').disabled);
  type(dest, 'F:\\备份');
  assert.equal(tab.dialog.button('Start copying').disabled, true);
  await until(() => !tab.dialog.button('Start copying').disabled);
  tab.dialog.button('Start copying').click();
  await until(() => tab.main.button('Add as a reference and check again'));
  assert.match(copier.view().destPath, /^F:\\备份\\Copied from old/);
  tab.main.button('Copy out the files that are only here').click();
  type(inputs(tab.dialog)[0], 'F:\\');
  await until(() => !tab.dialog.button('Start copying').disabled);
  tab.dialog.button('Cancel').click();
  await wait(100);
  assert.ok(tab.main.button('Add as a reference and check again'));
});

T('green: gone when disconnected, when in the background, and for unknown results', async ({ w, app, open }) => {
  w.write('E:\\old\\s\\a', 'a'); w.write('F:\\lib\\a', 'a');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => /green/.test(banner(tab)?.className));
  const greens = () => tab.main.all((e) => /\bgreen\b/.test(e.className)).length;
  await until(() => greens() >= 3);
  tab.down = true;
  tab.document.hidden = true; tab.listeners.visibilitychange();
  assert.equal(greens(), 0, 'turns gray at once when leaving');
  tab.document.hidden = false; tab.listeners.visibilitychange();
  await wait(50);
  assert.equal(greens(), 0, 'stays gray after coming back until the program has answered');
  tab.down = false; tab.listeners.visibilitychange();
  await until(() => greens() >= 3);
  const real = app.engine.view;
  app.engine.view = () => ({ ...real(), verdict: 'SOMETHING_NEW' });
  await until(() => greens() === 0);
  assert.match(tab.main.textContent, /Can’t be sure/);
  const now = Date.now;
  app.engine.view = real;
  await until(() => greens() >= 3);
  tab.down = true;
  try { Date.now = () => now() + 11_000; await until(() => greens() === 0 && !tab.offline.hidden); } finally { Date.now = now; }
});

T('after clearing as told, other folders on that drive can still be references', async ({ w, app, open }) => {
  w.write('G:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a'); w.write('G:\\keep\\a', 'a');
  await app.check({ cand: 'G:\\old', refs: ['F:\\lib'] });
  w.remove('G:\\old');
  await wait(20);
  const tab = await open();
  await until(() => tab.nav.button('Check another place'));
  tab.nav.button('Check another place').click();
  const [cand, ref] = inputs(tab.main);
  type(cand, 'F:\\lib'); type(ref, 'G:\\keep');
  await until(() => !tab.main.button('Start checking').disabled);
  tab.main.button('Start checking').click();
  await until(() => /OK to clear/.test(tab.main.textContent));
});

T('after plugging the drive in, coming back to the page or one click checks the places again', async ({ w, open }) => {
  w.write('E:\\old\\a', 'a'); w.mkdir('F:\\lib');
  w.drives.get('F').online = false;
  const tab = await open();
  await until(() => tab.main.button('Start checking'));
  const [cand, ref] = inputs(tab.main);
  type(cand, 'E:\\old'); type(ref, 'F:\\lib');
  await until(() => tab.main.button('Try again'));
  w.drives.get('F').online = true;
  tab.listeners.visibilitychange();
  await until(() => !tab.main.button('Start checking').disabled);
  w.drives.get('F').online = false;
  type(ref, 'F:\\lib');
  await until(() => tab.main.button('Try again'));
  w.drives.get('F').online = true;
  tab.main.button('Try again').click();
  await until(() => !tab.main.button('Start checking').disabled);
});

T('with only unconfirmed files, the copy button and the notice talk about the same thing', async ({ w, app, open }) => {
  w.write('E:\\old\\v.mp4', 'video'); w.write('F:\\lib\\v.mp4', 'video');
  w.attr.set('F:\\lib\\v.mp4', 0x400020); // The one in the reference is online only
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.button('Try to copy the unconfirmed files'));
  assert.equal(tab.main.button('Copy out the files that are only here'), undefined);
  tab.main.button('Try to copy the unconfirmed files').click();
  type(inputs(tab.dialog)[0], 'F:\\');
  await until(() => !tab.dialog.button('Start copying').disabled);
  const box = tab.dialog.all((e) => e.tag === 'input' && e.type === 'checkbox')[0];
  assert.equal(box.checked, true);
  box.checked = false; box.fire('change');
  await until(() => /1 file couldn’t be confirmed/.test(tab.dialog.textContent));
});

T('copying to a drive that was cleared: says which check it was, and one click makes it usable', async ({ w, app, open }) => {
  w.write('G:\\a', 'a'); w.write('F:\\lib\\a', 'a'); w.write('E:\\old\\solo', 'solo');
  for (let i = 0; i < 3; i++) await app.check({ cand: 'G:\\', refs: ['F:\\lib'] });
  w.remove('G:\\a');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.button('Copy out the files that are only here'));
  tab.main.button('Copy out the files that are only here').click();
  type(inputs(tab.dialog)[0], 'G:\\');
  await until(() => tab.dialog.button('I won’t clear the place I picked'));
  tab.dialog.button('I won’t clear the place I picked').click();
  await until(() => !tab.dialog.button('Start copying').disabled);
});

T('the reference holds things checked before: nothing happens without a tick, and only ticked places are let through', async ({ w, app, open }) => {
  for (const [d, n] of [['全家福', 1], ['旅行', 2], ['合同', 3]]) { w.write(`E:\\旧\\${d}\\${n}`, `内容${n}`); w.write(`F:\\备份\\${n}`, `内容${n}`); }
  await app.check({ cand: 'E:\\旧', refs: ['F:\\备份'] });
  w.mkdir('E:\\留着'); w.mkdir('E:\\要删的');
  for (const [d, to] of [['全家福', '留着'], ['旅行', '要删的'], ['合同', '要删的']]) fs.renameSync(w.path(`E:\\旧\\${d}`), w.path(`E:\\${to}\\${d}`));
  await app.check({ cand: 'F:\\备份', refs: ['E:\\'] });
  const tab = await open();
  await until(() => tab.main.button('The ticked ones will stay here'));
  const boxes = tab.main.all((e) => e.tag === 'input' && e.type === 'checkbox');
  const label = (b) => b.parent.textContent;
  assert.equal(boxes.length, 3);
  const go = tab.main.button('The ticked ones will stay here');
  assert.equal(go.disabled, true);
  const box = boxes.find((b) => label(b).startsWith('E:\\留着\\全家福'));
  assert.match(label(box), /1 file directly in this folder: 1\. Called OK to clear when you checked E:\\旧 on /);
  box.checked = true; box.fire('change');
  assert.equal(go.disabled, false);
  go.click();
  await until(() => tab.main.button('Start checking') && !tab.main.button('Start checking').disabled);
  tab.main.button('Start checking').click();
  await until(() => /Don’t clear it yet: 2 files are only here/.test(tab.main.textContent));
  await until(() => tab.main.all((e) => e.tag === 'input' && e.type === 'checkbox').length === 2);
});

T('a checked folder was renamed: the result page says it was skipped, and the check can go on after answering', async ({ w, app, open }) => {
  w.write('E:\\照片\\1', 'one'); w.write('F:\\备份\\1', 'one');
  await app.check({ cand: 'E:\\照片', refs: ['F:\\备份'] });
  fs.renameSync(w.path('E:\\照片'), w.path('E:\\相册'));
  await app.check({ cand: 'F:\\备份', refs: ['E:\\'] });
  const tab = await open();
  const again = async () => { await until(() => tab.main.button('Start checking') && !tab.main.button('Start checking').disabled); tab.main.button('Start checking').click(); };
  await until(() => tab.main.button('I won’t clear all of it'));
  assert.match(tab.main.textContent, /E:\\相册, which is in the reference, .*it was at E:\\照片 then.*It is skipped this time/);
  tab.main.button('I won’t clear all of it').click();
  await again();
  const tick = async (path) => {
    await until(() => tab.main.button('The ticked ones will stay here'));
    const [box] = tab.main.all((e) => e.tag === 'input' && e.type === 'checkbox');
    assert.ok(box.parent.textContent.startsWith(path), box.parent.textContent);
    box.checked = true; box.fire('change'); tab.main.button('The ticked ones will stay here').click();
  };
  await tick('E:\\相册');
  await again();
  await until(() => /OK to clear/.test(banner(tab)?.textContent));
});

T('opening a list after the program was closed: explains why instead of doing nothing', async ({ w, app, open }) => {
  w.write('E:\\old\\s\\a', 'a'); w.write('F:\\lib\\a', 'a');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.all((e) => e.tag === 'summary' && /Has a copy/.test(e.textContent)).length === 1);
  tab.down = true;
  tab.main.all((e) => e.tag === 'details')[0].open = true;
  await until(() => /program isn’t responding/.test(tab.main.textContent));
  tab.down = false;
  tab.main.button('Show more').click();
  await until(() => /Copy: F:\\lib\\a/.test(tab.main.textContent) && !/program isn’t responding/.test(tab.main.textContent));
});

let hold = false;
T('while running: only says that nothing was found so far, not that the reference has none; skipped places are listed only at the end', async ({ w, app, open }) => {
  w.write('E:\\旧\\a', '同'); w.write('E:\\旧\\b', '有副本'); w.write('F:\\Recycled\\a', '同'); w.write('F:\\资料\\b', '有副本');
  hold = true;
  const done = app.check({ cand: 'E:\\旧', refs: ['F:\\'] });
  const tab = await open();
  await until(() => /So far, 1 file had nothing in the reference that could count as a copy\. You’ll see why when the check is done\./.test(tab.main.textContent));
  assert.doesNotMatch(tab.main.textContent, /for sure/);
  hold = false;
  await done;
  await until(() => /Don’t clear it yet/.test(banner(tab)?.textContent ?? ''));
  await until(() => /Places in the reference that were skipped/.test(tab.main.textContent));
  assert.match(tab.main.textContent, /Places in the reference that were skipped \(1\)Windows cleans these places up automatically, so files in them don’t count as copies\.F:\\Recycled/);
}, { hooks: { afterRead: async () => { while (hold) await wait(5); } } });

T('files whose size and date can not be read are not shown as 0 bytes or 1970', async ({ w, app, open }) => {
  w.write('E:\\旧\\坏名字', 'x'); w.write('F:\\lib\\a', 'a');
  w.onCall = (op, p) => { if (op === 'lstat' && p === 'E:\\旧\\坏名字') throw Object.assign(new Error('x'), { code: 'ENOENT' }); };
  await app.check({ cand: 'E:\\旧', refs: ['F:\\lib'] });
  const tab = await open();
  const get = async (p) => (await globalThis.fetch(p, { headers: { 'X-Token': token } }));
  await until(() => /couldn’t be confirmed/.test(banner(tab)?.textContent ?? ''));
  const { dir } = await (await get('/api/tree')).json();
  const { files } = await (await get(`/api/files?dir=${dir.id}&group=unsure&after=0`)).json();
  assert.deepEqual([files.length, files[0].mtime, files[0].sizeText], [1, null, 'Size not counted']);
  const csv = await (await get('/api/export?group=unsure')).text();
  assert.match(csv, /坏名字"?,"?"?,"?"?,/); assert.doesNotMatch(csv, /1970/);
});

T('with only partly copied files left, nobody is asked to copy them again', async ({ w, app, open }) => {
  w.write('E:\\旧\\片.mp4.unfinished-copy', 'x'); w.write('F:\\lib\\a', 'a');
  await app.check({ cand: 'E:\\旧', refs: ['F:\\lib'] });
  let tab = await open();
  await until(() => /1 partly copied file is only here/.test(banner(tab)?.textContent ?? ''));
  assert.ok(tab.main.button('Export the list')); assert.equal(tab.main.button('Copy out the files that are only here'), undefined);
  tab.close();
  w.write('E:\\旧\\b', 'b');
  await app.check({ cand: 'E:\\旧', refs: ['F:\\lib'] });
  tab = await open();
  await until(() => tab.main.button('Copy out the files that are only here'));
});

T('checking the places takes very long: says what it is waiting for, and shows the result once there is an answer', async ({ w, open }) => {
  w.write('E:\\旧\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const tab = await open();
  await until(() => tab.main.button('Start checking'));
  let slow = true; tab.delay = async (p) => { while (p === '/api/plan' && slow) await wait(5); };
  const [cand, ref] = inputs(tab.main); type(cand, 'E:\\旧'); type(ref, 'F:\\lib');
  await until(() => /Checking these places/.test(tab.main.textContent));
  slow = false;
  await until(() => !tab.main.button('Start checking').disabled);
  assert.doesNotMatch(tab.main.textContent, /Checking these places/);
});
