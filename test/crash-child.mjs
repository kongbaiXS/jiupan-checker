// Kills itself in the middle of a check. The parent can't time it well: when it is busy the message arrives late and the check is long finished
import { createWorld } from './fakes.mjs';
const [, , base, session, at] = process.argv; // at: which disk access to stop at; 'sum' is while adding up; 'end' is after finishing
const w = createWorld({ base, drives: { E: {}, F: {} }, keep: true });
const die = () => process.kill(process.pid, 'SIGKILL');
let n = 0;
w.onCall = () => { if (++n === Number(at)) die(); };
const app = w.boot({ session });
if (at === 'sum') { const real = app.db.longTx; app.db.longTx = (fn) => real(async () => { await fn(); die(); await new Promise(() => {}); }); } // Everything is written but not committed yet
n = 0;
await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
process.send(n);
await app.close();
process.disconnect();
