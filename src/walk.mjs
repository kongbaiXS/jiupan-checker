// 只读遍历。扫描和最后重走用的是同一个函数。每个名字恰好产出一条记录。
import fs from 'node:fs';
import { RunError } from './rules.mjs';
import { fidOf, foldName, hasBadName, identOf, joinName, lastName, lstatDir, toDisplay, toIo } from './winpath.mjs';

const BIG = { bigint: true };
const SYSTEM_ITEMS = new Set(['$RECYCLE.BIN', 'SYSTEM VOLUME INFORMATION', 'PAGEFILE.SYS', 'HIBERFIL.SYS', 'SWAPFILE.SYS']);
const PARALLEL = 32;
// 迟早会被自动清掉的地方，里面的文件不能算副本。
// 每块盘的根目录下：老系统、Mac、Linux 的回收站
const BINS = /^(RECYCLER|RECYCLED|\.TRASHES|\.TRASH-\d+)$/;
// 只在正在用的系统盘上：升级后留下的旧系统、临时文件夹。从旧电脑拷到别的盘上的，Windows 不会去清，照常算副本
const SYSTEM = /^(WINDOWS\.OLD(\.\d+)?|\$WINDOWS\.~(BT|WS)|WINDOWS\\TEMP|USERS\\[^\\]+\\APPDATA\\LOCAL\\(TEMP|MICROSOFT\\WINDOWS\\INETCACHE))$/;
export function isPassing(vol, rel) {
  const r = foldName(rel);
  return BINS.test(r) || (vol.letter === (process.env.SystemDrive ?? 'C:')[0].toUpperCase() && SYSTEM.test(r));
}

/**
 * 依次产出：
 *   {type:'dir', dir}                     dir = {rel, name, ino, born, parent}，父先于子
 *   {type:'dirProblem', dir, code}
 *   {type:'entry', dir, name, kind, size, mtimeMs, ident, fid, blocks, nameUnsafe}
 */
export async function* walk(root, { side, isExcluded = () => false, isOwn = () => false, io = fs, online = async () => true, check = () => {} }) {
  const { vol } = root;
  const stack = [{ dir: { rel: root.rel, name: lastName(root.rel), ino: root.ino, born: root.born, parent: null } }];

  // 任何读取错误都先问一句：盘还在吗？不在就整个停下，不当成单个文件的问题
  const orLost = async (e) => {
    if (e instanceof RunError) throw e;
    if (!(await online())) throw new RunError('DISK_LOST');
    return e?.code ?? 'UNKNOWN';
  };

  while (stack.length) {
    check();
    const { dir, problem } = stack.pop();
    yield { type: 'dir', dir };
    if (problem) { yield { type: 'dirProblem', dir, code: problem }; continue; }

    const ioDir = toIo(vol, dir.rel);
    let names;
    try {
      const st = await lstatDir(io, vol, dir.rel);
      const real = dir.rel === '' ? toDisplay(vol, '') : await io.promises.realpath(ioDir);
      if (st.isSymbolicLink() || !st.isDirectory() || String(st.dev) !== vol.dev || real !== toDisplay(vol, dir.rel)) {
        yield { type: 'dirProblem', dir, code: 'CROSSING' };
        continue;
      }
      names = await io.promises.readdir(ioDir);
    } catch (e) {
      const code = await orLost(e);
      yield { type: 'dirProblem', dir, code: code === 'EPERM' || code === 'EACCES' ? 'DIR_DENIED' : 'DIR_ERROR' };
      continue;
    }

    const items = [];
    const seen = new Map(); // 名字 -> item，用来识别完全重复的名字
    for (const name of names) {
      const dup = seen.get(name);
      if (dup) { dup.unsafe = true; continue; }
      const it = { name, unsafe: hasBadName(name), st: null };
      if (root.isDriveRoot && dir.rel === '' && SYSTEM_ITEMS.has(foldName(name))) it.system = true;
      seen.set(name, it);
      items.push(it);
    }
    for (let i = 0; i < items.length; i += PARALLEL) {
      check();
      await Promise.all(items.slice(i, i + PARALLEL).map(async (it) => {
        if (it.system) return;
        try { it.st = await io.promises.lstat(toIo(vol, joinName(dir.rel, it.name)), BIG); } catch (e) { it.err = await orLost(e); }
      }));
    }

    // 只差大小写的名字：编号必须各不相同，否则分不清打开的是哪一个
    const groups = new Map();
    for (const it of items) {
      const k = foldName(it.name);
      if (groups.has(k)) groups.get(k).push(it); else groups.set(k, [it]);
    }
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const inos = new Set(g.map((it) => (it.st ? String(it.st.ino) : '?')));
      if (inos.size !== g.length || inos.has('?') || !vol.idFields.includes('ino')) for (const it of g) it.unsafe = true;
    }

    const subdirs = [];
    for (const it of items) {
      const base = { type: 'entry', dir, name: it.name, nameUnsafe: it.unsafe };
      if (it.system) {
        if (side === 0) yield { ...base, kind: 'system', size: 0, mtimeMs: 0, ident: 'system', blocks: 0 };
        continue;
      }
      const { st } = it;
      if (!st) { yield { ...base, kind: 'odd', size: 0, mtimeMs: 0, ident: 'odd', blocks: 0 }; continue; }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        const rel = joinName(dir.rel, it.name);
        if (side === 1 && isExcluded(vol, rel, String(st.ino))) continue;
        if (isOwn(vol, rel, String(st.ino))) { // 程序自己的记录，核对时一直在写
          if (side === 0) yield { ...base, kind: 'system', size: 0, mtimeMs: 0, ident: 'system', blocks: 0 };
          continue;
        }
        subdirs.push({ dir: { rel, name: it.name, ino: String(st.ino), born: String(st.birthtimeNs), parent: dir }, problem: it.unsafe ? 'DIR_NAME' : null });
        continue;
      }
      const kind = st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : 'odd';
      yield {
        ...base, kind, size: Number(st.size), mtimeMs: Number(st.mtimeMs), ident: identOf(st, vol.idFields), fid: fidOf(vol, st), blocks: Number(st.blocks),
      };
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
  }
}
