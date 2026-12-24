// Read-only walk. Finding files and the final second look use the same function. Every name yields exactly one record.
import fs from 'node:fs';
import { RunError } from './rules.mjs';
import { fidOf, foldName, hasBadName, identOf, joinName, lastName, lstatDir, toDisplay, toIo } from './winpath.mjs';

const BIG = { bigint: true };
const SYSTEM_ITEMS = new Set(['$RECYCLE.BIN', 'SYSTEM VOLUME INFORMATION', 'PAGEFILE.SYS', 'HIBERFIL.SYS', 'SWAPFILE.SYS']);
const PARALLEL = 32;
// Places that get cleaned up automatically sooner or later. Files in them can't count as copies.
// At the root of each drive: the recycle bins of old Windows, macOS and Linux
const BINS = /^(RECYCLER|RECYCLED|\.TRASHES|\.TRASH-\d+)$/;
// Only on the system drive in use: the old system left by an upgrade, and the temporary folders. Windows won't clean them when they were copied from an old PC to another drive, so there they count as usual
const SYSTEM = /^(WINDOWS\.OLD(\.\d+)?|\$WINDOWS\.~(BT|WS)|WINDOWS\\TEMP|USERS\\[^\\]+\\APPDATA\\LOCAL\\(TEMP|MICROSOFT\\WINDOWS\\INETCACHE))$/;
export function isPassing(vol, rel) {
  const r = foldName(rel);
  return BINS.test(r) || (vol.letter === (process.env.SystemDrive ?? 'C:')[0].toUpperCase() && SYSTEM.test(r));
}

/**
 * Yields in order:
 *   {type:'dir', dir}                     dir = {rel, name, ino, born, parent}, parents before children
 *   {type:'dirProblem', dir, code}
 *   {type:'entry', dir, name, kind, size, mtimeMs, ident, fid, blocks, nameUnsafe}
 */
export async function* walk(root, { side, isExcluded = () => false, isOwn = () => false, io = fs, online = async () => true, check = () => {} }) {
  const { vol } = root;
  const stack = [{ dir: { rel: root.rel, name: lastName(root.rel), ino: root.ino, born: root.born, parent: null } }];

  // On any read error, first ask whether the drive is still there. If not, stop everything instead of blaming a single file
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
    const seen = new Map(); // Name -> item, to spot exact duplicate names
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

    // Names that differ only in case: their IDs must all differ, or there's no telling which one gets opened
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
        if (isOwn(vol, rel, String(st.ino))) { // The program's own records, which are being written all through the check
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
