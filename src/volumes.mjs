// 哪些位置能用、位置之间有没有重叠、磁盘有没有断开过。
import fs from 'node:fs';
import { isPassing } from './walk.mjs';
import { WATCH_GAP_MS, WATCH_MS } from './rules.mjs';
import { bornKey, identOf, isSameOrInside, lstatDir, sameRel, toDisplay, toIo } from './winpath.mjs';

const FS_OK = new Set(['NTFS', 'exFAT', 'FAT32']);
const BUS_OK = new Set([1, 3, 7, 8, 10, 11, 12, 13, 17, 19]);
const FULL_ID = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const WEAK_ID = ['dev', 'size', 'mtimeNs'];
const BIG = { bigint: true };
// 从「属性」窗口复制的路径，开头会带一个看不见的方向符
const LEAD = /^[\s\u200e\u200f\u202a-\u202e\u2066-\u2069]+/;

/** slowMs：一块盘多久没回应就不等了。休眠的机械硬盘转起来要好几秒，不能太短 */
export function createVolumes({ helper, io = fs, now = Date.now, session, slowMs = 15_000 }) {
  const byLetter = new Map();
  const watched = new Map(); // key -> {vol, dev, ino, lastOk, epoch, busy}
  const listeners = new Set(); // {keys:Set, onLost}
  const idCache = new Map();
  let timer = null;

  async function probeIdFields(vol) {
    if (vol.fs === 'NTFS') return FULL_ID;
    const cacheKey = `${vol.key}#${epochOf(vol.key)}`;
    if (idCache.has(cacheKey)) return idCache.get(cacheKey);
    let fields = WEAK_ID;
    try {
      const names = (await io.promises.readdir(toIo(vol, ''))).slice(0, 50);
      const pass = async () => {
        const out = [];
        for (const n of names) {
          try { out.push(identOf(await io.promises.lstat(toIo(vol, n), BIG), FULL_ID)); } catch { out.push('?'); }
        }
        return out.join('\n');
      };
      if (names.length > 0 && (await pass()) === (await pass())) fields = FULL_ID;
    } catch { /* 用较弱的身份 */ }
    idCache.set(cacheKey, fields);
    return fields;
  }

  const asked = new Map(); // 还没回应的询问。快坏的盘可能几分钟不返回，问过一次就不再叠加
  async function askDisk(v) {
    const id = `${v.letter}|${v.guid}`;
    if (!asked.has(id)) {
      const reply = (async () => {
        const st = await lstatDir(io, v, '');
        const vol = { ...v, dev: String(st.dev), ino: String(st.ino), key: `${v.guid}|${st.dev}` };
        return { dev: vol.dev, ino: vol.ino, key: vol.key, idFields: await probeIdFields(vol) };
      })().catch(() => ({})).finally(() => asked.delete(id)); // 出错的是没插卡的读卡器等
      asked.set(id, { reply, by: performance.now() + slowMs });
    }
    const { reply, by } = asked.get(id);
    let timer2;
    const late = new Promise((r) => { timer2 = setTimeout(r, Math.max(200, by - performance.now()), { slow: true }); });
    try { return await Promise.race([reply, late]); } finally { clearTimeout(timer2); }
  }

  async function refresh() {
    const list = await helper.volumes();
    const vols = await Promise.all(list.map(async (v) => ({
      ...v, dev: null, ino: null, key: null, idFields: WEAK_ID, ...(v.fs === 'SLOW' ? { fs: '', slow: true } : v.guid ? await askDisk(v) : {}),
    })));
    byLetter.clear();
    for (const vol of vols) byLetter.set(vol.letter, vol);
    return vols;
  }

  function usable(vol) {
    if (vol?.slow) return 'NO_ANSWER';
    if (!vol || !vol.guid || !vol.key || vol.diskNo < 0 || !BUS_OK.has(vol.bus)) return 'NO_REAL_DISK';
    if (!FS_OK.has(vol.fs)) return 'BAD_FS';
    return null;
  }

  /** 检查一个位置能不能用，并解析成真实路径 */
  async function admit(input) {
    let p = String(input ?? '').replace(/\//g, '\\').replace(LEAD, '');
    if (p.startsWith('"')) p = p.replace(/^"+/, '').replace(LEAD, '').replace(/"\s*$/, '');
    if (/^[A-Za-z]:\s*$/.test(p)) p = p.trim() + '\\';
    if (!/^[A-Za-z]:\\/.test(p)) return { ok: false, code: 'NOT_LOCAL' };
    if (byLetter.get(p[0].toUpperCase())?.slow) return { ok: false, code: 'NO_ANSWER' }; // 再去读它，又要卡住
    let real = null;
    for (const t of new Set([p, p.trimEnd()])) {
      const bare = t.length > 3 ? t.replace(/\\+$/, '') : t;
      try { real = await io.promises.realpath(bare.length <= 3 ? `${bare[0]}:\\` : `\\\\?\\${bare}`); break; } catch { /* 试下一个 */ }
    }
    if (real === null) return { ok: false, code: 'NOT_FOUND' };
    real = real.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');
    if (!/^[A-Za-z]:\\/.test(real)) return { ok: false, code: 'NOT_LOCAL' };
    if (!byLetter.has(real[0].toUpperCase())) await refresh(); // 刚启动，或刚插上的盘
    const vol = byLetter.get(real[0].toUpperCase());
    const bad = usable(vol);
    if (bad) return { ok: false, code: bad };
    const rel = real.slice(3).replace(/\\$/, '');
    try {
      const st = await io.promises.lstat(rel === '' ? real : `\\\\?\\${real}`, BIG);
      if (!st.isDirectory()) return { ok: false, code: 'NOT_FOUND' };
      if (String(st.dev) !== vol.dev) return { ok: false, code: 'CROSSING' };
      const top = rel.split('\\')[0].toUpperCase();
      if (['$RECYCLE.BIN', 'RECYCLER', 'RECYCLED', 'SYSTEM VOLUME INFORMATION'].includes(top)) return { ok: false, code: 'RECYCLE' };
      const viaIo = await lstatDir(io, vol, rel);
      const back = rel === '' ? real : await io.promises.realpath(toIo(vol, rel));
      if (viaIo.dev !== st.dev || viaIo.ino !== st.ino || !sameRel(back, toDisplay(vol, rel))) {
        return { ok: false, code: 'IO_MISMATCH' };
      }
      return { ok: true, root: { vol, rel, real: toDisplay(vol, rel), ino: String(st.ino), born: String(st.birthtimeNs), isDriveRoot: rel === '' } };
    } catch {
      return { ok: false, code: 'NOT_FOUND' };
    }
  }

  /** root 等于 place，或在它里面时，返回 place 现在的相对路径；不在里面返回 null。NTFS 上改过名也认得出。 */
  async function whereIs(place, root) {
    if (root.vol.key !== place.key) return null;
    if (place.there && isSameOrInside(root.rel, place.rel)) return place.rel;
    if (place.fs !== 'NTFS' || root.vol.fs !== 'NTFS') return null;
    let { rel, ino } = root;
    for (;;) {
      if (ino === place.ino) return rel;
      if (rel === '') return null;
      rel = rel.includes('\\') ? rel.slice(0, rel.lastIndexOf('\\')) : '';
      try { ino = String((await lstatDir(io, root.vol, rel)).ino); } catch { ino = null; /* 路径比较仍然有效 */ }
    }
  }
  const isWithin = async (root, place) => (await whereIs(place, root)) !== null;

  const placeOf = (root) => ({ key: root.vol.key, rel: root.rel, ino: root.ino, born: root.born, fs: root.vol.fs, path: root.real, there: true });

  /** 原来的路径上还是不是它。改了名、删掉了、原名给了别的文件夹时返回 false */
  async function isThere(place, vol) {
    if (place.rel === '') return true;
    try {
      const st = await io.promises.lstat(toIo(vol, place.rel), BIG);
      // FAT32 转成 NTFS 之后文件都还在，编号却全变了，只能按位置认
      if ((vol.fs === 'NTFS') !== (place.fs === 'NTFS')) return st.isDirectory();
      return st.isDirectory() && (vol.fs === 'NTFS' ? String(st.ino) === place.ino : bornKey(st.birthtimeNs) === bornKey(place.born));
    } catch { return false; }
  }

  /** 把以前核对过的位置对应到现在插着的盘上。盘符可能变过，所以路径按现在的盘符重写，was 是当时的路径 */
  async function locate(places) {
    const out = [];
    for (const p of places) {
      const vol = [...byLetter.values()].find((v) => v.key === p.key);
      if (vol) out.push({ ...p, there: await isThere(p, vol), path: toDisplay(vol, p.rel), was: p.path });
    }
    return out;
  }

  /** root 在哪些打算清理的位置里。located 是 locate() 的结果 */
  async function promisedBy(root, located) {
    const hit = [];
    for (const p of located) {
      const rel = await whereIs(p, root);
      if (rel === null) continue;
      const path = toDisplay(root.vol, rel); // 按钮管的是整个这一层，所以显示的也是这一层，不是用户选的子文件夹
      hit.push({ path, was: sameRel(p.was, path) ? null : p.was, date: p.date, runId: p.runId });
    }
    return hit;
  }

  /** 供遍历参照时跳过候选和打算清理的位置 */
  function excludes(place, vol, rel, ino) {
    if (place.key !== vol.key) return false;
    return (place.there && sameRel(place.rel, rel)) || (place.fs === 'NTFS' && vol.fs === 'NTFS' && place.ino === ino);
  }

  /** promises：打算清理的位置。clearedOn：在哪些卷上说过可以清空 */
  async function plan({ mode, cand, refs, promises: known = [], clearedOn = [] }) {
    await refresh();
    const promises = await locate(known);
    const problems = [];
    const notices = [];
    const c = await admit(cand);
    if (!c.ok) problems.push({ code: c.code, path: String(cand ?? ''), where: 'cand' });
    const roots = [];
    for (const r of refs) {
      const a = await admit(r);
      if (!a.ok) { problems.push({ code: a.code, path: String(r ?? ''), where: 'ref' }); continue; }
      const root = a.root;
      if (isPassing(root.vol, root.rel.split('\\')[0])) { problems.push({ code: 'PASSING', path: root.real, where: 'ref' }); continue; }
      if (c.ok && (await isWithin(root, placeOf(c.root)))) {
        problems.push({ code: 'REF_INSIDE_CAND', path: root.real, where: 'ref' });
        continue;
      }
      const hit = await promisedBy(root, promises);
      if (hit.length) {
        for (const x of hit) problems.push({ code: 'REF_PROMISED', ...x, where: 'ref' });
        continue;
      }
      roots.push(root);
    }
    // 互相包含的参照只留外层
    const kept = [];
    for (const [i, r] of roots.entries()) {
      const covered = roots.some((o, j) => j !== i && o.vol.key === r.vol.key && isSameOrInside(r.rel, o.rel)
        && !(sameRel(o.rel, r.rel) && j > i));
      if (covered) notices.push({ code: 'NESTED_REF', path: r.real });
      else kept.push(r);
    }
    if (!kept.length && !problems.some((p) => p.where === 'ref')) problems.push({ code: 'NO_REF', path: '', where: 'ref' });
    const exclude = [];
    if (c.ok) {
      const cp = placeOf(c.root);
      exclude.push(cp);
      for (const r of kept) {
        if (r.vol.key === cp.key && isSameOrInside(cp.rel, r.rel)) notices.push({ code: 'CAND_INSIDE_REF', path: r.real });
        if (r.vol.diskNo === c.root.vol.diskNo) notices.push({ code: 'SAME_DISK', path: r.real });
      }
      if (c.root.rel.split('\\').some((s) => /^onedrive/i.test(s))) notices.push({ code: 'ONEDRIVE', path: c.root.real });
    }
    const onRefs = (p) => kept.some((r) => r.vol.key === p.key);
    for (const p of promises.filter(onRefs)) {
      exclude.push(p);
      if (c.ok && excludes(p, c.root.vol, c.root.rel, c.root.ino)) continue;
      // 改了名或挪走的不在这里问：扫描时才知道它现在在哪，结果页会说
      if (p.there && kept.some((r) => r.vol.key === p.key && isSameOrInside(p.rel, r.rel))) {
        notices.push({ code: 'PROMISED_INSIDE_REF', path: p.path, was: sameRel(p.was, p.path) ? null : p.was, date: p.date, runId: p.runId });
      }
    }
    // 参照所在的卷 -> 以前在它上面说过可以清空时，它的编号。存储卡换一个读卡器，卷 GUID 会变，所以按序列号认；
    // 克隆盘的序列号也相同，分不清，一样先拦下，由用户勾选
    const serial = (k) => k.slice(k.indexOf('|') + 1);
    const sources = kept.map((r) => [r.vol.key, clearedOn.filter((k) => serial(k) === r.vol.dev)]);
    const vols = new Map([...(c.ok ? [c.root] : []), ...kept].map((r) => [r.vol.key, r.vol]));
    for (const v of vols.values()) {
      const [g] = await helper.gate([toIo(v, '')]);
      if (!g || !(BigInt(g.usn) > 0n)) notices.push({ code: 'REREAD', path: `${v.letter}:` });
    }
    const seen = new Set();
    const uniq = notices.filter((n) => { const k = n.code + n.path; return seen.has(k) ? false : seen.add(k); });
    const ok = problems.length === 0;
    const fingerprint = JSON.stringify([mode, c.ok && placeOf(c.root), kept.map(placeOf), exclude, sources, problems, uniq.map((n) => n.code + n.path)]);
    return { ok, mode, cand: c.ok ? c.root : null, refs: kept, exclude, sources: new Map(sources), problems, notices: uniq, fingerprint };
  }

  function epochOf(key) { return watched.get(key)?.epoch ?? 0; }

  function bump(key) {
    watched.get(key).epoch++;
    for (const l of listeners) if (l.keys.has(key)) l.onLost(key);
  }

  async function probe(key) {
    const w = watched.get(key);
    let ok = false;
    try {
      const st = await lstatDir(io, w.vol, '');
      ok = String(st.dev) === w.dev && String(st.ino) === w.ino;
    } catch { ok = false; }
    const t = now();
    if (!ok || t - w.lastOk > WATCH_GAP_MS) bump(key);
    w.lastOk = t;
    return ok;
  }

  async function tick() {
    for (const [key, w] of watched) {
      if (w.busy) continue;
      w.busy = true;
      try { await probe(key); } finally { w.busy = false; }
    }
  }

  function track(vol) {
    const w = watched.get(vol.key);
    if (w && (w.vol.letter !== vol.letter || w.ino !== vol.ino)) { // 同一块盘换了盘符
      bump(vol.key);
      Object.assign(w, { vol, dev: vol.dev, ino: vol.ino, lastOk: now() });
    }
    if (!w) {
      watched.set(vol.key, { vol, dev: vol.dev, ino: vol.ino, lastOk: now(), epoch: 0, busy: false });
    }
    if (!timer) { timer = setInterval(() => { tick().catch(() => {}); }, WATCH_MS); timer.unref(); }
  }

  return {
    refresh, usable, admit, plan, isWithin, placeOf, locate, promisedBy, excludes, epochOf, track, tick,
    /** 太久没查成。电脑刚睡醒、硬盘不回应时，检查还没返回，不能说它还在 */
    isQuiet(key) { const w = watched.get(key); return !w || !(now() - w.lastOk <= WATCH_GAP_MS); },
    get: (letter) => byLetter.get(letter),
    /** 盘还在不在。每次检查失败都会让旧的在线编号作废。 */
    async isOnline(key) { return watched.has(key) ? probe(key) : false; },
    watch(keys, onLost) {
      const l = { keys: new Set(keys), onLost };
      listeners.add(l);
      return () => listeners.delete(l);
    },
    stampOf(key, usn) {
      return usn !== undefined && usn !== null && BigInt(usn) > 0n ? `u:${usn}` : `s:${session}:${epochOf(key)}`;
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
