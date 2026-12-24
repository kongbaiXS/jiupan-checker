// An independent judge: no database, no fingerprints, none of the program's own logic, just byte-by-byte comparison.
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

/** For each candidate file: does the reference, without the candidate itself, hold another file with the same contents that isn't the same physical file */
export function oracle(cand, refs, skip = []) {
  const inside = (p, d) => p === d || p.startsWith(d + '\\');
  const pool = refs.flatMap((r) => listFiles(r)).filter((f) => !f.link && ![cand, ...skip].some((d) => inside(f.p, d)));
  return new Map(listFiles(cand).filter((f) => !f.link).map((f) => [f.p, pool.some((w) => w.id !== f.id && w.data.equals(f.data))]));
}
