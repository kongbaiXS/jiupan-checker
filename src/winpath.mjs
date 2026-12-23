// 路径只做字符串拼接。path.resolve / normalize 会吃掉末尾的点和空格，所以不用。

export function joinName(rel, name) {
  return rel === '' ? name : `${rel}\\${name}`;
}

export function lastName(rel) {
  return rel.slice(rel.lastIndexOf('\\') + 1);
}

/** 给人看的路径：E:\旧资料\a.txt */
export function toDisplay(vol, rel) {
  return `${vol.letter}:\\${rel}`;
}

/** 真正用来读写的路径：\\?\Volume{GUID}\旧资料\a.txt，盘符换了也不会读到别的盘 */
export function toIo(vol, rel) {
  return `\\\\?\\${vol.guid}\\${rel}`;
}

/**
 * 读文件夹自身的信息。Node 读不了 \\?\ 形式的盘根目录（会报 EISDIR），所以根目录用盘符读，
 * 同时确认：卷本身还能列目录，而且盘符指向的就是这个卷。
 */
export async function lstatDir(io, vol, rel) {
  if (rel !== '') return io.promises.lstat(toIo(vol, rel), { bigint: true });
  const st = await io.promises.lstat(`${vol.letter}:\\`, { bigint: true });
  const d = await io.promises.opendir(toIo(vol, ''));
  let first = null;
  try { first = await d.read(); } finally { await d.close(); }
  if (first) {
    let child = null;
    try { child = await io.promises.lstat(toIo(vol, first.name), { bigint: true }); } catch { /* 系统文件可能读不了 */ }
    if (child && !child.isSymbolicLink() && child.dev !== st.dev) throw Object.assign(new Error('volume moved'), { code: 'ENODEV' });
  }
  return st;
}

const fold = (s) => s.toUpperCase();

export function sameRel(a, b) {
  return fold(a) === fold(b);
}

/** child 等于 parent，或在它里面。按完整一级比较，不分大小写。 */
export function isSameOrInside(child, parent) {
  if (parent === '') return true;
  const c = fold(child);
  const p = fold(parent);
  return c === p || c.startsWith(p + '\\');
}

/** 名字里有无法解码的字符时，不能保证打开的就是它 */
export function hasBadName(name) {
  return name.includes('\uFFFD');
}

/** 截短名字，不切断表情符号这类占两个位置的字 */
export function clip(name, max) {
  return name.length <= max ? name : name.slice(0, max).replace(/[\ud800-\udbff]$/, '');
}

export function foldName(name) {
  return fold(name);
}

// FAT32 存的是当地时间，换时区或夏令时后整体偏移，所以只看不满 15 分钟的部分
const QUARTER = 900_000_000_000n;
export const bornKey = (ns) => String(BigInt(ns) % QUARTER);

/**
 * 认出被改名或挪走的文件。NTFS 有文件编号；exFAT、FAT32 没有可靠的编号，
 * 但在同一块盘里改名、挪动都不改大小、修改时间和创建时间，而复制出来的那份创建时间不同。
 */
export function fidOf(vol, st) {
  return vol.fs === 'NTFS' ? String(st.ino) : `${st.size}|${bornKey(st.mtimeNs)}|${bornKey(st.birthtimeNs)}`;
}

/** 文件身份：把选定字段连成字符串，只做相等比较 */
export function identOf(st, fields) {
  return fields.map((f) => String(st[f])).join('|');
}
