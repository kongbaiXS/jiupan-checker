import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, EF } from './fakes.mjs';
import { createVolumes } from '../src/volumes.mjs';
import { startHelper } from '../src/helper.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const fill = (w) => { for (const n of ['a', 'b', 's\\c', 's\\t\\d']) { w.write(`E:\\old\\${n}`, `data ${n}`); w.write(`F:\\lib\\${n}`, `data ${n}`); } };

test('23 when the online number changes', async () => {
  await withWorld(EF, async (w) => {
    let t = 1e6;
    const v = createVolumes({ helper: w.helper, io: w.io, now: () => t, session: 's' });
    const [e] = await v.refresh();
    v.track(e);
    const step = async (ms) => { t += ms; await v.tick(); return v.epochOf(e.key); };
    assert.equal(await step(29_000), 0);
    assert.equal(await step(31_000), 1);
    assert.equal(await step(2_000), 1);
    w.drives.get('E').online = false; assert.equal(await step(2_000), 2);
    w.drives.get('E').online = true; assert.equal(await step(2_000), 2);
    w.drives.get('E').serial = 5n; assert.equal(await step(2_000), 3, 'same letter, different drive');
    assert.equal(v.stampOf(e.key, '-1'), 's:s:3');
    assert.equal(v.stampOf(e.key, '0'), 's:s:3');
    assert.equal(v.stampOf(e.key, '12'), 'u:12');
    v.stop();
  });
});

test('24b nonsense replies from the helper all count as “couldn’t be looked up”', async () => {
  const run = async (answer) => {
    let spawns = 0;
    const h = startHelper({
      timeoutMs: 60,
      spawnFn: () => {
        spawns++;
        const c = new EventEmitter();
        c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.kill = () => {};
        c.stdin.on('data', (d) => { const [id, , ...p] = String(d).trim().split(' '); const s = answer(id, p.length); if (s !== null) c.stdout.write(s); });
        return c;
      },
    });
    const first = await h.gate(['a', 'b']);
    let second;
    try { second = await h.gate(['a', 'b']); } catch (e) { second = e.code; }
    h.stop();
    return { first: first.map((g) => g && g.attr), second, spawns };
  };
  assert.deepEqual((await run((id) => `${id} 20,5 400020,6\n`)).first, [0x20, 0x400020]);
  assert.deepEqual((await run((id) => `${id} x,-1 20,6\n`)).first, [null, 0x20]);
  for (const bad of [() => null, (id) => `${id} 20,5\n`, (id) => `${id} 20,5 20,5 20,5\n`, () => '999 20,5 20,5\n', (id) => `${id} 20,5 zz\n`]) {
    const r = await run(bad);
    assert.deepEqual(r.first, [null, null]);
    assert.equal(r.second, 'HELPER_LOST');
  }
});

test('no result when the helper stops for good', async () => {
  await withWorld(EF, async (w) => {
    fill(w);
    const app = w.boot();
    const { RunError } = await import('../src/rules.mjs');
    const p = await app.engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] });
    w.helper.gate = async () => { throw new RunError('HELPER_LOST'); };
    app.engine.start(p); await app.engine.idle();
    assert.match(app.engine.view().detail, /no way to tell which files are online only/);
  });
});
