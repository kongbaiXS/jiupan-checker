// 用户说「会保留」时，放行的只能是提示里写出来的那几处，而且只在那个位置上有效。第三、四轮找茬找到的问题都在这里。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gather } from '../src/gather.mjs';
import { movedText, planText, when } from '../src/texts.mjs';
import { withWorld } from './fakes.mjs';

const KINDS = { NTFS: { fs: 'NTFS' }, exFAT: { fs: 'exFAT', usn: false }, FAT32: { fs: 'FAT32', usn: false } };
const E = (name, fn) => { for (const [k, o] of Object.entries(KINDS)) test(`${k}：${name}`, () => withWorld({ drives: { E: o, F: {}, G: {} } }, (w) => fn(w, w.boot(), k))); };
const mv = (w, a, b) => { w.mkdir(b.slice(0, b.lastIndexOf('\\') + 1)); fs.renameSync(w.path(a), w.path(b)); };
const files = (w, dir, names) => { for (const n of names) { w.write(`${dir}\\${n}`, `内容 ${n}`); } };
const run = async (app, cand, refs) => { const r = await app.check({ cand, refs }); assert.ok(r.view, JSON.stringify(r.problems)); return { ...r, moved: app.engine.summary().moved }; };
/** 查完就撤销，免得影响后面的核对 */
const peek = async (app, cand, refs) => { const r = await run(app, cand, refs); app.engine.revoke(r.view.id); return r; };

E('小文件夹和整个盘先后核对过：保留整个盘，不放行小文件夹里挪出来的', async (w, app, k) => {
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

E('同一次核对的文件分散在几个地方：每处一条，勾哪条放行哪条', async (w, app) => {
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
  assert.throws(() => app.engine.keepMoved([pick.key]), /NOT_FOUND/, '列表变了以后，旧的勾选不能算数');
  app.engine.keepMoved([again.moved[0].key]);
  assert.equal((await peek(app, 'F:\\备份', ['E:\\'])).view.counts.only, 1, '父文件夹那条只指直接放在里面的，不包括子文件夹');
});

test('NTFS：改了名的文件夹整个跳过并说明，挪出去的文件另列一条，答一条不放行另一条', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  const app = w.boot();
  files(w, 'E:\\旧', ['1', '2']); files(w, 'F:\\备份', ['1', '2']);
  await run(app, 'E:\\旧', ['F:\\备份']);
  mv(w, 'E:\\旧\\1', 'E:\\珍藏\\1'); mv(w, 'E:\\旧', 'E:\\旧_可删');
  w.write('E:\\旧_可删\\后来放进来的', '后来'); w.write('F:\\备份\\3', '后来'); // 没说过可以清空，但也会跟着文件夹一起删
  let r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.view.counts.verified, r.moved.map((m) => m.path), app.engine.summary().skipped.map((s) => [s.path, s.was])], [0, ['E:\\珍藏'], [['E:\\旧_可删', 'E:\\旧']]]);
  assert.match(planText('PROMISED_INSIDE_REF', app.engine.summary().skipped[0]), /E:\\旧_可删 .*当时的位置是 E:\\旧，这次跳过它/);
  app.engine.revoke(app.engine.summary().skipped[0].runId);
  assert.deepEqual(app.engine.summary().skipped, []);
  r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.view.counts.verified, r.moved.map((m) => m.path)], [1, ['E:\\旧_可删', 'E:\\珍藏']]);
  app.engine.keepMoved([r.moved[1].key]);
  r = await peek(app, 'F:\\备份', ['E:\\']);
  assert.deepEqual([r.view.counts.verified, r.moved.map((m) => m.path)], [2, ['E:\\旧_可删']]);
}));

test('改了名的文件夹：选它里面的子文件夹时，提示写的是整个文件夹', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  const app = w.boot();
  files(w, 'E:\\旧', ['照片\\1', '文档\\2']); files(w, 'F:\\备份', ['照片\\1', '文档\\2']);
  await run(app, 'E:\\旧', ['F:\\备份']);
  mv(w, 'E:\\旧', 'E:\\待删');
  const { problems: [p] } = await app.engine.makePlan({ mode: 'clean', cand: 'F:\\备份\\文档', refs: ['E:\\待删\\文档'] });
  assert.deepEqual([p.code, p.path, p.was], ['REF_PROMISED', 'E:\\待删', 'E:\\旧']);
  assert.match(planText(p.code, p), /不会整个清空的话，点下面继续；里面说过可以清空的文件，核对后会再问你留不留/);
  // 照提示做：说不会整个清空，再只勾选要留的那部分
  app.engine.revoke(p.runId);
  const r = await peek(app, 'F:\\备份\\文档', ['E:\\待删\\文档']);
  assert.equal(r.view.verdict, 'KEEP');
  app.engine.keepMoved(r.moved.map((m) => m.key));
  assert.equal((await peek(app, 'F:\\备份\\文档', ['E:\\待删\\文档'])).view.verdict, 'CLEAR');
  assert.equal((await peek(app, 'F:\\备份\\照片', ['E:\\'])).view.verdict, 'KEEP');
}));

for (const type of ['exFAT', 'FAT32']) {
  test(`${type}：连创建时间一起复制过，再互换名字，待删的那份不会变成副本`, async () => {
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
  test(`${type}：两份分不清时，只放行说了会保留的那个位置，名字换给别的文件夹也不算`, () => withWorld({ drives: { E: KINDS[type], F: {} } }, async (w) => {
    const app = w.boot();
    files(w, 'E:\\旧', ['1']); files(w, 'E:\\整理', ['1']); files(w, 'F:\\备份', ['1']);
    w.patchStat = (p, st) => { if (p.endsWith('\\1')) { st.birthtimeNs = 5n; st.mtimeNs = 5n; } };
    await run(app, 'E:\\旧', ['F:\\备份']);
    mv(w, 'E:\\旧\\1', 'E:\\待删\\1');
    const r = await peek(app, 'F:\\备份', ['E:\\']);
    assert.deepEqual(r.moved.map((m) => m.path), ['E:\\待删', 'E:\\整理']);
    app.engine.keepMoved([r.moved[1].key]);
    assert.equal((await peek(app, 'F:\\备份', ['E:\\'])).view.verdict, 'CLEAR');
    assert.equal((await peek(app, 'E:\\整理', ['E:\\'])).view.verdict, 'KEEP', '不能拿待删的那份来证明整理好的可以清');
    await new Promise((res) => { setTimeout(res, 20); });
    mv(w, 'E:\\整理', 'E:\\整理_2'); mv(w, 'E:\\待删', 'E:\\整理');
    assert.equal((await peek(app, 'F:\\备份', ['E:\\整理'])).view.verdict, 'KEEP');
  }));
}

test('克隆盘：在新盘上勾选会保留，原来那块的记录不受影响', () => withWorld({ drives: { C: { serial: 7n }, E: { serial: 7n }, F: {}, G: {} } }, async (w) => {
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
  assert.match(movedText(m), /看起来一样，分不清是不是同一份/);
  app.engine.keepMoved([m.key]);
  assert.equal((await peek(app, 'G:\\U盘', ['C:\\'])).view.verdict, 'CLEAR');
  w.drives.get('E').online = true; await app.volumes.refresh();
  assert.equal((await peek(app, 'G:\\U盘', ['E:\\'])).view.verdict, 'KEEP');
}));

test('结论是「先别清空」的文件夹改了名，不说它「说过可以清空」', () => withWorld({ drives: { E: {}, F: {} } }, async (w) => {
  const app = w.boot();
  files(w, 'E:\\旧', ['1', '日记']); files(w, 'F:\\备份', ['1']);
  assert.equal((await run(app, 'E:\\旧', ['F:\\备份'])).view.verdict, 'KEEP');
  mv(w, 'E:\\旧', 'E:\\老资料');
  await run(app, 'F:\\备份', ['E:\\']);
  const [s] = app.engine.summary().skipped; const text = planText('PROMISED_INSIDE_REF', s);
  assert.equal(s.path, 'E:\\老资料');
  assert.doesNotMatch(text, /可以清空/);
  assert.match(text, /按“清理旧盘”核对过，当时的位置是 E:\\旧/);
}));

test('文件夹很多时归并成不多的几条，每个文件恰好在一条里', () => {
  const count = (l) => l.reduce((n, x) => n + x.count, 0);
  assert.deepEqual(gather([{ dir: 'E:\\', count: 2 }], 12), [{ path: 'E:\\', deep: false, count: 2 }]);
  assert.deepEqual(gather([{ dir: 'E:\\待删\\a\\b', count: 5 }], 12), [{ path: 'E:\\待删\\a\\b', deep: false, count: 5 }]);
  assert.deepEqual(gather([{ dir: 'E:\\', count: 1 }, { dir: 'E:\\a', count: 2 }, { dir: 'E:\\a\\b', count: 3 }], 12),
    [{ path: 'E:\\', deep: false, count: 1 }, { path: 'E:\\a', deep: false, count: 2 }, { path: 'E:\\a\\b', deep: false, count: 3 }]);
  const many = [{ dir: 'E:\\留着', count: 3 }, ...Array.from({ length: 40 }, (_, i) => ({ dir: `E:\\可删\\d${i}`, count: 1 }))];
  assert.deepEqual(gather(many, 12), [{ path: 'E:\\可删', deep: true, count: 40 }, { path: 'E:\\留着', deep: false, count: 3 }]);
  for (let s = 1; s < 300; s++) { // 随机：总数不变，不重叠，不超过上限（最外层自己就多的除外）
    let a = s; const r = (n) => { a = (a * 48271) % 2147483647; return a % n; };
    const dirs = [...new Set(Array.from({ length: 1 + r(30) }, () => `E:\\${Array.from({ length: r(4) }, () => 'xyz'[r(3)]).join('\\')}`))].map((dir) => ({ dir, count: 1 + r(5) }));
    const out = gather(dirs, 12);
    assert.ok(out.length <= 12);
    assert.equal(count(out), count(dirs));
    for (const { dir, count: n } of dirs) assert.equal(out.filter((o) => (o.deep ? `${dir}\\`.startsWith(o.path.endsWith('\\') ? o.path : `${o.path}\\`) : dir === o.path)).length, 1, `${dir} ${n}`);
  }
});

test('往年的日期写出年份', () => {
  const y = new Date().getFullYear();
  assert.equal(when(new Date(2009, 11, 20, 10, 11).getTime()), '2009年12月20日 10:11');
  assert.equal(when(new Date(y, 0, 2, 3, 4).getTime()), '1月2日 03:04');
});
