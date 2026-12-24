// 22 Disconnects the disk at every single disk access, to see whether a result ever slips out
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
  assert.ok(all > 60, `only ${all} calls`);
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
      // Disconnected only after the last online check: the result was already valid before that, but the next check has to void it
      late++;
      assert.equal(app.engine.view().fresh, false, 'the result is still lit after disconnecting');
      continue;
    }
    assert.equal(v.status, 'failed', `disconnected at call ${n}: ${v.status} ${v.title}`);
    assert.match(v.detail, /disk was disconnected/);
    assert.equal(v.verdict, null);
  }
  assert.deepEqual([...phases].sort(), ['conclude', 'prove', 'read', 'recheck', 'scan']);
  assert.ok(late <= 6, `${late} disconnects were not noticed on the spot`);
});
