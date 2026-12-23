// 把很多文件夹归并成不多的几条，给用户勾选。

/**
 * dirs: [{dir, count}]，dir 是完整路径，盘根目录写成 E:\。
 * 返回 [{path, deep, count}]：deep 表示包括子文件夹，否则只指直接放在这个文件夹里的文件。
 * 从最外层往里展开，能分开的尽量分开，直到再展开就超过 max 条。每个文件恰好属于其中一条。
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
    list.push(...more); // 放到最后，先把外层的都展开一遍
  }
  return list.map((n) => ({ path: n.path, deep: n.kids.size > 0, count: n.count })).sort((a, b) => (a.path < b.path ? -1 : 1));
}
