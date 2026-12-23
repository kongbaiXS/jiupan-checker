// 原样运行 web/app.js，连着真的接口。防的是：页面显示的、点下去做的，和用户看到的不一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCopier } from '../src/copyout.mjs';
import { startServer } from '../src/server.mjs';
import { openTab, until, wait } from './dom.mjs';
import { withWorld } from './fakes.mjs';

const token = 'a'.repeat(64);
const T = (name, fn, boot = {}) => test(`页面：${name}`, () => withWorld({ drives: { E: {}, F: {}, G: { fs: 'FAT32', usn: false } } }, async (w) => {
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

T('改了路径，旧路径的计划再返回也点不亮「开始核对」', async ({ w, app, open }) => {
  w.write('E:\\旧照片\\a', 'a'); w.write('E:\\旧照片2\\b', 'b'); w.write('F:\\lib\\a', 'a');
  const tab = await open();
  await until(() => tab.main.button('开始核对'));
  const [cand, ref] = inputs(tab.main);
  let hold = true;
  tab.delay = async (p) => { while (p === '/api/plan' && hold) await wait(5); };
  type(ref, 'F:\\lib'); type(cand, 'E:\\旧照片');
  await until(() => tab.log.some((l) => l.includes('/api/plan')));
  type(cand, 'E:\\旧照片2');
  hold = false;
  await wait(200);
  assert.equal(tab.main.button('开始核对').disabled, true);
  await until(() => !tab.main.button('开始核对').disabled);
  tab.main.button('开始核对').click();
  await until(() => app.engine.latest()?.status === 'concluded');
  assert.equal(app.engine.view().cand.path, 'E:\\旧照片2');
  await until(() => banner(tab));
  assert.match(tab.main.textContent, /先别清空：有 1 个文件只在这里/);
});

T('改了目标，不会复制到旧目标；取消后刚才的结果还在', async ({ w, app, copier, open }) => {
  w.write('E:\\old\\a', 'a'); w.mkdir('F:\\lib'); w.mkdir('F:\\备份');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.button('把只在这里的文件复制出来'));
  tab.main.button('把只在这里的文件复制出来').click();
  const [dest] = inputs(tab.dialog);
  type(dest, 'F:\\');
  await until(() => !tab.dialog.button('开始复制').disabled);
  type(dest, 'F:\\备份');
  assert.equal(tab.dialog.button('开始复制').disabled, true);
  await until(() => !tab.dialog.button('开始复制').disabled);
  tab.dialog.button('开始复制').click();
  await until(() => tab.main.button('加入参照，重新核对'));
  assert.match(copier.view().destPath, /^F:\\备份\\从 old/);
  tab.main.button('把只在这里的文件复制出来').click();
  type(inputs(tab.dialog)[0], 'F:\\');
  await until(() => !tab.dialog.button('开始复制').disabled);
  tab.dialog.button('取消').click();
  await wait(100);
  assert.ok(tab.main.button('加入参照，重新核对'));
});

T('绿色：断开、切到后台、不认识的结论，都不再显示', async ({ w, app, open }) => {
  w.write('E:\\old\\s\\a', 'a'); w.write('F:\\lib\\a', 'a');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => /green/.test(banner(tab)?.className));
  const greens = () => tab.main.all((e) => /\bgreen\b/.test(e.className)).length;
  await until(() => greens() >= 3);
  tab.down = true;
  tab.document.hidden = true; tab.listeners.visibilitychange();
  assert.equal(greens(), 0, '切走时马上变灰');
  tab.document.hidden = false; tab.listeners.visibilitychange();
  await wait(50);
  assert.equal(greens(), 0, '切回来，还没问到程序之前仍是灰的');
  tab.down = false; tab.listeners.visibilitychange();
  await until(() => greens() >= 3);
  const real = app.engine.view;
  app.engine.view = () => ({ ...real(), verdict: 'SOMETHING_NEW' });
  await until(() => greens() === 0);
  assert.match(tab.main.textContent, /不能确定/);
  const now = Date.now;
  app.engine.view = real;
  await until(() => greens() >= 3);
  tab.down = true;
  try { Date.now = () => now() + 11_000; await until(() => greens() === 0 && !tab.offline.hidden); } finally { Date.now = now; }
});

T('照说的清空以后，那块盘上别的文件夹照样能当参照', async ({ w, app, open }) => {
  w.write('G:\\old\\a', 'a'); w.write('F:\\lib\\a', 'a'); w.write('G:\\keep\\a', 'a');
  await app.check({ cand: 'G:\\old', refs: ['F:\\lib'] });
  w.remove('G:\\old');
  await wait(20);
  const tab = await open();
  await until(() => tab.nav.button('核对别的位置'));
  tab.nav.button('核对别的位置').click();
  const [cand, ref] = inputs(tab.main);
  type(cand, 'F:\\lib'); type(ref, 'G:\\keep');
  await until(() => !tab.main.button('开始核对').disabled);
  tab.main.button('开始核对').click();
  await until(() => /可以清空/.test(tab.main.textContent));
});

T('插好盘以后，回到页面或点一下就重新检查', async ({ w, open }) => {
  w.write('E:\\old\\a', 'a'); w.mkdir('F:\\lib');
  w.drives.get('F').online = false;
  const tab = await open();
  await until(() => tab.main.button('开始核对'));
  const [cand, ref] = inputs(tab.main);
  type(cand, 'E:\\old'); type(ref, 'F:\\lib');
  await until(() => tab.main.button('再检查一次'));
  w.drives.get('F').online = true;
  tab.listeners.visibilitychange();
  await until(() => !tab.main.button('开始核对').disabled);
  w.drives.get('F').online = false;
  type(ref, 'F:\\lib');
  await until(() => tab.main.button('再检查一次'));
  w.drives.get('F').online = true;
  tab.main.button('再检查一次').click();
  await until(() => !tab.main.button('开始核对').disabled);
});

T('只有没能确认的文件时，复制按钮和提示说的是同一件事', async ({ w, app, open }) => {
  w.write('E:\\old\\v.mp4', 'video'); w.write('F:\\lib\\v.mp4', 'video');
  w.attr.set('F:\\lib\\v.mp4', 0x400020); // 参照那份仅在云端
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.button('试着复制没能确认的文件'));
  assert.equal(tab.main.button('把只在这里的文件复制出来'), undefined);
  tab.main.button('试着复制没能确认的文件').click();
  type(inputs(tab.dialog)[0], 'F:\\');
  await until(() => !tab.dialog.button('开始复制').disabled);
  const box = tab.dialog.all((e) => e.tag === 'input' && e.type === 'checkbox')[0];
  assert.equal(box.checked, true);
  box.checked = false; box.fire('change');
  await until(() => /有 1 个没能确认/.test(tab.dialog.textContent));
});

T('复制到清空过的盘：说清楚是哪次核对，一点就能用', async ({ w, app, open }) => {
  w.write('G:\\a', 'a'); w.write('F:\\lib\\a', 'a'); w.write('E:\\old\\solo', 'solo');
  for (let i = 0; i < 3; i++) await app.check({ cand: 'G:\\', refs: ['F:\\lib'] });
  w.remove('G:\\a');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.button('把只在这里的文件复制出来'));
  tab.main.button('把只在这里的文件复制出来').click();
  type(inputs(tab.dialog)[0], 'G:\\');
  await until(() => tab.dialog.button('我选的位置不会清空'));
  tab.dialog.button('我选的位置不会清空').click();
  await until(() => !tab.dialog.button('开始复制').disabled);
});

T('参照里有以前核对过的内容：不勾选点不动，勾哪处就只放行哪处', async ({ w, app, open }) => {
  for (const [d, n] of [['全家福', 1], ['旅行', 2], ['合同', 3]]) { w.write(`E:\\旧\\${d}\\${n}`, `内容${n}`); w.write(`F:\\备份\\${n}`, `内容${n}`); }
  await app.check({ cand: 'E:\\旧', refs: ['F:\\备份'] });
  w.mkdir('E:\\留着'); w.mkdir('E:\\要删的');
  for (const [d, to] of [['全家福', '留着'], ['旅行', '要删的'], ['合同', '要删的']]) fs.renameSync(w.path(`E:\\旧\\${d}`), w.path(`E:\\${to}\\${d}`));
  await app.check({ cand: 'F:\\备份', refs: ['E:\\'] });
  const tab = await open();
  await until(() => tab.main.button('勾选的都会留在这里'));
  const boxes = tab.main.all((e) => e.tag === 'input' && e.type === 'checkbox');
  const label = (b) => b.parent.textContent;
  assert.equal(boxes.length, 3);
  const go = tab.main.button('勾选的都会留在这里');
  assert.equal(go.disabled, true);
  const box = boxes.find((b) => label(b).startsWith('E:\\留着\\全家福'));
  assert.match(label(box), /直接放在这里的 1 个文件：1。.*核对 E:\\旧 时说过可以清空。/);
  box.checked = true; box.fire('change');
  assert.equal(go.disabled, false);
  go.click();
  await until(() => tab.main.button('开始核对') && !tab.main.button('开始核对').disabled);
  tab.main.button('开始核对').click();
  await until(() => /先别清空：有 2 个文件只在这里/.test(tab.main.textContent));
  await until(() => tab.main.all((e) => e.tag === 'input' && e.type === 'checkbox').length === 2);
});

T('核对过的文件夹改了名：结果页说明跳过了它，答完能接着查', async ({ w, app, open }) => {
  w.write('E:\\照片\\1', 'one'); w.write('F:\\备份\\1', 'one');
  await app.check({ cand: 'E:\\照片', refs: ['F:\\备份'] });
  fs.renameSync(w.path('E:\\照片'), w.path('E:\\相册'));
  await app.check({ cand: 'F:\\备份', refs: ['E:\\'] });
  const tab = await open();
  const again = async () => { await until(() => tab.main.button('开始核对') && !tab.main.button('开始核对').disabled); tab.main.button('开始核对').click(); };
  await until(() => tab.main.button('不会整个清空它'));
  assert.match(tab.main.textContent, /E:\\相册 .*当时的位置是 E:\\照片，这次跳过它/);
  tab.main.button('不会整个清空它').click();
  await again();
  const tick = async (path) => {
    await until(() => tab.main.button('勾选的都会留在这里'));
    const [box] = tab.main.all((e) => e.tag === 'input' && e.type === 'checkbox');
    assert.ok(box.parent.textContent.startsWith(path), box.parent.textContent);
    box.checked = true; box.fire('change'); tab.main.button('勾选的都会留在这里').click();
  };
  await tick('E:\\相册');
  await again();
  await until(() => /可以清空/.test(banner(tab)?.textContent));
});

T('程序关掉以后再点开列表：说明原因，不是没反应', async ({ w, app, open }) => {
  w.write('E:\\old\\s\\a', 'a'); w.write('F:\\lib\\a', 'a');
  await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
  const tab = await open();
  await until(() => tab.main.all((e) => e.tag === 'summary' && /有副本/.test(e.textContent)).length === 1);
  tab.down = true;
  tab.main.all((e) => e.tag === 'details')[0].open = true;
  await until(() => /程序没有回应/.test(tab.main.textContent));
  tab.down = false;
  tab.main.button('再显示一些').click();
  await until(() => /副本：F:\\lib\\a/.test(tab.main.textContent) && !/程序没有回应/.test(tab.main.textContent));
});

let hold = false;
T('进行中的提示：只说还没找到，不说参照里没有；做完才列出跳过的位置', async ({ w, app, open }) => {
  w.write('E:\\旧\\a', '同'); w.write('E:\\旧\\b', '有副本'); w.write('F:\\Recycled\\a', '同'); w.write('F:\\资料\\b', '有副本');
  hold = true;
  const done = app.check({ cand: 'E:\\旧', refs: ['F:\\'] });
  const tab = await open();
  await until(() => /目前有 1 个文件，参照里没有找到能算作副本的。核对完会写明原因。/.test(tab.main.textContent));
  assert.doesNotMatch(tab.main.textContent, /已确定/);
  hold = false;
  await done;
  await until(() => /先别清空/.test(banner(tab)?.textContent ?? ''));
  await until(() => /参照里跳过/.test(tab.main.textContent));
  assert.match(tab.main.textContent, /参照里跳过的位置（1）系统会自动清掉这些地方，所以里面的文件不算副本。F:\\Recycled/);
}, { hooks: { afterRead: async () => { while (hold) await wait(5); } } });

T('读不到大小和日期的文件，不写成 0 字节、1970 年', async ({ w, app, open }) => {
  w.write('E:\\旧\\坏名字', 'x'); w.write('F:\\lib\\a', 'a');
  w.onCall = (op, p) => { if (op === 'lstat' && p === 'E:\\旧\\坏名字') throw Object.assign(new Error('x'), { code: 'ENOENT' }); };
  await app.check({ cand: 'E:\\旧', refs: ['F:\\lib'] });
  const tab = await open();
  const get = async (p) => (await globalThis.fetch(p, { headers: { 'X-Token': token } }));
  await until(() => /没能确认/.test(banner(tab)?.textContent ?? ''));
  const { dir } = await (await get('/api/tree')).json();
  const { files } = await (await get(`/api/files?dir=${dir.id}&group=unsure&after=0`)).json();
  assert.deepEqual([files.length, files[0].mtime, files[0].sizeText], [1, null, '大小没有统计']);
  const csv = await (await get('/api/export?group=unsure')).text();
  assert.match(csv, /坏名字"?,"?"?,"?"?,/); assert.doesNotMatch(csv, /1970/);
});

T('只剩没复制完的文件时，不请人再复制一遍', async ({ w, app, open }) => {
  w.write('E:\\旧\\片.mp4.未完成', 'x'); w.write('F:\\lib\\a', 'a');
  await app.check({ cand: 'E:\\旧', refs: ['F:\\lib'] });
  let tab = await open();
  await until(() => /有 1 个没复制完的文件只在这里/.test(banner(tab)?.textContent ?? ''));
  assert.ok(tab.main.button('导出清单')); assert.equal(tab.main.button('把只在这里的文件复制出来'), undefined);
  tab.close();
  w.write('E:\\旧\\b', 'b');
  await app.check({ cand: 'E:\\旧', refs: ['F:\\lib'] });
  tab = await open();
  await until(() => tab.main.button('把只在这里的文件复制出来'));
});

T('检查位置迟迟没有回话：说明在等什么，回话后换成结果', async ({ w, open }) => {
  w.write('E:\\旧\\a', 'a'); w.write('F:\\lib\\a', 'a');
  const tab = await open();
  await until(() => tab.main.button('开始核对'));
  let slow = true; tab.delay = async (p) => { while (p === '/api/plan' && slow) await wait(5); };
  const [cand, ref] = inputs(tab.main); type(cand, 'E:\\旧'); type(ref, 'F:\\lib');
  await until(() => /正在检查这些位置/.test(tab.main.textContent));
  slow = false;
  await until(() => !tab.main.button('开始核对').disabled);
  assert.doesNotMatch(tab.main.textContent, /正在检查这些位置/);
});
