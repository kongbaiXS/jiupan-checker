// Which places can be used, whether they overlap, and whether a disk was ever disconnected.
import fs from 'node:fs';
import { isPassing } from './walk.mjs';
import { WATCH_GAP_MS, WATCH_MS } from './rules.mjs';
import { bornKey, identOf, isSameOrInside, lstatDir, sameRel, toDisplay, toIo } from './winpath.mjs';

const FS_OK = new Set(['NTFS', 'exFAT', 'FAT32']);
const BUS_OK = new Set([1, 3, 7, 8, 10, 11, 12, 13, 17, 19]);
const FULL_ID = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const WEAK_ID = ['dev', 'size', 'mtimeNs'];
const BIG = { bigint: true };
// Paths copied from the Properties window start with an invisible direction mark
const LEAD = /^[\s\u200e\u200f\u202a-\u202e\u2066-\u2069]+/;

/** slowMs: how long to wait for a drive that doesn't answer. A sleeping hard disk takes several seconds to spin up, so this can't be too short */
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
    } catch { /* Fall back to the weaker identity */ }
    idCache.set(cacheKey, fields);
    return fields;
  }

  const asked = new Map(); // Questions still unanswered. A failing disk may take minutes to reply, so it is asked once and no more questions pile up
  async function askDisk(v) {
    const id = `${v.letter}|${v.guid}`;
    if (!asked.has(id)) {
      const reply = (async () => {
        const st = await lstatDir(io, v, '');
        const vol = { ...v, dev: String(st.dev), ino: String(st.ino), key: `${v.guid}|${st.dev}` };
        return { dev: vol.dev, ino: vol.ino, key: vol.key, idFields: await probeIdFields(vol) };
      })().catch(() => ({})).finally(() => asked.delete(id)); // Errors come from things like card readers with no card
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

  /** Checks whether a place can be used and resolves its real path */
  async function admit(input) {
    let p = String(input ?? '').replace(/\//g, '\\').replace(LEAD, '');
    if (p.startsWith('"')) p = p.replace(/^"+/, '').replace(LEAD, '').replace(/"\s*$/, '');
    if (/^[A-Za-z]:\s*$/.test(p)) p = p.trim() + '\\';
    if (!/^[A-Za-z]:\\/.test(p)) return { ok: false, code: 'NOT_LOCAL' };
    if (byLetter.get(p[0].toUpperCase())?.slow) return { ok: false, code: 'NO_ANSWER' }; // Reading it again would hang once more
    let real = null;
    for (const t of new Set([p, p.trimEnd()])) {
      const bare = t.length > 3 ? t.replace(/\\+$/, '') : t;
      try { real = await io.promises.realpath(bare.length <= 3 ? `${bare[0]}:\\` : `\\\\?\\${bare}`); break; } catch { /* Try the next one */ }
    }
    if (real === null) return { ok: false, code: 'NOT_FOUND' };
    real = real.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');
    if (!/^[A-Za-z]:\\/.test(real)) return { ok: false, code: 'NOT_LOCAL' };
    if (!byLetter.has(real[0].toUpperCase())) await refresh(); // Just started, or a drive was just plugged in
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

  /** If root equals place or is inside it, returns the current relative path of place; otherwise null. On NTFS renamed folders are recognised too. */
  async function whereIs(place, root) {
    if (root.vol.key !== place.key) return null;
    if (place.there && isSameOrInside(root.rel, place.rel)) return place.rel;
    if (place.fs !== 'NTFS' || root.vol.fs !== 'NTFS') return null;
    let { rel, ino } = root;
    for (;;) {
      if (ino === place.ino) return rel;
      if (rel === '') return null;
      rel = rel.includes('\\') ? rel.slice(0, rel.lastIndexOf('\\')) : '';
      try { ino = String((await lstatDir(io, root.vol, rel)).ino); } catch { ino = null; /* Comparing paths still works */ }
    }
  }
  const isWithin = async (root, place) => (await whereIs(place, root)) !== null;

  const placeOf = (root) => ({ key: root.vol.key, rel: root.rel, ino: root.ino, born: root.born, fs: root.vol.fs, path: root.real, there: true });

  /** Whether it is still the one at the original path. False when it was renamed, deleted, or its name was given to another folder */
  async function isThere(place, vol) {
    if (place.rel === '') return true;
    try {
      const st = await io.promises.lstat(toIo(vol, place.rel), BIG);
      // After FAT32 is converted to NTFS the files are all there but every ID has changed, so only the place can tell
      if ((vol.fs === 'NTFS') !== (place.fs === 'NTFS')) return st.isDirectory();
      return st.isDirectory() && (vol.fs === 'NTFS' ? String(st.ino) === place.ino : bornKey(st.birthtimeNs) === bornKey(place.born));
    } catch { return false; }
  }

  /** Maps places checked before to the drives plugged in now. Drive letters may have changed, so paths are rewritten with the current letter; was is the path at the time */
  async function locate(places) {
    const out = [];
    for (const p of places) {
      const vol = [...byLetter.values()].find((v) => v.key === p.key);
      if (vol) out.push({ ...p, there: await isThere(p, vol), path: toDisplay(vol, p.rel), was: p.path });
    }
    return out;
  }

  /** Which of the places due to be cleared root is in. located is the result of locate() */
  async function promisedBy(root, located) {
    const hit = [];
    for (const p of located) {
      const rel = await whereIs(p, root);
      if (rel === null) continue;
      const path = toDisplay(root.vol, rel); // The button covers this whole level, so this level is shown, not the subfolder the user picked
      hit.push({ path, was: sameRel(p.was, path) ? null : p.was, date: p.date, runId: p.runId });
    }
    return hit;
  }

  /** Used to skip the candidate and the places due to be cleared while walking the reference */
  function excludes(place, vol, rel, ino) {
    if (place.key !== vol.key) return false;
    return (place.there && sameRel(place.rel, rel)) || (place.fs === 'NTFS' && vol.fs === 'NTFS' && place.ino === ino);
  }

  /** promises: places due to be cleared. clearedOn: the volumes where something was called OK to clear */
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
    // Of references that contain each other, only the outer one is kept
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
      // Renamed or moved ones aren't asked about here: where they are now only turns up while finding files, and the result page says so
      if (p.there && kept.some((r) => r.vol.key === p.key && isSameOrInside(p.rel, r.rel))) {
        notices.push({ code: 'PROMISED_INSIDE_REF', path: p.path, was: sameRel(p.was, p.path) ? null : p.was, date: p.date, runId: p.runId });
      }
    }
    // Volume of the reference -> its number from when something on it was called OK to clear. A memory card gets a new volume GUID in another reader, so go by serial number;
    // a clone has the same serial number and can't be told apart, so it is held back too until the user ticks it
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
    if (w && (w.vol.letter !== vol.letter || w.ino !== vol.ino)) { // The same drive got another letter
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
    /** Not confirmed for too long. When the PC has just woken up or the disk isn't responding, the check hasn't returned yet, so don't claim the drive is still there */
    isQuiet(key) { const w = watched.get(key); return !w || !(now() - w.lastOk <= WATCH_GAP_MS); },
    get: (letter) => byLetter.get(letter),
    /** Whether the drive is still there. Every failed check voids the old online number. */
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
