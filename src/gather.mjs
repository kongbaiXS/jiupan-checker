// Merges many folders into a few entries for the user to tick.

/**
 * dirs: [{dir, count}], where dir is a full path and a drive root is written as E:\.
 * Returns [{path, deep, count}]: deep means subfolders are included; otherwise only files directly in this folder.
 * Opens up from the outermost level and separates as much as possible, until one more step would exceed max entries. Each file belongs to exactly one entry.
 */
export function gather(dirs, max) {
  const top = { path: '', parts: [], own: 0, kids: new Map(), count: 0 };
  for (const { dir, count } of dirs) {
    let at = top;
    at.count += count;
    for (const part of dir.replace(/\\$/, '').split('\\')) {
      if (!at.kids.has(part)) at.kids.set(part, { path: at === top ? `${part}\\` : `${at.path.replace(/\\$/, '')}\\${part}`, own: 0, kids: new Map(), count: 0 });
      at = at.kids.get(part);
      at.count += count;
    }
    at.own += count;
  }
  const open = (n) => [...(n.own ? [{ ...n, kids: new Map(), count: n.own, alone: true }] : []), ...n.kids.values()];
  let list = [...top.kids.values()];
  for (let i = 0; i < list.length;) {
    const more = list[i].kids.size ? open(list[i]) : null;
    if (!more || list.length - 1 + more.length > max) { i++; continue; }
    list.splice(i, 1);
    list.push(...more); // To the back of the queue, so the outer levels are all opened first
  }
  return list.map((n) => ({ path: n.path, deep: n.kids.size > 0, count: n.count })).sort((a, b) => (a.path < b.path ? -1 : 1));
}
