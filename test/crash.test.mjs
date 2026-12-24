import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { withWorld, EF } from './fakes.mjs';
import { oracle } from './oracle.mjs';

test('37 killed at random moments 20 times: never half a result after restarting', async () => {
  let killedMidway = 0;
  let calls = 0; // One full run first, to count the disk accesses
  const one = (i) => withWorld(EF, async (w) => {
    for (let k = 0; k < 150; k++) { w.write(`E:\\old\\d${k % 7}\\${k}`, `v${k}`); if (k % 10) w.write(`F:\\lib\\${k}`, `v${k}`); }
    const at = i === 0 ? 'end' : i <= 3 ? 'sum' : 1 + Math.floor(Math.random() * 0.98 * calls);
    const child = fork(new URL('./crash-child.mjs', import.meta.url), [w.root, `c${i}`, at], { execArgv: ['--disable-warning=ExperimentalWarning'] });
    let done = false;
    child.on('message', (m) => { done = true; if (i === 0) calls = m; });
    await new Promise((res) => { child.on('exit', res); });
    assert.equal(done, i === 0, `run ${i}, stopped at ${at} ${at}`);
    const app = w.boot();
    const run = app.engine.latest();
    if (run && !done) { assert.notEqual(run.status, 'running'); if (run.status === 'stopped') { killedMidway++; assert.equal(run.verdict, null); assert.equal(app.engine.view().tone, 'gray'); } }
    const r = await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
    const real = (s) => w.path(s).replace(/^\\\\\?\\/, '');
    for (const [p, has] of oracle(real('E:\\old'), [real('F:\\lib')])) assert.equal(r.states[`old${p.slice(real('E:\\old').length)}`] === 'HAS_COPY', has);
  });
  await one(0);
  let next = 1;
  await Promise.all(Array.from({ length: 5 }, async () => { while (next <= 20) await one(next++); }));
  console.log({ killedMidway });
  assert.ok(killedMidway >= 15, `only ${killedMidway} were killed partway`);
});
