// 唯一会打开用户文件内容的模块：算指纹、双锁复核、复制。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { EXLOCK, FRESH_WRITE_MS, GATE_TTL, READ_BUF, SEQ } from './rules.mjs';
import { clip, identOf } from './winpath.mjs';

const BIG = { bigint: true };
const LOCK_WAITS = [200, 1000, 3000];
const FLUSH = 64 * 1024 * 1024; // 复制时每写这么多就落盘一次
const nap = new Int32Array(new SharedArrayBuffer(4));

export const realEnv = {
  now: Date.now,
  sleep: (ms) => { Atomics.wait(nap, 0, 0, ms); },
  aborted: () => false,
  progress: () => {},
};

let shared = null;
const buffer = () => (shared ??= Buffer.allocUnsafeSlow(READ_BUF));
const expired = (t, env) => !(env.now() - t.gateAt <= GATE_TTL);

function closeQuiet(io, fd) {
  if (fd !== null) try { io.closeSync(fd); } catch { /* 只读句柄 */ }
}

/** 顺着读完一个已打开的文件，返回 {bytes, sha} 或 {stop} */
function digest(fd, size, io, env, onChunk) {
  const hash = createHash('sha256');
  const buf = buffer();
  let bytes = 0;
  for (;;) {
    if (env.aborted()) return { stop: 'aborted' };
    const n = io.readSync(fd, buf, 0, buf.length, null);
    if (n === 0) return { bytes, sha: hash.digest() };
    bytes += n;
    if (bytes > size) return { stop: 'changed' };
    const part = buf.subarray(0, n);
    hash.update(part);
    onChunk?.(part);
    env.progress(n);
  }
}

/** t: {path, ident, idFields, size, blocks, fs, mtimeMs, gateAt} */
export function hashFile(t, io = fs, env = realEnv) {
  if (t.fs !== 'NTFS') {
    // FAT 系的时间精度低，刚写过的文件等一等再读
    const age = env.now() - t.mtimeMs;
    if (age >= 0 && age < FRESH_WRITE_MS) env.sleep(FRESH_WRITE_MS - age);
  }
  if (expired(t, env)) return { r: 'expired' };
  let fd = null;
  try {
    fd = io.openSync(t.path, fs.constants.O_RDONLY | SEQ);
    const st = io.fstatSync(fd, BIG);
    if (!st.isFile() || identOf(st, t.idFields) !== t.ident) return { r: 'changed' };
    if (t.blocks > 0 && Number(st.blocks) === 0 && t.size > 0) return { r: 'suspect' };
    const d = digest(fd, t.size, io, env);
    if (d.stop) return { r: d.stop };
    if (d.bytes !== t.size) return { r: 'changed' };
    if (identOf(io.fstatSync(fd, BIG), t.idFields) !== t.ident) return { r: 'changed' };
    if (identOf(io.lstatSync(t.path, BIG), t.idFields) !== t.ident) return { r: 'changed' };
    return { r: 'ok', sha: d.sha };
  } catch (e) {
    if (e.code === 'EBUSY') return { r: 'in_use', code: 'EBUSY' };
    if (e.code === 'ENOENT') return { r: 'changed', code: 'GONE' };
    return { r: 'unreadable', code: e.code ?? 'UNKNOWN' };
  } finally {
    closeQuiet(io, fd);
  }
}

/** 独占打开。被占用时隔一会儿再试。返回 fd，或 'busy' / 'gone' */
function lock(path, io, env) {
  for (let i = 0; ; i++) {
    try { return io.openSync(path, fs.constants.O_RDONLY | EXLOCK); } catch (e) {
      if (e.code !== 'EBUSY') return 'gone';
      if (i >= LOCK_WAITS.length || env.aborted()) return 'busy';
      env.sleep(LOCK_WAITS[i]);
    }
  }
}

/** 持锁时再普通打开一次，必须被拒绝。能打开说明这块盘不执行独占规则，锁不算数。 */
function lockIsReal(path, io) {
  let fd = null;
  try { fd = io.openSync(path, fs.constants.O_RDONLY); return false; } catch (e) { return e.code === 'EBUSY'; } finally { closeQuiet(io, fd); }
}

function stillSame(t, io) {
  try {
    const st = io.lstatSync(t.path, BIG);
    return st.isFile() && identOf(st, t.idFields) === t.ident && !(t.blocks > 0 && Number(st.blocks) === 0 && t.size > 0);
  } catch { return false; }
}

function provePairOnce(c, w, io, env) {
  let fw = null;
  let fc = null;
  try {
    if (!stillSame(w, io)) return 'w_changed';
    if (!stillSame(c, io)) return 'c_changed';
    const a = lock(w.path, io, env);
    if (typeof a === 'string') return `w_${a}`;
    fw = a;
    if (identOf(io.fstatSync(fw, BIG), w.idFields) !== w.ident) return 'w_changed';
    if (!lockIsReal(w.path, io)) return 'no_lock';
    try { fc = io.openSync(c.path, fs.constants.O_RDONLY | EXLOCK); } catch (e) {
      if (e.code !== 'EBUSY') return 'c_changed';
      // 可能是别的程序占着 c，也可能 c 和 w 就是同一个文件。放开 w 再试 c。
      closeQuiet(io, fw);
      fw = null;
      const b = lock(c.path, io, env);
      if (typeof b === 'string') return b === 'busy' ? 'c_busy' : 'c_changed';
      fc = b;
      return 'maybe_same';
    }
    if (identOf(io.fstatSync(fc, BIG), c.idFields) !== c.ident) return 'c_changed';
    if (!lockIsReal(c.path, io)) return 'no_lock';
    return 'ok';
  } catch {
    return 'w_gone';
  } finally {
    closeQuiet(io, fc);
    closeQuiet(io, fw);
  }
}

/** 同时独占打开候选和副本，证明它们是两个不同的、此刻没人在写的文件 */
export function provePair(c, w, io = fs, env = realEnv) {
  const r = provePairOnce(c, w, io, env);
  if (r !== 'maybe_same') return r;
  const again = provePairOnce(c, w, io, env);
  return again === 'maybe_same' ? 'same_file' : again;
}

/** g: {cands:[t], wits:[t], witTotal}。返回 [{id, proof, witnessId}] */
export function proveGroup(g, io = fs, env = realEnv) {
  const bad = new Set();
  return g.cands.map((c) => {
    let same = 0;
    for (const w of g.wits) {
      if (env.aborted()) return { id: c.id, proof: 'aborted' };
      if (bad.has(w.id)) continue;
      if (expired(c, env) || expired(w, env)) return { id: c.id, proof: 'expired', bad: [...bad] };
      const r = provePair(c, w, io, env);
      if (r === 'ok') return { id: c.id, proof: 'ok', witnessId: w.id };
      if (r === 'c_busy' || r === 'c_changed') return { id: c.id, proof: r };
      if (r === 'same_file') same++;
      else bad.add(w.id);
    }
    return { id: c.id, proof: same > 0 && same === g.witTotal ? 'same_only' : 'w_failed' };
  });
}

/** t: {src:{path,ident,...}, destDir, name, mtimeMs}。只写自己新建的文件，绝不覆盖。 */
export function copyOne(t, io = fs, env = realEnv) {
  const { src } = t;
  if (expired(src, env)) return { r: 'expired' };
  const final = `${t.destDir}\\${t.name}`;
  let from = null;
  let to = null;
  let back = null;
  try {
    from = io.openSync(src.path, fs.constants.O_RDONLY | SEQ);
    const st = io.fstatSync(from, BIG);
    if (!st.isFile() || identOf(st, src.idFields) !== src.ident) return { r: 'failed', code: 'CHANGED' };
    if (src.blocks > 0 && Number(st.blocks) === 0 && src.size > 0) return { r: 'failed', code: 'CLOUD' };
    let temp = null;
    for (let i = 1; i <= 9 && to === null; i++) {
      temp = `${t.destDir}\\${clip(t.name, 200)}.未完成${i === 1 ? '' : i}`; // Windows 的名字最多 255 个字
      try { to = io.openSync(temp, 'wx'); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    if (to === null) return { r: 'failed', code: 'EEXIST' };
    let loose = 0;
    const d = digest(from, src.size, io, env, (part) => {
      for (let off = 0; off < part.length;) off += io.writeSync(to, part, off, part.length - off);
      loose += part.length;
      if (loose >= FLUSH) { io.fsyncSync(to); loose = 0; } // 边写边落盘，进度才是真的，不会最后停住很久
    });
    if (d.stop) return { r: d.stop === 'aborted' ? 'aborted' : 'failed', code: 'CHANGED' };
    if (t.mtimeMs !== null) io.futimesSync(to, t.mtimeMs / 1000, t.mtimeMs / 1000);
    io.fsyncSync(to);
    io.closeSync(to);
    to = null;
    const same = d.bytes === src.size && identOf(io.fstatSync(from, BIG), src.idFields) === src.ident
      && identOf(io.lstatSync(src.path, BIG), src.idFields) === src.ident;
    if (!same) return { r: 'failed', code: 'CHANGED' };
    back = io.openSync(temp, fs.constants.O_RDONLY | SEQ);
    const check = digest(back, src.size, io, env);
    if (check.stop === 'aborted') return { r: 'aborted' };
    if (check.stop || check.bytes !== src.size || !check.sha.equals(d.sha)) return { r: 'failed', code: 'VERIFY' };
    io.closeSync(back);
    back = null;
    try { io.lstatSync(final); return { r: 'failed', code: 'EEXIST' }; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    io.renameSync(temp, final);
    return { r: 'ok', sha: d.sha };
  } catch (e) {
    return { r: 'failed', code: e.code ?? 'UNKNOWN' };
  } finally {
    closeQuiet(io, from);
    closeQuiet(io, to);
    closeQuiet(io, back);
  }
}

export const JOBS = { hash: hashFile, prove: proveGroup, copy: copyOne };

if (parentPort && workerData?.abortFlag) {
  const flag = new Int32Array(workerData.abortFlag);
  parentPort.on('message', ({ id, kind, task, generation }) => {
    let pending = 0;
    const env = {
      ...realEnv,
      aborted: () => Atomics.load(flag, 0) !== generation,
      progress: (n) => { pending += n; if (pending >= 16 * READ_BUF) { parentPort.postMessage({ id, progress: pending }); pending = 0; } },
    };
    let result;
    try { result = JOBS[kind](task, fs, env); } catch (e) { result = { error: e.code ?? String(e.message) }; }
    parentPort.postMessage({ id, result });
  });
}
