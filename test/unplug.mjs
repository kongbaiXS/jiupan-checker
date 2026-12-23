// 22 在每一次磁盘操作时断盘，看会不会冒出结论
import assert from 'node:assert/strict';
import { withWorld, EF } from './fakes.mjs';

export const unplugEverywhere = (letter) => withWorld(EF, async (w) => {
  for (const n of ['a', 'b', 's\\c', 's\\t\\d']) { w.write(`E:\\old\\${n}`, `data ${n}`); w.write(`F:\\lib\\${n}`, `data ${n}`); }
  const app = w.boot();
  const d = w.drives.get(letter);
  const plan = async () => app.engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] });
  app.engine.start(await plan()); w.calls = 0; await app.engine.idle();
  const all = w.calls;
  assert.equal(app.engine.view().verdict, 'CLEAR');
  assert.ok(all > 60, `只有 ${all} 次调用`);
  const phases = new Set();
  let late = 0;
  for (let n = 1; n < all; n++) {
    app.db.exec('DELETE FROM hash_cache');
    const p = await plan();
    let k = 0;
    w.onCall = () => { if (++k === n) { d.online = false; phases.add(app.engine.view().phase); } };
    app.engine.start(p);
    await app.engine.idle();
    w.onCall = null;
    const v = app.engine.view();
    const dropped = !d.online;
    if (dropped) await app.volumes.tick();
    d.online = true;
    await app.volumes.tick();
    if (!dropped) continue;
    if (v.status === 'concluded') {
      // 最后一次在线检查之后才断开：结论在断开前已经成立，但下一次检查必须让它失效
      late++;
      assert.equal(app.engine.view().fresh, false, '断盘后结论还亮着');
      continue;
    }
    assert.equal(v.status, 'failed', `第 ${n} 次调用时断盘：${v.status} ${v.title}`);
    assert.match(v.detail, /磁盘断开过/);
    assert.equal(v.verdict, null);
  }
  assert.deepEqual([...phases].sort(), ['conclude', 'prove', 'read', 'recheck', 'scan']);
  assert.ok(late <= 6, `有 ${late} 次断盘没被当场发现`);
});
