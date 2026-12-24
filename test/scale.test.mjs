import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, EF } from './fakes.mjs';

test('47 300,000 files: adding up and paging are fast enough', { timeout: 120_000 }, async () => {
  await withWorld(EF, async (w) => {
    w.write('E:\\old\\seed', 'seed'); w.write('F:\\lib\\seed', 'seed');
    let t = 0;
    const N = 300_000;
    const app = w.boot({ hooks: {
      beforeConclude: (ctx) => {
        // Makes the data with a single SQL statement; a fingerprint is just the number padded with zeros to 32 digits
        const nums = `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${N - 1})`;
        const sha = `CAST(printf('%032d', i) AS BLOB)`;
        app.db.exec(`BEGIN;
          WITH RECURSIVE n(d) AS (SELECT 0 UNION ALL SELECT d+1 FROM n WHERE d<2999)
            INSERT INTO dirs(id,side,root_ix,parent_id,name,rel,seen) SELECT 1000+d, 0, 0, iif(d<60, 1, 1000+d/60), 'd'||d, iif(d<60, 'old\\d'||d, 'old\\x'||(d/60)||'\\d'||d), 2 FROM n;
          ${nums} INSERT INTO entries(id,side,root_ix,dir_id,name,ext,kind,size,mtime_ms,ident,blocks,hash_state,sha,stamp)
            SELECT 5000000+i, 1, 0, 1, 'w'||i, 'jpg', 'file', i, 1, 'i', 1, 'ok', ${sha}, 'u:1' FROM n;
          ${nums} INSERT INTO entries(id,side,root_ix,dir_id,name,ext,kind,size,mtime_ms,ident,blocks,hash_state,sha,stamp,proof,witness_id,seen,fid)
            SELECT 1000+i, 0, 0, 1000+i%3000, 'f'||i, 'jpg', 'file', i, 1, 'i', 1, 'ok', ${sha}, 'u:1', iif(i%10=0, NULL, 'ok'), iif(i%10=0, NULL, 5000000+i), 2, CAST(281474976710656 + (i*7919)%300000 AS TEXT) FROM n;
          COMMIT;`);
        for (let i = 0; i < N; i++) {
          if (i % 10) ctx.matched.add(`${i}:${Buffer.from(String(i).padStart(32, '0')).toString('hex')}`);
          ctx.refSizes.add(i);
        }
        ctx.recheckEntries += N; ctx.recheckDirs += 3000; ctx.refUnread.clear();
        t = performance.now();
      },
    } });
    app.engine.start(await app.engine.makePlan({ mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] }));
    await app.engine.idle();
    const sum = performance.now() - t;
    const view = app.engine.view();
    assert.equal(view.status, 'concluded', view.detail);
    assert.equal(view.counts.only, N / 10);
    assert.equal(app.db.sql(`SELECT count(*) n FROM entries WHERE side=0 AND (state='HAS_COPY')=(id>=1000 AND (id-1000)%10=0)`).get().n, 0, 'every row needs the right state');
    assert.equal(app.db.sql('SELECT count(*) n FROM cleared WHERE run_id=?').get(view.id).n, N * 0.9 + 1, 'every file called OK to clear was recorded');
    const time = (f) => { const s = performance.now(); f(); return Math.round(performance.now() - s); };
    const e = app.engine;
    const root = view.rootDir;
    const cost = {
      sum: Math.round(sum), tree: time(() => e.tree(root)), only: time(() => e.files({ dir: root, group: 'only' })), unsure: time(() => e.files({ dir: root, group: 'unsure' })),
      subfolder: time(() => e.files({ dir: 3500, group: 'copied' })), laterPage: time(() => e.files({ dir: root, group: 'copied', after: 250_000 })), summary: time(() => e.summary()),
    };
    console.log(cost);
    assert.ok(cost.sum < 20_000); // About 13 seconds on its own, somewhat slower when the whole suite runs at once
    for (const k of ['tree', 'only', 'unsure', 'subfolder', 'laterPage']) assert.ok(cost[k] < 200, `${k} ${cost[k]} ms`);
  });
});
