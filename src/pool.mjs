// A pool of worker threads. lane limits how many files are read from one disk at the same time.
import { Worker } from 'node:worker_threads';

export function createPool({ size = 8 } = {}) {
  const abortFlag = new SharedArrayBuffer(4);
  const flag = new Int32Array(abortFlag);
  const idle = [];
  const all = new Set();
  const lanes = new Map(); // lane -> how many are running
  let queue = [];
  let seq = 0;
  let closed = false;

  function spawn() {
    const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { abortFlag } });
    w.job = null;
    all.add(w);
    w.on('message', (m) => {
      const job = w.job;
      if (!job || m.id !== job.id) return;
      if (m.progress) { job.onProgress?.(m.progress); return; }
      finish(w, job, () => (m.result?.error ? job.reject(new Error(m.result.error)) : job.resolve(revive(m.result))));
      idle.push(w);
      pump();
    });
    w.on('error', (e) => dead(w, e));
    w.on('exit', () => dead(w, new Error('worker exit')));
    return w;
  }

  // A Buffer passed between threads arrives as a Uint8Array
  function revive(r) {
    if (r?.sha) r.sha = Buffer.from(r.sha.buffer, r.sha.byteOffset, r.sha.byteLength);
    return r;
  }

  function finish(w, job, settle) {
    w.job = null;
    lanes.set(job.lane, lanes.get(job.lane) - 1);
    settle();
  }

  function dead(w, err) {
    if (!all.delete(w)) return;
    const i = idle.indexOf(w);
    if (i >= 0) idle.splice(i, 1);
    if (w.job) finish(w, w.job, ((job) => () => job.reject(err))(w.job));
    pump();
  }

  function pump() {
    if (closed) return;
    for (let i = 0; i < queue.length;) {
      const job = queue[i];
      if ((lanes.get(job.lane) ?? 0) >= job.cap) { i++; continue; }
      const w = idle.pop() ?? (all.size < size ? spawn() : null);
      if (!w) return;
      queue.splice(i, 1);
      lanes.set(job.lane, (lanes.get(job.lane) ?? 0) + 1);
      w.job = job;
      w.postMessage({ id: job.id, kind: job.kind, task: job.task, generation: job.generation });
    }
  }

  return {
    run(kind, task, lane, cap, onProgress) {
      return new Promise((resolve, reject) => {
        queue.push({ id: ++seq, kind, task, lane, cap, onProgress, resolve, reject, generation: Atomics.load(flag, 0) });
        pump();
      });
    },
    /** Drops queued and running tasks; all of them end with {r:'aborted'} */
    abort() {
      Atomics.add(flag, 0, 1);
      const q = queue;
      queue = [];
      for (const j of q) j.resolve(j.kind === 'prove' ? j.task.cands.map((c) => ({ id: c.id, proof: 'aborted' })) : { r: 'aborted' });
    },
    async close() {
      closed = true;
      this.abort();
      await Promise.all([...all].map((w) => w.terminate()));
    },
  };
}
