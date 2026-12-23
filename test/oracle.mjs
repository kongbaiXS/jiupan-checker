// 独立的裁判：不用数据库、不用指纹、不用程序里的任何判断，逐字节比较。
import fs from 'node:fs';
import path from 'node:path';

export function listFiles(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p, { bigint: true });
    if (st.isSymbolicLink()) out.push({ p, link: true });
    else if (st.isDirectory()) out.push(...listFiles(p));
    else out.push({ p, data: fs.readFileSync(p), id: `${st.dev}|${st.ino}` });
  }
  return out;
}

/** 候选里每个文件：参照里（排除候选自己）有没有另一份内容相同、又不是同一个物理文件的 */
export function oracle(cand, refs, skip = []) {
  const inside = (p, d) => p === d || p.startsWith(d + '\\');
  const pool = refs.flatMap((r) => listFiles(r)).filter((f) => !f.link && ![cand, ...skip].some((d) => inside(f.p, d)));
  return new Map(listFiles(cand).filter((f) => !f.link).map((f) => [f.p, pool.some((w) => w.id !== f.id && w.data.equals(f.data))]));
}
