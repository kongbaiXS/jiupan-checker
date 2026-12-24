// Paths are only ever joined as strings. path.resolve and normalize swallow trailing dots and spaces, so they aren't used.

export function joinName(rel, name) {
  return rel === '' ? name : `${rel}\\${name}`;
}

export function lastName(rel) {
  return rel.slice(rel.lastIndexOf('\\') + 1);
}

/** The path shown to people: E:\Old files\a.txt */
export function toDisplay(vol, rel) {
  return `${vol.letter}:\\${rel}`;
}

/** The path really used for reading and writing: \\?\Volume{GUID}\Old files\a.txt. Even if drive letters change, it never reads another drive */
export function toIo(vol, rel) {
  return `\\\\?\\${vol.guid}\\${rel}`;
}

/**
 * Reads the details of a folder itself. Node can't read a drive root in \\?\ form (it reports EISDIR), so the root is read by drive letter,
 * while making sure that the volume itself can still be listed and that the letter points to this very volume.
 */
export async function lstatDir(io, vol, rel) {
  if (rel !== '') return io.promises.lstat(toIo(vol, rel), { bigint: true });
  const st = await io.promises.lstat(`${vol.letter}:\\`, { bigint: true });
  const d = await io.promises.opendir(toIo(vol, ''));
  let first = null;
  try { first = await d.read(); } finally { await d.close(); }
  if (first) {
    let child = null;
    try { child = await io.promises.lstat(toIo(vol, first.name), { bigint: true }); } catch { /* System files may be unreadable */ }
    if (child && !child.isSymbolicLink() && child.dev !== st.dev) throw Object.assign(new Error('volume moved'), { code: 'ENODEV' });
  }
  return st;
}

const fold = (s) => s.toUpperCase();

export function sameRel(a, b) {
  return fold(a) === fold(b);
}

/** child equals parent or is inside it. Compared by whole path levels, ignoring case. */
export function isSameOrInside(child, parent) {
  if (parent === '') return true;
  const c = fold(child);
  const p = fold(parent);
  return c === p || c.startsWith(p + '\\');
}

/** When a name has characters that can't be decoded, there's no guarantee the right file gets opened */
export function hasBadName(name) {
  return name.includes('\uFFFD');
}

/** Shortens a name without cutting characters that take two positions, such as emoji */
export function clip(name, max) {
  return name.length <= max ? name : name.slice(0, max).replace(/[\ud800-\udbff]$/, '');
}

export function foldName(name) {
  return fold(name);
}

// FAT32 stores local time, which shifts as a whole with the time zone or daylight saving, so only the part below 15 minutes is compared
const QUARTER = 900_000_000_000n;
export const bornKey = (ns) => String(BigInt(ns) % QUARTER);

/**
 * Recognises files that were renamed or moved. NTFS has file IDs; exFAT and FAT32 have no reliable ones,
 * but renaming or moving within one drive keeps the size and the modified and created times, while a copy gets a new created time.
 */
export function fidOf(vol, st) {
  return vol.fs === 'NTFS' ? String(st.ino) : `${st.size}|${bornKey(st.mtimeNs)}|${bornKey(st.birthtimeNs)}`;
}

/** File identity: the chosen fields joined into one string, only ever compared for equality */
export function identOf(st, fields) {
  return fields.map((f) => String(st[f])).join('|');
}
