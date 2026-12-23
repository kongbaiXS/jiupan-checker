// 核对到一半时强行终止自己。由父进程动手不准：它一忙，消息晚到，核对早就做完了
import { createWorld } from './fakes.mjs';
const [, , base, session, at] = process.argv; // at：第几次读写磁盘时终止；'sum' 是在汇总途中；'end' 是做完
const w = createWorld({ base, drives: { E: {}, F: {} }, keep: true });
const die = () => process.kill(process.pid, 'SIGKILL');
let n = 0;
w.onCall = () => { if (++n === Number(at)) die(); };
const app = w.boot({ session });
if (at === 'sum') { const real = app.db.longTx; app.db.longTx = (fn) => real(async () => { await fn(); die(); await new Promise(() => {}); }); } // 全部写完、还没提交
n = 0;
await app.check({ cand: 'E:\\old', refs: ['F:\\lib'] });
process.send(n);
await app.close();
process.disconnect();
